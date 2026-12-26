"""Refunds that did not commit, kept until they do.

"Only pay for AI that worked" is the promise: when the AI fails, the charge is
given back. `db.token_refund` returns False when that write did not happen,
and `tokens.refund` used to throw the answer away. So a database blip in the
refund window meant the seller was charged, the AI failed, the refund never
landed, and nothing anywhere recorded that it was owed.

The existing recovery (`main._settle_interrupted_jobs`) only covers jobs whose
PROCESS died. A job that finished normally with a failed refund was never
revisited by anything.

The debt goes on the VOLUME rather than into the database, and that is the
whole design. The reason a refund fails is almost always that the database is
unreachable — a debt recorded there would fail for the same reason, at the
same moment, and the recovery would be no more durable than the thing it is
recovering. services/jobstore.py mirrors job status to the volume for exactly
this reason.

Retrying a full refund is safe by construction rather than by bookkeeping: it
is keyed in the ledger by the spend's own entry id, so the database rejects a
second attempt instead of paying the seller twice. A partial one is keyed by
entry id, amount AND how much had come back before it, so only an exact
replay is rejected; that is why one settling pass runs at a time (_SETTLING).

When to stop owing (package media-pipeline). A debt whose refund keeps being
refused is checked against the ledger: if everything the spend cost has come
back already, or the spend is gone (its account was deleted), the file is
cleared, because no later pass can ever pay it and the backlog the operator
watches would never return to zero. Only an answer read from the ledger
clears one. A deleted account's debts are cleared at once (forget_user), and
one pass runs at a time.
"""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Optional

from .. import config, db
from ..config import log

_DIR: Optional[Path] = config.DATA_DIR / "owed-refunds"


def _dir() -> Optional[Path]:
    if _DIR is None:
        return None
    try:
        _DIR.mkdir(parents=True, exist_ok=True)
        return _DIR
    except Exception as exc:  # noqa: BLE001 - the volume is the fallback
        log.warning("owed-refunds: can't use %s: %s", _DIR, exc)
        return None


def _name(entry_id: str, units: Optional[int]) -> str:
    """One file per DEBT, not per spend.

    A full refund and a partial one against the same ledger entry are
    different amounts that the ledger keys apart, so they are two debts here
    too. Two identical failures collapse onto one file, which is what stops a
    retried failure becoming two retries of the same money.
    """
    safe = "".join(c for c in str(entry_id) if c.isalnum() or c in "-_")[:80]
    return f"{safe}.{'full' if units is None else int(units)}.json"


def owe(receipt: Optional[dict], units: Optional[int] = None) -> None:
    """Record that this refund still has to happen. Never raises.

    It runs on a failure path, often inside a `finally`. Throwing here would
    replace a lost refund with a lost response, which helps nobody.
    """
    if not receipt or not receipt.get("ok") or not receipt.get("entry_id"):
        # A declined or un-metered spend bought nothing and owes nothing.
        return
    root = _dir()
    if root is None:
        log.warning("owed-refunds: NOT recorded for entry %s — no writable "
                    "volume; this refund is lost", receipt.get("entry_id"))
        return
    try:
        (root / _name(receipt["entry_id"], units)).write_text(json.dumps({
            "entry_id": str(receipt["entry_id"]),
            "user_id": str(receipt.get("user_id") or ""),
            "units": units,
        }))
    except Exception as exc:  # noqa: BLE001
        log.warning("owed-refunds: couldn't record entry %s: %s",
                    receipt.get("entry_id"), exc)


def pending() -> list[dict]:
    """Every refund still owed. `[]` when there is nowhere to read from."""
    root = _dir()
    if root is None:
        return []
    out = []
    try:
        for path in sorted(root.glob("*.json")):
            try:
                data = json.loads(path.read_text())
            except Exception:  # noqa: BLE001 - one unreadable file, not the pass
                continue
            if data.get("entry_id"):
                data["_path"] = str(path)
                out.append(data)
    except Exception as exc:  # noqa: BLE001
        log.warning("owed-refunds: couldn't list: %s", exc)
    return out


# One settling pass at a time. Boot runs one on its own thread and the
# housekeeping loop's first turn another a moment later. A full refund paid
# twice is refused by the ledger, but a partial one is not: its key includes
# how much of the spend had come back before it, so a second pass that waited
# on the first's lock on the account row would read the first's refund, key
# the same debt differently, and pay it again.
_SETTLING = threading.Lock()


def settle() -> int:
    """Pay back whatever is still owed. Returns how many were paid.

    Never raises: this runs from the housekeeping loop and at startup, and a
    failure here must not take either down. A second caller while a pass is
    running returns 0 at once and leaves the debts to that pass.
    """
    if not _SETTLING.acquire(blocking=False):
        log.info("owed-refunds: a settling pass is already running")
        return 0
    try:
        return _settle()
    finally:
        _SETTLING.release()


def _settle() -> int:
    done = 0
    for debt in pending():
        try:
            paid = db.token_refund(debt["user_id"], debt["entry_id"],
                                   units=debt.get("units"))
        except Exception as exc:  # noqa: BLE001 - one debt, not the pass
            log.warning("owed-refunds: %s still failing: %s",
                        debt["entry_id"], exc)
            continue
        if not paid:
            # Refused again. Kept, unless the ledger itself says no pass can
            # ever pay it: deleting a refund the seller never got is the one
            # mistake this file exists to prevent, so a ledger that cannot
            # be read keeps the debt too.
            state = _ledger_says(debt)
            if state in ("already_settled", "gone"):
                _clear(debt)
                log.info("owed-refunds: %s cleared without paying: the ledger "
                         "says it is %s", debt["entry_id"],
                         state.replace("_", " "))
            continue
        _clear(debt)
        done += 1
    if done:
        log.info("owed-refunds: settled %d refund(s) that had not committed",
                 done)
    return done


def _ledger_says(debt: dict) -> str:
    """db.owed_refund_state for one debt; "unavailable" when it could not be
    read, which keeps the debt."""
    try:
        return db.owed_refund_state(debt["user_id"], debt["entry_id"])
    except Exception as exc:  # noqa: BLE001 - an unread ledger writes nothing off
        log.warning("owed-refunds: couldn't check %s against the ledger: %s",
                    debt["entry_id"], exc)
        return "unavailable"


def _clear(debt: dict) -> None:
    try:
        Path(debt["_path"]).unlink(missing_ok=True)
    except Exception as exc:  # noqa: BLE001
        log.warning("owed-refunds: couldn't clear the record for %s: %s",
                    debt["entry_id"], exc)


def forget_user(user_id: str) -> int:
    """Drop every refund owed to this account. Returns how many went. Never
    raises.

    For a deleted account: its ledger went with it, so nothing could ever
    pay these, and each file names the account on the volume after the
    account is gone."""
    if not user_id:
        return 0
    gone = 0
    for debt in pending():
        if str(debt.get("user_id") or "") != str(user_id):
            continue
        try:
            Path(debt["_path"]).unlink(missing_ok=True)
            gone += 1
        except Exception as exc:  # noqa: BLE001 - the next pass clears it as gone
            log.warning("owed-refunds: couldn't drop %s for a deleted "
                        "account: %s", debt["entry_id"], exc)
    return gone


def backlog() -> int:
    """How many refunds are still owed — for the operator diagnostics. A
    number that does not come back down is money a seller is still out."""
    return len(pending())
