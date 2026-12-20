"""Every write to a listing moves its revision, and a stale writer is told.

A client that saves a whole listing it loaded earlier has no way to say
"only if nobody has changed it since", so a phone left open on a draft
silently put back every field another device had changed meanwhile. The
listings row now carries `rev`, an integer that moves on every write that
changes the row and on no other, and the locked mutation can be told which
revision its caller read: when the row has moved since, it writes nothing
and hands back the record as it is now, so the route can answer 409 with
the current copy instead of overwriting it.

`updated_at` cannot do this job. The store sync stamps a row with its eBay
start time on purpose (recency comes from the listing, not the sync), so two
different writes can leave the same timestamp behind.
"""
from __future__ import annotations

import datetime as dt

import pytest

pytest.importorskip("sqlalchemy")

DOC = {"title": "Blue lamp", "price": 30.0, "quantity": 1}


def _rev(db, rid):
    return db.get_listing(rid)["rev"]


def test_a_new_row_carries_an_integer_revision(dbmod):
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    rec = dbmod.get_listing("s1")
    assert isinstance(rec["rev"], int)
    assert rec["rev"] == 1


def test_every_write_that_changes_the_row_moves_the_revision(dbmod):
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    first = _rev(dbmod, "s1")
    assert dbmod.upsert_listing("s1", {**DOC, "price": 25.0}, user_id="u1")
    assert _rev(dbmod, "s1") == first + 1
    assert dbmod.upsert_listing("s1", {**DOC, "price": 25.0},
                                status="published", user_id="u1")
    assert _rev(dbmod, "s1") == first + 2
    assert dbmod.mutate_listing_data("s1", lambda d: d | {"quantity": 2},
                                     user_id="u1")
    assert _rev(dbmod, "s1") == first + 3


def test_a_write_that_changes_nothing_leaves_the_revision_and_the_stamp(dbmod):
    """A no-op must not invalidate a client's copy: nothing it holds is
    stale, and a refusal would send it to reload for no reason."""
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    before = dbmod.get_listing("s1")
    assert dbmod.upsert_listing("s1", dict(DOC), user_id="u1")
    data = dbmod.mutate_listing_data("s1", lambda d: d, user_id="u1")
    assert data == DOC
    after = dbmod.get_listing("s1")
    assert after["rev"] == before["rev"]
    assert after["updated_at"] == before["updated_at"]


def test_the_persisted_copy_says_which_revision_it_is(dbmod):
    """So a route can hand the client the version it just wrote without a
    second read -- and it is still the plain dict every caller expects."""
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    data = dbmod.mutate_listing_data("s1", lambda d: d | {"price": 20.0},
                                     user_id="u1")
    assert data == {**DOC, "price": 20.0}
    assert isinstance(data, dict)
    assert data.rev == _rev(dbmod, "s1")
    assert data.updated_at == dbmod.get_listing("s1")["updated_at"]


def test_a_write_from_the_current_revision_lands(dbmod):
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    held = _rev(dbmod, "s1")
    data = dbmod.mutate_listing_data("s1", lambda d: d | {"price": 22.0},
                                     user_id="u1", expect_rev=held)
    assert data and data["price"] == 22.0
    assert data.rev == held + 1


def test_a_write_from_a_stale_revision_writes_nothing_and_says_so(dbmod):
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    held = _rev(dbmod, "s1")
    # Another device writes in between.
    assert dbmod.mutate_listing_data("s1", lambda d: d | {"title": "Red lamp"},
                                     user_id="u1")
    calls = []

    def _late(data):
        calls.append(1)
        return data | {"price": 1.0}

    result = dbmod.mutate_listing_data("s1", _late, user_id="u1",
                                       expect_rev=held)

    assert not result
    assert isinstance(result, dbmod.RevisionConflict)
    assert calls == []
    # The refusal carries the row as it is now, for the 409 to show.
    assert result.record["listing"]["title"] == "Red lamp"
    assert result.record["rev"] == held + 1
    row = dbmod.get_listing("s1")
    assert row["listing"]["price"] == 30.0
    assert row["rev"] == held + 1


def test_a_sync_write_can_keep_the_listings_own_date(dbmod):
    """The store sync dates each row by the eBay listing's start time; the
    locked mutation can do the same, so the sync can use it."""
    assert dbmod.upsert_listing("ebay-1", DOC, user_id="u1")
    started = dt.datetime(2024, 3, 1, 12, 0, tzinfo=dt.timezone.utc)
    assert dbmod.mutate_listing_data("ebay-1", lambda d: d | {"quantity": 5},
                                     user_id="u1", when=started)
    stamp = dt.datetime.fromisoformat(dbmod.get_listing("ebay-1")["updated_at"])
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=dt.timezone.utc)
    assert stamp == started


def test_the_status_can_be_decided_from_the_row_at_write_time(dbmod):
    """A save keeps a live or sold stage and drafts anything else -- judged
    on the row as it is under the lock, not as some earlier read saw it."""
    assert dbmod.upsert_listing("s1", DOC, status="sold", user_id="u1")
    seen = []

    def _sticky(current):
        seen.append(current)
        return current if current in ("sold", "published") else "draft"

    assert dbmod.mutate_listing_data("s1", lambda d: d | {"price": 5.0},
                                     status=_sticky, user_id="u1")
    assert seen == ["sold"]
    assert dbmod.get_listing("s1")["status"] == "sold"


def test_lists_carry_the_revision_too(dbmod):
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    assert dbmod.upsert_listing("s2", DOC, user_id="u1")
    assert dbmod.upsert_listing("s2", {**DOC, "price": 1.0}, user_id="u1")
    rows = {r["id"]: r["rev"] for r in dbmod.list_listings(user_id="u1")}
    assert rows == {"s1": 1, "s2": 2}
    picked = dbmod.get_listings(["s2"], "u1")
    assert picked[0]["rev"] == 2


def test_a_plain_write_racing_a_locked_one_still_moves_the_revision(
        dbmod, monkeypatch):
    """A write with no `expect_rev` reads the row without the lock. When a
    locked write lands between that read and its own, both used to write
    the revision read plus one: two different documents under one revision,
    and a client holding the first passed If-Match against the second and
    put its copy over it. The increment is made by the database, against
    the row as it is when the write lands."""
    assert dbmod.upsert_listing("s1", DOC, user_id="u1")
    start = _rev(dbmod, "s1")
    real_now = dbmod._now
    between: list = []

    def _now():
        # upsert_listing reads the row, then takes the time to write it.
        if not between:
            between.append(None)  # once: the locked write takes the time too
            between[0] = dbmod.mutate_listing_data(
                "s1", lambda d: d | {"title": "Blue lamp, retitled"},
                user_id="u1")
        return real_now()
    monkeypatch.setattr(dbmod, "_now", _now)

    assert dbmod.upsert_listing("s1", {**DOC, "price": 12.0},
                                status="published", user_id="u1")

    [locked] = between
    assert locked.rev == start + 1
    row = dbmod.get_listing("s1")
    assert row["listing"]["price"] == 12.0
    assert row["rev"] == start + 2
