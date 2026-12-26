"""The publish attempt ledger: a create is written down before it is sent.

A create that reaches a marketplace and whose answer is lost used to leave
nothing behind. The app knew, for the length of one response, that it
could not tell what eBay had done; then the record looked exactly like a
draft nobody had ever sent, and the next Publish sent the create again.
What stood between that and a second live listing was eBay's own duplicate
check on the UUID, whose retention nobody here has measured, and nothing at
all for the marketplaces that have no such check.

So every create goes through `before_create` and `after_create`:

  * before: if the listing has an OPEN attempt on this marketplace (pending,
    or unknown), the marketplace is asked first (`lookup`). Found: adopt
    that listing, send nothing. Absent, and the attempt is old enough for
    the marketplace's lookup to be believed: the attempt is settled as
    failed and a new create may go. Anything else: answer "still can't
    confirm" and send nothing. Otherwise a pending attempt is written, and
    the create may go.
  * after: the attempt is settled by what came back -- confirmed (with the
    marketplace's id), failed (refused, or the request never left), or
    unknown (it went out and the answer did not come back).

The table (db.PublishAttempt) is the truth; the listing's marketplace entry
carries a copy (`attempt_state`, `attempt_id`, `attempt_at`) so a card can
say "can't confirm this yet" after a reload, on another device, or after
the app was reinstalled.

With no database there is no ledger: every function here stands aside and
a publish behaves exactly as it did before this existed.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import re
import uuid
from dataclasses import dataclass
from typing import Callable, Optional

from .. import db
from ..config import log

# A pending attempt older than this belongs to a process that is gone: a
# Trading write gives up after 45 s and a publish is a handful of calls, so
# nothing still running is this old. It is then read as unknown.
STALE_PENDING_S = 300

# How long after a create was sent an absence on the marketplace is
# believed. eBay's lookup by SKU may not see a listing it made a moment ago;
# before this, "not found" is "can't tell yet". To be tuned against the
# sandbox (see the report's owner questions).
SETTLE_WINDOW_S = 120

OPEN = ("pending", "unknown")
_ENTRY_FIELDS = ("attempt_state", "attempt_id", "attempt_at")
_KEY = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")


class BadKey(ValueError):
    """An Idempotency-Key that cannot be one: empty after trimming is fine
    (none sent), anything longer than 64 characters or outside letters,
    digits and . _ : - is refused rather than silently changed."""


def client_key_for(raw: Optional[str]) -> str:
    """The key this publish is recorded under: the client's own when it sent
    one, else a fresh server key (which nothing will ever repeat, so it
    replays nothing and only names the row)."""
    key = (raw or "").strip()
    if not key:
        return "srv:" + uuid.uuid4().hex
    if not _KEY.match(key):
        raise BadKey("That publish key isn't one this app can use. Send up "
                     "to 64 letters, digits, dots, colons, dashes or "
                     "underscores, or leave it out.")
    return key


def job_key(job_id: str, listing_id: str) -> str:
    """The key a background job publishes one listing under. The same job
    and listing always give the same key, so a job resumed after a restart
    finds the attempt it made before."""
    digest = hashlib.sha1(f"{job_id}:{listing_id}".encode()).hexdigest()
    return f"job:{digest}"


@dataclass
class Gate:
    """What `before_create` decided.

    action: "send"   -- go ahead; `attempt` is the pending row (None with no
                        database).
            "adopt"  -- the marketplace already has it: record `item_id`,
                        send nothing.
            "answer" -- send nothing; say `state` ("pending" | "unknown").
    lookup: what asking the marketplace said, when it was asked: "found",
            "absent", "early" (absent, but too soon to believe) or "error".
    """
    action: str
    attempt: Optional[dict] = None
    item_id: str = ""
    state: str = ""
    lookup: str = ""
    reason: str = ""


def started_at(attempt: dict) -> Optional[_dt.datetime]:
    """When the attempt's create was sent (aware UTC), or None when the row
    doesn't say. A lookup that walks the seller's newest listings stops at
    this moment (ebay_trading.find_recent_by_sku)."""
    try:
        started = _dt.datetime.fromisoformat(str(attempt.get("started_at") or ""))
    except ValueError:
        return None
    return started if started.tzinfo else started.replace(tzinfo=_dt.timezone.utc)


def _age_s(attempt: dict) -> float:
    started = started_at(attempt)
    if started is None:
        return float("inf")
    return (_dt.datetime.now(_dt.timezone.utc) - started).total_seconds()


def _ask(lookup: Callable[[dict], tuple], attempt: dict) -> tuple:
    """The lookup's answer, never an exception: a lookup that blew up is a
    lookup that could not tell."""
    try:
        found = tuple(lookup(attempt) or ("error", "no answer"))
    except Exception as exc:  # noqa: BLE001 - can't tell is the answer
        log.warning("publish attempt %s: lookup failed: %s",
                    attempt.get("id"), exc)
        return ("error", str(exc))
    return found if found and found[0] in ("found", "absent", "error") else ("error", "")


def check_open(attempt: dict, lookup: Callable[[dict], tuple],
               uid: Optional[str]) -> Gate:
    """Settle what can be settled about an open attempt by asking the
    marketplace. Never sends anything.

    Returns "adopt" (found it: the attempt is confirmed), "send" with no
    attempt (absent long enough to believe: the attempt is failed, a new
    create may go), or "answer" with the state it is left in.
    """
    listing_id, marketplace = attempt["listing_id"], attempt["marketplace"]
    age = _age_s(attempt)
    if attempt["state"] == "pending":
        if age < STALE_PENDING_S:
            return Gate("answer", attempt=attempt, state="pending")
        db.settle_publish_attempt(attempt["id"], "unknown", only_from=("pending",))
        attempt = {**attempt, "state": "unknown"}
    found = _ask(lookup, attempt)
    if found[0] == "found" and len(found) > 1 and found[1]:
        item_id = str(found[1])
        db.settle_publish_attempt(attempt["id"], "confirmed", remote_id=item_id,
                                  only_from=OPEN)
        log.info("publish attempt %s: found %s on %s; adopting it",
                 attempt["id"], item_id, marketplace)
        return Gate("adopt", attempt={**attempt, "state": "confirmed",
                                      "remote_id": item_id},
                    item_id=item_id, lookup="found")
    if found[0] == "absent":
        if age >= SETTLE_WINDOW_S:
            db.settle_publish_attempt(
                attempt["id"], "failed", only_from=OPEN,
                error=f"Not on {marketplace} when checked {int(age)} s after "
                      "it was sent.")
            log.info("publish attempt %s: absent from %s after %d s; it can "
                     "be sent again", attempt["id"], marketplace, int(age))
            mark_listing(listing_id, marketplace,
                         {**attempt, "state": "failed"}, uid)
            return Gate("send", lookup="absent")
        mark_listing(listing_id, marketplace, attempt, uid)
        return Gate("answer", attempt=attempt, state="unknown", lookup="early")
    mark_listing(listing_id, marketplace, attempt, uid)
    reason = str(found[1]) if len(found) > 1 else ""
    return Gate("answer", attempt=attempt, state="unknown", lookup="error",
                reason=reason)


def before_create(listing_id: str, uid: Optional[str], marketplace: str, *,
                  operation: str, client_key: str, remote_key: str,
                  lookup: Callable[[dict], tuple]) -> Gate:
    """Decide whether a create may be sent, and write it down if it may.

    `lookup(attempt)` asks the marketplace about an earlier attempt:
    ("found", item_id) | ("absent",) | ("error", reason).

    RAISES db.StorageUnavailable when the ledger cannot be read or written:
    nothing has been sent, and the route answers 503.
    """
    if not db.enabled():
        return Gate("send")
    open_attempt = db.open_publish_attempt(listing_id, marketplace)
    if open_attempt is not None:
        gate = check_open(open_attempt, lookup, uid)
        if gate.action != "send":
            return gate
    verdict = db.begin_publish_attempt(
        listing_id, uid, marketplace, operation=operation,
        client_key=client_key or client_key_for(None), remote_key=remote_key)
    if verdict is None:
        return Gate("send")
    kind, attempt = verdict
    if kind == "opened":
        mark_listing(listing_id, marketplace, attempt, uid)
        return Gate("send", attempt=attempt)
    if kind == "replay" and attempt["state"] == "confirmed" and attempt["remote_id"]:
        # This very request was answered before, and the listing was made:
        # the record write that should have followed did not land.
        return Gate("adopt", attempt=attempt, item_id=attempt["remote_id"])
    # Busy: another create for this listing is open (a second process, or a
    # race this process lost). Whatever it is, it is not this request's to
    # send again.
    state = attempt["state"] if attempt["state"] in OPEN else "unknown"
    return Gate("answer", attempt=attempt, state=state)


def after_create(attempt: Optional[dict], outcome: str, *,
                 remote_id: str = "", error: str = "") -> str:
    """Settle the attempt a create was sent under: "confirmed" (with the
    marketplace's id), "failed" or "unknown". Returns the state written, ""
    when there was no attempt (no database). Never raises."""
    if not attempt:
        return ""
    db.settle_publish_attempt(attempt["id"], outcome, remote_id=remote_id,
                              error=error, only_from=OPEN)
    return outcome


def remember_answer(attempt_id: str, answer: dict) -> None:
    """Keep the body a publish answered with, for a repeated key."""
    if attempt_id and db.enabled():
        db.record_publish_answer(attempt_id, answer)


def answered_before(listing_id: str, marketplace: str,
                    client_key: str) -> Optional[dict]:
    """The body a request under this key was answered with, when that
    attempt is settled (confirmed or failed) and its body was kept; None
    otherwise -- including an attempt still open, which the gate answers.

    RAISES db.StorageUnavailable when the ledger cannot be read: None would
    let a retried request be sent as a new one."""
    if not client_key or not db.enabled():
        return None
    attempt = db.get_publish_attempt(listing_id, marketplace, client_key)
    if not attempt or attempt["state"] not in ("confirmed", "failed"):
        return None
    result = attempt.get("result")
    return dict(result) if isinstance(result, dict) and result else None


def _bare(entry: dict) -> bool:
    """True for a marketplace entry with nothing in it but defaults."""
    return not any(v for k, v in entry.items() if k not in _ENTRY_FIELDS)


def mark_listing(listing_id: str, marketplace: str, attempt: Optional[dict],
                 uid: Optional[str]) -> None:
    """Copy the attempt's open state onto the listing's marketplace entry, or
    take it off when nothing is open.

    An entry this creates only to carry the mark is removed again when the
    mark goes: a listing published through the single-eBay path has never
    had an eBay entry, and the installed apps read an entry with no status
    as "not on eBay". Never raises: the table is the truth, this is the copy
    a card reads. No attempt (no database, or a call that sent no create)
    leaves the listing alone.
    """
    if not attempt:
        return
    state = attempt.get("state") or ""
    open_now = state in OPEN

    def _mark(data: dict) -> dict:
        states = data.get("marketplaces")
        states = dict(states) if isinstance(states, dict) else {}
        had = marketplace in states
        entry = dict(states.get(marketplace) or {})
        if open_now:
            entry.update(attempt_state=state, attempt_id=attempt["id"],
                         attempt_at=attempt.get("started_at") or "")
            states[marketplace] = entry
        elif had:
            for name in _ENTRY_FIELDS:
                entry.pop(name, None)
            if _bare(entry):
                states.pop(marketplace, None)
            else:
                states[marketplace] = entry
        else:
            return data
        data["marketplaces"] = states
        return data

    try:
        db.mutate_listing_data(listing_id, _mark, user_id=uid)
    except Exception as exc:  # noqa: BLE001 - see the docstring
        log.warning("publish attempt: could not mark %s on %s: %s",
                    listing_id, marketplace, exc)


def sweep_at_boot() -> int:
    """Read every pending attempt a dead process left as unknown, and mark
    its listing. Called once at boot; the gate applies the same age rule on
    its own, so a sweep that fails delays the mark and nothing else."""
    if not db.enabled():
        return 0
    swept = db.sweep_stale_publish_attempts(STALE_PENDING_S)
    for attempt in swept:
        log.warning("publish attempt %s: %s create for %s was cut short by a "
                    "restart; it is unknown until checked", attempt["id"],
                    attempt["marketplace"], attempt["listing_id"])
        mark_listing(attempt["listing_id"], attempt["marketplace"], attempt,
                     attempt.get("user_id"))
    return len(swept)


def answer_state(outcome, mode: str) -> Optional[str]:
    """The `state` a publish response carries beside `outcome_unknown`:
    "confirmed" | "failed" | "unknown" | "pending", or None for a draft save
    or a dry run, which are not attempts at anything."""
    if (mode != "live" or getattr(outcome, "dry_run", False)
            or (getattr(outcome, "raw", None) or {}).get("dry_run")):
        return None
    attempt_state = getattr(outcome, "attempt_state", "") or ""
    if attempt_state:
        return attempt_state
    if getattr(outcome, "outcome_unknown", False):
        return "unknown"
    return "confirmed" if outcome.ok else "failed"
