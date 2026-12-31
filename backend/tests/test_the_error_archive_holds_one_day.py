"""An archived day holds that day's failures, and not who hit them.

The archive is written for one day but took every row seen in the 48 hours
before NOW (a filter on `last_seen`), so one day's object held rows from three
calendar days: a probe found failures from the 17th, the 18th and the 19th in
the 18th's file. Someone reading the July 3rd archive after an incident was
reading July 2nd and 4th as well, with nothing to say which was which.

And each archived row kept its `user_id`, the one field that ties a failure to
a person, in a bucket that nothing prunes and no account erasure reaches. The
live table keeps it for triage and loses it when the account is deleted (see
test_a_deleted_account_leaves_no_trace_behind); the copy that outlives the
table keeps the bug and not the person. Its route keeps the path but not the
query string, and ids in it are replaced.
"""
from __future__ import annotations

import datetime as dt
import gzip
import json

import pytest

pytest.importorskip("sqlalchemy")
# A missing object is what boto3 raises for one: a ClientError, NoSuchKey.
ClientError = pytest.importorskip("botocore.exceptions").ClientError

from backend import objstore  # noqa: E402
from backend.services import logarchive  # noqa: E402

UTC = dt.timezone.utc
DAY = dt.date(2026, 12, 18)
SESSION = "0123456789abcdef0123456789abcdef"


@pytest.fixture
def bucket(monkeypatch):
    held: dict[str, bytes] = {}
    monkeypatch.setattr(objstore, "enabled", lambda: True)
    monkeypatch.setattr(objstore, "put_bytes",
                        lambda data, key, ctype: held.__setitem__(key, data))

    def _get(key):
        if key not in held:
            raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return held[key]

    monkeypatch.setattr(objstore, "get_bytes", _get)
    return held


def _rows(held, day=DAY) -> list[dict]:
    return [json.loads(line) for line in gzip.decompress(
        held[logarchive.key_for(day)]).decode().splitlines()]


def _at(day: dt.date, hour: int) -> str:
    return dt.datetime(day.year, day.month, day.day, hour, tzinfo=UTC).isoformat()


def _row(fp, first, last, **extra) -> dict:
    return {"fingerprint": fp, "first_seen": first, "last_seen": last,
            "count": 1, **extra}


def _feed(monkeypatch, rows, asked=None):
    from backend import db

    def _list(**kwargs):
        if asked is not None:
            asked.append(kwargs)
        return rows
    monkeypatch.setattr(db, "error_events_list", _list)


def test_a_day_holds_only_the_failures_seen_that_day(bucket, monkeypatch):
    before, after = DAY - dt.timedelta(days=1), DAY + dt.timedelta(days=1)
    _feed(monkeypatch, [
        _row("seventeenth", _at(before, 10), _at(before, 10)),
        _row("eighteenth", _at(DAY, 10), _at(DAY, 10)),
        _row("nineteenth", _at(after, 10), _at(after, 10)),
        # Seen on the 17th and again on the 19th: its span covers the 18th,
        # and a failure seen across days belongs in each day's file.
        _row("spans", _at(before, 10), _at(after, 10)),
    ])

    assert logarchive.archive_day(DAY) is True

    assert {r["fingerprint"] for r in _rows(bucket)} == {"eighteenth", "spans"}


def test_a_day_with_nothing_of_its_own_writes_nothing(bucket, monkeypatch):
    after = DAY + dt.timedelta(days=1)
    _feed(monkeypatch, [_row("nineteenth", _at(after, 1), _at(after, 2))])

    assert logarchive.archive_day(DAY) is False
    assert bucket == {}


def test_the_rows_are_read_from_far_enough_back(bucket, monkeypatch):
    """A day further back than yesterday still reads from its own start."""
    asked: list[dict] = []
    _feed(monkeypatch, [], asked)
    old = dt.datetime.now(UTC).date() - dt.timedelta(days=5)

    logarchive.archive_day(old)

    start = dt.datetime(old.year, old.month, old.day, tzinfo=UTC)
    hours_since = (dt.datetime.now(UTC) - start).total_seconds() / 3600
    assert asked and asked[0]["since_hours"] >= hours_since


def test_the_archive_does_not_name_the_account(bucket, monkeypatch):
    _feed(monkeypatch, [_row("aa11", _at(DAY, 9), _at(DAY, 9),
                             user_id="u-123")])

    logarchive.archive_day(DAY)

    [row] = _rows(bucket)
    assert "user_id" not in row
    assert "u-123" not in gzip.decompress(
        bucket[logarchive.key_for(DAY)]).decode()


def test_the_route_keeps_its_path_and_not_its_query(bucket, monkeypatch):
    _feed(monkeypatch, [_row(
        "aa11", _at(DAY, 9), _at(DAY, 9),
        route=f"/media/sessions/{SESSION}/optimized/img_000.jpg?t=abc#x")])

    logarchive.archive_day(DAY)

    [row] = _rows(bucket)
    assert row["route"] == "/media/sessions/<hex>/optimized/img_000.jpg"


def test_rows_an_earlier_write_kept_lose_the_account_too(bucket, monkeypatch):
    """An object written before this change still names people; the next
    write of that day rewrites what it keeps without them."""
    bucket[logarchive.key_for(DAY)] = gzip.compress(json.dumps(
        _row("old1", _at(DAY, 1), _at(DAY, 1), user_id="u-9",
             route="/api/x?token=secret")).encode())
    _feed(monkeypatch, [_row("new1", _at(DAY, 9), _at(DAY, 9))])

    logarchive.archive_day(DAY)

    rows = {r["fingerprint"]: r for r in _rows(bucket)}
    assert set(rows) == {"old1", "new1"}
    assert "user_id" not in rows["old1"]
    assert rows["old1"]["route"] == "/api/x"


def test_a_row_recorded_by_the_table_is_filed_under_its_day(dbmod,
                                                             monkeypatch,
                                                             bucket):
    """The table hands back SQLite's zone-less timestamps; they are UTC."""
    seen = dt.datetime(2026, 12, 18, 23, 30, tzinfo=UTC)
    monkeypatch.setattr(dbmod, "_now", lambda: seen)
    assert dbmod.record_error_event(fingerprint="aa11", message="x",
                                    user_id="u-1")

    assert logarchive.archive_day(dt.date(2026, 12, 17)) is False
    assert logarchive.archive_day(dt.date(2026, 12, 19)) is False
    assert logarchive.archive_day(DAY) is True
    assert [r["fingerprint"] for r in _rows(bucket)] == ["aa11"]
