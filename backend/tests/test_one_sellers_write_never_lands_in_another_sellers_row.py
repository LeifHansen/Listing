"""A write that names one seller never lands in another seller's row.

Both listing writers -- the plain upsert and the locked mutation -- used to
decline to hand a row to a different owner and then overwrite its status,
title and document anyway. So any path that reached a row it did not own
wrote one seller's listing into another seller's account: two app logins
connected to the same eBay store re-imported their mirrors into each other's
rows on every sync, and a reserved `ebay-<item>` id claimed by a stranger
received the victim's whole import, which the victim then never saw.

The route checks stay the first line of defence. This is the last one: the
storage layer itself refuses, writes nothing, and says so, whatever the
caller got wrong. A write with no seller named (the system's own) and a row
nobody owns yet (a logged-out draft) behave exactly as before.
"""
from __future__ import annotations

import logging

import pytest

pytest.importorskip("sqlalchemy")

MINE = {"title": "Vintage lamp - REWIRED, tested", "price": 30.0,
        "purchase_price": 12.5, "dirty_fields": ["title"]}
THEIRS = {"title": "Vintage lamp", "price": 30.0}


def _row(db, rid):
    rec = db.get_listing(rid)
    assert rec is not None
    return rec


def test_an_upsert_naming_another_seller_writes_nothing(dbmod, caplog):
    assert dbmod.upsert_listing("ebay-111", MINE, status="published",
                                user_id="alice")
    before = _row(dbmod, "ebay-111")

    with caplog.at_level(logging.WARNING):
        landed = dbmod.upsert_listing("ebay-111", THEIRS, status="draft",
                                      user_id="bob")

    assert landed is False
    after = _row(dbmod, "ebay-111")
    assert after["user_id"] == "alice"
    assert after["status"] == "published"
    assert after["listing"] == MINE
    assert after["updated_at"] == before["updated_at"]
    assert any("another seller" in r.getMessage() for r in caplog.records)


def test_a_locked_mutation_naming_another_seller_writes_nothing(dbmod):
    assert dbmod.upsert_listing("ebay-222", MINE, status="published",
                                user_id="alice")

    seen = []

    def _edit(data):
        seen.append(dict(data))
        return {**data, "title": "Bob's title"}

    result = dbmod.mutate_listing_data("ebay-222", _edit, status="draft",
                                       user_id="bob")

    assert result is None
    # Refused before the caller's function ever saw the other seller's data.
    assert seen == []
    after = _row(dbmod, "ebay-222")
    assert after["user_id"] == "alice"
    assert after["status"] == "published"
    assert after["listing"]["title"] == MINE["title"]


def test_the_owner_still_writes_their_own_row(dbmod):
    assert dbmod.upsert_listing("s1", THEIRS, user_id="alice")
    assert dbmod.upsert_listing("s1", {**THEIRS, "price": 25.0},
                                status="draft", user_id="alice")
    assert dbmod.mutate_listing_data(
        "s1", lambda d: {**d, "quantity": 2}, user_id="alice")
    row = _row(dbmod, "s1")
    assert row["listing"]["price"] == 25.0
    assert row["listing"]["quantity"] == 2


def test_a_row_nobody_owns_is_still_claimed_by_its_first_seller(dbmod):
    """A logged-out draft becomes the account's when its seller signs in and
    saves it -- by either writer."""
    assert dbmod.upsert_listing("anon1", THEIRS)           # nobody's
    assert _row(dbmod, "anon1")["user_id"] is None
    assert dbmod.upsert_listing("anon1", {**THEIRS, "price": 20.0},
                                user_id="alice")
    assert _row(dbmod, "anon1")["user_id"] == "alice"

    assert dbmod.upsert_listing("anon2", THEIRS)
    assert dbmod.mutate_listing_data("anon2", lambda d: d | {"quantity": 3},
                                     user_id="bob")
    assert _row(dbmod, "anon2")["user_id"] == "bob"


def test_a_write_that_names_no_seller_is_unchanged(dbmod):
    """The system's own writes (a sweep, a webhook) name nobody, and land on
    whichever row they are pointed at, exactly as before."""
    assert dbmod.upsert_listing("s2", MINE, status="published",
                                user_id="alice")
    assert dbmod.upsert_listing("s2", {**MINE, "price": 9.0},
                                status="published")
    assert dbmod.mutate_listing_data("s2", lambda d: d | {"quantity": 4})
    row = _row(dbmod, "s2")
    assert row["user_id"] == "alice"
    assert row["listing"]["price"] == 9.0
    assert row["listing"]["quantity"] == 4
