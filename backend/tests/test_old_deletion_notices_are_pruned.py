"""A finished eBay deletion notice does not stay for ever.

eBay sends an account-deletion notice for every eBay account that closes, one
or two a minute, and almost none of them are about users of this app. Every
notice was kept for ever, in state `no_match`, with nothing anywhere deleting
from the table: half a million to a million rows a year, each one about a
person who asked to be forgotten.

A notice that has been carried out (`done` or `no_match`) now goes
DELETION_NOTICE_TTL_DAYS (30) after it finished, and the drain pass is what
prunes. A notice not yet carried out (`pending`, `failed`) is a promise not
yet kept and is never pruned, at any age. A redelivery of a pruned notice is
recorded afresh and carried out again, which is harmless: the purge finds
nothing left to erase.
"""
from __future__ import annotations

import datetime as dt

import pytest
from sqlalchemy import select, update

pytest.importorskip("sqlalchemy")

from backend import config, errors  # noqa: E402
from backend.services import deletion_queue  # noqa: E402


def _record(db, nid: str, state: str = "pending") -> None:
    assert db.record_deletion_notice(nid, f"ebay-{nid}", "digest") == "new"
    if state != "pending":
        db.finish_deletion_notice(nid, state, "")


def _age(db, nid: str, days: float) -> None:
    """Move a notice's dates `days` into the past."""
    then = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)
    with db.Session(db._get_engine()) as s:
        row = s.get(db.DeletionNotice, nid)
        row.received_at = then
        if row.completed_at is not None:
            row.completed_at = then
        s.commit()


def _held(db) -> set[str]:
    with db.Session(db._get_engine()) as s:
        return set(s.execute(
            select(db.DeletionNotice.notification_id)).scalars().all())


def test_a_notice_finished_long_ago_is_removed(dbmod):
    _record(dbmod, "done-old", "done")
    _record(dbmod, "nomatch-old", "no_match")
    _age(dbmod, "done-old", 31)
    _age(dbmod, "nomatch-old", 31)

    assert dbmod.prune_deletion_notices(30) == 2
    assert _held(dbmod) == set()


def test_a_notice_finished_recently_is_kept(dbmod):
    _record(dbmod, "done-new", "done")
    _age(dbmod, "done-new", 5)

    assert dbmod.prune_deletion_notices(30) == 0
    assert _held(dbmod) == {"done-new"}


def test_a_notice_still_owed_is_kept_at_any_age(dbmod):
    _record(dbmod, "pending-ancient")
    _record(dbmod, "failed-ancient", "failed")
    _age(dbmod, "pending-ancient", 400)
    _age(dbmod, "failed-ancient", 400)

    assert dbmod.prune_deletion_notices(30) == 0
    assert _held(dbmod) == {"pending-ancient", "failed-ancient"}


def test_a_large_backlog_is_pruned_in_batches(dbmod):
    """The first prune after this ships meets every notice eBay ever sent."""
    then = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=90)
    with dbmod.Session(dbmod._get_engine()) as s:
        s.add_all([dbmod.DeletionNotice(
            notification_id=f"n{i:05d}", ebay_user_id="", state="no_match",
            payload_digest="d", received_at=then, completed_at=then)
            for i in range(1_234)])
        s.commit()

    assert dbmod.prune_deletion_notices(30) == 1_234
    assert _held(dbmod) == set()


def test_a_ttl_of_zero_keeps_everything(dbmod):
    """The retention period is the owner's legal choice; 0 means keep."""
    _record(dbmod, "done-old", "done")
    _age(dbmod, "done-old", 400)

    assert dbmod.prune_deletion_notices(0) == 0
    assert _held(dbmod) == {"done-old"}


def test_a_table_that_cannot_be_read_is_not_reported_as_pruned(dbmod,
                                                                monkeypatch):
    dbmod._get_engine()

    def down():
        raise RuntimeError("database unreachable")
    monkeypatch.setattr(dbmod, "_get_engine", down)

    with pytest.raises(errors.StorageUnavailable):
        dbmod.prune_deletion_notices(30)


# --------------------------------------------------------- the pass prunes

@pytest.fixture
def queue(dbmod, monkeypatch):
    monkeypatch.setattr(deletion_queue, "db", dbmod)
    monkeypatch.setattr(deletion_queue.ebay_deletion, "db", dbmod)
    monkeypatch.setattr(config, "DELETION_NOTICE_TTL_DAYS", 30, raising=False)
    return dbmod


def test_the_drain_pass_prunes_what_finished_long_ago(queue):
    _record(queue, "done-old", "done")
    _record(queue, "done-new", "done")
    _age(queue, "done-old", 31)

    deletion_queue.run_pending(purge_media=lambda _lid: None)

    assert _held(queue) == {"done-new"}


def test_a_failed_prune_does_not_fail_the_pass(queue, monkeypatch):
    def boom(_days):
        raise errors.StorageUnavailable("down")
    monkeypatch.setattr(queue, "prune_deletion_notices", boom)

    assert deletion_queue.run_pending(purge_media=lambda _lid: None) == {
        "media": 0, "notices": 0}


def test_a_redelivery_after_pruning_is_carried_out_again(queue):
    _record(queue, "n-1", "no_match")
    _age(queue, "n-1", 31)
    deletion_queue.run_pending(purge_media=lambda _lid: None)
    assert _held(queue) == set()

    # eBay sends the same notice again: it is new to us now, and is done.
    assert queue.record_deletion_notice("n-1", "ebay-n-1", "digest") == "new"
    deletion_queue.run_pending(purge_media=lambda _lid: None)

    with queue.Session(queue._get_engine()) as s:
        row = s.get(queue.DeletionNotice, "n-1")
        assert (row.state, row.ebay_user_id) == ("no_match", "")


def test_pruning_keeps_its_hands_off_the_unfinished(queue):
    _record(queue, "failed-old", "failed")
    with queue.Session(queue._get_engine()) as s:
        s.execute(update(queue.DeletionNotice)
                  .values(received_at=dt.datetime(2020, 1, 1,
                                                  tzinfo=dt.timezone.utc)))
        s.commit()

    deletion_queue.run_pending(purge_media=lambda _lid: None)

    assert "failed-old" in _held(queue)
