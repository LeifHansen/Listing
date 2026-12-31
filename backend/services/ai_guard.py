"""What every piece of AI work must pass, and what it costs.

The controls here hold whether or not billing (TOKENS_ENABLED) is on. Tokens
are the price a seller pays; these are the app's own limits:

  * WHO: a signed-in seller with a current AI agreement (ai_consent). A server
    with no database has no accounts, so nobody can sign in there; AI runs on
    such a server only when AI_WITHOUT_ACCOUNTS says so, which is for local
    development, is off by default and is ignored in production.
  * WHETHER AT ALL: AI_ENABLED (the operator's switch) and the monthly budget
    (AI_MONTHLY_BUDGET_USD). Either one off pauses AI for everyone: 503
    ai_paused, and provider calls already queued are refused too.
  * HOW MUCH: per kind of work (config.AI_LIMITS), per seller per 15 minutes,
    per seller per day (in the database, so a deploy does not reset it) and
    per address per 15 minutes. 429 ai_rate_limited with Retry-After.
  * HOW MANY AT ONCE: a ceiling on calls in flight per provider. A call that
    finds them all taken waits; a request waits a short while and is then
    refused with 429 and Retry-After, a background job waits longer.
  * WHAT IT COST: every provider call is metered into db.ai_usage (scope
    "app", per provider per month) with its estimated cost, which is what the
    budget reads.

Refusals are `Refused`, an HTTPException that also carries the machine code
the clients branch on. A refusal raised inside a request is noted on the
request (begin_request, called by services/body_limit for every request), so
the body-limit middleware can put the code and Retry-After on the answer even
when a handler turned the exception into a plain HTTPException of its own on
the way out (they do: claude_ai.ai_error_message maps it to the same status
and sentence).
"""
from __future__ import annotations

import contextvars
import threading
import time
import functools
import inspect
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Callable, Iterator, Optional

from fastapi import HTTPException

from .. import config, db, ratelimit
from ..config import log
from . import ai_consent, orient

# The machine codes of the refusals (BACKEND contract, section 4).
LOGIN_REQUIRED = "login_required"
PAUSED = "ai_paused"
CONSENT_REQUIRED = "ai_consent_required"
RATE_LIMITED = "ai_rate_limited"

# What each refusal says. Sentences a seller can act on: no setting names.
_LOG_IN = "Log in to use AI drafting."
_PAUSED_BY_OPERATOR = ("AI drafting is paused right now. You can still upload "
                       "photos and write the listing yourself.")
_PAUSED_FOR_THE_MONTH = ("AI drafting is paused until next month. You can "
                         "still upload photos and write the listing yourself.")
_NO_ACCOUNTS = ("AI drafting isn't available on this server. You can still "
                "upload photos and write the listing yourself.")
_TOO_MANY = ("That's a lot of AI requests in a short time. Try again in "
             "about {wait}.")
_TOO_MANY_TODAY = ("You've reached today's limit for AI drafting. It starts "
                   "again at midnight UTC.")
_TOO_BIG = ("That's more at once than AI drafting takes. Try it with fewer "
            "items.")
_BUSY = "AI is busy right now. Try again in a few seconds."

# Seconds a refused-because-busy caller is told to wait.
_BUSY_RETRY_SECONDS = 15
# How long the month's spend read from the database is trusted before it is
# read again. Between reads, this process adds its own calls to it.
_SPEND_TTL_SECONDS = 30.0

# The providers whose calls are counted and capped, with their ceilings.
_CEILINGS = {
    "anthropic": lambda: config.AI_MAX_CONCURRENCY_ANTHROPIC,
    "gemini": lambda: config.AI_MAX_CONCURRENCY_GEMINI,
    "serpapi": lambda: config.AI_MAX_CONCURRENCY_SERPAPI,
}


class Refused(HTTPException):
    """An AI request turned away, with the code the clients branch on.

    `detail` stays a sentence: every shipped client shows `.detail` and reads
    nothing else (BACKEND section 4)."""

    def __init__(self, status: int, code: str, detail: str,
                 retry_after: Optional[int] = None,
                 extra: Optional[dict] = None):
        wait = max(1, int(retry_after)) if retry_after else None
        super().__init__(status, detail,
                         headers={"Retry-After": str(wait)} if wait else None)
        self.code = code
        self.retry_after = wait
        self.extra = dict(extra or {})

    def body(self) -> dict:
        out = {"detail": self.detail, "code": self.code}
        if self.retry_after:
            out["retry_after"] = self.retry_after
        out.update(self.extra)
        return out


# --- the request a refusal belongs to ----------------------------------------

class _Pending:
    """One request's most recent AI refusal, if any (see the module notes)."""
    __slots__ = ("refusal",)

    def __init__(self) -> None:
        self.refusal: Optional[Refused] = None


_REQUEST: contextvars.ContextVar[Optional[_Pending]] = contextvars.ContextVar(
    "ai_guard_request", default=None)


def begin_request() -> contextvars.Token:
    """Called by the body-limit middleware as each request starts. The
    handler's thread inherits it (run_in_threadpool copies the context); a
    thread a handler starts does not, which is how a background job's waits
    are told apart from a request's."""
    return _REQUEST.set(_Pending())


def end_request(token: contextvars.Token) -> None:
    _REQUEST.reset(token)


def in_request() -> bool:
    return _REQUEST.get() is not None


def pending_refusal() -> Optional[Refused]:
    """The refusal this request last raised, for the middleware."""
    pending = _REQUEST.get()
    return pending.refusal if pending is not None else None


def refuse(status: int, code: str, detail: str,
           retry_after: Optional[int] = None,
           extra: Optional[dict] = None) -> Refused:
    """Build a refusal and note it on the current request. Raise the result."""
    exc = Refused(status, code, detail, retry_after=retry_after, extra=extra)
    pending = _REQUEST.get()
    if pending is not None:
        pending.refusal = exc
    return exc


def as_refusal(exc: BaseException) -> Optional[Refused]:
    """`exc` if it is a refusal, or the refusal it was raised from."""
    seen = 0
    while exc is not None and seen < 5:
        if isinstance(exc, Refused):
            return exc
        exc = exc.__cause__ or exc.__context__
        seen += 1
    return None


# --- who ---------------------------------------------------------------------

def without_accounts_allowed() -> bool:
    """Whether a server with no accounts may run AI for whoever calls: the
    local-development switch, never in production."""
    return bool(config.AI_WITHOUT_ACCOUNTS) and not config.IS_PRODUCTION


def check_caller(user_id: Optional[str]) -> None:
    """Steps 1-3 of the gate: signed in, AI not paused, a current agreement.
    Needs only the request's headers, so services/body_limit runs it before
    an upload's body is read."""
    if not ai_consent.accounts():
        if not without_accounts_allowed():
            raise refuse(503, PAUSED, _NO_ACCOUNTS)
    elif not user_id:
        raise refuse(401, LOGIN_REQUIRED, _LOG_IN)
    reason = pause_reason()
    if reason:
        raise refuse(503, PAUSED, reason)
    try:
        ai_consent.check(user_id)
    except ai_consent.ConsentRequired as exc:
        raise refuse(428, CONSENT_REQUIRED, ai_consent.CONSENT_DETAIL,
                     extra={"consent": exc.disclosure}) from None


def may_send(user_id: Optional[str]) -> bool:
    """For a background pass deciding whether to ask a provider at all (the
    orientation screen): the same three answers as check_caller, as a yes or
    no. Never raises; a failure to read is a no."""
    pending = _REQUEST.get()
    before = pending.refusal if pending is not None else None
    try:
        check_caller(user_id)
    except HTTPException:
        return False
    except Exception as exc:  # noqa: BLE001 - "cannot tell" is "do not send"
        log.info("ai guard: not sending (%s)", type(exc).__name__)
        return False
    finally:
        # A no here is not the request's answer: leave nothing noted on it.
        if pending is not None:
            pending.refusal = before
    return True


# --- work done for a seller outside a request -----------------------------------

_DRAFTING: contextvars.ContextVar[Optional[tuple]] = contextvars.ContextVar(
    "ai_guard_drafting", default=None)


@contextmanager
def drafting_for(user_id: Optional[str]) -> Iterator[None]:
    """Mark the work inside as a drafting job this seller asked for, in the
    thread that runs it.

    Two things follow. The orientation screen (services/orient) runs only
    inside one: a plain upload sends nothing anywhere. And every provider
    call inside re-checks that the seller's agreement still stands (cached
    for a few seconds), so a withdrawal or a pause stops a running batch at
    its next call instead of after the whole pile."""
    token = _DRAFTING.set((user_id,))
    try:
        with orient.drafting(lambda: may_send(user_id)):
            yield
    finally:
        _DRAFTING.reset(token)


def drafting() -> Optional[tuple]:
    """(seller id,) inside drafting_for, else None."""
    return _DRAFTING.get()


def drafting_job(uid_arg: str = "uid") -> Callable:
    """Decorate a job worker so its whole run is drafting_for its seller:
    the seller id is the worker's argument named `uid_arg`. One line above
    a worker's `def`, nothing inside it re-indented."""
    def wrap(fn: Callable) -> Callable:
        sig = inspect.signature(fn)

        @functools.wraps(fn)
        def run(*args, **kwargs):
            bound = sig.bind_partial(*args, **kwargs)
            with drafting_for(bound.arguments.get(uid_arg)):
                return fn(*args, **kwargs)
        return run
    return wrap


# --- the photo pass of a plain upload -----------------------------------------

_MANUAL_WORDS = ("off", "false", "0", "no", "manual", "none")


def manual(value) -> bool:
    """Whether an upload's `ai` field asks for the manual path: no AI at all,
    not even the orientation screen (audit AI-09)."""
    return str(value or "").strip().lower() in _MANUAL_WORDS


def may_screen(user_id: Optional[str], client: str, photos: int) -> bool:
    """Whether a plain upload's photo pass may show its photos to the
    orientation screen (services/orient): the seller may send them (signed
    in, agreed, AI not paused) and the photo_pass limits have room for
    `photos`. A no is never a refusal: the upload goes on and the photos
    stay as shot. Never raises."""
    if not may_send(user_id):
        return False
    pending = _REQUEST.get()
    before = pending.refusal if pending is not None else None
    try:
        admit(user_id, client, "photo_pass", max(1, int(photos)))
    except HTTPException:
        return False
    except Exception as exc:  # noqa: BLE001 - "cannot tell" is "do not send"
        log.info("ai guard: not screening (%s)", type(exc).__name__)
        return False
    finally:
        if pending is not None:
            pending.refusal = before
    return True


def let_the_photo_pass_screen(user_id: Optional[str]) -> None:
    """Let the photo pass of the rest of the current request ask the
    orientation screen, which re-checks at that moment that the seller still
    may. Called from the async handler itself (directly, not in the
    threadpool): the threadpool copies this context into the pass."""
    orient.allow(lambda: may_send(user_id))


_ALLOWED_TTL_SECONDS = 10.0
_allowed_lock = threading.Lock()
_allowed: dict[str, tuple[bool, float]] = {}


def _still_allowed(user_id: Optional[str]) -> bool:
    key = user_id or ""
    now = time.monotonic()
    with _allowed_lock:
        hit = _allowed.get(key)
        if hit is not None and now < hit[1]:
            return hit[0]
    ok = may_send(user_id)
    with _allowed_lock:
        if len(_allowed) > 4096:
            _allowed.clear()
        _allowed[key] = (ok, now + _ALLOWED_TTL_SECONDS)
    return ok


# --- whether at all: the operator's switch and the budget ---------------------

def _month(now: Optional[datetime] = None) -> str:
    return (now or datetime.now(timezone.utc)).strftime("%Y-%m")


def _day(now: Optional[datetime] = None) -> str:
    return (now or datetime.now(timezone.utc)).strftime("%Y-%m-%d")


_spend_lock = threading.Lock()
# What this process has metered, per month (micro-dollars).
_local: dict[str, int] = {}
# The last read of the database's figure: for which month, what it said,
# what _local was at that moment, and when.
_read = {"period": "", "micros": 0, "local_at": 0, "at": float("-inf")}


def spend_micros() -> int:
    """This month's estimated AI spend, app-wide, in micro-dollars.

    From the database (every machine, every restart) refreshed at most every
    _SPEND_TTL_SECONDS, plus this process's own calls since. Without a
    database, this process's count alone. A failed read keeps the last figure
    (or this process's count): metering never blocks on the database."""
    period = _month()
    now = time.monotonic()
    with _spend_lock:
        local = _local.get(period, 0)
        if _read["period"] == period and now - _read["at"] < _SPEND_TTL_SECONDS:
            return _read["micros"] + (local - _read["local_at"])
    if not db.enabled():
        return local
    rows = db.ai_usage(period, "app")
    with _spend_lock:
        local = _local.get(period, 0)
        if rows is None:
            if _read["period"] != period:
                _read.update(period=period, micros=0, local_at=0)
            _read["at"] = now
            return _read["micros"] + (local - _read["local_at"])
        total = sum(int(r.get("micros") or 0) for r in rows)
        _read.update(period=period, micros=total, local_at=local, at=now)
        return total


def pause_reason() -> Optional[str]:
    """Why AI is paused for everyone, or None."""
    if not config.AI_ENABLED:
        return _PAUSED_BY_OPERATOR
    budget = config.AI_MONTHLY_BUDGET_USD
    if budget and spend_micros() >= int(budget * 1_000_000):
        return _PAUSED_FOR_THE_MONTH
    return None


def paused() -> bool:
    return pause_reason() is not None


# --- what it cost --------------------------------------------------------------

def _micros(provider: str, input_tokens: int, output_tokens: int,
            searches: int) -> int:
    if provider == "anthropic":
        return int(input_tokens * config.AI_COST_ANTHROPIC_INPUT_PER_MTOK
                   + output_tokens * config.AI_COST_ANTHROPIC_OUTPUT_PER_MTOK)
    if provider == "gemini":
        return int(input_tokens * config.AI_COST_GEMINI_INPUT_PER_MTOK
                   + output_tokens * config.AI_COST_GEMINI_OUTPUT_PER_MTOK)
    if provider == "serpapi":
        return int(searches * config.SERPAPI_COST_PER_SEARCH * 1_000_000)
    return 0


def record(provider: str, input_tokens: int = 0, output_tokens: int = 0,
           searches: int = 0) -> None:
    """Meter one provider call: one unit and its estimated cost, into this
    month's app-wide count. Never raises; never blocks the call it meters."""
    try:
        micros = _micros(provider, max(0, int(input_tokens or 0)),
                         max(0, int(output_tokens or 0)),
                         max(0, int(searches or 0)))
        period = _month()
        with _spend_lock:
            _local[period] = _local.get(period, 0) + micros
        if db.ai_usage_add("app", period, provider, units=1,
                           micros=micros) is None:
            log.warning("ai guard: could not write the %s meter; counted in "
                        "this process only", provider)
    except Exception as exc:  # noqa: BLE001 - metering never costs a call
        log.warning("ai guard: metering failed (%s)", type(exc).__name__)


def record_anthropic(resp) -> None:
    usage = getattr(resp, "usage", None)

    def n(name: str) -> int:
        value = getattr(usage, name, 0) if usage is not None else 0
        return value if isinstance(value, int) else 0

    # A cache write costs a quarter more than plain input, a cache read a
    # tenth of it: counted that way so the estimate tracks the bill.
    record("anthropic",
           input_tokens=(n("input_tokens")
                         + n("cache_creation_input_tokens") * 5 // 4
                         + n("cache_read_input_tokens") // 10),
           output_tokens=n("output_tokens"))


def record_gemini(payload: dict) -> None:
    usage = (payload or {}).get("usageMetadata") or {}

    def n(name: str) -> int:
        value = usage.get(name) or 0
        return value if isinstance(value, int) else 0

    record("gemini", input_tokens=n("promptTokenCount"),
           output_tokens=n("candidatesTokenCount") + n("thoughtsTokenCount"))


# --- how many at once -----------------------------------------------------------

class _Slots:
    """A counting gate whose size is read at each acquire (config reloads)."""

    def __init__(self) -> None:
        self.cond = threading.Condition()
        self.busy = 0
        self.waiting = 0

    def acquire(self, limit: int, timeout: float) -> bool:
        deadline = time.monotonic() + max(0.0, timeout)
        with self.cond:
            self.waiting += 1
            try:
                while self.busy >= max(1, limit):
                    left = deadline - time.monotonic()
                    if left <= 0:
                        return False
                    self.cond.wait(left)
                self.busy += 1
                return True
            finally:
                self.waiting -= 1

    def release(self) -> None:
        with self.cond:
            self.busy = max(0, self.busy - 1)
            self.cond.notify()


_SLOTS = {name: _Slots() for name in _CEILINGS}


def _busy(retry_after: int = _BUSY_RETRY_SECONDS) -> Refused:
    return refuse(429, RATE_LIMITED, _BUSY, retry_after=retry_after)


@contextmanager
def call(provider: str) -> Iterator[None]:
    """Hold one of `provider`'s slots for one call.

    Refused (503) when AI has been paused since the caller was admitted, so
    a running job stops at its next call. A request waits at most
    AI_BUSY_WAIT_SECONDS for a slot and is then refused (429, Retry-After); a
    background job waits up to AI_WORKER_WAIT_SECONDS."""
    reason = pause_reason()
    if reason:
        raise refuse(503, PAUSED, reason)
    acting = _DRAFTING.get()
    if acting is not None and not _still_allowed(acting[0]):
        raise refuse(428, CONSENT_REQUIRED, ai_consent.CONSENT_DETAIL)
    slots = _SLOTS[provider]
    wait = (config.AI_BUSY_WAIT_SECONDS if in_request()
            else config.AI_WORKER_WAIT_SECONDS)
    if not slots.acquire(_CEILINGS[provider](), wait):
        log.warning("ai guard: no %s slot within %.0fs", provider, wait)
        raise _busy()
    try:
        yield
    finally:
        slots.release()


def queue_full() -> bool:
    """Whether some provider already has AI_MAX_WAITING calls queued: a new
    request then gets its 429 up front instead of joining the queue."""
    limit = max(1, config.AI_MAX_WAITING)
    return any(s.waiting >= limit for s in _SLOTS.values())


# --- how much ---------------------------------------------------------------------

_configured: set[str] = set()
_configure_lock = threading.Lock()
# The limiter keys this module has used, when a test asks for them to be
# tracked (tests/conftest.py); None in production, which never resets.
_TEST_KEYS: Optional[set] = None


def _account_bucket(cls: str) -> str:
    bucket = f"ai-{cls}"
    if bucket not in _configured:
        with _configure_lock:
            if bucket not in _configured:
                # Strict: a count that guards money is never forgiven to make
                # room; sized above the sellers active in any 15 minutes.
                ratelimit.configure(bucket, cap=config.AI_ACCOUNT_ROOM,
                                    strict=True)
                _configured.add(bucket)
    return bucket


def take(key: str, limit: int, units: int) -> tuple[bool, int]:
    """ratelimit.take, remembering the key when a test asked for that (so
    reset() can forget exactly what this module counted)."""
    if _TEST_KEYS is not None:
        _TEST_KEYS.add(key)
    return ratelimit.take(key, limit, units)


def _in_words(seconds: int) -> str:
    minutes = max(1, round(seconds / 60))
    return "a minute" if minutes == 1 else f"{minutes} minutes"


def _until_midnight(now: Optional[datetime] = None) -> int:
    now = now or datetime.now(timezone.utc)
    tomorrow = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0,
                                                 microsecond=0)
    return max(1, int((tomorrow - now).total_seconds()))


def admit(user_id: Optional[str], client: str, cls: str,
          units: int = 1) -> None:
    """Step 4 of the gate: `units` of `cls` work within the address's and the
    seller's 15-minute limits and the seller's daily one, and room in the
    providers' queues. A refusal spends nothing of the limit that refused it
    (the ones checked before it keep their count, which errs towards the
    limit). The daily count lives in the database and fails OPEN on a
    database error, as the token charge does."""
    per_15, per_day, per_address = config.AI_LIMITS[cls]
    units = max(1, int(units))
    for limit in (per_15, per_day, per_address):
        if limit and units > limit:
            raise refuse(429, RATE_LIMITED, _TOO_BIG,
                         retry_after=ratelimit.WINDOW_SECONDS)
    if per_address and client:
        ok, wait = take(f"ai-{cls}-ip:{client}", per_address, units)
        if not ok:
            raise refuse(429, RATE_LIMITED,
                         _TOO_MANY.format(wait=_in_words(wait)),
                         retry_after=wait)
    if user_id and per_15:
        ok, wait = take(f"{_account_bucket(cls)}:{user_id}", per_15, units)
        if not ok:
            raise refuse(429, RATE_LIMITED,
                         _TOO_MANY.format(wait=_in_words(wait)),
                         retry_after=wait)
    if user_id and per_day:
        res = db.ai_usage_add(f"u:{user_id}", _day(), cls, units=units,
                              cap_units=per_day)
        if res is not None and not res.get("ok"):
            raise refuse(429, RATE_LIMITED, _TOO_MANY_TODAY,
                         retry_after=_until_midnight())
    if queue_full():
        raise _busy()


def admit_caller(user_id: Optional[str], client: str, cls: str,
                 units: int = 1) -> None:
    """The whole gate, in its order: signed in, not paused, agreed, within
    the limits. deps.ai_gate is this for a request.

    `units` 0 is for a request whose work was already counted when it was
    asked for (the second step of a two-step drafting job): the caller is
    checked and nothing is counted again."""
    if cls not in config.AI_LIMITS:
        raise ValueError(f"unknown AI work class {cls!r}")
    check_caller(user_id)
    if int(units) > 0:
        admit(user_id, client, cls, units)
    elif queue_full():
        raise _busy()


# --- the operator's view ------------------------------------------------------------

def diagnostics() -> dict:
    """For /api/admin/diagnostics: whether AI runs and, if not, why; this
    month's provider calls and estimated cost against the budget; the calls
    in flight; and the agreement sellers are asked for. Counts only. Never
    raises: a part that cannot be read is None."""
    period = _month()
    budget = config.AI_MONTHLY_BUDGET_USD
    out: dict = {
        "enabled": bool(config.AI_ENABLED),
        "paused": None,
        "consent_required": bool(config.AI_CONSENT_REQUIRED),
        "consent_version": None,
        "recipients": None,
        "without_accounts": None,
        "period": period,
        "budget_usd": budget,
        "spend_usd": None,
        "providers": None,
        "in_flight": {name: slots.busy for name, slots in _SLOTS.items()},
        "waiting": {name: slots.waiting for name, slots in _SLOTS.items()},
    }
    try:
        spend = spend_micros()
        out["spend_usd"] = round(spend / 1_000_000, 4)
        if not config.AI_ENABLED:
            out["paused"] = "operator"
        elif budget and spend >= int(budget * 1_000_000):
            out["paused"] = "budget"
        rows = db.ai_usage(period, "app") if db.enabled() else None
        if rows is not None:
            out["providers"] = {
                r["kind"]: {"calls": r["units"],
                            "cost_usd": round(r["micros"] / 1_000_000, 4)}
                for r in rows}
    except Exception as exc:  # noqa: BLE001 - diagnostics answer regardless
        log.warning("ai guard: diagnostics could not read usage (%s)",
                    type(exc).__name__)
    try:
        shown = ai_consent.disclosure()
        out["consent_version"] = shown["version"]
        out["recipients"] = [r["key"] for r in shown["recipients"]]
        out["without_accounts"] = (not ai_consent.accounts()
                                   and without_accounts_allowed())
    except Exception as exc:  # noqa: BLE001
        log.warning("ai guard: diagnostics could not read the agreement "
                    "(%s)", type(exc).__name__)
    return out


# --- tests ----------------------------------------------------------------------------

def reset() -> None:
    """Forget the counts and caches this module keeps (tests)."""
    keys = list(_TEST_KEYS or ())
    if _TEST_KEYS is not None:
        _TEST_KEYS.clear()
    for key in keys:
        ratelimit.forget(key)
    with _spend_lock:
        _local.clear()
        _read.update(period="", micros=0, local_at=0, at=float("-inf"))
    with _allowed_lock:
        _allowed.clear()
    for slots in _SLOTS.values():
        with slots.cond:
            slots.busy = 0
            slots.cond.notify_all()
