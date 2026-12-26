"""A prefix the bucket answers for and will not delete is that prefix's
problem, not an outage.

The erasure pass ends its photo half after three purges in a row refused by
the bucket itself (config.ERASURE_BUCKET_DOWN_AFTER): an unreachable bucket
fails every row the same way, and charging each of them for it was wrong.
But the purge the queue really runs, main._purge_session_images, reports
EVERY failure of the bucket as ObjectStoreUnavailable, including a bulk
delete that answered and refused the keys under one prefix. So the three
"outage" refusals were usually three stuck prefixes: five hundred of them
ahead of a newly deleted account ended every pass after three rows, and the
account behind them waited about a hundred and sixty housekeeping passes,
three weeks, for an erasure the seller had already been told was done.

These run the real purge against a fake R2 client, so the exception the
queue sees is the one production raises.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from backend import main, objstore
from backend.services import deletion_queue


@pytest.fixture()
def store(dbmod):
    return dbmod


class _R2:
    """One photo under every prefix. A bulk delete answers, refusing every
    key under the prefixes in `refuses`; `unreachable` fails the listing the
    way a bucket that cannot be reached does."""

    def __init__(self, refuses=(), unreachable=False):
        self.refuses = set(refuses)
        self.unreachable = unreachable
        self.asked: list[str] = []      # every prefix a purge asked about
        self.deleted: list[str] = []

    def get_paginator(self, _name):
        r2 = self

        class _Pages:
            def paginate(self, Bucket, Prefix):
                r2.asked.append(Prefix)
                if r2.unreachable:
                    raise ConnectionError(
                        "Could not connect to the endpoint URL")
                return [{"Contents": [{"Key": f"{Prefix}optimized/img_000.jpg"}]}]

        return _Pages()

    def delete_objects(self, Bucket, Delete):
        keys = [o["Key"] for o in Delete["Objects"]]
        if keys[0].split("/")[1] in self.refuses:
            return {"Errors": [{"Key": k, "Code": "AccessDenied",
                                "Message": "Access Denied"} for k in keys]}
        self.deleted.extend(keys)
        return {}


@pytest.fixture()
def r2(monkeypatch):
    def install(**kw):
        bucket = _R2(**kw)
        monkeypatch.setattr(objstore, "_get_client", lambda: bucket)
        monkeypatch.setattr(objstore.config, "R2_BUCKET", "test-bucket")
        return bucket
    return install


def _owe(db, user_id, ids):
    with db.Session(db._get_engine()) as s:
        db._queue_media_purges(s, user_id, ids)
        s.commit()


def _run():
    return deletion_queue.run_pending(purge_media=main._purge_session_images)


def test_refused_prefixes_do_not_end_the_photo_pass(store, r2):
    stuck = [f"stuck-{i}" for i in range(5)]
    _owe(store, "gone-1", stuck)
    _owe(store, "gone-2", ["z-fine-1"])     # queued later, and last by name
    bucket = r2(refuses=stuck)

    out = _run()

    assert "sessions/z-fine-1/" in bucket.asked, (
        "three prefixes the bucket refused were taken for an outage and the "
        "erasure behind them was never attempted")
    assert out["media"] == 1
    left = {r["listing_id"]: r["attempts"] for r in store.pending_media_purges()}
    assert left == {lid: 1 for lid in stuck}, (
        "a refused prefix must stay owed, charged one attempt")


def test_five_hundred_refused_prefixes_do_not_block_the_501st(store, r2):
    stuck = [f"stuck-{i:03d}" for i in range(500)]
    _owe(store, "gone-1", stuck)
    bucket = r2(refuses=stuck)
    _run()                                  # every one of them is refused

    _owe(store, "gone-2", ["fresh-1"])      # somebody deletes later
    _run()                                  # the next pass

    assert "sessions/fresh-1/optimized/img_000.jpg" in bucket.deleted, (
        "an account deleted after five hundred refused prefixes was not "
        "erased by the next pass")


def test_a_bucket_that_cannot_be_reached_still_ends_the_photo_pass(store, r2):
    """The other half: the fix must not turn a real outage back into a walk
    of the whole queue that charges every row."""
    _owe(store, "gone-1", [f"l{i}" for i in range(10)])
    bucket = r2(unreachable=True)

    out = _run()

    assert len(bucket.asked) == 3, (
        f"the pass kept asking a bucket it could not reach: {len(bucket.asked)}")
    assert out["media"] == 0
    rows = store.pending_media_purges()
    assert sorted(r["attempts"] for r in rows) == [0] * 7 + [1] * 3
