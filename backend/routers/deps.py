"""Handler helpers shared by main.py and the route modules beside this one.

What a handler needs that belongs to no one area: who and where the caller
is, whether they own the listing they name, their eBay credentials, the
tokens their AI calls cost, the sign-in rate limit, the opaque page cursor,
the superadmin gate with its audit trail, the reference a failure quotes to
the seller, and the runner for work the response should not wait on. They live here, not in main.py,
because a route module cannot import main.py — main includes the routers,
so the reverse is an import cycle.

main.py's own handlers call these too. A test that swaps main's `db` for a
stand-in therefore swaps this module's as well, or the ownership check below
reads the real one (tests/test_a_patch_on_main_never_silently_misses.py).
"""
from __future__ import annotations

import base64
import ipaddress
from datetime import datetime, timezone
from typing import Optional

from fastapi import HTTPException, Request

from .. import auth, db, ratelimit
from ..config import log
from ..marketplaces import ebay_provider
from ..services import background, errorlog, tokens


def uid(request: Request) -> Optional[str]:
    """The signed-in seller's id, or None for an anonymous caller."""
    user = auth.current_user(request)
    # The one choke point where the seller's id is already resolved. Doing
    # this in the request middleware instead would add a database read to
    # every asset fetch — and auth.current_user RAISES StorageUnavailable on
    # a database blip, which would turn one Neon hiccup into a failing
    # liveness probe on the only machine.
    errorlog.note_user(user["id"] if user else "")
    return user["id"] if user else None


def signed_in_uid(request: Request) -> str:
    """The signed-in seller's id, or 401 for an anonymous caller -- for the
    routes that mean nothing without an account."""
    user_id = uid(request)
    if not user_id:
        raise HTTPException(401, "Log in first.")
    return user_id


def signed_in_user(request: Request) -> dict:
    """signed_in_uid, for a route that needs the whole user row."""
    user = auth.current_user(request)
    if not user:
        raise HTTPException(401, "Log in first.")
    return user


def assert_session_owner(session_id: str, request: Request) -> None:
    """404 when this session's saved listing belongs to a DIFFERENT user.
    Session ids appear in media URLs and can leak, so possession of an id
    must not grant write access. Unsaved or unowned (anonymous) sessions
    pass — the app supports logged-out flows.

    Fails CLOSED on a database outage. This check is the only thing standing
    between a leaked session id and write access to someone else's photos,
    and it answers from the database — so if a read failure were treated like
    "no such listing", one Neon blip would quietly disable the guard on every
    session-scoped endpoint at once, while the rest of the app (on-disk
    sessions, /media) kept serving. A brief 503 is the right trade.

    A RESERVED id (`ebay-<item id>`, storage.is_reserved_id) is different:
    only the store import creates one, always for its seller, so a reserved
    id with no row -- or with a row nobody owns, which only this hole could
    have made -- is not a logged-out draft but somebody else's listing that
    has not been imported yet. It answers the same 404, so nobody can create
    the row or the photo folder the import will later write the seller's
    listing into. Inert without a database, where nothing is ever owned.
    """
    from .. import storage

    rec = db.get_listing_strict(session_id)
    if rec is db.UNAVAILABLE:
        raise HTTPException(
            503, "Can't verify who this listing belongs to right now — "
                 "please try again in a moment.")
    if (storage.is_reserved_id(session_id) and db.enabled()
            and not (rec and rec.get("user_id"))):
        raise HTTPException(404, "Listing not found")
    if rec and rec.get("user_id") and rec["user_id"] != uid(request):
        raise HTTPException(404, "Listing not found")
    if rec is None and db.enabled():
        # No listing row yet -- an upload whose first draft is still being
        # written, or waiting on the seller's notes. Whoever the id was
        # recorded for when it was put to work (db.SessionOwner) owns it in
        # the meantime; an id nobody recorded is a logged-out one and passes.
        lookup = getattr(db, "session_owner", None)
        owner = lookup(session_id) if lookup is not None else None
        if owner is db.UNAVAILABLE:
            raise HTTPException(
                503, "Can't verify who this listing belongs to right now — "
                     "please try again in a moment.")
        if owner and owner != uid(request):
            raise HTTPException(404, "Listing not found")


def ebay_creds_for(request: Request):
    """Build live eBay creds for the logged-in user, or None if not connected."""
    return ebay_provider.creds_for(uid(request))


# The AI token gate. An AI endpoint charges up front through these and
# refunds on failure ("only pay for AI that worked"). The bulk batch spends
# through tokens.spend itself: a seller who runs out mid-batch gets the
# items left as stub drafts, not a 402. When billing is off (no
# TOKENS_ENABLED / no DB) these are no-ops, so dev and self-hosted installs
# stay free.

def charge_uid(user_id: str, feature: str, units: int = 1, *,
               can_buy: bool = False):
    """Debit a logged-in user. Returns the spend record for tokens.refund(),
    or None when billing is off / the DB failed open. Raises 402 when broke;
    the 402 invites a purchase only when `can_buy` says the caller can make
    one (charge_ai decides that from the request; a caller with no request
    to go on -- a worker, a bulk action -- stays neutral)."""
    res = tokens.spend(user_id, feature, units)
    if res is not None and not res.get("ok"):
        raise HTTPException(402, tokens.insufficient_message(res, can_buy=can_buy))
    return res


def charge_ai(request: Request, feature: str, units: int = 1):
    """Token gate for a request-context AI endpoint. 401s anonymous callers
    when billing is on — balances are per-account, so metered AI requires a
    login (the logged-out flows keep working wherever billing is off)."""
    if not tokens.enabled():
        return None
    user_id = uid(request)
    if user_id is None:
        raise HTTPException(
            401, "Log in to use AI features — your token balance is per account.")
    return charge_uid(user_id, feature, units,
                      can_buy=tokens.can_buy(request.headers.get("origin", "")))


def client_ip(request: Request) -> str:
    """The caller's address, as the limits and the audit log know it.

    On Fly the edge writes the real client into Fly-Client-IP. Anywhere else
    nobody writes that header but the caller, so it is believed only when
    config.ON_FLY says Fly is in front; otherwise every per-address limit was
    one header away from meaning nothing (thirty logins, thirty "addresses").
    request.client is not the answer on Fly either: uvicorn runs with
    --forwarded-allow-ips='*' and fills it from the FIRST X-Forwarded-For
    entry, which the client can send.
    """
    from .. import config

    if config.ON_FLY:
        forwarded = (request.headers.get("Fly-Client-IP") or "").strip()
        if forwarded:
            return forwarded
    return request.client.host if request.client else "?"


_TOO_MANY = "Too many attempts. Wait a few minutes and try again."


def _limit_client(ip: str) -> str:
    """The client a limit counts: the address, or for IPv6 its /64.

    One subscriber is handed a whole /64, so keyed per address an attacker
    rotating through it was 2^64 clients with ten guesses each -- and 2^64
    fresh keys for any limit keyed on the address (see limit_client).
    """
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if addr.version == 6 and not addr.ipv4_mapped:
        return str(ipaddress.ip_network(f"{addr}/64", strict=False))
    return ip


def limit_client(request: Request) -> str:
    """The caller, as every per-address limit must key it: client_ip with
    IPv6 grouped by /64. A limit keyed on client_ip itself is a limit one
    subscriber can step around (tests/test_every_address_limit_counts_a_v6_
    block_as_one_client.py)."""
    return _limit_client(client_ip(request))


def too_many(message: str, retry_after: int) -> HTTPException:
    """A 429 that says when to come back (Retry-After, whole seconds)."""
    return HTTPException(429, message,
                         headers={"Retry-After": str(max(1, retry_after))})


def rate_limit_auth(request: Request, bucket: str,
                    max_attempts: Optional[int] = None) -> None:
    """429 when one client floods an auth endpoint (see backend/ratelimit).
    `max_attempts`: the bucket's own ceiling, when not ratelimit's default."""
    key = f"{bucket}:{limit_client(request)}"
    if not ratelimit.check(key, max_attempts=max_attempts):
        log.warning("auth: rate limited %s from %s", bucket,
                    client_ip(request))
        raise too_many(_TOO_MANY, ratelimit.retry_after(
            key, max_attempts=max_attempts))


def _account_key(bucket: str, account: str) -> str:
    return f"{bucket}-account:{(account or '').strip().lower()}"


def refuse_if_account_resting(bucket: str, account: str) -> None:
    """429 when `account` has had ratelimit.ACCOUNT_MAX_FAILURES failed
    attempts this window, from whatever addresses.

    Keyed on what the caller TYPED, so an address with no account behind it
    rests exactly like one with an account, and the same words come back as
    the per-client limit's: a throttle that only ever fired for real accounts
    would answer the question the login error is careful never to answer.
    Checked BEFORE the password, so a resting account costs no bcrypt.
    """
    key = _account_key(bucket, account)
    if not ratelimit.allowed(key, max_attempts=ratelimit.ACCOUNT_MAX_FAILURES):
        log.warning("auth: %s resting for one account after repeated "
                    "failures", bucket)
        raise too_many(_TOO_MANY, ratelimit.retry_after(
            key, max_attempts=ratelimit.ACCOUNT_MAX_FAILURES))


def note_account_failure(bucket: str, account: str) -> None:
    """Count one failed attempt against `account` (see the function above)."""
    ratelimit.check(_account_key(bucket, account),
                    max_attempts=ratelimit.ACCOUNT_MAX_FAILURES)


def forgive_account(bucket: str, account: str) -> None:
    """Forget the failures counted against `account`: for when its owner has
    just proved who they are some other way (a reset link from its mail),
    so a stranger's guessing at the old password does not keep them out."""
    ratelimit.forget(_account_key(bucket, account))


def page_cursor(stamp: Optional[str], row_id: Optional[str]) -> Optional[str]:
    """The opaque token naming one row, for the page that follows it.

    Base64url of "<stamp>|<id>" — encoded so the timestamp's colons and
    offset sign survive a query string untouched, and opaque so nobody starts
    hand-assembling one. It is the server's own words handed back; every read
    it feeds is scoped exactly as it would be without it, so a cursor says
    WHERE to start and never whose rows to start in.

    None when the row cannot name a place in the order. A blank half would
    mint a token the next request rejects as malformed — a 400 in the middle
    of a walk somebody started. No cursor degrades honestly instead: the page
    still says it was cut, and the button that could not have worked is
    simply not offered.
    """
    if not stamp or not row_id:
        return None
    raw = f"{stamp}|{row_id}"
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")


def cursor_from(token: str) -> tuple[datetime, str]:
    """Parse one, or raise 400.

    Refused rather than ignored. An ignored cursor answers with page one,
    which the client reads as the listings that FOLLOW the ones it has — so
    the store looks like it ends where it began, which is the bug paging
    exists to fix, arriving through the fix.
    """
    try:
        pad = "=" * (-len(token) % 4)
        raw = base64.urlsafe_b64decode(token + pad).decode()
        stamp, sep, last_id = raw.partition("|")
        if not sep or not last_id:
            raise ValueError("no separator")
        when = datetime.fromisoformat(stamp)
        # Same rule as everywhere else a stored timestamp is read: a naive one
        # is UTC, not local, or the comparison silently moves the page edge.
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        return when, last_id
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            400, "That listing page link is no longer valid — reload the page "
                 "to start from the top.") from exc


def require_superadmin(request: Request) -> dict:
    """The signed-in superadmin, or 404. Fail CLOSED.

    404 rather than 401/403, on purpose: (a) it does not confirm an admin
    surface exists to whoever is probing for one; (b) lib/api.js treats any
    401 as "session expired" and signs the caller out client-side — the
    wrong outcome for a curious logged-in seller who typed /api/admin into
    devtools. A database outage propagates as StorageUnavailable → 503, like
    every other authenticated route: "cannot check" is never "not an admin".
    The role is re-read from the user row on every request (current_user's
    per-request read), so revoking it takes effect immediately — there is no
    role claim inside the 30-day JWT to wait out.
    """
    user = auth.current_user(request)
    if not user or (user.get("role") or "") != "superadmin":
        raise HTTPException(404, "Not found")
    return user


def audit_admin(admin: dict, request: Request, action: str,
                target_type: str = "", target_id: str = "",
                data: Optional[dict] = None) -> str:
    """Write the audit row for an admin action, BEFORE the action runs.

    Raises (→ 503) when it cannot: an admin action that cannot be written
    down does not run. Returns the row id — token grants carry it in their
    ledger `ref`, so the two trails reconcile mechanically.
    """
    return db.admin_audit(admin, action, target_type=target_type,
                          target_id=target_id, ip=client_ip(request),
                          data=data)


def support_reference() -> str:
    """A short id tying what the seller was told to what the logs recorded.

    Short because someone has to read it out or paste it into an email. It is
    not a secret and identifies nothing on its own — it exists so mapping a
    failure to a product state does not throw the evidence away.

    It returns the CURRENT REQUEST's id rather than minting a fresh one per
    failure, as it once did. Same alphabet, same width — but the reference a
    seller quotes identifies the whole request, so it joins to every line
    that request logged and to its row in error_events, instead of to the
    single line at one failure site.

    Falls back to a fresh value off-request (a background sweep, a startup
    task), where there is no context to belong to.
    """
    return errorlog.current_reference() or errorlog.new_reference()


# Work the response should not wait on: an R2 push, a purge, an eBay upload.
# The runner lives in services/background.py so the marketplace providers
# share it; handlers call it by this name, which is the one a test patches
# to keep that work from starting.
in_background = background.run_in_background


# --- ai-guard: the AI gate ---------------------------------------------------
# One gate in front of every route that sends a seller's photos or words to an
# AI provider (Anthropic, Google's Gemini, Google Search through SerpApi). It
# holds whatever TOKENS_ENABLED says: billing is the price, this is who may
# ask at all and how much. The refusals are BACKEND section 4's contract:
#   401 {"code": "login_required"}
#   503 {"code": "ai_paused"}             (operator switch or monthly budget)
#   428 {"code": "ai_consent_required", "consent": {version, recipients, ...}}
#   429 {"code": "ai_rate_limited"}       with Retry-After
# each with a `detail` sentence a seller can act on, which is all an app built
# before the codes existed reads. The token charge (charge_ai) still follows
# the gate where a route bills.

def ai_gate(request: Request, cls: str, units: int = 1) -> Optional[str]:
    """Admit `units` of `cls` work (config.AI_LIMITS) for this caller, or
    raise the refusal. Returns the seller's id: None only on a server with
    no accounts where the local-development switch lets AI run anyway.

    Order: signed in, not paused, a current AI agreement, within the
    address's and the seller's limits and the providers' queues. A route
    whose units are known only after reading its body (a pile of photos)
    calls this once it knows them; services/body_limit has already run the
    first three steps before the body was read."""
    from ..services import ai_guard

    user_id = uid(request)
    ai_guard.admit_caller(user_id, limit_client(request), cls, units)
    return user_id


def ai_allowed(user_id: Optional[str]) -> bool:
    """For work running outside a request (a job thread): whether this
    seller's content may still go to a provider now -- not paused, agreement
    still current. A revoke or a pause seen here stops the job at its next
    item instead of after the whole batch."""
    from ..services import ai_guard

    return ai_guard.may_send(user_id)


async def ai_screen(request: Request, photos: int) -> bool:
    """For a plain upload, which asks nothing of AI and is never refused for
    it: whether its photo pass may still show the photos to the orientation
    screen (a seller who has agreed, within the photo_pass limit). On yes,
    the rest of this request's photo pass may screen. Awaited by the async
    handler itself, so the permission lands in the handler's own context,
    which the threadpool then copies into the pass."""
    from starlette.concurrency import run_in_threadpool

    from ..services import ai_guard

    user_id = await run_in_threadpool(uid, request)
    allowed = await run_in_threadpool(ai_guard.may_screen, user_id,
                                      limit_client(request), photos)
    if allowed:
        ai_guard.let_the_photo_pass_screen(user_id)
    return allowed
