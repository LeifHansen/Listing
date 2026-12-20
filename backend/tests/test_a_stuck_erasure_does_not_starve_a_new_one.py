"""A purge that keeps failing must not stand in front of every other one.

The erasure queue read its work oldest first, five hundred rows at a time,
and a row that failed kept its place at the front. So five hundred photos
the bucket would not delete -- one large account whose prefix R2 refused,
say -- filled every page, every pass, for ever: the account deleted after
them was never even attempted, and the seller had already been told their
photos were gone. The same shape held for eBay's deletion notices.

It also stopped after one page. An account with 1,300 listings needed three
housekeeping passes, three hours apart, to finish an erasure that had
already been promised.

What protects it now: the queue is read least-tried first, a row that
failed waits before it is tried again (fifteen minutes, doubling, never
more than a day), one pass keeps reading pages until a page finishes
nothing or its time is spent, and boot and the operator's "run now" bring
every row forward.
"""
from __future__ import annotations

import datetime as dt
import threading

import pytest

from backend.services import deletion_queue


@pytest.fixture()
def store(dbmod):
    return dbmod


class _Clock:
    """The database's clock, moved by hand, so a retry delay is something a
    test can wait out without sleeping."""

    def __init__(self, monkeypatch, db):
        self.now = dt.datetime(2026, 12, 1, 12, 0, tzinfo=dt.timezone.utc)
        monkeypatch.setattr(db, "_now", lambda: self.now)

    def advance(self, **delta):
        self.now += dt.timedelta(**delta)


def _owe(db, user_id: str, listing_ids: list[str]) -> None:
    """Rows exactly as delete_user writes them, without building an account
    of a thousand listings first."""
    with db.Session(db._get_engine()) as s:
        db._queue_media_purges(s, user_id, listing_ids)
        s.commit()


class _Bucket:
    """A purge that refuses some prefixes for ever and erases the rest."""

    def __init__(self, refuses=()):
        self.refuses = set(refuses)
        self.tried: list[str] = []
        self.purged: list[str] = []

    def __call__(self, listing_id: str) -> None:
        self.tried.append(listing_id)
        if listing_id in self.refuses:
            raise RuntimeError("AccessDenied")
        self.purged.append(listing_id)


# ------------------------------------------------------------- the order

def test_five_hundred_rows_that_never_succeed_do_not_block_the_501st(store):
    stuck = [f"stuck-{i:03d}" for i in range(500)]
    _owe(store, "gone-1", stuck)
    bucket = _Bucket(refuses=stuck)
    deletion_queue.run_pending(purge_media=bucket)   # every one of them fails

    _owe(store, "gone-2", ["fresh-1"])               # somebody deletes later
    deletion_queue.run_pending(purge_media=bucket)   # the next pass

    assert "fresh-1" in bucket.purged, (
        "an erasure requested after five hundred stuck ones was never even "
        "attempted")


def test_the_new_one_goes_first_even_once_the_stuck_ones_are_due(store,
                                                                  monkeypatch):
    """The wait is not what protects it on its own: a day later the stuck
    rows are due again, and the row nobody has tried yet still comes first."""
    clock = _Clock(monkeypatch, store)
    stuck = [f"stuck-{i:03d}" for i in range(500)]
    _owe(store, "gone-1", stuck)
    bucket = _Bucket(refuses=stuck)
    deletion_queue.run_pending(purge_media=bucket)

    clock.advance(days=2)
    _owe(store, "gone-2", ["fresh-1"])
    bucket.tried.clear()
    deletion_queue.run_pending(purge_media=bucket)

    assert bucket.tried[0] == "fresh-1"
    assert "fresh-1" in bucket.purged


def test_a_notice_that_keeps_failing_does_not_hold_up_a_new_one(store,
                                                               monkeypatch):
    old = dt.datetime(2026, 11, 1, tzinfo=dt.timezone.utc)
    with store.Session(store._get_engine()) as s:
        s.execute(store.DeletionNotice.__table__.insert(), [
            {"notification_id": f"stuck-{i:03d}", "ebay_user_id": f"STUCK-{i}",
             "state": "failed", "attempts": 1, "payload_digest": "",
             "last_error": "db unavailable", "received_at": old}
            for i in range(500)])
        s.commit()
    store.record_deletion_notice("n-new", "FRESH", "digest")

    seen: list[str] = []

    def purge(uid, purge_media=None):
        seen.append(uid)
        if uid.startswith("STUCK"):
            return {"users": 0, "listings": 0, "state": "failed",
                    "error": "db unavailable"}
        return {"users": 0, "listings": 0, "state": "no_match"}

    monkeypatch.setattr(deletion_queue.ebay_deletion, "purge", purge)
    deletion_queue.run_pending(purge_media=lambda _l: None)

    assert "FRESH" in seen, "a new deletion notice waited behind 500 stuck ones"
    assert [n["notification_id"] for n in store.pending_deletion_notices(1000)
            if n["notification_id"] == "n-new"] == []


# ------------------------------------------------------------- the pages

def test_one_pass_drains_more_than_one_page(store):
    ids = [f"big-{i:04d}" for i in range(1300)]
    _owe(store, "gone", ids)
    bucket = _Bucket()

    out = deletion_queue.run_pending(purge_media=bucket)

    assert out["media"] == 1300, "one pass stopped after the first page"
    assert sorted(bucket.purged) == ids
    assert store.count_pending_media_purges() == 0


def test_a_pass_stops_when_its_time_is_spent(store, monkeypatch):
    """The pass runs at boot and every few hours; a backlog of slow deletes
    must not hold it for an afternoon."""
    _owe(store, "gone", [f"l{i}" for i in range(5)])
    now = [0.0]
    monkeypatch.setattr(deletion_queue, "_clock", lambda: now[0])
    monkeypatch.setattr(deletion_queue.config, "ERASURE_PASS_SECONDS", 300)

    def slow(_lid):
        now[0] += 200          # each delete takes 200 "seconds"

    out = deletion_queue.run_pending(purge_media=slow)

    assert out["media"] == 2
    assert store.count_pending_media_purges() == 3, "the rest stay owed"


# --------------------------------------------------------------- the wait

def test_a_failed_purge_waits_before_it_is_tried_again(store, monkeypatch):
    clock = _Clock(monkeypatch, store)
    _owe(store, "gone", ["l1"])
    bucket = _Bucket(refuses=["l1"])

    deletion_queue.run_pending(purge_media=bucket)
    deletion_queue.run_pending(purge_media=bucket)        # straight away
    assert bucket.tried == ["l1"], "a purge that had just failed was retried at once"

    clock.advance(minutes=16)
    deletion_queue.run_pending(purge_media=bucket)
    assert bucket.tried == ["l1", "l1"], "the wait never ended"


def test_the_wait_doubles_and_never_passes_a_day(store):
    delay = store.erasure_retry_delay
    assert delay(1, 1.0) == dt.timedelta(minutes=15)
    assert delay(2, 1.0) == dt.timedelta(minutes=30)
    assert delay(3, 1.0) == dt.timedelta(hours=1)
    assert delay(7, 1.0) == dt.timedelta(hours=16)
    assert delay(8, 1.0) == dt.timedelta(hours=24)
    assert delay(10_000, 1.0) == dt.timedelta(hours=24)
    # Jitter takes up to half off, so a crowd that failed together spreads.
    assert delay(1, 0.0) == dt.timedelta(minutes=7, seconds=30)
    assert dt.timedelta(minutes=7, seconds=30) <= delay(1) <= dt.timedelta(minutes=15)


def test_the_operator_and_boot_do_not_wait_out_the_delay(store, monkeypatch):
    _Clock(monkeypatch, store)
    _owe(store, "gone", ["l1"])
    deletion_queue.run_pending(purge_media=_Bucket(refuses=["l1"]))

    assert deletion_queue.make_everything_due() is True
    bucket = _Bucket()
    deletion_queue.run_pending(purge_media=bucket)

    assert bucket.purged == ["l1"]


def test_a_failed_notice_waits_too(store, monkeypatch):
    """The old comment promised a failed notice "stops being retried every
    pass". Nothing did that; it was re-read on every pass, first in line."""
    clock = _Clock(monkeypatch, store)
    store.record_deletion_notice("n-1", "EBAYUSER-1", "digest")
    seen: list[str] = []
    monkeypatch.setattr(deletion_queue.ebay_deletion, "purge",
                        lambda uid, purge_media=None: seen.append(uid) or {
                            "users": 0, "listings": 0, "state": "failed",
                            "error": "db unavailable"})

    deletion_queue.run_pending(purge_media=lambda _l: None)
    deletion_queue.run_pending(purge_media=lambda _l: None)
    assert seen == ["EBAYUSER-1"]

    clock.advance(minutes=16)
    deletion_queue.run_pending(purge_media=lambda _l: None)
    assert seen == ["EBAYUSER-1", "EBAYUSER-1"]
    # Still owed, still visible to the operator.
    assert [n["notification_id"] for n in store.pending_deletion_notices()] == ["n-1"]


# ----------------------------------------------------- one pass at a time

def test_two_passes_at_once_do_not_both_run(store):
    """Boot starts the pass on its own thread, and the housekeeping loop's
    first turn starts it again a moment later. Two passes reading the same
    rows purge the same prefixes twice and count each other's failures."""
    _owe(store, "gone", ["l1", "l2"])
    inside = threading.Event()
    release = threading.Event()
    calls: list[str] = []

    def slow(lid):
        calls.append(lid)
        inside.set()
        release.wait(2)

    first: list[dict] = []
    t = threading.Thread(
        target=lambda: first.append(deletion_queue.run_pending(purge_media=slow)))
    t.start()
    assert inside.wait(5)
    second = deletion_queue.run_pending(purge_media=slow)
    release.set()
    t.join(10)

    assert second["media"] == 0 and second["notices"] == 0
    assert second.get("already_running") is True
    assert sorted(calls) == ["l1", "l2"], "the same purge ran twice at once"
    assert first and first[0]["media"] == 2


def test_a_pass_that_stood_down_is_not_lost(store):
    """The pass that was already running goes round once more for the one
    that stood down, so an account deleted mid-pass is not left for the
    next housekeeping turn hours later."""
    _owe(store, "gone-1", ["l1"])
    inside = threading.Event()
    release = threading.Event()
    calls: list[str] = []

    def slow(lid):
        calls.append(lid)
        if lid == "l1":
            inside.set()
            release.wait(2)

    t = threading.Thread(target=lambda: deletion_queue.run_pending(purge_media=slow))
    t.start()
    assert inside.wait(5)
    _owe(store, "gone-2", ["late"])                 # deleted mid-pass
    deletion_queue.run_pending(purge_media=slow)    # stands down
    release.set()
    t.join(10)

    assert "late" in calls
    assert store.count_pending_media_purges() == 0
