"""Which API ends and edits a listing: Trading, or the Listing API (PB-13 step 5).

eBay is retiring the Trading API by June 30, 2027. The plan's step 5 moves
ending, then editing, to the Listing API (MOBILE_RELEASE_AUDIT.md, "Plan:
moving off eBay's Trading API"). A write can't run in shadow: ending a
listing twice, or editing it twice, to compare is not harmless. So this is a
switch, and when it sends a call to the Listing API that answer is the one
the app uses.

**Who moves.** A write named in config.EBAY_LISTING_API_WRITES ("end",
"edit"), for a seller whose connection asked for sell.listing (the token
registry in services/listing_shadow, filled by ebay_provider.creds_for). A
seller who hasn't reconnected stays on Trading, as the plan says, until
June 30, 2027. An edit moves only when every field it changes is one the
Listing API's update sends (ebay_listing_api.UPDATABLE_FIELDS).

**When it goes to Trading instead.** Whenever the Listing API did nothing:
it refused the call (a definite answer: nothing changed on eBay), the
request was never sent (photos from two hosts, no endpoint set), eBay
couldn't be reached before sending, it asked to wait, or it refused the
token. The call then goes to Trading exactly as it would have with the
switch off, so the seller gets today's answer and today's explanations,
which are written for Trading's error codes. Nothing happened on eBay, so
asking again can't do anything twice.

Two counts come out of that, with the class and codes of what the Listing
API said. A **fallback** is a write Trading made after the Listing API
didn't: the plan removes Trading once every switch has run two weeks
without one. **Both failed** is a write neither made, almost always a
seller's mistake eBay refuses whichever API asks, and it doesn't hold the
plan back.

**When it never does.** An answer that went missing after the call was
sent is UnknownOutcome, and is raised, never retried on Trading: the end or
the edit may have happened. The callers already handle that from Trading
(listing_sync.end asks eBay what became of the listing; the editor tells
the seller to check). An error this module doesn't recognise is treated
the same way.

**What is logged.** The eBay item id, which API, and error classes and
codes. Never the listing's content.
"""
from __future__ import annotations

import threading
from typing import Any, Callable, Optional

from .. import config
from ..config import log
from . import ebay_listing_api as api
from . import ebay_trading as trading
from . import listing_shadow

# The writes this module can move, by switch name.
OPERATIONS = ("end", "edit")

_lock = threading.Lock()
# Per write, with its switch on: made by the Listing API ("listing_api");
# not made there and made by Trading ("fallback"); made by neither
# ("both_failed"); sent to the Listing API and its answer lost ("unknown");
# kept on Trading because the seller's connection can't make the call or
# the edit changes a field the Listing API's update doesn't send
# ("trading").
_COUNTS = ("listing_api", "fallback", "both_failed", "unknown", "trading")
_stats: dict[str, dict[str, int]] = {}
_last_fallback: dict[str, str] = {}
# Per write, what the Listing API said before Trading was asked, and how
# Trading answered: "Refused CODE -> made on Trading" -> count. Bounded.
_fallback_codes: dict[str, dict[str, int]] = {}
_CODES_KEPT = 50


def _count(op: str, what: str) -> None:
    with _lock:
        row = _stats.setdefault(op, dict.fromkeys(_COUNTS, 0))
        row[what] += 1


def health() -> dict:
    """For /api/admin/diagnostics: which writes are switched on, and since
    this process started, per write, the counts above, what the Listing API
    said each time Trading was asked instead, and the latest fallback. Item
    ids and codes only."""
    with _lock:
        return {
            "writes": sorted(config.EBAY_LISTING_API_WRITES),
            "counts": {k: dict(v) for k, v in _stats.items()},
            "fallback_codes": {k: dict(v) for k, v in _fallback_codes.items()},
            "last_fallback": dict(_last_fallback),
        }


def reset() -> None:
    """Forget every count (tests)."""
    with _lock:
        _stats.clear()
        _last_fallback.clear()
        _fallback_codes.clear()


def _why(exc: BaseException) -> str:
    codes = []
    for c in list(getattr(exc, "codes", None) or []) + [getattr(exc, "code", "")]:
        c = str(c or "").strip()
        if c and c not in codes:
            codes.append(c)
    return type(exc).__name__ + (f" {'+'.join(codes)}" if codes else "")


def _asked_trading(op: str, subject: str, why: str, made: bool,
                   trading_unknown: bool = False) -> None:
    then = ("made on Trading" if made else
            "lost on Trading" if trading_unknown else "Trading failed too")
    line = f"{why} -> {then}"
    with _lock:
        row = _stats.setdefault(op, dict.fromkeys(_COUNTS, 0))
        row["fallback" if made else "both_failed"] += 1
        tally = _fallback_codes.setdefault(op, {})
        key = line if (line in tally or len(tally) < _CODES_KEPT) else "other"
        tally[key] = tally.get(key, 0) + 1
        if made:
            _last_fallback[op] = f"{subject}: {why}"[:300]
    if made:
        log.warning("listing api: %s of %s was made on Trading after the "
                    "Listing API didn't make it (%s)", op, subject, why)
    else:
        log.info("listing api: %s of %s failed on both APIs (Listing API: %s)",
                 op, subject, why)


def _moves(op: str, token: str) -> bool:
    if op not in config.EBAY_LISTING_API_WRITES:
        return False
    if not listing_shadow.granted(token, api.WRITE_SCOPES):
        _count(op, "trading")
        return False
    return True


def _run(op: str, token: str, subject: str,
         on_trading: Callable[[], Any], on_listing_api: Callable[[], Any]) -> Any:
    try:
        answer = on_listing_api()
    except trading.TradingError as exc:
        if exc.outcome_unknown:
            # Sent, and the answer never came: it may have happened. Never
            # sent again here, on either API.
            _count(op, "unknown")
            log.warning("listing api: %s of %s — outcome unknown (%s)",
                        op, subject, _why(exc))
            raise
        if str(exc) == api._RECONNECT_MESSAGE:
            listing_shadow.refuse(token)
        # Refused, never sent, unreachable before sending, or asked to wait:
        # nothing changed on eBay, so Trading is asked as it always was.
        why = _why(exc)
        try:
            answer = on_trading()
        except BaseException as failed:
            _asked_trading(op, subject, why, made=False, trading_unknown=bool(
                getattr(failed, "outcome_unknown", False)))
            raise
        _asked_trading(op, subject, why, made=True)
        return answer
    except Exception as exc:  # noqa: BLE001 - see below
        # Not an error the client raises on purpose, so where it happened is
        # unknown: maybe after eBay acted. Treated as a lost answer, which
        # every caller already handles, rather than retried on Trading.
        _count(op, "unknown")
        log.error("listing api: %s of %s failed unexpectedly (%s); treated as "
                  "an unknown outcome", op, subject, type(exc).__name__)
        raise trading.UnknownOutcome(trading._UNKNOWN_MESSAGE, call=op,
                                     detail=type(exc).__name__) from exc
    _count(op, "listing_api")
    log.info("listing api: %s of %s done by the Listing API", op, subject)
    return answer


# --- the writes ------------------------------------------------------------------

def end_listing(token: str, item_id: str,
                on_trading: Callable[[], dict]) -> dict:
    """End `item_id`. `on_trading` is the Trading call exactly as the caller
    would make it with the switch off; it is what runs unless this write
    moves, and what any fallback runs."""
    if not _moves("end", token):
        return on_trading()
    return _run("end", token, f"item {item_id or '(none)'}", on_trading,
                lambda: api.end_listing(token, item_id))


def revise_listing(token: str, item_id: str, listing,
                   image_urls: Optional[list[str]],
                   on_trading: Callable[[], dict]) -> dict:
    """Push the seller's edit of `item_id`, as ebay_trading.revise_listing
    would. `on_trading` as for end_listing."""
    if "edit" not in config.EBAY_LISTING_API_WRITES:
        return on_trading()
    unsendable = set(listing.dirty_fields or ()) & trading.REVISABLE_FIELDS
    unsendable -= api.UPDATABLE_FIELDS
    if unsendable:
        _count("edit", "trading")
        log.info("listing api: edit of item %s stays on Trading: the Listing "
                 "API's update doesn't send %s", item_id or "(none)",
                 ", ".join(sorted(unsendable)))
        return on_trading()
    if not _moves("edit", token):
        return on_trading()
    return _run("edit", token, f"item {item_id or '(none)'}", on_trading,
                lambda: api.revise_listing(token, item_id, listing,
                                           image_urls=image_urls))
