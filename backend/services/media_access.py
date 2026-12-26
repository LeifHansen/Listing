"""Who may fetch a listing's photos and videos, and the links that say so.

`/media/<session>/optimized/<name>` and `/media/<session>/video/<name>`
answered anyone holding the URL, on the reasoning that a session id is hard
to guess. It is not a secret, though: the same URL is handed to eBay, echoed
back by the store sync, written into CSV exports, and for an imported listing
the id is `ebay-<public item number>`. A draft is private work -- unreleased
stock, the seller's home in the background, a video with voices in it -- so
holding the URL can no longer be the key to it.

Who may fetch what, in the order `decide` asks:

  1. No database configured: anyone, as before. A single-box install has no
     owners to check against.
  2. A photo whose link carries a valid signature (`?sig=`): anyone. That is
     the link a publish hands eBay and an export writes down, and it is how a
     draft's photo reaches a marketplace's ingestion, which fetches with no
     cookie and no header.
  3. The owner could not be looked up: nobody for now, as a 503. eBay comes
     back for a 5xx; a 404 would make it drop the photo.
  4. No listing row: refused for `ebay-<id>` (an imported id is public, so it
     opens nothing) and for an account whose photos are queued for erasure.
     Otherwise allowed: that is the logged-out upload flow, whose URLs live
     only in the uploader's own page.
  5. A row nobody owns (an anonymous saved draft): anyone, as before.
  6. A photo a published, live, sold or ended listing still shows: anyone.
     Those bytes are on the marketplace already, and this is what keeps every
     URL eBay or a buyer's browser holds working once a signature runs out.
  7. The owner: by the session cookie (web), the bearer token (a native
     fetch), or a media ticket in the path (a native <img> or <video>, which
     cannot carry a header).
  8. Anyone else: 404, the same answer a missing file gets, so a refusal does
     not even confirm that the photo exists.

Videos skip 2 and 6. eBay never fetches one -- a video reaches eBay through
its Media API -- so a video only ever plays for its owner.

`config.MEDIA_ACCESS_MODE` rolls this out: `off` serves everything as before,
`report` serves everything and logs what `enforce` would refuse, `enforce`
refuses.

Both credentials minted here are 40 hex characters (an 8-digit expiry, then a
128-bit HMAC) and deliberately nothing else: redact.scrub replaces any run of
32 or more hex digits, so a link or a ticket that reaches a log line, an error
row or a query string is scrubbed by the rule every other secret goes through.
"""
from __future__ import annotations

import hashlib
import hmac
import math
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import formatdate, parsedate_to_datetime
from pathlib import Path
from typing import Callable, Optional

from fastapi import Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse

from .. import auth, config, db, objstore, storage
from ..config import log
from ..errors import StorageUnavailable

PHOTO = "photo"
VIDEO = "video"

# The listing states whose photos are on a marketplace already. The values the
# backend writes are draft, unlisted, published, live, sold and ended.
PUBLIC_STATUSES = frozenset({"published", "live", "sold", "ended"})

# Ids the server mints for imported listings (services/listing_sync.py). The
# number after the prefix is a public eBay item number.
IMPORTED_PREFIX = "ebay-"

# What a response the owner alone may see is cached as. `private` keeps it out
# of any shared cache; `no-cache` is the /media policy (see main._cache_headers:
# a photo is rewritten in place, so it is revalidated, and a 304 costs no body).
PRIVATE = "private, no-cache"

# Seconds a client is asked to wait after a 503 here.
RETRY_AFTER = "30"

# How long an owner, a caller or an erasure flag is remembered. A dashboard of
# thumbnails is one request per photo; without this each was a database read
# for the listing and another for the caller. The cost is that a change
# (a publish, an unpublish, a sign-out) reaches /media up to this late.
_CACHE_SECONDS = 20.0
_CACHE_SIZE = 4096

_LINK = b"thryft media link v1"
_TICKET = b"thryft media ticket v1"
_TOKEN_RE = re.compile(r"[0-9a-f]{40}")


# --- signed photo links ------------------------------------------------------

def _key(purpose: bytes) -> bytes:
    # Derived per purpose, so a link can never be replayed as a ticket or the
    # other way round, and neither is ever a session token (those are JWTs).
    return hmac.new(str(config.SECRET_KEY).encode(), purpose,
                    hashlib.sha256).digest()


def _token(purpose: bytes, expires: int, *parts: str) -> str:
    message = "\n".join((*parts, str(expires))).encode()
    mac = hmac.new(_key(purpose), message, hashlib.sha256).hexdigest()[:32]
    return f"{expires:08x}{mac}"


def _expiry(token: str) -> Optional[int]:
    if not isinstance(token, str) or not _TOKEN_RE.fullmatch(token):
        return None
    return int(token[:8], 16)


def link_expiry(now: Optional[float] = None) -> int:
    """When a link minted now stops working: MEDIA_LINK_TTL_DAYS ahead,
    rounded up to a UTC midnight, so one day's links are all the same."""
    now = time.time() if now is None else now
    ttl = max(1, int(config.MEDIA_LINK_TTL_DAYS)) * 86400
    return int(math.ceil((now + ttl) / 86400.0)) * 86400


def photo_signature(session_id: str, name: str,
                    now: Optional[float] = None) -> str:
    """The `sig` that opens one photo of one session to anyone, for a while."""
    return _token(_LINK, link_expiry(now), PHOTO, session_id, name)


def photo_signature_ok(session_id: str, name: str, sig: str,
                       now: Optional[float] = None) -> bool:
    expires = _expiry(sig)
    now = time.time() if now is None else now
    if expires is None or expires <= now:
        return False
    # A link minted under a longer lifetime than today's, as for tickets:
    # lowering MEDIA_LINK_TTL_DAYS retires it now rather than weeks from
    # now, which makes that setting the owner's lever on links that went
    # further than meant, short of a new SECRET_KEY. Five minutes' slack
    # for a clock a little behind the one that minted the link.
    if expires > link_expiry(now + 300):
        return False
    return hmac.compare_digest(_token(_LINK, expires, PHOTO, session_id, name),
                               sig)


def signed_photo_url(base_url: str, session_id: str, name: str,
                     now: Optional[float] = None) -> str:
    """An absolute link to one photo that works without a session.

    The path is the photo's ordinary /media path and the signature rides in
    the query, on purpose: every parser of our own URLs
    (services/image_import.own_media_ref) reads the path and ignores the
    query, so a link eBay echoes back is still recognised as ours, and an
    expired one falls back to the ordinary rules rather than to nothing.
    """
    base = (base_url or "").rstrip("/")
    return (f"{base}/media/{session_id}/optimized/{name}"
            f"?sig={photo_signature(session_id, name, now)}")


# --- media tickets -------------------------------------------------------------

def _ticket_period() -> int:
    return max(1, int(config.MEDIA_TICKET_HOURS)) * 3600


def _revocation_stamp(user: dict) -> int:
    """Whole seconds of the account's "log out everywhere", 0 if never. It is
    part of what a ticket signs, so pressing the button ends the tickets too."""
    cutoff = user.get("sessions_valid_from")
    if not cutoff:
        return 0
    if isinstance(cutoff, datetime):
        if cutoff.tzinfo is None:
            # SQLite hands back naive datetimes; the stamp is always UTC.
            cutoff = cutoff.replace(tzinfo=timezone.utc)
        return int(cutoff.timestamp())
    try:
        return int(float(cutoff))
    except (TypeError, ValueError):
        return 0


def issue_ticket(user: dict, now: Optional[float] = None) -> dict:
    """A media ticket for this signed-in account, as /api/media-ticket hands
    it out.

    Read-only, and only for this account's own photos and videos: it opens
    nothing under /api, and it is never accepted as a session (a session is a
    JWT; this is 40 hex digits). It does not name the account either -- the
    /media route checks it against the listing's owner -- so a ticket in a
    log line says nothing about whose it was.

    The same ticket is handed out for a whole period, so the URLs an app
    builds from it stay the same and its image cache stays warm; it stays
    valid for one more period after that, so a client that refreshes when
    `refresh_after` runs out never holds an expired one.
    """
    now = time.time() if now is None else now
    period = _ticket_period()
    start = int(now // period) * period
    expires = start + 2 * period
    ticket = _token(_TICKET, expires, user["id"], str(_revocation_stamp(user)))
    return {
        "ticket": ticket,
        "path_prefix": f"/media/t/{ticket}",
        "expires_at": datetime.fromtimestamp(expires, timezone.utc)
                              .isoformat().replace("+00:00", "Z"),
        "expires_in": int(expires - now),
        "refresh_after": max(0, int(start + period - now)),
    }


def _ticket_opens(ticket: str, owner_id: str, now: float) -> bool:
    expires = _expiry(ticket)
    if expires is None or expires <= now:
        return False
    # A ticket minted under a longer lifetime than today's: shortening
    # MEDIA_TICKET_HOURS takes effect at once rather than a week later.
    if expires > now + 2 * _ticket_period() + 60:
        return False
    account = _account(owner_id)
    if account is None or account.disabled:
        return False
    expected = _token(_TICKET, expires, owner_id, str(account.stamp))
    return hmac.compare_digest(expected, ticket)


# --- what the database says, remembered briefly --------------------------------

class _Unavailable(Exception):
    """A read the decision needs did not happen."""


class _Recent:
    """A small, thread-safe, time-bounded memory. Bounded twice -- by age and
    by count -- because the keys come from URLs anyone can make up."""

    def __init__(self, seconds: float, size: int):
        self.seconds, self.size = seconds, size
        self._items: OrderedDict = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key) -> tuple[bool, object]:
        with self._lock:
            hit = self._items.get(key)
            if hit is None:
                return False, None
            at, value = hit
            if time.monotonic() - at > self.seconds:
                del self._items[key]
                return False, None
            return True, value

    def put(self, key, value) -> None:
        with self._lock:
            self._items[key] = (time.monotonic(), value)
            self._items.move_to_end(key)
            while len(self._items) > self.size:
                self._items.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()


@dataclass(frozen=True)
class _Facts:
    exists: bool
    owner: str = ""
    status: str = ""
    images: frozenset = field(default_factory=frozenset)
    purge_pending: bool = False


@dataclass(frozen=True)
class _Account:
    stamp: int
    disabled: bool


_FACTS = _Recent(_CACHE_SECONDS, _CACHE_SIZE)
_ACCOUNTS = _Recent(_CACHE_SECONDS, _CACHE_SIZE)
_CALLERS = _Recent(_CACHE_SECONDS, _CACHE_SIZE)
_REPORTED = _Recent(600.0, _CACHE_SIZE)
_STORAGE_DOWN_LOGGED = _Recent(60.0, 1)


def reset_caches() -> None:
    """Forget every remembered owner, account and caller (tests; an operator
    who wants a change to apply this second)."""
    for cache in (_FACTS, _ACCOUNTS, _CALLERS, _REPORTED,
                  _STORAGE_DOWN_LOGGED):
        cache.clear()


def _scope() -> str:
    # Remembered answers belong to one database and one signing key. Never
    # matters in production; in the test suite every test has its own
    # database, and one test's owners must not answer the next one's request.
    seed = f"{config.DATABASE_URL}\n{config.SECRET_KEY}".encode()
    return hashlib.sha256(seed).hexdigest()[:16]


def _purge_pending(listing_id: str) -> bool:
    """Whether a deleted account's photos for this id are still waiting to
    be erased. Read-only, through db's own model and engine."""
    from sqlalchemy.orm import Session
    engine = db._get_engine()
    if engine is None:
        return False
    with Session(engine) as s:
        return s.get(db.MediaPurge, listing_id) is not None


def _facts(listing_id: str) -> _Facts:
    key = (_scope(), listing_id)
    hit, value = _FACTS.get(key)
    if hit:
        return value
    rec = db.get_listing_strict(listing_id)
    if rec is db.UNAVAILABLE:
        raise _Unavailable("listing")
    if rec is None:
        try:
            pending = _purge_pending(listing_id)
        except Exception as exc:  # noqa: BLE001 - unknown is not "no"
            log.warning("media access: couldn't read the erasure queue: %s", exc)
            raise _Unavailable("erasure queue") from exc
        value = _Facts(exists=False, purge_pending=pending)
    else:
        listing = rec.get("listing")
        names = (listing.get("images") if isinstance(listing, dict) else None) or []
        value = _Facts(
            exists=True,
            owner=str(rec.get("user_id") or ""),
            status=str(rec.get("status") or ""),
            images=frozenset(n for n in names if isinstance(n, str)))
    _FACTS.put(key, value)
    return value


def _account(user_id: str) -> Optional[_Account]:
    key = (_scope(), user_id)
    hit, value = _ACCOUNTS.get(key)
    if hit:
        return value
    user = db.get_user_by_id(user_id)  # raises StorageUnavailable
    value = (None if user is None else
             _Account(stamp=_revocation_stamp(user),
                      disabled=bool(user.get("disabled_at"))))
    _ACCOUNTS.put(key, value)
    return value


def _credential(request: Optional[Request]) -> tuple[str, str]:
    """(kind, value) of the session credential a request carries -- the same
    two places auth.current_user looks, in the same order."""
    if request is None:
        return "none", ""
    cookie = request.cookies.get(auth.COOKIE_NAME)
    if cookie:
        return "cookie", cookie
    authz = request.headers.get("Authorization", "")
    if authz.startswith("Bearer ") and authz[7:].strip():
        return "bearer", authz[7:].strip()
    return "none", ""


def _caller(request: Optional[Request],
            identity: Callable[[], Optional[str]]) -> Optional[str]:
    """The signed-in caller's id, asked of `identity` (the route's deps.uid)
    at most once per credential per _CACHE_SECONDS."""
    if request is None:
        return None
    _kind, credential = _credential(request)
    if not credential:
        return identity() or None
    key = (_scope(), hashlib.sha256(credential.encode()).hexdigest())
    hit, value = _CALLERS.get(key)
    if hit:
        return value or None
    caller = identity() or None  # raises StorageUnavailable
    _CALLERS.put(key, caller or "")
    return caller


# --- the decision ----------------------------------------------------------------

@dataclass(frozen=True)
class Decision:
    allowed: bool
    reason: str
    public: bool = False        # nothing owner-only: the default cache policy
    unavailable: bool = False   # could not decide; a 503 under enforce


def _nobody() -> Optional[str]:
    return None


def decide(request: Optional[Request], session_id: str, name: str, kind: str,
           *, sig: str = "", ticket: Optional[str] = None,
           identity: Callable[[], Optional[str]] = _nobody,
           now: Optional[float] = None) -> Decision:
    """Whether this request may have this file. The rules, in order, are the
    module docstring's; nothing here reads or serves the file itself."""
    if not db.enabled():
        return Decision(True, "no database", public=True)
    now = time.time() if now is None else now
    if kind == PHOTO and sig and photo_signature_ok(session_id, name, sig, now):
        return Decision(True, "signed link")
    try:
        facts = _facts(session_id)
        if not facts.exists:
            if session_id.startswith(IMPORTED_PREFIX):
                return Decision(False, "imported id with no listing")
            if facts.purge_pending:
                return Decision(False, "deleted account, erasure pending")
            return Decision(True, "no listing yet")
        owner = facts.owner
        if not owner:
            return Decision(True, "listing has no owner")
        if (kind == PHOTO and facts.status in PUBLIC_STATUSES
                and name in facts.images):
            return Decision(True, "published photo", public=True)
        if ticket and _ticket_opens(ticket, owner, now):
            return Decision(True, "media ticket")
        caller = _caller(request, identity)
        if caller and caller == owner:
            return Decision(True, "owner")
        return Decision(False, "another account" if caller else "not signed in")
    except (_Unavailable, StorageUnavailable):
        return Decision(False, "owner lookup unavailable", unavailable=True)


def access_mode() -> str:
    mode = str(config.MEDIA_ACCESS_MODE or "").strip().lower()
    return mode if mode in ("off", "report", "enforce") else "report"


@dataclass(frozen=True)
class Grant:
    """What authorize() decided, in the terms a route needs: a response to
    send instead of the file, or the Cache-Control to send the file with
    (None keeps the app-wide /media policy)."""
    refusal: Optional[Response] = None
    cache_control: Optional[str] = None


def not_found() -> JSONResponse:
    """The one 404 every /media route answers, for a refusal and for a file
    that is not there alike -- a refusal must not confirm the file exists."""
    return JSONResponse(status_code=404,
                        content={"code": "not_found", "detail": "Not found"})


def unavailable(kind: str) -> JSONResponse:
    """A temporary failure, said as one. 503 rather than 404 because the
    caller that acts hardest on a 404 is eBay's picture ingestion, which
    drops a photo it is told does not exist and comes back for a 5xx."""
    what = "video" if kind == VIDEO else "photo"
    return JSONResponse(
        status_code=503, headers={"Retry-After": RETRY_AFTER},
        content={"code": "media_unavailable",
                 "detail": f"That {what} is temporarily unavailable — try "
                           f"again shortly."})


def authorize(request: Optional[Request], session_id: str, name: str,
              kind: str, *, sig: str = "", ticket: Optional[str] = None,
              identity: Callable[[], Optional[str]] = _nobody) -> Grant:
    """The media routes' one owner check, with the rollout switch applied."""
    storage.safe_session_name(session_id)  # malformed: the app's 400
    mode = access_mode()
    if mode == "off":
        return Grant()
    try:
        decision = decide(request, session_id, name, kind, sig=sig,
                          ticket=ticket, identity=identity)
    except Exception:  # noqa: BLE001 - a broken check must not serve or crash
        log.exception("media access: the check failed for %s %s/%s",
                      kind, session_id, _printable(name))
        decision = Decision(False, "the check failed", unavailable=True)
    if decision.allowed:
        return Grant(cache_control=None if decision.public else PRIVATE)
    if mode == "enforce":
        return Grant(refusal=unavailable(kind) if decision.unavailable
                     else not_found())
    _report(request, session_id, name, kind, decision, ticket)
    return Grant(cache_control=PRIVATE)


def _report(request: Optional[Request], session_id: str, name: str, kind: str,
            decision: Decision, ticket: Optional[str]) -> None:
    """One INFO line per distinct would-be refusal per ten minutes: enough to
    learn who fetches what (eBay's ingestion, an old app build, a stranger)
    without one dashboard of thumbnails writing a line per photo."""
    credential = "ticket" if ticket else _credential(request)[0]
    agent = ((request.headers.get("user-agent") if request is not None else "")
             or "-")[:120]
    key = (session_id, kind, decision.reason, credential, agent)
    seen, _ = _REPORTED.get(key)
    if seen:
        return
    _REPORTED.put(key, True)
    log.info("media access: enforce would refuse %s %s/%s (%s; credential=%s; "
             "agent=%s)", kind, session_id, _printable(name), decision.reason,
             credential, _printable(agent))


def _printable(text: str) -> str:
    """`text` for a log line, its control characters escaped. A photo's name
    is whatever the URL says, and a %0A in it arrives here as a newline: left
    as it is, the rest of the name would be a log line of the sender's own
    making, under our timestamp."""
    return "".join(ch if ch.isprintable() else
                   ch.encode("unicode_escape").decode("ascii")
                   for ch in str(text))


# --- serving -------------------------------------------------------------------

def photo_path(session_id: str, name: str) -> Optional[Path]:
    """Where this session's optimized photo `name` lives, or None when `name`
    would reach outside the session's photo folder. Looks the folder up
    without making it: a GET must never write to the volume."""
    folder = storage.optimized_path(session_id).resolve()
    path = (folder / name).resolve()
    return path if folder in path.parents else None


def video_file(session_id: str, name: str) -> Optional[tuple[str, Path]]:
    """(checked name, path) of one stored video, or None for a name the app
    never mints. The name is checked before any path is built from it."""
    try:
        safe = storage.safe_video_name(name)
    except ValueError:
        return None
    return safe, storage.video_path(session_id) / safe


def _file_etag(st) -> str:
    """The same ETag Starlette's FileResponse sends, computed up front so the
    304 check below compares against exactly what the browser was given."""
    base = f"{st.st_mtime}-{st.st_size}"
    return f'"{hashlib.md5(base.encode(), usedforsecurity=False).hexdigest()}"'


def _is_unmodified(request: Optional[Request], etag: str, mtime: float) -> bool:
    """Whether the client already holds this exact file.

    /media is served no-cache (see main._cache_headers), so browsers
    revalidate on every view. Starlette sets ETag and Last-Modified on a
    FileResponse but never answers a conditional request with a 304 --
    without this, "always revalidate" would mean "always re-download every
    photo", which on a 24-photo listing is the wrong trade. With it, an
    unchanged photo costs a header round trip and no body.
    """
    if request is None:
        return False
    if_none_match = request.headers.get("if-none-match", "")
    if if_none_match:
        # A list, and possibly weak validators ("W/" prefixed) -- a match on
        # any entry means the client is current.
        return any(tag.strip().removeprefix("W/") == etag
                   for tag in if_none_match.split(","))
    since = request.headers.get("if-modified-since", "")
    if since:
        try:
            # Whole seconds on both sides: HTTP dates have no sub-second
            # precision, so a raw float mtime always looks newer.
            return int(mtime) <= int(parsedate_to_datetime(since).timestamp())
        except (TypeError, ValueError):
            return False
    return False


def _headers(grant: Grant) -> dict:
    return {"Cache-Control": grant.cache_control} if grant.cache_control else {}


def _nowhere_to_look(kind: str, session_id: str, name: str) -> Response:
    """No copy on the volume and no bucket to redirect to.

    That is a 404 only when no bucket is configured at all. With the
    credentials set, objstore.enabled() reads False only while a failed
    start or a network blip has latched storage off for a few minutes, and
    the file is most likely in the bucket. So the answer is "try again
    shortly", which eBay's ingestion comes back for, not "there is no such
    photo", which it acts on by dropping the picture (IN-08).
    """
    if not config.r2_configured():
        return not_found()
    seen, _ = _STORAGE_DOWN_LOGGED.get("down")
    if not seen:
        _STORAGE_DOWN_LOGGED.put("down", True)
        log.warning("media: storage is latched off; answering 503 for %s "
                    "%s/%s, and the like for a minute without saying so",
                    kind, session_id, _printable(name))
    return unavailable(kind)


def photo_response(request: Optional[Request], session_id: str, name: str,
                   path: Path, grant: Grant) -> Response:
    """The photo itself: the local file (answering conditional requests), or
    a redirect to the bucket once the reclaim pass has freed the local copy.

    The redirect is always to a presigned URL that expires within the hour,
    never to the bucket's public one, even with R2_PUBLIC_BASE_URL set
    (objstore.url_for): a public bucket URL for a draft's photo would be a
    permanent copy for anyone, out of reach of every rule in this module."""
    if path.is_file():
        st = path.stat()
        etag = _file_etag(st)
        if _is_unmodified(request, etag, st.st_mtime):
            return Response(status_code=304, headers={
                "etag": etag,
                "last-modified": formatdate(st.st_mtime, usegmt=True),
                **_headers(grant),
            })
        return FileResponse(path, headers=_headers(grant) or None)
    # Local file gone (e.g. freed by the R2 offload) -- fall back to R2.
    if objstore.enabled():
        key = objstore.key_for(session_id, name)
        # Never bolt extra params onto the presigned URL (they'd break the
        # signature), and cap how long browsers may cache the redirect -- a
        # longer policy could outlive the signature and strand clients on an
        # expired URL.
        url = objstore.url_for(key, expires=3600)
        if url:
            return RedirectResponse(
                url, headers={"Cache-Control": "private, max-age=300"})
        # Inside this branch, None means the PRESIGN failed -- the object
        # store is configured, so "there is nothing here" is not what
        # happened. This URL is what a publish hands eBay as <PictureURL>.
        log.warning("media: couldn't sign a URL for %s", _printable(key))
        return unavailable(PHOTO)
    return _nowhere_to_look(PHOTO, session_id, name)


def video_response(session_id: str, name: str, path: Path,
                   grant: Grant) -> Response:
    """The video itself: the local copy, which answers Range requests (what
    lets a player seek), or a redirect to the bucket, where every video lives
    a few hours after its upload."""
    if path.is_file():
        return FileResponse(path, media_type="video/mp4",
                            headers=_headers(grant) or None)
    if objstore.enabled():
        url = objstore.url_for(objstore.video_key_for(session_id, name),
                               expires=3600)
        if url:
            return RedirectResponse(
                url, headers={"Cache-Control": "private, max-age=300"})
        # Configured storage that could not sign a URL is not "no such video".
        log.warning("media: couldn't sign a URL for video %s/%s",
                    session_id, name)
        return unavailable(VIDEO)
    return _nowhere_to_look(VIDEO, session_id, name)
