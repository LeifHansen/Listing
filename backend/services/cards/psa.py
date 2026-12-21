"""PSA's public certificate API: a cert number in, PSA's record of it out.

What PSA answers is a CERTIFICATE RECORD: the card PSA graded under that
number and the grade it gave. It is the authoritative source for "what does
cert 12345678 say" -- and it is NOT proof that the slab in the seller's hand is
that certificate: a counterfeit slab can carry a real number, and a misread
digit points at somebody else's card. So a match is reported as exactly what
it is ("PSA certification record matched"), and the record is then compared
with what the photos show (experts/cards/recognition.conflicts) before any of
it is trusted.

PSA has no endpoint that identifies a raw card from a photo, and nothing here
sends a photo anywhere: this module sends a cert number, and only that.

THE TOKEN. PSA_API_TOKEN is read from config and sent only in the
Authorization header of a GET to the fixed host below. It is never logged,
never returned by any route, never stored with a listing, and never put in an
exception message; health() says whether it is set and how the last call went,
not what it is or what PSA answered.

THE BUDGET. PSA's free plan allows about 100 calls a day, so every call is
spent carefully:
  * a cert is looked up once and cached (PSA_CACHE_HOURS; a "no such cert"
    for an hour, since a freshly graded card can take time to appear);
  * concurrent lookups of the same cert share one request;
  * a daily cap (PSA_DAILY_LIMIT, 0 for none) stops this process spending
    more than the plan allows -- per process, so divide by the machines;
  * a 429 turns lookups off until PSA's Retry-After (15 minutes without one);
  * a 401/403 turns them off for 10 minutes: an expired token is the
    operator's to fix, and a request per card with it only burns the budget.
Every one of those answers is a status the editor can say out loud; none of
them fails the draft.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import quote

from ... import config
from ...config import log
from ..experts.cards.recognition import clean_cert

# Fixed, never configurable: the token goes to this host and no other.
BASE_URL = "https://api.psacard.com/publicapi"
CERT_PATH = "/cert/GetByCertNumber/"

MATCHED = "matched"
NOT_FOUND = "not_found"
INVALID = "invalid"
UNAUTHORIZED = "unauthorized"
RATE_LIMITED = "rate_limited"
UNAVAILABLE = "unavailable"
NOT_CONFIGURED = "not_configured"

# What the editor says for each answer. "Matched" is the phrase the seller
# reads as "this came from PSA" -- it is never used for anything else.
MESSAGES = {
    MATCHED: "PSA certification record matched.",
    NOT_FOUND: ("PSA has no certification record under this number. Check "
                "the number on the label -- one misread digit is enough."),
    INVALID: ("This is not a valid PSA certification number. Check the "
              "number on the label."),
    UNAUTHORIZED: ("The PSA lookup is unavailable right now, so the grade "
                   "was read from the label and has not been checked "
                   "against PSA's record."),
    RATE_LIMITED: ("The PSA lookup has reached its limit for now, so the "
                   "grade was read from the label. Check it again later."),
    UNAVAILABLE: ("PSA could not be reached, so the grade was read from the "
                  "label and has not been checked against PSA's record."),
    NOT_CONFIGURED: ("PSA lookups are not set up on this server, so the "
                     "grade was read from the label and has not been "
                     "checked against PSA's record."),
}

# A certificate PSA says no longer stands -- revoked, voided, cancelled. The
# exact wording PSA uses is not documented anywhere this app could confirm,
# so it is matched loosely on the server message; the answer is INVALID with
# its own sentence, never a match.
_WITHDRAWN = ("revoked", "no longer valid", "voided", "void ", "cancelled",
              "canceled", "invalidated", "withdrawn")
WITHDRAWN_MESSAGE = ("PSA reports this certification number is no longer "
                     "valid (it may have been revoked). Don't list the card as "
                     "PSA-graded unless PSA confirms it.")

# PSACert's own keys, lower-cased, to the names this app keeps. Anything else
# PSA sends is dropped -- the record stored with a draft is this subset, not
# the payload.
_FIELDS = {
    "certnumber": "cert_number",
    "specid": "spec_id",
    "specnumber": "spec_number",
    "labeltype": "label_type",
    "year": "year",
    "brand": "brand",
    "category": "category",
    "cardnumber": "card_number",
    "subject": "subject",
    "variety": "variety",
    "gradedescription": "grade_description",
    "cardgrade": "card_grade",
    "ispsadna": "is_psa_dna",
    "isdualcert": "is_dual_cert",
    "totalpopulation": "population",
    "totalpopulationwithqualifier": "population_with_qualifier",
    "populationhigher": "population_higher",
}

_UNAUTHORIZED_PAUSE = 600.0
_RATE_LIMIT_PAUSE = 900.0
_MAX_RETRY_AFTER = 3600.0
_NOT_FOUND_TTL = 3600.0
_CACHE_MAX = 2000
_RETRIES = 1


@dataclass
class CertLookup:
    """One answer about one cert number."""

    status: str
    cert_number: str = ""
    record: dict = field(default_factory=dict)
    message: str = ""
    checked_at: str = ""

    @property
    def matched(self) -> bool:
        return self.status == MATCHED

    def population(self) -> Optional[int]:
        return _count(self.record.get("population"))

    def population_higher(self) -> Optional[int]:
        return _count(self.record.get("population_higher"))


def _count(value) -> Optional[int]:
    try:
        n = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return n if n >= 0 else None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _answer(status: str, cert: str = "", record: Optional[dict] = None) -> CertLookup:
    return CertLookup(status=status, cert_number=cert, record=record or {},
                      message=MESSAGES.get(status, ""), checked_at=_now_iso())


# --- state, all of it behind one lock ------------------------------------------

_lock = threading.Lock()
_cache: dict[str, tuple[float, CertLookup]] = {}
_cert_locks: dict[str, threading.Lock] = {}
_day = ""
_calls_today = 0
_paused_until = 0.0
_paused_for = ""
_last_success_at: Optional[str] = None
_last_failure: Optional[dict] = None
_failures_since_success = 0
_slots: Optional[threading.BoundedSemaphore] = None


def reset() -> None:
    """Forget everything: the cache, the budget, the pauses. For tests, and
    for an operator who has just replaced the token."""
    global _day, _calls_today, _paused_until, _paused_for, _slots
    global _last_success_at, _last_failure, _failures_since_success
    with _lock:
        _cache.clear()
        _cert_locks.clear()
        _day, _calls_today = "", 0
        _paused_until, _paused_for = 0.0, ""
        _last_success_at, _last_failure, _failures_since_success = None, None, 0
        _slots = None


def _semaphore() -> threading.BoundedSemaphore:
    global _slots
    with _lock:
        if _slots is None:
            _slots = threading.BoundedSemaphore(config.PSA_MAX_CONCURRENCY)
        return _slots


def _cached(cert: str) -> Optional[CertLookup]:
    with _lock:
        hit = _cache.get(cert)
        if not hit:
            return None
        expires, answer = hit
        if expires < time.monotonic():
            _cache.pop(cert, None)
            return None
        return answer


def _remember(cert: str, answer: CertLookup) -> None:
    if answer.status == MATCHED:
        ttl = max(0.0, config.PSA_CACHE_HOURS) * 3600.0
    elif answer.status in (NOT_FOUND, INVALID):
        ttl = min(_NOT_FOUND_TTL, max(0.0, config.PSA_CACHE_HOURS) * 3600.0)
    else:
        return  # a transient answer is never remembered
    if ttl <= 0:
        return
    with _lock:
        if len(_cache) >= _CACHE_MAX:
            # Oldest-expiring first: a bounded cache, not an LRU, is enough
            # for a budget of a hundred calls a day.
            for key, _ in sorted(_cache.items(), key=lambda kv: kv[1][0])[:_CACHE_MAX // 10]:
                _cache.pop(key, None)
        _cache[cert] = (time.monotonic() + ttl, answer)


def _spend() -> bool:
    """Take one call from today's budget; False when there is none left."""
    global _day, _calls_today
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with _lock:
        if _day != today:
            _day, _calls_today = today, 0
        limit = config.PSA_DAILY_LIMIT
        if limit and _calls_today >= limit:
            return False
        _calls_today += 1
        return True


def _pause(seconds: float, why: str) -> None:
    global _paused_until, _paused_for
    with _lock:
        _paused_until = max(_paused_until, time.monotonic() + seconds)
        _paused_for = why


def _paused() -> str:
    with _lock:
        if _paused_until and _paused_until > time.monotonic():
            return _paused_for
        return ""


def _succeeded() -> None:
    global _last_success_at, _failures_since_success
    with _lock:
        _last_success_at = _now_iso()
        _failures_since_success = 0


def _failed(kind: str, http_status: Optional[int] = None) -> None:
    """Recorded for health(): the KIND of failure and PSA's status code --
    never the body, which can echo the request, and never the token."""
    global _last_failure, _failures_since_success
    with _lock:
        _last_failure = {"kind": kind, "status": http_status, "at": _now_iso()}
        _failures_since_success += 1


def health() -> dict:
    """How the PSA lookup is doing, for the operator: configured or not, the
    day's spend against the cap, whether it is paused and why, and the last
    failure's kind and status code. No token, no response bodies."""
    with _lock:
        paused = _paused_until > time.monotonic()
        return {
            "configured": config.psa_ready(),
            "calls_today": _calls_today if _day == datetime.now(
                timezone.utc).strftime("%Y-%m-%d") else 0,
            "daily_limit": config.PSA_DAILY_LIMIT,
            "cached_certs": len(_cache),
            "paused": paused,
            "paused_for": _paused_for if paused else "",
            "failing": _failures_since_success > 0,
            "failures_since_success": _failures_since_success,
            "last_failure": dict(_last_failure) if _last_failure else None,
            "last_success_at": _last_success_at,
        }


# --- the request ----------------------------------------------------------------

def _send(url: str, headers: dict, timeout: float):
    """The one HTTP call. Split out so tests replace it, and so the token's
    only appearance is in `headers`, which nothing here ever logs."""
    import httpx
    return httpx.get(url, headers=headers, timeout=timeout,
                     follow_redirects=False)


def parse(payload, cert: str) -> CertLookup:
    """PSA's JSON, read into an answer. Tolerant of the shapes PSA has used:
    `{"PSACert": {...}}` (current), a bare cert object, and the
    `IsValidRequest` / `ServerMessage` envelope its errors come in."""
    if not isinstance(payload, dict):
        return _answer(UNAVAILABLE, cert)
    lowered = {str(k).lower(): v for k, v in payload.items()}
    message = str(lowered.get("servermessage") or "").strip().lower()
    if any(word in message + " " for word in _WITHDRAWN):
        answer = _answer(INVALID, cert)
        answer.message = WITHDRAWN_MESSAGE
        return answer
    if lowered.get("isvalidrequest") is False:
        return _answer(INVALID, cert)
    body = lowered.get("psacert")
    if not isinstance(body, dict):
        body = payload if "certnumber" in lowered else None
    if not isinstance(body, dict) or not body or "no data" in message:
        return _answer(NOT_FOUND, cert)
    record = {}
    for key, value in body.items():
        name = _FIELDS.get(str(key).lower())
        if not name or value is None:
            continue
        if isinstance(value, bool):
            text = "true" if value else "false"
        else:
            text = str(value).strip()[:120]
        if text:
            record[name] = text
    if not record.get("subject") and not record.get("card_grade") and \
            not record.get("grade_description"):
        return _answer(NOT_FOUND, cert)
    return _answer(MATCHED, cert, record)


def _retry_after(resp) -> float:
    try:
        value = float(resp.headers.get("Retry-After", ""))
    except (TypeError, ValueError, AttributeError):
        return _RATE_LIMIT_PAUSE
    return min(max(value, 1.0), _MAX_RETRY_AFTER)


def _fetch(cert: str) -> CertLookup:
    url = f"{BASE_URL}{CERT_PATH}{quote(cert, safe='')}"
    headers = {"Authorization": f"Bearer {config.PSA_API_TOKEN}",
               "Accept": "application/json"}
    for attempt in range(_RETRIES + 1):
        if not _spend():
            log.info("psa: daily limit of %s calls reached", config.PSA_DAILY_LIMIT)
            _failed("daily_limit")
            return _answer(RATE_LIMITED, cert)
        try:
            with _semaphore():
                resp = _send(url, headers, config.PSA_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001 - timeouts, DNS, resets
            # The exception's class only: its text can carry the URL, and
            # the URL is harmless, but the habit of logging less is the one
            # that keeps a header out of a log line.
            log.info("psa: lookup failed (%s), attempt %d",
                     type(exc).__name__, attempt + 1)
            if attempt < _RETRIES:
                time.sleep(0.5 * (2 ** attempt))
                continue
            _failed("unreachable")
            return _answer(UNAVAILABLE, cert)
        status = getattr(resp, "status_code", 0)
        if status in (401, 403):
            log.warning("psa: the token was refused (HTTP %s) -- lookups "
                        "paused for %d minutes", status, _UNAUTHORIZED_PAUSE // 60)
            _pause(_UNAUTHORIZED_PAUSE, UNAUTHORIZED)
            _failed(UNAUTHORIZED, status)
            return _answer(UNAUTHORIZED, cert)
        if status == 429:
            wait = _retry_after(resp)
            log.info("psa: rate limited -- lookups paused for %ds", int(wait))
            _pause(wait, RATE_LIMITED)
            _failed(RATE_LIMITED, status)
            return _answer(RATE_LIMITED, cert)
        if status in (204, 404):
            _succeeded()
            return _answer(NOT_FOUND, cert)
        if status == 400:
            _succeeded()
            return _answer(INVALID, cert)
        if status >= 500 or status == 0:
            if attempt < _RETRIES:
                time.sleep(0.5 * (2 ** attempt))
                continue
            _failed(UNAVAILABLE, status)
            return _answer(UNAVAILABLE, cert)
        if status != 200:
            _failed(UNAVAILABLE, status)
            return _answer(UNAVAILABLE, cert)
        try:
            payload = resp.json()
        except ValueError:
            _failed("bad_response", status)
            return _answer(UNAVAILABLE, cert)
        _succeeded()
        return parse(payload, cert)
    return _answer(UNAVAILABLE, cert)  # pragma: no cover - the loop returns


def lookup(cert_number: str) -> CertLookup:
    """PSA's record for `cert_number`. Never raises.

    The number is cleaned first (recognition.clean_cert: "Cert #1234 5678"
    reads 12345678) and a number that cannot be a PSA cert is answered
    INVALID without a request -- it would only spend the day's budget on a
    misread. A transcription with an unreadable digit ("?") is invalid the
    same way: guessing the digit would look up somebody else's card.
    """
    cert = clean_cert(cert_number, "PSA")
    if not cert:
        return _answer(INVALID, str(cert_number or "")[:20])
    if not config.psa_ready():
        return _answer(NOT_CONFIGURED, cert)
    hit = _cached(cert)
    if hit is not None:
        return hit
    paused = _paused()
    if paused:
        return _answer(paused, cert)
    with _lock:
        cert_lock = _cert_locks.setdefault(cert, threading.Lock())
    with cert_lock:
        # A second lookup of the same cert waited here for the first; its
        # answer is in the cache now, if it was one worth keeping.
        hit = _cached(cert)
        if hit is not None:
            return hit
        answer = _fetch(cert)
        _remember(cert, answer)
    with _lock:
        if len(_cert_locks) > _CACHE_MAX:
            _cert_locks.clear()
    log.info("psa: cert lookup -> %s", answer.status)
    return answer
