"""A day's error archive is replaced only by a write that could read it.

Each write of a day's archive merges what the object already holds with the
fresh rows, so a second boot on the same day adds to the archive instead of
shrinking it (test_a_second_boot_does_not_shrink_the_error_archive). But the
merge treated every failure to read the object as "nothing there yet": a
timeout or an unreachable bucket, and the write that followed replaced the
day's archive with the fresh rows alone. Every failure an earlier write had
archived that the table no longer holds was gone -- during exactly the
degraded window an incident review asks about, and more likely now that the
bucket client fails fast by design.

Only an object that is not there (S3 and R2 answer NoSuchKey, a HEAD a bare
404) is nothing to keep. A read that fails in any other way skips the write,
and the archive keeps what it had. An object that WAS read but holds no
bundle is still replaced (test_a_second_boot_does_not_shrink_the_error_archive
pins that): its bytes are known, and nothing in them can be kept.
"""
from __future__ import annotations

import datetime as dt
import gzip
import json

import pytest

pytest.importorskip("sqlalchemy")
botocore_exceptions = pytest.importorskip("botocore.exceptions")

from backend import objstore  # noqa: E402
from backend.services import logarchive  # noqa: E402

ClientError = botocore_exceptions.ClientError
DAY = dt.date(2026, 12, 18)
KEY = logarchive.key_for(DAY)


def _missing(code="NoSuchKey"):
    return ClientError({"Error": {"Code": code, "Message": "Not Found"}},
                       "GetObject")


@pytest.fixture
def bucket(monkeypatch):
    held: dict[str, bytes] = {}
    reads: dict[str, Exception] = {}
    monkeypatch.setattr(objstore, "enabled", lambda: True)
    monkeypatch.setattr(objstore, "put_bytes",
                        lambda data, key, ctype: held.__setitem__(key, data))

    def _get(key):
        if key in reads:
            raise reads[key]
        if key not in held:
            raise _missing()
        return held[key]

    monkeypatch.setattr(objstore, "get_bytes", _get)
    return held, reads


def _feed(monkeypatch, rows):
    from backend import db
    monkeypatch.setattr(db, "error_events_list", lambda **_k: rows)


def _fingerprints(blob: bytes) -> set[str]:
    return {json.loads(line)["fingerprint"]
            for line in gzip.decompress(blob).decode().splitlines()}


def _archive_early(bucket, monkeypatch) -> None:
    """The first boot of the day archives a failure the table later loses."""
    held, _reads = bucket
    _feed(monkeypatch, [{"fingerprint": "early", "count": 2}])
    assert logarchive.archive_day(DAY) is True
    assert set(held) == {KEY}


@pytest.mark.parametrize("failure", [
    objstore.ObjectStoreUnavailable("the bucket did not answer in time"),
    ConnectionError("connection reset by peer"),
    TimeoutError("read timed out"),
    ClientError({"Error": {"Code": "InternalError", "Message": "We encountered "
                           "an internal error. Please try again."}}, "GetObject"),
    ClientError({"Error": {"Code": "AccessDenied", "Message": "Access Denied"}},
                "GetObject"),
], ids=["unavailable", "reset", "timeout", "internal-error", "access-denied"])
def test_a_read_that_fails_leaves_the_archive_as_it_was(bucket, monkeypatch,
                                                        failure):
    held, reads = bucket
    _archive_early(bucket, monkeypatch)
    before = held[KEY]

    _feed(monkeypatch, [{"fingerprint": "late", "count": 1}])
    reads[KEY] = failure
    assert logarchive.archive_day(DAY) is False

    assert held[KEY] == before
    assert _fingerprints(held[KEY]) == {"early"}


@pytest.mark.parametrize("code", ["NoSuchKey", "404"])
def test_a_day_with_nothing_archived_yet_is_written(bucket, monkeypatch, code):
    held, reads = bucket
    _feed(monkeypatch, [{"fingerprint": "first", "count": 1}])
    reads[KEY] = _missing(code)

    assert logarchive.archive_day(DAY) is True
    assert _fingerprints(held[KEY]) == {"first"}


def test_a_readable_archive_is_still_added_to(bucket, monkeypatch):
    held, _reads = bucket
    _archive_early(bucket, monkeypatch)

    _feed(monkeypatch, [{"fingerprint": "late", "count": 1}])
    assert logarchive.archive_day(DAY) is True
    assert _fingerprints(held[KEY]) == {"early", "late"}
