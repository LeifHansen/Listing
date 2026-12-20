"""Email/password auth: bcrypt hashing + JWT session cookies.

Accounts require a database (see db.py). Auth is optional at the app level:
anonymous users can still create listings; logged-in users get durable,
per-account listing history.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import hmac
import re
import secrets
import string
import time
import uuid
from typing import Optional

import bcrypt
import jwt
from fastapi import Request, Response

from . import config, crypto, db

COOKIE_NAME = "thryft_session"
TOKEN_TTL_DAYS = 30
# A session in use renews itself (renewed_token): once the token a request
# was accepted under is RENEW_AFTER_DAYS old, GET /api/auth/me hands back a
# fresh one for the same session. However much it is used, no token of a
# session lives past SESSION_MAX_DAYS from the sign-in that started it.
RENEW_AFTER_DAYS = 7
SESSION_MAX_DAYS = 180
_DAY = 86400


def native_origins() -> tuple[str, ...]:
    """The origins the iOS and Android shells' pages live on. They call this
    API cross-origin with a Bearer token, because the cookie never travels
    there. The CORS list, the crash answer's CORS headers and the session
    token in a JSON answer are for these origins and no others."""
    return tuple(dict.fromkeys((config.NATIVE_APP_ORIGIN,
                                "capacitor://localhost", "https://localhost",
                                "http://localhost")))


def may_hold_token(request: Request) -> bool:
    """Should this answer carry the session token in its JSON?

    A browser keeps its session in the HttpOnly cookie, where no script can
    read it; handing the same credential to the page in JSON undoes that.
    Browsers send Origin on every POST, so a request with no Origin, or one
    from an app shell, gets the token, and a web page does not (AU-12)."""
    origin = request.headers.get("origin")
    return not origin or origin in native_origins()


# bcrypt reads at most 72 bytes of a password. bcrypt 4 dropped the rest
# silently; bcrypt 5 (in requirements since 2026-09-09) raises ValueError
# instead. Unhandled, that made signup a 500 for any passphrase over 72 bytes
# (87 ASCII characters, or 19 emoji) and -- worse -- locked out every account
# created BEFORE the bump with one: checkpw raised, verify_password said
# "wrong password", and there is no reset flow. Cutting to 72 bytes here is
# exactly what bcrypt 4 did, so every existing hash still verifies.
_BCRYPT_MAX_BYTES = 72


def _pw_bytes(password: str) -> bytes:
    return password.encode()[:_BCRYPT_MAX_BYTES]


def hash_password(password: str) -> str:
    return bcrypt.hashpw(_pw_bytes(password), bcrypt.gensalt()).decode()


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(_pw_bytes(password), password_hash.encode())
    except Exception:  # noqa: BLE001
        return False


# The hash a login checks against when there is no account for that address.
#
# `login` used to return before bcrypt ran when the email was unknown, so a
# failed attempt cost ~270ms for an address that HAS an account here and
# essentially nothing for one that does not. The message was correctly
# identical either way; the clock was the answer. That is a legible oracle
# over any network, on an endpoint built to take an email and a guess -- and
# what it confirms is which sellers have a connected eBay identity, their
# photos and their listings behind one password, which is exactly the list a
# credential-stuffing run wants first.
#
# So the work happens either way. Built at import from the same gensalt() the
# real hashes use, so the cost factor tracks whatever this app hashes with
# rather than being pinned to a number that would drift; of a token no request
# can carry, because anything a caller could supply and match here would log
# them in as nobody. It costs one bcrypt per unknown-email attempt, which the
# auth rate limiter already bounds -- and that limiter counts every attempt,
# successful or not, precisely so this cost is capped.
_ABSENT_PASSWORD_HASH = bcrypt.hashpw(
    b"\x00 no account -- see verify_password", bcrypt.gensalt()).decode()


# --- what sign-up, reset and change accept -----------------------------------
#
# Sign-up used to check `"@" in email` and a length, so `@`, `a b@c d`, an
# address carrying CR LF and a Bcc: line, and the password `password` all
# made accounts -- and once a reset link is mailed, every stored address is
# a recipient. Login does NOT use these: an address stored before them must
# still sign in.

# The local part as RFC 5322 "dot-atom": letters, digits and these, in
# dot-separated runs. No quotes, commas, angle brackets or spaces -- the
# characters that let one address turn into several in a mail header.
_LOCAL_PART = re.compile(r"^[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
                         r"(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$")
_DOMAIN_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def normalize_email(raw) -> Optional[str]:
    """The address as it is stored (trimmed, lower-cased), or None when it
    is not one that can receive mail: at most 254 characters, one `@`, a
    local part of at most 64, a domain of at least two dot-separated labels.

    Refuses a quoted local part and a non-ASCII domain; nobody signs up
    with either, and both are what header tricks are made of."""
    if not isinstance(raw, str):
        return None
    email = raw.strip().lower()
    if not email or len(email) > 254 or email.count("@") != 1:
        return None
    local, domain = email.split("@")
    if not 1 <= len(local) <= 64 or not _LOCAL_PART.match(local):
        return None
    labels = domain.split(".")
    if len(labels) < 2 or not all(_DOMAIN_LABEL.match(x) for x in labels):
        return None
    return email


PASSWORD_MIN_LENGTH = 8
PASSWORD_TOO_SHORT = "Password must be at least 8 characters"
PASSWORD_TOO_EASY = "That password is too easy to guess. Try a longer phrase."

# What people dress up with digits and punctuation ("Password123!",
# "welcome2024"): a password whose core is one of these is refused.
_COMMON_CORES = frozenset("""
    password passwort passwd passw0rd p@ssword p@ssw0rd pa55word pa55w0rd
    pass passpass qwerty qwertz azerty qwer asdf zxcv asdfgh asdfghjkl
    zxcvbn zxcvbnm qazwsx qweasd letmein welcome iloveyou admin
    administrator root login guest user test testing demo changeme default
    secret monkey dragon master shadow sunshine princess football baseball
    soccer hockey superman batman starwars trustno whatever freedom hello
    abc abcd abcdef abc123 thryft thryftshop thriftshop ebay seller
""".split())
# Whole passwords the rules below would not catch.
_COMMON_WHOLE = frozenset("""
    12341234 11223344 123123123 12121212 1234512345 123321123 121212121
    zaq12wsx aa123456 qwe123qwe a1b2c3d4 1q2w3e4r5t q1w2e3r4
""".split())
# Runs along a keyboard or a counting order: any stretch of these is one.
_RUNS = ("01234567890123456789", "98765432109876543210",
         "qwertyuiopasdfghjklzxcvbnm", "abcdefghijklmnopqrstuvwxyz",
         "zyxwvutsrqponmlkjihgfedcba", "1q2w3e4r5t6y7u8i9o0p",
         "q1w2e3r4t5y6u7i8o9p0", "1qaz2wsx3edc4rfv5tgb6yhn7ujm",
         "qazwsxedcrfvtgbyhnujmikolp", "!@#$%^&*()")
_DRESSING = string.digits + string.punctuation + string.whitespace


def password_problem(password, email: str = "") -> Optional[str]:
    """Why `password` will not do for this account, or None.

    Length first, in the sentence the sign-up form has always shown; then
    the ones that fall to the first guesses anyone makes -- blank or one
    repeated character, a keyboard or counting run, a common password with
    digits or punctuation around it, the address itself. No composition
    rules: a long phrase of plain words is a good password."""
    if not isinstance(password, str) or len(password) < PASSWORD_MIN_LENGTH:
        return PASSWORD_TOO_SHORT
    lowered = password.lower()
    if not lowered.strip() or len(set(lowered)) == 1:
        return PASSWORD_TOO_EASY
    if lowered in _COMMON_WHOLE or any(lowered in run for run in _RUNS):
        return PASSWORD_TOO_EASY
    core = lowered.strip(_DRESSING)
    if core in _COMMON_CORES:
        return PASSWORD_TOO_EASY
    address = (email or "").strip().lower()
    if address:
        local = address.split("@", 1)[0].strip(_DRESSING)
        if lowered == address or core == address or (local and core == local):
            return PASSWORD_TOO_EASY
    return None


def _epoch(stamp) -> Optional[int]:
    """A stored stamp as whole UTC seconds. SQLite hands back naive
    datetimes; every stamp is written in UTC."""
    if not stamp:
        return None
    if isinstance(stamp, str):
        stamp = _dt.datetime.fromisoformat(stamp)
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=_dt.timezone.utc)
    return int(stamp.timestamp())


def public_user(user: dict) -> dict:
    """What a client is shown of its own account: a fixed projection, so a
    field added to the row for the server's own use (the revocation stamp,
    the role's history, a list of ended sessions) never rides along."""
    return {"id": user["id"], "email": user["email"],
            "display_name": user.get("display_name") or "",
            "role": user.get("role") or "user",
            "created_at": user.get("created_at")}


def make_token(user_id: str, valid_from=None, *, sid: Optional[str] = None,
               auth_time: Optional[int] = None,
               expires: Optional[int] = None) -> str:
    """Mint a session token: the cookie's value on the web, and the Bearer
    credential native clients send.

    `valid_from` is the account's `sessions_valid_from` as read when the
    session starts. It goes in as `rv`, the generation the token belongs to,
    and the token is good exactly while that is still the account's stamp --
    so a session can start in the very second the account's other sessions
    were revoked (see _revoked).

    `sid` names the session and `auth_time` is when its sign-in happened. A
    sign-in leaves both out (a new session, starting now); a renewal passes
    the session's own, so a logout ends every token the session was ever
    given (see session_id). `expires` is a renewal's end, already capped."""
    now = int(_dt.datetime.now(_dt.timezone.utc).timestamp())
    started = int(auth_time) if auth_time is not None else now
    end = (int(expires) if expires is not None
           else min(now + TOKEN_TTL_DAYS * _DAY, started + SESSION_MAX_DAYS * _DAY))
    payload = {"sub": user_id, "iat": now, "exp": end,
               "sid": sid or secrets.token_urlsafe(9), "auth_time": started}
    rv = _epoch(valid_from)
    if rv is not None:
        payload["rv"] = rv
    return jwt.encode(payload, crypto.purpose_key("session"), algorithm="HS256")


def session_id(claims: dict) -> str:
    """The session a decoded token belongs to: its `sid`, or, for a token
    minted before sessions carried one, the second it was issued in -- which
    the cookie's token and the JSON's shared when one sign-in minted both.
    A renewal keeps this, so one logout ends every copy."""
    sid = claims.get("sid")
    if isinstance(sid, str) and sid:
        return sid
    return f"iat:{claims.get('iat')}"


def _started(claims: dict) -> int:
    """When the token's session signed in (its `iat` when it predates
    `auth_time`)."""
    return int(claims.get("auth_time") or claims.get("iat") or 0)


def session_ends(claims: dict) -> int:
    """The latest moment any token of this session can be valid: the cap,
    counted from its sign-in."""
    return _started(claims) + SESSION_MAX_DAYS * _DAY


def logged_out_until(claims: dict) -> int:
    """How long a logout's record of this session has to last: until no
    token of it can be valid anyway.

    Every token a session is given lasts at most TOKEN_TTL_DAYS from when it
    was minted, and none is minted once the logout is recorded (a renewal
    needs a session current_user accepted), so the record outlives every
    copy by lasting TOKEN_TTL_DAYS from now -- plus a day for a renewal
    racing the logout -- and never needs to pass the session's cap. It used
    to last to the cap, 180 days from the sign-in: the record rides on the
    account's row, and past db.REVOKED_SESSIONS_KEPT live ones every
    session ends, so fifty sign-outs on a shared computer over half a year
    also signed the seller out of their phone."""
    now = int(_dt.datetime.now(_dt.timezone.utc).timestamp())
    return min(now + (TOKEN_TTL_DAYS + 1) * _DAY, session_ends(claims))


def renewed_token(request: Request) -> Optional[tuple[str, int]]:
    """(token, expires) for the session this request was ACCEPTED under,
    when its token is RENEW_AFTER_DAYS old and the session can still gain
    time before its cap; None otherwise.

    Reads only what current_user recorded, so a session it refused --
    revoked, logged out, disabled, expired -- is never extended. The fresh
    token keeps the session's id and sign-in time and is minted under the
    account's current generation."""
    claims = getattr(request.state, "auth_claims", None)
    user = getattr(request.state, "auth_user", None)
    if not claims or not user:
        return None
    now = int(_dt.datetime.now(_dt.timezone.utc).timestamp())
    if now - int(claims.get("iat") or 0) < RENEW_AFTER_DAYS * _DAY:
        return None
    expires = min(now + TOKEN_TTL_DAYS * _DAY, session_ends(claims))
    if expires <= max(int(claims.get("exp") or 0), now):
        return None
    return make_token(user["id"], user.get("sessions_valid_from"),
                      sid=session_id(claims), auth_time=_started(claims),
                      expires=expires), expires


def start_session(user: dict) -> str:
    """The token for a sign-in that just happened, under the generation the
    account's row says is current."""
    return make_token(user["id"], user.get("sessions_valid_from"))


def set_session_cookie(response: Response, user_id: str, secure: bool,
                       token: Optional[str] = None,
                       max_age: Optional[int] = None) -> None:
    """Put the session in the cookie: `token` when the caller has minted it
    (so the cookie and the JSON answer carry ONE session), else a new one.
    `max_age`: a renewal's remaining life, when it is shorter than a new
    session's."""
    response.set_cookie(
        COOKIE_NAME,
        token or make_token(user_id),
        max_age=max_age if max_age is not None else TOKEN_TTL_DAYS * _DAY,
        httponly=True,
        samesite="lax",
        secure=secure,
    )


def clear_session_cookie(response: Response) -> None:
    response.delete_cookie(COOKIE_NAME)


def current_user(request: Request) -> Optional[dict]:
    """Return the logged-in user dict, or None.

    Accepts either the session cookie (web) or an `Authorization: Bearer`
    header (native/mobile clients).

    None means "no valid session": no token, an expired or garbled one, or a
    revoked one. It does NOT mean "we could not check" — that raises
    StorageUnavailable, which the app answers as a 503.

    The distinction is the whole point. Every ownership check, every uid, and
    every logged-in screen ends here, so a swallowed read failure did not
    surface as an error; it logged the seller out. The store came back as the
    logged-out pitch, the notifications bell reported nothing sold, eBay
    reported itself disconnected without the account ever being read, and
    writes failed as 404s because the record "belonged to someone else".

    A caller with no token, or one whose token does not decode, never reaches
    storage — so the logged-out flows keep working through an outage, and only
    the requests that were being silently downgraded get the 503.
    """
    # Memoized per request: handlers call this several times (uid checks,
    # creds building, ownership asserts) and each call was a full DB
    # round-trip to Neon — several serial cross-region queries per publish.
    if hasattr(request.state, "auth_user"):
        return request.state.auth_user
    payload, via = _presented(request)
    if payload is None:
        request.state.auth_user = None
        return None
    # Deliberately outside a catch-all, and deliberately before the memo is
    # written: a handler calls this several times, and recording a failure as
    # "anonymous" would hand the later calls the answer the first one refused.
    user = db.get_user_by_id(payload.get("sub", ""))
    try:
        revoked = user is not None and _revoked(payload, user)
    except Exception:  # noqa: BLE001 - unplaceable token -> not authenticated
        revoked = True
    # A disabled account's live sessions end at the same chokepoint a revoked
    # one's do. Checked after the revocation logic on purpose: this only ever
    # converts a VALID session to None, never a failure to None — the
    # StorageUnavailable path above is untouched.
    if user is not None and user.get("disabled_at"):
        revoked = True
    # A session its owner logged out of (POST /api/auth/logout): the list
    # rides on the row just read, so this costs no query either.
    if user is not None and not revoked and _logged_out(payload, user):
        revoked = True
    if user is not None:
        # The server's own bookkeeping, never part of what a handler sees.
        user = {k: v for k, v in user.items() if k != "revoked_sids"}
    request.state.auth_user = None if revoked else user
    if request.state.auth_user is not None:
        # What renewed_token reads: the claims this request was accepted
        # under, and whether they came in the cookie or a Bearer header.
        request.state.auth_claims = payload
        request.state.auth_via = via
    return request.state.auth_user


def _decode_session(token: str) -> Optional[dict]:
    """The claims of a valid, unexpired SESSION token; None for anything
    else, a ticket included."""
    if not token:
        return None
    try:
        payload = jwt.decode(token, crypto.purpose_key("session"),
                             algorithms=["HS256"])
    except jwt.InvalidSignatureError:
        payload = _decode_legacy_session(token)
    except Exception:  # noqa: BLE001 - expired/invalid token -> anonymous
        return None
    # A connect ticket (make_ticket) was signed with the same key and decoded
    # just as cleanly, so without this it WAS a session: the 60-second
    # credential that rides a redirect's query string -- into browser history
    # and the access log -- signed its holder in as the seller, who could then
    # mint a fresh ticket every minute and stay signed in indefinitely. Tickets
    # have their own key now, but one minted before that still decodes under
    # the legacy fallback, and only a session token lacks `purpose`;
    # verify_ticket refuses the other direction.
    if not isinstance(payload, dict) or "purpose" in payload:
        return None
    return payload


def _decode_legacy_session(token: str) -> Optional[dict]:
    """A session token signed with SECRET_KEY itself, as every token was
    before each job took its own key (crypto.purpose_key): accepted so the
    deploy signs nobody out, and only in the shape those tokens had -- no
    `sid`, which every token minted since carries. They lived 30 days and a
    renewal re-signs one under the session key, so 30 days after the deploy
    none is left and this fallback can go."""
    try:
        payload = jwt.decode(token, config.SECRET_KEY, algorithms=["HS256"])
    except Exception:  # noqa: BLE001 - expired/invalid token -> anonymous
        return None
    if not isinstance(payload, dict) or "sid" in payload:
        return None
    return payload


def _presented(request: Request) -> tuple[Optional[dict], str]:
    """The session token a request carries, decoded, and how it came.

    The cookie first (the web app), then the Bearer header (the shells). A
    cookie that does not decode -- a stale one from an old key, a garbled
    one -- no longer hides a header that does (AU-15c)."""
    cookie = request.cookies.get(COOKIE_NAME)
    if cookie:
        payload = _decode_session(cookie)
        if payload is not None:
            return payload, "cookie"
    authz = request.headers.get("Authorization", "")
    if authz.startswith("Bearer "):
        payload = _decode_session(authz[7:].strip())
        if payload is not None:
            return payload, "bearer"
    return None, ""


def presented_session(request: Request) -> Optional[dict]:
    """The claims of the session token this request carries, checked for
    signature and expiry only: what a logout needs to name the session it
    ends, whatever state the account is in."""
    return _presented(request)[0]


def _logged_out(claims: dict, user: dict) -> bool:
    """Was this token's session ended by a logout (db.revoke_session)?"""
    entries = user.get("revoked_sids") or ()
    if not entries:
        return False
    sid = session_id(claims)
    return any(isinstance(e, (list, tuple)) and e and e[0] == sid
               for e in entries)


def _revoked(payload: dict, user: dict) -> bool:
    """Was this token issued before the account cancelled its sessions?

    The session JWT is self-contained and lives 30 days, so clearing the
    cookie ends nothing for anyone else holding a copy. `sessions_valid_from`
    is what "log out everywhere" writes down, and it is already on the user
    dict this request just fetched — no second round trip.

    A token minted since sessions carry a generation names it in `rv` (see
    make_token): it is good exactly while `rv` is the account's stamp. The
    stamp only ever moves forward (db._next_session_stamp), so no revoked
    generation can come back.

    A token minted before that has no `rv` and keeps the rule it was issued
    under, with its two deliberate refusals:

      - `iat` and the stamp are whole seconds, so a token minted in the same
        second as the revocation cannot be told from one minted just before
        it. `<=` refuses it. The alternative leaves a one-second hole in the
        control on the very request that follows the button;
      - a token with no `iat` cannot be placed relative to the stamp at all.
        Nothing this app mints lacks one, and "cannot tell" is not "allow".
    """
    cutoff = user.get("sessions_valid_from")
    if not cutoff:
        return False
    cut = _epoch(cutoff)
    generation = payload.get("rv")
    if generation is not None:
        return int(generation) != cut
    issued = payload.get("iat")
    if issued is None:
        return True
    return int(issued) <= cut


# A ticket for one of these purposes is spent by its first use. A connect
# ticket rides a URL -- into history, logs, a screen someone else can see --
# and until it was spent, a copy started a second connect for the seller
# for as long as it lived. The confirm token a connect page issues
# ("connect-confirm:<nonce>") is NOT spent: it only works in the browser
# holding the page's SameSite=Strict nonce cookie, so a replay from
# anywhere else fails already, and spending it would turn a double-click on
# "Continue" into a dead link.
SINGLE_USE_PURPOSES = frozenset({"connect"})


def make_ticket(user_id: str, purpose: str, ttl_seconds: int = 60) -> str:
    """A short-lived, single-purpose credential for a top-level NAVIGATION.

    The native shell authenticates with a Bearer header, but starting an OAuth
    connect flow is a full-page navigation — no header rides along, and the
    session cookie never crosses origins. Putting the real 30-day session JWT
    in a URL would park a long-lived credential in every access log, so the
    navigation instead carries this: 60 seconds, one declared purpose, useless
    for anything else.

    Signed with the tickets' own key, so neither a session token nor an OAuth
    state can be made to pass for one, or one for them. `jti` names it for
    SINGLE_USE_PURPOSES; `rv` is the account's session generation, as in a
    session token, so cancelling the account's sessions ends its tickets.
    Reads the account for that, and RAISES StorageUnavailable if it cannot."""
    now = int(time.time())
    payload = {"sub": user_id, "purpose": purpose, "iat": now,
               "exp": now + int(ttl_seconds), "jti": secrets.token_urlsafe(12)}
    user = db.get_user_by_id(user_id) if user_id else None
    rv = _epoch((user or {}).get("sessions_valid_from"))
    if rv is not None:
        payload["rv"] = rv
    return jwt.encode(payload, crypto.purpose_key("ticket"), algorithm="HS256")


def verify_ticket(ticket: str, purpose: str) -> Optional[str]:
    """The user id from a valid, unexpired ticket minted for `purpose`, for
    an account that can still sign in.

    Revocable: a ticket is refused once its account is gone or disabled, or
    has cancelled its sessions since the ticket was minted (log out
    everywhere, a password reset or change) -- the rule a session token
    follows (_revoked). A ticket for one of SINGLE_USE_PURPOSES is spent
    here, by the first use that gets this far.

    RAISES StorageUnavailable when the account or the spend cannot be
    checked: an outage is not a forged ticket, and the seller is told so."""
    try:
        payload = jwt.decode(ticket, crypto.purpose_key("ticket"),
                             algorithms=["HS256"],
                             options={"require": ["exp", "iat", "sub", "jti"]})
    except Exception:  # noqa: BLE001 - expired/garbled -> not authenticated
        return None
    if not isinstance(payload, dict) or payload.get("purpose") != purpose:
        return None
    user_id = payload.get("sub")
    if not isinstance(user_id, str) or not user_id:
        return None
    user = db.get_user_by_id(user_id)
    if user is None or user.get("disabled_at"):
        return None
    try:
        if _revoked(payload, user):
            return None
    except (TypeError, ValueError):
        return None
    if purpose in SINGLE_USE_PURPOSES and not db.spend_ticket(
            str(payload["jti"]), int(payload["exp"])):
        return None
    return user_id


# How long an OAuth state is good for: the life the flow's nonce cookie has
# always had. The state used to carry no time at all.
STATE_TTL_SECONDS = 600


def _state_sig(user_id: str, nonce: str, issued: str) -> str:
    """The state's MAC: its own key, and a label in the message, so no JWT
    and no other MAC this app computes can be reshaped into a state that
    verifies (they shared SECRET_KEY and the `a.b` shape before)."""
    msg = f"oauth-state:{user_id}.{nonce}.{issued}".encode()
    return hmac.new(crypto.purpose_key("oauth-state"), msg,
                    hashlib.sha256).hexdigest()[:32]


def make_state(user_id: str, nonce: str) -> str:
    """Sign the OAuth state binding the user id to a per-request nonce.

    The nonce is also stored in a cookie on the browser that starts the flow;
    the callback requires the two to match, which prevents a CSRF login-binding
    attack (an attacker feeding a victim their own eBay authorization code).
    """
    issued = str(int(time.time()))
    return f"{user_id}.{nonce}.{issued}.{_state_sig(user_id, nonce, issued)}"


def verify_state(state: str) -> Optional[tuple[str, str]]:
    """Return (user_id, nonce) from a signed state no older than
    STATE_TTL_SECONDS, or None if missing, tampered or stale. A state minted
    before it carried a time fails closed: a flow in progress at the deploy
    starts again."""
    parts = (state or "").split(".")
    if len(parts) != 4:
        return None
    user_id, nonce, issued, sig = parts
    if not user_id or not nonce or not sig or not issued.isdigit():
        return None
    # The state comes back in the callback's query string, so it can hold
    # anything. compare_digest raises TypeError on a str that is not ASCII,
    # and isdigit() is true of digits int() refuses ("²"): either was a 500
    # for a garbled link instead of "start again".
    if not (sig.isascii() and issued.isascii()):
        return None
    if not hmac.compare_digest(sig, _state_sig(user_id, nonce, issued)):
        return None
    age = time.time() - int(issued)
    if age > STATE_TTL_SECONDS or age < -60:
        return None
    return user_id, nonce


def signup(email: str, password: str):
    """Create a user; returns the user dict, db.EMAIL_TAKEN, or None on DB error.
    The route has already checked both with normalize_email and
    password_problem."""
    return db.create_user(uuid.uuid4().hex[:16], email.strip().lower(), hash_password(password))


def login(email: str, password: str) -> Optional[dict]:
    """Verify credentials; returns the user's row (never the hash) or None.
    The row carries the revocation stamp the new session is minted under;
    a client is shown public_user() of it.

    None means the credentials were refused (no such account, wrong password,
    or a disabled account -- deliberately indistinguishable). A lookup that
    could not run is NOT None: db.get_user_by_email raises StorageUnavailable,
    and it passes through here so the route answers 503 rather than "wrong
    password".

    The comparison runs whether or not the account exists -- see
    _ABSENT_PASSWORD_HASH. Deliberately not short-circuited on `rec`: doing so
    answers "is there an account for this address?" in the time it takes to
    fail, which is the one thing this endpoint's own error message is careful
    not to say.
    """
    rec = db.get_user_by_email(email.strip().lower())
    stored = (rec or {}).get("password_hash") or _ABSENT_PASSWORD_HASH
    if not verify_password(password, stored) or not rec:
        return None
    # A disabled account gets the same generic refusal as a wrong password.
    # Deliberately after bcrypt ran and deliberately not its own message:
    # naming the real reason (or answering in a different amount of time)
    # confirms the account exists, which is the one thing this endpoint's
    # error is careful not to say.
    if rec.get("disabled_at"):
        return None
    user = dict(rec)
    user.pop("password_hash", None)
    return user
