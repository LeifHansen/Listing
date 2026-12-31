"""A bucket that is down ends the photo half of the erasure pass.

When R2 is unreachable every purge fails the same way, and each failure
used to cost a full attempt: the pass walked the whole queue, waited out a
timeout per row, and charged every row an attempt for an outage that was
nobody's purge. Three refusals in a row from the bucket itself is the
signal; the rest of the queue waits for the next pass untouched.

What still runs: a failure that is not the bucket (one prefix refused, a
local error) does not count towards the three, and the eBay notices, whose
erasure is database rows first, are still carried out.
"""
from __future__ import annotations

import pytest

from backend import objstore
from backend.services import deletion_queue


@pytest.fixture()
def store(dbmod):
    return dbmod


def _owe(db, user_id, ids):
    with db.Session(db._get_engine()) as s:
        db._queue_media_purges(s, user_id, ids)
        s.commit()


def test_three_bucket_failures_in_a_row_end_the_photo_pass(store):
    _owe(store, "gone", [f"l{i}" for i in range(10)])
    tried: list[str] = []

    def down(lid):
        tried.append(lid)
        raise objstore.ObjectStoreUnavailable("R2 unreachable")

    out = deletion_queue.run_pending(purge_media=down)

    assert len(tried) == 3, f"the pass kept trying a bucket that was down: {len(tried)}"
    assert out["media"] == 0
    rows = store.pending_media_purges()
    assert len(rows) == 10, "a row was dropped during an outage"
    assert sorted(r["attempts"] for r in rows) == [0] * 7 + [1] * 3, (
        "rows that were never tried were charged an attempt")


def test_a_failure_that_is_not_the_bucket_does_not_count(store):
    """One prefix the bucket refuses is that prefix's problem, not an outage."""
    _owe(store, "gone", [f"l{i}" for i in range(6)])
    tried: list[str] = []

    def picky(lid):
        tried.append(lid)
        raise RuntimeError("AccessDenied")

    deletion_queue.run_pending(purge_media=picky)

    assert len(tried) == 6


def test_a_bucket_that_recovers_mid_pass_is_not_given_up_on(store):
    _owe(store, "gone", [f"l{i}" for i in range(6)])
    tried: list[str] = []

    def flaky(lid):
        tried.append(lid)
        if len(tried) % 2:
            raise objstore.ObjectStoreUnavailable("blip")

    deletion_queue.run_pending(purge_media=flaky)

    assert len(tried) == 6, "two blips with a success between them ended the pass"


def test_the_notices_still_run_while_the_bucket_is_down(store, monkeypatch):
    """eBay's notice is carried out by deleting rows; the photos it leaves
    stay queued. A bucket outage must not hold the rows up too."""
    _owe(store, "gone", [f"l{i}" for i in range(4)])
    store.record_deletion_notice("n-1", "EBAYUSER-1", "digest")
    seen: list[str] = []
    monkeypatch.setattr(deletion_queue.ebay_deletion, "purge",
                        lambda uid, purge_media=None: seen.append(uid) or {
                            "users": 0, "listings": 0, "state": "no_match"})

    def down(_lid):
        raise objstore.ObjectStoreUnavailable("R2 unreachable")

    out = deletion_queue.run_pending(purge_media=down)

    assert seen == ["EBAYUSER-1"]
    assert out["notices"] == 1
