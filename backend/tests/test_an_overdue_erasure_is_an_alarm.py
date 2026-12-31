"""An erasure that has waited a day is an alarm, not one more row.

The compliance view listed what was owed and how many, and nothing else. A
backlog of twelve is a different thing when one of the twelve was promised a
month ago, and nothing on the page could say so: the rows carried no dates
and the counts carried no age. Erasures are promises made to a person, with
a clock on them, so the view now says how many are past a day (the hours are
a setting) and when the oldest one was asked for.
"""
from __future__ import annotations

import datetime as dt

import pytest


@pytest.fixture()
def store(dbmod, monkeypatch):
    clock = {"now": dt.datetime(2026, 12, 1, 9, 0, tzinfo=dt.timezone.utc)}
    monkeypatch.setattr(dbmod, "_now", lambda: clock["now"])
    dbmod.clock = clock
    return dbmod


def _owe(db, user_id, ids):
    with db.Session(db._get_engine()) as s:
        db._queue_media_purges(s, user_id, ids)
        s.commit()


def test_an_erasure_older_than_a_day_is_counted_as_overdue(store):
    first = store.clock["now"]
    _owe(store, "u1", ["l1", "l2"])
    store.record_deletion_notice("n-old", "EBAY-1", "digest")
    store.clock["now"] = first + dt.timedelta(hours=25)
    _owe(store, "u2", ["l3"])
    store.record_deletion_notice("n-new", "EBAY-2", "digest")

    got = store.erasure_overdue(hours=24)

    assert got["media_purges"] == 2
    assert got["deletion_notices"] == 1
    assert got["oldest_requested_at"] == first.isoformat()


def test_nothing_overdue_says_so_with_no_date(store):
    _owe(store, "u1", ["l1"])
    got = store.erasure_overdue(hours=24)
    assert got == {"media_purges": 0, "deletion_notices": 0,
                   "oldest_requested_at": None}


def test_a_finished_notice_is_not_overdue(store):
    store.record_deletion_notice("n-1", "EBAY-1", "digest")
    store.finish_deletion_notice("n-1", "done")
    store.clock["now"] += dt.timedelta(days=3)
    assert store.erasure_overdue(hours=24)["deletion_notices"] == 0


def test_an_unreadable_queue_is_not_reported_as_on_time(store, monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("connection reset by peer")
    monkeypatch.setattr(store, "Session", boom)
    with pytest.raises(store.StorageUnavailable):
        store.erasure_overdue(hours=24)


def test_the_compliance_view_carries_the_alarm(store, monkeypatch):
    pytest.importorskip("fastapi")
    # The admin router imports the cutout engine, which needs Pillow: the
    # lint-and-unit job installs neither, and runs this file's other tests.
    pytest.importorskip("PIL")
    from backend.routers import admin

    monkeypatch.setattr(admin.deps, "require_superadmin", lambda _r: {"id": "op"})
    first = store.clock["now"]
    _owe(store, "u1", ["l1"])
    store.clock["now"] = first + dt.timedelta(days=2)

    payload = admin.admin_compliance(None)

    assert payload["overdue"]["media_purges"] == 1
    assert payload["overdue"]["oldest_requested_at"] == first.isoformat()
    assert payload["overdue"]["hours"] == 24
    row = payload["media_purges"][0]
    assert row["requested_at"] == first.isoformat()
    assert "next_attempt_at" in row
