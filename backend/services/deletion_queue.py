"""Finish the erasures that were promised and interrupted.

Two things in this app promise a deletion and then do the work afterwards:

  - a seller deleting their account. The rows go in one transaction; the
    photos — a local directory and an R2 prefix per listing — are erased in a
    pass that follows;
  - an eBay marketplace account-deletion notice. It is recorded, acknowledged
    to eBay, and then carried out.

In both cases the promise is made before the work is done, deliberately: the
alternative is holding a request open across thousands of object deletes, and
in eBay's case answering only after the erasure, which loses the notice
entirely if the answer is late.

What was missing is the other half. Neither had anything that resumed. A
deploy, restart, OOM or crash part-way left the remaining photos in the
bucket with the rows that named them already deleted — nothing would look for
them again — and left an acknowledged eBay notice pending forever, because
eBay stops resending once it has its 2xx.

This is that half. It reads what is still owed and does it, and it is safe to
run repeatedly: both purges are by prefix and idempotent, and a row is only
dropped once its work raised nothing.

It does NOT make the RUNNER durable. The pass is called at startup and from
the housekeeping loop, which are still process-local (that is P1-02). What is
durable is the WORK: the obligation survives the process, so the next one
finds it. That is the half that decides whether a seller's photos come back.

How a pass reads the queue (package media-pipeline):

  - least-tried first, then oldest. Read oldest-first, a few hundred rows the
    bucket would never delete filled every page for ever, and the erasures
    behind them were never attempted;
  - page after page, until a page finishes nothing or the half's time
    (config.ERASURE_PASS_SECONDS) is spent. One page per pass left a large
    account three housekeeping turns from finished;
  - a row that failed waits before its next try (db.erasure_retry_delay), so
    it stops being retried on every pass; boot and the operator's "run now"
    bring every row forward (make_everything_due);
  - three purges in a row refused by the bucket itself end the photo half:
    an outage is not every row's failure, and the rest wait uncharged. A
    bulk delete that answered and refused the keys under one prefix is that
    row's failure, not an outage (_bucket_down);
  - one pass at a time. A second caller while one runs stands down at once,
    and the running pass goes round once more for it;
  - last, notices carried out more than config.DELETION_NOTICE_TTL_DAYS ago
    are removed. Nothing else ever deleted from that table.
"""
from __future__ import annotations

import threading
import time
from typing import Callable, Optional

from .. import config, db, objstore
from ..config import log
from . import ebay_deletion

PurgeMedia = Callable[[str], None]

# The pass's clock for its time budget. A module attribute so a test can
# move it without sleeping.
_clock = time.monotonic

# One pass at a time (see run_pending). `_again` is a request, from a caller
# that stood down, for the running pass to go round once more.
_STATE = threading.Lock()
_running = False
_again = False


def _bucket_down(exc: BaseException) -> bool:
    """Whether a purge's failure says the bucket itself is down, rather than
    that it refused this one prefix.

    objstore.delete_prefix_strict raises ObjectStoreUnavailable for both: a
    bucket it could not reach, or reached and could not finish with, and a
    bulk delete that answered and refused the keys under one prefix (raised
    from objstore._KeysRefused). Only the first is an outage. Counting the
    second towards config.ERASURE_BUCKET_DOWN_AFTER let three prefixes the
    bucket would never delete end every photo pass, so a stuck account at the
    front of the queue held every erasure behind it for weeks: the starvation
    this queue's order exists to prevent, through the exception it was not
    tested with."""
    if not isinstance(exc, objstore.ObjectStoreUnavailable):
        return False
    refused = getattr(objstore, "_KeysRefused", None)
    cause = exc.__cause__
    for _ in range(4):  # a wrapper or two deep; never a loop
        if cause is None:
            return True
        if refused is not None and isinstance(cause, refused):
            return False
        cause = cause.__cause__
    return True


def _run_media(purge_media: PurgeMedia, limit: int, deadline: float) -> int:
    done = 0
    seen: set[str] = set()
    down = 0  # bucket refusals in a row
    while True:
        rows = db.pending_media_purges(limit=limit, due=True)
        fresh = [r for r in rows if r["listing_id"] not in seen]
        if not fresh:
            return done
        finished = 0
        for row in fresh:
            lid = row["listing_id"]
            seen.add(lid)
            try:
                purge_media(lid)
            except objstore.ObjectStoreUnavailable as exc:
                if not _bucket_down(exc):
                    # The bucket answered and refused this prefix's keys:
                    # this row's failure, charged like any other below.
                    down = 0
                    db.note_media_purge_failure(lid, str(exc))
                    log.warning("deletion: the bucket refused to erase %s (%d "
                                "attempt(s)): %s", lid,
                                (row["attempts"] or 0) + 1, exc)
                else:
                    db.note_media_purge_failure(lid, str(exc))
                    down += 1
                    if down >= config.ERASURE_BUCKET_DOWN_AFTER:
                        # Every purge needs the bucket. The rows not reached
                        # keep their place and are not charged for the outage.
                        log.warning("deletion: the bucket refused %d purges in "
                                    "a row; leaving the rest for the next "
                                    "pass: %s", down, exc)
                        return done
                    continue
            except Exception as exc:  # noqa: BLE001 - one stuck object, not the pass
                # Keep going. One prefix R2 will not delete must not strand
                # every other seller's erasure behind it.
                down = 0
                db.note_media_purge_failure(lid, str(exc))
                log.warning("deletion: media purge still failing for %s (%d "
                            "attempt(s)): %s", lid, (row["attempts"] or 0) + 1,
                            exc)
            else:
                down = 0
                db.finish_media_purge(lid)
                done += 1
                finished += 1
            if _clock() >= deadline:
                log.info("deletion: photo pass out of time after %d purge(s); "
                         "the rest wait for the next pass", done)
                return done
        if not finished or len(rows) < limit:
            return done


def _run_notices(purge_media: Optional[PurgeMedia], limit: int,
                 deadline: float) -> int:
    done = 0
    seen: set[str] = set()
    while True:
        notices = db.pending_deletion_notices(limit=limit, due=True)
        fresh = [n for n in notices
                 if (n.get("notification_id") or "") not in seen]
        if not fresh:
            return done
        finished = 0
        for notice in fresh:
            nid = notice.get("notification_id") or ""
            seen.add(nid)
            subject = notice.get("ebay_user_id") or ""
            if not subject:
                # Nothing to resolve it against, and it cannot become
                # resolvable. Recorded as failed, which shows it to the
                # operator as a thing to look at; like any failure it then
                # waits out a retry delay instead of coming back every pass.
                db.finish_deletion_notice(nid, "failed",
                                          "no eBay user id on the notice")
                continue
            try:
                result = ebay_deletion.purge(subject, purge_media=purge_media)
            except Exception as exc:  # noqa: BLE001
                db.finish_deletion_notice(nid, "failed", str(exc))
                log.warning("deletion: notice %s still failing: %s", nid, exc)
            else:
                db.finish_deletion_notice(nid, result.get("state", "failed"),
                                          result.get("error", ""))
                if result.get("state") in ("done", "no_match"):
                    done += 1
                    finished += 1
            if _clock() >= deadline:
                log.info("deletion: notice pass out of time after %d "
                         "notice(s); the rest wait for the next pass", done)
                return done
        if not finished or len(notices) < limit:
            return done


def _one_pass(purge_media: PurgeMedia, limit: int) -> dict:
    media = notices = 0
    budget = config.ERASURE_PASS_SECONDS
    try:
        media = _run_media(purge_media, limit, _clock() + budget)
    except Exception as exc:  # noqa: BLE001 - the notices half still runs
        log.warning("deletion: media pass failed: %s", exc)
    try:
        notices = _run_notices(purge_media, limit, _clock() + budget)
    except Exception as exc:  # noqa: BLE001
        log.warning("deletion: notice pass failed: %s", exc)
    return {"media": media, "notices": notices}


def run_pending(purge_media: PurgeMedia, limit: int = 500) -> dict:
    """Do whatever erasure is still outstanding. Never raises.

    Returns {"media": n, "notices": n} — what this pass actually completed,
    not what it attempted, so a caller logging it is reporting finished work.

    One pass at a time. Boot starts one on its own thread and the
    housekeeping loop's first turn starts another a moment later; two passes
    reading the same rows purge the same prefixes twice and charge each
    other's failures. A caller that finds one running gets
    {"media": 0, "notices": 0, "already_running": True} straight away, and
    the running pass goes round once more before it finishes, so what the
    caller came for (an account deleted a moment ago) is not left for the
    next housekeeping turn.
    """
    global _running, _again
    with _STATE:
        if _running:
            _again = True
            return {"media": 0, "notices": 0, "already_running": True}
        _running = True
        _again = False
    total = {"media": 0, "notices": 0}
    released = False
    try:
        while True:
            out = _one_pass(purge_media, limit)
            total["media"] += out["media"]
            total["notices"] += out["notices"]
            _prune_notices()
            with _STATE:
                if not _again:
                    _running = False
                    released = True
                    break
                _again = False
    finally:
        if not released:
            with _STATE:
                _running = False
    if total["media"] or total["notices"]:
        log.info("deletion: completed %d media purge(s) and %d eBay notice(s) "
                 "left over from an earlier run", total["media"],
                 total["notices"])
    return total


def _prune_notices() -> int:
    """Remove the eBay deletion notices carried out long enough ago. Never
    raises: a prune that fails is tried again on the next pass."""
    days = config.DELETION_NOTICE_TTL_DAYS
    if days <= 0:
        return 0
    try:
        gone = db.prune_deletion_notices(days)
    except Exception as exc:  # noqa: BLE001 - housekeeping, never the erasure
        log.warning("deletion: couldn't prune finished notices: %s", exc)
        return 0
    if gone:
        log.info("deletion: removed %d eBay deletion notice(s) carried out "
                 "more than %d days ago", gone, days)
    return gone


def make_everything_due() -> bool:
    """Bring every erasure waiting out a retry delay forward to now, so the
    next pass tries it. For boot and the operator's "run now": both mean
    "try everything". Never raises; False when the schedule could not be
    moved (the pass still runs, on the schedule it has)."""
    try:
        db.make_erasures_due()
        return True
    except Exception as exc:  # noqa: BLE001 - the pass runs regardless
        log.warning("deletion: couldn't bring the erasure queue forward: %s", exc)
        return False


def overdue() -> dict:
    """The erasures older than config.ERASURE_OVERDUE_HOURS, for the
    console: {"media_purges", "deletion_notices", "oldest_requested_at",
    "hours"}. RAISES StorageUnavailable, like the counts beside it."""
    hours = config.ERASURE_OVERDUE_HOURS
    return {**db.erasure_overdue(hours=hours), "hours": hours}


def backlog() -> dict:
    """What is still owed, for the operator diagnostics. Counts only —
    listing ids belong to people who asked to be forgotten.

    `None` for a count that could not be taken, and never a zero standing in
    for one. The operator is told to watch these numbers because one that
    does not come back down is a promise already made to somebody; a read
    that failed answering "nothing owed" is the worst possible time to be
    wrong, since it is exactly during an outage that they are looking.

    It does not raise, deliberately. Refusing the whole diagnostics page
    because one table is unreadable takes away the thing being used to
    diagnose the outage. Each count fails on its own.
    """
    def count(fn, what: str):
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001 - unknown is the answer here
            log.warning("deletion: couldn't count the %s backlog: %s", what, exc)
            return None

    return {
        "media_purges": count(db.count_pending_media_purges, "media purge"),
        "deletion_notices": count(db.count_pending_deletion_notices,
                                  "deletion notice"),
    }
