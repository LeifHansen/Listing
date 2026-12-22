"""The Listing API's reads, run in shadow beside the Trading reads (PB-13 step 3).

eBay is retiring the Trading API by June 30, 2027. Before any read moves to
the newer APIs, both are asked the same question and the answers compared,
until they agree (the plan in MOBILE_RELEASE_AUDIT.md, "Plan: moving off
eBay's Trading API", step 3). This module is that comparison.

**Trading's answer is the one the app uses.** Every function here is
called AFTER the Trading read has answered, with that answer, and returns
nothing. The call site goes on with Trading's answer whatever happens here:
the second read runs on a background thread, and anything it raises stays
here.

**Off unless asked for.** A read is shadowed only when it is named in
config.EBAY_LISTING_API_SHADOW and the seller's connection asked eBay for
the scope that read needs (ebay_accounts.granted_scopes, noted per token by
ebay_provider.creds_for). A token eBay refuses for want of a scope is not
asked again. config.EBAY_LISTING_API_SHADOW_PER_MINUTE caps how many reads
this process adds; past it a comparison is skipped and counted.

**What is logged.** Listing ids and field names, never values: "listing
123: differs in price, quantity". Nothing about a buyer is asked for in the
first place (see the documents in services/ebay_listing_api), and a
failure is logged by its error class and code, not eBay's message. The
running counts per read are in health(), which /api/admin/diagnostics
serves.

The reads and their switches (config.EBAY_LISTING_API_SHADOW_READS):

  find        find_created, item_id_for_created   (publish recovery)
  listing     get_listing, listing_status
  store_sync  active_listing_ids, unsold_listing_ids, sold_sales
  offers      all_pending_offers
  shelves     store_categories
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import threading
import time
from collections import OrderedDict, deque
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Optional

from .. import config
from ..config import log
from . import ebay_listing_api as api
from . import ebay_trading as trading

# Each read, by the switch that turns it on.
SWITCH = {"find": "find", "listing": "listing", "status": "listing",
          "active": "store_sync", "unsold": "store_sync", "sold": "store_sync",
          "offers": "offers", "shelves": "shelves"}
# The scopes a read needs, as eBay puts them on the root it calls. "status"
# is the same sellerListings call as "listing".
_SCOPES = {**api.READ_SCOPES, "status": api.READ_SCOPES["listing"]}

# How many ids a membership difference names before it only counts.
_SAMPLE = 5
# eBay stamps a sale on the transaction on Trading and on the line item
# here; the two can be a little apart for the same sale.
_SAME_INSTANT_S = 120

_lock = threading.Lock()
_executor: Optional[ThreadPoolExecutor] = None
# In-flight comparisons, capped so a burst can never pile up behind eBay.
_MAX_IN_FLIGHT = 32
_in_flight = 0
# Tests set this to run each comparison on the calling thread.
_run_inline = False


# --- whose token can make which read ----------------------------------------------

# sha256 of an access token -> the scopes its connection asked for. The token
# itself is not kept: a hash is enough to recognise it again.
_SCOPES_BY_TOKEN: "OrderedDict[str, frozenset]" = OrderedDict()
_TOKENS_KEPT = 500
# Tokens eBay refused for want of a scope, so they are not asked again.
_REFUSED: "OrderedDict[str, bool]" = OrderedDict()


def _key(token: str) -> str:
    return hashlib.sha256((token or "").encode("utf-8")).hexdigest()


def note_token(token: str, granted_scopes: Any) -> None:
    """Remember which scopes the connection behind `token` asked for.

    `granted_scopes` is ebay_accounts.granted_scopes: the scope list the app
    asked for when the seller connected, which eBay grants whole or not at
    all. None for a connection made before the app recorded it, which asked
    for none of the newer APIs' scopes."""
    if not token:
        return
    scopes = frozenset(str(s) for s in granted_scopes or () if s)
    with _lock:
        _SCOPES_BY_TOKEN[_key(token)] = scopes
        _SCOPES_BY_TOKEN.move_to_end(_key(token))
        while len(_SCOPES_BY_TOKEN) > _TOKENS_KEPT:
            _SCOPES_BY_TOKEN.popitem(last=False)


def _can(read: str, token: str) -> bool:
    key = _key(token)
    with _lock:
        if key in _REFUSED:
            return False
        scopes = _SCOPES_BY_TOKEN.get(key)
    return bool(scopes and scopes & _SCOPES[read])


def _refused(token_key: str) -> None:
    with _lock:
        _REFUSED[token_key] = True
        while len(_REFUSED) > _TOKENS_KEPT:
            _REFUSED.popitem(last=False)


# --- the cap -------------------------------------------------------------------------

_sent: deque = deque()


def _take() -> bool:
    """One read's worth of the per-minute cap, or False when it is spent."""
    cap = config.EBAY_LISTING_API_SHADOW_PER_MINUTE
    now = time.monotonic()
    with _lock:
        while _sent and now - _sent[0] >= 60:
            _sent.popleft()
        if len(_sent) >= cap:
            return False
        _sent.append(now)
        return True


# --- counts --------------------------------------------------------------------------

_COUNTS = ("compared", "same", "different", "failed", "skipped")
_stats: dict[str, dict[str, int]] = {}
_last_difference: dict[str, str] = {}


def _count(read: str, what: str) -> None:
    with _lock:
        row = _stats.setdefault(read, dict.fromkeys(_COUNTS, 0))
        row[what] += 1


def health() -> dict:
    """For /api/admin/diagnostics: which reads are shadowed, the cap, and
    per read since this process started how many were compared, agreed,
    differed, failed (the Listing API couldn't answer) and were skipped
    (the cap, or too many in flight), with the field names of the latest
    difference. Counts and names only."""
    with _lock:
        return {
            "reads": sorted(config.EBAY_LISTING_API_SHADOW),
            "scopes_requested": config.EBAY_LISTING_API_SCOPES,
            "per_minute": config.EBAY_LISTING_API_SHADOW_PER_MINUTE,
            "counts": {k: dict(v) for k, v in _stats.items()},
            "last_difference": dict(_last_difference),
        }


def reset() -> None:
    """Forget every count, token and refusal (tests)."""
    global _in_flight
    with _lock:
        _stats.clear()
        _last_difference.clear()
        _SCOPES_BY_TOKEN.clear()
        _REFUSED.clear()
        _sent.clear()
        _in_flight = 0


# --- running one comparison ----------------------------------------------------------

def _pool() -> ThreadPoolExecutor:
    global _executor
    with _lock:
        if _executor is None:
            _executor = ThreadPoolExecutor(max_workers=2,
                                           thread_name_prefix="listing-shadow")
        return _executor


def _submit(read: str, token: str, subject: str, ask: Callable[[], Any],
            compare: Callable[[Any], list[str]]) -> None:
    """Ask the Listing API in the background and compare, if this read is
    switched on and this token can make it. Never raises."""
    global _in_flight
    try:
        if SWITCH[read] not in config.EBAY_LISTING_API_SHADOW or not token:
            return
        if not _can(read, token):
            return
        if not _take():
            _count(read, "skipped")
            return
        with _lock:
            if _in_flight >= _MAX_IN_FLIGHT:
                _count_locked(read, "skipped")
                return
            _in_flight += 1
        job = (read, _key(token), subject, ask, compare)
        if _run_inline:
            _run(*job)
        else:
            _pool().submit(_run, *job)
    except Exception as exc:  # noqa: BLE001 - shadow must never reach the caller
        log.warning("listing shadow: %s could not be scheduled (%s)", read,
                    type(exc).__name__)


def _count_locked(read: str, what: str) -> None:
    row = _stats.setdefault(read, dict.fromkeys(_COUNTS, 0))
    row[what] += 1


def _run(read: str, token_key: str, subject: str, ask: Callable[[], Any],
         compare: Callable[[Any], list[str]]) -> None:
    global _in_flight
    try:
        try:
            answer = ask()
        except trading.NoStore as exc:
            answer = exc
        except trading.TradingError as exc:
            if str(exc) == api._RECONNECT_MESSAGE:
                _refused(token_key)
            _count(read, "failed")
            log.info("listing shadow: %s %s — the Listing API couldn't answer "
                     "(%s %s)", read, subject, type(exc).__name__,
                     getattr(exc, "code", "") or "")
            return
        diffs = compare(answer)
        _count(read, "compared")
        if diffs:
            _count(read, "different")
            line = "; ".join(diffs)
            with _lock:
                _last_difference[read] = f"{subject}: {line}"[:500]
            log.warning("listing shadow: %s %s differs — %s", read, subject, line)
        else:
            _count(read, "same")
            log.debug("listing shadow: %s %s agrees", read, subject)
    except Exception as exc:  # noqa: BLE001 - shadow must never reach the caller
        _count(read, "failed")
        log.warning("listing shadow: %s %s failed (%s)", read, subject,
                    type(exc).__name__)
    finally:
        with _lock:
            _in_flight = max(0, _in_flight - 1)


# --- how two answers are compared ----------------------------------------------------

def _instant(raw: Any) -> Optional[_dt.datetime]:
    return api._utc(raw)


def _same_instant(a: Any, b: Any, slack_s: float = 1) -> bool:
    ta, tb = _instant(a), _instant(b)
    if ta is None or tb is None:
        return ta is None and tb is None and not a and not b
    return abs((ta - tb).total_seconds()) <= slack_s


def _money(value: Any) -> Optional[float]:
    return round(float(value), 2) if isinstance(value, (int, float)) else None


def _ids(values, limit: int = _SAMPLE) -> str:
    shown = sorted(str(v) for v in values)[:limit]
    more = len(values) - len(shown)
    return ", ".join(shown) + (f" and {more} more" if more > 0 else "")


def _membership(trading_ids, new_ids) -> list[str]:
    only_t = set(trading_ids) - set(new_ids)
    only_n = set(new_ids) - set(trading_ids)
    out = []
    if only_t:
        out.append(f"{len(only_t)} only on Trading ({_ids(only_t)})")
    if only_n:
        out.append(f"{len(only_n)} only on the Listing API ({_ids(only_n)})")
    return out


# The listing fields compared, with how each is put into one form.
def _text(v: Any) -> str:
    return str(v or "").strip()


def _float(v: Any) -> float:
    try:
        return round(float(v or 0), 2)
    except (TypeError, ValueError):
        return 0.0


def _optional_money(v: Any) -> Optional[float]:
    return None if v is None else _float(v)


def _specifics(v: Any) -> list:
    return sorted((_text(s.get("name")), _text(s.get("value")))
                  for s in v or [] if isinstance(s, dict))


def _descriptors(v: Any) -> list:
    return sorted((_text(d.get("id")), tuple(sorted(_text(x) for x in d.get("values") or [])),
                   _text(d.get("text"))) for d in v or [] if isinstance(d, dict))


def _videos(v: Any) -> list:
    return sorted(_text(x.get("ebay_video_id")) for x in v or [] if isinstance(x, dict))


def _urls(v: Any) -> list:
    return [_text(x) for x in v or []]


LISTING_FIELDS: dict[str, Callable[[Any], Any]] = {
    "title": _text, "subtitle": _text, "brand": _text, "condition": _text,
    "condition_description": _text, "condition_descriptors": _descriptors,
    "category_id": _text, "category_suggestion": _text,
    "store_category_id": _text, "description": _text,
    "price": _optional_money, "currency": _text, "quantity": int,
    "listing_format": _text, "auction_start_price": _optional_money,
    "package_weight_lb": _float, "package_weight_oz": _float,
    "package_length_in": _float, "package_width_in": _float,
    "package_height_in": _float, "item_specifics": _specifics,
    "image_urls": _urls, "videos": _videos, "ebay_listing_id": _text,
    "has_variations": bool, "sku": _text, "sold_quantity": int,
    trading.ITEM_STATE_KEY: _text,
}


def diff_listing(old: dict, new: dict) -> list[str]:
    """The names of the listing fields the two answers disagree on. Fields
    the Listing API has no place for (api.NOT_ON_THE_LISTING_API) are not
    compared."""
    differ = []
    for name, form in LISTING_FIELDS.items():
        try:
            if form(old.get(name)) != form(new.get(name)):
                differ.append(name)
        except (TypeError, ValueError):
            differ.append(name)
    if not _same_instant(old.get("ebay_start_time"), new.get("ebay_start_time")):
        differ.append("ebay_start_time")
    return [f"differs in {', '.join(differ)}"] if differ else []


def diff_status(old: tuple, new: tuple) -> list[str]:
    """(status, sold, watch) against the same; the Listing API has no watch
    count, so only the first two are compared."""
    out = []
    if (old[0] or None) != (new[0] or None):
        out.append(f"status {old[0] or 'unknown'} on Trading, "
                   f"{new[0] or 'unknown'} on the Listing API")
    if int(old[1] or 0) != int(new[1] or 0):
        out.append("differs in sold quantity")
    return out


def diff_found(old: tuple, new: tuple) -> list[str]:
    """found / absent / error, and the listing found."""
    if tuple(old[:2]) == tuple(new[:2]) or (old[0] == new[0] == "error"):
        return []
    def say(a: tuple) -> str:
        return f"{a[0]} {a[1]}" if a[0] == "found" else a[0]
    return [f"Trading says {say(old)}, the Listing API says {say(new)}"]


def diff_ids(old: list, new: list, limit: Optional[int]) -> list[str]:
    out = _membership(old, new)
    if out and limit is not None and len(old) >= limit and len(new) >= limit:
        out.append(f"both capped at {limit}")
    return out


def diff_sales(old: dict, new: dict) -> list[str]:
    out = _membership(old, new)
    fields: dict[str, list[str]] = {}
    for lid in set(old) & set(new):
        a, b = old[lid], new[lid]
        if _money(a.get("price")) != _money(b.get("price")):
            fields.setdefault("price", []).append(lid)
        if _text(a.get("currency")) != _text(b.get("currency")):
            fields.setdefault("currency", []).append(lid)
        if int(a.get("quantity") or 0) != int(b.get("quantity") or 0):
            fields.setdefault("quantity", []).append(lid)
        if not _same_instant(a.get("sold_at"), b.get("sold_at"), _SAME_INSTANT_S):
            fields.setdefault("sold_at", []).append(lid)
    out += [f"{name} differs on {len(ids)} ({_ids(ids)})" for name, ids in fields.items()]
    return out


def diff_offers(old: dict, old_status: dict, new: dict, new_status: dict) -> list[str]:
    out = []
    if bool(old_status.get("answered")) != bool(new_status.get("answered")):
        out.append(f"answered on Trading: {bool(old_status.get('answered'))}, "
                   f"on the Listing API: {bool(new_status.get('answered'))}")
    if not (old_status.get("answered") and new_status.get("answered")):
        return out
    out += _membership(old, new)
    fields: dict[str, list[str]] = {}
    for lid in set(old) & set(new):
        a, b = old[lid], new[lid]
        for name in ("count", "currency"):
            if a.get(name) != b.get(name):
                fields.setdefault(name, []).append(lid)
        if _money(a.get("top")) != _money(b.get("top")):
            fields.setdefault("top", []).append(lid)
        if not _same_instant(a.get("expires_at"), b.get("expires_at"), 60):
            fields.setdefault("expires_at", []).append(lid)
    out += [f"{name} differs on {len(ids)} ({_ids(ids)})" for name, ids in fields.items()]
    return out


def diff_shelves(old: Any, new: Any) -> list[str]:
    """Shelves, or NoStore, on each side. Compared as sets of (id, path,
    level): eBay's order of shelves is not something the app relies on."""
    old_none, new_none = isinstance(old, Exception), isinstance(new, Exception)
    if old_none or new_none:
        if old_none and new_none:
            return []
        return [f"Trading says {'no store' if old_none else f'{len(old)} shelves'}, "
                f"the Listing API says {'no store' if new_none else f'{len(new)} shelves'}"]
    a = {(s["id"], s["path"], s["level"]) for s in old}
    b = {(s["id"], s["path"], s["level"]) for s in new}
    if a == b:
        return []
    return _membership({x[0] for x in a}, {x[0] for x in b}) or [
        "the same shelves, named or placed differently"]


# --- the shadow reads, one per Trading read ------------------------------------------

def found(token: str, listing, sku: str, since, answer: tuple) -> None:
    """After ebay_trading.find_created answered `answer`."""
    _submit("find", token, f"sku {sku}",
            lambda: api.find_created(token, listing, sku, since=since),
            lambda new: diff_found(answer, new))


def found_item(token: str, listing, sku: str, since, item_id: str) -> None:
    """After ebay_trading.item_id_for_created answered `item_id` ("" for not
    found or couldn't tell)."""
    _submit("find", token, f"sku {sku}",
            lambda: api.item_id_for_created(token, listing, sku, since=since),
            lambda new: [] if (new or "") == (item_id or "") else [
                f"Trading found {item_id or 'nothing'}, "
                f"the Listing API found {new or 'nothing'}"])


def listing(token: str, item_id: str, answer: dict) -> None:
    """After ebay_trading.get_listing answered `answer`."""
    _submit("listing", token, f"listing {item_id}",
            lambda: api.get_listing(token, item_id),
            lambda new: diff_listing(answer, new))


def status(token: str, item_id: str, answer: tuple) -> None:
    """After ebay_trading.listing_status answered `answer`. A Trading answer
    of None (couldn't tell) is not compared."""
    if not answer or answer[0] is None:
        return
    _submit("status", token, f"listing {item_id}",
            lambda: api.listing_status(token, item_id),
            lambda new: diff_status(answer, new))


def active_ids(token: str, limit: Optional[int], answer: list) -> None:
    _submit("active", token, "active listings",
            lambda: api.active_listing_ids(token, limit=limit),
            lambda new: diff_ids(answer, new, limit))


def unsold_ids(token: str, limit: Optional[int], answer: list) -> None:
    _submit("unsold", token, "unsold listings",
            lambda: api.unsold_listing_ids(token, limit=limit),
            lambda new: diff_ids(answer, new, limit))


def sold(token: str, limit: Optional[int], answer: dict) -> None:
    _submit("sold", token, "sold listings",
            lambda: api.sold_sales(token, limit=limit),
            lambda new: diff_sales(answer, new))


def offers(token: str, answer: dict, answer_status: dict) -> None:
    """After ebay_trading.all_pending_offers answered `answer` with
    `answer_status` {'answered', 'complete'}."""
    def ask():
        new_status: dict = {}
        return api.all_pending_offers(token, status=new_status), new_status
    _submit("offers", token, "pending offers", ask,
            lambda new: diff_offers(answer, answer_status or {}, new[0], new[1]))


def shelves(token: str, answer: Any) -> None:
    """After ebay_trading.store_categories answered: its shelves, or the
    NoStore it raised."""
    _submit("shelves", token, "store shelves",
            lambda: api.store_categories(token),
            lambda new: diff_shelves(answer, new))
