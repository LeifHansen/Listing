"""The rules every "read, work for a while, write" writer now goes through.

`listing_writes.save_changes` is how a writer that read a listing before an
AI or marketplace call writes afterwards: only the fields it changed against
the copy it read, onto the row as it is under the lock. These tests hold its
rules one at a time, so a change to one of them is seen here rather than as
a lost edit somewhere downstream:

* a field the writer did not change keeps what is stored now, however it got
  there; a field it did change is its own, and a default the model fills in
  is not a change;
* `marketplaces` merges one marketplace at a time, `dirty_fields` by set
  arithmetic;
* the status moves only when the writer moved it and the row is still where
  the writer found it, and never off `sold`;
* a stale revision writes nothing and says so; no row means a create; no
  database means the plain upsert the writer always made;
* `write_if_status` (a redraft) lands only on a row still at a stage it may
  touch, judged at the write;
* the client's precondition (`If-Match`, `base_updated_at`) and PATCH's
  `_base` comparison.
"""
from __future__ import annotations

import asyncio

import pytest

pytest.importorskip("fastapi")

from backend.services import listing_writes as lw  # noqa: E402

BASE = {"title": "Lamp", "price": 10.0, "quantity": 1,
        "marketplaces": {"ebay": {"status": "published", "listing_id": "1"},
                         "etsy": {"status": "draft"}},
        "dirty_fields": ["price"]}


# --- apply_changes ------------------------------------------------------------

def test_only_the_fields_the_writer_changed_are_taken():
    stored = {**BASE, "title": "Lamp (edited on the phone)", "quantity": 4}
    new = {**BASE, "price": 12.0}
    out = lw.apply_changes(stored, BASE, new)
    assert out["price"] == 12.0
    assert out["title"] == "Lamp (edited on the phone)"
    assert out["quantity"] == 4


def test_a_default_the_model_fills_in_is_not_a_change():
    base = {"title": "Lamp"}                     # an old record: no `brand`
    new = {"title": "Lamp", "brand": ""}         # the same, through Listing
    stored = {"title": "Lamp", "brand": "Acme"}  # set elsewhere meanwhile
    assert lw.apply_changes(stored, base, new)["brand"] == "Acme"


def test_marketplaces_merge_one_marketplace_at_a_time():
    stored = {**BASE, "marketplaces": {
        **BASE["marketplaces"],
        "depop": {"status": "published", "listing_id": "d-9"}}}
    new = {**BASE, "marketplaces": {**BASE["marketplaces"],
                                    "etsy": {"status": "published",
                                             "listing_id": "e-2"}}}
    out = lw.apply_changes(stored, BASE, new)["marketplaces"]
    assert out["etsy"]["listing_id"] == "e-2"
    assert out["depop"]["listing_id"] == "d-9"
    assert out["ebay"]["listing_id"] == "1"


def test_marks_cleared_and_added_by_the_writer_and_kept_from_others():
    stored = {**BASE, "dirty_fields": ["price", "title"]}   # title: elsewhere
    new = {**BASE, "dirty_fields": ["quantity"]}           # price sent
    out = lw.apply_changes(stored, BASE, new)
    assert out["dirty_fields"] == ["title", "quantity"]


def test_a_field_the_writer_removed_is_removed():
    base = {**BASE, "custom": "x"}
    new = {k: v for k, v in base.items() if k != "custom"}
    assert "custom" not in lw.apply_changes({**base}, base, new)


# --- the status ---------------------------------------------------------------

@pytest.mark.parametrize("current, base, wanted, written", [
    ("draft", "draft", "published", "published"),   # the writer moved it
    ("sold", "draft", "published", None),           # moved meanwhile: kept
    ("published", "draft", "draft", None),          # the writer did not move it
    ("sold", "sold", "published", None),            # never off sold
    ("draft", "draft", None, None),                 # not the writer's to touch
    ("ended", "published", "sold", "sold"),         # a sale lands regardless
    ("sold", "published", "sold", None),            # ...and once is enough
])
def test_the_status_moves_only_when_the_writer_moved_it(current, base, wanted,
                                                        written):
    assert lw._status_after(current, base, wanted) == written


# --- save_changes against a real row ----------------------------------------

def test_a_write_lands_on_the_row_as_it_is_now(dbmod):
    assert dbmod.upsert_listing("L1", BASE, status="draft", user_id="u1")
    read = dbmod.get_listing("L1")
    assert dbmod.upsert_listing("L1", {**BASE, "title": "Typed meanwhile"},
                                status="published", user_id="u1")

    out = lw.save_changes("L1", read, {**BASE, "price": 12.0},
                          user_id="u1", store=dbmod)

    assert out and out.rev == read["rev"] + 2
    row = dbmod.get_listing("L1")
    assert row["status"] == "published"
    assert row["listing"]["title"] == "Typed meanwhile"
    assert row["listing"]["price"] == 12.0


def test_a_stale_revision_writes_nothing_and_says_so(dbmod):
    assert dbmod.upsert_listing("L1", BASE, status="draft", user_id="u1")
    read = dbmod.get_listing("L1")
    assert dbmod.upsert_listing("L1", {**BASE, "price": 11.0}, user_id="u1")

    out = lw.save_changes("L1", read, {**BASE, "price": 12.0}, user_id="u1",
                          expect_rev=read["rev"], store=dbmod)

    assert not out and lw.is_conflict(out, dbmod)
    assert out.record["listing"]["price"] == 11.0
    assert dbmod.get_listing("L1")["listing"]["price"] == 11.0


def test_no_row_is_a_create_with_the_status_the_writer_always_used(dbmod):
    out = lw.save_changes("L2", None, {"title": "New"}, user_id="u1",
                          fallback_status="unlisted", store=dbmod)
    assert out
    row = dbmod.get_listing("L2")
    assert row["status"] == "unlisted" and row["user_id"] == "u1"


def test_without_a_database_it_is_the_plain_upsert():
    calls: list = []

    class Off:
        def enabled(self):
            return False

        def upsert_listing(self, *a, **k):
            calls.append((a, k))
            return False
    lw.save_changes("L3", {"status": "published", "listing": BASE},
                    {**BASE, "price": 1.0}, fallback_status="published",
                    user_id="u1", store=Off())
    assert calls == [(("L3", {**BASE, "price": 1.0}),
                      {"status": "published", "user_id": "u1"})]


# --- write_if_status ---------------------------------------------------------

def test_a_redraft_does_not_land_on_a_listing_that_went_live(dbmod):
    assert dbmod.upsert_listing("L1", BASE, status="published", user_id="u1")
    out = lw.write_if_status("L1", {"title": "Redraft"},
                             may_write=lw.may_redraft, status="draft",
                             user_id="u1", store=dbmod)
    assert isinstance(out, lw.StatusMoved) and out.status == "published"
    assert dbmod.get_listing("L1")["listing"]["title"] == "Lamp"


def test_a_redraft_judges_a_row_that_moved_after_it_was_read(dbmod,
                                                            monkeypatch):
    assert dbmod.upsert_listing("L1", BASE, status="draft", user_id="u1")
    real = dbmod.mutate_listing_data
    moved = {"done": False}

    def publish_first(listing_id, *a, **k):
        if not moved["done"]:
            moved["done"] = True
            assert dbmod.upsert_listing("L1", BASE, status="published",
                                        user_id="u1")
        return real(listing_id, *a, **k)
    monkeypatch.setattr(dbmod, "mutate_listing_data", publish_first)

    out = lw.write_if_status("L1", {"title": "Redraft"},
                             may_write=lw.may_redraft, status="draft",
                             user_id="u1", store=dbmod)

    assert isinstance(out, lw.StatusMoved)
    assert dbmod.get_listing("L1")["status"] == "published"


def test_a_redraft_of_a_draft_and_of_nothing_lands(dbmod):
    assert dbmod.upsert_listing("L1", BASE, status="scanned", user_id="u1")
    assert lw.write_if_status("L1", {"title": "Redraft"},
                              may_write=lw.may_redraft, status="draft",
                              user_id="u1", store=dbmod)
    assert dbmod.get_listing("L1")["status"] == "draft"
    assert lw.write_if_status("L9", {"title": "First"},
                              may_write=lw.may_redraft, status="draft",
                              user_id="u1", store=dbmod)
    assert dbmod.get_listing("L9")["listing"]["title"] == "First"


# --- the client's precondition ----------------------------------------------

@pytest.mark.parametrize("raw, rev", [
    ("7", 7), ('"7"', 7), ('W/"7"', 7), ("w/7", 7), ("", None), ("*", None),
    (None, None)])
def test_if_match_spellings(raw, rev):
    assert lw.parse_if_match(raw) == rev


@pytest.mark.parametrize("raw", ["seven", "-1", '"1", "2"', "1" * 13])
def test_an_unreadable_if_match(raw):
    with pytest.raises(ValueError):
        lw.parse_if_match(raw)


class _Req:
    def __init__(self, headers=None, body=None):
        self.headers = headers or {}
        self._body = body

    async def json(self):
        if self._body is None:
            raise ValueError("no body")
        return self._body


@pytest.mark.parametrize("headers, body, expected", [
    ({}, None, lw.NO_PRECONDITION),
    ({"if-match": "3"}, {"base_updated_at": "nonsense"}, lw.Precondition(rev=3)),
    ({}, {"base_updated_at": "2026-12-20T10:00:00"},
     lw.Precondition(updated_at="2026-12-20T10:00:00")),
    ({}, {"base_updated_at": ""}, lw.NO_PRECONDITION),
    ({}, {"base_updated_at": "yesterday"}, lw.Precondition(invalid=True)),
    ({"if-match": "x"}, None, lw.Precondition(invalid=True)),
])
def test_what_the_request_says(headers, body, expected):
    assert asyncio.run(lw.precondition(_Req(headers, body))) == expected


def test_the_revision_decides():
    rec = {"rev": 4, "updated_at": "2026-12-20T10:00:00", "listing": {}}
    assert lw.expected_rev(lw.NO_PRECONDITION, rec) is None
    assert lw.expected_rev(lw.Precondition(rev=4), rec) == 4
    assert lw.expected_rev(lw.Precondition(rev=0), None) is None
    with pytest.raises(lw.ListingChanged):
        lw.expected_rev(lw.Precondition(rev=3), rec)
    with pytest.raises(lw.ListingChanged):
        lw.expected_rev(lw.Precondition(rev=4), None)
    # The timestamp is compared as an instant: naive is UTC.
    assert lw.expected_rev(
        lw.Precondition(updated_at="2026-12-20T10:00:00+00:00"), rec) == 4
    with pytest.raises(lw.ListingChanged):
        lw.expected_rev(lw.Precondition(updated_at="2026-12-20T09:00:00"), rec)


# --- PATCH's _base -------------------------------------------------------------

def test_a_belief_is_compared_as_the_listing_spells_it():
    stored = {"title": "Lamp", "price": 12.0,
              "item_specifics": [{"name": "Brand", "value": "Acme"}]}
    assert lw.base_conflicts(stored, {"price": 12,
                                      "item_specifics": [{"name": "Brand",
                                                          "value": "Acme"}]},
                             ["price", "item_specifics"]) == []
    assert lw.base_conflicts(stored, {"price": 11}, ["price"]) == [
        {"field": "price", "theirs": 12.0}]
    # Only the fields being changed are judged.
    assert lw.base_conflicts(stored, {"title": "Old"}, ["price"]) == []


def test_a_belief_the_model_refuses_is_compared_as_sent():
    assert lw.base_conflicts({"price": 12.0}, {"price": "twelve"},
                             ["price"]) == [{"field": "price", "theirs": 12.0}]
