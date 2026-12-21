"""A daily copy of the error log in object storage.

The `error_events` table is pruned (ERROR_TTL_DAYS, 30 by default) so that a
fixed bug stops being listed forever, and Fly's own retained log window is
measured in hours. Between them, nothing in this system remembers what
production was doing two months ago. That is fine for triage and wrong for the
questions asked after an incident: was this happening before the deploy, is
this the same failure as the one in July, how long had it been building.

So once a day the distinct failures seen in the last day are written to R2 as
gzipped JSONL. Small — one line per DISTINCT failure, not per occurrence — and
already redacted, because everything in the row went through redact.scrub on
the way in.

It writes under its own `ops/` prefix, and that is load-bearing rather than
tidy. `sessions/` is walked by objstore.delete_prefix during the reclaim
sweep, and by the strict delete an account erasure runs. A log archive under
that prefix would be destroyed by housekeeping AND would place log data inside
the scope of somebody's right-to-erasure request — wrong in both directions.

Best-effort throughout. R2 being unreachable is not a reason to fail anything;
the table is still the live record and the next day's pass will run.

What a day's object holds (package media-pipeline): the failures whose
first..last sighting overlaps that day, and nothing that names a person. The
read used to be "everything seen in the 48 hours before now", which filed
three calendar days under one day's key. And an archived row kept the
`user_id` of the seller who hit it, in a bucket no erasure reaches and
nothing prunes; it is dropped here, and the route loses its query string and
any ids in it. The live table keeps the id for triage until the account is
deleted (db.delete_user blanks it).
"""
from __future__ import annotations

import datetime as _dt
import gzip
import json
import math
from typing import Optional

from .. import objstore
from ..config import log
from ..redact import scrub

PREFIX = "ops/errors"
# One line per distinct failure, so a busy day is hundreds of lines rather
# than the millions a per-occurrence log would be. The cap is a backstop
# against a pathological day, not an expected limit.
MAX_ROWS = 5000


def key_for(day: _dt.date) -> str:
    """`ops/errors/YYYY/MM/DD.jsonl.gz` — sorted by date when listed."""
    return f"{PREFIX}/{day:%Y/%m/%d}.jsonl.gz"


def bundle(rows: list[dict]) -> bytes:
    """The rows as gzipped JSONL. One JSON object per line, so the archive can
    be read a line at a time without parsing the whole file. Each row as the
    archive keeps it (see _for_archive)."""
    body = "\n".join(json.dumps(_for_archive(row), separators=(",", ":"),
                                default=str)
                     for row in rows[:MAX_ROWS])
    return gzip.compress(body.encode("utf-8"))


def _for_archive(row: dict) -> dict:
    """A row without what ties it to a person: no `user_id`, and a route
    with its query string and fragment cut and ids replaced. Applied to the
    rows an earlier write kept too, so rewriting a day cleans it."""
    out = {k: v for k, v in row.items() if k != "user_id"}
    if out.get("route"):
        path = str(out["route"]).split("#", 1)[0].split("?", 1)[0]
        out["route"] = scrub(path, max_len=200)[:200]
    return out


def _when(value) -> Optional[_dt.datetime]:
    """A row's timestamp as an aware datetime, or None. The table hands
    SQLite's back without a zone; they are UTC."""
    if not value:
        return None
    try:
        at = (value if isinstance(value, _dt.datetime)
              else _dt.datetime.fromisoformat(str(value)))
    except (TypeError, ValueError):
        return None
    return at if at.tzinfo else at.replace(tzinfo=_dt.timezone.utc)


def _on_day(row: dict, start: _dt.datetime, end: _dt.datetime) -> bool:
    """Whether the row was seen during [start, end): its first..last span
    overlaps the day. A failure seen on several days is in each day's file,
    which is right. A row whose dates cannot be read is kept: filed under
    the wrong day is better than lost."""
    first, last = _when(row.get("first_seen")), _when(row.get("last_seen"))
    if first is None and last is None:
        return True
    first, last = first or last, last or first
    return first < end and last >= start


# What the bucket answers for an object that is not there: a GET says
# NoSuchKey, a HEAD a bare 404. Every other failure is a read that failed.
_NOT_THERE = frozenset({"NoSuchKey", "404", "NotFound"})


def _not_there(exc: Exception) -> bool:
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        return False
    return str((response.get("Error") or {}).get("Code", "")) in _NOT_THERE


def _with_what_is_there(key: str, rows: list[dict]) -> list[dict]:
    """`rows` plus every row an earlier write of `key` holds that they do
    not, one per fingerprint, the fresh read winning.

    The writer archives "yesterday" on EVERY boot, over the 48 hours before
    now, so a deploy late in the day used to overwrite the object with a
    window that had moved on: a failure seen early yesterday and not since
    was in the first write and in neither file after the second.

    Nothing to keep is an object that is not there, or one that was read
    and holds no bundle (damaged: the write replaces it, as it always did).
    A read that FAILED -- the bucket unreachable, a timeout, a refusal --
    RAISES, and archive_day writes nothing: a write that could not read the
    day's object would replace it with the fresh rows alone, losing every
    failure an earlier write archived that the table no longer holds."""
    try:
        raw = objstore.get_bytes(key)
    except Exception as exc:  # noqa: BLE001 - told apart just below
        if _not_there(exc):
            return rows
        raise
    try:
        old = gzip.decompress(raw).decode("utf-8")
    except Exception:  # noqa: BLE001 - read, and nothing usable in it
        return rows
    fresh = {str(r.get("fingerprint") or r.get("id") or "") for r in rows}
    kept = []
    for line in old.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if (isinstance(row, dict)
                and str(row.get("fingerprint") or row.get("id") or "") not in fresh):
            kept.append(row)
    return rows + kept


def archive_day(day: _dt.date | None = None) -> bool:
    """Write the distinct failures seen on `day` (yesterday, UTC, by
    default) to R2. Returns whether it landed.

    NEVER raises: this runs from the error writer's daily tick, and a failure
    to archive must not take down the thread that is recording live failures.
    """
    if not objstore.enabled():
        return False
    from .. import db

    try:
        now = _dt.datetime.now(_dt.timezone.utc)
        day = day or (now.date() - _dt.timedelta(days=1))
        start = _dt.datetime(day.year, day.month, day.day,
                             tzinfo=_dt.timezone.utc)
        end = start + _dt.timedelta(days=1)
        # Everything last seen since the day began, then only what the day
        # itself saw: a row last seen since may have started after it.
        since = max(1, math.ceil((now - start).total_seconds() / 3600))
        rows = [row for row in db.error_events_list(limit=MAX_ROWS,
                                                    since_hours=since)
                if _on_day(row, start, end)]
        if not rows:
            return False
        rows = _with_what_is_there(key_for(day), rows)
        objstore.put_bytes(bundle(rows), key_for(day), "application/gzip")
        log.info("logarchive: wrote %d error(s) to %s", len(rows), key_for(day))
        return True
    except Exception as exc:  # noqa: BLE001 - archiving is never load-bearing
        # debug, not warning: this runs inside the error writer, and a warning
        # here would be captured, queued, and reported as a new failure every
        # single day that R2 is unreachable.
        log.debug("logarchive: could not write the daily bundle: %s", exc)
        return False
