"""FastAPI application wiring the eBay listing pipeline together.

Pipeline:
  upload images -> optimize (Pillow) -> identify (Claude vision) ->
  edit/refine in preview -> publish (eBay, or dry-run).
"""
from __future__ import annotations

import asyncio
import base64
import errno
import functools
import hashlib
import html as html_lib
import json
import logging
import math
import os
import random
import re
import secrets
import shutil
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import quote, urlencode

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import (FileResponse, HTMLResponse, JSONResponse,
                               RedirectResponse, StreamingResponse)
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from . import (auth, config, db, ebay_auth, ebay_errors, errors, etsy_auth,
               marketplaces, objstore, ratelimit, redact, storage)
from .config import log
from .marketplaces import ebay_provider
from .marketplaces import mapping_etsy
from .marketplaces import state as marketplace_state
from .marketplaces.base import PublishContext, PublishOutcome
from .marketplaces.state import STICKY_STATUSES
from .money import charm_price
from .models import (LISTING_FORMATS, MAX_VIDEOS, TITLE_MAX_CHARS,
                     ImageOrderRequest, ItemNotesRequest, ItemSpecific, Listing,
                     MarketplaceState, PendingItemRequest, PendingLookupRequest,
                     PendingMergeRequest, PendingPhotoRequest,
                     PendingSplitRequest, PublishRequest,
                     RefineRequest, SessionOnlyRequest, SplitListingRequest,
                     CardBatchRequest, CardBulkConfirmRequest, CardCombineRequest,
                     CardFactsRequest, CardListingRequest, CardRecord)
from .services import (barcodes, beanie, bg_removal, bulk_actions, claude_ai,
                       dirty_fields, duplicates, ebay,
                       ebay_account, ebay_deletion, ebay_notify, ebay_offers,
                       ebay_trading, ebay_video, google_lookup, image_import,
                       images, imagesearch, jobstore,
                       listing_export, listing_merge, listing_prompt,
                       listing_shadow, listing_sync, metrics, notifications,
                       owed_refunds, preflight, pricing,
                       recommender, sale_events, store_category, sync_guard,
                       sync_merge,
                       taxonomy, tokens)
from .services.experts.art import presentation as art_presentation
from .services import reference_fetch
from .services.experts import registry as experts
from .services.experts.art import match as art_match
from .services.experts.base import NO_MATCH, Reference
from .services.experts.art import comps as art_comps
from .services.experts.art import roster as art_roster
from .services import crosspost, inventory_mirror
from .services import listing_writes
from .services import publish_attempts
from .services import cutout_api, cutouts
from .services import etsy as etsy_service
from .services import deletion_queue
from .services import policy_terms as ebay_policy_terms
from .services import errorlog
from .services.background import run_in_background
from .services.cards import service as card_service
from .routers import (admin as admin_routes, auth as auth_routes, deps,
                      inbox as inbox_routes, sale_events as sale_event_routes)
from .routers import connect as connect_routes
from .services import connect_result
from .routers import ai_consent as ai_consent_routes
from .services import ai_guard, body_limit
from .routers import media as media_routes
from .services import media_access


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """Everything that has to happen before the first request is served.

    Replaces the two startup hooks this used to register with Starlette's
    deprecated event API, which warned on every boot and every test run. Both
    bodies moved here verbatim, in their original registration order — and
    that order matters: warming the model and probing the bucket are
    fire-and-forget threads, while the job mirrors must be adopted before a
    client can poll for one.

    The names below are defined further down the module. That resolves fine —
    this body runs at startup, not at import — and keeps each hook's own
    documentation next to the machinery it starts.
    """
    from .services import lifecycle, vitals

    # First, before anything reads the clean-stop marker: whether the last
    # process stopped on purpose is what tells a deploy from a crash (and a
    # run of crashes is the restart loop monitoring could not see).
    vitals.note_boot()
    _warm_models()
    _adopt_job_mirrors()
    # Erasures an earlier process promised and did not finish. Started here
    # rather than run inline: a backlog is a pass over object storage, and it
    # must not hold up serving. It is a thread rather than a durable worker
    # (that is still open), but the OBLIGATION is durable now, so a process
    # that dies mid-pass leaves the remaining rows for the next one.
    deps.in_background(_finish_pending_deletions, what="deletion backlog")
    # Money a seller is owed for AI that did not work. Same shape as the
    # deletion backlog above: the obligation outlived the process, so the next
    # one settles it.
    deps.in_background(_settle_owed_refunds, what="owed refunds")
    # How old the oldest owed erasure and refund are, for /api/ready, kept
    # current off the request path.
    vitals.start()
    # An eBay publish runs under its listing's publish lock, in code this does
    # not wrap. Watched, the shutdown waits for it as it does for a drafting
    # item, and the operator's diagnostics list it, so a merge can wait too.
    lifecycle.watch("publish", lifecycle.ebay_publishes_under_way)
    # Know about a stop the moment it is asked for, not after the drain: the
    # clean-stop marker goes down then (so a kill mid-drain still finds it),
    # and a drafting batch starts no new item. A no-op off the main thread
    # (the test client) or under a server that kept the default handler.
    lifecycle.install_signal_hook(jobstore.note_clean_stop)
    yield
    # A stop on purpose: the jobs still running were not ended by anything
    # wrong with them, and the next boot must not count this restart against
    # their resume budget (see _resume_interrupted_batches).
    jobstore.note_clean_stop()
    # The error writer is a daemon thread, so the failures still queued when
    # the process stops -- the last seconds before a deploy or a restart, often
    # the ones worth reading -- died with it. errorlog.flush() drains them on
    # the way out; bounded, because Fly gives a stopping machine seconds and a
    # slow database must not hold up the release replacing it.
    async def _flush() -> None:
        if errorlog.writer_started():
            try:
                await asyncio.wait_for(run_in_threadpool(errorlog.flush),
                                       timeout=3)
            except Exception as exc:  # noqa: BLE001 - never block shutdown
                log.info("errorlog: shutdown flush incomplete: %s", exc)

    await _flush()
    # Then the work still in flight on threads of its own (the server has
    # already waited for its requests): a drafting item or a publish half-way
    # through is worth a few seconds -- bounded, see lifecycle.SHUTDOWN_GRACE_S.
    busy = bool(lifecycle.in_flight())
    left = await lifecycle.settle(lifecycle.SHUTDOWN_GRACE_S)
    if left:
        log.warning("shutdown: %d unit(s) of work still running after %.0fs, "
                    "cut off by the stop: %s", len(left),
                    lifecycle.SHUTDOWN_GRACE_S,
                    "; ".join(f"{w['kind']} {w['label']}" for w in left[:10]))
    if busy:
        await _flush()  # what the finished work had to say on its way out


# No /docs, /redoc or /openapi.json: the schema enumerates every admin and
# ops route to anyone who asks, and the SPA mount at the bottom of this file
# would otherwise serve them under the product's pre-rebrand name.
app = FastAPI(title="Thryft Shop", lifespan=_lifespan,
              docs_url=None, redoc_url=None, openapi_url=None)

# The response headers the app shells may READ. X-Request-Id first: without
# it a crash reported from the native app would carry no reference and could
# not be joined to the request that caused it. The three that follow are the
# CSV export's: the filename it should be saved under, and whether the store
# was bigger than one download may carry — a warning the native app would
# otherwise be unable to see, leaving a short file looking like a whole one.
#
# X-Source-Sha256 is the photo studio's: which exact bytes a background mask
# was computed from, so a cutout made on the device is never pasted onto a
# photo that changed in the meantime (see /api/image/file).
#
# Retry-After is on every refusal that says when to come back (the AI gate,
# the upload throttle, the login limiter); the app waits that long.
#
# _unhandled below sends the same list on a crash, which no middleware sees.
_EXPOSED_HEADERS = ("X-Request-Id", "Content-Disposition", "X-Export-Total",
                    "X-Export-Truncated", "X-Source-Sha256", "X-Photo-Kind",
                    "Retry-After")

# The iOS/Android shell bundles the web build (guideline 4.2 forbids a bare
# remote-webview app), so its pages live on capacitor://localhost and call
# this API cross-origin with a Bearer token. Only those app origins are
# allowed (auth.native_origins); no credentials mode, since the shell never
# uses the cookie.
#
# Request intake first (services/body_limit): the body ceilings, the upload
# throttles and the header-only half of the AI gate, decided before a body is
# read. Added before CORS so it sits inside it: its refusals carry the CORS,
# security and request-id headers like every other answer.
app.add_middleware(body_limit.BodyLimit, deps=deps)
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(auth.native_origins()),
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=list(_EXPOSED_HEADERS),
    max_age=86400,
)


FRONTEND_DIR = config.ROOT_DIR / "frontend" / "dist"

# An inline <script>…</script>. The lookahead excludes anything with a src=,
# which is an EXTERNAL script covered by 'self' — hashing its empty body would
# add a meaningless entry to the policy.
_INLINE_SCRIPT_RE = re.compile(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>",
                               re.S | re.I)


def _inline_script_hashes(html: str) -> list[str]:
    """A CSP sha256 source for every inline script in `html`.

    The bytes hashed are exactly what sits between the tags — leading
    newline, indentation and all — because that is what a browser hashes. A
    stripped or re-indented body yields a hash that simply never matches, and
    nothing but a browser will say so.
    """
    out = []
    for match in _INLINE_SCRIPT_RE.finditer(html):
        body = match.group(1)
        if not body:
            continue
        digest = hashlib.sha256(body.encode("utf-8")).digest()
        out.append(f"'sha256-{base64.b64encode(digest).decode()}'")
    return out


def build_csp(index_html: Path) -> str:
    """The Content-Security-Policy, with script-src derived from what the app
    actually serves.

    script-src used to carry 'unsafe-inline', which is the allowance that
    matters: with it, an injected `<script>` runs. It was there for one honest
    reason — index.html applies the saved theme before first paint to avoid a
    light-mode flash, and a policy that blanks the app is worse than a partial
    one.

    So the hashes are read from the built index.html AT STARTUP rather than
    written into this file. A hardcoded hash goes stale the first time anyone
    edits that snippet, and the symptom is a white screen in production, for
    everyone, after a green deploy. Reading the served file cannot drift from
    it.

    With no readable index.html there is no frontend to protect and no hash
    that could be right — a dev checkout, or a container where the build has
    not run — so script-src falls back to what it was.

    style-src still allows inline: React sets element styles directly and
    Tailwind emits them, so there is nothing to hash. CSS injection is a real
    but far narrower problem than script execution, and leaving it open
    knowingly beats leaving script-src open to avoid saying so.

    img-src allows https: because listings legitimately show eBay-hosted
    photos (i.ebayimg.com), and data:/blob: because the photo editor works on
    canvas output before anything is uploaded. media-src says the same for
    listing videos, which are served from the R2 bucket and previewed from a
    blob: URL before they are.

    WebAssembly is compiled only where the browser's own background remover
    is switched on (config.bg_web_ready: "web" in BG_LOCAL_PROVIDERS, with a
    model to load). 'wasm-unsafe-eval' allows WebAssembly.compile and nothing
    else -- not eval, not inline script -- and worker-src 'self' names the one
    worker the remover runs in, bundled under /assets like every script. Off
    by default, so the policy is exactly what it was until an operator turns
    the engine on.
    """
    try:
        hashes = _inline_script_hashes(index_html.read_text(encoding="utf-8"))
        script_src = " ".join(["script-src 'self'", *hashes])
    except OSError:
        script_src = "script-src 'self' 'unsafe-inline'"
    wasm = config.bg_web_ready()
    if wasm:
        script_src += " 'wasm-unsafe-eval'"
    return "; ".join((
        "default-src 'self'",
        script_src,
        *(("worker-src 'self'",) if wasm else ()),
        # The two typefaces are served from this origin (frontend/public/
        # fonts), so neither directive names anyone else. They used to allow
        # Google's font hosts; an allowance nobody needs is only ever of use
        # to an injected stylesheet.
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src 'self' https: data: blob:",
        # Listing videos. Without this they fall back to default-src 'self',
        # which blocks the two places a video is ever played from: the R2
        # public bucket the /media route redirects to, and the blob: URL the
        # editor previews a just-picked file with before it has been uploaded.
        # The symptom is a silent one -- a player that shows a frame and never
        # starts -- which is why it is written down beside img-src rather than
        # discovered.
        "media-src 'self' https: blob:",
        "connect-src 'self' https:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        # Clickjacking: the app has publish and delete buttons, so being framed
        # by another site is never legitimate. X-Frame-Options below says the
        # same thing for browsers that predate frame-ancestors.
        "frame-ancestors 'none'",
    ))


# The response headers a browser needs in order to defend the seller, none of
# which were being sent. Assembled once — they are the same on every response.
_CSP = build_csp(FRONTEND_DIR / "index.html")

# An inbound X-Request-Id is echoed back and written into logs, so its shape
# is checked before it is trusted with either: 8-32 hex characters, which is
# what this app mints and nothing else.
_REFERENCE_RE = re.compile(r"[0-9a-fA-F]{8,32}")

_SECURITY_HEADERS = {
    "Content-Security-Policy": _CSP,
    "X-Frame-Options": "DENY",
    # Stops a browser guessing that an uploaded file is HTML and running it.
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    # Nothing here needs these. `camera=(self)` rather than `()` because the
    # upload buttons use <input capture="environment">, which some browsers
    # gate on the camera policy even though it is only a file picker.
    "Permissions-Policy": ("camera=(self), microphone=(), geolocation=(), "
                           "payment=(), usb=(), interest-cohort=()"),
}


# Methods that change nothing here. Every marketplace's OAuth callback is one
# of them (a top-level GET navigation back from the marketplace), and so is
# every CORS preflight.
_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
CROSS_SITE_REFUSED = ("This request came from a page that isn't Thryft Shop, "
                      "so it was refused. Reload Thryft Shop and try again.")


def _from_this_app(request: Request, origin: str) -> bool:
    """Is `origin` one of this app's own pages?

    The request's own host (whatever it was addressed to, on http or https:
    a page served by this server, the Vite dev proxy, a self-hosted domain),
    APP_ORIGINS (production's two hostnames) or an app shell. A browser sets
    Origin and Host itself; a page cannot claim another site's."""
    if origin in config.APP_ORIGINS or origin in auth.native_origins():
        return True
    scheme, _, host = origin.partition("://")
    return (scheme in ("http", "https") and bool(host)
            and host.lower() == request.headers.get("host", "").lower())


@app.middleware("http")
async def _refuse_cross_site_writes(request: Request, call_next):
    """A write carried by the session cookie must come from this app's pages.

    SameSite=Lax keeps an unrelated site's POST from carrying the cookie, but
    a page on any host under the same registrable domain is the same SITE and
    its POST does carry it -- the marketing site is on thryftshop.com. A form
    or a body-less fetch from there could sign the seller out everywhere or
    spend a connect ticket. So: a request with a method that can change
    something, carrying the cookie and an Origin header, must come from
    _from_this_app, or it is refused before any route runs.

    Untouched, each pinned by test_a_cross_site_post_is_refused.py:
    - GET, HEAD and OPTIONS: reads, preflights, OAuth callbacks;
    - no session cookie: Bearer sessions (the app shells), the Stripe and
      eBay webhooks (server to server), anonymous calls;
    - no Origin header: not a browser, which sends one on every POST.

    Registered before _security_headers, so that middleware wraps this one
    and the refusal carries the same headers as every other answer."""
    if (request.method not in _SAFE_METHODS
            and auth.COOKIE_NAME in request.cookies):
        origin = request.headers.get("origin")
        if origin is not None and not _from_this_app(request, origin):
            log.info("refused a cross-site %s %s from origin %.80r",
                     request.method, request.url.path, origin)
            return JSONResponse(status_code=403,
                                content={"detail": CROSS_SITE_REFUSED})
    return await call_next(request)


@app.middleware("http")
async def _security_headers(request: Request, call_next):
    """Attach the security headers to every response.

    HSTS is added only when the request actually arrived over HTTPS: sending
    it on a plain-HTTP local run would pin developers' browsers to https://
    localhost, which nothing here serves.
    """
    response = await call_next(request)
    for name, value in _SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    forwarded = request.headers.get("x-forwarded-proto", "")
    if request.url.scheme == "https" or forwarded == "https":
        response.headers.setdefault(
            "Strict-Transport-Security",
            "max-age=31536000; includeSubDomains")
    return response


@app.exception_handler(errors.InvalidSessionId)
async def _invalid_session_id(request: Request, exc: errors.InvalidSessionId):
    """A session id outside the accepted form answers 400, not 500.

    Making safe_session_name REJECT rather than rewrite (the fix for the
    ownership bypass) meant a malformed id raised out of whatever handler
    touched storage, and every one of them returned "Internal Server Error".
    Wrong on both counts: the caller sent something bad, which is a 400, and
    dressing it as a server fault buries real 500s under scanner noise —
    these routes need no login, so junk ids arrive constantly.

    Handled centrally for the same reason as StorageUnavailable: a route
    added later cannot forget to.
    """
    log.info("rejected an invalid session id on %s %s",
             request.method, request.url.path)
    return JSONResponse(status_code=400,
                        content={"detail": "That listing id isn't valid."})


@app.exception_handler(errors.StorageUnavailable)
async def _storage_unavailable(request: Request, exc: errors.StorageUnavailable):
    """A write that did not commit answers 503, everywhere, automatically.

    Handled once here rather than at each call site so a command added later
    cannot forget to — the failure mode this replaces was precisely a route
    that reported success because nobody remembered to check.

    503 and not 4xx: the seller did nothing wrong and retrying is the right
    next move. A 404 would send them to reconnect an account that is fine.
    """
    log.warning("storage unavailable on %s %s: %s",
                request.method, request.url.path, exc)
    return JSONResponse(
        status_code=503,
        content={"detail": str(exc) or "Storage is unavailable right now — "
                                       "please try again in a moment."},
    )


# The errnos that mean "the volume would not take the write". Everything else
# an OSError can carry is a bug or a genuine I/O fault and keeps its 500.
_OUT_OF_SPACE = {errno.ENOSPC, errno.EDQUOT, errno.EROFS}


@app.exception_handler(OSError)
async def _out_of_space(request: Request, exc: OSError):
    """A full volume answers 507 with a next step, everywhere, automatically.

    Five upload paths already recognised ENOSPC and said so. Every other write
    — the editor's save, both PATCH routes, anything else that reaches
    storage.save_listing — let the OSError out as "Internal Server Error".
    That is wrong the same two ways the invalid-session-id handler above
    documents: the seller is shown a fault with no next step, and a real 500
    gets buried under a condition that is merely operational. It is also the
    failure this deployment is most likely to hit, since one small Fly volume
    holds every seller's photos.

    The message is the one the upload paths already use, and it deliberately
    does not carry `str(exc)` — that names the server's own filesystem.
    """
    if getattr(exc, "errno", None) not in _OUT_OF_SPACE:
        raise exc
    log.error("out of storage on %s %s (errno=%s)",
              request.method, request.url.path, getattr(exc, "errno", None))
    return JSONResponse(
        status_code=507,
        content={"detail": "The server is out of storage space — try again "
                           "shortly."},
    )


@app.exception_handler(ClientDisconnect)
async def _client_went_away(request: Request, exc: ClientDisconnect):
    """The browser left mid-request. That is not this server failing.

    Starlette raises this while READING a request body that stops arriving.
    In this app that body is almost always a pile of photos, so a phone that
    loses signal partway up, or a tab closed on a slow upload, produces it in
    the ordinary course of a seller's day.

    With no handler it fell to `_unhandled` below and was dressed as a crash:
    a support reference minted for a seller who is no longer connected to
    read it, a traceback recorded, and a row in the error feed that the daily
    triage offered to open a pull request against. ClientDisconnect carries no
    message of its own, so that row read "ClientDisconnect:" with nothing
    after it — nothing to act on, and nothing anybody could have acted on.

    Logged at INFO, which is below the capture handler's WARNING floor, so it
    stays visible in the Fly window and out of the error table.

    499 is nginx's code for exactly this. Nothing will read it — the
    connection it would travel on is the one that closed — so the status
    matters only to the access log, where it should not read as a 500.
    """
    log.info("client went away during %s %s", request.method, request.url.path)
    return Response(status_code=499)


@app.exception_handler(Exception)
async def _unhandled(request: Request, exc: Exception):
    """The last resort: a crash answers with a reference somebody can quote.

    Until this existed, anything nobody handled fell through to Starlette's
    default and became a bare "Internal Server Error" — no reference, no
    record, and nothing tying the seller's report to the traceback uvicorn
    printed. The seller was shown a fault with no next step, which is the same
    complaint the two handlers above were written for.

    Two things about this are easy to get wrong.

    It does NOT swallow. Starlette's ServerErrorMiddleware calls this handler
    to build the response and then re-raises, so uvicorn still logs the
    traceback and TestClient(raise_server_exceptions=True) still raises. The
    handler is additive; no existing test changes behaviour because of it.

    It runs OUTSIDE every @app.middleware("http"), including _security_headers
    — ServerErrorMiddleware is the outermost layer Starlette installs. So the
    headers have to be applied here by hand, or the one response an attacker
    can most easily steer the app into would be the only one served without a
    CSP. test_security_headers.py::test_an_error_response_is_protected_too
    passes today only because a 404 is raised INSIDE the middleware stack.
    """
    if isinstance(exc, ClientDisconnect):
        # The handler above catches these where they are raised, inside a
        # route. One raised further out — in a middleware reading the body —
        # arrives here instead, and is the same non-event: say so at INFO and
        # record nothing, rather than let the one path the handler cannot
        # cover put the row back in the feed.
        return await _client_went_away(request, exc)
    reference = deps.support_reference()
    # error, not exception: ServerErrorMiddleware re-raises after this, so
    # uvicorn prints the traceback anyway and log.exception would put a
    # second copy of it in the Fly window. The row below keeps its own.
    #
    # errorlog_skip stops the capture handler recording this line as well:
    # it would fingerprint on THIS function, so every unhandled error in the
    # app would collapse into one row called "_unhandled". The explicit
    # record() below fingerprints at the innermost frame instead — the place
    # that actually broke.
    log.error("unhandled error on %s %s [%s]: %s", request.method,
              request.url.path, reference, exc,
              extra={"errorlog_skip": True})
    errorlog.record(kind="backend", level="ERROR", exc=exc, status=500,
                    route=request.url.path, method=request.method,
                    reference=reference)
    response = JSONResponse(
        status_code=500,
        content={"detail": "Something went wrong on our end. If you need "
                           f"help, quote {reference}."},
    )
    for name, value in _SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    response.headers.setdefault("X-Request-Id", reference)
    # And the CORS ones, for the same reason. The app shells are this API's
    # only cross-origin callers; without these the WebView reports the crash
    # as a network failure and the reference above never reaches the seller
    # it was written for.
    origin = request.headers.get("origin")
    if origin and origin in auth.native_origins():
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Expose-Headers"] = ", ".join(_EXPOSED_HEADERS)
        response.headers.add_vary_header("Origin")
    return response


class _DropDeletionAcks(logging.Filter):
    """Drop the access-log lines for successfully acked eBay account-deletion
    notifications. eBay sends them 1-2 times a MINUTE, around the clock, and
    they were the bulk of the retained Fly log window — burying the lines that
    matter. Failures (non-2xx) still log. uvicorn's access record args are
    (client_addr, method, full_path, http_version, status_code)."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            _client, method, path, _version, status = record.args
            return not (method == "POST"
                        and str(path).startswith("/api/ebay/account-deletion")
                        and 200 <= int(status) < 300)
        except Exception:  # noqa: BLE001 - never eat a line we can't parse
            return True


class _ScrubAccessPath(logging.Filter):
    """Run the access line's PATH through redact.scrub.

    config.py's RedactingFormatter sits on the app's own handler; uvicorn's
    access log has its own and was never scrubbed, so a query string reached
    stdout whole -- the connect ticket on /api/*/connect?ticket=eyJ..., the
    OAuth `code` on the callbacks. A filter rather than a formatter because
    uvicorn installs its handlers before this module is imported, and
    rewriting the path arg is safe here where RedactingFormatter's docstring
    says it is not: access records are INFO, below what services/errorlog
    captures and fingerprints."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            args = record.args
            if isinstance(args, tuple) and len(args) == 5 and "?" in str(args[2]):
                record.args = (args[0], args[1], redact.scrub(str(args[2])),
                               args[3], args[4])
        except Exception:  # noqa: BLE001 - never eat a line over scrubbing
            pass
        return True


logging.getLogger("uvicorn.access").addFilter(_DropDeletionAcks())
logging.getLogger("uvicorn.access").addFilter(_ScrubAccessPath())

# Mirror WARNING-and-above into error_events, so the Errors tab and the daily
# triage job have something to read. Installed here, beside the other log
# wiring, rather than in config.py — importing config must never start a
# thread or open a database connection, since every test and every script
# does it. See services/errorlog for why capture is at the handler and not at
# the 400-odd call sites. This only fills an in-memory queue; the thread that
# drains it into Postgres starts with the other daemons in _warm_models.
errorlog.install()

# The frontend is a Vite/React app; serve its build output. (The Dockerfile
# builds it in a node stage; run.sh builds it for local dev.)
@app.middleware("http")
async def _cache_headers(request: Request, call_next):
    """Cache policy: index.html must always revalidate so a deploy is visible
    on the next load, while Vite's content-hashed /assets/ bundles are immutable
    and can cache forever; /media images are content-stable, so let browsers
    keep them a bit (the UI cache-busts edited photos with ?v=).

    /fonts/ is immutable for the other reason a URL can be: its directory is
    versioned by hand (frontend/public/fonts/v1), and a changed font ships as
    v2. Without this the faces fell under the "ask first" rule at the bottom,
    which for a font means a moment of fallback type on every single load
    while the browser waits to be told nothing changed."""
    response = await call_next(request)
    path = request.url.path
    ctype = response.headers.get("content-type", "")
    if path.startswith(("/assets/", "/fonts/")):
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif path.startswith("/media/"):
        # "no-cache" is NOT "don't cache" — it is "cache it, but ask before
        # you use it". A photo is MUTABLE at a stable URL: rotate, crop,
        # the brushes and background removal all rewrite the same file in
        # place. This used to be max-age=3600, which was only safe as long as
        # the URL changed whenever the bytes did — and it doesn't. The
        # editor's cache-buster is a per-mount counter that starts at 0 again
        # every time the editor opens (imageVersions in useListingForm.js), so
        # a photo rotated at ?v=1 is asked for at ?v=0 on the next open, and
        # the browser answered that from the copy it took BEFORE the rotate.
        # The seller rotated a photo, reopened the listing, and watched it
        # come back sideways -- indistinguishable from a rotation that never
        # saved, though the file on disk was right the whole time.
        # Revalidation costs a 304 with no body (see the media route, which
        # answers them); not revalidating cost the seller their edit.
        response.headers.setdefault("Cache-Control", "no-cache")
    elif path.startswith("/api/"):
        # API responses had NO cache directive at all, leaving heuristic
        # caching to browsers and any intermediary. These answers are
        # per-account state -- which eBay account is connected, what the
        # listings are -- and a stale copy of one is how a seller ends up
        # debugging an account switch against yesterday's answer. no-store,
        # not no-cache: there is nothing here worth revalidating.
        #
        # Ahead of the HTML rule below, which is index.html's: the few pages
        # an /api/ route serves (the connect confirmation, the native return
        # page) carry a credential in their URL and are one-shot, so they
        # must not be kept either.
        response.headers.setdefault("Cache-Control", "no-store")
    elif ctype.startswith(("text/html", "text/css")) or "javascript" in ctype:
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.middleware("http")
async def _request_context(request: Request, call_next):
    """Give every request an id, and publish it as X-Request-Id.

    Registered LAST on purpose. With @app.middleware("http") the last one
    registered runs OUTERMOST, so this opens the context before
    _cache_headers, _security_headers or any route can log a line — which is
    the whole point, since a line logged before the context exists carries no
    reference and joins to nothing.

    The id is the same 8 hex characters deps.support_reference() has always
    minted, and it is now the SAME VALUE the seller is shown. Before this,
    each failure site minted its own, so the reference in a toast joined to
    exactly one log line; it now joins to every line that request emitted,
    plus its row in error_events.

    An inbound X-Request-Id is honoured so the native shell (or a future
    proxy) can carry one end to end. It is not a trusted value and never
    reaches a query — it is a label, validated for shape only.
    """
    inbound = (request.headers.get("x-request-id") or "").strip()
    reference = inbound if _REFERENCE_RE.fullmatch(inbound) else \
        errorlog.new_reference()
    errorlog.begin_request(method=request.method, path=request.url.path,
                           reference=reference)
    response = await call_next(request)
    response.headers.setdefault("X-Request-Id", reference)
    return response


def _sweep_orphans() -> None:
    """Reclaim volume space: delete session dirs on disk that aren't real
    listings (leftover bulk staging + abandoned uploads). Skipped entirely when
    the DB is unavailable, so live listings' images can never be mistaken for
    orphans."""
    ids = db.all_listing_ids()
    if ids is None:  # no DB / read failed — don't risk deleting real images
        return
    # Compare DIR names, not raw ids. The two are the same string today
    # (storage.safe_session_name accepts or rejects, it no longer rewrites),
    # but the sweep matches directories, so it is asked in those terms.
    #
    # An id outside the accepted form -- a row from before the naming rule --
    # is skipped and logged rather than allowed to raise: safe_session_name
    # RAISES on one, and this is the first statement of reclaim_space, so a
    # single such row used to abort every housekeeping pass (originals,
    # exports, the R2 offload, pending deletions, owed refunds) for as long
    # as it existed. Its own directory, if it has one, is simply not swept.
    dir_names: set[str] = set()
    for i in ids:
        if not i:
            continue
        try:
            dir_names.add(storage.session_dir(i).name)
        except ValueError:
            log.warning("reclaim: listing id %r is not a valid session id; "
                        "skipping it (its files, if any, are left alone)", i)
    removed = storage.sweep_orphan_sessions(dir_names, max_age_seconds=3 * 3600)
    if not removed:
        return
    # The bucket needs the same sweep. /api/upload mirrors photos to R2 before
    # any listing row exists, so an abandoned upload leaves objects that no
    # later cleanup can name — not the id set (no row), not account deletion
    # (it walks listing ids). Without this they accumulate in R2 forever, and
    # survive the uploader deleting their account.
    if objstore.enabled():
        purged = sum(objstore.delete_prefix(objstore.session_prefix(name))
                     for name in removed)
        if purged:
            log.info("sweep: purged %d orphaned R2 object(s)", purged)
    log.info("sweep: removed %d orphaned session dir(s) to reclaim space",
             len(removed))


# How long a source upload / edit snapshot survives before it's reclaimed.
# Nothing reads originals after the optimize pass, and they're the bulk of the
# volume, so they go first and soonest.
_ORIGINALS_TTL = int(os.getenv("ORIGINALS_TTL_HOURS", "12") or "12") * 3600
_HISTORY_TTL = int(os.getenv("HISTORY_TTL_DAYS", "14") or "14") * 86400
# Below this much free space the volume is one batch away from breaking every
# upload ("No space left on device"), so reclaim aggressively — 15-minute
# originals, 1-day history, 1-hour R2 offload.
#
# This has to stay well under the size of the volume itself. At 1 GB it was
# never *below* the threshold on a 1 GB volume: aggressive mode was simply
# always on, so photos were freed off the volume an hour after upload and
# every edit on a slightly-older listing had to go back to R2 for the bytes.
# 250 MB is roughly one full bulk batch of headroom, which is the amount that
# actually predicts an ENOSPC.
_LOW_DISK_BYTES = int(os.getenv("LOW_DISK_MB", "250") or "250") * 1024 * 1024
# Above that but below this, the volume is not yet one batch from breaking,
# and the slow pass used to be all it got -- while the health-watch alarm
# (.github/workflows/health-watch.yml, whose MIN_FREE_MB this mirrors) paged
# the operator every two hours. From 2026-08-31 it did so for three days
# straight, at 281-393 MB free on the 1 GB volume, with the app idling on
# week-long TTLs because 250 MB had not been reached. In this band the daemon
# TRIMS instead: photos the bucket already holds go after a day rather than
# a week, originals after two hours rather than twelve, and it comes back
# every fifteen minutes. That costs a seller at most a round trip to R2 for
# an edit on a day-old listing; what it buys is a volume that keeps itself
# above the line the alarm draws. Keep the two numbers in step: an alarm
# that fires above the level the app acts at is one the app can never answer.
_TRIM_DISK_BYTES = int(os.getenv("TRIM_DISK_MB", "400") or "400") * 1024 * 1024
# How long the housekeeping daemon waits between passes. A volume with room to
# spare only needs the slow pass; one that is low - or that will not answer how
# much is left - has to be revisited soon, because the next bulk batch is what
# fills it. The loop used to sleep three hours either way, so a volume that
# filled mid-batch stayed broken until the next pass happened to come round.
_RECLAIM_INTERVAL = 3 * 3600
_RECLAIM_INTERVAL_LOW = 15 * 60


# The session subdirectories the offload pass moves into the bucket, and the
# media type each is stored under. Videos joined photos here because they are
# what made the pass a correctness matter rather than housekeeping: one video
# is 150MB of a 1GB volume, so a sweep that walked only optimized/ could free
# every photo on the box and still leave it full.
_OFFLOADABLE = {"optimized": "image/jpeg", storage.VIDEO_SUBDIR: "video/mp4"}


def _bucket_holds(head: Optional[dict], st: os.stat_result) -> bool:
    """Is the bucket's copy (objstore.head) THIS file, as far as can be told
    without downloading it? Same size, and stored no earlier than the file was
    last written. Either alone can miss: a rotation can keep the byte count,
    and the clocks of this machine and the bucket are not the same clock -- so
    a two-second allowance, and both tests."""
    if head is None:
        return False
    return head["size"] == st.st_size and head["modified"] >= st.st_mtime - 2


def _offload_to_r2(max_age_seconds: int, budget: int = 4000,
                   upload_budget: int = 300) -> int:
    """Free local copies of photos and videos that are safely in R2.

    With object storage configured, R2 is where eBay and the browser actually
    read photos from (/media redirects there when the local file is gone), so
    the volume only needs them while a listing is being worked on. Each file
    is verified present in the bucket before its local copy goes — the upload
    path is best-effort, and deleting a photo that never landed would break a
    live listing.

    Photos older than the bucket itself (everything shot before R2 was
    configured) were never uploaded by the request path, so nothing would ever
    make them eligible to be freed. Backfill them here: a file that isn't in
    the bucket is uploaded, re-verified, and then freed on this same pass.
    Uploads carry their own smaller budget — they are far slower than a HEAD,
    and a pass should not run for many minutes. Returns bytes freed."""
    if not objstore.enabled():
        return 0
    freed = checked = uploaded = 0
    try:
        base = config.SESSIONS_DIR
        if not base.exists():
            return 0
        cutoff = time.time() - max_age_seconds
        for d in sorted(base.iterdir(), key=lambda p: p.stat().st_mtime):
            for kind in _OFFLOADABLE:
                sub = d / kind
                if not sub.is_dir():
                    continue
                for p in sub.iterdir():
                    if checked >= budget:  # bounded work per pass
                        return freed
                    if not objstore.reachable():
                        # The bucket has failed a run of calls and is being
                        # given a rest. Asking it about the rest of the
                        # volume would be thousands of refusals (and a
                        # warning for each upload); the next pass resumes.
                        log.info("reclaim: object storage is not answering; "
                                 "offload stops for this pass")
                        return freed
                    try:
                        if not p.is_file() or p.stat().st_mtime > cutoff:
                            continue
                        checked += 1
                        key = objstore.key_for(d.name, p.name, kind=kind)
                        st = p.stat()
                        if not _bucket_holds(objstore.head(key), st):
                            # Missing -- or there but OLDER than this file:
                            # an edit, rotate or cutout whose push was skipped
                            # (the R2 latch) or failed. "Some object exists"
                            # was the old test, and it freed the newer local
                            # copy, so /media and eBay went back to serving
                            # the photo from before the edit.
                            if uploaded >= upload_budget:
                                continue
                            uploaded += 1
                            # Backfill, then re-verify: upload() swallows its
                            # own failures, so a non-None return is not proof
                            # enough to delete the only copy of a live
                            # listing's photo.
                            if objstore.upload(
                                    p, key,
                                    content_type=_OFFLOADABLE[kind]) is None:
                                continue
                            if not _bucket_holds(objstore.head(key), st):
                                continue
                        size = st.st_size
                        p.unlink(missing_ok=True)
                        freed += size
                    except Exception:  # noqa: BLE001 - keep going
                        continue
        if uploaded:
            log.info("reclaim: backfilled %d file(s) into R2", uploaded)
    except Exception as exc:  # noqa: BLE001
        log.warning("reclaim: R2 offload failed: %s", exc)
    return freed


def reclaim_space(aggressive: bool = False, trim: bool = False) -> int:
    """Free volume space and return the bytes reclaimed. Runs the orphan sweep,
    prunes source uploads and old edit snapshots, and (when R2 is configured)
    drops local photo copies that the bucket already holds. `aggressive` (used
    when the disk is nearly full, or right after an ENOSPC) shortens the TTLs
    so a wedged volume can recover without a human. `trim` (the band between
    _LOW_DISK_BYTES and _TRIM_DISK_BYTES) sits between the two: sooner than
    the slow pass, without the fifteen-minute originals that make every edit
    on a fresh upload go back to R2. Aggressive wins when both are set."""
    _sweep_orphans()
    if aggressive:            # 15-minute originals, 1-day history, 1-hour rest
        orig_ttl, hist_ttl, export_ttl, offload_ttl = 900, 86400, 3600, 3600
    elif trim:                # 2-hour originals, 3-day history, 1-day rest
        orig_ttl, hist_ttl = 2 * 3600, 3 * 86400
        export_ttl = offload_ttl = 86400
    else:
        orig_ttl, hist_ttl = _ORIGINALS_TTL, _HISTORY_TTL
        export_ttl, offload_ttl = 2 * 86400, 7 * 86400
    freed = storage.prune_originals(orig_ttl) + storage.prune_history(hist_ttl)
    # Dry-run export payloads: debug artifacts, never read back.
    freed += storage.prune_exports(export_ttl)
    freed += _offload_to_r2(offload_ttl)
    if freed:
        log.info("reclaim: freed %.1f MB from the volume (aggressive=%s, "
                 "trim=%s)", freed / 1e6, aggressive, trim)
    return freed


def _reclaim_plan(free: int) -> tuple[bool, bool, int]:
    """Decide (aggressive, trim, seconds until the next pass) from a free-space
    reading.

    `free` is storage.disk_free_bytes(), which reports 0 both for a genuinely
    full volume and for a stat it could not take (it swallows the error and
    returns 0). Those are the two states aggressive reclaim exists for, so 0
    has to count as low. Reading it as "no reason to hurry" is what
    `bool(free) and free < limit` did: the guard was meant to say "if we know
    the free space", but its effect was to switch the emergency off at exactly
    the moment it needed to fire.

    A stat that fails on a healthy volume therefore reclaims early rather than
    late. That trade is deliberate: short TTLs cost a round trip to R2 for an
    edit, while being wrong the other way is ENOSPC, which fails every upload.

    `trim` is the band above that and below _TRIM_DISK_BYTES, where the
    health-watch alarm is already paging: revisited on the short interval,
    reclaimed on the middle TTLs, never the desperate ones.
    """
    low = free < _LOW_DISK_BYTES
    trim = not low and free < _TRIM_DISK_BYTES
    soon = low or trim
    return low, trim, (_RECLAIM_INTERVAL_LOW if soon else _RECLAIM_INTERVAL)


def _reclaim_loop() -> None:
    """Housekeeping daemon: reclaim space every few hours, and sooner when the
    volume is running low. Without this the volume only ever got swept at
    startup, so a busy day of bulk batches could fill it mid-flight."""
    while True:
        delay = _RECLAIM_INTERVAL_LOW
        try:
            free = storage.disk_free_bytes()
            aggressive, trim, delay = _reclaim_plan(free)
            freed = reclaim_space(aggressive=aggressive, trim=trim)
            # The one state this daemon cannot fix by itself: the volume is
            # low and there is nothing left to free. Nothing else reports it
            # - reclaim_space only logs when it actually frees something - and
            # with no metrics stack anywhere, this log line is the alert.
            if aggressive and not freed:
                log.warning(
                    "reclaim: volume low (%d MB free) and nothing left to "
                    "reclaim - the volume needs more room", round(free / 1e6))
            # Retried here as well as at startup: an R2 outage during an
            # account deletion would otherwise leave the photos in the bucket
            # until someone happened to redeploy. It also genuinely frees
            # space, which is what this loop is for.
            _finish_pending_deletions()
            # Not about space, but it is the only recurring pass there is and
            # a refund the seller is owed should not wait for a redeploy.
            _settle_owed_refunds()
            # Device-queue rows whose listing is gone (a purged staging pile,
            # a session never saved). Invisible to the queue already; this
            # only keeps the table from growing with them.
            db.cutout_prune_orphans()
        except Exception as exc:  # noqa: BLE001 - housekeeping never dies
            log.warning("reclaim loop: %s", exc)
        time.sleep(delay)


# Well under db._STATUS_TTL (30s), so the cache /api/health reads stays inside
# its window and the probe never has to go and fetch it. The gap is the slack:
# at 10s a refresh has 20s to complete before the cache goes stale and a
# request handler would have to take the round trip itself.
_DB_STATUS_REFRESH = 10


def _db_status_loop() -> None:
    """Keep db_status()'s cache warm, off the request path.

    /api/health reports db state, and db_status() only caches for 30s while
    Fly's liveness check runs every 15s - so roughly every other check was
    making a live round trip to Neon inside a 5s timeout. Fly answers a missed
    check by replacing the machine, and with one machine that kills whatever
    batch is running, which is the restart loop fly.toml says was designed
    out. Refreshing on this thread means a slow probe costs a daemon nobody is
    waiting on, and the request handler is always served from cache.
    """
    if not db.enabled():
        return   # nothing to refresh; don't wake 8,640 times a day to no-op
    while True:
        try:
            db.db_status(refresh=True)
        except Exception as exc:  # noqa: BLE001 - housekeeping never dies
            log.warning("db status refresh: %s", exc)
        time.sleep(_DB_STATUS_REFRESH)


def _warm_models() -> None:
    """Startup daemons (don't block uvicorn binding the port): resolve the R2
    bucket check so /api/ready tells the truth from the first request, keep
    the db-status cache warm so the readiness read never blocks on Postgres,
    and keep the volume from filling up."""
    threading.Thread(target=objstore.probe, daemon=True).start()
    threading.Thread(target=_db_status_loop, daemon=True).start()
    threading.Thread(target=_reclaim_loop, daemon=True).start()
    # Drains the error queue into the database. Started here rather than at
    # import, so a pytest run or a one-off script does not get a thread
    # racing whatever it was about to assert.
    errorlog.start_writer()


def _base_url(request: Request) -> str:
    return str(request.base_url).rstrip("/")


def _truthy(value) -> bool:
    """A yes from a form field, a query string or a JSON body: the boolean
    itself, or "1", "true", "yes" or "on" in any case. Everything else -- a
    "false", a blank, a missing value, a typo -- is no."""
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


@app.get("/api/health")
async def health() -> dict:
    """Liveness, and nothing else.

    `async def`, and that is load-bearing. Fly's check hits this every 15s
    with a 5s timeout and replaces the machine -- killing any batch in flight
    -- when it misses. A plain `def` runs on the threadpool, where it queued
    behind whatever held the slots: forty-odd sync handlers each waiting on
    eBay (four sequential policy lookups at 30s apiece on a slow day), a
    Lower-prices run revising listings one by one, cutouts queued on the
    inference lock. Everything below is a read of module constants, so it
    answers on the event loop and says the process is alive whenever it is.

    This is anonymous and unrate-limited, so what it returns is published to
    anyone who asks. It used to answer with 26 operator-diagnostic keys: the
    running commit, the NAMES of unset environment variables, the R2 bucket
    and URL mode, free disk, which Stripe mode the keys were in, config
    warnings naming near-miss secret names, and the raw exception text from
    the database and object store -- which carries the Neon host and role on
    an auth failure and the R2 account id in its endpoint.

    What stays is liveness plus the handful of FEATURE-availability booleans
    the UI genuinely reads (it hides the AI banner and the category lookups on
    them). Those say what the app can do, which a seller is entitled to know;
    they name no secret, no host, no bucket and no environment variable. The
    rest moved to /api/admin/diagnostics, which is the same data behind a
    token.
    """
    return {
        "ok": True,
        # The commit this image was built from. Deliberately kept public: the
        # deploy gate, deploy.sh and the health-watch alarm all poll it to
        # prove production is running what was shipped (a poisoned builder
        # cache has served an older image here before), and on a public repo
        # a commit sha is not a secret. It is the one operator-ish field whose
        # value outweighs its exposure.
        "build": config.BUILD_SHA or "unknown",
        # Read by the UI: App.jsx's setup banner, useListingForm's category
        # lookups, ShopMode. Capability, not configuration.
        "anthropic_configured": config.anthropic_ready(),
        "google_ai_configured": config.google_ai_ready(),
        # Which backend actually drafts a listing. Capability, not a secret:
        # "the AI is configured" stopped being one bit the moment there were
        # two of them, and a seller reporting a bad draft is reporting it
        # about whichever model this names.
        "identify_provider": config.identify_provider(),
        "ebay_configured": config.ebay_ready(),
        "taxonomy_configured": config.taxonomy_ready(),
        # Whether "Forgot password?" can mail a link, so the login screen
        # offers only what works. Capability; the reasons stay in the admin
        # diagnostics (mail_missing).
        "account_recovery": config.mail_status()["configured"],
        # The card scanner's capabilities, read by the card panel so it can
        # say why a certificate was not looked up. Whether a lookup is
        # POSSIBLE here, never the token, its status or anything PSA said;
        # how the calls are going is the operator's (admin diagnostics).
        "card_cert_lookup_configured": config.psa_ready(),
        "card_recognition_configured": config.ximilar_ready(),
        "card_catalogs_enabled": config.card_catalogs_ready(),
        # How long a listing of the seller's own is kept after it ends
        # without selling, before the sweep removes it. In the same category
        # as the booleans above -- something the app DOES, which the UI reads
        # so its End dialog can promise the number the sweep actually
        # measures against rather than a hardcoded month that drifts the day
        # an operator changes it. It names no secret and no variable.
        "ended_grace_days": listing_sync.ENDED_GRACE_DAYS,
        # PATCH /api/listings/{id} takes `_base`, the value the client
        # believes is stored for each field it changes, and reports a field
        # that moved instead of writing over it (listing_writes.base_conflicts).
        # A capability the editor reads before it sends the key.
        "patch_base": True,
    }


# The operator console and the machine doors (/api/admin, /api/ops) live in
# routers/admin.py. Included here, where they were defined, so they keep
# their place in the route order.
app.include_router(admin_routes.router)


@app.post("/api/admin/compliance/run")
def admin_run_compliance(request: Request) -> dict:
    """Kick the recovery passes now instead of waiting for the next boot —
    the button an operator presses when the backlog number is not coming
    down. Inline rather than backgrounded so the response can say what
    actually happened.

    The one console route not in routers/admin.py: the passes are this
    module's own, run at every boot, and they read _purge_session_images,
    which tests patch here."""
    admin = deps.require_superadmin(request)
    deps.audit_admin(admin, request, "run_compliance_queue", "system")
    finished = _finish_pending_deletions()
    refunds = _settle_owed_refunds()
    return {"ok": True, "deletions": finished, "refunds_settled": refunds}


# Disk below this and photo work will start failing mid-upload. Reporting it
# as "not ready" is what lets a deploy or a load balancer act on it before a
# seller loses a batch.
READY_MIN_DISK_MB = int(os.getenv("READY_MIN_DISK_MB", "200") or 200)


# A browser crash report. Everything about this route is shaped by one fact:
# it cannot require a session. A throw inside the app shell means there may be
# no session to authenticate with, and the crashes worth hearing about are
# exactly the ones that stop the app working — so an authenticated ingest
# would miss them. That makes it the only unauthenticated WRITE the app has,
# and the guards below are what pay for it.
CLIENT_ERROR_MAX_BYTES = 16 * 1024
# A ceiling across ALL clients, not just each one. The per-IP limit stops one
# broken browser; this stops a spray from many.
CLIENT_ERROR_GLOBAL_MAX = 600


@app.post("/api/client-errors", status_code=202)
async def client_error(request: Request) -> dict:
    """Record a crash the browser saw. Always answers 202, tells you nothing.

    The frontend had no error reporting at all: no boundary, no window.onerror,
    no ingest. A React render crash was a white screen that reached nobody.

    It answers 202 and an empty ok whether it recorded the report, threw it
    away for rate limiting, or could not parse it — deliberately. A 429 would
    tell a prober where the limit is, and the client treats any answer as
    final, which is what stops a failed report becoming the next report. The
    client is never told whether it was heard; it is not a channel.

    Nothing from the body is echoed back, and every field is truncated here as
    well as in the browser — the browser's caps are a courtesy, not a control.
    """
    ok = {"ok": True}
    try:
        raw = request.headers.get("content-length")
        if raw and int(raw) > CLIENT_ERROR_MAX_BYTES:
            return ok
    except (TypeError, ValueError):
        return ok

    ip = deps.limit_client(request)
    if not ratelimit.check(f"clienterr:{ip}",
                           max_attempts=config.CLIENT_ERROR_MAX_PER_WINDOW):
        return ok
    if not ratelimit.check("clienterr:_all",
                           max_attempts=CLIENT_ERROR_GLOBAL_MAX):
        return ok

    try:
        body = await request.body()
        if len(body) > CLIENT_ERROR_MAX_BYTES:
            return ok
        payload = json.loads(body or b"{}")
        if not isinstance(payload, dict):
            return ok
    except Exception:  # noqa: BLE001 - a malformed report is not an incident
        return ok

    def _text(key: str, cap: int) -> str:
        value = payload.get(key)
        return (value if isinstance(value, str) else "")[:cap]

    message = _text("message", 500)
    if not message:
        return ok
    stack = _text("stack", 8000)
    component = _text("component_stack", 4000)
    # Fingerprinted on the message and the component stack, never on the URL:
    # /listing/abc and /listing/def are the same bug. The minified frame is
    # useless for reading but stable within a build, so it separates two
    # different crashes carrying the same message.
    errorlog.record(
        kind="frontend",
        level="ERROR",
        message=message,
        template=f"{_text('name', 120)}: {message}",
        module="browser",
        func=(component.split("\n")[1].strip() if "\n" in component
              else _text("kind", 40)) or "unknown",
        route=_text("url", 200),
        method="CLIENT",
        reference=_text("request_id", 16),
        sample={"stack": redact.scrub(stack, max_len=8000),
                "component_stack": redact.scrub(component, max_len=4000),
                "build": _text("build", 40),
                "reported_as": _text("kind", 40)},
    )
    return ok


@app.get("/api/ready")
def ready(response: Response) -> dict:
    """Readiness, as distinct from /api/health's liveness.

    /api/health answers "is this process up and what is configured"; it says
    200 while the machine is out of disk and the image model has never
    loaded. This answers the question that actually matters to a deploy or a
    client about to send a 12MB photo: can it do the work right now. Anything
    false here returns 503, so it is usable as an orchestrator probe rather
    than something a human has to read.

    Deliberately cheap and side-effect free — no model load, no inference, no
    outbound call. A probe that does real work is a probe that falls over
    under the load it is meant to detect.

    This is also the only PUBLIC payload carrying operational numbers, which
    is deliberate: /api/health went back to liveness plus capability flags so
    it stops publishing the deployment's internals to anyone who asks, and the
    health-watch alarm reads its thresholds from here instead. Everything
    added here has to earn that — a number or a boolean an operator acts on,
    never a name, a host, a bucket or an exception's text.
    """
    free_mb = round(storage.disk_free_bytes() / 1e6)
    database = db.db_status()
    checks = {
        # The volume photos are written to. Everything else is moot without it.
        "storage_writable": storage.writable(),
        "disk_space": free_mb >= READY_MIN_DISK_MB,
        # A configured DB that is unreachable means drafts silently do not
        # persist; no DB configured at all is a valid (filesystem-only) setup.
        "database": (not database.get("configured")) or bool(database.get("connected")),
    }
    engine = images.engine_state()
    # Photo offload, reported OUTSIDE `checks` on purpose.
    #
    # R2 failing is invisible from everywhere else: the module latches itself
    # off, every photo quietly stays on the volume, the volume then cannot be
    # reclaimed, and publishes start failing later for what looks like an
    # unrelated reason. So it has to be visible to the alarm.
    #
    # But it must not flip the 503. Photos still land on the volume and the
    # app is still serving; taking the only machine out of the load balancer
    # over a Cloudflare blip would turn a degradation into an outage.
    #
    # Booleans only. The bucket name, the URL mode, the missing variables'
    # NAMES and the raw error (whose endpoint carries the R2 account id) stay
    # on /api/admin/diagnostics, behind the token.
    objstore_state = {
        # Credentials present. Deliberately NOT objstore.enabled(), which also
        # goes false for the 600s latch: read through enabled(), "nobody ever
        # set this up" and "it broke ten minutes ago" arrive as the same
        # answer, which is what used to send an operator hunting for variables
        # that were all set. This stays true through the latch; `degraded`
        # below owns that case.
        "configured": config.r2_configured(),
        # Photos are not reaching the bucket right now: the boot-time check
        # latched it off, or a bucket that started fine has since failed a
        # run of calls or refused a run of writes (objstore's runtime health).
        "degraded": (objstore.last_error() is not None
                     or objstore.runtime_degraded()),
    }
    ok = all(checks.values())
    if not ok:
        response.status_code = 503
    # What else the health-watch alarm reads, also outside `checks`: none of
    # it means "send no work here". Read from memory -- the backlog ages are
    # computed off the request path (services/vitals) -- so this adds no
    # database call to the probe.
    from .services import vitals

    return {"ready": ok, "checks": checks, "disk_free_mb": free_mb,
            "object_storage": objstore_state, "image_engine": engine,
            # An erasure somebody asked for, or money a seller is owed, still
            # waiting after a day: stuck, not busy.
            "backlog": vitals.backlog_flags(),
            # A process that just started, and how many times in the last day
            # one started after a stop nobody asked for (a crash, or a kill
            # for memory): the restart loop.
            "uptime_s": vitals.uptime_s(),
            "restarts": {"unclean_24h": vitals.restarts()["unclean_24h"]}}


def _category_query(listing) -> str:
    parts = [listing.brand, listing.title, listing.category_suggestion]
    return " ".join(p for p in parts if p).strip()


def _category_queries(listing) -> list[str]:
    """The queries to try, best first, for a numeric eBay category id.

    One query used to be the whole attempt: brand + title + the AI's category
    path. eBay matches that string as a whole, and a long one carrying model
    numbers, adjectives and a path at once is exactly the kind that comes back
    with NOTHING — which is how a draft ends up showing a perfectly good
    category path beside an empty ID box, and blocked from publishing by a
    field the seller never filled in by hand.

    So: narrow the query rather than give up. The AI's own path is the last
    resort and a good one — it is a category description with none of the
    item's noise in it.
    """
    path = (listing.category_suggestion or "").strip()
    leaf = path.split(">")[-1].strip()
    seen, out = set(), []
    for q in (_category_query(listing), (listing.title or "").strip(), path, leaf):
        key = " ".join(q.lower().split())
        if key and key not in seen:
            seen.add(key)
            out.append(q)
    return out


def _resolve_category(listing: Listing) -> None:
    """Auto-resolve a numeric eBay category id for a fresh AI draft (single,
    async, and bulk identify all need this).

    Best-effort — identify must never fail on a taxonomy problem — but never
    silent again. This swallowed every exception with a bare `pass`, so a
    misconfigured or unreachable Taxonomy API produced drafts with no category
    id, no log line, and no way to tell that apart from "eBay had no match".
    Both leave the seller stuck at the same blocked publish, and they have
    opposite fixes.
    """
    if listing.category_id:
        _has_a_category(listing)
        return _fit_condition_to_category(listing)
    if not config.taxonomy_ready():
        log.warning("category: no id resolved — the Taxonomy API needs "
                    "EBAY_CLIENT_ID/EBAY_CLIENT_SECRET, which aren't set")
        return _needs_a_category(listing)
    for query in _category_queries(listing):
        try:
            best = taxonomy.best_category_id(query)
        except taxonomy.QueryRefused as exc:
            # eBay refused THIS query, not the app (see taxonomy.QueryRefused).
            # The ladder exists for exactly this case, so take the next rung
            # rather than the exit: the first query carries the whole item --
            # brand, an 80-character title, model numbers, the AI's path -- and
            # is the one eBay is most likely to refuse, while the title alone,
            # the path and its leaf sit below it untried. Ending the ladder
            # here is how a draft came out of identify with a perfectly good
            # category path and an EMPTY ID BOX, blocked from publishing on a
            # field nobody had asked the seller to fill.
            log.info("category: eBay would not search for %r (%s) — trying a "
                     "narrower query", query[:120], exc)
            continue
        except Exception as exc:  # noqa: BLE001 - never block identify on this
            # Anything else is the keys, the quota or eBay itself, and says
            # nothing about the query: the remaining rungs would fail the same
            # way, three more times, on a draft the seller is waiting for.
            log.warning("category: eBay's Taxonomy API failed for %r: %s: %s",
                        query[:120], type(exc).__name__, exc)
            return _needs_a_category(listing)
        if best.get("category_id"):
            listing.category_id = best["category_id"]
            if best.get("path"):
                listing.category_suggestion = best["path"]
            _has_a_category(listing)
            return _fit_condition_to_category(listing)
        log.info("category: no eBay match for %r", query[:120])
    log.warning("category: eBay matched no category for %r — the draft goes "
                "out without an id and can't publish until one is picked",
                (listing.title or "")[:80])
    _needs_a_category(listing)


# --- the seller's own store shelf -------------------------------------------

# GetStore returns the seller's whole storefront tree, and a shop's shelving
# changes about as often as a shop's shelving does — while a 50-photo bulk
# batch would otherwise ask for it once per draft, fifty times, for one
# unchanging answer. The MISS is cached too: most sellers have no eBay Store
# at all, and finding that out must cost them one call every few hours rather
# than one per listing.
_STORE_CATS_TTL = int(os.getenv("STORE_CATEGORIES_TTL_HOURS", "6") or "6") * 3600
_STORE_CATS: dict[str, tuple[float, Optional[list[dict]]]] = {}
_STORE_CATS_LOCK = threading.Lock()


def _forget_store_categories(uid: Optional[str]) -> None:
    """Drop the cached shelves for `uid`. Called wherever the account behind
    them changes -- a disconnect, or a connect that turned out to be a
    different store -- because the cache is keyed on the USER, and a seller
    who swaps eBay accounts would otherwise spend the next six hours filing
    drafts onto the previous store's shelves."""
    if not uid:
        return
    with _STORE_CATS_LOCK:
        _STORE_CATS.pop(uid, None)


def _store_categories(uid: str, token: str,
                      refresh: bool = False) -> list[dict]:
    """This account's store shelves, from cache while they are fresh.

    Raises ebay_trading.NoStore for an account without a Store — the common
    case, and not a failure — and the ordinary TradingError for a lookup that
    actually broke. The caller decides which of those the seller hears about.
    """
    now = time.time()
    if not refresh:
        with _STORE_CATS_LOCK:
            hit = _STORE_CATS.get(uid)
        if hit and now - hit[0] < _STORE_CATS_TTL:
            if hit[1] is None:
                raise ebay_trading.NoStore(
                    "This eBay account doesn't have a Store, so it has no "
                    "store categories.")
            return hit[1]
    try:
        cats = ebay_trading.store_categories(token)
    except ebay_trading.NoStore as exc:
        listing_shadow.shelves(token, exc)
        with _STORE_CATS_LOCK:
            _STORE_CATS[uid] = (now, None)
        raise
    listing_shadow.shelves(token, cats)
    with _STORE_CATS_LOCK:
        if len(_STORE_CATS) > 500:      # tiny bound; a clear costs one call
            _STORE_CATS.clear()
        _STORE_CATS[uid] = (now, cats)
    return cats


def _assign_store_category(listing: Listing, uid: Optional[str]) -> None:
    """File a fresh draft on the seller's own store shelf, in place.

    eBay's category says what the item IS; this says where it lives in the
    seller's store — the left-hand nav a returning buyer browses. Only a
    seller with an eBay Store has shelves at all, and only they know what
    theirs mean, so this reads their own tree and matches the draft against
    it (services/store_category).

    Best-effort in every direction: no Store, no confident match, no eBay
    connection, or a lookup that fails all leave the draft exactly as drafted.
    The shelf is a nicety; the draft is the work, and an unfiled listing is
    one dropdown away from filed while a wrongly filed one is invisible.
    Runs AFTER _resolve_category on purpose — eBay's own category path is the
    strongest words the matcher gets.
    """
    if not uid or listing.store_category_id:
        return
    try:
        creds = ebay_provider.creds_for(uid)
        if not creds:
            return
        hit = store_category.match(listing, _store_categories(uid, creds["access_token"]))
    except ebay_trading.NoStore:
        return
    except Exception as exc:  # noqa: BLE001 - never block a draft on this
        log.info("store category: not assigned (%s: %s)", type(exc).__name__, exc)
        return
    if not hit:
        log.info("store category: no shelf matched %r", (listing.title or "")[:60])
        return
    listing.store_category_id = hit["id"]
    listing.store_category_name = hit["name"]
    log.info("store category: %r -> %s (#%s, score %.1f)",
             (listing.title or "")[:60], hit["name"], hit["id"], hit["score"])


def _fit_condition_to_category(listing: Listing) -> None:
    """The category decides which conditions exist — so pick the condition
    AFTER the category, not before it.

    The AI grades what it can see in the photos ("used, some wear" -> Used -
    Good) with no idea where the item will be filed, and eBay offers a
    different ladder in nearly every part of the site: Very Good / Good /
    Acceptable exist only in media, the pre-owned grades only in apparel, and
    most of the rest of eBay has one plain "Used". A grade the category
    doesn't offer is not a warning at publish time — it is error 25021 and no
    listing, which is what took out three of the seller's last four.

    So the draft leaves identify carrying a condition its own category
    accepts: the same grade where it exists, the closest one in the same
    new/used family where it doesn't. Best-effort — a lookup that fails leaves
    the AI's grade alone and the preflight says so before anything reaches
    eBay.
    """
    cid = (listing.category_id or "").strip()
    current = (listing.condition or "").strip().upper()
    if not cid.isdigit() or not current or not config.taxonomy_ready():
        return
    try:
        allowed = taxonomy.allowed_condition_enums(cid)
    except Exception as exc:  # noqa: BLE001 - never block identify on this
        log.warning("condition: eBay's condition list for category %s failed: "
                    "%s: %s — leaving %s as it is", cid, type(exc).__name__,
                    exc, current)
        return
    if not allowed or current in allowed:
        return
    fitted = taxonomy.nearest_allowed_condition(current, allowed)
    if fitted and fitted != current:
        log.info("condition: %s isn't offered in category %s (%s) — using %s",
                 current, cid, ", ".join(allowed), fitted)
        listing.condition = fitted
        return
    # Nothing in the item's own family is on offer — a used item in a
    # new-only category. There is no honest substitute to make, so say it on
    # the draft instead of inventing one; the preflight blocks the publish
    # with the same news, and the Condition dropdown shows what eBay allows.
    log.info("condition: %s isn't offered in category %s and nothing there "
             "substitutes for it (%s)", current, cid, ", ".join(allowed))
    note = ("item condition — eBay doesn't offer that condition in this "
            "category; pick one from the Condition list")
    if not any("item condition" in m.lower() for m in listing.missing_info):
        listing.missing_info = [*listing.missing_info, note]


def _needs_a_category(listing: Listing) -> None:
    """Say on the draft itself that its category still needs picking.

    A draft without a category id cannot publish, and until now nothing said
    so until the seller pressed Publish and met a blocker on a field they had
    never been asked to fill — beside a Category box that looked perfectly
    filled in, because the AI's path was in it. missing_info is the list the
    editor already shows as "things to check", which is exactly what this is.
    """
    note = "eBay category — we couldn't match one; pick it from the suggestions"
    if not any("ebay category" in m.lower() for m in listing.missing_info):
        listing.missing_info = [*listing.missing_info, note]


def _has_a_category(listing: Listing) -> None:
    """Take `_needs_a_category`'s note back off, because the draft has one now.

    The note is an editor "things to check" entry asking the seller to pick a
    category. A draft that has since been given one must stop asking for the
    field sitting filled in beside it — the same rule
    `_drop_answered_missing_info` applies from the other end, applied here too
    because only the bulk and async paths call that one.
    """
    listing.missing_info = [m for m in listing.missing_info
                            if "ebay category" not in m.lower()]


def _resolve_category_after_research(listing: Listing) -> None:
    """A second attempt at the category number, on the researched title.

    `_research_draft` runs after the category and can REPLACE the title: a
    hedged "vintage portable cassette player" becomes "Sony Walkman WM-10",
    and an empty brand gets filled. Those are the two words the category
    lookup searches on (see `_category_query`), and a vague title is exactly
    what eBay matches nothing for — so the draft that most needs a second
    attempt is the one research just improved most.

    Only ever fills a blank. A category already resolved, or one the seller
    picked, is left exactly as it is, which is what makes this safe to call
    unconditionally. It also costs nothing when research changed nothing:
    the same queries come back off the suggestion cache without touching eBay.
    """
    if listing.category_id:
        return
    _resolve_category(listing)


def _fill_etsy_fields(listing: Listing, uid: Optional[str]) -> None:
    """Etsy's own three boxes, answered from the item rather than left for a
    seller to open a dropdown over: its category, when it was made, and who
    made it.

    Only for a seller who HAS an Etsy shop connected. For everyone else these
    fields are not unanswered, they are irrelevant — and the category lookup
    behind them is a model call that would be spent on every draft in the app
    to fill a card the seller never sees.

    `when_made` is READ, never assumed: crosspost.when_made_from finds a
    decade or a year in the item's own specifics and title, and answers ""
    when the listing does not say. `who_made` follows it, and only when the
    answer is vintage. Etsy allows handmade, vintage (20+ years) and craft
    supplies and nothing else, so "someone else made it" on an item that is
    NOT vintage is an attestation that the listing breaks Etsy's rules
    (mapping_etsy.needs_production_partner spells that out) — which is
    precisely the silent default EtsyFields was written to avoid. An item the
    photos cannot date leaves both blank for the seller, who owns it and
    knows.

    Never raises and never overwrites: everything here fills a blank.
    """
    if not uid or (listing.etsy.taxonomy_id and listing.etsy.when_made):
        return
    try:
        provider = marketplaces.get("etsy")
        if provider is None or not provider.creds_for(uid):
            return
    except Exception as exc:  # noqa: BLE001 - a shop lookup is not the draft
        log.info("etsy fill skipped (no shop read): %s", exc)
        return
    if not listing.etsy.when_made:
        listing.etsy.when_made = crosspost.when_made_from(listing)
    if not listing.etsy.who_made and mapping_etsy.is_vintage(listing.etsy.when_made):
        listing.etsy.who_made = "someone_else"
    if not listing.etsy.taxonomy_id:
        try:
            listing.etsy.taxonomy_id = int(
                etsy_service.suggest_taxonomy(listing).get("taxonomy_id") or 0)
        except Exception as exc:  # noqa: BLE001 - best-effort, like every fill here
            log.info("etsy category fill skipped: %s", exc)
    log.info("etsy fill: taxonomy=%s when_made=%s who_made=%s",
             listing.etsy.taxonomy_id, listing.etsy.when_made or "-",
             listing.etsy.who_made or "-")


def _fill_what_is_left(listing: Listing, image_paths: list,
                       uid: Optional[str] = None, tags: list = None,
                       progress=None) -> Optional[int]:
    """The last pass of drafting: fill every field still blank that the item
    itself can answer, so the draft that reaches the editor is finished.

    This used to be a button. "Finish up" sat above Publish offering to read
    the listing's photos and fill in what eBay asks for -- a second pass the
    seller had to know to press, over a draft the app had just spent a minute
    and several model calls making. Nobody wants a listing that is nearly
    drafted. So the pass runs HERE, at the end of drafting, where nothing is
    in its way: the photos are on the volume, the research has settled the
    title, and the category lookup has had its second attempt at a number.

    Two things are left by then, and they are left for the same reason --
    they need the category, and the category may only have arrived a moment
    ago (`_resolve_category_after_research`):

      * the category's item specifics and the maker check. The first
        enrichment ran BEFORE research and returns None when there was no
        category to ask eBay about, which is exactly the draft whose
        specifics all stayed blank. Run again, it fills them; run on a draft
        that was already enriched, `enriched_at` stands it down and nothing
        is spent twice.
      * Etsy's category and attribution, for a seller who sells there.

    And one thing waits for all of it: a Beanie Baby's title ends in its style
    number, tag generations and release year, which the first draft wrote before
    the barcode and the tag close-ups had been read. See beanie.finish.

    Returns what the enrichment added (None when it did not run), so the
    caller can report whether the draft reached the editor filled in.
    NEVER raises: a draft that is merely incomplete must still be a draft.
    """
    added = None
    try:
        if not listing.enriched_at and listing.category_id:
            added = _enrich_listing(listing, image_paths, tags=tags,
                                    progress=progress)
            if added is not None:
                _drop_answered_missing_info(listing)
                log.info("late enrich: category %s arrived after research, "
                         "added=%d", listing.category_id, added)
    except Exception as exc:  # noqa: BLE001 - the draft matters, this does not
        log.warning("late enrich failed: %s", exc)
    try:
        if beanie.finish(listing):
            log.info("beanie title: %r", listing.title)
    except Exception as exc:  # noqa: BLE001 - ditto
        log.warning("beanie title failed: %s", exc)
    try:
        _fill_etsy_fields(listing, uid)
    except Exception as exc:  # noqa: BLE001 - ditto
        log.warning("etsy fill failed: %s", exc)
    return added


def _tag_text_for(paths: list, aspects: list[dict]) -> str:
    """Zoom-and-transcribe the item's tags when the category is one where the
    facts live ON a tag (any Size-style aspect = clothing/shoes). Sizes are
    what the single-pass read kept getting wrong: a size tag in a normal photo
    is far too small to read, so this targeted close-up pass is what makes
    Size/Material/Country come off the actual tag. Best-effort — a failure
    just means the fill runs without a transcript."""
    if not any("size" in (a.get("name") or "").lower() for a in aspects):
        return ""
    try:
        text = claude_ai.read_tag_text(paths)
        if text:
            log.info("tag read: %d chars transcribed from tag close-ups", len(text))
        return text
    except Exception as exc:  # noqa: BLE001 - tag reading is an enhancement
        log.info("tag read skipped: %s", exc)
        return ""


# eBay's ceiling on values per aspect (mirrored in services/ebay.py).
_MAX_ASPECT_VALUES = 30


def _merge_filled_specifics(listing: Listing, filled: list,
                            aspects: list[dict]) -> int:
    """Merge AI-filled specifics into the listing without touching anything
    the seller answered. Aspect-aware:

    - An aspect the seller entered or confirmed (confidence "", per
      models.ItemSpecific) is left alone entirely.
    - An unanswered SINGLE aspect takes the AI's first value; one that already
      holds a value keeps it.
    - A MULTI aspect (Season, Features, Theme... — eBay's multi-select
      checkboxes) takes ALL the AI's values, and is TOPPED UP with the ones it
      doesn't already hold rather than skipped: a single value left over from
      the first vision pass used to block every further tick, which is why the
      checkbox specifics reached eBay with one box ticked at most.

    Then, on the merged result, the size-type rule: a men's garment sized XXL
    or larger is Size Type "Big & Tall", never "Regular" — eBay rejects that
    pairing. It runs here, after the merge, because the merged Size is what
    decides it, and here rather than only at publish so the seller sees the
    answer in the editor and can change it.

    Returns how many values were added."""
    multi = {a["name"].strip().lower() for a in aspects
             if (a.get("cardinality") or "SINGLE") == "MULTI"}
    have: dict[str, set[str]] = {}
    seller_owned: set[str] = set()
    # Rows that carry a NAME but no value — an identify pass that returned the
    # aspect empty, a value the seller cleared. The fill below reuses them
    # instead of appending a second row for the same aspect: a listing left
    # holding ["Color" = "", "Color" = "Multi-Color"] reads as answered to
    # anything that scans every row (this server) and as EMPTY to anything
    # that stops at the first (the browser's blocker list did), which is how a
    # seller ended up locked out of publishing over a Color they could see
    # filled in. Same aspect, one row.
    blanks: dict[str, int] = {}
    for i, s in enumerate(listing.item_specifics):
        value = (s.value or "").strip()
        k = s.name.strip().lower()
        if not value:
            if k:
                blanks.setdefault(k, i)
            continue
        have.setdefault(k, set()).add(value.lower())
        if not (s.confidence or "").strip():
            seller_owned.add(k)
    grouped: dict[str, list] = {}
    order: list[str] = []
    for f in filled:
        k = f.name.strip().lower()
        if k not in grouped:
            grouped[k] = []
            order.append(k)
        grouped[k].append(f)
    added = 0
    for k in order:
        if k in seller_owned:
            continue
        held = have.get(k, set())
        is_multi = k in multi
        if held and not is_multi:
            continue
        for f in (grouped[k] if is_multi else grouped[k][:1]):
            value = (f.value or "").strip()
            if not value or value.lower() in held or len(held) >= _MAX_ASPECT_VALUES:
                continue
            held.add(value.lower())
            have[k] = held
            blank_at = blanks.pop(k, None)
            if blank_at is None:
                listing.item_specifics.append(f)
            else:
                listing.item_specifics[blank_at] = f
            added += 1
    # Never raises: this runs on the identify path OUTSIDE the enrichment's
    # own try, so an exception here would take the whole draft down over a
    # convenience. A size type is not worth a listing.
    try:
        # Size first — it decides what the size type rule reads.
        taxonomy.fix_size_specifics(listing, aspects)
        taxonomy.apply_big_and_tall(listing, aspects)
    except Exception as exc:  # noqa: BLE001 - a default, never a blocker
        log.info("size defaults skipped: %s", exc)
    return added


# The coverage pass is on by default and switchable off (SPECIFICS_COVERAGE=0)
# the same way the identify chain is, because it costs a second vision call
# per listing and a seller's AI budget is real money.
#
# It runs when at least this many of eBay's aspects are still blank after the
# first fill. Going back for one leftover is a round trip for a single box;
# going back for eleven is the difference between a listing buyers can filter
# to and one they cannot.
_COVERAGE_MIN_BLANKS = 2
# How many blanks one coverage call is asked about. item_aspects sorts
# required first, so a category with a very long tail asks about the ones that
# matter and leaves the rest — a prompt with 200 aspects in it fills none of
# them well.
_COVERAGE_MAX_BLANKS = 40


def _coverage_on() -> bool:
    return (os.getenv("SPECIFICS_COVERAGE", "1").strip().lower()
            not in ("0", "false", "no", "off"))


def _cover_remaining_specifics(listing: Listing, image_paths: list,
                               aspects: list[dict]) -> int:
    """Go back for the item specifics the first fill left blank.

    The first pass is handed thirty-odd aspects and asked to fill what it can;
    what it does with the ones it is unsure of is silently nothing. That is
    how a listing reaches eBay with Subject, Era, Occasion, Packaging and
    Character empty while eBay's own suggester offers all five on the very
    next screen, from the same photos — and every one of them is a filter a
    buyer can use that the listing does not appear in.

    So the blanks are asked about again, on their own, by a pass whose whole
    job is "you have already read this item; what is it obviously about".
    Identifiers are not in the list it is shown (taxonomy.fillable_blanks),
    because an instruction to prefer an inference must never reach a UPC box.

    Returns how many values were added. NEVER raises: this is the last thing
    between a draft and the seller, and a draft is worth more than a
    complete specifics grid.
    """
    if not _coverage_on():
        return 0
    try:
        # top_up_multi: a checkbox aspect holding ONE value is not answered —
        # it is one box ticked out of the several that apply, and every box
        # not ticked is a buyer filter this listing is absent from. The values
        # it already holds ride along so the pass is asked for the others.
        blanks = taxonomy.fillable_blanks(listing, aspects, top_up_multi=True)
        if len(blanks) < _COVERAGE_MIN_BLANKS:
            return 0
        asked = blanks[:_COVERAGE_MAX_BLANKS]
        wanted = {(a.get("name") or "").strip().lower() for a in asked}
        held: dict[str, list[str]] = {}
        for s in listing.item_specifics:
            k = (s.name or "").strip().lower()
            if k in wanted and (s.value or "").strip():
                held.setdefault(k, []).append(s.value.strip())
        filled = claude_ai.fill_missing_aspects(
            image_paths, listing, asked, held)
    except Exception as exc:  # noqa: BLE001 - the second look is optional
        log.info("specifics coverage skipped (cat=%s): %s",
                 listing.category_id, exc)
        return 0
    added = _merge_filled_specifics(listing, filled, aspects)
    log.info("specifics coverage: cat=%s blanks=%d added=%d",
             listing.category_id, len(blanks), added)
    return added


# Aspect names that mean "who made this". A wrong maker is worse than a blank
# one, so these only get filled by the double-layer check below.
_MAKER_ASPECT_NAMES = {"brand", "maker", "manufacturer"}
# Placeholder values that mean the maker is effectively unknown.
_GENERIC_MAKERS = {"", "unbranded", "unknown", "generic", "n/a", "none",
                   "no brand", "handmade", "does not apply",
                   # ...and the ways a first pass says "I could not read
                   # the signature". Each of these in brand used to count
                   # as an artist, so the art lookup stood down over a
                   # print whose title said "Artist Proof" -- "unknown
                   # artist".split()[-1] is in that title.
                   "unknown artist", "artist unknown", "unsigned",
                   "not signed", "anonymous", "unattributed",
                   "unidentified", "unknown maker"}


# Words that ride along with a brand on a tag without being part of it, so
# "Scotch & Soda Amsterdam" and "Scotch and Soda" are recognised as one answer
# rather than two — a disagreement worth a verify call and a rewritten brand
# has to be a real one.
_MAKER_NOISE = {"the", "co", "company", "inc", "ltd", "llc", "gmbh", "bv",
                "sa", "srl", "brand", "brands", "clothing", "apparel",
                "collection", "couture", "amsterdam", "paris", "london",
                "milano", "new", "york", "usa", "official"}


def _maker_key(name: str) -> str:
    """A maker name reduced to what identifies it: case, punctuation, "&"/"and"
    and the place and legal-form words that trail a brand on its own tag all
    folded away."""
    text = (name or "").lower().replace("&", " and ")
    text = re.sub(r"[\u2018\u2019']", "", text)      # Levi's == Levis
    text = re.sub(r"[^a-z0-9]+", " ", text)
    words = [w for w in text.split() if w not in _MAKER_NOISE]
    return " ".join(words or text.split())


def _same_maker(a: str, b: str) -> bool:
    """Whether two maker names are the same answer. One containing the other
    counts — a tag read as "Scotch & Soda" and a draft saying "Scotch & Soda
    Amsterdam Couture" are not a disagreement about who made the shirt."""
    ka, kb = _maker_key(a), _maker_key(b)
    if not ka or not kb:
        return False
    return ka == kb or ka.startswith(kb) or kb.startswith(ka)


def _retitle_for_brand(listing: Listing, maker: str) -> None:
    """Carry a corrected brand into the title and the Brand specific.

    Fixing `listing.brand` alone would leave the draft contradicting itself in
    the two places a buyer and eBay's search actually read: a title still
    leading with the wrong maker (the title rule puts it in the first, most
    heavily weighted position) and a Brand item specific still filtering the
    listing under it.

    The title is edited only where the old brand LITERALLY appears in it —
    never rebuilt, never prepended to. A title that does not name the old
    brand is one this function cannot edit without inventing word order, so it
    says so in missing_info and leaves the seller's text alone.
    """
    was = (listing.brand or "").strip()
    title = listing.title or ""
    if was and was.lower() in title.lower():
        pattern = re.compile(re.escape(was), re.IGNORECASE)
        # A function, not the string: the brand is the AI's text, and as a
        # replacement TEMPLATE a backslash in it raised re.error ("bad
        # escape") inside a pass documented never to raise.
        listing.title = pattern.sub(lambda _m: maker, title,
                                    count=1)[:TITLE_MAX_CHARS]
    else:
        listing.missing_info = [*(listing.missing_info or []),
                                f"Check the title — the tag reads {maker}, "
                                f"not {was or 'the brand first drafted'}."]
    for spec in listing.item_specifics:
        if spec.name.strip().lower() in _MAKER_ASPECT_NAMES \
                and (spec.value or "").strip() \
                and not _same_maker(spec.value, maker) \
                and (spec.confidence or "").strip():   # never the seller's own
            spec.value = maker
            spec.confidence = "medium"


def _maker_targets(listing: Listing) -> tuple[bool, list[str]]:
    """(brand is effectively blank, maker-ish aspects still unfilled) — the
    two things the maker hunt exists to fill. Both empty = skip the hunt."""
    brand_missing = (listing.brand or "").strip().lower() in _GENERIC_MAKERS
    have = {s.name.strip().lower() for s in listing.item_specifics if s.value.strip()}
    unfilled: list[str] = []
    try:
        if listing.category_id and config.taxonomy_ready():
            for a in taxonomy.item_aspects(listing.category_id).get("aspects", []):
                name = (a.get("name") or "").strip()
                if name.lower() in _MAKER_ASPECT_NAMES and name.lower() not in have:
                    unfilled.append(name)
    except Exception:  # noqa: BLE001 - aspects are optional context here
        pass
    return brand_missing, unfilled


def _apply_maker(listing: Listing, found: dict, brand_missing: bool,
                 unfilled: list[str]) -> None:
    """Write a verifier-confirmed maker onto the listing."""
    maker = found["maker"]
    if brand_missing:
        listing.brand = maker
    for name in unfilled:
        listing.item_specifics.append(ItemSpecific(name=name, value=maker))
    # The maker is settled now — drop stale "verify the brand" style nags.
    listing.missing_info = [m for m in listing.missing_info
                            if not any(w in m.lower()
                                       for w in ("brand", "maker", "manufacturer"))]
    log.info("maker id: '%s' confirmed (%s) — evidence: %s",
             maker, found.get("confidence"), (found.get("evidence") or "")[:120])


def _pair_aspects(listing: Listing, aspects: list[dict]) -> None:
    """Make the specifics eBay pairs with each other agree. Never raises —
    the draft is worth more than the tidy-up."""
    try:
        for name, was, now in taxonomy.fit_paired_aspects(listing, aspects):
            log.info("aspect pairing: %s %s -> %s (cat=%s)",
                     name, was or "(blank)", now, listing.category_id)
    except Exception as exc:  # noqa: BLE001 - a convenience, never a blocker
        log.info("aspect pairing skipped (cat=%s): %s", listing.category_id, exc)


def _enrich_listing_v2(listing: Listing, image_paths: list, tags: list,
                       progress=None) -> Optional[int]:
    """The enrichment: ONE consolidated vision call fills the category's
    item specifics AND hunts the maker, with zoomed crops of the tags the
    identify pass located passed inline as ground truth (no separate locate or
    transcribe round-trips). The adversarial maker verify still runs as its
    own call, but only when a candidate actually emerged. Returns how many
    specifics were added, or None when enrichment didn't run. NEVER raises."""
    if not (config.taxonomy_ready() and config.anthropic_ready()):
        return None
    if not listing.category_id:
        return None
    try:
        paths = [p for p in image_paths if p.is_file()]
        aspects = taxonomy.item_aspects(listing.category_id).get("aspects", [])
        if not aspects or not paths:
            return None
        crops = claude_ai.tag_crops(paths, tags) if tags else []
        brand_missing, unfilled = _maker_targets(listing)
        if progress:
            progress("specifics")
        # Ask for the maker whenever there is a zoomed tag in the call, not
        # only when the brand came back blank. The identify pass reads a neck
        # label or a hang tag at whole-photo resolution, where a brand is a
        # smudge it half-recognises; these crops are that same label at
        # readable size. A brand it guessed wrong was previously unreachable
        # for the rest of the run — nothing downstream ever looked at Brand
        # again once it held anything at all — and it rides the SAME call, so
        # a second reading of the one field the buyer searches on costs
        # nothing but the tail of a prompt.
        # A Beanie Baby's title is finished with facts eBay has no aspect for,
        # and these crops are where its tags are big enough to read. Asked of
        # this pass alone: the coverage pass below fills blanks by inference,
        # and a tag generation must never be inferred.
        filled, candidate = claude_ai.fill_aspects_combined(
            paths, listing, beanie.with_title_aspects(listing, aspects),
            tag_crop_blocks=crops,
            want_maker=brand_missing or bool(unfilled) or bool(crops))
    except Exception as exc:  # noqa: BLE001 - enrichment is optional
        log.info("specifics enrich skipped (cat=%s): %s", listing.category_id, exc)
        return None
    added = _merge_filled_specifics(listing, filled, aspects)
    if added:
        log.info("specifics enrich: cat=%s added=%d", listing.category_id, added)
    # The blanks the pass above left behind get their own, narrower ask —
    # without it a listing goes live missing the specifics eBay's own
    # suggester offers the seller on the very next screen.
    added += _cover_remaining_specifics(listing, paths, aspects)
    # eBay pairs some aspects with others — a Size Type has to be one it
    # publishes beside the Size on the tag. Done here, on the draft, so the
    # seller reads the answer in the editor and can still change it; the
    # publish path applies the same rule again for drafts made before this.
    _pair_aspects(listing, aspects)
    if candidate:
        # Re-check what's still missing AFTER the merge — "Brand" is itself an
        # aspect, so the fill above may have just answered it, and the verify
        # call (and a duplicate Brand entry) would be wasted.
        brand_missing, unfilled = _maker_targets(listing)
        # A brand already on the draft that the tag pass read DIFFERENTLY is
        # the third thing worth a verify. Not a rewording — _same_maker folds
        # away "&"/"and", "Amsterdam", "Co" — an actually different maker.
        # Whichever of the two is wrong, it is wrong in the field eBay's
        # search weights most heavily, and until now the first guess simply
        # stood.
        disputed = (not brand_missing
                    and not _same_maker(candidate["maker"], listing.brand))
        if brand_missing or unfilled or disputed:
            if progress:
                progress("maker")
            try:
                found = claude_ai.verify_maker(
                    paths, listing, candidate["maker"],
                    candidate.get("evidence", ""))
            except Exception as exc:  # noqa: BLE001 - maker is best-effort
                log.info("maker verify skipped: %s", exc)
                found = None
            if found:
                if brand_missing or unfilled:
                    _apply_maker(listing, found, brand_missing, unfilled)
                # Overwriting a brand the draft already had is a bigger claim
                # than filling a blank one, so it takes the stronger verdict:
                # the adversarial layer confirming at HIGH confidence, having
                # re-derived the maker from the photos itself. Medium is
                # enough to fill a blank and not enough to overrule — and a
                # medium verdict on a DISPUTE must not reach _apply_maker at
                # all, whose parting act is to drop "confirm the brand" notes:
                # silencing that nag while leaving the disputed brand in place
                # is the one outcome worse than either name.
                elif disputed and found.get("confidence") == "high":
                    log.info("maker id: brand '%s' -> '%s' (tag reading "
                             "confirmed high) — evidence: %s", listing.brand,
                             found["maker"], (found.get("evidence") or "")[:120])
                    # Before the assignment, not after: the title is edited by
                    # finding the OLD brand in it.
                    _retitle_for_brand(listing, found["maker"])
                    listing.brand = found["maker"]
    return added


def _specifics_were_filled(added: Optional[int]) -> bool:
    """Whether the server-side enrichment actually put specifics on the draft.

    This is the editor's cue to stand its own autofill fallback down, so the
    same vision passes don't run twice seconds apart and charge the seller for
    both. It is emphatically NOT "did the enrichment run": `added` is None when
    it never ran and 0 when it ran and filled nothing — the vision pass came
    back empty, or every value it proposed was dropped as illegal for its
    aspect. Reporting that empty pass as "filled" stood the fallback down too,
    and left the seller with every required specific blank and nothing on
    either side going back for them.
    """
    return bool(added)


def _enrich_listing(listing: Listing, image_paths: list, tags: list = None,
                    progress=None) -> Optional[int]:
    """Post-identify enrichment: the category's item specifics and the maker,
    in one consolidated vision call (see _enrich_listing_v2). It runs
    server-side during identify, single and bulk, so a draft comes SEO-ready
    rather than carrying only the first vision pass's generic specifics.
    `progress(phase)` (optional) reports stage names for job heartbeats.
    Returns specifics added, or None when enrichment didn't run.

    Stamps `listing.enriched_at` whenever the chain actually RAN — including
    the run that added nothing, which is the one that matters. "The AI has
    read this listing's photos against eBay's aspect list for its category"
    is a fact about the listing, and the dashboard needs it to stop offering
    a fill that has already happened. A run that never happened (no category,
    no photos, no taxonomy — `added is None`) leaves it alone, because that
    listing still has the fill ahead of it.
    """
    added = _enrich_listing_v2(listing, image_paths, tags or [],
                               progress=progress)
    if added is not None:
        listing.enriched_at = datetime.now(timezone.utc).isoformat(
            timespec="seconds")
    return added


def _photo_path(session_id: str, name: str, *,
                create: bool = True) -> Optional[Path]:
    """Where the optimized photo `name` of this session lives, or None when
    `name` would reach outside the session's photo folder ("../../etc/passwd").

    The name is a path segment the caller controls, so every route that takes
    one resolves it through here rather than joining it onto a directory.
    `create=False` is for a read that must never write to the volume (the
    public /media route, the studio's loads): it looks the folder up without
    making it, where storage.optimized_dir would."""
    folder = (storage.optimized_dir(session_id) if create
              else storage.optimized_path(session_id))
    opt_dir = folder.resolve()
    path = (opt_dir / name).resolve()
    return path if opt_dir in path.parents else None


def _ensure_local(session_id: str, name: str, path: Path) -> bool:
    """Make sure the optimized photo exists on the volume, pulling it back from
    R2 if the reclaim pass already freed the local copy.

    Viewing a photo survives the local copy being gone — /media just redirects
    to the bucket — but every edit (crop, rotate, straighten) opens the file on
    disk, so those started 404ing with "that photo isn't on the server anymore"
    on listings that were merely a little old. The bytes still exist; fetch
    them back instead of telling the user to re-upload."""
    if path.is_file():
        return True
    if not objstore.enabled():
        return False
    if objstore.restore(objstore.key_for(session_id, name), path):
        log.info("rehydrate: pulled %s/%s back from R2", session_id, name)
        return True
    return False


# What a fill says when a listing genuinely has no photo left to read — every
# copy the app can reach is gone (see _photos_for_fill, which looks in all
# three places before anyone is allowed to say this). It replaces "This
# listing's photos aren't on the server anymore", which was a sentence about
# our infrastructure: it told the seller where the file wasn't, said nothing
# about what to do, and was usually not even true.
_NO_PHOTOS = ("No photos left on this listing for the AI to read — "
              "add one and it'll fill in the rest.")


def _photos_for_fill(session_id: str, listing: Listing,
                     rec: Optional[dict] = None) -> list[Path]:
    """The photo files an AI fill reads — brought BACK to the volume when all
    that happened to them is that the volume let them go.

    Every fill path used to build this list with a bare `is_file()` filter and
    stop there. That is the wrong question once R2 is configured: the reclaim
    pass verifies a photo is in the bucket and then unlinks the local copy (see
    _offload_to_r2), so any listing older than the offload TTL has an empty
    optimized/ dir and photos that are perfectly safe. Every one of them
    answered "This listing's photos aren't on the server anymore" — nineteen at
    a time under one press of "Finish all", each naming a repair (re-upload
    them) that would not have helped, and that on an imported listing was not
    even the seller's to make. The bytes were never gone. Viewing those same
    photos worked the whole time, because /media has always fallen back to the
    bucket; only the readers that open the file on disk — the edits, and these
    fills — mistook an offload for a loss.

    Three sources, cheapest first:
      * the volume, when it still holds the file;
      * R2, for a copy the reclaim pass freed (_ensure_local);
      * eBay, for an imported listing whose local copies went and whose push to
        the bucket is best-effort and may never have landed — the same download
        `_adopt_imported_images` does, asked again because the names it trusts
        are on the record while the files behind them are not.

    Genuinely empty only when all three are, which is what makes the sentence
    the callers fall back to true when they do have to say it.
    """
    opt_dir = storage.optimized_dir(session_id)
    # Only names that stay inside this session's folder. Listing's validator
    # already drops the rest; this is the second lock on a door that sends
    # file bytes to a third party, for a caller holding a Listing built some
    # other way.
    names = [n for n in (list(listing.images) or storage.list_optimized(session_id))
             if _photo_path(session_id, n, create=False) is not None]
    # The volume alone first, for EVERY name, before anything reaches for the
    # network. A listing the reclaim pass has not touched answers here, which
    # is almost all of them and is what the old filter did; and a listing
    # holding even one photo locally has something the AI can read, so paying
    # a round trip for its siblings would buy nothing. Only a listing with
    # nothing at all on disk is worth asking the bucket about.
    paths = [opt_dir / n for n in names if (opt_dir / n).is_file()]
    if paths:
        return paths
    paths = [opt_dir / n for n in names
             if _ensure_local(session_id, n, opt_dir / n)]
    if paths:
        return paths
    # Only now, on the give-up path, is the stored record worth a lookup. A
    # caller holding one passes it; the routes do not, and reading it eagerly
    # would put a database round trip in front of every fill to answer a
    # question almost none of them reach.
    if rec is None:
        rec = db.get_listing_best_effort(session_id)
    src = (rec or {}).get("listing") or {}
    source = (listing.source or "").strip() or src.get("source") or ""
    urls = list(listing.image_urls) or src.get("image_urls") or []
    if source != "ebay" or not urls:
        return paths
    # Re-download, and say so: a listing arriving here has lost both copies the
    # app controls, and that is worth seeing in the log of an app whose whole
    # job is holding photos.
    log.info("rehydrate: re-importing %s's photos from eBay (%d url(s))",
             session_id, len(urls))
    redone = image_import.import_listing_images(session_id, list(urls))
    if not redone:
        return paths
    # Straight back to the bucket, or the next offload pass frees a local copy
    # it never uploaded and the download repeats on every fill.
    deps.in_background(objstore.upload_optimized, session_id, opt_dir, redone,
                       what="re-imported photo R2 push")
    # Onto the listing being filled, for the same reason adoption writes them:
    # the save at the end of the fill would otherwise put the stale names back.
    listing.images = redone
    return [opt_dir / n for n in redone if (opt_dir / n).is_file()]


def _purge_session_images(session_id: str) -> None:
    """Delete a session's photos (local disk + R2). RAISES if it could not.

    For ERASURE — the deletion queue and the eBay account-deletion purge. Both
    decide whether an obligation is finished from whether this returns:
    `db.finish_media_purge` drops the debt the moment a purge raises nothing,
    and its docstring says so. This used to catch everything, and
    `objstore.delete_prefix` under it answered `0` for an unreachable bucket,
    so an erasure that never happened was recorded as done and the photos
    stayed in R2 for ever with the account that owned them already gone.

    One function was serving two callers with opposite needs. Cleanup after a
    merge, a delete or a sale wants the tolerant twin below: there a failed
    tidy-up must not fail the seller's request, and the sweep will find the
    objects later anyway.

    The R2 side deletes by PREFIX, not by walking the local directory. The
    reclaim pass offloads photos to the bucket and unlinks the local copies
    (see _offload_to_r2), so for any listing older than the offload TTL the
    local dir is empty and a name-by-name delete removed nothing at all.
    """
    # Unconditionally, NOT behind `objstore.enabled()`. That guard was the
    # same conflation the function it guards was written to end: `enabled()`
    # is false both when no bucket is configured and when a configured one is
    # latched off after a failed init, and skipping the call in the second
    # case returns cleanly from a purge that never looked at the bucket —
    # which is exactly how the debt gets dropped on photos that are still
    # there. delete_prefix_strict answers 0 for the no-bucket case itself and
    # raises for the unreachable one, so the decision belongs to it alone.
    objstore.delete_prefix_strict(objstore.session_prefix(session_id))
    d = storage.session_dir(session_id)
    if d.exists():
        # ignore_errors is deliberate and is NOT the swallow above: the
        # bucket is the authority on what a session still has stored, and a
        # local copy that will not unlink is disk to reclaim, not an erasure
        # obligation -- the object it mirrors is already gone.
        shutil.rmtree(d, ignore_errors=True)


def _purge_session_images_best_effort(session_id: str) -> None:
    """The same cleanup, for callers where failing it would cost more than
    leaving the photos: after a merge, a delete, a bulk delete, or a sale.

    None of those is an erasure promise. The listing's own row is going or
    gone, the photos are reclaimable storage rather than something owed, and
    the orphan sweep reaches them later. Failing the seller's merge over a
    bucket that blinked would be the worse trade.
    """
    try:
        _purge_session_images(session_id)
    except Exception as exc:  # noqa: BLE001 - cleanup must not fail the request
        log.warning("cleanup: image purge failed for %s: %s", session_id, exc)


def _finish_pending_deletions(force: bool = False) -> dict:
    """Carry out erasures an earlier run promised and did not finish.

    Both halves — a seller's deleted photos and an acknowledged eBay
    account-deletion notice — record what is owed BEFORE doing the work, so
    that a crash in between is recoverable. Nothing was reading those records
    back. This is what reads them.

    An erasure that failed waits before its next try. `force` skips the wait
    for every row: boot (a deploy is often the fix they were waiting for) and
    the operator's "run now" both mean "try everything".
    """
    if force:
        deletion_queue.make_everything_due()
    return deletion_queue.run_pending(purge_media=_purge_session_images)


def _settle_owed_refunds() -> int:
    """Pay back refunds an earlier attempt could not commit.

    A refund that failed because the database was unreachable used to vanish:
    the seller was charged, the AI failed, and nothing recorded the debt. The
    record lives on the volume (see services/owed_refunds for why not the
    database), and this is what drains it.
    """
    return owed_refunds.settle()


# --- auth ------------------------------------------------------------------
#
# Sign up, sign in, sign out: routers/auth.py, included where the routes
# were defined so they keep their place in the route order.

app.include_router(auth_routes.router)
app.include_router(connect_routes.router)


# --- AI tokens (monetization) ----------------------------------------------

@app.get("/api/tokens")
def tokens_status(request: Request) -> dict:
    """Balance, feature costs, packs, and the next free reset — everything the
    balance chip and the buy dialog render. Anonymous callers get the catalog
    without a balance.

    A store build of the app gets no packs and no payment method unless the
    owner has named its platform (config.NATIVE_TOKEN_SALES): an approved
    binary shows whatever this lists, so the server, not the binary, is what
    keeps prices away from a build that must not sell. The website's answer
    is unchanged."""
    may_buy = tokens.may_sell_to(request.headers.get("origin", ""))
    return tokens.status(deps.uid(request), may_buy=may_buy)


@app.get("/api/tokens/history")
def tokens_history(request: Request) -> dict:
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Log in to see your token history.")
    return {"entries": db.token_history(uid)}


@app.post("/api/tokens/checkout")
def tokens_checkout(request: Request, payload: dict) -> dict:
    """Start a Stripe Checkout for a token pack; returns the payment URL."""
    # Before anything else, the app shell's answer: a build that must not
    # sell is refused whatever billing says, so not even "billing isn't
    # enabled" reaches it. Only a stale catalog or a hand-made request gets
    # here -- the catalog this build was served had no packs in it.
    if not tokens.may_sell_to(request.headers.get("origin", "")):
        return JSONResponse(status_code=403, content={
            "code": "purchase_unavailable",
            "detail": "That isn't available in the app."})
    if not tokens.enabled():
        raise HTTPException(400, "Token billing isn't enabled on this server.")
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Log in to buy tokens.")
    pack_id = str(payload.get("pack_id", "")).strip()
    try:
        url = tokens.create_checkout(uid, pack_id, _base_url(request))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - stripe/network problem
        # Never Stripe's own words. They are written for whoever integrated
        # the API, not for the person buying: "No such price: price_1ABC",
        # "Invalid API Key provided: sk_live_51H4x***". The last of those puts
        # a fragment of a live secret in a toast, on the screen where someone
        # is trying to give us money.
        reference = deps.support_reference()
        log.warning("tokens: checkout failed for %s [%s]: %s",
                    uid, reference, exc)
        # The reference goes IN the sentence rather than beside it: the
        # client reads `detail` as a string (lib/api.js), so a structured body
        # here renders as "[object Object]" in the toast.
        #
        # "you have not been charged" is a fact, not a reassurance: creating a
        # Checkout Session moves no money. It is also the one thing the log
        # cannot tell them and the thing they will actually be wondering.
        raise HTTPException(502, (
            "We couldn't start your purchase just now, and you have not been "
            "charged. Try again in a moment — if it keeps happening, quote "
            f"{reference} to support.")) from exc
    return {"url": url}


@app.get("/api/tokens/confirm")
def tokens_confirm(request: Request, session_id: str = "") -> dict:
    """Post-redirect fallback credit: verifies the Checkout session with
    Stripe and credits idempotently (the webhook may have won the race)."""
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Log in to confirm your purchase.")
    try:
        res = tokens.confirm_checkout(uid, session_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        reference = deps.support_reference()
        log.warning("tokens: confirm failed for %s [%s]: %s",
                    uid, reference, exc)
        # The opposite reassurance from checkout above: here the money may
        # already have moved, so the honest thing to say is that the tokens
        # are still coming. They are — the Stripe webhook credits the same
        # session idempotently, and this route is only the redirect fallback.
        raise HTTPException(502, (
            "We couldn't confirm your purchase just now. If the payment went "
            "through, your tokens will be credited automatically — quote "
            f"{reference} to support if they don't appear shortly.")) from exc
    res["balance"] = tokens.status(uid)
    return res


@app.post("/api/tokens/webhook")
async def tokens_webhook(request: Request) -> dict:
    """Stripe webhook (checkout.session.completed). Signature-verified against
    the raw body; a DB outage returns 503 so Stripe retries the delivery."""
    payload = await request.body()
    try:
        # handle_webhook verifies the signature and then writes the credit
        # through db.token_credit - a synchronous SELECT ... FOR UPDATE +
        # INSERT + COMMIT against Neon. Called directly it blocks the event
        # loop for the whole round trip, stalling every other request on this
        # single-machine app, the liveness check included. Stripe delivers
        # these unattended and retries on 5xx, so nobody is watching when it
        # happens.
        return await run_in_threadpool(
            tokens.handle_webhook, payload,
            request.headers.get("Stripe-Signature", ""))
    except PermissionError as exc:
        raise HTTPException(400, "Invalid signature") from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(503, "Temporarily unavailable — retry") from exc

@app.get("/api/account/summary")
def account_summary(request: Request) -> dict:
    """What deleting this account would destroy — shown in the confirm dialog
    so nobody deletes blind. Counting live listings separately matters: those
    stay up on eBay after deletion, and a seller must know that before they
    lose the tools to manage them.

    `counted` says whether the numbers can be trusted. Silently showing "0
    live listings" would suppress exactly the warning this endpoint exists to
    give, so an unreachable database is reported as unknown, not as zero --
    both when db_status says it is down and when the read itself fails.
    """
    from .services import workload

    user = deps.signed_in_user(request)
    counted = db.db_status().get("connected", False)
    # Counted in SQL, not measured off a page. These used to be
    # `len(db.list_listings(limit=LIST_CAP))` and a Python sum over the same
    # rows, which fetched every listing's whole JSON blob across a
    # cross-region link to produce two integers -- and told a seller with more
    # records than the cap that they were about to erase fewer than they have,
    # live ones included. No cap fixes that; a count either counts or it is a
    # floor with nothing saying so.
    total = live = 0
    try:
        if counted:
            total = db.count_listings(user["id"])
            live = db.count_listings(user["id"], statuses=("published", "live"))
    except errors.StorageUnavailable:
        # db_status said connected and the read still failed. The endpoint's
        # own contract answers that: unknown, not zero. Zero here would
        # suppress the "these stay live on eBay after you delete" warning the
        # dialog exists to give.
        total, live, counted = 0, 0, False
    return {
        "email": user.get("email", ""),
        "counted": counted,
        "listings": total,
        "live_listings": live,
        "ebay_connected": bool((db.get_ebay_account(user["id"]) or {}).get("refresh_token")),
        # What the account keeps against its limits (listings, videos), or
        # null when it could not be counted -- unknown, never zero.
        "storage": workload.account_usage(user["id"]) if counted else None,
    }


@app.post("/api/account/delete")
def account_delete(request: Request, response: Response, payload: dict) -> dict:
    """Permanently delete the signed-in account and everything keyed to it.

    Deliberately a POST (not DELETE): some mobile webviews and corporate
    proxies drop DELETE bodies, and this one carries the password.

    Deleting means deleting — the account row, the eBay connection (our stored
    refresh token goes with it), every listing, and every photo on disk and in
    R2. What we cannot delete is anything on eBay's side: listings published
    there stay live under the seller's own eBay account, and the authorization
    grant is theirs to revoke in eBay's settings. Both facts are stated in the
    confirm dialog and the privacy policy rather than quietly assumed.
    """
    user = deps.signed_in_user(request)
    uid = user["id"]

    # Password-guessing here is the same attack as on /login, with a worse
    # payoff for the victim — throttle it the same way.
    deps.rate_limit_auth(request, "account-delete")
    # ...and per ACCOUNT, as login is: the per-address limit alone is no limit
    # to a caller holding a stolen session and a pool of addresses.
    deps.refuse_if_account_resting("account-delete", uid)

    # Re-authenticate: a leaked session token must not be enough to erase an
    # account. (A password is always set — signup is the only way in.)
    password = str(payload.get("password", ""))
    stored = db.get_password_hash(uid)
    if not stored:
        raise HTTPException(
            503, "Account service is temporarily unavailable. Please try again shortly.")
    if not auth.verify_password(password, stored):
        deps.note_account_failure("account-delete", uid)
        raise HTTPException(401, "That password doesn't match. Try again.")

    listing_ids = db.delete_user(uid)
    if listing_ids is None:
        raise HTTPException(
            503, "Couldn't delete your account just now — nothing was changed. "
                 "Please try again in a moment.")

    # What the volume holds about the account outside the database: its job
    # records (a running one is stopped) and refunds no ledger can pay now.
    # Both are local and quick, and neither raises.
    jobstore.forget_user(uid)
    owed_refunds.forget_user(uid)

    # Photos last, and only after the rows are really gone: one background
    # sweep for the whole account (a thread per listing would spawn thousands
    # on a synced store and exhaust the 1GB machine), so a slow R2 delete never
    # holds the response or fails a deletion that already happened.
    #
    # It drains the whole queue rather than just this account's listings, and
    # that is deliberate. delete_user recorded these listings as owed inside
    # its own transaction, so they are in the queue either way; running the
    # queue is what CLEARS them, and picking up anything an earlier run left
    # behind costs nothing here. If this thread dies part-way, the rows it did
    # not reach are still owed and the next pass finds them — which is the
    # whole difference from what this used to be.
    deps.in_background(_finish_pending_deletions, what="account-delete cleanup")

    auth.clear_session_cookie(response)
    log.info("account deleted: user=%s listings=%d", uid, len(listing_ids))
    return {"ok": True, "deleted_listings": len(listing_ids)}

# --- eBay connect (Sign in with eBay) --------------------------------------

# The token cache, per-user creds bundle, promotion helpers and the whole
# publish pipeline moved to marketplaces/ebay_provider.py; these same-named
# wrappers keep every existing /api/ebay/* route below unchanged.


EBAY_NONCE_COOKIE = "ebay_oauth_nonce"
# How a flow that started in the shell goes home: "app" (installed builds,
# whose connect runs in the app's own webview) or "link" (the system browser
# and the app's URL scheme). Absent for the website.
NATIVE_RETURN_COOKIE = "thryft_oauth_return"
RETURN_ORIGIN_COOKIE = "thryft_oauth_origin"  # the app origin the flow started on


@app.post("/api/auth/connect-ticket")
def connect_ticket(request: Request) -> dict:
    """A 60-second single-purpose credential for starting an OAuth connect
    flow from the native shell, where the connect NAVIGATION can carry
    neither the Bearer header nor the cross-origin session cookie. Scoped so
    a leaked URL is useless for anything but opening a connect screen.

    `return_by_link` says this server understands `return=link` on the
    connect routes (see _finish_connect): an app that finds it missing is
    talking to a server that predates it, and keeps the in-webview flow."""
    uid = deps.signed_in_uid(request)
    return {"ticket": auth.make_ticket(uid, "connect"), "return_by_link": True}


# --- the confirmation a ticket-started connect stops at ----------------------
#
# A ticket names the account that MINTED it, and anyone signed in can mint
# one. So a link carrying an attacker's ticket, opened in a browser that is
# not signed in here, used to go straight to eBay's consent screen -- and if
# the person holding it approved, their eBay store was attached to the
# ATTACKER's Thryft account, who could then list, revise and end items on it.
# The nonce cookie the callback checks does not help: it is set in the
# victim's browser, so it matches. A session never reaches this page (it can
# only name its own account), and the native shell, the second-hostname hop
# and that attack all arrive with a ticket alone, so it is the ticket path
# that stops here and says WHICH account the store is about to join.
#
# The page's "Continue" link carries a 10-minute confirm token whose purpose
# embeds a random nonce, and the page sets that nonce in a SameSite=Strict
# cookie. Anyone can mint a confirm token for their own account, but the
# link only works from a browser holding the matching cookie, and a Strict
# cookie is never sent on a navigation another site starts -- so the page
# cannot be skipped by linking past it.
CONNECT_CONFIRM_COOKIE = "thryft_connect_confirm"
CONNECT_CONFIRM_TTL = 600


def _connect_identity(request: Request, ticket: str,
                      confirm: str) -> tuple[Optional[str], str]:
    """(uid, how) for a connect request.

    `how` is "confirmed" (the confirm page's own Continue link), "ticket" (a
    ticket this browser's session does not already vouch for), "session", or
    "" when nothing named anyone. uid is None when what was offered did not
    verify.

    The account a flow is FOR is the one the app (or the second-hostname hop)
    named, so a ticket outranks whatever session this browser holds. On
    Android a Custom Tab shares Chrome's cookies, so the browser a connect
    opens in may well be signed in to the website as somebody else; that
    session used to win silently, attaching the store to the wrong account.
    A session now only skips the confirm page when it names the ticket's own
    account. Nor does it stand in for a ticket that failed to verify: that
    ticket named somebody, and the seller is told it has expired rather than
    connected to whoever this browser happens to be signed in as.
    """
    if confirm:
        nonce = request.cookies.get(CONNECT_CONFIRM_COOKIE, "")
        if not nonce:
            return None, "confirmed"
        return auth.verify_ticket(confirm, f"connect-confirm:{nonce}"), "confirmed"
    if ticket:
        named = auth.verify_ticket(ticket, "connect")
        if named and named == deps.uid(request):
            return named, "session"
        return named, "ticket"
    uid = deps.uid(request)
    return (uid, "session") if uid else (None, "")


def _connect_account_live(uid: str) -> bool:
    """Whether `uid` is an account a marketplace account may join: it exists
    and is not disabled. A ticket or a signed state outlives neither -- and
    ebay_accounts.user_id has no foreign key, so a connect for an id that is
    not a user would otherwise write a row for nobody. Raises
    StorageUnavailable when the lookup could not run."""
    user = db.get_user_by_id(uid)
    return bool(user) and not user.get("disabled_at")


def _ebay_store_held_elsewhere(uid: str, ebay_user_id: str) -> bool:
    """With EBAY_ONE_LOGIN_PER_STORE on: is this eBay account (by eBay's
    immutable user id) already connected to a Thryft Shop login other than
    `uid`? Never, with the switch off (today's behaviour), and never for an
    identity eBay would not tell us: there is nothing to compare. Raises
    StorageUnavailable when the lookup could not run, so the connect saves
    nothing rather than letting through the one it was asked to stop.

    Connected means what it means everywhere else in the app: the link is
    live. Disconnecting blanks the token but keeps the eBay user id on the
    row, so that reconnecting the same store restores its preferences; a
    login that has let the store go does not still hold it."""
    ebay_user_id = (ebay_user_id or "").strip()
    if not config.EBAY_ONE_LOGIN_PER_STORE or not ebay_user_id:
        return False
    holders = db.find_users_by_ebay_user_id(ebay_user_id)
    if holders is db.UNAVAILABLE:
        raise db.StorageUnavailable("could not look up who holds this eBay account")
    return any(holder != uid
               and (db.get_ebay_account(holder) or {}).get("refresh_token")
               for holder in holders)


def _browser_account(request: Request) -> Optional[dict]:
    """The Thryft account this browser is signed in to here, if any. Only
    ever used to SAY something (that it differs from the flow's account), so
    a lookup that cannot run is treated as no session."""
    try:
        return auth.current_user(request)
    except db.StorageUnavailable:
        return None


def _masked_email(email: str) -> str:
    """Enough of an address for its owner to recognise, and for someone else
    to see it is not theirs, without handing the whole thing to whoever holds
    the link."""
    local, _, domain = (email or "").strip().partition("@")
    if not local or not domain:
        return ""
    shown = local[:2] if len(local) > 3 else local[:1]
    return f"{shown}•••@{domain}"


def _connect_page(title: str, body: str, actions: str,
                  status: int = 200) -> HTMLResponse:
    """A bare page in the flow's own browser tab. No script: the app-wide CSP
    and frame headers apply as they are, so it cannot be framed and clicked
    through from another site."""
    resp = HTMLResponse(f"""<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html_lib.escape(title)} · Thryft Shop</title></head>
<body style="font-family:-apple-system,system-ui,sans-serif;margin:0;padding:24px;display:grid;place-items:center;min-height:85vh;background:#f8fafc;color:#0f172a">
<main style="max-width:420px;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:24px">
<h1 style="font-size:20px;margin:0 0 12px">{html_lib.escape(title)}</h1>
{body}
<p style="margin:20px 0 0;display:flex;gap:12px;flex-wrap:wrap">{actions}</p>
</main></body></html>""", status_code=status)
    # The URL carries a credential; never let a cache or a back button keep it.
    resp.headers["Cache-Control"] = "no-store"
    return resp


def _confirm_connect_page(request: Request, uid: str, label: str, path: str,
                          native: str, return_to: str) -> HTMLResponse:
    """Ask before a ticket-started flow goes on to the marketplace, naming the
    Thryft account the marketplace account is about to be attached to -- and,
    when this browser is signed in here as somebody else, saying so."""
    user = db.get_user_by_id(uid)
    if not user or user.get("disabled_at"):
        # A ticket outlives the account it names. There is nobody for the
        # marketplace account to join, so there is nothing to confirm.
        log.warning("connect: ticket for an account that is gone or disabled")
        return _connect_unavailable(request, label, native, return_to)
    who = _masked_email(user.get("email") or "")
    nonce = secrets.token_urlsafe(24)
    params = {"confirm": auth.make_ticket(uid, f"connect-confirm:{nonce}",
                                          ttl_seconds=CONNECT_CONFIRM_TTL)}
    if _truthy(native):
        params["native"] = "1"
    if _connect_mode(request, native) == "link":
        params["return"] = "link"
    origin = (return_to or "").strip().rstrip("/")
    if origin and config.oauth_return_ok(origin):
        params["return_to"] = origin
    go = html_lib.escape(f"{path}?{urlencode(params)}")
    back = html_lib.escape(_connect_back(request, native, return_to))
    name = html_lib.escape(label)
    account = (f"<strong>{html_lib.escape(who)}</strong>" if who
               else "<strong>the Thryft Shop account that sent you here</strong>")
    elsewhere = ""
    browser = _browser_account(request)
    if browser and browser.get("id") != uid:
        shown = _masked_email(browser.get("email") or "")
        signed_in = (f"<strong>{html_lib.escape(shown)}</strong>" if shown
                     else "a different account")
        elsewhere = (f'\n<p style="margin:12px 0 0;line-height:1.5">This browser is signed in to Thryft Shop as {signed_in}. '
                     f"The {name} account you approve will join {account}, not that one.</p>")
    button = ("display:inline-block;padding:12px 20px;border-radius:10px;"
              "text-decoration:none;font-weight:600")
    resp = _connect_page(
        f"Connect {label} to this account?",
        f"""<p style="margin:0 0 12px;line-height:1.5">You're about to connect your {name} account to the Thryft Shop account {account}. Whoever uses that Thryft Shop account will be able to list, change and end items on the {name} account you approve.</p>
<p style="margin:0;line-height:1.5">If that isn't your account, stop here and close this page. Someone may have sent you this link to take over your {name} listings.</p>{elsewhere}""",
        f'<a href="{go}" style="{button};background:#2563eb;color:#fff">Continue to {name}</a>'
        f'<a href="{back}" style="{button};color:#334155;border:1px solid #cbd5e1">Cancel</a>')
    resp.set_cookie(CONNECT_CONFIRM_COOKIE, nonce, max_age=CONNECT_CONFIRM_TTL,
                    httponly=True, samesite="strict",
                    secure=request.url.scheme == "https")
    return resp


def _connect_mode(request: Request, native: str) -> str:
    """How a connect being STARTED will hand the seller back: "link" (the
    app, from the system browser, by its URL scheme), "app" (installed
    builds: the app's own webview, by NATIVE_APP_ORIGIN) or "" (the
    website). `return=link` is a parameter of its own because `native` was
    only ever read as a yes/no (_truthy), so a new value of it would have
    meant "no" to the server an installed build already talks to."""
    if request.query_params.get("return", "") == "link":
        return "link"
    return "app" if _truthy(native) else ""


# Capacitor's Android origin, for an installed Android build (_app_origin).
_ANDROID_APP_ORIGIN = "https://localhost"


def _app_origin(request: Request) -> str:
    """The origin an installed build's own webview is sent back to ("app"
    mode: the whole connect runs inside that webview).

    NATIVE_APP_ORIGIN is one value for two platforms, and its default is
    iOS's capacitor://localhost, which nothing on Android can open: Android
    builds were left on the callback page with the store connected and no
    way back (OA-02). The request comes from that same webview, so Android's
    own WebView (the "; wv)" its user agent carries, which Chrome and Custom
    Tabs do not) goes to Android's origin -- NATIVE_APP_ORIGIN itself when
    that is already an Android one. Everything else gets NATIVE_APP_ORIGIN,
    as before. Builds that return by link never come here."""
    origin = config.NATIVE_APP_ORIGIN
    agent = request.headers.get("user-agent", "")
    if ("Android" in agent and "; wv)" in agent
            and config.app_shell_platform(origin) != "android"):
        return _ANDROID_APP_ORIGIN
    return origin


def _connect_back_to(request: Request, mode: str, return_to: str = "") -> str:
    """Where a page in a connect's own tab sends the seller back to: the app
    by its URL scheme (no note: nothing happened that the app must be told),
    the installed app's own origin, or the website they came from."""
    if mode == "link":
        return connect_result.link()
    if mode == "app":
        return f"{_app_origin(request)}/"
    origin = (return_to or "").strip().rstrip("/")
    return f"{origin}/" if origin and config.oauth_return_ok(origin) else "/"


def _connect_back(request: Request, native: str, return_to: str = "") -> str:
    """_connect_back_to for a connect being started, from its own request."""
    return _connect_back_to(request, _connect_mode(request, native), return_to)


def _connect_stop(title: str, sentence: str, back: str,
                  status: int) -> HTMLResponse:
    """A connect that cannot go on, said on a page with a way back -- never a
    JSON body, which is all a seller would see of it in the flow's own
    browser tab, with no way out but closing it."""
    return _connect_page(
        title,
        f'<p style="margin:0;line-height:1.5">{html_lib.escape(sentence)}</p>',
        f'<a href="{html_lib.escape(back)}" style="display:inline-block;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600;background:#2563eb;color:#fff">Back to Thryft Shop</a>',
        status=status)


def _connect_confirm_refused(request: Request, label: str, native: str,
                             return_to: str = "") -> HTMLResponse:
    """A confirm link that did not come from this browser's own confirmation
    page, or came from it too long ago. Never a reason to go on to eBay."""
    return _connect_stop(
        "This link can't be used",
        "It has expired, or it was opened from somewhere other than the page "
        f"that asked you to confirm. Go back to Thryft Shop and press Connect "
        f"{label} again.",
        _connect_back(request, native, return_to), 403)


def _connect_unavailable(request: Request, label: str, native: str,
                         return_to: str = "") -> HTMLResponse:
    """A ticket or confirm link for an account that no longer exists or was
    disabled."""
    return _connect_stop(
        "This link can't be used",
        "The Thryft Shop account it was made for isn't available any more, so "
        f"there is nothing to connect {label} to.",
        _connect_back(request, native, return_to), 403)


def _connect_refused(request: Request, label: str, how: str, native: str,
                     return_to: str = "") -> HTMLResponse:
    """Nobody could be named: a ticket that expired or was mangled, or a
    browser with neither a ticket nor a session."""
    if how == "ticket":
        return _connect_stop(
            "This link has expired",
            "Connect links only work for a minute. Go back to Thryft Shop and "
            f"press Connect {label} again.",
            _connect_back(request, native, return_to), 401)
    return _connect_stop(
        "Sign in first",
        f"Sign in to Thryft Shop, then press Connect {label} again.",
        _connect_back(request, native, return_to), 401)


def _connect_not_ready(request: Request, label: str, native: str,
                       return_to: str = "") -> HTMLResponse:
    """This server has no credentials for the marketplace. Not the seller's
    to fix, and nothing they can retry; which settings are missing goes to
    the log, not to them."""
    return _connect_stop(
        f"{label} isn't available right now",
        f"Connecting {label} isn't set up on Thryft Shop at the moment, so "
        "there's nothing to retry. It will appear in Account settings when "
        "it is.",
        _connect_back(request, native, return_to), 400)


def _connect_storage_down(request: Request, label: str, native: str,
                          return_to: str = "") -> HTMLResponse:
    """The account lookup a connect starts with could not run."""
    return _connect_stop(
        "Couldn't start connecting",
        f"We couldn't check your Thryft Shop account just now, so {label} "
        "wasn't opened. Try again in a moment.",
        _connect_back(request, native, return_to), 503)


def _set_flow_cookie(resp, request: Request, name: str, value: str) -> None:
    """Set one of an OAuth flow's cookies: this browser only, ten minutes, and
    Lax so it rides the top-level redirect back from the marketplace."""
    resp.set_cookie(name, value, max_age=600, httponly=True, samesite="lax",
                    secure=request.url.scheme == "https")


def _mark_native_flow(resp, request: Request, native: str) -> None:
    """Remember how this OAuth flow goes home (_connect_mode), so the
    callback can send the seller back into the app instead of leaving them
    stranded on the website. Rides a cookie exactly like the nonce.

    A website flow clears one left behind: a Custom Tab shares Chrome's
    cookies, so an app flow abandoned at the marketplace would otherwise
    send the next website connect in that browser off to the app."""
    mode = _connect_mode(request, native)
    if mode:
        _set_flow_cookie(resp, request, NATIVE_RETURN_COOKIE, mode)
    elif request.cookies.get(NATIVE_RETURN_COOKIE):
        resp.delete_cookie(NATIVE_RETURN_COOKIE)


def _request_origin(request: Request) -> str:
    """The origin this request was addressed to, as scheme://host[:port]."""
    return f"{request.url.scheme}://{request.url.netloc}".rstrip("/")


def _offsite_connect(request: Request, uid: str, path: str, native: str):
    """Send a connect flow to the origin the marketplace will return it to.

    A marketplace callback URL names ONE origin (config.OAUTH_ORIGIN). A flow
    started anywhere else sets its CSRF nonce cookie on a host the callback
    never reaches, so it can only ever fail — and fail as "expired", which
    reads like the seller's fault. Rather than let that happen, start the flow
    on the right origin in the first place and remember where to put the seller
    back afterwards.

    The hop carries a 60-second connect ticket because the session cookie is
    host-only and will not cross. Returns None when there is nothing to do:
    OAUTH_ORIGIN unset, already on it, or an origin this app does not claim.
    """
    here = _request_origin(request)
    if not config.OAUTH_ORIGIN or here == config.OAUTH_ORIGIN:
        return None
    # Host is client-controlled — Fly forwards whatever it is handed — so an
    # unrecognised one is never worth a redirect, let alone a return trip.
    if not config.oauth_return_ok(here):
        return None
    params = {"ticket": auth.make_ticket(uid, "connect"), "return_to": here}
    if _truthy(native):
        params["native"] = "1"
    if _connect_mode(request, native) == "link":
        params["return"] = "link"
    log.info("connect: bouncing %s to the OAuth origin, returning to %s",
             path, here)
    return RedirectResponse(
        f"{config.OAUTH_ORIGIN}{path}?{urlencode(params)}")


def _mark_return_origin(resp, request: Request, return_to: str) -> None:
    """Remember which of this app's origins to hand the seller back to.

    Validated on the way IN, never on the way out: the value is only ever one
    of config.APP_ORIGINS, so the redirect _finish_connect builds from it
    cannot be pointed at someone else's site.
    """
    origin = (return_to or "").strip().rstrip("/")
    if origin and origin != _request_origin(request) and config.oauth_return_ok(origin):
        _set_flow_cookie(resp, request, RETURN_ORIGIN_COOKIE, origin)


# What the page that hands a seller back to the app says about how their
# connect ended, by the bucket of the website's landing for it
# (connect_result.outcome_of). Outcome-true: the page used to say "All done"
# whatever had happened, a refused or expired connect included.
_CONNECT_ENDINGS = {
    "connected": "Your {name} account is connected.",
    "pending": ("{name} hasn't opened Thryft Shop up to your shop yet, so "
                "nothing was connected. Cross-posting switches on as soon as "
                "they do."),
    "declined": "You didn't allow access on {name}, so nothing was connected.",
    "expired": ("This sign-in expired or was already used, so nothing was "
                "connected. Press Connect again in Thryft Shop."),
    "network": ("We couldn't reach {name} just now, so nothing was "
                "connected. Try again in a moment."),
    "storage": ("{name} said yes, but we couldn't save the connection, so "
                "nothing was connected. Try again in a moment."),
    "config": ("{name} turned down this app's own sign-in, so nothing was "
               "connected. Retrying won't help: it needs fixing on our side."),
    "store_taken": ("That {name} account is already connected to another "
                    "Thryft Shop login, so nothing was connected. Sign in to "
                    "that login to use it."),
    "unknown": ("Something went wrong, so nothing was connected. Try again "
                "from Thryft Shop."),
}


def _connect_label(marketplace: str) -> str:
    provider = marketplaces.get(marketplace) if marketplace else None
    return getattr(provider, "label", "") or "the marketplace"


def _connect_ending(path: str) -> tuple[str, str]:
    """(title, sentence) for the page that ends a connect on landing `path`."""
    marketplace, status, why = connect_result.outcome_of(path)
    if not status:
        return "Returning to Thryft Shop", "Taking you back to Thryft Shop."
    title = {"connected": "Connected",
             "pending": "Not connected yet"}.get(status, "Not connected")
    key = status if status in ("connected", "pending") else why
    sentence = _CONNECT_ENDINGS.get(key) or _CONNECT_ENDINGS["unknown"]
    return title, sentence.format(name=_connect_label(marketplace))


def _connect_verified(request: Request, uid: str) -> None:
    """Record, for _finish_connect, the account this request has verified --
    a callback's state signature, this browser's nonce and a live account,
    or the session or ticket a connect was refused under -- so a note for
    the app is minted for that account and for nobody else. Carried on the
    request rather than passed along, so that every way a flow ends keeps
    going through the one same _finish_connect(request, landing) call."""
    request.state.connect_account = uid


def _verified_account(request: Request) -> Optional[str]:
    return getattr(request.state, "connect_account", None)


def _connect_flow_ends(request: Request, cookie: str) -> None:
    """Record, for _finish_connect, that this callback ends the flow whose
    nonce rides `cookie`, so the cookie is cleared however the flow ends --
    refused, unreachable, unsaved or connected. Left in place, the same
    signed state still worked in this browser, with any other code, for the
    rest of the cookie's ten minutes (OA-09).

    Only once the nonce has matched: a callback that is not this browser's
    flow (a stray or forged one, or an older tab's) is refused without
    cancelling the flow this browser does have running."""
    request.state.connect_flow_cookie = cookie


def _clear_ended_flow(request: Request, resp) -> None:
    cookie = getattr(request.state, "connect_flow_cookie", None)
    if cookie:
        resp.delete_cookie(cookie)


def _return_to_app(target: str, title: str, sentence: str) -> HTMLResponse:
    """The page that hands the seller back to the app: a script that goes
    there at once, and a visible button for a browser that will not follow a
    scripted hop (or a seller who comes back to this tab later). A page
    rather than a bare redirect: WKWebView handles an in-page navigation to
    capacitor:// more reliably than a server redirect, and a browser may not
    leave for an app's own URL scheme without a tap."""
    script = f"location.replace({json.dumps(target)});".replace("<", "\\u003c")
    resp = HTMLResponse(f"""<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html_lib.escape(title)} · Thryft Shop</title></head>
<body style="font-family:-apple-system,sans-serif;display:grid;place-items:center;min-height:90vh;text-align:center;padding:0 24px">
<div><p>{html_lib.escape(sentence)}</p>
<p><a href="{html_lib.escape(target)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#2563eb;color:#fff;text-decoration:none">Return to Thryft Shop</a></p></div>
<script>{script}</script>
</body></html>""")
    # This page's own policy. The app-wide one allows only index.html's
    # scripts by hash, so the line above -- the one that does the returning --
    # was blocked and every seller had to find and tap the button. The
    # security-headers middleware only fills in headers a response has not
    # set, so this one stands, and it allows exactly this script.
    digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
    resp.headers["Content-Security-Policy"] = (
        f"default-src 'none'; script-src 'sha256-{digest}'; "
        "style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; "
        "frame-ancestors 'none'")
    # A link-mode target carries a note; never let a cache or the back
    # button keep it.
    resp.headers["Cache-Control"] = "no-store"
    return resp


def _return_by_link(request: Request, path: str) -> HTMLResponse:
    """The system browser's way back into the app: the app's URL scheme,
    with a note of how the connect ended when an account was verified, and
    bare ("look again") when none was."""
    marketplace, status, why = connect_result.outcome_of(path)
    uid = _verified_account(request)
    note = (connect_result.mint(uid, marketplace, status, why)
            if uid and status else None)
    title, sentence = _connect_ending(path)
    return _return_to_app(connect_result.link(note), title, sentence)


def _landing_for_this_browser(request: Request, path: str) -> str:
    """The website landing, unless it would tell this browser's account that
    somebody else's connect succeeded.

    A flow's account is the one its state names. A browser signed in here as
    somebody else -- the seller switched accounts while at the marketplace,
    or confirmed a link made for another account -- landed on "Connected to
    eBay as @store" for a store that had joined that other account, and had
    no reason to doubt it. It is told so instead (why=other_account)."""
    flow_uid = _verified_account(request)
    marketplace, status, _why = connect_result.outcome_of(path)
    if not flow_uid or status != "connected":
        return path
    browser = _browser_account(request)
    if not browser or browser.get("id") == flow_uid:
        return path
    log.info("connect: %s joined the flow's own account, not the one this "
             "browser is signed in to", marketplace)
    return connect_result.error_landing(marketplace, "other_account")


def _finish_connect(request: Request, path: str, *, mode: Optional[str] = None):
    """End an OAuth flow, handing the seller back the way it started.

    `path` is the website's landing for how the flow ended (/?ebay=connected,
    /?connect_error=etsy&why=declined, ...). The website gets a redirect
    there, on the origin the flow began on. The installed app ("app") gets
    a page that takes its webview back to its own origin (_app_origin) and
    that same landing. The system browser ("link") gets a page that opens
    <APP_URL_SCHEME>://connect?result=<note> (_return_by_link).

    The mode is the flow's cookie unless `mode` says otherwise: a connect
    turned back before it starts has not set one."""
    if mode is None:
        mode = request.cookies.get(NATIVE_RETURN_COOKIE, "")
    if mode == "link":
        resp = _return_by_link(request, path)
    elif mode == "app":
        title, sentence = _connect_ending(path)
        resp = _return_to_app(f"{_app_origin(request)}{path}", title,
                              sentence)
    else:
        # A flow that began on another of this app's origins goes home to it,
        # rather than leaving the seller on the callback host — where their
        # session cookie does not exist, so they would appear logged out on a
        # hostname they never chose. Re-checked against APP_ORIGINS because a
        # cookie is the one thing here the browser could have been given
        # elsewhere.
        origin = request.cookies.get(RETURN_ORIGIN_COOKIE, "")
        if config.oauth_return_ok(origin):
            resp = RedirectResponse(f"{origin}{path}")
            resp.delete_cookie(RETURN_ORIGIN_COOKIE)
        else:
            resp = RedirectResponse(_landing_for_this_browser(request, path))
        _clear_ended_flow(request, resp)
        return resp
    resp.delete_cookie(NATIVE_RETURN_COOKIE)
    resp.delete_cookie(RETURN_ORIGIN_COOKIE)
    _clear_ended_flow(request, resp)
    return resp


@app.get("/api/ebay/connect")
def ebay_connect(request: Request, ticket: str = "", native: str = "",
                 return_to: str = "", confirm: str = ""):
    # Every refusal here is a page with a way back, not a JSON body: this is
    # a top-level navigation in the flow's own tab (the system browser, for
    # the app), and JSON there is a dead end.
    if not config.ebay_oauth_ready():
        log.warning("ebay connect: eBay OAuth is not configured")
        return _connect_not_ready(request, "eBay", native, return_to)
    try:
        uid, how = _connect_identity(request, ticket, confirm)
        if how == "confirmed" and not uid:
            return _connect_confirm_refused(request, "eBay", native, return_to)
        if not uid:
            return _connect_refused(request, "eBay", how, native, return_to)
        if how == "confirmed" and not _connect_account_live(uid):
            return _connect_unavailable(request, "eBay", native, return_to)
        # eBay resolves EBAY_RUNAME to ONE accepted URL, so the callback lands
        # on one origin whatever this request was addressed to. Start the
        # flow there.
        offsite = _offsite_connect(request, uid, "/api/ebay/connect", native)
        if offsite is not None:
            return offsite
        # A ticket alone names whoever minted it, so ask before eBay is shown
        # (see CONNECT_CONFIRM_COOKIE). After the hop above, so the page and
        # its cookie are on the origin the rest of the flow runs on.
        if how == "ticket":
            return _confirm_connect_page(request, uid, "eBay",
                                         "/api/ebay/connect", native, return_to)
    except db.StorageUnavailable:
        return _connect_storage_down(request, "eBay", native, return_to)
    nonce = secrets.token_urlsafe(24)
    resp = RedirectResponse(ebay_auth.authorize_url(state=auth.make_state(uid, nonce)))
    # Bind the flow to this browser: the callback requires this cookie to match
    # the nonce embedded in the signed state (CSRF protection). Lax so it rides
    # the top-level redirect back from eBay.
    _set_flow_cookie(resp, request, EBAY_NONCE_COOKIE, nonce)
    _mark_native_flow(resp, request, native)
    _mark_return_origin(resp, request, return_to)
    return resp


@app.get("/api/ebay/callback")
def ebay_callback(request: Request, code: str = "", state: str = ""):
    # A seller who says no on eBay's consent screen comes back with
    # error=access_denied and no code. That is their choice, not an expired
    # link, and they are told so.
    declined = request.query_params.get("error", "") == "access_denied"
    stale = "declined" if declined else "expired"
    verified = auth.verify_state(state)
    if not verified:
        # An unreadable state is a signature that no longer verifies (SECRET_KEY
        # rotated), a stale link, or a tampered one. All three want the same
        # thing from the seller: start again.
        log.warning("ebay callback: state did not verify")
        return _finish_connect(request, f"/?ebay=error&why={stale}")
    uid, nonce = verified
    # The nonce in the signed state must match the cookie set at connect time,
    # so a callback can only bind an eBay account to the browser that started
    # the flow (blocks CSRF authorization-code injection).
    cookie_nonce = request.cookies.get(EBAY_NONCE_COOKIE, "")
    if not cookie_nonce or cookie_nonce != nonce:
        log.warning("ebay callback: nonce mismatch (uid=%s) — cookie %s", uid,
                    "missing" if not cookie_nonce else "did not match")
        return _finish_connect(request, f"/?ebay=error&why={stale}")
    _connect_flow_ends(request, EBAY_NONCE_COOKIE)
    # A state outlives the account it names: one deleted or disabled while
    # its seller was at eBay must not have a store attached to it.
    try:
        live = _connect_account_live(uid)
    except db.StorageUnavailable:
        return _finish_connect(request, "/?ebay=error&why=storage")
    if not live:
        log.warning("ebay callback: uid=%s is gone or disabled", uid)
        return _finish_connect(request, "/?ebay=error&why=expired")
    _connect_verified(request, uid)
    if not code:
        log.warning("ebay callback: no code (uid=%s, %s)", uid,
                    "declined" if declined else "no reason given")
        return _finish_connect(request, f"/?ebay=error&why={stale}")
    try:
        # NOT `tokens` — that is the billing module, imported at the top of
        # this file. Shadowing it here left the handler one added
        # tokens.spend() call away from an AttributeError on a dict, inside a
        # try whose except turns anything at all into a bare "/?ebay=error".
        grant = ebay_auth.exchange_code(code)
        access = grant["access_token"]
        policies = ebay_auth.fetch_policies_and_location(access)
        # Record WHICH eBay account this is, so the user can confirm they
        # connected the right one (best-effort — never block connect on it).
        ident = {"user_id": "", "username": "", "email": ""}
        try:
            ident = ebay_auth.identity_display(ebay_auth.fetch_user_identity(access))
        except Exception as exc:  # noqa: BLE001
            log.warning(f"ebay: identity fetch failed on connect: {exc}")
        # One store, one login -- only when the owner has chosen that
        # (config.EBAY_ONE_LOGIN_PER_STORE, off by default). Before anything
        # is saved or relabelled; the grant is simply not kept.
        if _ebay_store_held_elsewhere(uid, ident.get("user_id", "")):
            log.warning("ebay connect: uid=%s turned away, eBay account %s is "
                        "connected to another login", uid, ident.get("user_id"))
            return _finish_connect(request, "/?ebay=error&why=store_taken")
        existing = db.get_ebay_account(uid) or {}
        prev_user = (existing.get("ebay_username") or "").strip()
        new_user = (ident["username"] or "").strip()
        save_kwargs = {
            "refresh_token": grant["refresh_token"],
            # What this connection asked eBay for. eBay grants the list whole
            # or not at all, and says nothing about scopes in its answer, so
            # the request is the record (read by services/listing_shadow).
            "granted_scopes": list(config.EBAY_OAUTH_SCOPES),
        }
        # Only write identity we actually learned. The fetch above is
        # best-effort and 403s on connections made before the identity scope
        # was granted, so it hands back "" far more often than it hands back a
        # wrong name — and "" is not a name, it is "we don't know". Writing it
        # anyway erased a username the app already had, and a blank username
        # makes listing_sync.owns scope nothing (every account's listings
        # look like this one's) while count_foreign_listings reports every
        # labelled record as foreign. db.save_ebay_account skips None, so None
        # is how "leave what's there" is spelled.
        save_kwargs["ebay_username"] = new_user or None
        save_kwargs["ebay_email"] = ident["email"] or None
        # eBay's immutable account id, under the same "None means leave what's
        # there" rule as the name above. This is what an account-deletion
        # notice arrives carrying, and the only identifier that survives a
        # seller renaming themselves.
        save_kwargs["ebay_user_id"] = (ident.get("user_id") or "").strip() or None
        # Keep a saved policy/location choice only when it still EXISTS on the
        # account that just connected. Business-policy ids belong to one
        # seller: eBay rejects another's outright, and a listing published with
        # one fails for a reason the seller can't see in any field.
        #
        # This used to be decided from the account NAME, keeping everything
        # whenever the name was unreadable — which is the common case, since
        # connections made before the identity scope was granted 403 on it. A
        # seller who switched accounts then carried the old account's shipping,
        # payment, return and location ids straight into the new one.
        # Attribute access, not positional unpacking. reconcile_account_settings
        # returns a 3-field Reconciled NamedTuple; unpacking it into two names
        # raised ValueError here on EVERY connect, which the blanket except
        # below turned into a bare "?ebay=error". Nothing was ever saved, so no
        # seller could connect at all.
        reconciled = ebay_account.reconcile_account_settings(
            access, existing, policies)
        conclusive = reconciled.conclusive
        save_kwargs.update(reconciled.changes)
        switched = bool(prev_user and new_user and prev_user != new_user)
        if switched or ebay_account.settings_were_dropped(save_kwargs, existing):
            # A different store. Label everything already here as the previous
            # account's, so syncs and publishes stop treating those listings as
            # this account's (see services/listing_sync.owns).
            #
            # Dropped settings alone say the store changed, not who it was: a
            # policy the seller deleted looks the same, and the previous name
            # is often unreadable. UNKNOWN_ACCOUNT records that honestly rather
            # than inventing a username the sweeps would compare against.
            marked = db.stamp_ebay_account(
                uid, prev_user or listing_sync.UNKNOWN_ACCOUNT)
            log.info("ebay connect: account switch for uid=%s (%s -> %s); "
                     "labelled %d existing listing(s)", uid,
                     prev_user or "?", new_user or "?", marked)
            _forget_store_categories(uid)
            # The old ZIP belonged to the old store; create_on_ebay re-reads it
            # from eBay when it's blank.
            save_kwargs.setdefault("ship_from_postal", "")
        db.save_ebay_account(uid, **save_kwargs)
        # This connect just reconciled the account-scoped ids against the
        # account that authorised, so the publish path need not redo it at
        # once -- but ONLY if eBay actually answered for every one of them.
        #
        # Neither lookup raises when it fails, so a connect made during an eBay
        # outage keeps the previous account's ids and looks, from here, exactly
        # like a connect where everything already matched. Marking that
        # verified would suppress the publish-path repair for the whole TTL in
        # precisely the case the repair exists for -- and because a seller's
        # instinct is to disconnect and reconnect, every retry would re-arm the
        # suppression and they would never reach it at all.
        if conclusive:
            ebay_account.note_verified(uid)
            # Only a conclusive pass may claim eBay has none of something —
            # same rule the publish path applies (ebay_provider._with_current_policies).
            ebay_account.note_absent(uid, reconciled.absent)
        # Name the account in the redirect. "eBay connected!" is true of the
        # wrong store too, and a seller who has just been handed a different
        # account than the one they picked has no other signal until their old
        # store's listings start importing. The username is a public seller
        # name, not a secret.
        landing = "/?ebay=connected"
        if new_user:
            landing += "&as=" + quote(new_user, safe="")
        return _finish_connect(request, landing)
    except ebay_auth.OAuthError as exc:
        # eBay told us why. Pass the bucket to the UI so the seller is told
        # whether to try again or that it is not theirs to fix, and keep
        # eBay's own words in the log for whoever has to fix it.
        log.warning("ebay: connect refused for uid=%s: %s | %s", uid, exc,
                    exc.description)
        return _finish_connect(request, f"/?ebay=error&why={exc.reason}")
    except httpx.RequestError as exc:
        log.warning("ebay: connect could not reach eBay for uid=%s: %s", uid, exc)
        return _finish_connect(request, "/?ebay=error&why=network")
    except db.StorageUnavailable as exc:
        # eBay authorised, but the connection did not commit. Saying
        # "connected" here is the worst outcome available: the grant is real,
        # so the seller has no reason to doubt it, and every later publish
        # fails on a screen that says they are connected. Named separately
        # from the catch-all below so the UI can say "try again" rather than
        # "something went wrong".
        log.warning("ebay: connect authorised but did not persist for uid=%s: %s",
                    uid, exc)
        return _finish_connect(request, "/?ebay=error&why=storage")
    except Exception:  # noqa: BLE001
        # Anything left — a DB write, a bug. Without the traceback there is
        # nothing to tell these apart afterwards, and a connect that won't
        # stick is the one problem a seller cannot debug from the UI.
        log.exception("ebay: connect callback failed for uid=%s", uid)
        return _finish_connect(request, "/?ebay=error&why=unknown")


@app.get("/api/ebay/status")
def ebay_status(request: Request) -> dict:
    uid = deps.uid(request)
    acct = db.get_ebay_account(uid) if uid else None
    connected = bool(acct and acct.get("refresh_token"))
    # Which server-side OAuth vars are absent (names only, never values) — so
    # "the button does nothing" is diagnosable from the UI instead of guessed.
    oauth_missing = [name for name, val in (
        ("EBAY_CLIENT_ID", config.EBAY_CLIENT_ID),
        ("EBAY_CLIENT_SECRET", config.EBAY_CLIENT_SECRET),
        ("EBAY_RUNAME", config.EBAY_RUNAME),
    ) if not val]
    return {
        "oauth_ready": config.ebay_oauth_ready(),
        # Names only, never values -- and only to someone signed in. The
        # route is anonymous so the connect button can render, but which
        # variables the operator has not set is operator detail, the same
        # class /api/health stopped publishing.
        "oauth_missing": oauth_missing if uid else [],
        "connected": connected,
        "env": config.EBAY_ENV,
        # Buyer messages (Message API) is limited-release too. The inbox icon
        # keys its visibility off THIS, not off /api/messages, because status
        # loads at boot — so the icon never flashes in and back out.
        "messaging_enabled": config.EBAY_MESSAGING_ENABLED,
        # Which eBay account is linked (empty for connections made before the
        # identity scope was added — reconnecting fills it in).
        "username": (acct.get("ebay_username") or "") if connected else "",
        "email": (acct.get("ebay_email") or "") if connected else "",
        "policies": {
            "fulfillment": bool(acct and acct.get("fulfillment_policy_id")),
            "payment": bool(acct and acct.get("payment_policy_id")),
            "return": bool(acct and acct.get("return_policy_id")),
            "location": bool(acct and acct.get("merchant_location_key")),
        } if connected else {},
        # Listings still here from an eBay account that ISN'T the connected
        # one. They're excluded from every eBay call, but they're visible, so
        # the UI has to be able to explain them rather than let them read as
        # "the new account somehow has my old items".
        "foreign_listings": (db.count_foreign_listings(
            uid, acct.get("ebay_username") or "",
            acct.get("ebay_user_id") or "") if connected and uid else 0),
        # eBay-linked records with no owner recorded — they predate ownership
        # stamping, so after an undetected switch they are the old account's
        # items wearing no label. Reported separately because only the seller
        # can say whose they are (see release_foreign_listings).
        "unowned_listings": (db.count_unowned_ebay_listings(uid)
                             if connected and uid else 0),
        # eBay is retiring the Trading API (PB-13). Once the connect flow
        # asks for the newer APIs' scopes (EBAY_LISTING_API_SCOPES), a seller
        # connected without them is asked to reconnect once, by the date
        # eBay switches Trading off. Only when a connect can be started.
        **_ebay_reconnect(acct if connected else None),
    }


def _ebay_reconnect(acct: Optional[dict]) -> dict:
    needed = bool(acct and config.ebay_oauth_ready()
                  and listing_shadow.needs_reconnect(acct.get("granted_scopes")))
    return {"reconnect_needed": needed,
            "reconnect_by": config.EBAY_TRADING_ENDS if needed else ""}


@app.post("/api/ebay/release-foreign-listings")
def release_foreign_listings(request: Request,
                             payload: Optional[dict] = None) -> dict:
    """Unlink every listing belonging to a previously-connected eBay account.

    The records stay — they're the seller's own work, photos and all — but the
    eBay item id, source and live status come off, so they become ordinary
    local drafts of the current account instead of ghosts of the old store.
    Nothing is deleted, and nothing is touched on eBay.

    `include_unowned` additionally unlinks eBay-linked records with NO owner
    recorded. Those predate ownership stamping, so after an undetected switch
    the app cannot tell them from the connected account's own imports — which
    is why they never release by default, and why releasing them is the
    seller's explicit call: only they know whether the store behind those
    items is still the one connected. Publishes stamp the owner now, so this
    legacy pool only ever shrinks.
    """
    uid = deps.signed_in_uid(request)
    include_unowned = bool((payload or {}).get("include_unowned"))
    acct = db.get_ebay_account(uid) or {}
    connected = (acct.get("ebay_username") or "").strip()
    # Selected in SQL, OLDEST first, rather than filtered out of the newest
    # LIST_CAP records. The banner that offers this button counts in SQL over
    # the whole store (db.count_foreign_listings), and a record from a
    # previous account is by definition old -- so the page read here was
    # precisely the wrong end of the store: the seller was told twelve
    # listings were linked to the old account, pressed the button, and was
    # told seven were unlinked, every time. One row past the cap, so a run
    # that did part of the job can say so.
    candidates = db.list_releasable_listings(
        uid, connected, include_unowned, limit=RELEASE_CAP + 1,
        account_id=acct.get("ebay_user_id") or "")
    released = unowned = 0
    remaining = 0
    for rec in candidates:
        data = rec.get("listing") or {}
        # The SQL is a superset; this is still where the decision is made.
        # The account row, not just its name: its immutable id is what keeps
        # a renamed seller's own records from reading as another account's.
        if not ebay_account.releasable(data, acct, include_unowned):
            continue
        if released >= RELEASE_CAP:
            # Each release is a write, and a request that walks an entire
            # store outlives the gateway. Bounded, and the remainder reported
            # rather than left looking like a finished run.
            remaining += 1
            continue
        legacy = not listing_sync.account_of(data)

        if db.mutate_listing_data(rec["id"], ebay_account.unlink_ebay,
                                  status="draft", user_id=uid) is not None:
            released += 1
            if legacy:
                unowned += 1
    log.info("release-foreign-listings: uid=%s released=%d (unowned=%d, "
             "remaining=%d, connected=%s)", uid, released, unowned, remaining,
             connected or "?")
    return {"released": released, "released_unowned": unowned,
            "remaining": remaining}


@app.get("/api/ebay/policies")
def get_ebay_policies(request: Request) -> dict:
    """The connected seller's eBay business policies + which ones are set as
    this account's defaults. These are eBay's 'templates' for shipping,
    payment, and returns; a listing's offer references them."""
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first to load your policies.")
    lists = ebay_auth.list_business_policies(creds["access_token"])
    acct = db.get_ebay_account(deps.uid(request)) or {}
    return {
        "policies": lists,
        "selected": {
            "fulfillment_policy_id": acct.get("fulfillment_policy_id", ""),
            "payment_policy_id": acct.get("payment_policy_id", ""),
            "return_policy_id": acct.get("return_policy_id", ""),
        },
        "location_set": bool(acct.get("merchant_location_key")),
        "ship_from_postal": acct.get("ship_from_postal", ""),
        "manage_url": "https://www.bizpolicy.ebay.com/businesspolicy/manage",
    }


@app.get("/api/ebay/store-categories")
def get_store_categories(request: Request, refresh: bool = False) -> dict:
    """The connected seller's own eBay Store shelves, for the editor's picker.

    Three different answers, and they must not look alike (the same rule the
    price lookup follows): the account HAS a store and here are its shelves;
    the account has no store, so there is nothing to pick and the picker hides
    itself; or we could not ask eBay just now — which is not evidence of
    either, and says so instead of quietly reporting an empty store.
    """
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first to load your store categories.")
    try:
        cats = _store_categories(deps.uid(request), creds["access_token"], refresh)
    except ebay_trading.NoStore:
        return {"store": False, "checked": True, "categories": []}
    except ebay_trading.TradingError as exc:
        log.info("store categories: lookup failed: %s", exc)
        return {"store": False, "checked": False, "categories": [],
                "error": str(exc)}
    return {"store": True, "checked": True, "categories": cats}


_UNREVIEWED = (
    "Review the policy terms before we create them on your eBay account. "
    "They are shown to buyers and eBay holds you to them.")


def _accepted(payload: Optional[dict]) -> bool:
    """Did the seller actually say yes to the terms?

    Strictly `True`, not truthiness: a stale client sending `"no"`, a
    half-filled form sending `0`, or a request with the key missing entirely
    are all the ABSENCE of an answer, and absence is not consent — least of
    all to a 30-day return window and a dispatch deadline eBay scores.
    """
    return (payload or {}).get("accept_terms") is True


def _flag(payload: Optional[dict], key: str, *, default: bool) -> bool:
    """A yes/no option from the terms dialog, with a default for a request
    that never mentions it. Same vocabulary as _international: the JSON
    boolean, or the "1"/"true" a form would send."""
    value = (payload or {}).get(key)
    return default if value is None else _truthy(value)


def _choice(value, choices, default: int, what: str) -> int:
    """An integer option that must be one eBay offers, or 400 naming it.
    Absent means the default; present-and-wrong is refused rather than
    silently replaced, because the dialog showed the seller the number."""
    if value is None or value == "":
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = None
    if number not in choices:
        raise HTTPException(
            400, f"Pick a {what} eBay offers: "
                 + ", ".join(str(c) for c in choices) + " days.")
    return number


def _international(payload: Optional[dict]) -> bool:
    """Did the seller ask for eBay International Shipping on this policy?

    Read from the request rather than the saved switch: the terms dialog
    echoes back the options it DESCRIBED, and the policy created has to be
    the policy shown -- not the preference as it stands a moment later.
    Accepts the JSON boolean the dialog sends and the "1"/"true" a form or a
    query string would, and nothing else counts as yes.
    """
    return _truthy((payload or {}).get("international_shipping"))


@app.get("/api/ebay/policy-preview")
def ebay_policy_preview(service_code: str = "",
                        return_days: Optional[int] = None,
                        return_payer: str = "",
                        immediate_pay: bool = True,
                        international_shipping: bool = False,
                        handling_days: Optional[int] = None) -> dict:
    """Exactly what "Create my policies" would commit the seller to.

    A business policy is a public promise -- dispatch time, return window, who
    pays return postage -- attached to every listing that references it, and
    eBay scores the seller against it. The app chose all of it behind one
    button and the seller learned the terms by reading them back off eBay.

    Static and side-effect free by construction: it builds the request bodies
    and describes them, without an access token, a network call or any part of
    the account's daily quota. That is deliberate. A preview that needed eBay
    to be reachable would be unavailable exactly when the seller is retrying,
    and the retry is where the unconsidered "yes" gets clicked.
    """
    return ebay_policy_terms.describe(
        service_code=service_code, return_days=return_days,
        return_payer=return_payer, immediate_pay=bool(immediate_pay),
        international_shipping=bool(international_shipping),
        handling_days=handling_days)


@app.post("/api/ebay/ensure-policy")
def ensure_policy(request: Request, payload: dict) -> dict:
    """Find — or create — a fulfillment policy for any catalog shipping
    service, and make it the account default if none is set yet."""
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    svc = ebay_auth.service_by_code(str(payload.get("service_code", "")))
    if not svc:
        raise HTTPException(400, "Unknown shipping service.")
    # Same commitment as the three-at-once button -- a dispatch deadline eBay
    # scores the seller on -- so it is gated the same way. Leaving one door
    # open would just move where the unreviewed policy gets made.
    if not _accepted(payload):
        raise HTTPException(400, _UNREVIEWED)
    try:
        pol = ebay_auth.ensure_service_policy(
            creds["access_token"], svc,
            international_shipping=_international(payload))
    except ebay_auth.PolicyLookupUnavailable as exc:
        # eBay could not be asked what the account already has. 503 and not
        # 502: nothing is wrong with the request, and the seller should retry
        # rather than be told eBay refused something. Creating anyway is what
        # left duplicate policies on real accounts.
        raise HTTPException(503, str(exc)) from exc
    except ebay_auth.AccountApiError as exc:
        raise HTTPException(
            502, f"eBay couldn't create the policy: {exc.description}") from exc
    except httpx.HTTPError as exc:
        # Same rule as the ship-from save below: eBay's own refusals answer
        # through AccountApiError above with eBay's description, so this arm
        # is only the transport case — and its str() carries the API base,
        # the path and a status line.
        raise _lookup_failed("create that policy on your eBay account",
                             exc, status=503) from exc
    if pol.get("id") and not creds.get("fulfillment_policy_id"):
        db.save_ebay_account(creds["_uid"], fulfillment_policy_id=pol["id"])
    return pol


@app.post("/api/ebay/ensure-all-policies")
def ensure_all_policies(request: Request, payload: Optional[dict] = None) -> dict:
    """Give the account the three business policies a publish needs.

    Being opted into the policy program is necessary and not sufficient: the
    account still needs one shipping, one payment and one return policy before
    eBay will accept a listing. Only the fulfillment half of that existed here
    (ensure-policy, one shipping service at a time) — payment and return could
    be listed and never created, so a seller with none was sent to Seller Hub
    to hand-build two policies whose contents this app already assumes.

    Each is found-or-created independently and each result says which it was,
    so a partial success is legible rather than an all-or-nothing failure. Ids
    are saved as the account defaults only where none is set: a seller who
    deliberately chose a policy keeps it.
    """
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    # Before the account is read and before anything is saved: an unreviewed
    # request must not be able to leave a half-written trail either.
    if not _accepted(payload):
        raise HTTPException(400, _UNREVIEWED)
    token, opts = creds["access_token"], (payload or {})
    svc = (ebay_auth.service_by_code(str(opts.get("service_code", "")))
           or ebay_auth.service_by_code("USPSGroundAdvantage"))
    # The options the terms dialog echoes back are the terms the seller
    # read, so each is checked against what eBay offers before any policy is
    # made: a window eBay would refuse must fail here, before the other two
    # policies have been created around it.
    handling_days = _choice(opts.get("handling_days"),
                            ebay_auth.HANDLING_DAY_CHOICES,
                            ebay_auth.DEFAULT_HANDLING_DAYS, "handling time")
    return_days = _choice(opts.get("return_days"), ebay_auth.RETURN_DAY_CHOICES,
                          ebay_auth.DEFAULT_RETURN_DAYS, "return window")
    return_payer = str(opts.get("return_payer")
                       or ebay_auth.DEFAULT_RETURN_PAYER).upper()
    if return_payer not in ("BUYER", "SELLER"):
        raise HTTPException(400, "Return postage is paid by the buyer or by you.")
    immediate_pay = _flag(opts, "immediate_pay", default=True)
    steps = {
        "fulfillment": lambda: ebay_auth.ensure_service_policy(
            token, svc, international_shipping=_international(opts),
            handling_days=handling_days),
        "payment": lambda: ebay_auth.ensure_payment_policy(
            token, immediate_pay=immediate_pay),
        "return": lambda: ebay_auth.ensure_return_policy(
            token, days=return_days, payer=return_payer),
    }
    out: dict = {"policies": {}, "errors": {}}
    save: dict = {}
    for kind, run in steps.items():
        try:
            pol = run()
        except (ebay_auth.AccountApiError, ebay_auth.PolicyLookupUnavailable,
                httpx.HTTPError) as exc:
            # One policy eBay won't make must not cost the other two. The most
            # common reason is the account not being opted in yet, which is a
            # different button on the same screen.
            #
            # PolicyLookupUnavailable belongs here rather than aborting the
            # run: it means this ONE kind could not be checked, and the other
            # two may still be answerable. It is reported per-kind like any
            # other failure, so the seller is told to retry that one instead
            # of silently getting a duplicate.
            detail = getattr(exc, "description", "") or str(exc)
            log.warning("ensure-all-policies: %s failed for uid=%s: %s",
                        kind, deps.uid(request), detail)
            out["errors"][kind] = detail[:300]
            continue
        out["policies"][kind] = pol
        field = f"{kind}_policy_id"
        if pol.get("id") and not creds.get(field):
            save[field] = pol["id"]
    if save:
        db.save_ebay_account(creds["_uid"], **save)
        # Deliberately NOT note_verified() here. That starts the whole account's
        # EBAY_POLICY_VERIFY_TTL clock, and the clock is the only thing gating
        # _with_current_policies -- which is the only thing that ever repairs a
        # policy id left behind by a previously connected seller. This route
        # establishes provenance only for the slots it FILLED (`save` is
        # populated exactly where the account had no id yet); an id that was
        # already set is left untouched and never compared against the
        # connected account. Starting the clock on that basis would suppress
        # the cross-account repair for a full TTL over ids whose owner was
        # never checked -- and it did so even when two of the three lookups had
        # just failed. One extra verification round-trip is the cheaper side of
        # that trade.
    out["ok"] = not out["errors"]
    out["created"] = sorted(k for k, v in out["policies"].items()
                            if v.get("created"))
    return out


def _marketplace_targets(names) -> list[str]:
    """The marketplaces a publish request names: trimmed, lowercased, each
    once and in the order given."""
    return [k for k in dict.fromkeys((key or "").strip().lower()
                                     for key in names) if k]


def _marketplace_label(key: str) -> str:
    """A marketplace's name as the seller reads it ("eBay", "Etsy"), or its
    key for one this deployment does not offer."""
    provider = marketplaces.get(key)
    return provider.label if provider else key


def _preflight_issues(request: Request, listing: Listing, mode: str) -> list[dict]:
    """Run the full pre-publish checklist for this user's account state."""
    return ebay_provider.preflight_issues(deps.uid(request), listing, mode)


@app.post("/api/publish-preflight")
async def publish_preflight(req: PublishRequest, request: Request) -> dict:
    """The full 'ready to publish?' checklist, without touching the listing.
    The legacy shape ({ok, issues}) carries the eBay checklist; when the
    request targets more marketplaces, their checklists ride along under
    by_marketplace so the editor can jump to marketplace-specific fixes.

    `issues` is empty when the request deselects eBay. Reporting eBay's
    checklist for an Etsy-only publish blocked sellers on fields Etsy never
    wants (package weight, an eBay category) — a publish the /api/publish
    fan-out would have accepted, since it only runs the providers it was
    given.
    """
    targets = _marketplace_targets(req.marketplaces)
    mode = req.mode or "live"
    # The card checks read the STORED card record, never the payload's: the
    # payload's could say "verified" about anything. Another account's record
    # is not read at all (an empty card checks nothing, as on any listing).
    req.listing.card = await run_in_threadpool(_card_for_checks, req.session_id,
                                               request)
    # No selection at all = the legacy single-eBay client.
    ebay_targeted = not targets or "ebay" in targets
    others = [k for k in targets if k != "ebay"]
    named = [(k, marketplaces.get(k)) for k in others]
    named = [(k, p) for k, p in named if p is not None]
    uid = (await run_in_threadpool(deps.uid, request)) if named else None
    # Every marketplace's checklist is read-only HTTP against that
    # marketplace, so run them concurrently: preflight costs the slowest
    # checklist rather than the sum of all of them.
    jobs = []
    if ebay_targeted:
        jobs.append(run_in_threadpool(_preflight_issues, request, req.listing, mode))
    jobs += [run_in_threadpool(p.preflight, uid, req.listing, mode)
             for _k, p in named]
    results = await asyncio.gather(*jobs)
    issues = results[0] if ebay_targeted else []
    out = {"ok": not preflight.errors_only(issues), "issues": issues}
    if named:
        by = {k: res for (k, _p), res
              in zip(named, results[1:] if ebay_targeted else results)}
        out["by_marketplace"] = by
        out["ok"] = out["ok"] and not any(
            preflight.errors_only(v) for v in by.values())
    return out


@app.post("/api/ebay/diagnose-block")
def ebay_diagnose_block(req: PublishRequest, request: Request) -> dict:
    """Why is eBay refusing to list? Every question we can ask, answered raw.

    Error 240 names no cause, so a seller whose listings all fail has nothing
    to act on and no way to hand anyone evidence. This runs the whole
    diagnosis on demand — no publish, nothing created:

      * payments-program status and selling privileges (the account answers);
      * a dry run of THIS draft through eBay's Verify call, which returns the
        exact error the real publish would have hit, warnings included;
      * the same dry run with plain wording, which is what separates "your
        account is held" from "eBay dislikes the words in this listing".

    Everything eBay said comes back verbatim under `ebay`, so the answer can
    be read here, quoted to eBay Customer Service, or pasted into a bug report.
    """
    deps.signed_in_uid(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "eBay is not connected for this account.")
    deps.assert_session_owner(req.session_id, request)
    session_id, listing = req.session_id, req.listing
    out: dict = {"env": config.EBAY_ENV,
                 "ebay_username": creds.get("ebay_username") or "",
                 "checks": {}, "ebay": {}}

    try:
        program = ebay_auth.fetch_payments_program(creds["access_token"])
        out["checks"]["payments_program"] = program
    except Exception as exc:  # noqa: BLE001 - report the failure, don't raise
        out["checks"]["payments_program"] = {"error": _ebay_error_text(exc)}
    out["checks"]["privileges"] = ebay_auth.fetch_privileges(creds["access_token"])
    programs = ebay_auth.opted_in_programs(creds["access_token"])
    out["checks"]["opted_in_programs"] = sorted(programs) if programs else programs

    verify = listing_sync.verifier(
        creds["access_token"],
        ebay.image_urls_for(session_id, listing, _base_url(request)), creds,
        subject=session_id)
    if verify is None:
        out["ebay"]["verify"] = {
            "ran": False,
            "why": ("No ship-from ZIP is saved, and eBay won't check a listing "
                    "without one — set it under Settings → Shipping."),
        }
        return out
    out["ebay"]["verify"] = _verify_report(verify, listing)
    out["ebay"]["verify_plain_wording"] = _verify_report(
        verify, ebay_account.plain_wording(listing))
    accepted_plain = out["ebay"]["verify_plain_wording"]["accepted"]
    refused_real = not out["ebay"]["verify"]["accepted"]
    out["verdict"] = (
        "eBay accepts this listing as it stands." if not refused_real else
        "eBay refuses this listing but accepts the same one with plain "
        "wording — the words are the cause, not the account."
        if accepted_plain else
        "eBay refuses this listing AND the same listing with plain wording — "
        "the hold is on the account, not on anything in the listing.")
    return out


def _ebay_error_text(exc: Exception) -> str:
    """One line naming what eBay said, HTTP body included where there is one."""
    resp = getattr(exc, "response", None)
    if resp is not None:
        return f"{resp.status_code}: {str(getattr(resp, 'text', ''))[:400]}"
    return f"{type(exc).__name__}: {exc}"[:400]


def _verify_report(verify, listing) -> dict:
    """One dry run, reported without interpretation."""
    try:
        verify(listing)
    except Exception as exc:  # noqa: BLE001 - the answer IS the exception
        return {"ran": True, "accepted": False,
                "title": (listing.title or "")[:80],
                "error_code": str(getattr(exc, "code", "") or ""),
                "message": str(exc)[:600],
                "detail": str(getattr(exc, "detail", "") or "")[:600]}
    return {"ran": True, "accepted": True, "title": (listing.title or "")[:80]}


@app.post("/api/ebay/opt-in-policies")
def ebay_opt_in_policies(request: Request) -> dict:
    """Turn on eBay's business-policy program for the connected account.

    Business policies are a seller PROGRAM, not a default. Until an account is
    opted in, every policy list comes back empty and every policy id is
    rejected — the "my dropdowns are empty and I can't publish" state, with
    nothing on screen naming the cause. The app could read the program's
    status but never set it, so the only fix was a Seller Hub page the seller
    had to be told to find.

    eBay documents the opt-in as taking up to 24 hours and returns no payload,
    so a success here means "eBay has the request", never "your policies are
    ready". The response says which, because promising the second and
    delivering the first is worse than not offering the button.
    """
    creds = deps.ebay_creds_for(request)
    if not creds or not creds.get("access_token"):
        raise HTTPException(400, "Connect eBay first.")
    token = creds["access_token"]
    already = ebay_auth.opted_in_programs(token)
    if already is not None and ebay_auth.SELLING_POLICY_MANAGEMENT in already:
        return {"ok": True, "already": True, "pending": False,
                "message": "Business policies are already switched on for this "
                           "eBay account."}
    try:
        ebay_auth.opt_in_to_program(token, ebay_auth.SELLING_POLICY_MANAGEMENT)
    except ebay_auth.AccountApiError as exc:
        log.warning("ebay opt-in refused for uid=%s: %s | %s", deps.uid(request),
                    exc, exc.description)
        raise HTTPException(
            502, "eBay wouldn't switch business policies on for this account. "
                 "You can turn them on directly in eBay: Seller Hub → Account "
                 "→ Business policies.") from exc
    log.info("ebay: business-policy opt-in requested for uid=%s", deps.uid(request))
    return {"ok": True, "already": False, "pending": True,
            "message": "Asked eBay to switch business policies on. eBay can "
                       "take up to 24 hours, after which your shipping, "
                       "payment and return policies will show up here."}


@app.get("/api/ebay/account-overview")
def ebay_account_overview(request: Request) -> dict:
    """A live mirror of the seller's most-updated eBay account settings —
    business policies (with the current defaults), ship-from locations, opted-in
    programs, and managed-payments status. Best-effort; {connected: false} when
    eBay isn't linked."""
    creds = deps.ebay_creds_for(request)
    if not creds or not creds.get("access_token"):
        return {"connected": False}
    try:
        ov = ebay_auth.account_overview(creds["access_token"])
    except Exception as exc:  # noqa: BLE001 - never fail the page
        log.warning("account-overview failed: %s", exc)
        ov = {}
    acct = db.get_ebay_account(deps.uid(request)) or {}
    ov["connected"] = True
    ov["account"] = {
        "username": acct.get("ebay_username", ""),
        "email": acct.get("ebay_email", ""),
        "marketplace": config.EBAY_MARKETPLACE_ID,
    }
    ov["selected"] = {
        "fulfillment_policy_id": creds.get("fulfillment_policy_id", ""),
        "payment_policy_id": creds.get("payment_policy_id", ""),
        "return_policy_id": creds.get("return_policy_id", ""),
        "merchant_location_key": creds.get("merchant_location_key", ""),
    }
    return ov


@app.post("/api/ebay/policies")
def set_ebay_policies(request: Request, payload: dict) -> dict:
    """Save the account's default shipping/payment/return policy selections and
    (optionally) a ship-from ZIP, which we use to create the eBay inventory
    location that publishing requires."""
    uid = deps.signed_in_uid(request)
    fields = {
        k: str(payload.get(k) or "")
        for k in ("fulfillment_policy_id", "payment_policy_id", "return_policy_id")
        if k in payload
    }
    postal = str(payload.get("ship_from_postal") or "").strip()
    if "ship_from_postal" in payload and not postal:
        # Clearing it is allowed and has to actually clear. The saved
        # merchantLocationKey stays: publishing needs a ship-from ZIP, and with
        # no typed one create_on_ebay reads it off the seller's eBay location
        # via that key. Dropping both would leave the account unable to publish
        # for having emptied a text box.
        fields["ship_from_postal"] = ""
    elif postal:
        creds = deps.ebay_creds_for(request)
        if not creds:
            raise HTTPException(400, "Connect eBay first to set a ship-from location.")
        try:
            key = ebay_auth.ensure_inventory_location(creds["access_token"], postal)
        except httpx.HTTPError as exc:
            # Not a 400. A 400 is a claim about what the seller typed, and the
            # UI acts on it: the field goes red and the ZIP is what they will
            # change. A request that never reached eBay says nothing about the
            # ZIP — so it is a 503, and the raw error (which carries the API
            # base, the path and a status line) goes to the log instead.
            raise _lookup_failed("save your ship-from ZIP with eBay",
                                 exc, status=503) from exc
        except ebay_auth.AccountApiError as exc:
            # eBay's own refusal, in eBay's words -- the one answer here the
            # seller CAN act on, so it stays a 400 about the ZIP.
            raise HTTPException(
                400, "eBay rejected that ship-from location: "
                     f"{exc.description or exc}") from exc
        except Exception as exc:  # noqa: BLE001 - neither the transport nor eBay: a fault, not the ZIP
            raise _lookup_failed("save your ship-from ZIP with eBay",
                                 exc, status=503) from exc
        fields["merchant_location_key"] = key
        fields["ship_from_postal"] = postal
    if not fields:
        raise HTTPException(400, "No settings provided.")
    db.save_ebay_account(uid, **fields)
    return {"ok": True, "selected": fields}


@app.patch("/api/ebay/handling-time")
def set_handling_time(request: Request, payload: dict) -> dict:
    """Change the dispatch promise on the seller's DEFAULT shipping policy.

    Handling time is not an app setting: eBay keeps it on each fulfillment
    policy and measures every listing under that policy against it, live
    ones included. So this edits the policy on eBay, through
    updateFulfillmentPolicy, and caches nothing -- the next policies read
    shows whatever eBay now holds, whether this route or Seller Hub changed
    it. Only the windows eBay actually offers are accepted, and only once a
    default shipping policy has been picked, because that is the policy the
    change lands on.
    """
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    try:
        days = int(payload.get("days"))
    except (TypeError, ValueError, AttributeError):
        days = -1
    if days not in ebay_auth.HANDLING_DAY_CHOICES:
        raise HTTPException(
            400, "Pick a handling time eBay offers: "
                 + ", ".join(str(d) for d in ebay_auth.HANDLING_DAY_CHOICES)
                 + " business days.")
    policy_id = str(creds.get("fulfillment_policy_id") or "").strip()
    if not policy_id:
        raise HTTPException(
            400, "Pick a default shipping policy first — handling time lives "
                 "on it.")
    try:
        out = ebay_auth.set_fulfillment_handling_time(
            creds["access_token"], policy_id, days)
    except ebay_auth.AccountApiError as exc:
        # eBay's own refusal, in eBay's words. 502 rather than 400: nothing
        # the seller typed is wrong (the choice list is eBay's), so the field
        # must not go red -- the policy is what eBay would not change.
        raise HTTPException(
            502, "eBay wouldn't change the handling time: "
                 f"{exc.description or exc}") from exc
    except httpx.HTTPError as exc:
        raise _lookup_failed("change your handling time with eBay", exc,
                             status=503) from exc
    return {"ok": True, "handling_days": out["handling_days"],
            "policy_id": policy_id}


# --- reference links: teaching an expert ------------------------------------
#
# The owner pastes a URL, writes a line about what it is for, and the expert
# reads it on every draft it applies to. Two scopes, and the difference is a
# security boundary rather than a convenience:
#
#   global   a superadmin's, and it reaches EVERY draft in the app.
#   account  one seller's, and it must reach theirs and nobody else's.
#
# THE SCOPE IS DERIVED HERE AND NOWHERE ELSE. A caller may send whatever they
# like; a superadmin may ask for "global" and everybody else gets "account"
# regardless. db.expert_knowledge_add deliberately does not look at who is
# asking, so that the rule lives in one place beside the auth check instead of
# in two places that can disagree.

# How many references one account may save per expert. A cap, because an
# uncapped list both stuffs the prompt and turns the fetcher into an
# amplifier -- and because experts/knowledge only ever reads the first few
# anyway, so the twenty-first is a row nobody will see.
KNOWLEDGE_PER_ACCOUNT = int(os.getenv("KNOWLEDGE_PER_ACCOUNT", "20") or 20)


def _known_expert(name: str) -> str:
    """`name` if an expert by that name exists, else "". Checked against the
    registry rather than against a list here, so a new vertical is teachable
    the day it lands."""
    wanted = str(name or "").strip().lower()
    return wanted if wanted in set(experts.names()) else ""


def _owned_knowledge(record_id: str, uid: str) -> dict:
    """The reference `uid` owns, or 404.

    A global reference is NOT owned by a seller, however they found its id:
    it is read-only to everyone but a superadmin, who has their own routes
    below. 404 rather than 403 for the usual reason -- possession of an id
    tells the holder nothing about whether it exists.
    """
    row = db.expert_knowledge_get(record_id)
    if not row or row.get("scope") != "account" or \
            not uid or row.get("account_id") != uid:
        raise HTTPException(404, "Not found")
    return row


@app.get("/api/experts")
def list_experts(request: Request) -> dict:
    """The experts a reference can be filed under."""
    deps.uid(request)
    return {"experts": [{"name": name} for name in experts.names()]}


@app.get("/api/expert-knowledge")
def list_expert_knowledge(request: Request, expert: str = "") -> dict:
    """This seller's references, plus the globals they inherit (read-only)."""
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Sign in to manage references.")
    rows = db.expert_knowledge_list(uid, expert=_known_expert(expert))
    return {"references": [{**r, "editable": r.get("scope") == "account"}
                           for r in rows],
            "cap": KNOWLEDGE_PER_ACCOUNT}


@app.post("/api/expert-knowledge")
def add_expert_knowledge(request: Request, payload: dict) -> dict:
    """Save a reference link.

    The URL is checked for safety BEFORE it is stored, not only before it is
    fetched: a link that can never be read is a row that will sit in the
    settings screen failing forever, and refusing it here is the only moment
    the person who typed it is still looking.
    """
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Sign in to manage references.")
    expert = _known_expert(payload.get("expert"))
    if not expert:
        raise HTTPException(400, "Choose which expert this reference is for.")

    # SHAPE only, here. Resolving the name would mean a blocking DNS lookup
    # on the request thread, with no timeout worth the name and a nameserver
    # the URL's owner controls -- which is the same "do not hold a request
    # open" problem the fetch itself is kept off this thread for. This catches
    # every mistake a person actually makes (http://, a typo, a port) while
    # they are still looking at the form; the address check happens in
    # _distill_reference_row, before anything is fetched.
    url = str(payload.get("url") or "").strip()
    try:
        safe_url = reference_fetch.check_shape(url)
    except (reference_fetch.UnsafeURL, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc

    note = str(payload.get("note") or "").strip()
    if not note:
        raise HTTPException(
            400, "Add a line about what this reference is for — it is the "
                 "part the AI treats as your instruction.")

    # The page and the note go to the AI to be distilled: the AI gate.
    deps.ai_gate(request, "fetch")

    # The scope is the server's to decide. See the note above this section.
    user = auth.current_user(request)
    wants_global = str(payload.get("scope") or "").strip().lower() == "global"
    is_admin = bool(user and str(user.get("role") or "") == "superadmin")
    scope = "global" if (wants_global and is_admin) else "account"

    if scope == "account" and \
            db.expert_knowledge_count(uid, expert) >= KNOWLEDGE_PER_ACCOUNT:
        raise HTTPException(
            400, f"You can save {KNOWLEDGE_PER_ACCOUNT} references per expert. "
                 f"Remove one first.")
    if scope == "global":
        deps.audit_admin(user, request, "add_global_reference",
                         target_type="expert", target_id=expert,
                         data={"url": safe_url[:300]})

    record_id = db.expert_knowledge_add(expert, safe_url, note, scope=scope,
                                        account_id=uid, added_by=uid)
    # Fetched and summarised OFF the request. A slow or hostile host must not
    # hold a request open, which is also what stops this being a denial of
    # service amplifier pointed at somebody else's server.
    run_in_background(_distill_reference_row, record_id)
    return {"id": record_id, "scope": scope, "status": "fetching"}


@app.patch("/api/expert-knowledge/{record_id}")
def update_expert_knowledge(request: Request, record_id: str,
                            payload: dict) -> dict:
    """Turn a reference off, or reword the note. The URL is not editable —
    a changed URL is a different reference and gets a fresh fetch."""
    uid = deps.uid(request)
    _owned_knowledge(record_id, uid)
    changes: dict = {}
    if "enabled" in payload:
        changes["enabled"] = bool(payload.get("enabled"))
    if "note" in payload:
        note = str(payload.get("note") or "").strip()
        if not note:
            raise HTTPException(400, "The note is what the AI treats as your "
                                     "instruction — it cannot be empty.")
        changes["note"] = note[:2000]
    if not changes:
        raise HTTPException(400, "Nothing to change.")
    db.expert_knowledge_update(record_id, **changes)
    return {"ok": True, **changes}


@app.delete("/api/expert-knowledge/{record_id}")
def delete_expert_knowledge(request: Request, record_id: str) -> dict:
    uid = deps.uid(request)
    _owned_knowledge(record_id, uid)
    db.expert_knowledge_delete(record_id)
    return {"ok": True}


@app.post("/api/expert-knowledge/{record_id}/refresh")
def refresh_expert_knowledge(request: Request, record_id: str) -> dict:
    """Read the page again. Rate limited: it is an outbound fetch somebody
    else pays for."""
    uid = deps.uid(request)
    _owned_knowledge(record_id, uid)
    if not ratelimit.check(f"reference:{deps.limit_client(request)}"):
        raise HTTPException(429, "Too many refreshes. Try again in a few "
                                 "minutes.")
    deps.ai_gate(request, "fetch")
    run_in_background(_distill_reference_row, record_id)
    return {"ok": True, "status": "fetching"}


# How long to wait before reading a page again when the site said "not now".
# Two goes and then it waits for the seller: a site still rate limiting us ten
# minutes later will not be talked round by a third attempt a minute after
# that, and the Try again button in Settings is right next to the message.
REFERENCE_RETRY_DELAYS = (90, 600)


def _minutes_in_words(seconds: float) -> str:
    minutes = max(1, round(float(seconds) / 60))
    return "a minute" if minutes == 1 else f"{minutes} minutes"


def _read_reference_again(record_id: str, attempt: int, delay: float) -> None:
    """Read a reference again once `delay` has passed.

    Its own background thread, and a daemon one, so a pending retry never
    holds a deploy open. A retry lost to a restart is a reference the seller
    can refresh by hand -- which is the worse half of a trade against keeping
    a schedule in the database for a wait measured in minutes.
    """
    time.sleep(delay)
    _distill_reference_row(record_id, attempt)


def _reference_not_now(record_id: str, attempt: int,
                       now: datetime, what: str) -> None:
    """Record a failure that is about the MOMENT, not about the page.

    `enabled` is deliberately not touched and any distillate already saved is
    left where it is: nobody has read the page this time round, so nothing has
    been learned that would justify turning the seller's reference off or
    throwing away what it taught us last time.
    """
    if attempt < len(REFERENCE_RETRY_DELAYS):
        delay = REFERENCE_RETRY_DELAYS[attempt]
        db.expert_knowledge_update(
            record_id, last_fetched=now,
            fetch_error=(f"{what} — trying again in "
                         f"{_minutes_in_words(delay)}")[:500])
        run_in_background(_read_reference_again, record_id, attempt + 1, delay,
                          what="reference retry")
        return
    db.expert_knowledge_update(
        record_id, last_fetched=now,
        fetch_error=f"{what} — press Try again whenever you like"[:500])


def _distill_reference_row(record_id: str, attempt: int = 0) -> None:
    """Fetch a saved reference and write down what it establishes.

    Off the request thread, always. Never raises: a reference that cannot be
    read is recorded as one -- `fetch_error` is shown in the settings screen,
    because a reference that silently stopped working is worse than none.

    WHAT IS RECORDED HAS TO BE TRUE. Every failure below used to land in one
    of two places: a bare "HTTP 429", or the sentence "that page had nothing
    usable on it — a login wall, a paywall, or a page about something else",
    which also turned the reference off. Most of the time neither was what had
    happened. A rate limit, a site that refused this reader, a consent prompt,
    a bot check and our own summariser being unavailable are all "we have not
    seen the page", not "the page is no good" -- so they say which one it was,
    they leave the reference on, and the ones that time can fix are tried
    again. Only a page we actually read and found nothing in is a verdict.
    """
    row = db.expert_knowledge_get(record_id)
    if not row:
        return
    now = datetime.now(timezone.utc)
    try:
        page = reference_fetch.fetch(row["url"])
        text = reference_fetch.readable_text(page)
    except reference_fetch.TemporaryFailure as exc:
        _reference_not_now(record_id, attempt, now, str(exc)[:300])
        return
    except reference_fetch.Blocked as exc:
        # The site refused this reader. Nobody has seen the page, so nothing
        # is claimed about it -- and no retry, because ninety seconds will not
        # change a 403.
        db.expert_knowledge_update(record_id, last_fetched=now,
                                   fetch_error=str(exc)[:500])
        return
    except (reference_fetch.UnsafeURL, ValueError) as exc:
        # The link itself is wrong -- not https, unresolvable, a PDF, too big.
        # That IS about the reference, and it is the seller's to fix.
        db.expert_knowledge_update(record_id, last_fetched=now,
                                   fetch_error=str(exc)[:500], enabled=False)
        return
    except Exception as exc:  # noqa: BLE001 - a reference is optional
        log.info("reference fetch failed for %s: %s", record_id,
                 type(exc).__name__)
        _reference_not_now(record_id, attempt, now,
                           f"could not read the page ({type(exc).__name__})")
        return

    wall = reference_fetch.unreadable_reason(page, text)
    if reference_fetch.too_thin(text):
        # Nothing came back worth summarising. Say WHICH wall it was, rather
        # than spending a model call on a consent banner and then reporting
        # the model's shrug as a fact about the page.
        _reference_not_now(record_id, attempt, now,
                           wall or "there was almost no text on the page")
        return

    result = claude_ai.distill_reference(
        text, note=row.get("note", ""), subject=row.get("expert", ""))
    if result is None:
        # The summariser did not run: no key, an overloaded model, a reply we
        # could not parse. Ours to own, and it used to be reported to the
        # seller as a paywall on their page.
        _reference_not_now(record_id, attempt, now,
                           "we couldn’t summarise the page just now")
        return
    if not result.get("usable"):
        # The one real verdict: we read the page and there was nothing on it
        # to learn from. Off, with the reason the model actually gave.
        because = result.get("reason") or wall
        db.expert_knowledge_update(
            record_id, last_fetched=now, distillate="", enabled=False,
            fetch_error=("we read the page, but there was no reference "
                         "material on it to learn from"
                         + (f" — {because}" if because else ""))[:500])
        return
    db.expert_knowledge_update(record_id, last_fetched=now, distilled_at=now,
                               distillate=result["summary"], fetch_error="")
    log.info("reference: %s distilled (%d chars)", record_id,
             len(result["summary"]))


@app.get("/api/profile")
def get_profile(request: Request) -> dict:
    """The logged-in user's profile + eBay connection summary for Settings."""
    user = deps.signed_in_user(request)
    acct = db.get_ebay_account(user["id"]) or {}
    connected = bool(acct.get("refresh_token"))
    return {
        "user": {"email": user["email"],
                 "display_name": user.get("display_name", "")},
        "ebay": {
            "connected": connected,
            "username": acct.get("ebay_username", "") if connected else "",
            "email": acct.get("ebay_email", "") if connected else "",
            "ship_from_postal": acct.get("ship_from_postal", ""),
            "policies_set": bool(acct.get("fulfillment_policy_id")
                                 and acct.get("payment_policy_id")
                                 and acct.get("return_policy_id")),
            "location_set": bool(acct.get("merchant_location_key")),
        },
    }


@app.post("/api/profile")
def save_profile(request: Request, payload: dict) -> dict:
    """Save profile customizations (currently: display name)."""
    uid = deps.signed_in_uid(request)
    display_name = str(payload.get("display_name", "")).strip()[:80]
    updated = db.update_user(uid, display_name=display_name)
    if not updated:
        raise HTTPException(503, "Couldn't save your profile — try again shortly.")
    return {"ok": True, "user": {"email": updated["email"],
                                 "display_name": updated["display_name"]}}


# Prefs the client may set, with sane bounds. Everything is optional; empty
# string / 0 means "no default".
_PREF_FIELDS = {
    "package_weight_lb": (float, 0, 150),
    "package_weight_oz": (float, 0, 15.9),
    "package_length_in": (float, 0, 120),
    "package_width_in": (float, 0, 120),
    "package_height_in": (float, 0, 120),
    "quantity": (int, 1, 999),
    "condition": (str, None, None),  # "" = let the AI decide
    # How the AI prices drafts and comp suggestions: "quick_flip" (low end,
    # sell fast), "median" (typical market), "long_sale" (high end, patient).
    "pricing_strategy": (str, None, None),
    # The solid colour a cutout is put on, "#rrggbb"; "" (or unset) is white,
    # which is what eBay and every marketplace expect. Honoured by every path
    # that composites -- Photoroom, a picture's border, and a mask made on the
    # seller's device -- so one pile never comes back in two colours.
    "cutout_background": (str, None, None),
    # Promote every newly published listing at eBay's recommended ad rate.
    # OFF unless the seller explicitly saved it on: Promoted Listings Standard
    # takes a percentage of the sale, and neither silence nor an unreadable
    # preference is agreement to a fee (see ebay_provider.auto_promote_enabled,
    # which is where that decision is actually made). This comment used to say
    # "Missing = ON", which is what the code did before P1-06 — left here it is
    # an invitation to restore it.
    "auto_promote": (int, 0, 1),
    # Accept Best Offer on every new listing, with no minimum: eBay sends the
    # seller every offer to accept or decline. OFF unless explicitly saved on
    # — see services/listing_sync.offers_terms, which is where the decision
    # is actually made, and which also explains why it never touches a listing
    # that is already live.
    "allow_offers": (int, 0, 1),
    # Opt every new listing into eBay International Shipping: the seller
    # posts to eBay's US hub with a domestic label and eBay carries the sale
    # abroad. OFF unless explicitly saved on, and off means the listing says
    # nothing about it -- eBay and the seller's own policies decide, exactly
    # as before the switch existed. See listing_sync.international_shipping_
    # enabled for the decision, and why a live listing is never touched.
    "ebay_international_shipping": (int, 0, 1),
    # Best Offer limits, as a percentage of the asking price, applied to each
    # NEW listing at publish (ebay_trading._best_offer_prices turns them into
    # eBay's BestOfferAutoAcceptPrice / MinimumBestOfferPrice). 0 = no limit
    # of that kind: with neither set, every offer reaches the seller, which
    # is what "Allow offers" promised before these existed. eBay has no
    # account-level home for these, which is why they live here.
    "best_offer_auto_accept_pct": (float, 1, 100),
    "best_offer_auto_decline_pct": (float, 1, 100),
    # The ad rate auto-promote runs at. 0 = eBay's suggested rate for each
    # listing, and NO promotion where eBay suggests none -- see
    # ebay_provider.promote for why a rate nobody was quoted is never used.
    # eBay's floor for Promoted Listings Standard is 2%.
    "auto_promote_rate": (float, 2, 100),
}
_PRICING_STRATEGIES = {"", "quick_flip", "median", "long_sale"}
# Settings no longer shows the package weight and size defaults (they only
# ever applied to a draft the AI left at zero, which the prompt forbids), but
# the keys stay honoured by _apply_listing_defaults so a row that carries them
# keeps meaning what it did.


@app.get("/api/prefs")
def get_prefs(request: Request) -> dict:
    """The user's new-listing defaults (weight/dims/quantity/condition)."""
    uid = deps.signed_in_uid(request)
    return {"prefs": db.get_prefs(uid)}


_OFFER_LIMITS_INVERTED = (
    "Auto-decline has to be below auto-accept — otherwise every offer "
    "would be declined before you saw it.")


@app.patch("/api/prefs")
@app.post("/api/prefs")
def save_prefs(request: Request, payload: dict) -> dict:
    """Save new-listing defaults. Only known fields are stored, clamped to
    sane ranges; they pre-fill every future AI draft.

    PATCH and POST are the same handler: the write has always merged into
    the saved row and ignored keys it does not know, so a Settings control
    that saves itself the moment it changes sends one key and nothing else is
    touched. The alias just says so in the method.
    """
    uid = deps.signed_in_uid(request)
    clean: dict = {}
    for key, (typ, lo, hi) in _PREF_FIELDS.items():
        if key not in payload:
            continue
        raw = payload.get(key)
        if typ is str:
            value = str(raw or "").strip()[:40]
            if key == "pricing_strategy" and value not in _PRICING_STRATEGIES:
                continue  # unknown strategy — ignore rather than store garbage
            if key == "cutout_background":
                colour = cutouts.parse_colour(value) if value else None
                if value and colour is None:
                    continue  # not "#rrggbb" — ignore rather than store garbage
                value = cutouts.colour_hex(colour) if colour else ""
            clean[key] = value
            continue
        try:
            num = float(raw or 0)
            # "inf" made int() raise OverflowError (a 500) and "nan" slipped
            # through min/max -- both compare false -- into the stored prefs.
            if not math.isfinite(num):
                raise ValueError(raw)
            val = typ(num)
        except (TypeError, ValueError):
            val = typ(0) if typ is float else lo
        clean[key] = min(max(val, lo), hi) if val else val
    if not clean:
        raise HTTPException(400, "No settings provided.")
    if "best_offer_auto_accept_pct" in clean or \
            "best_offer_auto_decline_pct" in clean:
        # The two limits are checked against each other as they WILL be
        # saved, which means reading the half this request does not carry.
        # Read strictly: a row that cannot be read cannot be validated
        # against, and the StorageUnavailable it raises is the same 503 the
        # GET answers with -- never a guess that the other limit is unset.
        would_be = {**db.get_prefs(uid), **clean}
        accept = float(would_be.get("best_offer_auto_accept_pct") or 0)
        decline = float(would_be.get("best_offer_auto_decline_pct") or 0)
        if accept and decline and decline >= accept:
            raise HTTPException(400, _OFFER_LIMITS_INVERTED)
    merged = db.save_prefs(uid, clean)
    # `clean` is non-empty by the check above, so a merge that landed always
    # comes back non-empty: `{}` here means the write did not happen. It used
    # to be reported as `{"ok": true}` unless there was no database AT ALL,
    # which left one case answering success -- the row gone between the
    # session check and this write. A failed write now raises from db.py; this
    # covers the rest.
    if not merged:
        raise HTTPException(
            503,
            "No database configured — defaults need DATABASE_URL set."
            if not db.enabled()
            else "We couldn’t save your defaults just now — nothing was "
                 "changed. Try again in a moment.")
    return {"ok": True, "prefs": merged}


# ---- saved listing views -----------------------------------------------
#
# A saved view is a NAME for a question: which tab of the listings pipeline,
# plus the filters applied on top of it ("Nike under $20", "auctions with no
# photos"). The seller builds one on the Sell screen and it is theirs from
# then on, on every device they sign in from.
#
# What a view must never be is a snapshot of the listings it matched, and the
# storage is where that is decided: this endpoint persists the QUESTION and
# nothing else, so a view called "Needs photos" empties itself as the photos
# get taken instead of going stale the first time it is used.
_MAX_LISTING_VIEWS = 20
_VIEW_NAME_MAX = 40
# Per view, once serialised. A guard on the users row, not a product limit —
# the real filter set is a few hundred bytes, and the frontend's own cap
# (lib/listingFilters.TEXT_MAX) keeps every text field to 60 characters.
_VIEW_JSON_MAX = 4096
# How many keys one filter set may carry, and how long a stored string may be.
_VIEW_FILTER_KEYS = 32
_VIEW_VALUE_MAX = 80
_VIEW_LIST_MAX = 40


def _clean_view_filters(raw: object) -> dict:
    """One view's filters, bounded but NOT vocabulary-checked.

    Deliberately structural rather than a whitelist of filter names. The
    filter set is the frontend's vocabulary (lib/listingFilters) and it is
    where every value is validated on the way in and again on the way out —
    `normalizeFilters` drops anything it does not recognise, so a stale or
    hand-crafted key reaches no predicate. Mirroring that list here would put
    the same vocabulary in two languages, where the only way it can end is
    out of step: add a filter, forget the Python copy, and the server
    silently drops the seller's new filter from every view they save.

    So what this enforces is the thing the server actually owns — that the
    blob stays small, flat and JSON — and the meaning stays in one place.
    """
    if not isinstance(raw, dict):
        return {}
    out: dict = {}
    for key, value in list(raw.items())[:_VIEW_FILTER_KEYS]:
        name = str(key)[:40]
        if isinstance(value, bool) or value is None:
            out[name] = value
        elif isinstance(value, (int, float)):
            out[name] = value
        elif isinstance(value, str):
            out[name] = value[:_VIEW_VALUE_MAX]
        elif isinstance(value, list):
            out[name] = [str(v)[:_VIEW_VALUE_MAX]
                         for v in value[:_VIEW_LIST_MAX]
                         if isinstance(v, (str, int, float))]
        # Anything else (a nested object, a set of objects) is dropped: a
        # filter set is flat, and a place to store arbitrary nesting on the
        # users row is a place for a payload to live.
    return out


def _clean_listing_views(raw: object) -> list:
    """The whole strip, bounded. Unnamed views are dropped — a pill nobody
    can read is one nobody can delete either."""
    views: list = []
    seen: set = set()
    for item in (raw if isinstance(raw, list) else [])[:_MAX_LISTING_VIEWS * 2]:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()[:_VIEW_NAME_MAX]
        if not name:
            continue
        vid = str(item.get("id") or "")[:64] or secrets.token_hex(8)
        if vid in seen:          # two views with one id is a delete that
            continue             # removes the wrong one
        view = {
            "id": vid,
            "name": name,
            "tab": str(item.get("tab") or "active")[:24],
            "filters": _clean_view_filters(item.get("filters")),
            # The order the view was saved in (frontend lib/listingSort), or
            # "" for one that never asked for an order. Opaque here, like the
            # filters: the client decides what a sort id means and falls back
            # to its default for one it does not know.
            "sort": str(item.get("sort") or "")[:24],
            "created_at": str(item.get("created_at") or "")[:40],
        }
        if len(json.dumps(view)) > _VIEW_JSON_MAX:
            continue
        seen.add(vid)
        views.append(view)
        if len(views) >= _MAX_LISTING_VIEWS:
            break
    return views


@app.get("/api/listing-views")
def listing_views(request: Request) -> dict:
    """The seller's saved listing views."""
    uid = deps.signed_in_uid(request)
    # Strict: this screen REPORTS what is saved, and `[]` from a failed read
    # is a claim that the seller has saved nothing — the same mistake as
    # rendering a failed /api/listings as an empty store.
    return {"views": _clean_listing_views(db.saved_listing_views(uid, strict=True))}


@app.put("/api/listing-views")
def put_listing_views(request: Request, payload: dict) -> dict:
    """Replace the seller's saved views with the ones sent.

    The whole strip, not one view: saving and deleting are both edits to a
    short list the client already holds, and a per-view endpoint would need
    its own merge rules for a race that a single write does not have.
    """
    uid = deps.signed_in_uid(request)
    views = _clean_listing_views((payload or {}).get("views"))
    if not db.save_listing_views(uid, views):
        raise HTTPException(
            503,
            "No database configured — saved views need DATABASE_URL set."
            if not db.enabled()
            else "We couldn’t save your views just now — nothing was changed. "
                 "Try again in a moment.")
    return {"ok": True, "views": views}


# Moved to marketplaces/ebay_provider.py with the publish pipeline; the local
# name keeps the sync routes below unchanged.
_auto_promote_enabled = ebay_provider.auto_promote_enabled
_auto_promote_settings = ebay_provider.auto_promote_settings


def _load_prefs(uid: Optional[str]) -> dict:
    """The user's saved prefs, or {} — fetched once per logical operation and
    passed into the helpers below, so one identify doesn't pay the same
    Postgres round trip twice (and a bulk batch doesn't pay it per item).

    Best-effort deliberately, and the one place it is right to be: these
    values PRE-FILL a draft the seller is about to edit. Missing them costs
    them a typed weight, where refusing would fail the identify they are
    waiting on. `GET /api/prefs` — the screen that REPORTS what is saved —
    takes the strict read instead.
    """
    if not uid:
        return {}
    return db.get_prefs_best_effort(uid) or {}


def _pricing_strategy(uid: Optional[str], prefs: Optional[dict] = None) -> str:
    """The account's pricing strategy ("" when unset/anonymous). Never raises."""
    if not uid:
        return ""
    try:
        if prefs is None:
            prefs = _load_prefs(uid)
        value = str(prefs.get("pricing_strategy") or "")
        return value if value in _PRICING_STRATEGIES else ""
    except Exception:  # noqa: BLE001 - prefs are optional
        return ""


# How far under the market a fresh draft's own price may sit before the comps
# overrule it. The identify pass prices from the PHOTOS ALONE — it never sees a
# comparable listing — so its number is a guess, and the guess it makes when it
# cannot pin the item down is a low one. That is the expensive direction to be
# wrong in: an underpriced listing sells within the hour at a number nobody can
# take back, and a hand-signed piece drafted at $85 is gone before the seller
# reads the draft.
#
# 0.6 = "less than 60% of what the cheapest quarter of comparable listings
# ask". Deliberately not 1.0: comps are ASKING prices on a keyword match, a
# fair draft often sits under them on purpose (condition, a quick-flip
# strategy), and overruling every such draft would make the number no more
# honest, just higher. This fires on the drafts that are wrong by an order of
# magnitude, not the ones that are merely keen.
UNDERPRICE_RATIO = float(os.getenv("UNDERPRICE_RATIO", "0.6") or 0.6)
# The kill switch for the lookup itself: one eBay Browse call per drafted
# item, which a 50-item bulk batch multiplies. On by default — a draft priced
# without ever asking the market is the bug this exists to close.
DRAFT_PRICE_COMPS = (os.getenv("DRAFT_PRICE_COMPS", "1").strip().lower()
                     not in ("0", "false", "no", "off"))
# How much of the title the fallback comp search keeps when the whole thing
# matched nothing. Five words is the identifying head the title rule puts
# first (brand/artist, model or work, what the thing is) without the specifics
# that make a search return zero.
_COMP_QUERY_WORDS = 5
# The floor under a still-new item, as a fraction of the retail price printed
# on its own tag. A NWT branded garment does not resell for a third of its
# MSRP, and a draft that says it does has not read a soft market — it has
# misread the item. Below where such a piece really trades (the prompt tells
# the model half to three-quarters of retail), because this is the "that
# cannot be right" line and not a second opinion on a keen price — but not so
# far below that it misses what it exists for: the shirt that prompted it was
# tagged $130 and drafted at $49, which is 38%, and a floor tuned to catch
# only a fifth would have watched it go out.
#
# It is never applied on its own judgment alone: _price_against_retail caps it
# at what comparable listings actually ask, so a fraction of a tag can never
# price an item above the market that is really there.
RETAIL_FLOOR_RATIO = float(os.getenv("RETAIL_FLOOR_RATIO", "0.45") or 0.45)


# --- research: what the item IS, looked up rather than remembered ----------
#
# The identify pass is a memory test over photos. It has now cost this seller
# two items in the expensive direction: a hand-signed Fanch Ledan lithograph
# drafted as a "Fanch Ledan style lithograph" at $85, and a genuine Beatles
# butcher cover called a "replica" that sold for $22 and was worth $7,000+.
# Both are the same failure — the model half-recognized something, hedged, and
# the hedge became the listing.
#
# So a draft that shows any sign of turning on an identification now gets
# looked UP (claude_ai.research_item: Claude with the server-side web search
# tool over the same photos). What comes back is advice under strict rules,
# below: it may name a work, fill a blank, raise a price and raise a question.
# It may never downgrade an item, lower a price, or overwrite something the
# seller can already see is right.
#
# OFF unless asked for, ON THE CLAUDE BACKEND. There, the lookup is a second
# vision call with up to RESEARCH_MAX_SEARCHES web searches inside it, run as
# a server-tool loop that pauses and resumes — sequentially, INSIDE the
# identify request, with the seller (or the whole bulk batch) waiting on it.
# The gate below catches most of a thrift store ("edition", "rare", "book",
# "record", "glass"...), so the morning it shipped on "auto" every identify
# went from seconds to a minute or more and the app read as broken.
#
# The Google backend is where that cost stops being the deciding factor: the
# grounded lookup is ONE generateContent call that searches server-side and
# comes back with the pages it read attached. That is the "fix that lets it
# run without holding the draft hostage" this note has been waiting for, so
# the resolved default follows the backend — see research_pass(). An explicit
# RESEARCH_PASS still wins over both, in either direction.
RESEARCH_PASS = os.getenv("RESEARCH_PASS", "").strip().lower()


def research_pass() -> str:
    """off | auto | always — the setting, or the backend's own default."""
    if RESEARCH_PASS:
        return RESEARCH_PASS
    return "auto" if config.identify_provider() == "google" else "off"

# Words in a draft that mean an identification decides the price. Any of them
# and the item gets looked up: this is the "is this the expensive one?" list.
_RESEARCH_SIGNALS = (
    "signed", "signature", "autograph", "inscribed", "numbered", "edition",
    "limited", "artist proof", "lithograph", "serigraph", "etching",
    "screenprint", "silkscreen", "giclee", "original painting", "oil on",
    "acrylic on", "watercolor", "sculpture", "provenance", "authenticity",
    "coa", "first edition", "first pressing", "first printing",
    "promo", "misprint", "error", "variant", "rookie", "graded", "psa",
    "hallmark", "sterling", "14k", "18k", "karat", "antique", "rare",
)
# ...and the hedges themselves, which are the model saying "I am not sure"
# in the one place it costs the most.
_RESEARCH_HEDGES = (
    "style of", " style ", "attributed", "manner of", "after ", "replica",
    "reproduction", "repro", "tribute", "homage", "copy of", "knockoff",
    "bootleg", "not original", "unauthorized", "unsigned",
)
# Categories where the same photo can be a $20 item or a $7,000 one.
_RESEARCH_CATEGORIES = (
    "art", "print", "painting", "poster", "sculpture", "collectible",
    "memorabilia", "autograph", "record", "vinyl", "music", "trading card",
    "sports card", "coin", "currency", "stamp", "antique", "comic", "book",
    "jewelry", "watch", "pottery", "glass",
)


# --- the art lookup: name the artist and the work ---------------------------
#
# A print by a known artist is worth what its NAME is worth, and the identify
# pass can only read a name that is printed on it. Prints by well-known
# artists were drafted as "vintage art print" -- a title no collector
# searches for -- because nothing on the print said who made it. So a draft
# that is artwork and does not yet name its artist is looked up: a reverse
# image search (Google Lens through SerpApi, when SERPAPI_KEY is set) says
# what the web already calls this picture, and a vision call with web search
# reads the print first, recognises the image second, takes those matches as
# leads, and confirms against a catalogue, a museum page or an auction record
# before naming anyone. Off with ART_LOOKUP=off.
#
# Gated on the draft being art, not on RESEARCH_PASS: that gate is wide (most
# of a thrift store trips it) and costs a minute per item, which is why it is
# off. This one is narrow, and it is the lookup the seller asked for.
ART_LOOKUP = os.getenv("ART_LOOKUP", "auto").strip().lower() or "auto"
# The art word lists, the category test and the "is this art" gate all live in
# services/experts/art/match.py. They were HERE, and match.py's own docstring
# records them as having moved -- but the copies were never deleted, so the
# app has been running two detectors that disagree.
#
# They disagree in one specific way, and it is the way that matters: match's
# `matches()` also reads MARKS ("edition of", "plate mark", "84/250" penciled
# in a margin) and the `art` flag services/orient.screen() already produced
# from the PHOTO. The copy below reads neither. So an item carrying nothing
# but an edition mark was drafted under the art rules by the registry -- which
# has always called match() -- and then refused the art lookup by this gate,
# which is the one pass that would have named the artist. A print with its
# edition number showing and no other art word in the title is not a rare
# item; it is the normal case for the margin of a signed print.
#
# Thin wrappers rather than call-site edits: `_artwork_category` and
# `_is_artwork` are what four call sites below and two test files name, and
# keeping the local name is this file's established idiom for a body that has
# moved (see the note above _auto_promote_enabled).
def _artwork_category(listing: Listing) -> bool:
    return art_match.category_is_art(listing)


def _is_artwork(listing: Listing, observations: str = "") -> bool:
    """Whether a draft is a picture with an artist behind it.

    Any score at all, rather than a threshold: this gates a $0.02 enrichment
    call, and the cost of missing a real piece (an unnamed artist on a listing
    that is live for a week) is far above the cost of looking at a film
    poster. WEAK -- the lone "poster"/"drawing" hit -- is deliberately enough,
    which is exactly what the bool this replaces did.
    """
    if card_service.handles(listing):
        # A trading card the card pass has identified is named by its own
        # record (player, set, number), not by an artist lookup -- an
        # "Artist Proof" parallel or a signed card is still a card.
        return False
    return art_match.matches(listing, observations) > NO_MATCH


def _artist_on(listing: Listing) -> str:
    """The artist the draft already names: the Artist specific, else the
    brand (the identify pass writes a maker there). "" for a placeholder."""
    for s in listing.item_specifics or []:
        if s.name.strip().lower() == "artist" and (s.value or "").strip():
            return s.value.strip()
    brand = (listing.brand or "").strip()
    return "" if brand.lower() in _GENERIC_MAKERS else brand


def _artwork_named(listing: Listing) -> bool:
    """Whether the draft already leads with its artist, unhedged. One that
    does read the name off the print and earned its title; the lookup is for
    the one that could not."""
    artist = _artist_on(listing)
    if not artist:
        return False
    title = (listing.title or "").lower()
    if any(h in title for h in _RESEARCH_HEDGES):
        return False
    return artist.split()[-1].lower() in title


# --- the primary identifier: Google image search in AI Mode ----------------
#
# What the item IS and what it SELLS for are Google's to say now, not a
# vision model's. A seller pointing the Google app at the thing in their hand
# got the right name and a higher, truer price every time, while the drafts
# here went out cheap: the photos-only pass names a lookalike and prices the
# lookalike, and nothing downstream could fix a name it never had.
#
# So the order is Google first (services/google_lookup): it runs at the
# guidance step, the seller approves its answer per item or corrects it, and
# the draft is written ABOUT that answer, with Google's range as a floor
# under its price. The grounded research pass and the eBay keyword comps still
# run after it; like Google, each of them only ever raises (see _price_draft).
#
# The art lookup runs too. Google matched the IMAGE; it never saw
# this sheet's margin, so it cannot say "hand signed, 84/250" or that a mat is
# hiding the signature. That lookup runs on a print Google named, under
# Google's name, and writes only what the piece itself says. See
# _lookup_artwork.

# How long an approved answer stands for a re-draft of the same item. "Start
# over" a day later should write from what the seller approved; a month later
# the market has moved, and the price should be asked for again.
GOOGLE_LOOKUP_MAX_AGE = config.env_float("GOOGLE_LOOKUP_MAX_AGE_DAYS", 14.0) * 86400


def _google_on() -> bool:
    """The lookup is configured AND Google can be handed a photo URL (R2)."""
    return google_lookup.enabled() and objstore.enabled()


def _google_lookup_photo(session_id: str, path: Path, hint: str = "",
                         temporary: bool = False) -> dict:
    """Ask Google about one of `session_id`'s photos. Never raises.

    Google fetches the photo itself, so it needs a URL it can reach: the copy
    in the bucket. A per-item session is already mirrored there; a batch's
    staging pile never is (see delete_pending_photo), so for that one the
    photo goes up for the length of the call and comes straight back down —
    `temporary` — rather than leaving a copy of every pile in the bucket.
    """
    if not _google_on():
        return google_lookup.failed(
            "Image search isn't set up on this server.", hint)
    key, uploaded = "", False
    try:
        key = objstore.key_for(session_id, path.name)
        if not objstore.exists(key):
            if objstore.upload(path, key) is None:
                return google_lookup.failed("Couldn't send this photo to image search.", hint)
            uploaded = True
        url = objstore.url_for(key) or ""
    except Exception as exc:  # noqa: BLE001 - the draft is worth more
        log.info("google lookup: no fetchable URL for %s: %s", path.name, exc)
        return google_lookup.failed("Couldn't send this photo to image search.", hint)
    try:
        return google_lookup.lookup(url, hint)
    finally:
        if uploaded and temporary:
            try:
                objstore.delete(key)
            except Exception as exc:  # noqa: BLE001 - tidiness, not the work
                log.info("google lookup: couldn't drop the temporary copy of "
                         "%s: %s", path.name, exc)


def _google_for_draft(session_id: str, paths: list,
                      hint: str = "") -> Optional[dict]:
    """The Google answer this draft is written from, or None.

    The one the seller approved at the guidance step when there is one (saved
    beside the item's notes), so the draft is about the item they said yes
    to. Otherwise — Shop Mode, a stale answer, a lookup that failed at the
    question — Google is asked now, with the seller's last correction or
    their line about this item. None when Google is off or had no answer,
    which is the fallbacks' cue.
    """
    found = storage.load_lookup(session_id)
    try:
        age = time.time() - float((found or {}).get("at") or 0)
    except (TypeError, ValueError):
        age = GOOGLE_LOOKUP_MAX_AGE
    if found and age < GOOGLE_LOOKUP_MAX_AGE and google_lookup.usable(found):
        return found
    paths = [p for p in paths if p.is_file()]
    if not _google_on() or not paths:
        return None
    found = _google_lookup_photo(session_id, paths[0],
                                 (found or {}).get("hint") or hint)
    storage.save_lookup(session_id, found)
    return found if google_lookup.usable(found) else None


def _lookup_kwarg(found: Optional[dict]) -> dict:
    """`lookup=` for claude_ai.identify, only when Google answered — a draft
    without one is identified exactly as it always was."""
    return {"lookup": found} if found else {}


def _price_from_google(listing: Listing, found: Optional[dict]) -> Optional[dict]:
    """Hold a fresh draft's price up to Google's answer, in place.

    The floor is ONE number, on a .99 (google_lookup.top_price): for a used
    item the top of Google's used range — exactly the price the review card
    showed the seller and they approved — and for a new one the top of
    everything Google said. A used item with no used price from Google has no
    floor here; it is never priced off what it costs new. Also fills an empty
    brand from Google.

    It only ever RAISES, like every other pass that touches a draft's price
    (_research_draft, _price_against_comps, _price_against_retail), so the
    listing goes out at the approved price or above it, never under. It used
    to replace the model's number in either direction, at a point inside the
    condition's range that the account's strategy picked, and that is what
    sent drafts out cheap across the board: Google AI Mode's "used" range is
    wide and lumps in worn, incomplete and lesser versions, so its low end —
    where Quick Flip landed — and even its middle sat far under what the item
    sells for. An underpriced listing sells within the hour at a number nobody
    can take back; a high one is the seller's to lower after it fails to sell.

    Returns {"price"} (the floor) whenever Google gave a price, whether or not
    it moved the draft, so the retail floor can be capped by it; None when it
    gave none.
    """
    if not google_lookup.usable(found):
        return None
    _brand_from_google(listing, found)
    new = taxonomy.CONDITION_FAMILY.get(
        (listing.condition or "").strip().upper()) == "new"
    top = google_lookup.top_price(found, new=new)
    if not top:
        return None
    floor = charm_price(top)
    if floor is None:
        return None
    was = listing.price
    under = was is None or float(was) < floor
    if under:
        listing.price = floor
    log.info("draft price: google %s -> %.2f (%s top $%.2f%s)",
             "none" if was is None else f"{float(was):.2f}",
             float(listing.price), "new" if new else "used", top,
             "" if under else ", draft already above")
    return {"price": floor}


def _brand_from_google(listing: Listing, found: Optional[dict]) -> None:
    """Fill an empty brand from Google's answer, in place."""
    if not google_lookup.usable(found):
        return
    brand = str(found.get("brand") or "").strip()
    if brand and not (listing.brand or "").strip() \
            and brand.lower() not in ("none", "unknown", "n/a", "unbranded"):
        listing.brand = brand[:65]


# The most a price typed at the review step may be. A guard against a slip
# of the keyboard ($4999 for $49.99 is still allowed; $49,999,999 is not),
# not a judgement on what anything is worth.
_SELLER_PRICE_MAX = 1_000_000.0


def _price_draft(listing: Listing, found: Optional[dict], uid: Optional[str],
                 prefs: Optional[dict] = None,
                 seller_price: Optional[float] = None,
                 session_id: str = "") -> None:
    """Price a fresh draft, in place. Every step here only RAISES the price
    the draft was written with — none of them lowers it:

      * Google's one price: the top of its used range for a used item (the
        price the seller approved on the review card), the top of its whole
        answer for a new one;
      * the eBay comps, which overrule a draft far under what comparable
        listings ask. They run whether or not Google answered, because a low
        Google range is exactly the case they exist to catch;
      * the retail-tag floor, capped by the highest market either of those
        found, so a fraction of a tag never prices an item above what it
        actually sells for.

    Unless the seller typed a price for the item on the review step
    (`seller_price`): that is theirs, exactly, and none of these passes runs
    over it — a price the seller types is the one thing in this app nothing
    rewrites.

    A single trading card the card pass identified is priced by its own
    comps instead (services/cards/pricing): the general passes below search
    by title and only raise, which on a card is exactly how a PSA 10's sales
    set the floor under a PSA 8. The seller's typed price wins there too."""
    if card_service.handles(listing):
        if seller_price:
            _brand_from_google(listing, found)
        google_price = (google_lookup.top_price(found, new=False)
                        if google_lookup.usable(found) else None)
        if card_service.price(listing, session_id=session_id,
                              strategy=_pricing_strategy(uid, prefs),
                              seller_price=seller_price,
                              google_price=google_price):
            return
    if seller_price:
        _brand_from_google(listing, found)
        listing.price = round(float(seller_price), 2)
        log.info("draft price: %.2f, typed by the seller at the review step",
                 listing.price)
        return
    google = _price_from_google(listing, found) or {}
    comps: dict = {}
    _price_against_comps(listing, uid, prefs, market_out=comps)
    market: dict = {}
    highs = []
    for answer in (google, comps):
        try:
            top = float(answer.get("high") or answer.get("price") or 0)
        except (TypeError, ValueError):
            top = 0.0
        if top > 0:
            highs.append(top)
    if highs:
        market = {"high": max(highs)}
    _price_against_retail(listing, market)


def _reverse_image_leads(session_id: str, path) -> list[dict]:
    """What a reverse image search says about one photo, as leads for the
    lookup. The engine fetches the image itself, so it needs a URL it can
    reach: the copy in the bucket. The upload path mirrors every optimized
    photo there; one the mirror has not reached yet is uploaded here, the
    way the reclaim pass backfills. [] without SERPAPI_KEY or the bucket."""
    if not imagesearch.enabled() or not objstore.enabled():
        return []
    try:
        key = objstore.key_for(session_id, path.name)
        if not objstore.exists(key) and objstore.upload(path, key) is None:
            return []
        url = objstore.url_for(key)
    except Exception as exc:  # noqa: BLE001 - a lead is optional
        log.info("art lookup: no fetchable URL for %s: %s", path.name, exc)
        return []
    return imagesearch.reverse_image(url) if url else []


def _expert_references(expert: str, uid: str = "") -> list:
    """The reference links this account may read for `expert`.

    Best-effort by contract, like every other enrichment: a reference is a
    nice-to-have and a draft is worth more than one, so a database that is
    unreachable means no references rather than no draft.

    The rows come back as experts.base.Reference objects, which exist to keep
    the owner's NOTE and the fetched page's DISTILLATE apart all the way to
    the prompt -- see experts/knowledge.
    """
    if not db.enabled():
        return []
    try:
        rows = db.expert_knowledge_for(expert, uid)
    except Exception as exc:  # noqa: BLE001 - a draft beats a reference
        log.info("references unavailable for %s: %s", expert, exc)
        return []
    return [Reference(expert=r.get("expert", expert), url=r.get("url", ""),
                      note=r.get("note", ""),
                      distillate=r.get("distillate", ""),
                      scope=r.get("scope", "account"))
            for r in rows]


def _lookup_artwork(listing: Listing, image_paths: list, session_id: str = "",
                    observations: str = "",
                    tags: Optional[list] = None,
                    uid: str = "",
                    google: Optional[dict] = None) -> Optional[dict]:
    """Name the artist and the work behind a drafted print, in place.

    Runs when the draft is artwork and does not yet lead with its artist --
    and ALSO when it does because Google named it (`google`, the answer the
    draft was written from). Google's name stands then: the lookup is asked
    to read the piece rather than attribute it, and _apply_artwork may not
    replace the title or the brand. It still writes what only the photos
    say -- "Hand Signed", "Numbered 84/250", Framed/Matted, the mat's
    caution -- and flags a signature that reads another name or a spelling
    the roster would correct. Google is no use for those: it matched the
    image, not this sheet's margin. A draft that named its artist from the
    photos alone, with no Google answer, is skipped as it always was.

    What it may do, at medium or high confidence: fill an empty brand and a
    blank Artist specific with the artist; at high confidence, replace a
    title that names neither the artist nor the work with one that leads
    with both (at medium, suggest that title in a note); and add what the
    seller must check -- an edition number, a pencil signature, a blind
    stamp. What it may never do: demote a print, touch a price, or overwrite
    a title that already names the artist. Never raises.

    `tags` are the boxes the identify pass drew -- on art, the signature,
    the edition number, a chop, the labels on the back. Their zoomed crops
    ride the lookup beside the whole frames, because a pencil signature is
    a few pixels tall in a whole frame and legible in its crop.
    """
    if ART_LOOKUP == "off" or not config.anthropic_ready():
        return None
    if not _is_artwork(listing, observations):
        return None
    keep_name = _artwork_named(listing)
    if keep_name and not google_lookup.usable(google):
        return None
    known = ""
    if keep_name:
        known = str(google.get("identified") or "").strip() \
            or f"a work by {_artist_on(listing)}"
    paths = [p for p in image_paths if p.is_file()]
    if not paths:
        return None
    leads = _reverse_image_leads(session_id, paths[0]) if session_id else []
    try:
        crops = claude_ai.tag_crops(paths, tags) if tags else []
    except Exception as exc:  # noqa: BLE001 - the whole frames still go
        log.info("art lookup: no crops: %s", exc)
        crops = []
    log.info("art lookup: %r with %d reverse-image lead(s), %d crop(s)%s",
             (listing.title or "")[:60], len(leads), len(crops),
             " -- Google named it, reading the piece only" if keep_name else "")
    # `known` only when there is one, so a lookup with no Google answer calls
    # identify_artwork exactly as it always has.
    extra = {"known": known} if known else {}
    try:
        found = claude_ai.identify_artwork(paths, listing, leads=leads,
                                          observations=observations,
                                          crops=crops,
                                          references=_expert_references("art", uid),
                                          **extra)
    except Exception as exc:  # noqa: BLE001 - a draft is worth more than a lookup
        log.info("art lookup failed: %s", exc)
        return None
    if not found:
        return None
    return _apply_artwork(listing, found, keep_name=keep_name)


def _same_artist(a: str, b: str) -> bool:
    """Whether two spellings name one artist: "Hokusai" and "Katsushika
    Hokusai" do; "Hokusai" and "Hiroshige" do not. Accents and punctuation
    are not a difference: Google writes "Salvador Dali" where the roster
    writes "Salvador Dalí", and that is one man, not a question for the
    seller."""
    a, b = art_roster.normalise(a), art_roster.normalise(b)
    if not a or not b:
        return False
    return a == b or a in b or b in a or a.split()[-1] == b.split()[-1]


def _set_artist_specific(listing: Listing, artist: str, conf: str) -> bool:
    """Write the artist to the Artist specific when it is blank. eBay's art
    categories carry that aspect and buyers filter on it. Returns whether
    anything was written."""
    for s in listing.item_specifics:
        if s.name.strip().lower() == "artist":
            if (s.value or "").strip():
                return False
            s.value = artist
            s.confidence = conf
            return True
    listing.item_specifics.append(
        ItemSpecific(name="Artist", value=artist, confidence=conf))
    return True


# How the lookup's reading of the margin is understood. "hand signed in
# pencil, lower right" is a hand signature; "signed in the plate only" and
# "not visible in these photos" are not, and the second is a photo to ask
# for. The wording is the model's, so this reads for the words that decide
# it rather than for one phrasing.
_HAND_SIGNED_RE = re.compile(
    r"\b(hand[- ]?signed|pencil|ink|paint|signed (?:in|on|at|lower|upper|"
    r"bottom|top|verso|recto|centre|center|left|right|beneath|below))", re.I)
_NOT_HAND_SIGNED_RE = re.compile(
    r"\b(not visible|not signed|unsigned|no signature|cannot|can't|"
    r"in the (?:plate|stone|screen|image|print)|plate[- ]signed|printed|"
    r"facsimile|stamped signature|signature stamp)", re.I)
_NOT_VISIBLE_RE = re.compile(r"\b(not visible|cannot see|can't see|hidden|"
                             r"out of frame|not in (?:the )?(?:photos|frame))",
                             re.I)
# "84/250", "84 of 250" and "XX/L": this sheet's number over the edition
# size.
_EDITION_FRACTION_RE = re.compile(
    r"(?<![\d/])(\d{1,4})\s*(?:/|\s+(?:out\s+)?of\s+)\s*(\d{1,5})(?![\d/])")
_ROMAN_FRACTION_RE = re.compile(r"\b([IVXLCDM]{1,8})\s*/\s*([IVXLCDM]{1,8})\b")
# The proofs, by the letters collectors write them with. Case-sensitive,
# because "ea" and "pp" are syllables and "A/P" is not.
_PROOF_RE = re.compile(
    r"(?<![A-Za-z])(A\.?/?P\.?|E\.?/?A\.?|H\.?/?C\.?|P\.?/?P\.?|T\.?/?P\.?|"
    r"B\.?A\.?T\.?)(?![A-Za-z])")
# The names a year specific goes by across eBay's art categories. Filled
# only where the category already put a blank row on the draft: creating
# one under the wrong name is a specific eBay refuses.
_ART_YEAR_ASPECTS = ("year produced", "year manufactured", "date of creation",
                     "year of production")


def _fill_blank_specific(listing: Listing, name: str, value: str, conf: str,
                         create: bool) -> bool:
    """Write `value` to the specific `name` when it is blank. A row that
    holds a value keeps it -- the zoom pass read it off the margin at a
    resolution this pass did not, and the seller may have typed it. With
    `create`, a row that does not exist is added. Returns whether anything
    was written."""
    key = name.strip().lower()
    for s in listing.item_specifics:
        if s.name.strip().lower() == key:
            if (s.value or "").strip():
                return False
            s.value = value
            s.confidence = conf
            return True
    if not create:
        return False
    listing.item_specifics.append(
        ItemSpecific(name=name, value=value, confidence=conf))
    return True


def _art_markers(found: dict) -> dict:
    """What the lookup read off the margin, as facts: whether the piece is
    hand signed, the edition annotation as written, its size, and which of
    the two it could not see."""
    signature = str(found.get("signature") or "").strip()
    edition = str(found.get("edition") or "").strip()[:40]
    hand_signed = bool(signature and _HAND_SIGNED_RE.search(signature)
                       and not _NOT_HAND_SIGNED_RE.search(signature))
    fraction = _EDITION_FRACTION_RE.search(edition)
    roman = None if fraction else _ROMAN_FRACTION_RE.search(edition)
    # A proof is a proof even when it carries its own count ("A/P 3/20"):
    # the 20 is how many proofs were pulled, not the edition size.
    proof = bool(_PROOF_RE.search(edition))
    numbered = ""
    size = ""
    if fraction:
        numbered = f"{fraction.group(1)}/{fraction.group(2)}"
        size = "" if proof else fraction.group(2)
    elif roman:
        numbered = f"{roman.group(1)}/{roman.group(2)}"
    return {
        "hand_signed": hand_signed,
        "signature": signature,
        "numbered": numbered,
        "edition_size": size,
        "proof": proof,
        "signature_unseen": bool(signature and _NOT_VISIBLE_RE.search(signature)),
        "edition_unseen": bool(edition and _NOT_VISIBLE_RE.search(edition)),
    }


def _title_with_markers(title: str, markers: dict) -> str:
    """The title with "Hand Signed" and "Numbered 84/250" on it, when the
    lookup read them and the title does not already say so and the 80
    characters allow. They go on the END, after the artist, the work and
    the medium, which is where the title rule puts the words that price a
    piece; a title that cannot fit them is left alone rather than cut."""
    out = (title or "").strip()
    lower = out.lower()
    additions: list[str] = []
    if markers["hand_signed"] and "signed" not in lower:
        additions.append("Hand Signed")
    if markers["proof"] and "proof" not in lower:
        additions.append("Artist Proof" + (f" {markers['numbered']}"
                                           if markers["numbered"] else ""))
    elif markers["numbered"] and markers["numbered"] not in out \
            and "numbered" not in lower:
        additions.append(f"Numbered {markers['numbered']}")
    for add in additions:
        if out and len(out) + 1 + len(add) <= TITLE_MAX_CHARS:
            out = f"{out} {add}"
    return out


def _apply_art_markers(listing: Listing, found: dict, artist: str,
                       notes: list[str], margin_covered: bool = False) -> bool:
    """Write what the lookup read off the margin onto the draft: the
    Signed / Signed By / Edition Type / Edition Size specifics and a year
    written on the piece, each only where blank, and the title's "Hand
    Signed" and "Numbered 84/250". A mark the lookup could not see becomes
    the photo to ask for. These are readings of the photos, not of the
    web, so they do not wait on the attribution's confidence -- but they
    are written only from a plain reading, never from its absence: nothing
    here ever writes "No", "Open Edition" or "Reproduction". Returns
    whether anything was written."""
    m = _art_markers(found)
    create = _artwork_category(listing)
    written = False
    if m["hand_signed"]:
        written |= _fill_blank_specific(listing, "Signed", "Yes", "high", create)
        if artist:
            written |= _fill_blank_specific(listing, "Signed By", artist,
                                            "high", create)
    if m["proof"]:
        written |= _fill_blank_specific(listing, "Edition Type",
                                        "Artist Proof", "high", create)
    elif m["numbered"]:
        written |= _fill_blank_specific(listing, "Edition Type",
                                        "Limited Edition", "high", create)
        if m["edition_size"]:
            written |= _fill_blank_specific(listing, "Edition Size",
                                            m["edition_size"], "high", create)
    year = re.search(r"(?<!\d)(1[6-9]\d{2}|20\d{2})(?!\d)",
                     str(found.get("year") or ""))
    if year:
        for name in _ART_YEAR_ASPECTS:
            if _fill_blank_specific(listing, name, year.group(1), "medium",
                                    create=False):
                written = True
                break
    titled = _title_with_markers(listing.title, m)
    if titled != (listing.title or ""):
        log.info("art lookup: title %r -> %r (markers)", listing.title, titled)
        listing.title = titled
        written = True
    if (m["signature_unseen"] or m["edition_unseen"]) and not margin_covered:
        # ...unless something is KNOWN to be covering the margin, in which
        # case _apply_presentation says the same thing and says it better:
        # it names what is in the way and what to do about that specific
        # thing. Two near-identical asks read as boilerplate, and a seller
        # who skims the second one skims the one that mattered.
        what = " and ".join(w for w, unseen in (
            ("signature", m["signature_unseen"]),
            ("edition number", m["edition_unseen"])) if unseen)
        notes.append(f"Verify: the {what} could not be seen in these "
                     "photos -- photograph the lower margin close up, both "
                     "corners, and the back of the piece.")
    return written


# eBay's art categories carry these, and buyers filter on them. "Framing" is
# the one that matters: Art > Art Prints offers Framed / Matted / Ready to
# Hang / Unframed, and a print with no answer there is a print that does not
# come back in the filtered search a buyer is actually using.
_FRAMING_ASPECT = "Framing"
_FRAME_MATERIAL_ASPECT = "Frame Material"

# mount -> the word eBay's Framing aspect takes. Not every mount has one:
# rolled, shrink-wrapped and loose sheets are all "Unframed", and a stretched
# canvas is not a framing question at all, so it gets no answer rather than a
# wrong one.
_FRAMING_VALUE = {
    "framed": "Framed",
    "float_mounted": "Framed",
    "matted": "Matted",
    "rolled": "Unframed",
    "shrink_wrapped": "Unframed",
    "loose_sheet": "Unframed",
}


def _apply_presentation(listing: Listing, found: dict,
                        notes: list[str]) -> bool:
    """Write how the piece is presented onto the draft, and say what a mat is
    hiding.

    Three things, in ascending order of how much they matter:

    the structured field, which the editor shows and the packaging reads; the
    Framing and Frame Material specifics and a "Framed"/"Matted" on the title,
    which is what a buyer filters on; and THE CAVEAT, which is the reason the
    field exists at all. A mat covers the lower margin, the lower margin is
    where the signature and the edition number are, and a covered margin means
    the piece is not unsigned -- it is unseen. That caution is derived from the
    mat rather than from the model's phrasing, because a model that has
    already written "unsigned" into a description is not something this pass
    can retract.

    Returns whether anything was written.
    """
    presentation = art_presentation.from_lookup(found)
    if presentation is None:
        return False
    written = False
    if listing.presentation is None:
        listing.presentation = presentation
        written = True
    else:
        # The seller has been in the editor, or an earlier pass filled it.
        # Their answer stands: they are holding the frame and this is not.
        presentation = listing.presentation

    create = _artwork_category(listing)
    framing = _FRAMING_VALUE.get(presentation.mount, "")
    if framing:
        written |= _fill_blank_specific(listing, _FRAMING_ASPECT, framing,
                                        "high", create)
    if presentation.frame_material:
        written |= _fill_blank_specific(listing, _FRAME_MATERIAL_ASPECT,
                                        presentation.frame_material[:50],
                                        "medium", create)
    titled = _title_with_presentation(listing.title, presentation)
    if titled != (listing.title or ""):
        log.info("art lookup: title %r -> %r (presentation)",
                 listing.title, titled)
        listing.title = titled
        written = True

    # ...and the part that is not decoration.
    notes.extend(art_presentation.cautions(presentation))
    return written


def _title_with_presentation(title: str, presentation) -> str:
    """"Framed" or "Matted" on the end of the title, when it is not already
    there and the 80 characters allow.

    The same shape and the same budget as _title_with_markers, and for the
    same reason: the title rule puts the words that price a piece at the end,
    and a title that cannot fit one is left alone rather than cut.
    """
    out = (title or "").strip()
    lower = out.lower()
    word = {"framed": "Framed", "float_mounted": "Framed",
            "matted": "Matted"}.get(presentation.mount, "")
    if not word or word.lower() in lower:
        return out
    if out and len(out) + 1 + len(word) <= TITLE_MAX_CHARS:
        return f"{out} {word}"
    return out


def _respell_artist(text: str, reading: str, canonical: str) -> str:
    """`text` with the artist's name spelled the way the catalogues spell it.

    The lookup writes its proposed title from what it READ off the signature,
    so a title arrives saying "Salvadore Dali Lincoln in Dalivision" while the
    roster has already corrected the brand to "Salvador Dalí". Leaving that is
    the worst of both: the listing claims the right artist in the field nobody
    searches and the wrong spelling in the field everybody does.

    Case-insensitive and accent-insensitive on the way in, because the reading
    differs from the canonical form in exactly those ways; literal on the way
    out, because the canonical spelling is the point.
    """
    if not text or not reading or reading == canonical:
        return text
    pattern = re.compile(re.escape(reading), re.IGNORECASE)
    if pattern.search(text):
        return pattern.sub(canonical.replace("\\", "\\\\"), text, count=1)
    # The reading and the title may differ by accents alone ("Dali" against
    # "Dalí"), which re.IGNORECASE does not bridge.
    folded = art_roster.normalise(reading)
    for token in (folded, folded.split()[-1] if folded.split() else ""):
        if not token:
            continue
        loose = re.compile(r"\b" + r"\s+".join(re.escape(w) for w in token.split())
                           + r"\b", re.IGNORECASE)
        if loose.search(text):
            return loose.sub(canonical.replace("\\", "\\\\"), text, count=1)
    return text


def _apply_artwork(listing: Listing, found: dict,
                   keep_name: bool = False) -> Optional[dict]:
    """Fold a lookup's answer into the draft under _lookup_artwork's rules.
    Returns `found` when anything was applied or noted, else None.

    With `keep_name` the draft's artist is the one Google named and the
    seller approved, and it stands: the title and the brand are never
    replaced (the lookup's title becomes a suggestion), a blank brand or
    Artist specific is filled with the draft's own spelling, and a spelling
    the roster would correct is flagged, not rewritten. What the lookup read
    off the piece -- markers, presentation, what to verify -- is written
    exactly as it is for any other print."""
    conf = str(found.get("confidence") or "low").strip().lower()
    artist = str(found.get("artist") or "").strip()[:65]
    work = str(found.get("work") or "").strip()[:80]
    notes: list[str] = []
    respelled = ""
    # Notes about the LOOKUP's own reading of the name. Under keep_name they
    # are dropped: the draft's name is not the reading's, so "the draft uses
    # the catalogued spelling" would be untrue, and a reading that is not a
    # name changes nothing about a name the draft already has. What matters
    # then -- the reading naming someone else -- is the contested note below.
    reading_notes: list[str] = []
    # The roster's four answers about that name. It may fix a spelling and it
    # may refuse a string that is not a name at all; it may NEVER be the
    # reason a name is dropped, because a thousand artists is a rounding error
    # against the long tail and most of what a reseller finds is by somebody
    # no roster holds. See experts/art/roster.
    if artist:
        outcome, resolved, _entry = art_roster.resolve(artist)
        if outcome in (art_roster.CORRECTED, art_roster.KNOWN):
            if outcome == art_roster.CORRECTED:
                log.info("art lookup: artist %r -> %r (roster)", artist, resolved)
                reading_notes.append(art_roster.correction_note(artist, resolved))
            # The catalogued spelling -- in the TITLE as well as the brand,
            # because the title is the field a search actually reads. Kept as
            # a local rather than written back into `found`: this function
            # RETURNS found, callers compare it by identity, and a lookup's
            # own answer is not ours to rewrite.
            respelled = _respell_artist(str(found.get("title") or ""),
                                        artist, resolved)
            artist = resolved
        elif outcome == art_roster.UNVERIFIABLE:
            # A date, an edition fraction, a copyright line -- read off the
            # piece and handed back in the artist field. Not published as a
            # person, and not silently dropped either: the seller is told
            # what was read and where it probably belongs.
            log.info("art lookup: %r is not a name, not used as the artist",
                     artist)
            reading_notes.append(art_roster.unverifiable_note(artist))
            artist = ""
    if not keep_name:
        notes.extend(reading_notes)
    applied = False
    known = _artist_on(listing)
    contested = bool(artist and conf in ("medium", "high") and known
                     and not _same_artist(known, artist))
    if keep_name and not contested:
        # The spelling check on the name the draft carries. A flag and never
        # a rewrite: a near miss of a listed artist is usually a typo in a
        # signature reading, but Google read a web page, and two letters from
        # a listed name is as likely a different real artist. KNOWN counts
        # too, because the roster files the common misspellings ("Thomas
        # Kincade", "Picaso") as aliases. Only a different SURNAME is worth
        # the seller's time: "Dali" -> "Salvador Dali" completes a name the
        # buyer already finds.
        outcome, resolved, _entry = art_roster.resolve(known)
        if outcome in (art_roster.KNOWN, art_roster.CORRECTED) and \
                art_roster.surname(known) != art_roster.surname(resolved):
            notes.append(f"The draft names the artist “{known}”; the "
                         f"catalogues spell it “{resolved}”, which is "
                         "the spelling buyers search for. Check it against "
                         "the signature before publishing.")
    if contested:
        # The draft names someone else. Two attributions on one listing is a
        # question for the seller, not a coin for this pass to flip.
        notes.append(f"The lookup reads the artist as {artist}"
                     + (f" ({work})" if work else "")
                     + f"; the draft says {known} -- check which is right.")
    elif artist and conf in ("medium", "high"):
        # Under keep_name the lookup agrees with the draft (it is not
        # contested), so what is written is the draft's spelling of the man
        # -- Google's -- not the lookup's.
        name = known if keep_name else artist
        if (listing.brand or "").strip().lower() in _GENERIC_MAKERS:
            # Blank, or a placeholder -- including the case where the zoom
            # pass already read the artist into the Artist specific and
            # nothing carried it to the brand the title and search use.
            listing.brand = name
            applied = True
        has_row = any(s.name.strip().lower() == "artist"
                      for s in listing.item_specifics)
        if (has_row or _artwork_category(listing)) and \
                _set_artist_specific(listing, name, conf):
            applied = True
        current = listing.title or ""
        lower = current.lower()
        names_it = (name.split()[-1].lower() in lower
                    and (not work or work.lower() in lower))
        hedged = any(h in lower for h in _RESEARCH_HEDGES)
        proposed = (respelled or str(found.get("title") or "")
                    ).strip()[:TITLE_MAX_CHARS]
        if not proposed and work:
            proposed = f"{artist} {work}"[:TITLE_MAX_CHARS]
        if proposed and (hedged or not names_it) and proposed.lower() != lower:
            if conf == "high" and not keep_name:
                log.info("art lookup: title %r -> %r", current, proposed)
                listing.title = proposed
                applied = True
            else:
                notes.append(f"The lookup suggests this title: \u201c{proposed}\u201d.")
        if applied:
            # The artist is settled; the nag to find one is answered.
            listing.missing_info = [m for m in listing.missing_info
                                    if "artist" not in m.lower()]
    elif (artist or work) and not keep_name:
        # Not under keep_name: an unsure second opinion on a name Google
        # gave and the seller approved is noise on the draft, not a lead.
        reading = ", ".join(x for x in (artist, work) if x)
        notes.append(f"The lookup wasn't sure -- its best reading: {reading}")
    # The signature and the edition are read off the photos, and they are
    # written whatever the attribution's confidence: "hand signed, numbered
    # 84/250" is true of the sheet whoever signed it. Signed By takes the
    # artist only when the draft or the lookup settled one.
    settled = "" if contested else (
        known or (artist if conf in ("medium", "high") else ""))
    # Read the presentation BEFORE the markers, because whether a mat is
    # covering the margin decides which of the two passes gets to ask for it.
    presentation = listing.presentation or art_presentation.from_lookup(found)
    covered = bool(presentation is not None and presentation.hides_the_margin())
    if _apply_art_markers(listing, found, settled, notes, covered):
        applied = True
    # ...then written, after the markers, so the covered-margin caution sits
    # beside the signature and edition lines it is about.
    if _apply_presentation(listing, found, notes):
        applied = True
    for item in (found.get("verify") or [])[:3]:
        text = str(item or "").strip()
        if text:
            notes.append(f"Verify: {text}")
    sources = [str(u).strip() for u in (found.get("sources") or [])[:3] if u]
    if sources and (applied or notes):
        notes.append("Looked up from: " + ", ".join(sources))
    if notes:
        listing.missing_info = [*(listing.missing_info or []), *notes]
    if not (applied or notes):
        return None
    log.info("art lookup: %r by %r (%s confidence, applied=%s)",
             work or "?", artist or "?", conf, applied)
    return found


def _research_reason(listing: Listing, observations: str = "") -> str:
    """Why this draft needs looking up, or "" when it doesn't.

    Deliberately NOT "is the price high" — the whole problem is that the
    valuable items came back cheap. The gate is "does an identification decide
    what this is worth", which is a property of the item and of how sure the
    draft sounds, never of the number on it.
    """
    setting = research_pass()
    if setting == "off":
        return ""
    if setting == "always":
        return "always"
    haystack = " ".join([
        listing.title or "", listing.brand or "", listing.description or "",
        listing.condition_description or "", observations or "",
        " ".join(f"{s.name} {s.value}" for s in (listing.item_specifics or [])),
    ]).lower()
    for hedge in _RESEARCH_HEDGES:
        if hedge in haystack:
            return f"the draft hedged ({hedge.strip()!r})"
    for signal in _RESEARCH_SIGNALS:
        if signal in haystack:
            return f"attribution decides the price ({signal!r})"
    category = (listing.category_suggestion or "").lower()
    for landmine in _RESEARCH_CATEGORIES:
        if landmine in category:
            return f"category where a variant changes everything ({landmine!r})"
    return ""


def _research_draft(listing: Listing, image_paths: list,
                    observations: str = "", confidence: str = "") -> Optional[dict]:
    """Look a drafted item up and fold the findings in, in place.

    What the research may do:
      * name the item — replace a HEDGED title with the researched one, and
        fill an empty brand;
      * raise the price to the bottom of the researched range (never lower it,
        and never touch a price already above that floor);
      * add what the seller has to check, including the trap this exists for:
        the more valuable variant the photos cannot rule out.

    What it may never do: downgrade an item, lower a price, overwrite a title
    that is already specific, or replace the seller's own words. It is a
    second opinion with a source list, not an appraiser.

    Returns the research dict when something was applied, else None. Never
    raises — a draft is worth more than a lookup.
    """
    reason = _research_reason(listing, observations)
    if not reason:
        return None
    if not config.vision_ready():
        return None
    # A first pass that was SURE and hedged nothing has earned its answer;
    # research still runs on everything else, including "high" confidence on a
    # landmine category, because that is where a confident wrong answer costs
    # the most.
    log.info("research: looking up %r — %s (first pass was %s confidence)",
             (listing.title or "")[:60], reason, confidence or "unstated")
    try:
        paths = [p for p in image_paths if p.is_file()]
        found = claude_ai.research_item(paths, listing, observations=observations)
    except Exception as exc:  # noqa: BLE001 - best-effort by contract
        log.info("research failed: %s", exc)
        return None
    if not found:
        return None

    notes: list[str] = []
    conf = str(found.get("confidence") or "low").strip().lower()
    identified = str(found.get("identified") or "").strip()
    researched_title = str(found.get("title") or "").strip()[:TITLE_MAX_CHARS]
    hedged = any(h in (listing.title or "").lower() for h in _RESEARCH_HEDGES)

    # The title. A hedged title is the one thing research is allowed to
    # overwrite outright — "Fanch Ledan style lithograph" is not a title worth
    # protecting. Anything else only gets a suggestion the seller can take.
    if researched_title and conf in ("medium", "high"):
        # A Beanie Baby's title is the seller's format, not the lookup's: the
        # research pass is told so, and this holds it there either way.
        researched_title = (beanie.house_title(listing, researched_title)
                            or researched_title)
        if hedged:
            log.info("research: title %r -> %r", listing.title, researched_title)
            listing.title = researched_title
            beanie.retitle(listing)
        elif researched_title.lower() != (listing.title or "").lower():
            notes.append(f"The lookup suggests this title: “{researched_title}”.")
    maker = str(found.get("maker") or "").strip()
    if maker and not (listing.brand or "").strip() and conf in ("medium", "high"):
        listing.brand = maker[:65]

    # The price, one direction only.
    low = found.get("value_low")
    high = found.get("value_high")
    try:
        low = float(low) if low is not None else None
        high = float(high) if high is not None else None
    except (TypeError, ValueError):
        low = high = None
    if low and low > 0:
        basis = str(found.get("value_basis") or "researched comparables")[:120]
        span = f"${_money(low)}" + (f"-${_money(high)}" if high and high > low else "")
        # The floor as this app would price it (money.charm_price), and the
        # number the draft is measured against — so a raise to $24.99 does not
        # read as still-under-$25 and raise itself again on the next pass.
        floor = charm_price(low)
        if floor is not None and (listing.price is None or float(listing.price) < floor):
            was = listing.price
            listing.price = floor
            notes.append(
                f"Price raised to the bottom of what this looks worth ({span}, "
                f"{basis})" + (f" — the photos alone suggested ${_money(was)}."
                               if was is not None else "."))
        else:
            notes.append(f"For reference, the lookup puts this at {span} ({basis}).")

    # The trap. This is the whole point of the pass: the version of this item
    # that is worth 100x, and what would tell it apart.
    trap = str(found.get("high_value_variant") or "").strip()
    if trap:
        notes.append(f"CHECK BEFORE LISTING — {trap}")
    for item in (found.get("verify") or [])[:3]:
        text = str(item or "").strip()
        if text:
            notes.append(f"Verify: {text}")
    if identified and conf == "low" and not trap:
        notes.append(f"The lookup wasn't sure either — its best reading: {identified}")
    sources = [str(u).strip() for u in (found.get("sources") or [])[:3] if u]
    if sources and notes:
        notes.append("Looked up from: " + ", ".join(sources))
    if notes:
        listing.missing_info = [*(listing.missing_info or []), *notes]
    return found if notes else None


def _price_against_comps(listing: Listing, uid: Optional[str] = None,
                         prefs: Optional[dict] = None,
                         market_out: Optional[dict] = None) -> Optional[dict]:
    """Check a fresh AI draft's price against live eBay comps, in place.

    Two things this fixes, both of them the same bug from opposite ends:

      * the AI returned no price at all (the prompt now asks for null rather
        than a guess when the value turns on an attribution it cannot confirm)
        — the market fills it in; and
      * the AI returned a price far under what comparable listings ask, which
        is what "I could not really identify this" looks like in a number.

    It never LOWERS a draft's price: a high number is the seller's to reduce
    after it fails to sell, and the market only ever gets a vote here on the
    side that cannot be undone. Whatever it changes is said out loud in
    missing_info, so the editor flags it for a human instead of quietly
    swapping one confident-looking number for another.

    Best-effort and silent on failure: no eBay credentials, no comparable
    listings, or a lookup that errors all leave the draft exactly as drafted.
    Returns the comp suggestion it used, or None when nothing changed.

    `market_out`, when given, is filled with whatever the market said —
    INCLUDING the case where the draft's own number stood, which the return
    value cannot express and which is exactly when the retail floor runs next.
    Nothing may price an item above the market that is actually there, so the
    floor needs to see the comps even when the comps changed nothing.
    """
    if not (DRAFT_PRICE_COMPS and config.taxonomy_ready()):
        return None
    title = (listing.title or "").strip()
    if not title:
        return None
    strategy = _pricing_strategy(uid, prefs)

    def _ask(query: str, gtin: str = "") -> dict:
        try:
            data = pricing.suggest(query, category_id=listing.category_id or None,
                                   condition=listing.condition or None,
                                   strategy=strategy, gtin=gtin or None)
        except Exception as exc:  # noqa: BLE001 - a draft beats a comp
            log.info("draft price check skipped for %r: %s", query[:60], exc)
            return {}
        return (data or {}).get("suggestion") or {}

    # A good title is a bad search. The title rule packs it with the words that
    # identify THIS one piece — artist, work, edition, size — and a keyword
    # search for all of them together matches nothing, which is exactly the
    # answer a valuable one-off produces. So a full-title miss falls back to
    # the head of the title, which by that same rule is the maker/artist and
    # the item itself: "Fanch Ledan hand signed lithograph", not "... Interior
    # with Matisse 84/250 framed 24x30".
    # THE BARCODE FIRST, when the scan read one and its check digit agreed.
    # Everything below this is a keyword search, and a keyword search is a
    # guess about which listings are comparable: a good title names the
    # artist, the edition and the size, and a search for all of that at once
    # matches nothing. A UPC does not guess — it is the same product, so its
    # median is this item's price rather than the price of items that sound
    # like it. It is also the one query that works for an item whose title
    # this app got wrong.
    code, gtin = barcodes.listing_code(listing)
    best, query = {}, ""
    if gtin:
        best, query = _ask(title, gtin=gtin), f"UPC {gtin}"
    elif code:
        # An EAN or ISBN: Browse's product search takes a UPC only, but the
        # digits are exactly what a buyer pastes into eBay's search box, and
        # they match the same product there.
        best, query = _ask(code), code
    if not best.get("price"):
        best, query = _ask(title), title
    if not best.get("price"):
        # ART ASKS A BETTER QUESTION THAN THE HEAD OF ITS OWN TITLE.
        #
        # The rung below takes whatever the title happened to start with and
        # hopes it is the artist. Sometimes it is "Marc Chagall Le Bouquet";
        # sometimes it is "Vintage Framed Original". By the time pricing runs,
        # a drafted piece of art has been through the lookup and the roster,
        # so the artist, the medium and the edition are FIELDS -- and "what
        # does a Chagall lithograph go for" is the question the seller is
        # actually asking. Empty for everything that is not art, and then
        # nothing changes. See experts/art/comps.
        for rung in art_comps.comp_queries(listing):
            best, query = _ask(rung), rung
            if best.get("price"):
                break
    if not best.get("price"):
        head = " ".join(title.split()[:_COMP_QUERY_WORDS])
        if head and head != title:
            best, query = _ask(head), head
    market = best.get("price")
    low = best.get("low")
    if not market or market <= 0:
        return None
    if market_out is not None:
        market_out.update(best)
    was = listing.price
    if was is None:
        note = (f"Confirm the price — the AI wouldn't put a number on this one. "
                f"Comparable eBay listings ask ${_money(low or market)}-"
                f"${_money(best.get('high') or market)}.")
    elif low and float(was) < float(low) * UNDERPRICE_RATIO:
        note = (f"Confirm the price — the photos alone suggested "
                f"${_money(was)}, but comparable eBay listings ask "
                f"${_money(low)}-${_money(best.get('high') or market)}.")
    else:
        return None                       # the draft's own number stands
    listing.price = charm_price(market)
    # In front of the seller, not just in the log: this is a number that
    # changed under them, on the field where being wrong is unrecoverable.
    listing.missing_info = [*(listing.missing_info or []), note]
    log.info("draft price: %r %s -> %.2f from %d comps (%s)", query[:60],
             "none" if was is None else f"{float(was):.2f}",
             listing.price, best.get("count") or 0, best.get("basis") or "")
    return best


def _price_against_retail(listing: Listing,
                          market: Optional[dict] = None) -> Optional[float]:
    """Hold a still-new item's price above a fraction of its own printed MSRP.

    The last line of defence for the failure this whole path exists for: a
    Scotch & Soda shirt with the brand's $130 swing ticket still attached,
    drafted at $49. The tag was in the photo, in focus, and the app had
    nothing that could act on it — the number went into "what the seller
    paid" and was never looked at again.

    It runs AFTER the comp check, and it is the half the comp check cannot do.
    Comps only overrule a draft that is an order of magnitude under them
    (UNDERPRICE_RATIO), which is the right bar when the gap could be honest —
    a rough item, a quick-flip strategy. None of those excuses survives a tag
    that is still attached: a NEW item is like-for-like with the new comps it
    was matched against, and $49 against a $130 tag is not a reading of a soft
    market. Comps are also frequently silent here — no eBay credentials, no
    comparable listings, or a keyword query that matched nothing — and then
    the price printed on the item is the only evidence anyone has.

    `market`, when the comp lookup produced one, CAPS the floor: a fraction of
    a tag must never price an item above what comparable listings actually
    ask, because real listings for the real item beat any arithmetic on an
    MSRP. Where the market answered, it decides the ceiling and the tag only
    decides whether the draft was under it.

    Like the comp check it only ever raises, and a used item is not its
    business: a worn shirt genuinely does sell for a fifth of its tag, and the
    tag is not evidence about it. Whatever it changes is said in missing_info,
    so the seller reads it rather than being handed a different
    confident-looking number in silence. Returns the price it set, or None
    when it left the draft alone.
    """
    retail = listing.retail_price
    if not retail or float(retail) <= 0:
        return None
    # New only. taxonomy.CONDITION_FAMILY is the same table that stops a used
    # item being relabelled new, read here from the other side.
    if taxonomy.CONDITION_FAMILY.get(
            (listing.condition or "").strip().upper()) != "new":
        return None
    floor = float(retail) * RETAIL_FLOOR_RATIO
    # The market's ceiling, when there was a market. `high` is the comps' 75th
    # percentile — the top of where this item is actually being asked for, and
    # the most the tag is allowed to argue for.
    ceiling = (market or {}).get("high") or (market or {}).get("price")
    try:
        if ceiling and float(ceiling) > 0:
            floor = min(floor, float(ceiling))
    except (TypeError, ValueError):
        pass
    was = listing.price
    if was is not None and float(was) >= floor:
        return None
    listing.price = charm_price(floor)
    note = (f"Confirm the price — this is listed as new and its tag reads "
            f"${_money(retail)} retail, so "
            + ("the AI wouldn't put a number on it"
               if was is None else f"${_money(was)} looked too low")
            + f". Priced at ${_money(listing.price)} for now.")
    listing.missing_info = [*(listing.missing_info or []), note]
    log.info("draft price: retail floor %s -> %.2f (tag %.2f, cond %s, "
             "market ceiling %s)", "none" if was is None else f"{float(was):.2f}",
             listing.price, float(retail), listing.condition, ceiling or "none")
    return listing.price


def _money(value) -> str:
    """A price for a sentence: no decimals when it doesn't need them."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return "?"
    return f"{number:,.0f}" if number == int(number) else f"{number:,.2f}"


def _apply_listing_defaults(listing: Listing, uid: Optional[str],
                            prefs: Optional[dict] = None) -> Listing:
    """Fill gaps in a fresh AI draft from the user's saved defaults — the
    fields the photos can't tell us (package weight/dims, quantity) plus an
    explicit condition override. Never touches a field the AI populated."""
    if not uid:
        return listing
    if prefs is None:
        prefs = _load_prefs(uid)
    if not prefs:
        return listing
    def _f(key):  # noqa: E306
        try:
            return float(prefs.get(key) or 0)
        except (TypeError, ValueError):
            return 0.0
    if (listing.package_weight_lb or 0) + (listing.package_weight_oz or 0) <= 0 \
            and _f("package_weight_lb") + _f("package_weight_oz") > 0:
        listing.package_weight_lb = _f("package_weight_lb")
        listing.package_weight_oz = _f("package_weight_oz")
    dims = ("package_length_in", "package_width_in", "package_height_in")
    if all((getattr(listing, d) or 0) <= 0 for d in dims) \
            and all(_f(d) > 0 for d in dims):
        for d in dims:
            setattr(listing, d, _f(d))
    if int(prefs.get("quantity") or 0) > 1 and (listing.quantity or 1) <= 1:
        listing.quantity = int(prefs["quantity"])
    # Condition is an explicit "always use this" override (the Settings UI
    # defaults it to 'Let the AI decide' = empty).
    if (prefs.get("condition") or "").strip():
        listing.condition = str(prefs["condition"]).strip()
    return listing


@app.post("/api/profile/sync-ebay")
def sync_profile_from_ebay(request: Request) -> dict:
    """Auto-pull profile info from the connected eBay account: identity
    (username/email), business policies, and inventory location."""
    uid = deps.signed_in_uid(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    access = creds["access_token"]
    fields: dict = {}
    try:
        ident = ebay_auth.identity_display(ebay_auth.fetch_user_identity(access))
        # Only what eBay actually told us -- the connect callback's rule, for
        # its reason: identity_display answers "" for anything the response
        # left out (the email needs its own scope and is usually absent), and
        # "" is "we don't know", not a name. Written anyway, pressing "Sync
        # from eBay" erased a username and email the app already had, and a
        # blank username makes listing_sync.owns scope nothing.
        for column, value in (("ebay_username", ident["username"]),
                              ("ebay_email", ident["email"]),
                              ("ebay_user_id", ident.get("user_id"))):
            if value:
                fields[column] = value
    except Exception as exc:  # noqa: BLE001 - identity scope may be missing
        log.info("profile sync: identity fetch failed for %s: %s", uid, exc)
    # Only fill policy/location gaps — never overwrite explicit selections.
    acct = db.get_ebay_account(uid) or {}
    discovered = ebay_auth.fetch_policies_and_location(access)
    for key, val in discovered.items():
        if val and not acct.get(key):
            fields[key] = val
    if fields:
        db.save_ebay_account(uid, **fields)
    # Default the display name to the eBay username if none is set yet.
    user = auth.current_user(request) or {}
    if fields.get("ebay_username") and not user.get("display_name"):
        db.update_user(uid, display_name=fields["ebay_username"])
    return get_profile(request)


@app.post("/api/ebay/disconnect")
def ebay_disconnect(request: Request) -> dict:
    """Unlink the current user's eBay account so they can connect a different
    one (or the correct one, if the wrong account got linked)."""
    uid = deps.signed_in_uid(request)
    # Keep saved policy/location prefs so reconnecting the same account restores
    # them; a different account overwrites them on connect (see the callback).
    ebay_account.forget_verified(uid)
    _forget_store_categories(uid)
    if not db.disconnect_ebay_account(uid):
        raise HTTPException(503, "Couldn't disconnect eBay just now — nothing "
                                 "changed. Try again in a moment.")
    # The sales recorded here were that account's; the next account pulls its
    # own (services/sale_events.refresh).
    db.clear_sale_events(uid)
    sale_events.forget(uid)
    return {"ok": True}


def _lookup_failed(doing: str, exc: Exception, status: int = 502) -> HTTPException:
    """A marketplace lookup that failed, said in a sentence a seller can use.

    P2-07's rule, applied to the four lookups the editor makes on nearly every
    listing. They handed `raise_for_status()`'s own words straight into a
    toast:

        eBay Taxonomy API error: Client error '401 Unauthorized' for url
        'https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/
        get_category_suggestions?q=vintage+levis' For more information check:
        https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/401

    — the deployment's API base, the exact call, the seller's own query and an
    MDN link, in place of anything they could do. It also read identically for
    a rate limit, an expired application token and a network blip, which are
    three different waits.

    The detail is not discarded; it goes to the log under `reference`, which
    comes back in the message so support can join the two. Same shape as the
    payments check and the token checkout above.

    `doing` names the marketplace on purpose. That is not the implementation
    detail this exists to remove — a seller listing on eBay knows the app
    talks to eBay, and knowing whose side the problem is on is most of what
    they wanted. What goes is the URL, the status line and the MDN link.
    """
    reference = deps.support_reference()
    log.warning("lookup failed (%s) [%s]: %s", doing, reference, exc)
    return HTTPException(status, _try_again(doing, reference))


def _try_again(doing: str, reference: str) -> str:
    """The sentence a failure the seller cannot act on gets, everywhere.

    The alternative was `f"Couldn't rotate that photo: {exc}"` -- Pillow's
    "cannot identify image file <_io.BytesIO object at 0x7f...>", an OSError
    with the volume's path in it, pydantic's URL -- at nine sites, against
    the rule _lookup_failed above already states. The detail goes to the log
    beside the reference; the reference comes back in the sentence.
    """
    # The reference rides IN the sentence: lib/api.js reads `detail` as a
    # string, so a structured body renders as "[object Object]".
    return (f"We couldn't {doing} just now. Try again in a moment — if it keeps "
            f"happening, quote {reference} to support.")


def _validation_summary(exc: Exception) -> str:
    """Pydantic's complaint, reduced to the field and the rule.

    The whole thing is "1 validation error for Listing\nprice\n  Input should
    be a valid number [type=float_parsing, input_value='abc', input_type=str]
    \n    For further information visit https://errors.pydantic.dev/...": the
    field and the rule are the part a seller can act on, and they are kept.
    """
    errors_of = getattr(exc, "errors", None)
    try:
        items = errors_of() if callable(errors_of) else None
    except Exception:  # noqa: BLE001 - a summary must not fail harder than the error
        items = None
    if not items:
        return "check it and try again."
    parts = []
    for item in items[:3]:
        loc = ".".join(str(x) for x in (item.get("loc") or ()))
        msg = str(item.get("msg") or "not accepted")
        parts.append(f"{loc}: {msg}" if loc else msg)
    return "; ".join(parts) + "."


@app.get("/api/ebay/payments-status")
def ebay_payments_status(request: Request) -> dict:
    """Live check of the connected eBay account's payments onboarding.

    Answers "did my bank account link actually work?": eBay reports the
    account as OPTED_IN to the payments program once payout setup is done.

    The answer is a product STATE, not eBay's HTTP response. This used to
    return the deployment's eBay environment, a raw status code and eBay's
    entire response body, and Settings put all three in a toast:

        Couldn't verify payments setup (production): eBay API error: 500
        {"errors":[{"errorId":20403,"domain":"ACCESS", ...}]}

    None of which a seller can act on. Worse, it did not distinguish the three
    answers that lead to three different buttons — wait, finish your bank
    setup, or reconnect the account — and `production` is deployment
    configuration on a route any signed-in seller can call.

    The raw detail is not discarded; it goes to the log under `reference`,
    which comes back to the seller so support can join the two.
    """
    deps.signed_in_uid(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "eBay is not connected for this account.")
    try:
        program = ebay_auth.fetch_payments_program(creds["access_token"])
    except Exception as exc:  # noqa: BLE001 - mapped below, never re-raised
        return _payments_failure_state(exc)

    status = str(program.get("status", "")).upper()
    if status == "OPTED_IN":
        return {"state": "ready", "opted_in": True,
                "message": "Payouts are set up on eBay — you can publish live "
                           "listings."}
    return {
        "state": "action_required", "opted_in": False,
        "message": "eBay hasn't finished setting up your payouts. Finish it "
                   "in eBay Seller Hub under Payments — bank verification "
                   "can take a day or two.",
    }


def _payments_failure_state(exc: Exception) -> dict:
    """Map a failed payments check to a state, and log what actually happened.

    The states exist because they lead to different next actions, and telling
    them apart is the whole value: "reconnect eBay" and "finish payout setup"
    are different buttons, and sending a seller to the wrong one costs them a
    support round trip.
    """
    reference = deps.support_reference()
    resp = getattr(exc, "response", None)
    status = getattr(resp, "status_code", 0) or 0
    log.warning("payments check failed [%s]: status=%s detail=%s",
                reference, status or type(exc).__name__,
                (getattr(resp, "text", "") or str(exc))[:600])

    if status in (401, 403):
        return {"state": "reconnect_required", "opted_in": False,
                "reference": reference,
                "message": "eBay wouldn't accept the connection. Reconnect "
                           "eBay in Settings and check again."}
    if status == 429 or status >= 500 or resp is None:
        # `resp is None` is a transport failure — a timeout or a refused
        # connection — which is the same answer as eBay being down: unknown,
        # try again. It is deliberately NOT reported as a problem with the
        # seller's account, which is what a generic error message implies.
        return {"state": "unavailable", "opted_in": False,
                "reference": reference,
                "message": "We couldn't reach eBay to check your payouts. "
                           "Nothing has changed — try again in a moment."}
    return {"state": "contact_support", "opted_in": False,
            "reference": reference,
            "message": ("eBay gave an answer we don't recognise. Nothing has "
                        f"changed. If it keeps happening, quote {reference} "
                        "to support.")}


# --- eBay marketplace account deletion notifications ------------------------
# eBay requires every *Production* keyset to expose this endpoint (developer
# portal -> Alerts & Notifications). eBay first validates it with a GET
# challenge, then POSTs a notification whenever an eBay user requests account
# deletion; we must ack with a 2xx.

def _deletion_endpoint_url(request: Request) -> str:
    """The endpoint URL eBay hashes: as registered in the portal, no query."""
    if config.EBAY_DELETION_ENDPOINT:
        return config.EBAY_DELETION_ENDPOINT
    return str(request.url.remove_query_params("challenge_code"))


@app.get("/api/ebay/account-deletion")
def ebay_account_deletion_challenge(request: Request, challenge_code: str = "") -> dict:
    """Answer eBay's endpoint-validation challenge.

    eBay calls GET <endpoint>?challenge_code=... and expects
    {"challengeResponse": sha256(challengeCode + verificationToken + endpointUrl)}.
    """
    if not config.EBAY_VERIFICATION_TOKEN:
        raise HTTPException(
            503,
            "EBAY_VERIFICATION_TOKEN is not set. Set it to the same value you "
            "entered on eBay's Alerts & Notifications page.",
        )
    if not challenge_code:
        raise HTTPException(400, "Missing challenge_code query parameter.")
    digest = hashlib.sha256(
        (challenge_code + config.EBAY_VERIFICATION_TOKEN
         + _deletion_endpoint_url(request)).encode("utf-8")
    ).hexdigest()
    return {"challengeResponse": digest}


@app.post("/api/ebay/account-deletion")
async def ebay_account_deletion_notice(request: Request) -> Response:
    """Verify, durably accept, and act on an account-deletion notification.

    This used to parse the body for a log line and return 200 to anything at
    all — no signature check, no use of the userId, and no deletion. That is
    both a compliance failure (eBay requires an app that stores eBay data to
    process these) and a trap: the moment such a handler starts deleting, an
    unauthenticated public URL becomes a remote account-wipe primitive. So
    verification and erasure land together, verification first.

    The order below is the whole design:

      1. Verify the signature over the RAW bytes. 412 if it does not verify —
         eBay's documented code for a failed validation.
      2. Record the notice durably. If that write fails, answer 503: eBay
         resends until it gets a 2xx and stops afterwards, so acknowledging a
         notice we did not record is a promise with nothing behind it.
      3. Only then answer 200, and erase.

    A redelivery of a notice already recorded is acknowledged immediately —
    eBay resends as a matter of routine, and doing the work twice is neither
    needed nor safe.
    """
    raw = await request.body()
    signature = request.headers.get("x-ebay-signature", "")

    try:
        # Off the event loop: verify fetches eBay's public key on a cache
        # miss and the record below is a Neon round trip, and eBay sends
        # these one or two a MINUTE. See the Stripe webhook for the same
        # reasoning.
        if not await run_in_threadpool(ebay_notify.verify, raw, signature):
            log.warning("ebay: rejected an unsigned/invalid account-deletion "
                        "notice from %s", request.client.host
                        if request.client else "?")
            return Response(status_code=412)
    except ebay_notify.KeyUnavailable as exc:
        # eBay's key could not be fetched. That is not a forged notice and
        # must not be refused as one: 503 asks eBay to send it again.
        log.warning("ebay: cannot verify deletion notice right now: %s", exc)
        return Response(status_code=503)

    try:
        payload = json.loads(raw)
    except Exception:  # noqa: BLE001 - signed but unparseable
        log.warning("ebay: signed account-deletion notice was not valid JSON")
        return Response(status_code=400)

    notif_id = ebay_deletion.notification_id_of(payload)
    subject = ebay_deletion.subject_of(payload)
    if not notif_id or not subject:
        # Signed by eBay but missing what identifies it. Refusing is right:
        # acknowledging would retire a notice we cannot act on.
        log.warning("ebay: deletion notice missing notificationId or userId")
        return Response(status_code=400)

    try:
        seen = await run_in_threadpool(
            db.record_deletion_notice, notif_id, subject,
            ebay_deletion.payload_digest(raw))
    except db.StorageUnavailable as exc:
        log.warning("ebay: could not record deletion notice %s: %s",
                    notif_id, exc)
        return Response(status_code=503)

    if seen == "duplicate":
        log.debug("ebay: deletion notice %s already accepted", notif_id)
        return Response(status_code=200)

    # Accepted. The erasure runs after the response so eBay is not held on a
    # multi-listing media purge; the row above is what makes that safe to do
    # out of band.
    def _erase() -> None:
        result = ebay_deletion.purge(subject, purge_media=_purge_session_images)
        db.finish_deletion_notice(notif_id, result["state"],
                                  result.get("error", ""))
        log.info("ebay deletion %s: state=%s users=%d listings=%d",
                 notif_id, result["state"], result["users"], result["listings"])

    deps.in_background(_erase, what="eBay account-deletion purge")
    return Response(status_code=200)


# Caps raised on request. A high bound stays so a pathological huge upload
# can't OOM the box; per-image dimension downscale (MAX_WORK_SIDE) bounds pixel
# memory regardless.
# What a seller is told when no vision backend is configured at all. Names
# BOTH keys: either one is enough to identify photos, and a message naming
# only Anthropic sent an operator with a Google key to buy a second one.
NO_VISION_BACKEND = ("No vision backend is configured (set GOOGLE_API_KEY or "
                     "ANTHROPIC_API_KEY); cannot identify images.")

MAX_UPLOAD_FILES = 40   # per single listing (eBay itself accepts up to 24 live)
MAX_BULK_FILES = 250    # per bulk batch (many items) — the supported batch size
MAX_UPLOAD_BYTES = 60 * 1024 * 1024  # per file
# ...and per BATCH. The per-file cap alone left the product unbounded: 250
# files x 60MB is 15GB of writes that a 1GB volume accepts one file at a time
# until it fills, breaking every other seller's upload on the way. 400MB is
# comfortably above a real batch -- the client re-encodes to 2000px before
# upload, so 250 photos land around 250MB -- and well under the free space the
# volume actually has.
MAX_BULK_BATCH_BYTES = 400 * 1024 * 1024


def _cutout_refused(exc: "bg_removal.Refused") -> HTTPException:
    return HTTPException(exc.status, str(exc))


def _start_cutouts(request: Request, photos: int):
    """Everything a request that asks for `photos` cutouts has to clear, in
    order: the seller has switched background removal on and has the room
    in this month's allowance (services/bg_removal), and then the token
    charge. Returns (reservation, spend) for _refund_cutouts. Raises the
    HTTPException that says which one stopped it, with nothing left counted
    or charged."""
    try:
        held = bg_removal.reserve(deps.uid(request), photos)
    except bg_removal.Refused as exc:
        raise _cutout_refused(exc) from exc
    try:
        spent = deps.charge_ai(request, "image_ai", units=photos)
    except Exception:
        held.release()
        raise
    return held, spent


def _refund_cutouts(spent: Optional[dict], held,
                    photos: Optional[int] = None) -> None:
    """Give back what `photos` cutouts that never happened were charged --
    the tokens and the month's count together -- or all of it when `photos`
    is None. "Only pay for AI that worked", applied to both."""
    if photos is None:
        tokens.refund(spent)
        if held is not None:
            held.release()
        return
    if photos <= 0:
        return
    if spent:
        tokens.refund(spent, units=photos * tokens.COSTS.get("image_ai", 1))
    if held is not None:
        held.release(photos)


def _cutout_colour(uid: Optional[str], prefs: Optional[dict] = None
                   ) -> tuple[int, int, int]:
    """The colour this seller's cutouts go on: their saved
    `cutout_background`, or white. Never raises -- a colour is never worth a
    photo."""
    try:
        if prefs is None:
            prefs = _load_prefs(uid)
        return cutouts.parse_colour(prefs.get("cutout_background")) or images.WHITE
    except Exception:  # noqa: BLE001
        return images.WHITE


def _wants_device(cutout: str, strip_bg: bool) -> bool:
    """Whether an upload asked for its backgrounds to be taken off ON THE
    SELLER'S DEVICE. That request comes as remove_bg=false plus
    cutout=device, deliberately: every consent, token and monthly-count gate
    reads remove_bg, and a device cutout passes none of them because it
    costs nothing and sends nothing anywhere. A server rolled back to before
    this existed reads the same request as "no cutout" -- never as a paid
    one."""
    return not strip_bg and (cutout or "").strip().lower() == "device"


def _cutout_fields(record: Optional[dict]) -> dict:
    """The job fields that say the device takes the backgrounds off, copied
    from `record` -- so every re-registration of a batch (a resume, a split)
    keeps asking for what the seller asked for."""
    if record and record.get("_cutout") == "device":
        return {"_cutout": "device", "cutout": "device"}
    return {}


def _record_pending(session_id: str, uid: Optional[str]):
    """An optimize on_result that writes each photo the device is to cut
    into the queue (db.cutout_photos) as soon as the pass finishes it."""
    def _on_result(dst: Path, result: dict) -> None:
        kind = result.get("bg_pending")
        if kind:
            db.cutout_mark([{"session_id": session_id, "name": dst.name,
                             "kind": kind}], uid)
    return _on_result


@app.post("/api/upload")
async def upload(
    request: Request,
    files: list[UploadFile] = File(...),
    remove_bg: str = Form("false"),
    pipeline: str = Form("false"),
    notes: str = Form(""),
    cutout: str = Form(""),
    ai: str = Form(""),
    card_scan: str = Form(""),
) -> dict:
    """Accept images, optimize them, and return a session id.

    cutout: "device" (with remove_bg false) asks for the backgrounds to come
    off on the seller's own phone or browser: free, nothing sent anywhere, no
    switch to turn on. The photo pass keeps each photo as shot and writes it
    into the device queue (bg_pending in optimize_results); the app finishes
    them through /api/cutout/apply. See _wants_device.

    remove_bg: when "true", each photo's background is removed and replaced
    with a solid white canvas before the usual optimization pass.

    pipeline: when "true", the request returns as soon as the originals are
    saved — optimization AND the identify chain then run as one background
    job ({session_id, job_id}; poll /api/bulk/status/{job_id}). The seller
    watches per-stage progress instead of a request that blocks through the
    whole photo pass; the old synchronous shape is unchanged when absent.

    notes: the seller's own comma-separated hints about what is in the photos
    ("one vintage ralph lauren polo, two lacoste polos different size color").
    Saved with the session rather than consumed here, so every later re-run of
    the identify chain — Start over most of all — gets the same hints the
    first pass did.

    card_scan: the card scanner's JSON account of the photos -- which is the
    card's front, back and slab label, and any code the device decoded off
    the label. Optional, checked (services/cards/service.parse_scan) and
    saved with the session; it tells the card pass this is a card and which
    photo to read for what. A decoded code is text, never fetched.
    """
    if not files:
        raise HTTPException(400, "No files uploaded")
    if len(files) > MAX_UPLOAD_FILES:
        raise HTTPException(400, f"Too many files (max {MAX_UPLOAD_FILES} per listing)")

    run_pipeline = _truthy(pipeline)
    if run_pipeline and not config.vision_ready():
        raise HTTPException(400, NO_VISION_BACKEND)
    # The AI gate (deps.ai_gate). A pipeline upload is AI drafting and passes
    # all of it (services/body_limit ran its first three steps before the
    # body, when the query string asked for the pipeline). A plain upload
    # asks nothing of AI and is never refused for it: its photo pass shows
    # the photos to the orientation screen only for a seller who has agreed,
    # within the photo_pass limit, and never with ai=off (the manual path).
    if run_pipeline:
        await run_in_threadpool(deps.ai_gate, request, "draft")
    elif not ai_guard.manual(ai):
        await deps.ai_screen(request, len(files))
    strip_bg = _truthy(remove_bg)
    device = _wants_device(cutout, strip_bg)
    # Uploading + optimizing stays free; background removal is switched on
    # per seller and metered per photo. Cleared before any disk work so a
    # seller who hasn't switched it on, is out of this month's allowance, or
    # is broke/logged out gets a clean 409/429/402/401 instead of a half-done
    # upload.
    held, spent = (await run_in_threadpool(_start_cutouts, request, len(files))
                   if strip_bg else (None, None))

    session_id = storage.new_session_id()
    orig = storage.original_dir(session_id)
    await run_in_threadpool(storage.save_notes, session_id,
                            listing_prompt.clean_seller_notes(notes))
    await run_in_threadpool(card_service.save_scan, session_id,
                            card_service.parse_scan(card_scan, len(files)))
    total = 0
    try:
        for i, f in enumerate(files):
            data = await f.read()
            total += len(data)
            refused = None
            if len(data) > MAX_UPLOAD_BYTES:
                refused = HTTPException(
                    400, f"'{f.filename or 'image'}' is too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)}MB per image)")
            elif total > MAX_BULK_BATCH_BYTES:
                # The per-request bound the bulk route already has. Per-file
                # and per-count caps alone let one anonymous request write
                # 40 x 60MB = 2.4GB onto a 1GB volume shared by every seller.
                refused = HTTPException(
                    413, f"That's over {MAX_BULK_BATCH_BYTES // (1024 * 1024)}MB "
                         "of photos in total. Upload fewer at a time.")
            if refused is not None:
                await run_in_threadpool(_refund_cutouts, spent, held)
                # The files already written are an orphan session otherwise,
                # left for the three-hour sweep.
                await run_in_threadpool(storage.purge_session, session_id)
                raise refused
            suffix = Path(f.filename or f"upload_{i}").suffix or ".jpg"
            # Off the event loop: a 40-photo batch is hundreds of MB of
            # synchronous write() syscalls, and while they run nothing else on
            # the machine is served — including the /media requests eBay itself
            # makes at publish time. (The Pillow pass below was already
            # offloaded for the same reason; this loop was missed.)
            await run_in_threadpool(
                (orig / f"src_{i:03d}{suffix}").write_bytes, data)
    except OSError as exc:
        # Disk full / write failure — same friendly answer as the bulk path,
        # not a raw 500; drop the partial session rather than leaving an orphan.
        # No cutout ever ran, so the background-removal charge goes back too.
        await run_in_threadpool(_refund_cutouts, spent, held)
        await run_in_threadpool(storage.purge_session, session_id)
        log.error("upload: disk write failed (%s)", exc)
        raise HTTPException(
            507, "The server is out of storage space — try again shortly.") from exc

    if run_pipeline:
        # Everything slow — the Pillow/cutout pass and the identify chain —
        # runs as one background job; the client polls it with per-stage
        # progress. The identify charge is taken up front like
        # /api/identify-async does, so a broke caller 402s here (with the
        # bg-removal charge given back) instead of after the photo work.
        uid = await run_in_threadpool(deps.uid, request)
        try:
            identify_spent = await run_in_threadpool(deps.charge_ai, request, "identify")
        except HTTPException:
            await run_in_threadpool(_refund_cutouts, spent, held)
            await run_in_threadpool(storage.purge_session, session_id)
            raise
        job_id = storage.new_session_id()
        await run_in_threadpool(_register_bulk_job, job_id, {
            "id": job_id, "kind": "pipeline", "phase": "optimizing",
            "done": False, "error": None, "result": None,
            # The identify charge was taken above, before any work ran, and
            # is only ever refunded in full. Written down so a machine that is
            # killed rather than stopped doesn't take the only record of it
            # with it — see _settle_interrupted_jobs. The background-removal
            # charge deliberately is NOT here: it can be refunded in PART (one
            # photo's worth per failed cutout), and a partial refund is keyed
            # in the ledger by its amount, so settling one from a mirror after
            # the process died holding the running total can pay twice.
            "_refunds": tokens.receipts(identify_spent),
            # Which session this job's photos belong to. The job pauses for
            # the seller's notes and its worker returns, so the request that
            # brings the answer back has only the job id to go on -- and the
            # answer has to be saved with the session, not the job.
            "_session_id": session_id,
            # Whether the device is to cut these photos, carried so a split
            # of this upload into a batch keeps asking for the same thing.
            **({"_cutout": "device", "cutout": "device"} if device else {}),
        }, uid=uid)
        threading.Thread(
            target=_run_pipeline_job,
            args=(job_id, session_id, uid, strip_bg, spent, identify_spent,
                  held),
            kwargs={"device": device},
            daemon=True,
        ).start()
        log.info("pipeline job %s: started (session=%s, photos=%d)",
                 job_id, session_id, len(files))
        return {"session_id": session_id, "job_id": job_id}

    # Pillow work is CPU-bound and the R2 push is blocking I/O; run both off
    # the event loop so photo processing doesn't stall every other request.
    uid = await run_in_threadpool(deps.uid, request)
    colour = await run_in_threadpool(_cutout_colour, uid)
    opt_results = await run_in_threadpool(functools.partial(
        images.optimize_all, orig, storage.optimized_dir(session_id),
        strip_bg or device, device=device, background=colour,
        on_result=_record_pending(session_id, uid) if device else None))
    optimized = await run_in_threadpool(storage.list_optimized, session_id)
    if not optimized:
        await run_in_threadpool(_refund_cutouts, spent, held)
        errs = "; ".join(r["error"] for r in opt_results if r.get("error"))
        raise HTTPException(
            400,
            "Could not process the uploaded image(s)"
            + (f": {errs}" if errs else ". Unsupported or corrupt file format."),
        )
    # Photos whose cutout failed (Photoroom found no item, or couldn't be
    # reached) kept their background — give those back.
    bg_failed = sum(1 for r in opt_results if r.get("bg_error") or r.get("error"))
    if strip_bg and bg_failed:
        await run_in_threadpool(_refund_cutouts, spent, held, bg_failed)
    # Mirror the optimized images to R2, but don't make the user wait for it:
    # the photos are already on the volume and /media serves the local copy,
    # so nothing on screen or on the way to eBay needs the bucket to have them
    # yet. Anything this misses (a restart mid-push) gets picked up by the
    # reclaim pass, which uploads what the bucket is missing before it frees
    # anything.
    deps.in_background(objstore.upload_optimized, session_id,
                       storage.optimized_dir(session_id), optimized,
                       what="R2 push (upload)")
    return {
        "session_id": session_id,
        "optimized": optimized,
        "optimize_results": opt_results,
    }


@app.post("/api/upload-more/{session_id}")
async def upload_more(
    session_id: str,
    request: Request,
    files: list[UploadFile] = File(...),
    remove_bg: str = Form("false"),
    cutout: str = Form(""),
) -> dict:
    """Add more photos to an existing listing. Saves the files, then optimizes
    each into the session under non-colliding names as a JOB the client polls;
    the job's result carries the new filenames, so the client can append them
    to the listing's image order.

    A job, like every other upload path, and later than the rest of them: this
    one kept running the orientation pass (a vision call) and the cutouts
    (single-flight inference, queued behind whatever bulk batch holds the
    lock, on a model that takes a minute to warm) inside the request. A
    seller adding four photos to a listing waited on a spinner for the length
    of all of that, and past the client's deadline the request was abandoned
    with the work still running -- "adding photos is taking forever / not
    working". The request now returns the moment the originals are on disk.
    """
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    if not files:
        raise HTTPException(400, "No files uploaded")
    # What this listing already HAS, which is not the same as what is on the
    # volume. The reclaim pass frees local copies once it has verified them in
    # R2 (_offload_to_r2) and /media serves them from the bucket afterwards --
    # so an offloaded listing listed ZERO photos on disk. The next index then
    # restarted at 000, the new photos were optimized over the old names, and
    # the job's objstore.upload_optimized wrote them to the SAME keys: the
    # seller's first photos replaced in the bucket, permanently, while the
    # client appended names it already had and the publish handed eBay one
    # photo twice. The cap a line below was wrong for the same reason -- an
    # offloaded photo counted as none, so a listing could be pushed past
    # eBay's limit.
    #
    # The union of the record and the disk, which is what merge_listings
    # already derives its own next index from. The per-photo edit routes solve
    # the same problem the other way, by rehydrating the bytes first
    # (_ensure_local); adding photos needs only the NAMES, and the draft that
    # holds them is never offloaded.
    rec = await run_in_threadpool(db.get_listing_best_effort, session_id)
    recorded = await run_in_threadpool(_listing_image_order, session_id, rec)
    on_disk = await run_in_threadpool(storage.list_optimized, session_id)
    existing = sorted(set(recorded or []) | set(on_disk), key=storage.natural_key)
    if len(existing) + len(files) > MAX_UPLOAD_FILES:
        raise HTTPException(400, f"That would exceed {MAX_UPLOAD_FILES} photos on this listing.")
    strip_bg = _truthy(remove_bg)
    device = _wants_device(cutout, strip_bg)
    # Keep the spend record: every failure path below has to give the tokens
    # back, exactly as /api/upload does ("only pay for AI that worked").
    held, spent = (await run_in_threadpool(_start_cutouts, request, len(files))
                   if strip_bg else (None, None))

    start = max((storage.image_index(n) for n in existing), default=-1) + 1

    orig = storage.original_dir(session_id)
    # Save every new file first, then hand the whole pile to one job.
    staged: list[tuple[int, Path]] = []
    for j, f in enumerate(files):
        data = await f.read()
        if len(data) > MAX_UPLOAD_BYTES:
            await run_in_threadpool(_refund_cutouts, spent, held)
            raise HTTPException(
                400, f"'{f.filename or 'image'}' is too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)}MB per image)")
        idx = start + j
        suffix = Path(f.filename or f"add_{idx}").suffix or ".jpg"
        src = orig / f"add_{idx:03d}{suffix}"
        try:
            await run_in_threadpool(src.write_bytes, data)
        except OSError as exc:
            await run_in_threadpool(_refund_cutouts, spent, held)
            raise HTTPException(
                507, "The server is out of storage space — try again shortly.") from exc
        staged.append((idx, src))
    uid = await run_in_threadpool(deps.uid, request)
    if rec is None and uid:
        # Photos added to an id with no listing row yet: the id is recorded as
        # this seller's, so nobody else holding it can write to it before its
        # first row exists (deps.assert_session_owner reads it back).
        await run_in_threadpool(db.record_session_owner, session_id, uid)
    job_id = storage.new_session_id()
    # The background-removal charge is deliberately NOT written to the job
    # mirror: it can be refunded in PART (one photo's worth per failed
    # cutout), and a partial refund is keyed in the ledger by its amount, so
    # settling it from a mirror after the process died could pay twice. Same
    # reasoning as the upload pipeline's job.
    await run_in_threadpool(_register_bulk_job, job_id, {
        "id": job_id, "kind": "upload_more", "phase": "optimizing", "done": False,
        "error": None, "result": None, "session_id": session_id,
        "total_photos": len(staged), "current": 0,
    }, uid=uid)
    threading.Thread(
        target=_run_upload_more_job,
        args=(job_id, session_id, staged, strip_bg, spent, held),
        kwargs={"device": device, "uid": uid},
        daemon=True,
    ).start()
    return {"job_id": job_id, "running": True, "total": len(staged)}


def _run_upload_more_job(job_id: str, session_id: str,
                         staged: list[tuple[int, Path]], strip_bg: bool,
                         spent: Optional[dict], held=None,
                         device: bool = False,
                         uid: Optional[str] = None) -> None:
    """Background worker for "Add photos": the optimize/cutout pass with
    live per-photo progress, then the R2 push. The result is what the
    synchronous route used to answer with."""
    opt_dir = storage.optimized_dir(session_id)
    try:
        _bulk_set(job_id, phase="optimizing", current=0,
                  total_photos=len(staged), beat=time.time())
        results = images.optimize_batch(
            [(src, opt_dir / f"img_{idx:03d}.jpg") for idx, src in staged],
            strip_bg or device,
            progress=lambda done, total: _bulk_set(
                job_id, current=done, total_photos=total, beat=time.time()),
            device=device, background=_cutout_colour(uid),
            on_result=_record_pending(session_id, uid) if device else None)
    except OSError as exc:
        _refund_cutouts(spent, held)
        if getattr(exc, "errno", None) == errno.ENOSPC:
            freed = reclaim_space(aggressive=True)
            log.warning("upload-more %s hit a full volume; reclaimed %.1f MB",
                        job_id, freed / 1e6)
        log.warning("upload-more %s: optimize failed: %s", job_id, exc)
        _bulk_set(job_id, done=True, phase="failed", error=(
            "The server ran out of photo storage — try again shortly."))
        return
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        _refund_cutouts(spent, held)
        reference = deps.support_reference()
        log.warning("upload-more %s: optimize failed [%s]: %s",
                    job_id, reference, exc)
        _bulk_set(job_id, done=True, phase="failed",
                  error=_try_again("process those photos", reference))
        return
    new_names: list[str] = []
    # Photos whose cutout failed (Photoroom found no item, or couldn't be
    # reached) kept their background, so they owe nothing — counted the same
    # way /api/upload does.
    bg_failed = 0
    for (idx, src), res in zip(staged, results):
        if res.get("error"):  # skip a bad file, keep the rest
            log.warning("upload-more: couldn't process %s: %s",
                        src.name, res["error"])
            bg_failed += 1
            continue
        new_names.append(f"img_{idx:03d}.jpg")
        if res.get("bg_error"):
            bg_failed += 1
    if not new_names:
        _refund_cutouts(spent, held)
        _bulk_set(job_id, done=True, phase="failed",
                  error="Could not process the uploaded image(s).")
        return
    if strip_bg and bg_failed:
        _refund_cutouts(spent, held, bg_failed)
    deps.in_background(objstore.upload_optimized, session_id, opt_dir, new_names,
                       what="R2 push (upload-more)")
    log.info("upload-more: session=%s added=%d", session_id, len(new_names))
    # The new photos go onto the listing HERE, under the row lock, appended
    # once each. The client used to attach them itself with a save of its
    # whole copy when it saw this job end -- so a phone that slept through
    # the job left processed photos on no listing, and one that didn't put
    # its minutes-old copy over whatever changed meanwhile. The answer
    # carries the list as stored, and the revision, for the client to adopt,
    # and says `attached: True` -- the client looks for that word, and without
    # it falls back to reading the listing and saving it whole.
    attached = listing_writes.append_images(session_id, new_names,
                                            user_id=uid, store=db)
    # optimize_results carries each photo's bg_error, exactly as /api/upload
    # returns it: a photo that kept its background has to be SAID, or the
    # seller is left wondering why two photos look nothing like the others.
    # And its turn, for the same reason the other way round: a photo the
    # orientation pass turned is a photo the seller did not see change.
    _bulk_set(job_id, done=True, phase="done", result={
        **({"attached": True, "images": list(attached.get("images") or []),
            **listing_writes.revision_of(attached)} if attached else {}),
        "added": new_names, "optimized": storage.list_optimized(session_id),
        "optimize_results": [
            {"file": f"img_{idx:03d}.jpg", "bg_error": res.get("bg_error"),
             "rotated": res.get("rotated", 0),
             **({"bg_pending": res["bg_pending"]} if res.get("bg_pending") else {})}
            for (idx, _src), res in zip(staged, results)
            if not res.get("error") and (res.get("bg_error") or res.get("rotated")
                                         or res.get("bg_pending"))]})


@app.post("/api/edit-image")
async def edit_image(
    request: Request,
    session_id: str = Form(...),
    name: str = Form(...),
    file: UploadFile = File(...),
) -> dict:
    """Overwrite one optimized image with a user-edited version (from the
    in-browser background clean-up tool). Re-encodes through Pillow to a clean
    JPEG so eBay always gets a valid file, and re-pushes to R2 if configured.

    session_id/name are form fields (not URL path segments) so an empty value
    can't fall through to the static handler and surface as an opaque 405.
    """
    session_id = (session_id or "").strip()
    name = (name or "").strip()
    if not session_id or not name:
        log.warning("edit-image: missing session_id=%r or name=%r", session_id, name)
        raise HTTPException(400, "Lost track of which photo to save — reopen the clean-up editor.")
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    path = _photo_path(session_id, name)
    if path is None or not await run_in_threadpool(_ensure_local, session_id, name, path):
        log.warning("edit-image: image not found (session=%s name=%s)", session_id, name)
        raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")
    data = await file.read()
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(400, "Edited image too large")

    def _save() -> None:
        from io import BytesIO
        from PIL import Image
        img = Image.open(BytesIO(data))
        # From the header, before a pixel is decoded: this is a client's file,
        # and a small PNG can decode to gigabytes (see images.MAX_PIXELS).
        images.check_pixels(img)
        img.load()
        # Every edit is a new version — the outgoing working copy is snapshot
        # to history first (never destroyed), then atomically replaced so a
        # concurrent reader (eBay fetching /media, or a thumbnail request)
        # never sees a half-written JPEG.
        #
        # Flattened onto WHITE, not `.convert("RGB")`: a bare convert paints
        # every transparent pixel black, and a cutout saved from the studio
        # with any transparency left in it reached the listing as an item on
        # a black field. And written through images.write_jpeg, whose temp
        # name is unique per thread: the fixed `<name>.tmp` this used to write
        # let two saves of one photo interleave into one corrupt file.
        storage.snapshot_image(session_id, name)
        images.write_jpeg(img, path, quality=88)

    try:
        await run_in_threadpool(_save)
    except images.TooLarge as exc:
        raise HTTPException(413, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        reference = deps.support_reference()
        log.warning("edit-image: could not process (session=%s name=%s) [%s]: %s",
                    session_id, name, reference, exc)
        raise HTTPException(
            400, _try_again("save that edited photo", reference)) from exc
    # When R2 is the source eBay fetches from, a failed re-push means the live
    # listing would keep the OLD photo — surface it instead of reporting success.
    if objstore.enabled():
        url = await run_in_threadpool(
            objstore.upload, path, objstore.key_for(session_id, name))
        if not url:
            log.warning("edit-image: R2 re-push failed (session=%s name=%s)", session_id, name)
            raise HTTPException(
                502, "Saved locally, but couldn’t update the stored copy eBay "
                     "uses. Try saving again in a moment.")
    await run_in_threadpool(db.touch_listing, session_id)  # bump updated_at so list thumbnails refetch
    # The seller's own edit wins: a cutout still waiting for their device
    # must not land on top of it.
    await run_in_threadpool(db.cutout_retire, session_id, name,
                            "edited in the studio")
    log.info("edit-image saved: session=%s name=%s", session_id, name)
    return {"ok": True, "name": name}


@app.post("/api/image/restore-original")
async def image_restore_original(
    request: Request,
    session_id: str = Form(...),
    name: str = Form(...),
) -> dict:
    """Put one photo back to the shot the seller uploaded.

    The uploads live in the session's original/ directory and, until this
    route existed, nothing in the app could reach them. That was survivable
    only for as long as the photo pass never damaged a photo — and it does:
    the background remover handed a photograph of a PICTURE segments what the
    picture depicts, keeps the tree and the boat, and deletes the artwork
    around them (services/images._MIN_LARGEST_REGION, and the report that
    produced it). The guard there stops that shipping again. This is for the
    photos it already shipped, and for every future case where the pass does
    something the seller simply does not want: the good copy was on the
    server the whole time, and their only option was to delete the tile and
    re-upload a photo we already had.

    Re-optimized rather than copied: the output still has to be sized for
    eBay, upright, and stripped of the EXIF that carries the seller's home
    address. remove_bg is off, which is the whole point of the button.

    The working copy is snapshot to history first, like every other edit, so
    "restore" is itself undoable and cannot be the one action that destroys
    something.
    """
    session_id, name = (session_id or "").strip(), (name or "").strip()
    if not session_id or not name:
        raise HTTPException(400, "Lost track of which photo to restore.")
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    path = _photo_path(session_id, name)
    if path is None:
        raise HTTPException(400, "Invalid image name")

    def _restore() -> None:
        source = images.source_for(storage.original_dir(session_id), name)
        if source is None or not source.is_file():
            # The upload is gone -- originals are reclaimed after twelve
            # hours, and after fifteen minutes when the volume is tight -- so
            # go back to the oldest snapshot of the working copy instead.
            #
            # Without this the button was dead on all but the newest
            # listings, which is how it was reported: "reverting to original
            # does not work -- no longer on server". A seller who has just
            # watched the background remover eat a sleeve is exactly the
            # person pressing it, and telling them their photo is
            # unrecoverable while a copy from before that edit sits in
            # history/ is both wrong and the worst possible moment for it.
            #
            # Snapshots keep for fourteen days against the originals' twelve
            # hours, so for nearly all of a listing's life this IS the way
            # back. It is a second-best one and says so below: it restores
            # the photo to before the first edit we hold, not to the camera's
            # own file.
            # as_shot/ first: it is the photo the camera saw with only the
            # optimize pass on it, which is exactly what this button
            # promises. A history snapshot is second best -- whatever the
            # working copy happened to be before some earlier edit -- and is
            # what survives longest, so it is the last word rather than the
            # first.
            source = (storage.as_shot_copy(session_id, name)
                      or storage.earliest_snapshot(session_id, name))
            if source is None:
                raise FileNotFoundError(
                    "The original upload for this photo isn't on the server "
                    "anymore, and there's no earlier version saved either, "
                    "so there's nothing to restore it from.")
            log.info("restore-original: upload gone for %s/%s, going back to "
                     "the oldest snapshot instead", session_id, name)
        storage.snapshot_image(session_id, name)
        images.optimize(source, path, remove_bg=False)

    try:
        await run_in_threadpool(_restore)
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        reference = deps.support_reference()
        log.warning("restore-original failed (session=%s name=%s) [%s]: %s",
                    session_id, name, reference, exc)
        raise HTTPException(
            400, _try_again("restore that photo", reference)) from exc

    if objstore.enabled():
        url = await run_in_threadpool(
            objstore.upload, path, objstore.key_for(session_id, name))
        if not url:
            log.warning("restore-original: R2 re-push failed (session=%s "
                        "name=%s)", session_id, name)
            raise HTTPException(
                502, "Restored locally, but couldn't update the stored copy "
                     "eBay uses. Try again in a moment.")
    await run_in_threadpool(db.touch_listing, session_id)
    # "As shot" is what the seller asked for -- not a cutout arriving later.
    await run_in_threadpool(db.cutout_retire, session_id, name,
                            "restored to the photo as shot")
    log.info("restore-original: session=%s name=%s", session_id, name)
    return {"ok": True, "name": name}


# ---------------------------------------------------------------------------
# Photo studio: background removal for the in-browser editor. It accepts an
# optional `file` (the editor's current canvas, including unsaved brush
# strokes); without it it reads the saved photo. Nothing here writes to disk —
# the editor previews the result and saves via /api/edit-image, so every AI
# action stays reviewable and cancellable.
# ---------------------------------------------------------------------------

def _studio_guard(request: Request) -> None:
    """Entry check for the photo-studio endpoint. Every call is a paid
    Photoroom request on the app's account, and the token charge and the
    monthly count both key on a seller, so a per-IP ceiling is what stops one
    client hammering it."""
    ip = deps.limit_client(request)
    if not ratelimit.check(f"studio:{ip}", max_attempts=ratelimit.STUDIO_MAX_CALLS):
        log.warning("studio: rate limited %s", ip)
        raise HTTPException(
            429, "Too many photo operations at once. Wait a moment and retry.")


def _studio_load(request: Request, session_id: str, name: str,
                 data: Optional[bytes]):
    from io import BytesIO
    from PIL import Image

    if data:
        img = Image.open(BytesIO(data))
        try:
            images.check_pixels(img)   # before decoding; see edit-image
        except images.TooLarge as exc:
            raise HTTPException(413, str(exc)) from exc
        img.load()
        return img
    session_id = (session_id or "").strip()
    name = (name or "").strip()
    if not session_id or not name:
        raise HTTPException(400, "Lost track of which photo this is — reopen the editor.")
    # Loading BY SESSION reaches a stored photo, so it needs the same
    # ownership check every other session-scoped route makes. Session ids are
    # not secrets — they appear in the public /media URLs handed to eBay — so
    # holding one must not let a caller run the studio against someone else's
    # photos. The inline-`file` path above is the editor's own canvas blob and
    # touches nothing stored, so it stays open to the logged-out flows.
    deps.assert_session_owner(session_id, request)
    path = _photo_path(session_id, name, create=False)
    if path is None or not _ensure_local(session_id, name, path):
        raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")
    # The photo as shot behind a cutout, not the cutout: cutting a composite
    # on white again eats white-on-white edges and the contact shadow.
    return Image.open(images.as_shot(path))


def _data_url(img) -> str:
    """The studio's result as a JPEG data: URL, for the editor to preview."""
    from io import BytesIO

    buf = BytesIO()
    img.save(buf, "JPEG", quality=88, optimize=True)
    return f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode()}"


def _put_back_bytes(originals: dict) -> None:
    """Write each file's saved bytes back, atomically and best-effort."""
    for target, data in originals.items():
        try:
            tmp = target.with_name(f".{target.name}.{threading.get_ident():x}.undo")
            tmp.write_bytes(data)
            os.replace(tmp, target)
        except OSError as exc:
            log.warning("rotate: couldn't put %s back: %s", target.name, exc)


@app.post("/api/rotate-image")
async def rotate_image(payload: dict, request: Request) -> dict:
    """Quick-rotate an optimized photo 90° clockwise, in place. Atomic replace
    + R2 re-push, mirroring /api/edit-image, so eBay always fetches the
    rotated copy."""
    session_id = str(payload.get("session_id") or "").strip()
    name = str(payload.get("name") or "").strip()
    if not session_id or not name:
        raise HTTPException(400, "session_id and name are required")
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    path = _photo_path(session_id, name)
    if path is None or not await run_in_threadpool(_ensure_local, session_id, name, path):
        raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")

    # The bytes of every file the turn rewrites, as they were -- so a turn
    # the bucket did not take can be put back exactly (see below).
    originals: dict[Path, bytes] = {}

    def _rotate() -> None:
        from PIL import Image
        storage.snapshot_image(session_id, name)  # rotations version too
        originals[path] = path.read_bytes()
        # What sits behind a cutout -- the photo as shot and its matte --
        # turns with it while it still speaks for it. Left as it was, the
        # next cut would segment the composite (sideways) and a transparent
        # export would come out unrotated.
        behind = [p for p in (images.as_shot(path), images.current_mask(path))
                  if p is not None and p != path]
        with Image.open(path) as img:
            rotated = img.convert("RGB").transpose(Image.Transpose.ROTATE_270)
        tmp = path.with_name(path.name + ".tmp")
        # No optimize=True here: the two-pass encode nearly doubles the time
        # for a few KB — a one-tap rotate should feel instant. Quality 95
        # rather than the pipeline's 90 because this re-encodes an ALREADY
        # encoded JPEG: four taps round the compass used to mean four
        # generations of loss stacked on a photo the seller only meant to
        # turn upright.
        rotated.save(tmp, "JPEG", quality=95)
        os.replace(tmp, path)
        # After the working copy, so each stays at least as new as it.
        for kept in behind:
            try:
                originals[kept] = kept.read_bytes()
                with Image.open(kept) as k:
                    turned = k.transpose(Image.Transpose.ROTATE_270)
                    turned.load()
                ktmp = kept.with_name(f".{kept.name}.{threading.get_ident():x}.tmp")
                if kept.suffix == ".png":
                    turned.save(ktmp, "PNG", optimize=True)
                else:
                    turned.convert("RGB").save(ktmp, "JPEG", quality=95)
                os.replace(ktmp, kept)
            except Exception as exc:  # noqa: BLE001 - a cache never costs the turn
                log.info("rotate: couldn't turn %s (%s)", kept.name, exc)
                kept.unlink(missing_ok=True)

    try:
        await run_in_threadpool(_rotate)
    except Exception as exc:  # noqa: BLE001
        reference = deps.support_reference()
        log.warning("rotate failed (session=%s name=%s) [%s]: %s",
                    session_id, name, reference, exc)
        raise HTTPException(
            400, _try_again("rotate that photo", reference)) from exc
    # The R2 push is AWAITED, unlike the bookkeeping below it. This used to be
    # fire-and-forget on a daemon thread with failures only logged, and that is
    # what made manual rotation look unreliable: the local file was rotated and
    # /media served it, so the tile looked right — while R2 still held the old
    # orientation. Then the machine recycles, _ensure_local pulls the photo
    # back down, and the rotation is simply gone. Worse, eBay is handed the R2
    # public URL at publish, so the sideways photo is the one that goes live.
    # A rotate is not done until the copy the world sees is rotated too.
    #
    # Read off the RETURN value, like edit-image and restore-original beside
    # it: objstore.upload never raises -- it logs and answers None -- so the
    # try/except this used to be wrapped in could not fire, a failed push
    # answered 200, and every consequence described above still happened.
    if objstore.enabled():
        url = await run_in_threadpool(
            objstore.upload, path, objstore.key_for(session_id, name))
        if not url:
            log.warning("rotate: R2 push failed for %s/%s", session_id, name)
            # Put the photo back as it was. A turn is relative: the card takes
            # its own turn back on this refusal, and "try again" used to land
            # on a file that was ALREADY turned -- 180 degrees, which is what
            # then reached eBay. Undone, the retry is exactly one turn.
            await run_in_threadpool(_put_back_bytes, originals)
            raise HTTPException(
                502, "The copy we publish from didn't update, so the photo "
                     "was left as it was. Try the rotation again in a moment.")
    deps.in_background(db.touch_listing, session_id, what="rotate touch")
    # The rotated file's own timestamp, for the client's cache-buster. Its
    # per-open counter restarted at 0 on every open of the editor, and a
    # browser reuses an image it has already loaded in the same page for an
    # identical URL without asking the server -- so "?v=1" could hand back
    # the bytes of an earlier edit, and the tile's turn came off over the
    # wrong picture. A version no other load of this photo has ever used
    # cannot be answered from anything but the file.
    return {"ok": True, "version": int(path.stat().st_mtime * 1000)}


@app.post("/api/image/remove-bg")
async def image_remove_bg(
    request: Request,
    session_id: str = Form(""),
    name: str = Form(""),
    file: Optional[UploadFile] = File(None),
) -> dict:
    """Full background removal composited onto pure white, by Photoroom.
    Returns the processed image for the editor to preview (not saved). Only
    for a seller who has switched background removal on (409 otherwise)."""
    _studio_guard(request)
    data = await file.read() if file else None
    if data and len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(400, "Image too large")

    # The photo first, and only then the charge. Loading by session is where
    # the ownership check runs (and where a photo that is gone answers 404),
    # so charging first meant a request for someone else's photo spent a
    # token and a slot of the month's allowance before being refused, and
    # got them back only through the refund below.
    # Called directly inside a local function, not handed to the threadpool
    # by reference: the owner-check scan
    # (test_every_scoped_route_checks_the_owner.py) follows calls, and this
    # call is where the check lives.
    def _load():
        return _studio_load(request, session_id, name, data)

    img = await run_in_threadpool(_load)
    # What the photo pass recorded about it: a picture is cut by its edge,
    # here as in the batch. Only knowable for a session photo.
    picture = False
    if session_id and name:
        known = _photo_path(session_id.strip(), name.strip(), create=False)
        picture = bool(known and images.photo_flags(known)["art"])
    colour = await run_in_threadpool(_cutout_colour,
                                     await run_in_threadpool(deps.uid, request))

    def _run() -> dict:
        out, engine = images.remove_background_white(img, art=picture,
                                                     background=colour)
        return {"ok": True, "image": _data_url(out), "engine": engine}

    held, spent = await run_in_threadpool(_start_cutouts, request, 1)
    try:
        return await run_in_threadpool(_run)
    except ValueError as exc:
        # Photoroom couldn't cut it (found nothing, out of images, busy) —
        # the message says which.
        await run_in_threadpool(_refund_cutouts, spent, held)
        raise HTTPException(422, str(exc)) from exc
    except Exception:
        await run_in_threadpool(_refund_cutouts, spent, held)
        raise


@app.get("/api/image/file/{session_id}/{name}")
async def image_file(session_id: str, name: str, request: Request,
                     which: str = "working") -> Response:
    """One photo's bytes, for the studio and the on-device background
    remover to read PIXELS from -- streamed, never redirected.

    /media is the photo's public URL and it redirects to the bucket once the
    local copy has been offloaded. That is right for eBay and for an <img>,
    and wrong for anything that has to read the picture back: a canvas that
    drew a cross-origin image is tainted, and every getImageData or toBlob on
    it throws -- so the studio's tools died on any photo old enough to have
    been offloaded, and in the iOS/Android shell (whose pages live on
    capacitor://localhost, and whose <img> cannot carry the bearer token) on
    every photo. This answers from the volume, rehydrating from the bucket
    first exactly as every edit route does, so the bytes always arrive on
    the caller's own request with the CORS headers it needs.

    `which=source` is what a background mask should be computed FROM:
    images.as_shot -- the photo as shot, upright and sized, while it is the
    faithful copy behind a cutout -- and otherwise the working copy itself.
    Cutting the working copy of a photo that was already cut out segments a
    composite on white, and that is how white-on-white edges and the contact
    shadow were being eaten on a second cut.

    X-Source-Sha256 names the exact bytes sent, so a mask computed from them
    can be refused if the photo changed before it came back.
    """
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    path = _photo_path(session_id, name, create=False)
    if path is None:
        raise HTTPException(404, "Not found")

    def _read() -> Optional[bytes]:
        if not _ensure_local(session_id, name, path):
            return None
        src = images.as_shot(path) if which == "source" else path
        return src.read_bytes()

    data = await run_in_threadpool(_read)
    if data is None:
        raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")
    # What the photo pass's screen said about it: a picture (cut only to its
    # edge) or a close-up of a detail (nothing to take off). The studio asks
    # before cutting a close-up, and says when it cut a picture by its edge.
    flags = images.photo_flags(path)
    kind = "art" if flags["art"] else "detail" if flags["detail"] else ""
    return Response(data, media_type="image/jpeg", headers={
        "X-Source-Sha256": hashlib.sha256(data).hexdigest(),
        "X-Photo-Kind": kind})


# ---------------------------------------------------------------------------
# Background removal on the seller's own device.
#
# The phone or browser makes the MATTE (Apple Vision, ML Kit, a model in the
# page) from the bytes /api/image/file?which=source handed it; the server
# turns it into the listing photo with the compositor every cutout uses
# (services/cutouts). Free: no token, no monthly count, nothing sent to a
# third party, so no switch to turn on. Photoroom stays as the fallback, at
# /api/cutout/cloud, behind every gate it has always had.
# ---------------------------------------------------------------------------

# The engines a matte may say it came from. Recorded in the device queue and
# counted per month (db.cutout_usage); anything else is recorded as "device".
_DEVICE_PROVIDERS = {"apple-vision", "mlkit", "birefnet-web"}
_DEVICE_PLATFORMS = {"ios", "android", "web"}
# A matte is a greyscale PNG of a <=1600px photo -- a few hundred KB at most.
# Anything near this is not a matte.
_MAX_MASK_BYTES = 16 * 1024 * 1024

_cutout_locks: dict[tuple[str, str], threading.Lock] = {}
_cutout_locks_guard = threading.Lock()


def _cutout_lock(session_id: str, name: str) -> threading.Lock:
    """One lock per photo: two cutouts of the same photo (a double tap, a
    queue racing the studio) must not interleave their writes, and a paid one
    must not run twice at once."""
    with _cutout_locks_guard:
        if len(_cutout_locks) > 4096:
            for k in [k for k, v in _cutout_locks.items() if not v.locked()]:
                _cutout_locks.pop(k, None)
        return _cutout_locks.setdefault((session_id, name), threading.Lock())


def _forget_cutout(session_id: str, name: str) -> None:
    """A deleted photo: nothing waits to cut it, nothing is recorded about it."""
    db.cutout_forget(session_id, [name])
    path = _photo_path(session_id, name)
    if path is not None:
        images.forget_flags(path)


def _usage_period() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m")


def _device_engine(provider: str, platform: str) -> tuple[str, str]:
    p = (provider or "").strip().lower()
    q = (platform or "").strip().lower()
    return (p if p in _DEVICE_PROVIDERS else "device",
            q if q in _DEVICE_PLATFORMS else "")


class _PhotoChanged(Exception):
    """The photo is not the one the matte was made from."""


_PHOTO_CHANGED = ("This photo changed since its cutout was made — it was kept "
                  "as it is now. Try again.")


def _cutout_kind(path: Path, row: Optional[dict], asked_art: bool) -> bool:
    """Whether this photo is a PICTURE, whose matte may only locate its edge.
    Any one of the three saying so is enough: what the screen recorded, the
    queue's row, or the seller asking for the edge cut themselves."""
    return bool(asked_art or images.photo_flags(path)["art"]
                or (row or {}).get("kind") == "art")


def _apply_cut(session_id: str, name: str, path: Path, source_sha: str,
               make_cut) -> tuple[str, str]:
    """Under the photo's lock: check the source is the one the cut was made
    from, make the cut, snapshot the old working copy and write the new one
    with its as-shot copy and matte beside it. Returns (sha of the new
    working copy, engine). Raises _PhotoChanged, or whatever make_cut raises
    (a ValueError carrying the seller's sentence)."""
    with _cutout_lock(session_id, name):
        src = cutouts.source_path(path)
        source = src.read_bytes()
        if source_sha and cutouts.sha256(source) != source_sha.strip().lower():
            raise _PhotoChanged()
        cut = make_cut(cutouts.decode(source))
        storage.snapshot_image(session_id, name)
        cutouts.write_cut(path, source, cut)
        return cutouts.sha256(path.read_bytes()), cut.engine


async def _publish_cut(session_id: str, name: str, path: Path) -> Optional[str]:
    """The R2 re-push and the thumbnail version bump every saved cut needs.
    A failed push is a 502, as for any edit: eBay is handed the R2 copy."""
    if objstore.enabled():
        url = await run_in_threadpool(
            objstore.upload, path, objstore.key_for(session_id, name))
        if not url:
            log.warning("cutout: R2 re-push failed (session=%s name=%s)",
                        session_id, name)
            raise HTTPException(
                502, "The background came off here but the copy we publish "
                     "from didn't update. Try again in a moment.")
    return await run_in_threadpool(db.touch_listing, session_id)


@app.post("/api/cutout/apply")
async def cutout_apply(
    request: Request,
    session_id: str = Form(""),
    name: str = Form(""),
    source_sha: str = Form(""),
    provider: str = Form(""),
    platform: str = Form(""),
    origin: str = Form("studio"),
    art: str = Form("false"),
    mask: UploadFile = File(...),
) -> dict:
    """Save a cutout made on the seller's device: the matte comes in, the
    listing photo is composited here on the seller's colour, and the photo
    as shot and the matte are kept beside it.

    `source_sha` is the X-Source-Sha256 the bytes the matte was computed from
    came with; a photo that has changed since answers 409 and nothing is
    written. `origin` "queue" is the background queue working through an
    upload: it is refused once the listing has gone live (a live listing's
    photos change only when the seller says so, in the studio), and its row
    in the queue is moved to done or failed. The studio's own saves count
    the cut where it was previewed (/api/cutout/compose)."""
    session_id, name = (session_id or "").strip(), (name or "").strip()
    if not session_id or not name:
        raise HTTPException(400, "Lost track of which photo this is — reopen it.")
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    uid = await run_in_threadpool(deps.uid, request)
    if not ratelimit.check(f"cutout-apply:{uid or deps.limit_client(request)}",
                           max_attempts=ratelimit.CUTOUT_APPLY_MAX_CALLS):
        raise HTTPException(429, "Too many cutouts at once — wait a moment "
                                 "and the rest will follow.")
    path = _photo_path(session_id, name)
    if path is None:
        raise HTTPException(400, "Invalid image name")
    if not await run_in_threadpool(_ensure_local, session_id, name, path):
        raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")
    data = await mask.read()
    if len(data) > _MAX_MASK_BYTES:
        raise HTTPException(400, "That cutout is too large to be a cutout.")
    engine_id, plat = _device_engine(provider, platform)
    queued = (origin or "").strip().lower() == "queue"
    row = await run_in_threadpool(db.cutout_get, session_id, name)
    if queued:
        rec = await run_in_threadpool(db.get_listing_best_effort, session_id)
        if rec and rec.get("status") not in db.CUTOUT_LISTING_STATES:
            await run_in_threadpool(db.cutout_set, session_id, name, "skipped",
                                    error="the listing is live")
            raise HTTPException(409, "This listing is live, so its photos are "
                                     "left as they are.")
    colour = await run_in_threadpool(_cutout_colour, uid)
    picture = _cutout_kind(path, row, _truthy(art))

    def _make(rgb):
        return cutouts.cut_from_mask(rgb, cutouts.read_mask(data), art=picture,
                                     background=colour)

    try:
        working_sha, engine = await run_in_threadpool(
            _apply_cut, session_id, name, path, source_sha, _make)
    except _PhotoChanged as exc:
        raise HTTPException(409, _PHOTO_CHANGED) from exc
    except cutouts.MaskRefused as exc:
        if queued:
            await run_in_threadpool(db.cutout_set, session_id, name, "failed",
                                    provider=engine_id, platform=plat,
                                    error=str(exc))
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        reference = deps.support_reference()
        log.warning("cutout apply failed (session=%s name=%s) [%s]: %s",
                    session_id, name, reference, exc)
        raise HTTPException(
            400, _try_again("save that cutout", reference)) from exc
    updated_at = await _publish_cut(session_id, name, path)
    await run_in_threadpool(db.cutout_set, session_id, name, "done",
                            provider=engine_id, platform=plat,
                            working_sha=working_sha)
    if queued:
        await run_in_threadpool(db.cutout_usage_add, _usage_period(),
                                engine_id, plat or "device", 1)
    log.info("cutout apply: session=%s name=%s engine=%s via %s",
             session_id, name, engine, engine_id)
    return {"ok": True, "name": name, "engine": engine,
            "version": int(path.stat().st_mtime * 1000),
            "updated_at": updated_at}


@app.post("/api/cutout/compose")
async def cutout_compose(
    request: Request,
    mask: UploadFile = File(...),
    file: Optional[UploadFile] = File(None),
    session_id: str = Form(""),
    name: str = Form(""),
    background: str = Form(""),
    art: str = Form("false"),
    provider: str = Form(""),
    platform: str = Form(""),
) -> dict:
    """The studio's preview of a cutout made on the device: the photo -- the
    editor's own canvas as `file`, or the session's photo as shot -- through
    the matte, on the seller's colour (or `background`: "#rrggbb", or
    "transparent" for a PNG). Writes nothing; the editor saves as it always
    has. Counted here, once per cut the seller looked at."""
    _studio_guard(request)
    data = await mask.read()
    if len(data) > _MAX_MASK_BYTES:
        raise HTTPException(400, "That cutout is too large to be a cutout.")
    upload = await file.read() if file else None
    if upload and len(upload) > MAX_UPLOAD_BYTES:
        raise HTTPException(400, "Image too large")
    uid = await run_in_threadpool(deps.uid, request)
    path = None
    if not upload:
        session_id, name = (session_id or "").strip(), (name or "").strip()
        if not session_id or not name:
            raise HTTPException(400, "Lost track of which photo this is — reopen it.")
        await run_in_threadpool(deps.assert_session_owner, session_id, request)
        path = _photo_path(session_id, name, create=False)
        if path is None or not await run_in_threadpool(
                _ensure_local, session_id, name, path):
            raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")
    transparent = (background or "").strip().lower() == "transparent"
    colour = (cutouts.parse_colour(background)
              or await run_in_threadpool(_cutout_colour, uid))
    picture = _truthy(art) or (path is not None and images.photo_flags(path)["art"])

    def _run() -> dict:
        source = upload if upload else cutouts.source_path(path).read_bytes()
        rgb = cutouts.decode(source)
        cut = cutouts.cut_from_mask(rgb, cutouts.read_mask(data), art=picture,
                                    background=colour)
        if transparent:
            png = cutouts.transparent_png(rgb, cut.alpha)
            image = "data:image/png;base64," + base64.b64encode(png).decode()
        else:
            image = _data_url(cut.image)
        return {"ok": True, "image": image, "engine": cut.engine,
                "art": picture}

    try:
        out = await run_in_threadpool(_run)
    except cutouts.MaskRefused as exc:
        raise HTTPException(422, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        reference = deps.support_reference()
        log.warning("cutout compose failed [%s]: %s", reference, exc)
        raise HTTPException(400, _try_again("show that cutout", reference)) from exc
    engine_id, plat = _device_engine(provider, platform)
    await run_in_threadpool(db.cutout_usage_add, _usage_period(), engine_id,
                            plat or "device", 1)
    return out


@app.post("/api/cutout/cloud")
async def cutout_cloud(
    request: Request,
    session_id: str = Form(""),
    name: str = Form(""),
    source_sha: str = Form(""),
    origin: str = Form("queue"),
) -> dict:
    """Photoroom, for a photo the seller's device could not cut: saved like
    any cutout, and paid for exactly like every other Photoroom cutout --
    the consent switch, this month's allowance and one image_ai token, given
    back if nothing came of it. A photo already cut by Photoroom and not
    changed since is answered as it is, with nothing charged."""
    session_id, name = (session_id or "").strip(), (name or "").strip()
    if not session_id or not name:
        raise HTTPException(400, "Lost track of which photo this is — reopen it.")
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    uid = await run_in_threadpool(deps.uid, request)
    if not ratelimit.check(f"cutout-cloud:{uid or deps.limit_client(request)}",
                           max_attempts=ratelimit.CUTOUT_CLOUD_MAX_CALLS):
        raise HTTPException(429, "Too many photo operations at once. Wait a "
                                 "moment and retry.")
    path = _photo_path(session_id, name)
    if path is None:
        raise HTTPException(400, "Invalid image name")
    if not await run_in_threadpool(_ensure_local, session_id, name, path):
        raise HTTPException(404, "That photo isn’t on the server anymore — re-upload it.")
    queued = (origin or "").strip().lower() == "queue"
    row = await run_in_threadpool(db.cutout_get, session_id, name)
    # Already paid for, and the photo is still that cut: nothing to do.
    if (row and row.get("state") == "done" and row.get("provider") == "photoroom"
            and row.get("working_sha")):
        current = await run_in_threadpool(
            lambda: cutouts.sha256(path.read_bytes()))
        if current == row["working_sha"]:
            return {"ok": True, "name": name, "engine": "photoroom",
                    "version": int(path.stat().st_mtime * 1000),
                    "updated_at": None, "reused": True}
    if images.photo_flags(path)["detail"]:
        raise HTTPException(422, images.DETAIL_KEPT_AS_SHOT)
    colour = await run_in_threadpool(_cutout_colour, uid)
    picture = _cutout_kind(path, row, False)

    def _make(rgb):
        if picture:
            cut = images.art_cut(rgb, background=colour)
            if cut is None:
                raise cutout_api.CutoutApiError(images.ART_NO_BORDER_KEPT_AS_SHOT)
            return cut
        return images.cloud_cut(rgb, background=colour)

    held, spent = await run_in_threadpool(_start_cutouts, request, 1)
    try:
        working_sha, engine = await run_in_threadpool(
            _apply_cut, session_id, name, path, source_sha, _make)
    except _PhotoChanged as exc:
        await run_in_threadpool(_refund_cutouts, spent, held)
        raise HTTPException(409, _PHOTO_CHANGED) from exc
    except ValueError as exc:
        await run_in_threadpool(_refund_cutouts, spent, held)
        if queued:
            await run_in_threadpool(db.cutout_set, session_id, name, "failed",
                                    provider="photoroom", platform="server",
                                    error=str(exc))
        raise HTTPException(422, str(exc)) from exc
    except Exception:
        await run_in_threadpool(_refund_cutouts, spent, held)
        raise
    updated_at = await _publish_cut(session_id, name, path)
    await run_in_threadpool(db.cutout_set, session_id, name, "done",
                            provider="photoroom", platform="server",
                            working_sha=working_sha)
    log.info("cutout cloud: session=%s name=%s engine=%s", session_id, name,
             engine)
    return {"ok": True, "name": name, "engine": engine,
            "version": int(path.stat().st_mtime * 1000),
            "updated_at": updated_at}


@app.get("/api/cutout/pending")
def cutout_pending(request: Request) -> dict:
    """The seller's photos still waiting for their device, oldest first --
    what the app works through when it opens. Only drafts' photos: a live
    listing's are left alone."""
    uid = deps.signed_in_uid(request)
    rows = db.cutout_pending(uid)
    if rows is None:
        raise HTTPException(503, "Couldn't check for photos waiting on a "
                                 "cutout just now — try again in a moment.")
    return {"photos": [{"session_id": r["session_id"], "name": r["name"],
                        "kind": r["kind"]} for r in rows]}


@app.post("/api/cutout/skip")
def cutout_skip(payload: dict, request: Request) -> dict:
    """The device gave up on one photo (unsupported, timed out, found
    nothing) and the seller has no cloud fallback: stop offering it, with
    the reason. The photo stays exactly as shot."""
    session_id = str(payload.get("session_id") or "").strip()
    name = str(payload.get("name") or "").strip()
    if not session_id or not name:
        raise HTTPException(400, "session_id and name are required")
    deps.assert_session_owner(session_id, request)
    reason = str(payload.get("reason") or "")[:255]
    provider, platform = _device_engine(str(payload.get("provider") or ""),
                                        str(payload.get("platform") or ""))
    row = db.cutout_get(session_id, name)
    if row and row.get("state") == "pending":
        db.cutout_set(session_id, name, "failed", provider=provider,
                      platform=platform, error=reason)
    return {"ok": True}


@app.post("/api/identify/{session_id}")
def identify(session_id: str, request: Request) -> dict:
    """Run vision over the optimized images and draft a listing.

    Which model looks at the photos is config.identify_provider()'s call —
    Gemini where a Google key is set, Claude otherwise. Either way the draft
    that comes back has the same shape, so nothing below this line changes."""
    if not config.vision_ready():
        raise HTTPException(400, NO_VISION_BACKEND)
    deps.assert_session_owner(session_id, request)
    opt_dir = storage.optimized_dir(session_id)
    names = storage.list_optimized(session_id)
    if not names:
        raise HTTPException(404, "No optimized images found for this session.")
    # A scan rewrites the listing from its photos. One that is live, sold,
    # ended or in the inventory would come back a draft with no eBay id, and
    # the next publish would list the item a second time. Before the charge.
    stage = (db.get_listing(session_id) or {}).get("status")
    if not listing_writes.may_redraft(stage):
        return listing_writes.not_a_draft(stage)
    deps.ai_gate(request, "draft")
    paths = [opt_dir / n for n in names]
    spent = deps.charge_ai(request, "identify")
    # Once per scan, as the identify job does: strategy, defaults and the
    # price check each read it, and each read was a cross-region query.
    uid = deps.uid(request)
    prefs = _load_prefs(uid)
    item_notes = storage.load_item_notes(session_id)
    # Google first: what the item is and what it sells for. Shop Mode has no
    # review step, so it is asked here, inside the scan — the seller standing
    # in a shop deciding whether to buy needs Google's number most of all.
    google = _google_for_draft(session_id, paths, item_notes)
    try:
        result = claude_ai.identify(paths, names,
                                    strategy=_pricing_strategy(uid, prefs),
                                    notes=storage.load_notes(session_id),
                                    item_notes=item_notes,
                                    **_lookup_kwarg(google))
    except errors.StorageUnavailable:
        # Refund first, then let it keep its own name: an AI error message
        # sends the seller to retry the model or re-shoot their photos, and
        # neither is the problem. The central handler already says the right
        # thing about storage.
        tokens.refund(spent)
        raise
    except Exception as exc:  # noqa: BLE001 - surface a clear reason to the UI
        tokens.refund(spent)
        code, message = claude_ai.ai_error_message(exc)
        log.warning("identify failed (session=%s): %s", session_id, exc)
        raise HTTPException(code, message) from exc
    # The pass's own confidence, onto the draft it goes with -- the cards read
    # it from the record, and the record is all that outlives this request
    # (see Listing.ai_confidence).
    result.listing.ai_confidence = result.confidence
    _apply_listing_defaults(result.listing, uid, prefs)
    # Before the category and before the comps: a verified UPC is both an
    # item specific and the sharpest possible comp query, and both of the
    # passes below are better for having it.
    barcodes.apply_to_listing(result.listing, result.identifiers)
    # A trading card: which one, its certificate, its own title and leaf.
    # Nothing at all for anything else (see _card_pass).
    _card_pass(result.listing, paths, names, session_id,
               observations=result.raw_observations,
               identifiers=result.identifiers)
    _resolve_category(result.listing)
    _assign_store_category(result.listing, deps.uid(request))
    # Research runs whether or not Google answered: it only fires on a draft
    # that hedged or sits where attribution decides the price, and it only
    # raises. Before comps, because it can rewrite a hedged title into the
    # real one and the comp search is only as good as the title. Not on a
    # card the card pass identified: that pass IS this lookup, made from the
    # card's own number and certificate, and research's raise is the
    # title-search floor a card has to be kept away from.
    if not card_service.handles(result.listing):
        _research_draft(result.listing, paths, result.raw_observations,
                        result.confidence)
    # Research may have replaced a hedged title with the real one; if the
    # first attempt left this draft without a category NUMBER, the better
    # title gets it one now.
    _resolve_category_after_research(result.listing)
    card_service.finish(result.listing)
    # The barcode was read after the title was written, and a Beanie Baby's
    # style number is in it.
    beanie.finish(result.listing)
    # Google's range, the eBay comps, then the item's own tag — each only
    # ever raising. See _price_draft.
    _price_draft(result.listing, google, uid, prefs, session_id=session_id)
    # A SCAN, not a draft. This route is Shop Mode's alone (the pipeline
    # drafts through /api/identify-async), and the seller who triggered it is
    # standing in a shop deciding whether to buy the thing in their hand --
    # they have not asked for a listing, and eight of every ten scans on a
    # thrift run end in putting the item back. The row is still written, so
    # the session id is bound to its owner before any media URL carrying it
    # exists; "Buy" promotes it to "unlisted" (/api/inventory/add) and that is
    # the first point the seller has asked for anything. See db.SCANNED.
    #
    # Written only while the listing is still a draft or a scan, judged on
    # the row as it is now: one published while the AI looked is left alone.
    saved = listing_writes.write_if_status(
        session_id, result.listing.model_dump(),
        may_write=listing_writes.may_redraft, status=db.SCANNED,
        user_id=deps.uid(request), store=db)
    if isinstance(saved, listing_writes.StatusMoved):
        tokens.refund(spent)
        return listing_writes.not_a_draft(saved.status)
    storage.save_listing(session_id, result.listing)
    return result.model_dump()


@app.post("/api/autofill-specifics/{session_id}")
def autofill_specifics(session_id: str, req: PublishRequest, request: Request) -> dict:
    """Fill eBay's required/recommended item specifics for the listing's
    category from the product photos — choosing fixed-value aspects from eBay's
    own allowed values, and ticking every value that applies on the multi-select
    ("checkbox") ones — and merge them in without overwriting anything the
    seller already set."""
    if not config.anthropic_ready():
        raise HTTPException(400, "ANTHROPIC_API_KEY not configured.")
    deps.assert_session_owner(session_id, request)
    listing = req.listing
    if not listing.category_id:
        raise HTTPException(400, "Pick an eBay category first — specifics are per category.")
    if not config.taxonomy_ready():
        raise HTTPException(400, "eBay taxonomy not configured (need EBAY_CLIENT_ID/SECRET).")
    deps.ai_gate(request, "text")
    try:
        aspects = taxonomy.item_aspects(listing.category_id).get("aspects", [])
    except Exception as exc:  # noqa: BLE001
        # The same taxonomy call /api/item-aspects makes, so the same answer:
        # httpx's words name the API base, the path and the category id.
        raise _lookup_failed("load eBay's item specifics for that category",
                             exc) from exc
    # The stored record, read ONCE and strictly, before anything is charged:
    # the save at the end has to put the server-owned state back over the
    # client's copy (see _restore_server_state), and a store that cannot be
    # read must refuse here as a 503 rather than after the AI has been paid.
    stored_rec = db.get_listing(session_id)
    # _photos_for_fill, not a bare is_file() filter: an offloaded photo is
    # still the seller's photo, and this route refused every listing the
    # reclaim pass had touched.
    paths = _photos_for_fill(session_id, listing, stored_rec or {})
    if not paths:
        raise HTTPException(400, _NO_PHOTOS)
    spent = deps.charge_ai(request, "specifics")
    try:
        filled = claude_ai.fill_aspects(
            paths, listing, beanie.with_title_aspects(listing, aspects),
            tag_text=_tag_text_for(paths, aspects))
    except Exception as exc:  # noqa: BLE001
        tokens.refund(spent)
        code, message = claude_ai.ai_error_message(exc)
        log.warning("autofill-specifics failed (session=%s): %s", session_id, exc)
        raise HTTPException(code, message) from exc
    # Merge: keep the seller's existing non-empty values; add the rest
    # (aspect-aware — MULTI aspects may take several values).
    added = _merge_filled_specifics(listing, filled, aspects)
    added += _cover_remaining_specifics(listing, paths, aspects)
    # The AI has now read this listing's photos against eBay's aspect list for
    # its category, which is precisely what `enriched_at` records -- INCLUDING
    # the run that added nothing, the one that matters. This route was the one
    # fill path that did the work and left no trace of it, so every reader of
    # that flag went on believing the listing had never been looked at: the
    # dashboard kept it in "Fill in details" and charged for the same empty
    # answer on every press, and the bulk finisher re-ran it for the same
    # reason. See Listing.enriched_at and _enrich_listing, which stamps it the
    # same way for the identify-time pass.
    listing.enriched_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    # The client's copy is a full Listing, so it goes through the same
    # restore /api/save and /api/refine do. Without it this route wrote the
    # editor's stale `marketplaces`, `ebay_listing_id` and `source` over the
    # server's -- the next publish then created a DUPLICATE live listing
    # instead of revising -- and replaced the stored `dirty_fields` with the
    # editor's, so a price edited since the editor loaded was never sent to
    # eBay. Restoring also marks the specifics just added as dirty, which is
    # what gets them onto a live listing at the next revise.
    prev = _restore_server_state(session_id, listing, stored_rec or {})
    # Onto the listing as it is NOW, not as it was before the AI call: only
    # the fields this copy changed against that earlier read are written --
    # the specifics, the stamp, whatever the editor itself changed -- and the
    # stage is never touched. Autofill runs by itself when the editor opens
    # a fresh draft, and a publish that finished while it waited came back a
    # draft with no eBay id, to be listed a second time.
    #
    # _sticky_status is what a plain write (no database, or no row yet)
    # still gets: the one status rule, rather than the hand-written copy
    # that listed only ("published", "ended") and demoted "live", "sold" and
    # "unlisted" records to "draft".
    saved = listing_writes.save_changes(
        session_id, stored_rec, listing.model_dump(),
        fallback_status=_sticky_status(prev), user_id=deps.uid(request),
        store=db)
    if db.enabled() and not saved:
        tokens.refund(spent)
        raise errors.StorageUnavailable(
            "Couldn't save the filled-in details just now. Try again in a "
            "moment — you weren't charged for this one.")
    storage.save_listing(session_id, listing_writes.as_listing(saved, listing))
    log.info("autofill-specifics: session=%s added=%d", session_id, added)
    return {"item_specifics": [s.model_dump() for s in listing.item_specifics],
            "added": added, "enriched_at": listing.enriched_at,
            **listing_writes.revision_of(saved)}


def _specifics_filled(before: list[tuple[str, str]], before_brand: str,
                      listing: Listing) -> list[dict]:
    """What a fill actually wrote: the name/value pairs on the listing now
    that were not on it before, the brand included. "Filled 3 details" is a
    number; "Color: Blue, Size: M" is evidence, and evidence is what a seller
    who cannot tell whether the button did anything was asking for."""
    had = {(n.strip().lower(), (v or "").strip().lower())
           for n, v in before if (v or "").strip()}
    out: list[dict] = []
    for s in listing.item_specifics:
        value = (s.value or "").strip()
        if value and (s.name.strip().lower(), value.lower()) not in had:
            out.append({"name": s.name.strip(), "value": value})
    brand = (listing.brand or "").strip()
    if brand and brand.lower() != (before_brand or "").strip().lower():
        out.insert(0, {"name": "Brand", "value": brand})
    return out[:40]


def _taxonomy_guard(request: Request) -> None:
    """Shared brake on the eBay lookups that need no login.

    Category suggestions, item aspects and price comps all call eBay with the
    APPLICATION token — that is why they need no seller, and why an
    unauthenticated flood spends an allowance shared by every seller. The
    answers are cached, but the cache is bounded, so distinct queries evict it
    and force a live call each.

    ONE budget across all three: they draw on the same eBay allowance, so
    metering them separately would let a caller spend it three times over.
    """
    ip = deps.limit_client(request)
    if not ratelimit.check(f"taxonomy:{ip}",
                           max_attempts=ratelimit.TAXONOMY_MAX_CALLS):
        log.warning("taxonomy: rate limited %s", ip)
        raise HTTPException(
            429, "Too many lookups at once. Wait a moment and try again.")


@app.post("/api/category-suggestions")
def category_suggestions(payload: dict, request: Request) -> dict:
    """Return ranked eBay category suggestions for a free-text query."""
    _taxonomy_guard(request)
    if not config.taxonomy_ready():
        raise HTTPException(
            400,
            "EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not configured; cannot resolve "
            "categories. Add them to .env to enable automatic category IDs.",
        )
    query = str(payload.get("query", "")).strip()
    if not query:
        raise HTTPException(400, "query is required")
    try:
        return taxonomy.suggest(query, limit=int(payload.get("limit", 5)))
    except taxonomy.QueryRefused as exc:
        # eBay will not search for those words (see taxonomy.QueryRefused).
        # `_lookup_failed` would answer that with "something went wrong on
        # eBay's side, try again" — and trying again sends the identical query
        # to the identical refusal. It is the query that has to change, which
        # is what the picker's own empty state says: "No category matches
        # found. Try editing the title."
        log.info("category suggestions: eBay would not search for %r (%s)",
                 query[:120], exc)
        return {"query": query, "tree_id": None, "suggestions": []}
    except Exception as exc:  # noqa: BLE001
        raise _lookup_failed("look up eBay's categories", exc) from exc


@app.post("/api/price-suggestions")
def price_suggestions(payload: dict, request: Request) -> dict:
    """Market-price suggestion for the listing from live eBay comps.

    Uses the same application token as taxonomy (no seller login needed).
    Sources are pluggable — see services/pricing.py. The headline suggestion
    honors the account's pricing strategy (Quick Flip / Median / Long Sale).
    """
    _taxonomy_guard(request)
    if not config.taxonomy_ready():
        raise HTTPException(
            400,
            "EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not configured; cannot look "
            "up market prices.",
        )
    query = str(payload.get("query", "")).strip()
    if not query:
        raise HTTPException(400, "query is required")
    try:
        return pricing.suggest(
            query,
            category_id=str(payload.get("category_id") or "").strip() or None,
            condition=str(payload.get("condition") or "").strip() or None,
            strategy=_pricing_strategy(deps.uid(request)),
        )
    except errors.StorageUnavailable:
        # eBay was fine. Relabelling this as an eBay failure sends the seller
        # to look at the wrong thing, and wraps an internal sentence inside a
        # sentence about eBay — the shape P2-07 exists to stop.
        raise
    except Exception as exc:  # noqa: BLE001
        raise _lookup_failed("check eBay for comparable prices", exc) from exc



# A background save/refine/autofill must never DEMOTE a listing's lifecycle
# status: image edits auto-save, bulk publish saves, and flattening
# published/live/ended/sold/unlisted to "draft" made live listings vanish
# from Active, resurrected sold ones as drafts, and pulled Shop-Mode finds
# out of the Finds tab (architect findings #3 and #7). The tuple itself now
# lives in marketplaces/state.py, shared with the per-marketplace state merge.
_STICKY_STATUSES = STICKY_STATUSES


def _sticky_status(rec: Optional[dict]) -> str:
    """The status to persist on a save/refine: never demote a listing that is
    already live/sold/ended (see _STICKY_STATUSES), and "draft" otherwise.
    Takes the record the caller already read — each db.get_listing is a
    cross-region round trip."""
    cur = (rec or {}).get("status")
    return cur if cur in _STICKY_STATUSES else "draft"


def _restore_server_state(session_id: str, listing: Listing,
                          prev_rec: Optional[dict] = None) -> dict:
    """Replace the client's per-marketplace publish state with the stored one.

    The server owns `marketplaces`, its legacy `ebay_listing_id` mirror, and
    the identity fields in state.SERVER_OWNED_FIELDS: only publish/end/sync
    write them. Any client round-trip can be stale — a
    second browser tab, or the editor's image-edit auto-save whose copy was
    loaded before a publish — and honoring a stale copy ERASES live listing
    ids. The damage is silent and expensive: the next publish finds no
    existing id and creates a DUPLICATE live listing instead of revising, and
    End listing can no longer find the remote item.

    Returns the record it read so callers don't have to re-query.
    """
    rec = prev_rec if prev_rec is not None else (db.get_listing(session_id) or {})
    stored = rec.get("listing") or {}
    states, ebay_id = marketplace_state.owned_state_from(
        stored, listing.ebay_listing_id)
    listing.marketplaces = {k: MarketplaceState(**v) for k, v in states.items()}
    listing.ebay_listing_id = ebay_id
    # `marketplaces` was protected here; `source` was not, and it decides
    # whether the next publish revises the live listing or creates a second
    # one. Same list the publish path restores from.
    changed = marketplace_state.restore_server_fields(listing, stored)
    if changed:
        log.info("save: kept server-owned %s for session=%s",
                 ", ".join(changed), session_id)
    # The trading-card record is the server's account of what was identified
    # and what was verified -- the PSA status above all, which the editor
    # shows as "PSA certification record matched". No save writes it: the
    # identify pass and the /api/cards routes do, from photos and from facts
    # the seller typed. So the stored copy replaces the payload's WHOLESALE,
    # a blank one included. restore_server_fields would not do: it keeps the
    # payload's copy whenever the stored one is empty, and a payload carrying
    # its own `card` would then be a way to mint a verified grade.
    listing.card = _stored_card(session_id, rec)
    # The same protection, one level down, for the video. `videos` is not in
    # SERVER_OWNED_FIELDS because a seller REMOVING a video is a save that
    # omits it — but the eBay id and the moderation status inside an entry the
    # seller kept are the server's, and a tab that loaded before the upload
    # job stamped them would erase both.
    if marketplace_state.restore_video_state(listing, stored):
        log.info("save: kept eBay's video state for session=%s", session_id)
    # Record what the SELLER changed, by diffing against the copy just read.
    # A revise sends only these: every other field this app holds is a
    # snapshot of eBay taken at the last sync, and re-sending a snapshot
    # overwrites whatever eBay has now — which may be newer. Done here rather
    # than at each call site because this runs on every save path, and a save
    # that skipped it would leave the seller's edit unsent.
    dirty_fields.accumulate(listing, stored)
    # When the asking price was last CUT, worked out from the same stored copy
    # rather than taken from the payload — the client has no business setting
    # it, and a tab that loaded before this morning's markdown would otherwise
    # blank it and put the listing straight back into "Lower prices". The
    # dashboard reads it to tell a price that has sat from one that was just
    # dropped; recommender.price_drop_stamp is where that is decided.
    listing.price_lowered_at = recommender.price_drop_stamp(stored, listing.price)
    return rec


def _stored_card(session_id: str, rec: Optional[dict]) -> Optional[CardRecord]:
    """The card record as the server last wrote it, or None.

    From the database record when there is one; otherwise from the session's
    listing.json, the copy a machine without a database keeps (see
    storage.load_listing) -- without that fallback every save there would
    drop the card. A stored record that no longer validates answers None
    rather than failing the save: the next identify writes a fresh one.
    """
    stored = (rec or {}).get("listing") if rec else None
    if not rec:
        stored = storage.load_listing(session_id)
    raw = (stored or {}).get("card")
    if not raw:
        return None
    try:
        return CardRecord.model_validate(raw)
    except ValueError:
        log.warning("card: stored record for session=%s no longer validates",
                    session_id)
        return None


def _card_for_checks(session_id: str, request: Request) -> Optional[CardRecord]:
    """The stored card record for a read-only check on the caller's own
    listing, or None -- for a listing that is another account's too, which
    answers exactly as one with no card would. Never raises."""
    try:
        rec = db.get_listing_best_effort(session_id)
        if rec and rec.get("user_id") and rec["user_id"] != deps.uid(request):
            return None
        return _stored_card(session_id, rec)
    except Exception as exc:  # noqa: BLE001 - a checklist must still answer
        log.info("card: no stored record for the checklist (%s)", type(exc).__name__)
        return None


def _card_pass(listing: Listing, paths: list, names: list, session_id: str, *,
               observations: str = "", identifiers=(), progress=None) -> None:
    """The trading-card pass over a fresh draft, in place: is it a card, and
    which one (services/cards/service.identify). Before the category is
    resolved, so the resolver reads the card's own title and the single-card
    leaf it picks. The record already stored for this session, if any, goes
    in as `previous`: a re-run ("Start over") keeps the seller's corrections.
    Never raises, and does nothing at all for an item that is not a card."""
    previous = _stored_card(session_id, db.get_listing_best_effort(session_id))
    card_service.identify(listing, list(paths), list(names), session_id=session_id,
                          observations=observations, identifiers=identifiers or (),
                          previous=previous, progress=progress)


def _owned_listing(listing_id: str, request: Request) -> dict:
    """The stored record for `listing_id`, or 404 when there is none or it is
    another account's.

    One answer for both, so a stranger is never told the id exists. A listing
    id is not a secret -- it rides in the public /media URLs handed to eBay --
    so holding one must not open someone else's listing. A record nobody owns
    (a logged-out session) passes, as it does deps.assert_session_owner.
    """
    rec = db.get_listing(listing_id)
    if not rec or (rec.get("user_id") and rec["user_id"] != deps.uid(request)):
        raise HTTPException(404, "Listing not found")
    return rec


def _owned_by(listing_id: str, uid: Optional[str]) -> Optional[dict]:
    """_owned_listing for a worker, which knows the seller but has no request
    to answer: the record, or None when it is gone or another account's.

    A batch re-reads each listing as it reaches it, so it is judged on what it
    is now rather than when the button was pressed. That read is by id alone,
    so the check the route's scoped lookup made has to be made again here.
    """
    rec = db.get_listing(listing_id)
    if not rec or (rec.get("user_id") and rec["user_id"] != uid):
        return None
    return rec


@app.post("/api/refine")
def refine(req: RefineRequest, request: Request) -> dict:
    if not config.anthropic_ready():
        raise HTTPException(400, "ANTHROPIC_API_KEY not configured.")
    # Authorize before billing: never charge for a request we're about to 404.
    deps.assert_session_owner(req.session_id, request)
    deps.ai_gate(request, "text")
    spent = deps.charge_ai(request, "refine")
    try:
        updated = claude_ai.refine(req.listing, req.prompt)
    except Exception as exc:  # noqa: BLE001 - surface a clear reason to the UI
        tokens.refund(spent)
        code, message = claude_ai.ai_error_message(exc)
        log.warning("refine failed (session=%s): %s", req.session_id, exc)
        raise HTTPException(code, message) from exc
    uid = deps.uid(request)
    if db.enabled():
        # Like a save: what the server owns restored, and the stage kept, from
        # the row as it is under the lock -- a sale or a publish recorded
        # between a read and this write is not undone. And checked: the
        # editor takes this answer as what the server now holds and sends
        # nothing more, so a refine that did not land must not look saved.
        saved = _write_copy_locked(req.session_id, updated, uid)
        revision = listing_writes.revision_of(saved)
        if saved is None and db.get_listing_strict(req.session_id) is None:
            # No row yet: created exactly as it always was.
            prev = _restore_server_state(req.session_id, updated, {})
            if db.upsert_listing(req.session_id, updated.model_dump(),
                                 status=_sticky_status(prev), user_id=uid):
                saved = updated.model_dump()
                revision = listing_writes.revision_of_record(
                    db.get_listing_best_effort(req.session_id))
        if not saved:
            tokens.refund(spent)
            raise errors.StorageUnavailable(
                "Couldn't save the refined listing just now, and you weren't "
                "charged for it. Try again in a moment.")
        result = listing_writes.as_listing(saved, updated)
        try:
            storage.save_listing(req.session_id, result)
        except Exception as exc:  # noqa: BLE001 - the DB row is the truth
            log.warning("refine: disk mirror not updated for %s: %s",
                        req.session_id, exc)
        return {**result.model_dump(), **revision}
    # One read serves both the server-owned state and the sticky status.
    prev = _restore_server_state(req.session_id, updated)
    storage.save_listing(req.session_id, updated)
    db.upsert_listing(req.session_id, updated.model_dump(),
                      status=_sticky_status(prev), user_id=uid)
    return updated.model_dump()


@app.post("/api/save/{session_id}")
def save_listing(session_id: str, listing: Listing, request: Request,
                 pre: listing_writes.Precondition = listing_writes.PRECONDITION,
                 ) -> dict:
    deps.assert_session_owner(session_id, request)
    if pre.invalid:
        return listing_writes.bad_precondition()
    if db.enabled():
        return _save_listing_locked(session_id, listing, deps.uid(request), pre)
    prev = _restore_server_state(session_id, listing)
    storage.save_listing(session_id, listing)
    # Checked, like the PATCH route directly below: `db.upsert_listing`
    # swallows its failures, and "saved" is the one word this route says. A
    # seller told their work is saved closes the tab. Called unconditionally
    # and only ENFORCED when there is a database — `db.enabled() and not
    # db.upsert_listing(...)` short-circuits, so without one the write would
    # never run at all.
    landed = db.upsert_listing(session_id, listing.model_dump(),
                               status=_sticky_status(prev), user_id=deps.uid(request))
    if db.enabled() and not landed:
        raise errors.StorageUnavailable(
            "Couldn't save your changes just now. They're still on screen — "
            "try again in a moment.")
    return {"saved": True}


def _save_listing_locked(session_id: str, listing: Listing, uid: Optional[str],
                         pre: "listing_writes.Precondition"):
    """POST /api/save with a database: the client's copy, with what the server
    owns restored from the row AS IT IS UNDER THE LOCK, and the stage kept by
    the same rule (_sticky_status) judged on that row.

    Restoring from a read taken before the write let a sale recorded in
    between come back as a live listing, and the stage computed from that
    read went with it. And the copy itself may be older than the row: a
    client that says which revision it loaded (If-Match, or the weaker
    base_updated_at) is answered 409 listing_changed, with the listing as it
    is now, when the row has moved since -- nothing is written. A client
    that says nothing (every installed app build) is saved as before."""
    expect = None
    if pre.given:
        try:
            expect = listing_writes.expected_rev(pre, db.get_listing(session_id))
        except listing_writes.ListingChanged as exc:
            return exc.response()

    saved = _write_copy_locked(session_id, listing.model_copy(deep=True), uid,
                               expect=expect)
    if listing_writes.is_conflict(saved, db):
        return listing_writes.changed_response(saved.record)
    if saved is None:
        if db.get_listing_strict(session_id) is not None:
            raise errors.StorageUnavailable(
                "Couldn't save your changes just now. They're still on "
                "screen — try again in a moment.")
        if expect:
            # Written from a revision of a listing deleted since.
            return listing_writes.changed_response(None)
        # A first save: nothing stored to restore from, and the row is
        # created exactly as it always was.
        prev = _restore_server_state(session_id, listing, {})
        if not db.upsert_listing(session_id, listing.model_dump(),
                                 status=_sticky_status(prev), user_id=uid):
            raise errors.StorageUnavailable(
                "Couldn't save your changes just now. They're still on "
                "screen — try again in a moment.")
        storage.save_listing(session_id, listing)
        return {"saved": True, **listing_writes.revision_of_record(
            db.get_listing_strict(session_id))}
    try:
        storage.save_listing(session_id, listing_writes.as_listing(saved, listing))
    except Exception as exc:  # noqa: BLE001 - the DB row is the truth
        log.warning("save: disk mirror not updated for %s: %s", session_id, exc)
    return {"saved": True, **listing_writes.revision_of(saved)}


def _staged_as_saved(current: Optional[str]) -> str:
    """The stage a whole-copy save leaves a row at, judged on its status as
    it is under the lock (see _sticky_status)."""
    return _sticky_status({"status": current})


def _write_copy_locked(session_id: str, listing: Listing, uid: Optional[str],
                       *, expect: Optional[int] = None,
                       stage=_staged_as_saved):
    """Write a client's whole copy `listing` over an EXISTING row, under the
    row lock: what the server owns restored from the row as it is then
    (_restore_server_state, into `listing` itself, so the caller holds what
    was written), and the status from `stage` of the row's status then.

    The save, refine and Shop Mode "Buy" each did this from a read taken
    before the write, so a sale or a publish recorded in between came back
    undone. Returns the persisted document, a falsy RevisionConflict when
    `expect` no longer matches, or None when nothing was written -- no row
    (the caller creates it as it always did) or a write that failed."""
    def _apply(stored: dict) -> dict:
        _restore_server_state(session_id, listing, {"listing": stored})
        return listing.model_dump()

    return db.mutate_listing_data(
        session_id, _apply, status=stage, user_id=uid,
        **({"expect_rev": expect} if expect is not None else {}))


# --- trading cards: the card panel ---------------------------------------------
# What the card pass found is the server's (see _restore_server_state); what
# the seller says about it comes in here, as FACTS, and the record is merged
# again from them. Every route is the caller's own listings only: the same
# ownership check as a save, which 404s another account's listing exactly as
# one that does not exist.

def _card_rate(request: Request) -> None:
    uid = deps.uid(request)
    if not ratelimit.check(f"cards:{uid or deps.client_ip(request)}",
                           max_attempts=ratelimit.CARD_MAX_CALLS):
        raise HTTPException(429, "Too many card lookups at once — wait a "
                                 "moment and try again.")


def _stored_listing_data(session_id: str, rec: Optional[dict]) -> dict:
    """The stored listing as a dict: the database's copy, else the disk's."""
    if rec:
        return rec.get("listing") or {}
    return storage.load_listing(session_id) or {}


def _save_card_change(session_id: str, change, uid: Optional[str]) -> Optional[CardRecord]:
    """Change the stored card record and nothing else, under the row's lock
    (db.mutate_listing_data), then the disk copy to match. `change(record)`
    edits the record in place. None when there is no card to change or the
    store refused the write -- the caller reports it, never "done"."""
    kept: dict = {}

    def mutate(data: dict) -> dict:
        raw = data.get("card")
        if not raw:
            return data
        record = CardRecord.model_validate(raw)
        change(record)
        data["card"] = record.model_dump()
        kept["card"] = record
        return data

    persisted = db.mutate_listing_data(session_id, mutate)
    if persisted is None:
        if db.enabled() and db.get_listing_best_effort(session_id):
            return None  # a row exists and the write did not land
        data = storage.load_listing(session_id)
        if not data:
            return None
        persisted = mutate(data)
    try:
        storage.save_listing(session_id, Listing.model_validate(persisted))
    except Exception as exc:  # noqa: BLE001 - the database copy is the record
        log.info("card: disk copy not updated for %s: %s", session_id,
                 type(exc).__name__)
    return kept.get("card")


@app.get("/api/cards/{session_id}")
def card_record(session_id: str, request: Request) -> dict:
    """The card record for one of the caller's listings, and which card
    sources this server has (so the panel can say why a lookup did not run
    rather than show an empty space). No credential, ever."""
    deps.assert_session_owner(session_id, request)
    card = _stored_card(session_id, db.get_listing_best_effort(session_id))
    return {"card": card.model_dump() if card else None,
            "sources": card_service.sources()}


@app.post("/api/cards/facts")
def card_facts(req: CardFactsRequest, request: Request) -> dict:
    """The seller's corrections to a card, applied: a field they fixed, the
    side of a record/photo disagreement that is right, a certificate number
    typed by hand (looked up with PSA when it is one), a candidate picked, a
    raw card's condition confirmed. The card is merged again from them --
    without re-reading the photos -- and the title (unless the seller edited
    it), specifics and condition follow. Saved, and kept apart in
    card_facts.json so a re-run ("Start over") keeps every one of them.

    The answer is the listing as it now stands, which the editor adopts."""
    deps.assert_session_owner(req.session_id, request)
    _card_rate(request)
    if not card_service.enabled():
        raise HTTPException(400, "Card identification is switched off on this server.")
    listing = req.listing
    prev = _restore_server_state(req.session_id, listing)
    new = req.facts.model_dump(exclude_none=True, exclude={"candidate"})
    if req.facts.candidate is not None:
        picked = card_service.candidate_fields(listing.card, req.facts.candidate)
        if picked is None:
            raise HTTPException(400, "That match is no longer on this card — "
                                     "reload the listing.")
        # Picking a candidate is saying which card this is.
        new["fields"] = {**picked, **(new.get("fields") or {})}
        new["confirmed"] = True
    old = (storage.load_card_facts(req.session_id)
           or card_service.facts_from_record(listing.card))
    merged = card_service.merge_facts(old, new)
    storage.save_card_facts(req.session_id, merged)
    record = card_service.apply_facts(listing, req.session_id, merged,
                                      condition=card_service.touches_condition(new))
    # What the facts changed (the title, the specifics, the condition) is the
    # seller's edit as much as a typed one, and a revise has to send it.
    dirty_fields.accumulate(listing, _stored_listing_data(req.session_id, prev))
    storage.save_listing(req.session_id, listing)
    landed = db.upsert_listing(req.session_id, listing.model_dump(),
                               status=_sticky_status(prev), user_id=deps.uid(request))
    if db.enabled() and not landed:
        raise errors.StorageUnavailable(
            "Couldn't save that just now. Your change is still on screen — "
            "try again in a moment.")
    log.info("card facts: session=%s cert=%s verified=%s", req.session_id,
             record.cert.status, record.verified)
    return {"listing": listing.model_dump(), "card": record.model_dump()}


@app.post("/api/cards/comps")
def card_comps(req: CardListingRequest, request: Request) -> dict:
    """Look the card's market up again: sold prices for this exact card and
    grade first, live asking prices second, kept apart and never blended.
    The asking price is NOT changed here -- the panel offers the figure and
    the seller decides; a price they typed is theirs."""
    deps.assert_session_owner(req.session_id, request)
    _card_rate(request)
    card = _stored_card(req.session_id, db.get_listing_best_effort(req.session_id))
    if card is None or not card_service.handles(Listing(card=card)):
        raise HTTPException(400, "This listing isn't a single trading card.")
    comps = card_service.comps_for(card, req.listing.category_id or "",
                                   session_id=req.session_id,
                                   ai_estimate=req.listing.price)
    saved = _save_card_change(req.session_id,
                              lambda record: setattr(record, "comps", comps),
                              deps.uid(request))
    if saved is None:
        raise errors.StorageUnavailable(
            "Couldn't save the comps just now — try again in a moment.")
    return {"card": saved.model_dump()}


@app.post("/api/cards/confirm")
def card_bulk_confirm(req: CardBulkConfirmRequest, request: Request) -> dict:
    """Confirm the identification on several card drafts at once (the bulk
    review). A draft whose certificate record disagrees with its photos is
    skipped and named: that is a decision for its own panel. Raw conditions
    are not confirmed here -- see CardBulkConfirmRequest."""
    _card_rate(request)
    uid = deps.uid(request)
    confirmed: list[str] = []
    skipped: list[dict] = []
    for sid in dict.fromkeys(req.session_ids):
        try:
            deps.assert_session_owner(sid, request)
        except HTTPException:
            skipped.append({"session_id": sid, "reason": "not found"})
            continue
        card = _stored_card(sid, db.get_listing_best_effort(sid))
        if card is None or not card_service.handles(Listing(card=card)):
            skipped.append({"session_id": sid, "reason": "not a single card"})
            continue
        if card.open_conflicts():
            skipped.append({"session_id": sid,
                            "reason": "the certificate record and the photos disagree"})
            continue
        facts = card_service.merge_facts(
            storage.load_card_facts(sid) or card_service.facts_from_record(card),
            {"confirmed": True})
        storage.save_card_facts(sid, facts)

        def _confirm(record: CardRecord, at=facts.get("confirmed_at", "")) -> None:
            record.confirmed = True
            record.confirmed_at = at
        if _save_card_change(sid, _confirm, uid) is None:
            skipped.append({"session_id": sid, "reason": "couldn't save just now"})
            continue
        confirmed.append(sid)
    log.info("card confirm: %d confirmed, %d skipped user=%s", len(confirmed),
             len(skipped), uid)
    return {"confirmed": confirmed, "skipped": skipped}


@app.post("/api/cards/review")
def card_review(req: CardBatchRequest, request: Request) -> dict:
    """The bulk review of a batch's card drafts, in one answer: each card's
    identity and what still needs the seller, which drafts are copies of one
    printing that could be ONE listing with a quantity, and which are the
    same slab (one cert number) drafted twice. Read-only: nothing is
    confirmed, combined or deleted here."""
    _card_rate(request)
    cards: list[dict] = []
    records: list[tuple[str, CardRecord]] = []
    skipped: list[dict] = []
    for sid in dict.fromkeys(req.session_ids):
        try:
            deps.assert_session_owner(sid, request)
        except HTTPException:
            skipped.append({"session_id": sid, "reason": "not found"})
            continue
        rec = db.get_listing_best_effort(sid)
        card = _stored_card(sid, rec)
        if card is None:
            skipped.append({"session_id": sid, "reason": "not a card"})
            continue
        data = _stored_listing_data(sid, rec)
        records.append((sid, card))
        cards.append({
            "session_id": sid,
            "title": str(data.get("title") or "")[:120],
            "price": data.get("price"),
            "route": card.route, "kind": card.kind,
            "subject": card.subject, "card_number": card.card_number,
            "grader": card.grader, "grade": card.grade,
            "cert_number": card.cert_number,
            "cert_status": card.cert.status if card.cert else "",
            "verified": card.verified, "confidence": card.confidence,
            "confirmed": card.confirmed,
            "problems": [t for t, _fix in card_service.blocking_problems(Listing(card=card))],
        })
    return {"cards": cards,
            "copies": card_service.quantity_candidates(records),
            "shot_twice": card_service.shot_twice(records),
            "skipped": skipped}


@app.post("/api/cards/combine")
def card_combine(req: CardCombineRequest, request: Request) -> dict:
    """List copies of one raw card as ONE listing with a quantity: the first
    draft stays, with the quantity raised by the others', and the others are
    deleted. Refused unless every draft is an unpublished single raw card of
    the same printing in the same confirmed-or-proposed condition: two slabs,
    two serial-numbered cards or two conditions are never one listing,
    however alike the artwork (recognition.can_share_a_listing)."""
    ids = list(dict.fromkeys(req.session_ids))
    if len(ids) < 2:
        raise HTTPException(400, "Pick at least two copies to combine.")
    _card_rate(request)
    uid = deps.uid(request)
    for sid in ids:
        deps.assert_session_owner(sid, request)
    records = []
    for sid in ids:
        rec = db.get_listing_best_effort(sid)
        data = _stored_listing_data(sid, rec)
        if not data:
            raise HTTPException(404, "Listing not found")
        if (rec or {}).get("status") in STICKY_STATUSES or data.get("ebay_listing_id"):
            raise HTTPException(400, "Only drafts can be combined — one of these is "
                                     "already on eBay.")
        records.append((sid, rec, Listing.model_validate(data)))
    keeper = records[0][2]
    if not card_service.handles(keeper) or keeper.card.kind != "raw":
        raise HTTPException(400, "Only ungraded single cards can share a listing.")
    for _sid, _rec, other in records[1:]:
        if not card_service.can_share(keeper, other):
            raise HTTPException(400, "These aren't copies of one card in one "
                                     "condition — a slab, a numbered card or a "
                                     "different condition is its own listing.")
    total = sum(max(1, int(lst.quantity or 1)) for _s, _r, lst in records)
    keep_id, keep_rec = records[0][0], records[0][1]
    keeper.quantity = total
    storage.save_listing(keep_id, keeper)
    landed = db.upsert_listing(keep_id, keeper.model_dump(),
                               status=_sticky_status(keep_rec), user_id=uid)
    if db.enabled() and not landed:
        raise errors.StorageUnavailable("Couldn't save that just now — nothing "
                                        "was combined. Try again in a moment.")
    removed = []
    for sid, _rec, _lst in records[1:]:
        try:
            if db.delete_listing(sid, uid) or not db.enabled():
                removed.append(sid)
                deps.in_background(_purge_session_images_best_effort, sid,
                                   what="card combine cleanup")
        except errors.StorageUnavailable as exc:
            log.warning("card combine: couldn't remove %s: %s", sid, exc)
    log.info("card combine: kept=%s quantity=%d removed=%d user=%s", keep_id,
             total, len(removed), uid)
    return {"kept": keep_id, "quantity": total, "removed": removed,
            "listing": keeper.model_dump()}


# What a card-level control may change without opening the editor, on a
# listing at ANY stage. Small on purpose: a patch route that accepts anything
# is a full replace with extra steps, and the caller can then send every field
# and reintroduce the very lost update this exists to prevent.
#
# `listing_format` and `auction_start_price` are here for the format picker on
# a draft card (frontend FormatQuickPick). They travel together: an auction is
# priced by its starting bid, so a route that took the format but not the bid
# would let a card switch a draft to a format it could not then finish -- and
# the seller would have to open the editor anyway, which is the trip the
# picker exists to save.
_PATCHABLE = ("fulfillment_policy_id", "category_id", "category_suggestion",
              "price", "quantity", "condition", "condition_descriptors",
              "listing_format", "auction_start_price")

# What the EDITOR may change through the same door, one field at a time, on a
# listing eBay does not have yet. This is the autosave's whole vocabulary: the
# editor diffs what the seller typed against what the server holds and sends
# the keys that differ (see LISTING_REDESIGN.md, Phase 0/1). Still an explicit
# list, and still not a full replace -- the client has to NAME a field, and
# nothing here is one the server owns.
#
# What is NOT here, and must never be: the photo set (`images`, `image_urls`)
# and the video set have their own routes with their own guards; `sku`,
# `source`, `ebay_listing_id`, `marketplaces` and the rest of
# state.SERVER_OWNED_FIELDS are the publish/sync machinery's, and a client
# echoing a stale copy of them is exactly how a live listing gets duplicated;
# `missing_info`, `ai_confidence` and `enriched_at` are the draft's own
# verdicts; `dirty_fields`, `remote_shadow` and `conflicts` are the sync's
# bookkeeping; `status` is a column, not a field.
_EDITOR_PATCHABLE = (
    "title", "subtitle", "brand", "description", "condition_description",
    "item_specifics",
    "package_weight_lb", "package_weight_oz",
    "package_length_in", "package_width_in", "package_height_in",
    "purchase_price", "retail_price", "promote", "ad_rate_percent",
    "auction_duration", "store_category_id", "store_category_name",
    "etsy", "depop", "currency",
)

# The stages at which a listing is eBay's as much as the seller's. An edit to
# one of these has to reach eBay in the same breath -- /quick-edit saves AND
# revises, the editor's Update Live Listing does the same -- so a background
# save that only writes the row would put the card and the live listing out of
# step with nothing on either screen saying so. The card fields above stay
# open here: they are what the grid has always been allowed to change on a
# live listing, and the revise picks them up from dirty_fields.
_PATCH_LIVE_STAGES = ("published", "live", "sold")


@app.patch("/api/listings/{session_id}")
def patch_listing(session_id: str, payload: dict, request: Request) -> dict:
    """Change named fields on a listing, leaving the rest as stored.

    `POST /api/save/{id}` is a full REPLACE and has to be — clearing a
    subtitle means sending the listing without one. The problem is what got
    built on top: a card that changes a shipping policy or a category does it
    by spreading the whole listing it happens to be holding, which came from
    the last /api/listings load. A title fixed in the editor in another tab,
    or anything a background sync pulled in since, is overwritten by that
    older copy the moment somebody picks from a dropdown.

    Same reasoning as PATCH .../images/order above, which exists because "a
    reorder could overwrite a title edit made in another tab with a stale
    copy". A patch says what changed and nothing else, so there is no stale
    copy to send.

    The merged listing comes back so the caller can refresh from the answer
    rather than from the copy it already had — which is the copy that was
    stale.
    """
    deps.assert_session_owner(session_id, request)
    rec = _owned_listing(session_id, request)

    # `_base`: the value the client believes is stored for each field it is
    # changing (listing-editor.md 5.4). Out before the allow-list, judged in
    # _apply under the row lock; a patch without it is unchanged.
    payload = dict(payload or {})
    base = payload.pop("_base", None)
    if base is not None and not isinstance(base, dict):
        return listing_writes.refusal(
            400, "bad_base", "This change couldn't be checked against the "
                             "saved listing. Reload the listing and try again.")
    allowed = _PATCHABLE + _EDITOR_PATCHABLE
    changes = {k: v for k, v in payload.items() if k in allowed}
    if not changes:
        raise HTTPException(
            400, "Nothing to change. Send one of: " + ", ".join(allowed) + ".")
    # A listing eBay is showing takes the card fields only. Refused rather
    # than quietly saved: a save the seller is told happened, on a listing
    # whose live copy never heard about it, is the worse outcome.
    editor_only = [k for k in changes if k not in _PATCHABLE]
    if editor_only and (rec.get("status") or "") in _PATCH_LIVE_STAGES:
        raise HTTPException(
            409, "This listing is live on eBay — changes to it go out with "
                 "Update Live Listing, not a background save.")
    # Checked here rather than on the model, because the model is also what
    # every stored listing is loaded THROUGH: a validator that refused an
    # unrecognised format would turn a bad value already on disk into a
    # listing nobody can open or fix. This is the door being opened, so this
    # is where the value is checked. Unlike a bad price, a bad format fails
    # silently -- the publisher's branch is `startswith("AUCTION")`, so
    # "auctoin" goes out as a Buy It Now and nothing anywhere says so.
    if "listing_format" in changes:
        fmt = str(changes["listing_format"] or "").strip().upper()
        if fmt not in LISTING_FORMATS:
            raise HTTPException(
                400, "That selling format isn't one we can publish. Pick one "
                     "of: " + ", ".join(LISTING_FORMATS) + ".")
        changes["listing_format"] = fmt

    conflicts: list[dict] = []

    def _apply(stored: dict) -> dict:
        """Lay `changes` over the listing as stored, and nothing else -- less
        any field whose stored value is not the one the client believed
        (`_base`). Runs more than once (the check below, then under the
        lock), so the conflicts are worked out afresh on every run."""
        conflicts[:] = listing_writes.base_conflicts(stored, base or {}, changes)
        moved = {c["field"] for c in conflicts}
        mine = {k: v for k, v in changes.items() if k not in moved}
        if not mine:
            return stored
        merged = dict(stored or {})
        merged.update(mine)
        if "price" in mine:
            # A markdown typed on a card counts exactly as much as one made
            # in the editor or by the bulk button: it is the advice taken,
            # and the suggestion has to stop asking for it. (Unconditional
            # this would be a no-op — `merged` carries the stored stamp
            # already — but the guard says which change this is here for.)
            merged["price_lowered_at"] = recommender.price_drop_stamp(
                stored or {}, merged.get("price"))
        listing = Listing(**merged)
        # Nothing in either allow-list is server-owned, so this changes
        # nothing today. It is here so that the day a field is added to one
        # list without being checked against the other, the stored value
        # still wins.
        marketplace_state.restore_server_fields(listing, stored or {})
        # Marked so the next revise actually carries it: a live listing's
        # shipping policy changed from a card has to reach eBay, and a
        # revise only sends fields the seller is known to have edited.
        listing.mark_dirty(*mine)
        return listing.model_dump()

    # Validated against the copy just read, so a bad value is a 400 with the
    # model's own reason -- the locked write below cannot raise one, because
    # db.mutate_listing_data turns any exception into "not saved".
    try:
        _apply(rec.get("listing") or {})
    except Exception as exc:  # noqa: BLE001 - a bad value is the caller's
        raise HTTPException(
            400, "That value isn't valid: " + _validation_summary(exc)) from exc

    # Written under the row lock, from the row as it is AT THAT MOMENT, like
    # PATCH .../images/order. The plain read-then-upsert this replaced had a
    # race with publish: a listing that went live between the read above and
    # the write landed back in the row as the pre-publish copy, with no eBay
    # id and -- `status=_sticky_status(rec)` reading the stale record -- as a
    # draft. The next publish then found no id and listed it twice.
    #
    # `status=None`: a patch changes fields, never the stage. There is no
    # sticky-status computation left to get wrong.
    data = db.mutate_listing_data(session_id, _apply, status=None,
                                  user_id=rec.get("user_id"))
    if data is None:
        raise errors.StorageUnavailable(
            "Couldn't save that change just now. Try again in a moment.")
    # Keep the on-disk copy in step; the row is the truth and was written.
    try:
        storage.save_listing(session_id, Listing(**data))
    except Exception as exc:  # noqa: BLE001 - the DB row is the truth
        log.warning("patch: disk mirror not updated for %s: %s", session_id, exc)
    moved = {c["field"] for c in conflicts}
    return {"ok": True, "listing": data,
            "applied": [k for k in changes if k not in moved],
            "conflicts": list(conflicts),
            **listing_writes.revision_of(data)}


# What a card's "Quick edit" panel may change, on a listing at any stage the
# grid can edit it in.
#
# PATCH above is the draft cards' door, and it only SAVES: its fields are
# decisions made before anything is on eBay. This is the door for the rest of
# the grid. A live listing's title, price or stock changed from its card has
# to reach eBay in the same request, or the card and the listing disagree
# with nothing on either screen saying so — which is exactly why the card
# controls were kept off live listings until now.
#
# Every field here is one a revise can carry (ebay_trading.REVISABLE_FIELDS),
# except `purchase_price`: the seller's own cost basis, read by the profit
# line and never sent to any marketplace. Category and format stay out on
# purpose — a live listing's format is fixed once eBay has it, and a category
# change drags in a new set of required item specifics that only the editor
# can show.
_QUICK_EDITABLE = ("title", "price", "quantity", "condition",
                   "condition_descriptors", "brand", "fulfillment_policy_id",
                   "purchase_price")
# The stages a quick edit only saves, and the ones it saves AND sends. A sold
# listing is the archive of one finished sale and an ended one is relisted as
# a new listing, never revised (eBay refuses to revise a finished item), so
# neither is in either list.
_QUICK_EDIT_SAVED = ("draft", "dry_run", "unlisted")
_QUICK_EDIT_SENT = ("published", "live")
_CONDITION_ENUM = re.compile(r"^[A-Z][A-Z_]{1,39}$")


def _quick_money(label: str, value) -> float:
    """A money field from a card, or a 400 the seller can read."""
    if isinstance(value, bool):
        raise HTTPException(400, f"{label} has to be a number.")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise HTTPException(400, f"{label} has to be a number.") from None
    if not math.isfinite(number) or number < 0:
        raise HTTPException(400, f"{label} can't be negative.")
    return round(number, 2)


def _quick_edit_value(name: str, value, *, live: bool, fmt: str):
    """One quick-edit field, checked and normalised — or a 400 that names it.

    Checked here rather than left to the model, for the reason patch_listing
    gives: the model is also what every STORED listing loads through, so it
    truncates and coerces rather than refusing. A seller typing into a box is
    the one caller who can act on a refusal, and a title quietly cut at 80
    characters is a title they did not write.
    """
    if name == "title":
        title = str(value or "").strip()
        if not title:
            raise HTTPException(400, "A listing needs a title.")
        if len(title) > TITLE_MAX_CHARS:
            raise HTTPException(
                400, f"eBay titles stop at {TITLE_MAX_CHARS} characters — this "
                     f"one is {len(title)}.")
        return title
    if name == "price":
        if value is None or value == "":
            if live:
                raise HTTPException(400, "A live listing needs a price.")
            return None
        # A plain auction has no Buy It Now at all, and the revise writes
        # `price` as <BuyItNowPrice> on anything auction-shaped — so a number
        # typed here would ADD a Buy It Now to an auction that never had one.
        # Its opening bid is not revisable once it is live.
        if live and fmt == "AUCTION":
            raise HTTPException(
                400, "A live auction sells to the highest bid — it has no Buy "
                     "It Now price to change, and eBay won't move its opening "
                     "bid once it's live.")
        price = _quick_money("The price", value)
        if live and price <= 0:
            raise HTTPException(400, "A live listing needs a price above zero.")
        return price
    if name == "purchase_price":
        if value is None or value == "":
            return None
        return _quick_money("What you paid", value)
    if name == "quantity":
        if isinstance(value, bool):
            raise HTTPException(400, "Quantity has to be a whole number.")
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise HTTPException(400, "Quantity has to be a whole number.") from None
        if not math.isfinite(number) or not number.is_integer() or number < 0:
            raise HTTPException(400, "Quantity has to be a whole number, zero or more.")
        return int(number)
    if name == "condition":
        condition = str(value or "").strip().upper()
        if not _CONDITION_ENUM.match(condition):
            raise HTTPException(400, "That condition isn't one eBay knows.")
        return condition
    if name == "condition_descriptors":
        if value is None:
            return []
        if not isinstance(value, list):
            raise HTTPException(400, "The condition's details didn't come through right.")
        return value
    # brand, fulfillment_policy_id: free text, capped by the model.
    return str(value or "").strip()


def _quick_edit_targets(listing: Listing) -> list[str]:
    """Every marketplace this listing is live on right now — and only those.

    A quick edit updates the copies that exist; it never creates one. eBay
    counts when the record carries its item id (the status alone is not
    enough: a listing live only on Etsy reads "published" too, and a live
    publish without an item id is a CREATE). Anywhere else counts when its
    own state says published.
    """
    targets = ["ebay"] if (listing.ebay_listing_id or "").strip() else []
    for key, state in (listing.marketplaces or {}).items():
        if key == "ebay" or key in targets:
            continue
        if getattr(state, "status", "") == "published" and marketplaces.get(key):
            targets.append(key)
    return targets


def _quick_edit_sentence(outcomes: dict) -> str:
    """One line for the toast: where the change landed, and where it didn't."""
    if list(outcomes) == ["ebay"]:
        outcome = outcomes["ebay"]
        # The provider's own sentence either way: on success it is
        # revise_message (which already names anything eBay could not take),
        # and on a refusal it is eBay's reason, which the client improves on
        # from `issues` where it can (publishShared.blockedReason).
        return outcome.message or ("Your eBay listing has been updated." if outcome.ok
                                   else "eBay didn't take the change.")
    done = [_marketplace_label(k) for k, o in outcomes.items() if o.ok]
    missed = [(k, o) for k, o in outcomes.items() if not o.ok]
    parts = []
    if done:
        parts.append("Updated on " + " and ".join(done) + ".")
    for key, outcome in missed:
        parts.append(f"{_marketplace_label(key)} didn't take it: "
                     f"{outcome.message or 'no reason given'}")
    return " ".join(parts) or "Nothing was updated."


def _undo_quick_edit(session_id: str, stored: dict, fields, uid: Optional[str]
                     ) -> Optional[dict]:
    """Put the named fields back as they were before a change no marketplace
    would take. Returns the restored listing, or None when the write did not
    land — in which case the change is still saved here, still marked, and
    the answer has to say so rather than claim nothing changed.

    Why undo at all: the card shows what the record holds. A price eBay
    refused, left in the record, is a card showing $1.00 over a listing
    selling at $19.99 — the disagreement this route exists to prevent, now
    caused by it. Only the named fields go back (and the marks, and the
    markdown stamp a price change moved); anything another writer touched in
    the meantime is left alone.
    """
    def _restore(data: dict) -> dict:
        for name in fields:
            if name in stored:
                data[name] = stored[name]
            else:
                data.pop(name, None)
        data["dirty_fields"] = list(stored.get("dirty_fields") or [])
        if "price" in fields:
            data["price_lowered_at"] = stored.get("price_lowered_at") or ""
        return data

    if db.enabled():
        data = db.mutate_listing_data(session_id, _restore, user_id=uid)
        if data is None:
            return None
    else:
        disk = storage.load_listing(session_id)
        if disk is None:
            return None
        data = _restore(dict(disk))
    try:
        storage.save_listing(session_id, Listing(**data))
    except Exception as exc:  # noqa: BLE001 - the row is the truth
        log.warning("quick edit: disk mirror not restored for %s: %s", session_id, exc)
    return data


@app.post("/api/listings/{session_id}/quick-edit")
def quick_edit_listing(session_id: str, payload: dict, request: Request) -> dict:
    """Change named fields from a listing's card, and put a live listing's
    change where its buyers see it.

    Named fields only, like PATCH: the card holds whatever /api/listings
    last loaded, and writing that back is how a title fixed in another tab
    gets overwritten. The request says what the seller changed and nothing
    else.

    A draft or a Shop Mode find is saved and that is all. A LIVE listing is
    saved and then revised on every marketplace it is live on, through the
    same providers the editor's Update uses — so the revise carries only the
    fields this edit changed (dirty_fields), the checklist runs, and eBay's
    refusal comes back in eBay's words. Only fields that actually changed
    are marked, so a stale card re-sending the value eBay already has sends
    nothing; a field this request names that an earlier attempt left
    undelivered goes again, which is what the card's "Try again" is.

    The save happens first, because the revise is built from the saved
    record. When no marketplace takes the change it is put back
    (_undo_quick_edit) and the answer says nothing changed, so the card goes
    on showing what buyers see; the panel keeps what the seller typed, to fix
    and send again. An answer that never came back is NOT undone — the change
    may well be live — and neither is a fan-out where one marketplace took
    it. What is refused BEFORE anything is written: an unconnected eBay
    account, and a listing with variations, whose revise would be refused
    whole (ebay_trading.build_revise_item).
    """
    deps.assert_session_owner(session_id, request)
    uid = deps.uid(request)
    rec = _owned_listing(session_id, request)
    status = rec.get("status") or "draft"
    if status == "sold":
        raise HTTPException(
            409, "This listing has sold — it's archived under Inactive. Use "
                 "Relist as new listing to sell another one.")
    if status == "ended":
        raise HTTPException(
            409, "This listing has ended — open it and relist it to change it.")
    live = status in _QUICK_EDIT_SENT
    if not live and status not in _QUICK_EDIT_SAVED:
        raise HTTPException(409, "This one can't be changed from its card — open it instead.")

    asked = {k: v for k, v in (payload or {}).items() if k in _QUICK_EDITABLE}
    if not asked:
        raise HTTPException(
            400, "Nothing to change. Send one of: " + ", ".join(_QUICK_EDITABLE) + ".")
    stored = dict(rec.get("listing") or {})
    fmt = str(stored.get("listing_format") or "FIXED_PRICE").strip().upper()
    changes = {k: _quick_edit_value(k, v, live=live, fmt=fmt) for k, v in asked.items()}

    merged = {**stored, **changes}
    if "price" in changes:
        # A markdown typed on a card is the advice taken, exactly as in PATCH.
        merged["price_lowered_at"] = recommender.price_drop_stamp(
            stored, merged.get("price"))
    try:
        listing = Listing(**merged)
    except Exception as exc:  # noqa: BLE001 - a bad value is the caller's
        raise HTTPException(
            400, "That value isn't valid: " + _validation_summary(exc)) from exc
    # Marked only where the value MOVED. purchase_price is not a tracked field,
    # so it is never marked and never offered to a marketplace.
    edited = [n for n in dirty_fields.changed_fields(listing, stored) if n in changes]
    listing.mark_dirty(*edited)
    pending = set(stored.get("dirty_fields") or ())
    to_send = sorted(set(edited) | (set(changes) & pending))
    targets = _quick_edit_targets(listing) if live and to_send else []

    creds = None
    if "ebay" in targets:
        creds = marketplaces.get("ebay").creds_for(uid)
        if not creds:
            raise HTTPException(
                400, "Connect eBay first — this listing is live there, and a "
                     "change made here has to reach it. Nothing was saved.")
        if listing.has_variations:
            raise HTTPException(
                409, "This listing has size or colour variations, and Thryft "
                     "Shop can't edit those yet — changing it here could remove "
                     "them. Edit it on eBay in Seller Hub. Nothing was saved.")

    data = listing.model_dump()
    # The revision each answer below hands back with its copy, so the card
    # that keeps the copy keeps a revision its next If-Match can use.
    revision: dict = {}
    if db.enabled():
        # Only what this edit changed goes onto the row as it is now, and the
        # stage is not this edit's to move: a sale the sync recorded, or a
        # publish that finished, after the read above is kept (S8).
        saved = listing_writes.save_changes(
            session_id, rec, data, fallback_status=status,
            user_id=rec.get("user_id") or uid, store=db)
        if not saved:
            raise errors.StorageUnavailable(
                "Couldn't save that change just now — nothing has changed. Try "
                "again in a moment.")
        listing = listing_writes.as_listing(saved, listing)
        data = listing.model_dump()
        revision = listing_writes.revision_of(saved)
    storage.save_listing(session_id, listing)

    if not targets:
        paid_only = not edited and "purchase_price" in changes \
            and changes["purchase_price"] != stored.get("purchase_price")
        message = ("Saved." if edited or not live
                   else "Saved — what you paid stays here; it never goes to eBay."
                   if paid_only else "Nothing changed.")
        return {"ok": True, "saved": True, "listing": data, "status": status,
                **revision, "pushed": [], "results": {}, "message": message}

    prev = {**rec, "listing": data}
    base_url = _base_url(request)
    if targets == ["ebay"]:
        # The editor's own route for an eBay-only listing (the legacy path of
        # /api/publish), so a revise from a card and one from the editor are
        # the same revise. Isolated like _publish_targets isolates each
        # provider: the save above has landed, and whatever happens to the
        # revise is an answer about the revise, not a failed save.
        try:
            outcome = marketplaces.get("ebay").publish(
                PublishContext(session_id=session_id, listing=listing, mode="live",
                               base_url=base_url, uid=uid, prev_record=prev),
                creds)
        except HTTPException as exc:
            outcome = PublishOutcome(ok=False, message=str(exc.detail))
        except Exception as exc:  # noqa: BLE001 - the save stands either way
            log.warning("quick edit: revise crashed for %s: %s", session_id, exc)
            outcome = PublishOutcome(
                ok=False, outcome_unknown=True,
                message="We couldn't confirm eBay took the change — check the "
                        "listing on eBay before changing it again.")
        _record_publish_verdict(session_id, uid, [outcome], "live")
        outcomes = {"ebay": outcome}
    else:
        outcomes = _publish_targets(session_id, listing, "live", targets, uid,
                                    base_url, prev)

    results = {
        key: {"ok": o.ok, "message": o.message, "issues": o.issues,
              **({"outcome_unknown": True} if o.outcome_unknown else {})}
        for key, o in outcomes.items()
    }
    message = _quick_edit_sentence(outcomes)
    refused = not any(o.ok or o.outcome_unknown for o in outcomes.values())
    if refused:
        restored = _undo_quick_edit(session_id, stored, list(changes), uid)
        if restored is not None:
            return {"ok": False, "saved": False, "listing": restored,
                    **listing_writes.revision_of(restored),
                    "status": status, "pushed": targets, "results": results,
                    "message": message}
        log.warning("quick edit: %s was refused and could not be put back", session_id)

    # The record as the revise left it: dirty marks cleared on acceptance, a
    # category eBay remapped, the status it settled on. Falls back to this
    # request's copy when there is no row to read — never to an error, because
    # the change has already happened and the answer has to say so.
    fresh = None
    try:
        fresh = db.get_listing(session_id) if db.enabled() else None
    except errors.StorageUnavailable as exc:
        log.info("quick edit: couldn't re-read %s after the revise: %s", session_id, exc)
    return {"ok": all(o.ok for o in outcomes.values()), "saved": True,
            "listing": (fresh or {}).get("listing") or data,
            "status": (fresh or {}).get("status") or status,
            **(listing_writes.revision_of_record(fresh) if fresh
               else revision),
            "pushed": targets, "results": results,
            "message": message}


def _listing_image_order(session_id: str,
                         rec: Optional[dict]) -> Optional[list[str]]:
    """The photo order this listing is SAVED with, or None when it is saved
    nowhere yet.

    The database row first, then the on-disk draft. The disk fallback is not
    belt-and-braces: a database is optional (README: set DATABASE_URL "to
    persist every listing"), and even where one is configured a row can be
    absent because an earlier upsert never landed. With the row as the only
    source, "no row" reads as "this listing has no photos" — which is what
    turned every reorder on such a listing into the 409 below, telling the
    seller their photos had "changed somewhere else" when nothing had
    changed anywhere.
    """
    stored = [str(n) for n in ((rec or {}).get("listing") or {}).get("images") or []]
    if stored:
        return stored
    disk = storage.load_listing(session_id)
    if disk is None:
        return None
    return [str(n) for n in (disk.get("images") or [])]


def _save_image_order(session_id: str, rec: Optional[dict],
                      images: list[str], user_id: Optional[str]) -> list[str]:
    """Persist `images` as the listing's photo order, and nothing else.

    RAISES rather than reporting a save that recorded nothing: the caller's
    client has already moved (or removed) the photo on screen, so a write
    that quietly went nowhere is the seller dragging their main photo into
    place and finding it moved again after a reload.
    """
    def _set_order(data: dict) -> dict:
        data["images"] = list(images)
        return data

    if rec:
        # A row exists, so it is the truth. Written under the row lock, like
        # every other write that shares a listing with publish's background
        # threads — and a failure is reported, not papered over with the disk
        # copy, because the row is what the next page load reads.
        # status=None: a photo-order write never changes the stage. Passing
        # the status read before the request did let a stale read demote a
        # listing published in between back to "draft".
        data = db.mutate_listing_data(session_id, _set_order,
                                      status=None, user_id=user_id)
        if data is None:
            raise errors.StorageUnavailable(
                "Couldn't update this listing's photos just now — nothing has "
                "changed. Try again in a moment.")
        # Keep the on-disk copy in step; eBay is served photos in this order.
        try:
            storage.save_listing(session_id, Listing(**data))
        except Exception as exc:  # noqa: BLE001 - the DB row is the truth
            log.warning("images: disk mirror not updated for %s: %s",
                        session_id, exc)
        return [str(n) for n in (data.get("images") or images)]

    # No row: the on-disk draft is the listing (see _listing_image_order).
    disk = storage.load_listing(session_id)
    if disk is None:
        raise errors.StorageUnavailable(
            "Couldn't update this listing's photos just now — this listing "
            "isn't saved yet. Try again in a moment.")
    data = _set_order(dict(disk))
    try:
        storage.save_listing(session_id, Listing(**data))
    except Exception as exc:  # noqa: BLE001 - nothing was persisted; say so
        log.warning("images: could not write the order for %s: %s", session_id, exc)
        raise errors.StorageUnavailable(
            "Couldn't update this listing's photos just now — nothing has "
            "changed. Try again in a moment.") from exc
    return [str(n) for n in (data.get("images") or images)]


@app.patch("/api/listings/{session_id}/images/order")
def reorder_images(session_id: str, req: ImageOrderRequest,
                   request: Request) -> dict:
    """Persist the photo order, and nothing else.

    Reordering used to ride on POST /api/save with the WHOLE listing attached,
    which made a drag do two things it should never do: ship every field the
    editor happens to be holding (so a reorder could overwrite a title edit
    made in another tab with a stale copy), and depend on that whole payload
    validating. A dedicated endpoint means a drag persists a list of names.

    The new order has to be a PERMUTATION of the stored one. That is the
    guard that matters: a client working from a stale list would otherwise
    DELETE the photos missing from it, and "my photos vanished when I dragged
    one" is a considerably worse bug than the one being fixed. A mismatch is
    409 — the client refetches rather than forcing its stale view through.

    What the guard compares against is the listing as it is SAVED — row,
    on-disk draft, or (for a session whose draft predates either) the
    optimized files themselves. Comparing against the database row alone made
    the guard fire on listings that had drifted from it for reasons that were
    never the client's doing, and the seller was told their photos had changed
    somewhere else when they had not changed at all.
    """
    deps.assert_session_owner(session_id, request)
    rec = db.get_listing(session_id) or {}
    stored = _listing_image_order(session_id, rec)
    if not stored:
        # Never saved with a photo list of its own: the files on the volume
        # are the only record of what this session holds.
        stored = storage.list_optimized(session_id)
    wanted = [str(n).strip() for n in req.images if str(n).strip()]
    if sorted(wanted) != sorted(stored):
        log.info("reorder rejected: session=%s sent=%d stored=%d",
                 session_id, len(wanted), len(stored))
        raise HTTPException(
            409, "This listing's photos changed somewhere else — reopen it "
                 "and try the reorder again.")
    if wanted == stored:
        return {"images": stored}

    saved = _save_image_order(session_id, rec, wanted, deps.uid(request))
    log.info("reorder: session=%s %d photos", session_id, len(saved))
    return {"images": saved}


@app.post("/api/item-aspects")
def item_aspects(payload: dict, request: Request) -> dict:
    """Required + recommended item specifics eBay defines for a category."""
    _taxonomy_guard(request)
    if not config.taxonomy_ready():
        raise HTTPException(400, "EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not configured.")
    cid = str(payload.get("category_id", "")).strip()
    if not cid:
        raise HTTPException(400, "category_id is required")
    try:
        return taxonomy.item_aspects(cid)
    except Exception as exc:  # noqa: BLE001
        raise _lookup_failed("load eBay's item specifics for that category",
                             exc) from exc


@app.post("/api/item-conditions")
def item_conditions(payload: dict, request: Request) -> dict:
    """The conditions eBay allows for a category (prevents publish error 25021).
    Uses the connected seller's token when available, else the app token."""
    if not config.taxonomy_ready():
        raise HTTPException(400, "EBAY_CLIENT_ID / EBAY_CLIENT_SECRET not configured.")
    cid = str(payload.get("category_id", "")).strip()
    if not cid:
        raise HTTPException(400, "category_id is required")
    creds = deps.ebay_creds_for(request)
    token = creds.get("access_token") if creds else None
    if not token:
        # Without a seller this spends the APPLICATION token's allowance, the
        # one every seller shares -- so it joins the budget its siblings
        # (/api/item-aspects, suggestions, comps) already draw on.
        _taxonomy_guard(request)
    try:
        return {**taxonomy.item_conditions(cid, access_token=token),
                "checked": True}
    except Exception as exc:  # noqa: BLE001 - optional enhancement; fail soft
        # Fail soft, but not silently: an empty list reads as "eBay puts no
        # condition requirement on this category", which is a claim, and the
        # editor would then offer conditions eBay will reject at publish time
        # (error 25021 — the whole reason this lookup exists). `checked` is
        # the same flag the price lookup and the notifications bell use.
        log.info("item-conditions(cat=%s) failed: %s", cid, exc)
        return {"conditions": [], "checked": False}


def _drop_optimized_image(session_id: str, name: str,
                          uid: Optional[str]) -> Optional[list[str]]:
    """Take one optimized photo off a session: out of the saved listing, off
    the disk, and out of the R2 mirror. Returns the listing's image order with
    it gone, or None for a session that has no saved listing yet.

    Split out of the route below because the guidance step deletes the same
    way (see delete_pending_photo) and a photo half-removed -- gone from the
    disk but still in the listing -- is the exact failure the ordering here
    was written to end. RAISES on a disk error, with the listing already
    saved: see the route for why that order.
    """
    # Out of the LISTING first, then off the disk — and if the listing can't
    # be written, nothing is deleted at all.
    #
    # This delete used to unlink the file and stop there, which left the photo
    # in the saved listing forever: a reload brought the deleted tile back
    # pointing at bytes that no longer existed, a publish handed eBay a photo
    # that 404s, and — because the editor's list and the stored list could
    # never agree again — every later reorder was refused as a listing that
    # "changed somewhere else". Bulk mode already knew this and followed its
    # delete with a whole-listing save; doing it here means both callers get
    # it, without a stale full-listing payload riding along (the very thing
    # PATCH .../images/order exists to avoid).
    rec = db.get_listing(session_id) or {}
    stored = _listing_image_order(session_id, rec)
    images = None
    if stored is not None:
        images = [n for n in stored if n != name]
        if images != stored:
            images = _save_image_order(session_id, rec, images, uid)
    path = _photo_path(session_id, name)
    if path is None:
        raise HTTPException(400, "Invalid image name")
    if path.is_file():
        try:
            path.unlink()
        except OSError as exc:
            reference = deps.support_reference()
            log.warning("delete-image failed (session=%s name=%s) [%s]: %s",
                        session_id, name, reference, exc)
            raise HTTPException(
                500, _try_again("delete that photo", reference)) from exc
    # R2 mirror delete is a network round-trip the user shouldn't wait on —
    # the local file (which /media serves first) is already gone.
    if objstore.enabled():
        deps.in_background(objstore.delete, objstore.key_for(session_id, name),
                           what="delete-image R2")
    log.info("delete-image: session=%s name=%s", session_id, name)
    return images


@app.post("/api/delete-image")
def delete_image(payload: dict, request: Request) -> dict:
    """Remove one optimized image from a session (local disk + R2)."""
    session_id = str(payload.get("session_id", "")).strip()
    name = str(payload.get("name", "")).strip()
    if not session_id or not name:
        raise HTTPException(400, "session_id and name are required")
    deps.assert_session_owner(session_id, request)
    images = _drop_optimized_image(session_id, name, deps.uid(request))
    _forget_cutout(session_id, name)
    remaining = storage.list_optimized(session_id)
    # `images` is the listing's own order with the photo gone — what the
    # editor should now be holding, and what the next reorder is checked
    # against. A session with no saved listing has only its files to report.
    return {"ok": True, "images": images if images is not None else remaining,
            "remaining": remaining}


# ---------- Listing video ---------------------------------------------------
# eBay allows ONE video per listing (models.MAX_VIDEOS), 150MB, MP4. The whole
# feature is: put the file somewhere durable, hand it to eBay's Media API, and
# say what eBay made of it. There is no editing — no trimming, no thumbnail
# picking, no re-encode — and that is deliberate rather than unfinished: eBay
# re-encodes what it is given into its own renditions, so a pass here would
# cost the seller quality and the server minutes to produce something eBay
# throws away.
#
# The upload does NOT wait for eBay. The bytes land on disk, the listing gains
# the video, and the request returns; the push to eBay's Media API and the R2
# offload run behind it, exactly as "Add photos" does its optimize pass. Then
# eBay MODERATES the video, which takes hours and up to 48 of them — no
# request could wait for that, so the status is polled (GET .../video below)
# and shown on the card.

# The read cap on one streamed chunk. 1MB keeps a 150MB upload to 150 reads
# and never holds more than a megabyte of it in memory — which is the whole
# point of streaming it rather than awaiting file.read() as the photo routes
# do with their few-MB images.
_VIDEO_CHUNK = 1024 * 1024
# Headroom the volume must have BEFORE a video is accepted. The session store
# is a 1GB volume that also holds every listing's photos, and a 150MB file is
# a sixth of it: accepting one with nothing spare is how an upload takes the
# photo pipeline down with it. Checked before a byte is written, and again by
# the write itself (ENOSPC is still handled below — a check is not a lock).
_VIDEO_DISK_HEADROOM = 200 * 1024 * 1024


def _ebay_creds(uid: Optional[str]) -> Optional[dict]:
    """This seller's eBay credentials, or None — for anyone signed out, for a
    seller who has not connected eBay, and for a deployment that does not
    offer eBay at all (marketplaces.get answers None for a withheld
    marketplace, and a video path must not be the one place that assumes it
    never will)."""
    provider = marketplaces.get("ebay") if uid else None
    return provider.creds_for(uid) if provider else None


def _listing_record_for(session_id: str) -> tuple[Optional[dict], Optional[dict]]:
    """(db row, listing data) for a session, from the row or the disk draft.

    A listing can be saved in either place — the row when there is a database,
    the on-disk draft for a session that predates one, or for an install with
    no DATABASE_URL at all — and the video routes have to write to whichever
    holds it, exactly as _listing_image_order and _save_image_order do for
    photos.

    A row, when there is one, is the truth for BOTH halves: reading its blob
    and then writing through the disk (or the reverse) is how a save ends up
    built from one copy and committed over another. So the disk is consulted
    only when there is no row at all. (None, None) means the listing is saved
    nowhere yet, which is a 404 rather than an empty listing.
    """
    rec = db.get_listing(session_id) or None
    if rec:
        return rec, dict(rec.get("listing") or {})
    disk = storage.load_listing(session_id)
    return None, (dict(disk) if disk is not None else None)


def _save_listing_videos(session_id: str, rec: Optional[dict],
                         videos: list[dict], user_id: Optional[str]) -> list[dict]:
    """Persist the listing's video list, and nothing else.

    Same shape, and the same reasoning, as _save_image_order above: a
    read-modify-write under the ROW LOCK, because the background thread that
    stamps eBay's video id onto this listing runs alongside whatever the
    seller is doing in the editor, and a plain get/edit/upsert would have
    whichever landed second erase the other.

    Marks `videos` as edited in the same write. This edit never passes through
    a save, so by the time the seller presses Update the stored copy and the
    editor's already agree, dirty_fields finds nothing changed, and a revise
    carries only what is marked: eBay took the update, never heard about the
    video, and the file sat approved and attached to nothing.
    """
    def _set_videos(data: dict) -> dict:
        data["videos"] = list(videos)
        data["dirty_fields"] = sorted(
            set(data.get("dirty_fields") or ()) | {"videos"})
        return data

    if rec:
        # status=None for the reason _save_image_order gives: the upload
        # worker's read can be minutes old, and a publish that landed in
        # between was being written back as a draft.
        data = db.mutate_listing_data(session_id, _set_videos,
                                      status=None, user_id=user_id)
        if data is None:
            raise errors.StorageUnavailable(
                "Couldn't update this listing's video just now — nothing has "
                "changed. Try again in a moment.")
        try:
            storage.save_listing(session_id, Listing(**data))
        except Exception as exc:  # noqa: BLE001 - the DB row is the truth
            log.warning("video: disk mirror not updated for %s: %s",
                        session_id, exc)
        return [dict(v) for v in (data.get("videos") or videos)]

    disk = storage.load_listing(session_id)
    if disk is None:
        raise errors.StorageUnavailable(
            "Couldn't add a video just now — this listing isn't saved yet. "
            "Try again in a moment.")
    data = _set_videos(dict(disk))
    try:
        listing = Listing(**data)
        storage.save_listing(session_id, listing)
    except Exception as exc:  # noqa: BLE001 - nothing was persisted; say so
        log.warning("video: could not write the list for %s: %s", session_id, exc)
        raise errors.StorageUnavailable(
            "Couldn't update this listing's video just now — nothing has "
            "changed. Try again in a moment.") from exc
    return [v.model_dump() for v in listing.videos]


# The parts of a video entry eBay decides. Everything else is the seller's.
_VIDEO_EBAY_KEYS = ("ebay_video_id", "status", "message")


def _video_key(v: dict) -> str:
    # A video this app uploaded is known by its file; one imported from eBay
    # has no file here and is known by eBay's id.
    return str(v.get("file") or "") or "id:" + str(v.get("ebay_video_id") or "")


def _stamp_video_state(session_id: str, rec: Optional[dict],
                       videos: list[dict], user_id: Optional[str]) -> None:
    """Record what eBay said about the videos onto the list as it is NOW.

    For the background writers -- the upload worker and the status poll --
    which read the listing and then talk to eBay (the worker for minutes: a
    150MB upload). Writing their copy of the whole list back, as
    _save_listing_videos does for the seller's own edit, put back a video the
    seller deleted meanwhile (its file already gone) and erased one they
    added. So this only stamps eBay's fields onto entries that still exist,
    and never adds or removes one.
    """
    by_key = {_video_key(v): v for v in videos}

    def _stamp(data: dict) -> dict:
        out = []
        for v in data.get("videos") or []:
            v = dict(v)
            src = by_key.get(_video_key(v))
            if src is not None:
                v.update({k: src[k] for k in _VIDEO_EBAY_KEYS if k in src})
            out.append(v)
        data["videos"] = out
        return data

    if rec:
        data = db.mutate_listing_data(session_id, _stamp, status=None,
                                      user_id=user_id)
        if data is None:
            raise errors.StorageUnavailable("video state not recorded")
    else:
        disk = storage.load_listing(session_id)
        if disk is None:
            return
        data = _stamp(dict(disk))
    storage.save_listing(session_id, Listing(**data))


# What each of eBay's status words MEANS for the seller, said once here.
#
# eBay's vocabulary is not written for them: "PROCESSING" is really "eBay is
# reviewing this, and it appears on your listing within 48 hours", and the
# gap between that and "BLOCKED" is the difference between waiting and
# re-shooting. The words are eBay's and travel unmapped (services/ebay_video);
# the sentences are ours and live here rather than in the editor, so the
# routes and the card can never disagree about what a status means.
_VIDEO_STATUS_NOTES = {
    "": "Saved. It goes to eBay when you publish.",
    ebay_video.STATUS_PENDING: "Sending to eBay…",
    ebay_video.STATUS_PROCESSING: (
        "eBay is reviewing this video. It appears on the listing once that's "
        "done — usually within 48 hours."),
    ebay_video.STATUS_LIVE: "On eBay.",
    ebay_video.STATUS_BLOCKED: (
        "eBay wouldn't accept this video. Remove it and add a different one."),
    ebay_video.STATUS_FAILED: (
        "eBay couldn't process this video. Remove it and add a different one."),
}
# What replaces the sentence above while the listing is live and has not been
# told about the video. eBay's status is about the FILE -- LIVE means eBay
# approved it -- so "On eBay." was shown for a video no buyer could see.
_VIDEO_NEEDS_UPDATE = (
    "Not on your eBay listing yet. Press Update Live Listing to add it.")


def _video_waiting(rec: Optional[dict], dirty: list[str]) -> bool:
    """Is this listing live on eBay without the video it holds here?"""
    return (rec or {}).get("status") in ("published", "live") and "videos" in dirty


def _video_payload(session_id: str, videos: list[dict],
                   waiting: bool = False) -> list[dict]:
    """What the client is told about each video. eBay's status word is passed
    through as eBay's, with a sentence beside it — the editor shows the
    sentence and nothing has to keep a second copy of the vocabulary.

    `waiting` is _video_waiting's answer. A video eBay refused keeps its own
    sentence either way: pressing Update would not put that one up."""
    out = []
    for v in videos:
        status = str(v.get("status") or "").strip().upper()
        name = v.get("file") or ""
        note = _VIDEO_STATUS_NOTES.get(
            status, _VIDEO_STATUS_NOTES[ebay_video.STATUS_PROCESSING])
        if waiting and status not in (ebay_video.STATUS_BLOCKED,
                                      ebay_video.STATUS_FAILED):
            note = _VIDEO_NEEDS_UPDATE
        out.append({
            "file": name,
            "size": int(v.get("size") or 0),
            "on_ebay": bool(v.get("ebay_video_id")),
            "status": status,
            "message": v.get("message") or "",
            "note": note,
            # Where the editor plays it from. Empty for a video imported from
            # eBay, whose bytes this app never held.
            "url": (f"/media/{quote(session_id)}/video/{quote(name)}"
                    if name else ""),
        })
    return out


def _run_video_upload(session_id: str, name: str, uid: Optional[str]) -> None:
    """Offload one video to R2 and hand it to eBay. Runs off the request.

    Order matters. R2 first, because that is what makes the file survive the
    machine and the reclaim pass; eBay second, because it is the slow one and
    the one that can be retried at publish time (listing_sync.push_videos) if
    it does not land now.
    """
    path = storage.video_path(session_id) / name
    objstore.upload_video(session_id, path, name)
    creds = _ebay_creds(uid)
    if not creds:
        # No eBay connection yet. Nothing is wrong and nothing is said: the
        # file is saved, and the publish path uploads it once there is one.
        log.info("video: session=%s stored; eBay not connected yet", session_id)
        return
    rec, data = _listing_record_for(session_id)
    if data is None:
        return
    listing = Listing(**data)
    if not listing_sync.push_videos(creds["access_token"], session_id, listing):
        return
    try:
        _stamp_video_state(session_id, rec,
                           [v.model_dump() for v in listing.videos], uid)
    except Exception as exc:  # noqa: BLE001 - the video is on eBay either way
        # The bytes ARE on eBay; only the bookkeeping failed. Worth a warning
        # because the consequence is a second 150MB upload at publish time,
        # not a lost video.
        log.warning("video: couldn't record eBay's id for %s: %s", session_id, exc)


def _new_video_name() -> str:
    """A video's file name: random, so it cannot be guessed from the time.

    It was video_<epoch seconds>.mp4, which anyone who knew roughly when a
    seller added a video could walk second by second. 64 random bits, in the
    shape storage.video_dir's name check accepts."""
    return f"video_{secrets.token_hex(8)}.mp4"


@app.post("/api/listings/{session_id}/video")
async def add_listing_video(session_id: str, request: Request,
                            file: UploadFile = File(...)) -> dict:
    """Attach a video to a listing. One file, no editing.

    The file is streamed to disk a megabyte at a time rather than read whole:
    150MB awaited into a bytes object, on a small box that is also running
    three bulk workers, is an OOM waiting for the day two sellers upload at
    once.
    """
    await run_in_threadpool(deps.assert_session_owner, session_id, request)
    rec, data = await run_in_threadpool(_listing_record_for, session_id)
    if data is None:
        raise HTTPException(404, "Listing not found")
    existing = [dict(v) for v in (data.get("videos") or [])]
    if len(existing) >= MAX_VIDEOS:
        raise HTTPException(
            400, f"eBay allows {MAX_VIDEOS} video per listing. Remove the one "
                 "that's there to add a different one.")
    # 0 from disk_free_bytes means "could not tell", not "nothing left" (see
    # storage.disk_free_bytes), so it is never read as a refusal.
    free = await run_in_threadpool(storage.disk_free_bytes)
    if free and free < _VIDEO_DISK_HEADROOM:
        # Try to make the room before refusing — the reclaim pass frees media
        # the bucket already holds, which is usually plenty.
        await run_in_threadpool(reclaim_space, True)
        free = await run_in_threadpool(storage.disk_free_bytes)
        if free and free < _VIDEO_DISK_HEADROOM:
            raise HTTPException(
                507, "The server is low on storage — try adding the video "
                     "again shortly.")

    suffix = Path(file.filename or "video.mp4").suffix.lower()
    if suffix not in ebay_video.ACCEPTED_EXTENSIONS:
        raise HTTPException(
            400, "eBay only takes MP4 video. Export it as .mp4 (H.264) and "
                 "try again.")
    # Minted here, never taken from the client: the name ends up in a public
    # /media URL and comes back as a path segment.
    name = _new_video_name()
    dest = (await run_in_threadpool(storage.video_dir, session_id)) / name
    written = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(_VIDEO_CHUNK)
                if not chunk:
                    break
                written += len(chunk)
                if written > ebay_video.MAX_VIDEO_BYTES:
                    raise HTTPException(
                        400, "That video is over eBay's "
                             f"{ebay_video.MAX_VIDEO_BYTES // (1024 * 1024)}MB "
                             "limit. Trim it or export it at a lower quality "
                             "and try again.")
                await run_in_threadpool(out.write, chunk)
    except HTTPException:
        await run_in_threadpool(dest.unlink, True)
        raise
    except OSError as exc:
        await run_in_threadpool(dest.unlink, True)
        if getattr(exc, "errno", None) == errno.ENOSPC:
            await run_in_threadpool(reclaim_space, True)
        log.warning("video: write failed for %s: %s", session_id, exc)
        raise HTTPException(
            507, "The server ran out of storage — try again shortly.") from exc

    # Everything eBay refuses that can be known from the file itself, checked
    # now. eBay's own refusal for the same file arrives up to 48 hours later
    # with the seller long gone, which is the whole reason this is worth the
    # millisecond it costs.
    refusal = await run_in_threadpool(ebay_video.check, dest)
    if refusal:
        await run_in_threadpool(dest.unlink, True)
        raise HTTPException(400, refusal)

    entry = {"file": name, "size": written, "status": "", "message": "",
             "ebay_video_id": ""}
    uid = await run_in_threadpool(deps.uid, request)
    try:
        videos = await run_in_threadpool(
            _save_listing_videos, session_id, rec, existing + [entry], uid)
    except Exception:
        # Nothing was recorded, so nothing may be left on the volume — this is
        # the same rule delete-image follows the other way round ("out of the
        # listing first, then off the disk").
        await run_in_threadpool(dest.unlink, True)
        raise
    deps.in_background(_run_video_upload, session_id, name, uid,
                       what="video upload (R2 + eBay)")
    log.info("video: session=%s added %s (%.1f MB)", session_id, name, written / 1e6)
    # The save above marked `videos`, so on a live listing it is waiting.
    return {"ok": True, "videos": _video_payload(
        session_id, videos, _video_waiting(rec, ["videos"]))}


@app.get("/api/listings/{session_id}/video")
def listing_video_status(session_id: str, request: Request) -> dict:
    """This listing's video and where eBay's moderation got to.

    Polled by the editor. It asks eBay only about videos eBay is still
    looking at (see listing_sync.refresh_video_status): a video already LIVE
    or BLOCKED is terminal, so an open tab does not turn into a request per
    second for the life of the listing.
    """
    deps.assert_session_owner(session_id, request)
    rec, data = _listing_record_for(session_id)
    if data is None:
        raise HTTPException(404, "Listing not found")
    listing = Listing(**data)
    uid = deps.uid(request)
    creds = _ebay_creds(uid)
    if creds and listing_sync.refresh_video_status(creds["access_token"], listing):
        try:
            _stamp_video_state(session_id, rec,
                               [v.model_dump() for v in listing.videos], uid)
        except Exception as exc:  # noqa: BLE001 - a poll must not fail on a write
            log.info("video: status not persisted for %s: %s", session_id, exc)
    return {"videos": _video_payload(
                session_id, [v.model_dump() for v in listing.videos],
                _video_waiting(rec, listing.dirty_fields)),
            "max_videos": MAX_VIDEOS}


@app.delete("/api/listings/{session_id}/video/{name}")
def delete_listing_video(session_id: str, name: str, request: Request) -> dict:
    """Take the video off the listing, and off the disk and the bucket.

    Out of the LISTING first, then off the storage — the rule delete-image
    documents: a file unlinked while the record still names it is a tile that
    comes back after a reload pointing at bytes that are gone.

    The copy eBay holds is deliberately left alone. It is attached to nothing
    once the listing stops naming it, eBay expires it on its own, and a delete
    call on eBay is one more thing that can fail while the seller waits for a
    button that has already done its job here.
    """
    deps.assert_session_owner(session_id, request)
    try:
        safe = storage.safe_video_name(name)
    except ValueError as exc:
        raise HTTPException(400, "Invalid video name") from exc
    rec, data = _listing_record_for(session_id)
    if data is None:
        raise HTTPException(404, "Listing not found")
    existing = [dict(v) for v in (data.get("videos") or [])]
    remaining = [v for v in existing if (v.get("file") or "") != safe]
    if len(remaining) != len(existing):
        remaining = _save_listing_videos(session_id, rec, remaining, deps.uid(request))
    path = storage.video_path(session_id) / safe
    if path.is_file():
        try:
            path.unlink()
        except OSError as exc:
            log.warning("video: couldn't unlink %s for %s: %s",
                        safe, session_id, exc)
    if objstore.enabled():
        deps.in_background(objstore.delete, objstore.video_key_for(session_id, safe),
                           what="delete-video R2")
    log.info("video: session=%s removed %s", session_id, safe)
    return {"ok": True, "videos": _video_payload(session_id, remaining)}


# ---------- Bulk mode: one photo dump -> many listings ----------
# Claude vision accepts at most 100 images per request; bigger piles (bulk
# takes up to MAX_BULK_FILES photos) are grouped in chunks of this size.
BULK_GROUP_CHUNK = 100

# Job status lives in services/jobstore: in memory, mirrored to disk so a
# machine that goes away mid-batch (an OOM-kill during background removal, a
# deploy) leaves a record saying so, instead of a status id that 404s forever
# while the client sits on a progress bar. Aliased under the names the workers
# below have always used.
_register_bulk_job = jobstore.register
_bulk_set = jobstore.update


class _BatchStopped(Exception):
    """The seller stopped this batch (POST /api/bulk/cancel/{job_id})."""


def _stop_if_cancelled(job_id: str) -> None:
    """Leave the batch if it has been called off. Placed only between whole
    units of work — a photo, an item — because stopping inside one would throw
    away AI the seller has already been charged for."""
    if jobstore.cancel_requested(job_id):
        raise _BatchStopped()


# How many times one batch may be picked up again. A batch that dies, resumes,
# and dies again is not unlucky — it is hitting something it will keep hitting
# (a photo that OOMs the box, most likely), and a machine that restarts into
# the same doomed batch forever never gets to serve anyone else.
BULK_MAX_RESUMES = int(os.getenv("BULK_MAX_RESUMES", "2") or 2)
# The phases a batch can be picked up from by simply running it again. All of
# them are BEFORE the first draft is written, which is what makes that safe:
# re-running them creates nothing, so there is nothing to duplicate and no
# second charge to make.
#
# "identifying" is resumable too, but not by re-running: each finished item
# is already saved as a draft and its AI already billed, so the batch writes
# its plan down as it goes (the grouping, each item as it lands, the one in
# flight) and a restart continues from the first item without a draft. See
# _drafting_plan. A mirror from before the plan was written down — no
# grouping to continue from — keeps the honest "run the rest again" message.
_RESUMABLE_PHASES = ("uploading", "optimizing", "grouping")
_DRAFTING_PHASE = "identifying"
# The guidance step. The photos are optimized and (in a batch) split, and
# nothing has been drafted or charged for a draft yet -- so this is the last
# moment the seller's own knowledge is free to act on, and the first moment
# the app can ask a question specific enough to be worth answering: this item,
# these photos, what is it?
#
# The worker RETURNS here rather than blocking on the answer. A batch can wait
# on a person for as long as a person takes, and holding a thread (and the
# whole job in one process's memory) for that is how a deploy turns "I'll
# finish this after lunch" into a lost pile. What it leaves behind -- the
# grouping and the photo order, already mirrored for the drafting resume -- is
# everything the continuation needs, so answering the question starts a fresh
# worker from the plan on disk. See _run_bulk_job and bulk_notes.
# Defined in jobstore, which serves the status this phase appears on and
# writes the restart message that has to read it as "waiting on a person".
_AWAITING_NOTES = jobstore.AWAITING_NOTES
# Photo URLs per item on the paused status. Enough to recognise the thing
# without scrolling; a 250-photo batch's status is polled every 1.5s and is
# already the biggest body this app serves.
_PENDING_PHOTOS_PER_ITEM = 8


def _pending_items(session_id: str, names: list[str],
                   groups: list[dict]) -> list[dict]:
    """The items the guidance step asks about: one row per group, with the
    photos that made it and the name the grouping pass gave it.

    The photos come from the STAGING session for a batch (the pile is still on
    the volume -- the pause is what stops it being purged) and from the
    listing's own session for a single upload, which is why the id is passed
    in rather than looked up.

    `key` is the item's identity, where `gi` is only its slot: the slot is
    renumbered when the seller removes an item above it, the key never is
    (see delete_pending_item). A client holds what was typed against the key,
    so a removal cannot slide one item's notes under its neighbour.
    """
    rows: list[dict] = []
    for gi, group in enumerate(groups):
        photos = [f"/media/{session_id}/optimized/{names[i]}"
                  for i in (group.get("indices") or [])
                  if 0 <= i < len(names)]
        rows.append({"gi": gi, "key": group.get("key", gi),
                     "name": group.get("name") or "",
                     "photos": photos[:_PENDING_PHOTOS_PER_ITEM],
                     "photo_count": len(photos)})
    return rows


def _compact_item(item: dict, gi: int) -> dict:
    """The part of a drafted item worth mirroring: enough to rebuild the
    queue's row from disk after a restart, and nothing that is already in
    the item's own listing.json.

    `gi` is the index of the group this item was drafted from, and it is the
    whole reason a restart can pick a batch back up while several items are
    in flight at once. Before that, position in the list WAS the index —
    finished items were a contiguous prefix, so the n-th entry could only be
    group n. Items finishing out of order break that, so each one now says
    which group it is. It rides in the mirror only, never on the queue row
    the client polls.
    """
    return {"gi": gi,
            "session_id": item.get("session_id"), "name": item.get("name"),
            "status": item.get("status"), "error": item.get("error"),
            "title": item.get("title")}


def _bulk_items_from_disk(done: list[dict]) -> list[dict]:
    """The queue rows for items finished before a restart, rebuilt from their
    saved listings. The same shape _run_bulk_job produces, so the poller
    cannot tell a resumed batch from one that never stopped.

    Ordered by group, not by the order the drafts happened to land: the queue
    is the seller's pile in shooting order, and items finishing out of order
    is now the ordinary case rather than an impossible one.

    The database row is read where the disk copy is gone, in that order and
    for the reason _listing_image_order gives: a database is OPTIONAL, so
    disk is the only copy on a machine without one -- and where there is one,
    the row outlives a volume that did not come back.

    An item neither of them can produce is not a draft, and must not be sent
    as one. It was: `listing` went out as null with the status left at
    "draft", and the queue screen reads every draft's blockers straight off
    its listing -- so ONE item whose listing.json died with the process took
    the whole batch screen down to the error boundary, hiding the drafts that
    had survived beside it. It goes out as the failure it is instead, which
    the card already knows how to render and the seller can act on.
    """
    items: list[dict] = []
    for rec in sorted(done, key=lambda r: r.get("gi") or 0):
        sid = str(rec.get("session_id") or "")
        listing = storage.load_listing(sid) if sid else None
        if listing is None and sid:
            # Best-effort: an unreadable store answers None here, exactly like
            # a missing row, and both land on the same honest outcome below.
            listing = (db.get_listing_best_effort(sid) or {}).get("listing")
        photos = (listing or {}).get("images") or []
        lost = listing is None
        if lost:
            log.warning("bulk resume: no listing survived for item %s", sid)
        items.append({
            "session_id": sid, "name": rec.get("name") or "",
            "status": "error" if lost else (rec.get("status") or "draft"),
            "error": rec.get("error") or (
                "This draft couldn't be recovered after the server restarted. "
                "The rest of the batch is unaffected — re-upload this item's "
                "photos to draft it again." if lost else None),
            "listing_id": None,
            "thumb": f"/media/{sid}/optimized/{photos[0]}" if photos else "",
            "listing": listing,
            "title": (rec.get("title") or (listing or {}).get("title")
                      or rec.get("name") or ""),
        })
    return items


def _mirrored_done(record: dict) -> list[dict]:
    """The mirror's finished items, each carrying the group it drafted.

    A mirror written before drafting ran several items at once has no `gi` on
    its entries, because back then POSITION was identity: finished items were
    a contiguous prefix, so the n-th entry could only be group n. Reading such
    a record positionally reproduces exactly what the old code did, which is
    what lets a deploy land mid-batch without the resume losing an item or
    drafting one twice.
    """
    out: list[dict] = []
    for pos, entry in enumerate(record.get("_done") or []):
        if not isinstance(entry, dict) or not entry.get("session_id"):
            continue
        gi = entry.get("gi")
        out.append({**entry, "gi": gi if isinstance(gi, int) else pos})
    return out


def _mirrored_inflight(record: dict, done: list[dict]) -> list[dict]:
    """The mirror's in-flight items as [{"gi", "session_id"}].

    A bare session id is the old single-in-flight shape; see _mirrored_done
    for why it means "the item straight after the finished prefix".
    """
    raw = record.get("_inflight")
    if isinstance(raw, str) and raw:
        return [{"gi": len(done), "session_id": raw}]
    out: list[dict] = []
    for entry in (raw or []):
        if (isinstance(entry, dict) and entry.get("session_id")
                and isinstance(entry.get("gi"), int)):
            out.append({"gi": entry["gi"], "session_id": entry["session_id"]})
    return out


def _mirrored_item_notes(record: dict) -> dict:
    """The guidance step's answers off a mirror, back to integer keys.

    JSON has no integer keys, so the mirror holds them as strings. A record
    from before the step existed simply has none, which reads as every box
    left blank -- the same thing to the prompt as no step at all.
    """
    out: dict[int, str] = {}
    for key, value in (record.get("_item_notes") or {}).items():
        try:
            gi = int(key)
        except (TypeError, ValueError):
            continue
        if isinstance(value, str) and value:
            out[gi] = value
    return out


def _mirrored_item_prices(record: dict) -> dict:
    """The prices typed at the review step off a mirror, back to integer keys
    (see _mirrored_item_notes). None typed reads as every price left alone."""
    out: dict[int, float] = {}
    for key, value in (record.get("_item_prices") or {}).items():
        try:
            gi, price = int(key), float(value)
        except (TypeError, ValueError):
            continue
        if price > 0:
            out[gi] = price
    return out


def _drafting_plan(record: dict, staging: str) -> Optional[dict]:
    """What a batch interrupted while drafting needs to carry on, or None.

    None means the honest "run the rest again" message stands: no plan was
    written (a mirror from before this existed), or the pile the remaining
    items' photos are copied from is gone — swept, or on a volume that did
    not come back. list_optimized is read-only on purpose: asking must never
    re-create the tree the orphan sweep just removed.

    The items in flight are the judgement call, and it is made per item
    rather than per batch because several are drafted at once. A draft can
    land and the process die before the job ticks, in which case its
    listing.json is on disk and that item is finished (and billed) —
    drafting it again would duplicate both. With photos in its session but no
    draft, it is finished IN that session, without a second charge: the first
    one bought nothing, and the receipt died with the process. With neither,
    it never really started and is drafted like any other remaining item.

    What comes back is `remaining` (every group with no draft, in order) and
    `precharged` ({group index: session id}) rather than a single "start
    here", because the gap a restart leaves behind is no longer a suffix: a
    batch that died with three items in flight can be missing group 4 while
    groups 5 and 6 are saved.
    """
    names = [n for n in (record.get("_names") or []) if isinstance(n, str)]
    groups = [g for g in (record.get("_groups") or [])
              if isinstance(g, dict) and isinstance(g.get("indices"), list)]
    if not names or not groups:
        return None
    if not storage.list_optimized(staging):
        return None
    done = _mirrored_done(record)
    if len(done) > len(groups):
        return None
    done_by_gi = {d["gi"]: d for d in done if 0 <= d["gi"] < len(groups)}
    precharged: dict[int, str] = {}
    for entry in _mirrored_inflight(record, done):
        gi, sid = entry["gi"], entry["session_id"]
        if not (0 <= gi < len(groups)) or gi in done_by_gi:
            continue
        listing = storage.load_listing(sid)
        if listing is not None:
            group = groups[gi]
            done_by_gi[gi] = {
                "gi": gi, "session_id": sid, "name": group.get("name") or "",
                "status": "draft", "error": None,
                "title": listing.get("title") or group.get("name") or ""}
        elif storage.list_optimized(sid):
            precharged[gi] = sid
    done = [done_by_gi[gi] for gi in sorted(done_by_gi)]
    remaining = [gi for gi in range(len(groups)) if gi not in done_by_gi]
    return {"names": names, "groups": groups, "done": done,
            "remaining": remaining, "precharged": precharged,
            "items": _bulk_items_from_disk(done)}


def _settle_interrupted_jobs(records: list[dict]) -> None:
    """Deal with the jobs whose process went away: finish them, or pay them back.

    Two outcomes, and they are mutually exclusive on purpose. A photo batch
    that can be picked up again is picked up, and its charge stands because
    the work is about to be delivered. Everything else is settled in money:
    the AI charges these jobs took UP FRONT bought nothing, and the receipts
    for them died with the process that held them, so nobody was ever going to
    give them back. That is a seller paying twice for one listing.

    Refunding is safe to attempt on every boot, including for a job already
    refunded on the last one: a full refund is keyed in the ledger by the
    spend's own entry id, so the database rejects the second one instead of
    paying twice (see tokens.refund_all).

    What this does NOT settle is the per-photo background-removal charge —
    see tokens.receipts for why a partially refundable charge cannot be
    settled from a mirror. For a batch that is the smaller number anyway, and
    resuming means it usually gets delivered rather than abandoned.
    """
    resumed = _resume_interrupted_batches(records) | _resume_interrupted_crossposts(records)
    for record in records:
        if record.get("id") in resumed:
            continue  # the work is being finished, so the charge was earned
        given_back = tokens.refund_all(record.get("_refunds"))
        if given_back:
            log.info("job %s: refunded %d up-front AI charge(s) — the restart "
                     "killed it before it delivered", record.get("id"), given_back)


def _resume_interrupted_batches(records: list[dict]) -> set[str]:
    """Restart photo batches whose process died before they drafted anything,
    and return the ids of the ones actually picked up.

    A bulk batch does all of its photo work up front and only then starts
    drafting, so a machine that goes away during background removal — a
    deploy, an OOM, a platform replacing the VM — used to take the whole batch
    with it: every cutout it had finished was thrown away and the seller was
    told to run it again from scratch. The optimized photos were on the volume
    the entire time. This picks the batch back up and optimize_all skips
    straight past what is already done.
    """
    # The jobs the last process was still running when it stopped ON PURPOSE
    # (a deploy, a restart from the dashboard): that restart was not their
    # failure, so it does not spend the budget below. Read once, and gone.
    clean = jobstore.take_clean_stop()
    resumed: set[str] = set()
    for record in records:
        job_id, staging = record.get("id"), record.get("_staging_id")
        # kind is absent on photo batches; pipeline/identify/ebay-import jobs
        # each have their own worker and their own resume story.
        if record.get("kind") or not job_id or not staging:
            continue
        phase = record.get("phase")
        drafting = phase == _DRAFTING_PHASE
        waiting = phase == _AWAITING_NOTES
        if phase not in _RESUMABLE_PHASES and not drafting and not waiting:
            continue
        if record.get("_cancel"):
            # Stopped on purpose. The restart is not a second chance to run
            # work the seller has already said they don't want.
            continue
        resumes = int(record.get("_resumes") or 0)
        # Excused, up to a limit: a marker that kept naming the same batch
        # (one that hangs the machine until it is restarted) must not keep it
        # alive for ever. See jobstore.note_clean_stop.
        clean_stops = int(record.get("_clean_stops") or 0)
        spared = job_id in clean and clean_stops < jobstore.MAX_CLEAN_STOPS
        if resumes >= BULK_MAX_RESUMES and not spared:
            log.warning("bulk %s: interrupted %d time(s) — not picking it up "
                        "again", job_id, resumes)
            continue
        next_resumes, next_clean_stops = ((resumes, clean_stops + 1) if spared
                                          else (resumes + 1, clean_stops))
        attempt = ("after a deploy, not counted" if spared
                   else f"attempt {next_resumes}")
        uid = record.get("_uid")
        strip_bg = bool(record.get("_strip_bg"))
        if waiting:
            # Paused at the guidance step. Nothing to run and nothing to
            # charge -- the seller is mid-answer, and the only thing the boot
            # owes them is to put the question back exactly as they left it.
            # So the job is re-registered in the pause with no thread started,
            # and `pending_items` is rebuilt from the grouping rather than
            # mirrored, because it is derived from it.
            names = [n for n in (record.get("_names") or []) if isinstance(n, str)]
            groups = [g for g in (record.get("_groups") or [])
                      if isinstance(g, dict) and isinstance(g.get("indices"), list)]
            if not names or not groups or not storage.list_optimized(staging):
                # The pile is gone, so there is nothing to draft from even if
                # they answer. Leave it to the honest interrupted message.
                continue
            _register_bulk_job(job_id, {
                "id": job_id, "phase": _AWAITING_NOTES, "done": False,
                "error": None, "items": [], "total_items": len(groups),
                "current": 0, "total_photos": len(names),
                "resumed": True, "remove_bg": strip_bg,
                "pending_items": _pending_items(staging, names, groups),
                "_staging_id": staging, "_strip_bg": strip_bg,
                **_cutout_fields(record),
                # NOT incremented: nothing failed here, and a seller who
                # waits out three deploys should still be asked their
                # question rather than have the batch give up on them.
                "_resumes": resumes, "_clean_stops": clean_stops,
                "_names": names, "_groups": groups, "_done": [], "_inflight": [],
                # Google's answers the seller may already have read, put
                # back on the same cards; any the restart cut off mid-search
                # are asked again just below.
                "google": record.get("google") or {},
                "google_enabled": _google_on(),
            }, uid=uid)
            resumed.add(job_id)
            log.info("bulk %s: still waiting on the seller's notes for %d "
                     "item(s) after a restart", job_id, len(groups))
            _start_google_lookups(job_id, uid, restart=True)
            continue
        if drafting:
            plan = _drafting_plan(record, staging)
            if plan is None:
                continue
            _register_bulk_job(job_id, {
                "id": job_id, "phase": _DRAFTING_PHASE, "done": False,
                "error": None, "items": plan["items"],
                "total_items": len(plan["groups"]),
                # Items FINISHED, not the one being worked on: several are now
                # in flight at once, so "current" counts what has landed.
                "current": len(plan["done"]),
                "total_photos": record.get("total_photos") or len(plan["names"]),
                "resumed": True, "remove_bg": strip_bg,
                "_staging_id": staging, "_strip_bg": strip_bg,
                **_cutout_fields(record),
                "_resumes": next_resumes, "_clean_stops": next_clean_stops,
                "_names": plan["names"], "_groups": plan["groups"],
                # Nothing is in flight until this run picks an item up; the
                # ones the dead process held are in plan["precharged"], which
                # the worker re-registers as it starts each of them.
                "_done": plan["done"], "_inflight": [],
                # What the seller typed at the guidance step, carried forward
                # so the items this run drafts are drafted with it. Dropping
                # it here would finish the batch without the one thing they
                # stopped it to say.
                "_item_notes": record.get("_item_notes") or {},
                "_item_prices": record.get("_item_prices") or {},
                # ...and the Google answers they approved, for the same
                # reason: the items still to draft are drafted from them.
                "google": record.get("google") or {},
            }, uid=uid)
            threading.Thread(
                target=_run_bulk_job, args=(job_id, staging, strip_bg, uid),
                kwargs={"resumed": True, "resume_from": plan,
                        "item_notes": _mirrored_item_notes(record),
                        **_prices_kwarg(_mirrored_item_prices(record)),
                        **_lookups_kwarg(_approved_lookups(
                            {**record, "_staging_id": staging,
                             "_names": plan["names"],
                             "_groups": plan["groups"]}))},
                daemon=True,
            ).start()
            resumed.add(job_id)
            log.info("bulk %s: resuming drafting after a restart (%s, "
                     "%d of %d items already saved)", job_id, attempt,
                     len(plan["done"]), len(plan["groups"]))
            continue
        # session_dir, NOT storage.original_dir: that one calls ensure_session
        # and would CREATE the tree it is being asked about — re-making the
        # very directories the orphan sweep just removed, and reporting a
        # swept batch as resumable every time.
        originals = storage.session_dir(staging) / "original"
        if not originals.is_dir() or not any(originals.iterdir()):
            # Swept, or the volume it lived on is gone. Nothing to resume from,
            # and re-running would just optimize an empty directory.
            continue
        _register_bulk_job(job_id, {
            "id": job_id, "phase": "optimizing", "done": False,
            "error": None, "items": [], "total_items": 0, "current": 0,
            "total_photos": record.get("total_photos") or 0,
            "resumed": True,
            # Public: the queue's progress text says what is actually running.
            "remove_bg": strip_bg,
            "_staging_id": staging, "_strip_bg": strip_bg,
            **_cutout_fields(record),
            "_resumes": next_resumes, "_clean_stops": next_clean_stops,
        }, uid=uid)
        threading.Thread(
            target=_run_bulk_job, args=(job_id, staging, strip_bg, uid),
            kwargs={"resumed": True}, daemon=True,
        ).start()
        resumed.add(job_id)
        log.info("bulk %s: resuming after a restart (%s, phase was %s)",
                 job_id, attempt, record.get("phase"))
    return resumed


def _adopt_job_mirrors() -> None:
    """Re-adopt mirrored jobs before the first request is served, so a client
    that polls straight through a restart is told its batch was interrupted
    rather than being handed a 404 for a job that once existed — then pick
    back up the batches that can still be finished, and refund the charges of
    the ones that cannot."""
    interrupted = jobstore.adopt_mirrors()
    # Off the startup path: resuming re-enters the photo pipeline, and uvicorn
    # must be answering its health check long before that finishes.
    threading.Thread(target=_settle_interrupted_jobs,
                     args=(interrupted,), daemon=True).start()
    # Creates a dead process left on the wire: unknown until checked, and
    # the listings that carry them say so. Also off the startup path.
    deps.in_background(publish_attempts.sweep_at_boot,
                       what="publish attempt sweep")


# How many items of one bulk batch are drafted at the same time. Each one is a
# chain of five to nine Anthropic calls and a handful of eBay lookups, and the
# machine spends nearly all of that waiting on somebody else's server -- so
# drafting them strictly one at a time left the box idle for most of a batch.
#
# Three, not more, and the ceiling is this machine rather than any API: each
# worker holds a listing's photos as base64 for its vision calls and crops the
# full-size originals for the tag close-ups, on a small box (fly.toml). The
# chain is mostly network wait, but the crops and the encoding are real work
# on two shared CPUs.
#
# BULK_DRAFT_WORKERS=1 is the off switch, and it is exactly the old behaviour:
# one item in flight, drafted in group order.
BULK_DRAFT_WORKERS = max(1, int(os.getenv("BULK_DRAFT_WORKERS", "3") or 3))


@dataclass(frozen=True)
class _BulkContext:
    """Everything a bulk batch's drafting needs that is the same for every
    item in it, read once rather than per item (the preferences, the pricing
    strategy and the Promote default are each a database round trip).

    Frozen because it is shared by every worker thread: nothing here may be
    written to while a batch is drafting.
    """
    uid: Optional[str]
    prefs: dict
    strategy: Optional[str]
    auto_promote: bool
    billing: bool
    notes: str
    names: list           # the staging pile's optimized photos, in order
    groups: list          # {"name", "indices"} per item, indices into `names`
    opt_dir: Path
    # {group index: session id} for items a dead process had already charged
    # for and never delivered. Finished in the session that already holds
    # their photos, without a second charge. See _drafting_plan.
    precharged: dict = field(default_factory=dict)
    # {group index: what the seller typed about THAT item} at the guidance
    # step. Empty for a batch drafted without the step (a resume from a mirror
    # written before it existed), and missing keys are simply items the seller
    # left blank -- both mean the same thing to the prompt as no step at all.
    item_notes: dict = field(default_factory=dict)
    # {group index: the Google image search answer the seller approved for
    # THAT item at the review step}. Saved into each item's session before it
    # is drafted, so the draft — and any later "Start over" — is written from
    # the answer the seller said yes to. See _approved_lookups.
    lookups: dict = field(default_factory=dict)
    # {group index: the price the seller typed on that item's row at the
    # review step}. Only the rows they changed; see _price_draft.
    item_prices: dict = field(default_factory=dict)
    # The ad rate the account's auto-promote runs at, or None for eBay's
    # suggestion per listing. Read once with `auto_promote`, same as prefs.
    auto_promote_rate: Optional[float] = None
    # The staging pile's session id: where the device queue's rows for these
    # photos were written, so each item's session can take its own.
    staging_id: str = ""


class _BulkProgress:
    """The drafting half of a bulk job's status, kept whole while several
    workers write to it.

    jobstore.update merges whole FIELDS, so two workers that each read `items`,
    append their own row and write it back would lose one of them -- and the
    lost one is a draft the seller has already paid for, sitting on disk with
    nothing in the queue pointing at it. Every transition goes through here
    instead, and the lock is held while the maps are updated AND the payload is
    built, so each status the client polls is one consistent picture rather
    than a blend of two.

    Everything is keyed by group index and published in that order: the queue
    is the seller's pile in the order they shot it, and which item happens to
    finish first is an accident of how many photos it had and how long the AI
    took.
    """

    def __init__(self, job_id: str) -> None:
        self._job_id = job_id
        self._lock = threading.Lock()
        self._items: dict[int, dict] = {}      # queue rows, for the client
        self._compact: dict[int, dict] = {}    # the same rows, for the mirror
        self._inflight: dict[int, str] = {}    # group index -> session id

    def seed(self, done: list[dict]) -> None:
        """Adopt the items a resumed batch finished before the restart. Both
        lists are in group order (_bulk_items_from_disk sorts), so they pair
        up position by position."""
        rows = _bulk_items_from_disk(done)
        with self._lock:
            for compact, row in zip(sorted(done, key=lambda d: d["gi"]), rows):
                self._items[compact["gi"]] = row
                self._compact[compact["gi"]] = compact

    def mark_started(self, gi: int, session_id: str) -> None:
        """This item's photos are in place and its AI is about to be charged
        for. Written down BEFORE the charge: a restart between here and the
        draft landing finishes this item in this session, charged once."""
        with self._lock:
            self._inflight[gi] = session_id
            self._publish()

    def mark_done(self, gi: int, item: dict) -> None:
        """This item is finished -- drafted, or failed with a reason the card
        can show. Either way it is no longer in flight and never runs again."""
        with self._lock:
            self._inflight.pop(gi, None)
            self._items[gi] = item
            self._compact[gi] = _compact_item(item, gi)
            self._publish()

    def items(self) -> list[dict]:
        with self._lock:
            return [self._items[gi] for gi in sorted(self._items)]

    def finish(self, **fields) -> None:
        """The batch's last word, published with the same consistency as every
        tick before it."""
        with self._lock:
            self._publish(**fields)

    def _publish(self, **extra) -> None:
        # Caller holds the lock.
        _bulk_set(self._job_id,
                  current=len(self._items),
                  items=[self._items[gi] for gi in sorted(self._items)],
                  _done=[self._compact[gi] for gi in sorted(self._compact)],
                  _inflight=[{"gi": gi, "session_id": sid}
                             for gi, sid in sorted(self._inflight.items())],
                  **extra)


def _carry_photo_extras(src_opt: Path, dst_opt: Path,
                        mapping: dict[str, str]) -> None:
    """Copy what sits BESIDE each optimized photo -- the faithful as-shot copy
    behind a cutout, its matte, what the screen said about it -- from a
    staging pile into an item's own session, under
    the item's names.

    The split used to copy optimized/ alone, and the staging pile is purged
    when the batch ends, so every bulk item lost the photo as shot the moment
    it became an item: its vision passes read the cutout instead, and
    Restore original fell back to whatever history happened to hold.

    AFTER the working copies and with copyfile, not copy2: images.as_shot
    trusts a kept copy only while it is at least as new as the photo beside
    it, and a copy that kept its old timestamp would be older than the
    working copy written a moment before it. Best-effort -- a photo is never
    worth failing an item over a copy beside it."""
    # The matte rides with it (mask/<stem>.png, under the same rule), and so
    # does what the screen said about each photo -- a picture, a close-up --
    # which the studio and the device queue both honour later.
    for sub, rename in (("as_shot", lambda n: n),
                        ("mask", lambda n: Path(n).stem + ".png")):
        src_dir, dst_dir = src_opt.parent / sub, dst_opt.parent / sub
        if not src_dir.is_dir():
            continue
        for old, new in mapping.items():
            src = src_dir / rename(old)
            if not src.is_file():
                continue
            try:
                dst_dir.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst_dir / rename(new))
            except OSError as exc:
                log.info("bulk split: couldn't carry %s/%s (%s)", sub, old, exc)
    images.carry_flags(src_opt, dst_opt, mapping)


def _bulk_item_session(gi: int, ctx: _BulkContext) -> tuple[str, list[str], bool]:
    """This item's own session: (session_id, photo names, already charged).

    An item a restart cut off already has its photos in a session of its own
    and its AI was charged for, so it is finished there rather than copied out
    again -- and not charged twice for what the first attempt never delivered.
    """
    sid = ctx.precharged.get(gi)
    mapping = {ctx.names[idx]: f"img_{j:03d}.jpg"
               for j, idx in enumerate(ctx.groups[gi]["indices"])}
    if sid:
        # Written again rather than assumed: the guidance can have arrived
        # AFTER the attempt that made this session (a restart between the two
        # is exactly what precharged means), so the item would otherwise be
        # finished without the one thing the seller stopped to type.
        storage.save_item_notes(sid, ctx.item_notes.get(gi, ""))
        storage.save_item_price(sid, ctx.item_prices.get(gi))
        if gi in ctx.lookups:
            storage.save_lookup(sid, ctx.lookups[gi])
        # Same for the device queue's rows: the attempt that made this
        # session may have died before it copied them. Idempotent.
        if ctx.staging_id:
            db.cutout_copy(ctx.staging_id, sid, mapping, ctx.uid)
            card_service.carry_scan(ctx.staging_id, sid, mapping)
        return sid, storage.list_optimized(sid), True
    sid = storage.new_session_id()
    item_dir = storage.optimized_dir(sid)
    item_names = []
    for j, idx in enumerate(ctx.groups[gi]["indices"]):
        shutil.copyfile(ctx.opt_dir / ctx.names[idx], item_dir / f"img_{j:03d}.jpg")
        item_names.append(f"img_{j:03d}.jpg")
    _carry_photo_extras(ctx.opt_dir, item_dir, mapping)
    # The device queue's rows follow the photos into the item's own session,
    # under the item's names; the staging pile's are dropped with the pile.
    if ctx.staging_id:
        db.cutout_copy(ctx.staging_id, sid, mapping, ctx.uid)
        # The card scanner's word on which photo is the front, the back and
        # the label, under the item's own photo names.
        card_service.carry_scan(ctx.staging_id, sid, mapping)
    objstore.upload_optimized(sid, item_dir, item_names)
    # Each item inherits the WHOLE pile's hints, not just the line it was
    # grouped under: the split is the model's guess, and the identify prompt
    # already tells it to use only the lines matching the photos in front of
    # it. The staging session (where they live now) is purged when this batch
    # ends, so without the copy a "Start over" on any of these drafts loses
    # them.
    storage.save_notes(sid, ctx.notes)
    # ...and the line the seller typed about THIS item at the guidance step,
    # which is the opposite claim and kept apart for it: the pile's notes may
    # be about something else entirely, this one cannot be. Saved for the same
    # reason as the pile's -- a "Start over" months from now must not forget
    # the one thing the seller stopped the batch to say.
    storage.save_item_notes(sid, ctx.item_notes.get(gi, ""))
    # ...and the price they typed on its row, if they typed one.
    storage.save_item_price(sid, ctx.item_prices.get(gi))
    # ...and the Google answer the seller approved for it, which the draft is
    # written about (see _google_for_draft).
    if gi in ctx.lookups:
        storage.save_lookup(sid, ctx.lookups[gi])
    return sid, item_names, False


def _draft_one_bulk_item(job_id: str, gi: int, ctx: _BulkContext,
                         progress: _BulkProgress) -> Optional[dict]:
    """Draft one item of a bulk batch, and return its queue row.

    None means the item never started: the seller called the batch off before
    it was charged for, so there is nothing to report and nothing to refund.

    Everything this touches is its own -- its session directory, its own token
    charge, its own Listing -- which is what makes it safe to run several at
    once. The only shared thing is `progress`, which serialises the status they
    publish.

    It does not raise for anything the seller could be told about. One item
    that hits a rate limit, an unreadable answer or a refusal comes back as a
    row with an error on it; the rest of the pile carries on.
    """
    group = ctx.groups[gi]
    # Between items, never inside one: an item that has started has already
    # been charged for, so it is finished and saved. Asked here as well as
    # before the submit, because a stop can land while this one was queued.
    if jobstore.cancel_requested(job_id):
        return None
    sid, item_names, charged = _bulk_item_session(gi, ctx)
    item = {"session_id": sid, "name": group["name"], "status": "draft",
            "error": None, "listing_id": None,
            "thumb": f"/media/{sid}/optimized/{item_names[0]}"}
    # Named BEFORE the charge, once its photos are in place: a restart between
    # here and the draft landing finishes this item in this session, once.
    progress.mark_started(gi, sid)
    # Each bulk item is one AI draft — same token price as a single listing.
    # Out of tokens mid-batch: the item keeps its photos as a stub draft
    # (retryable via "Start over" after a top-up), no AI spend happens for it,
    # and the batch keeps going so the count of what's left is honest.
    spent = (tokens.spend(ctx.uid, "identify")
             if ctx.billing and not charged else None)
    if spent is not None and not spent.get("ok"):
        # Neutral wording: this note is saved into the draft and read on
        # every device the seller uses, a store build of the app included.
        stub = Listing(images=item_names, missing_info=[
            "Out of AI tokens when this item's turn came — your photos "
            "are safe. When you have tokens again, use Start over to run "
            "the AI."])
        storage.save_listing(sid, stub)
        db.upsert_listing(sid, stub.model_dump(), status="draft", user_id=ctx.uid)
        item.update({"status": "error", "listing": stub.model_dump(),
                     "title": group["name"],
                     "error": tokens.insufficient_message(spent)})
        _bulk_set(job_id, tokens_exhausted=True)
        progress.mark_done(gi, item)
        return item
    item_dir = storage.optimized_dir(sid)
    paths = [item_dir / n for n in item_names]
    try:
        # Google first: the answer the seller approved at the guidance step
        # (saved into this item's session by _bulk_item_session), or one
        # asked for now when there was none.
        google = _google_for_draft(sid, paths, ctx.item_notes.get(gi, ""))
        result = claude_ai.identify(paths, item_names, strategy=ctx.strategy,
                                    notes=ctx.notes,
                                    item_notes=ctx.item_notes.get(gi, ""),
                                    **_lookup_kwarg(google))
        # Each item's confidence onto its own draft: the queue card
        # is where a seller decides which of forty to open first.
        result.listing.ai_confidence = result.confidence
        listing = _apply_listing_defaults(result.listing, ctx.uid, ctx.prefs)
        barcodes.apply_to_listing(listing, result.identifiers)
        # The card pass: one draft per physical card, each with its own
        # certificate lookup. Best-effort by contract -- a card it cannot
        # identify keeps the general draft, and never fails the batch.
        _card_pass(listing, paths, item_names, sid,
                   observations=result.raw_observations,
                   identifiers=result.identifiers)
        _show_auto_promote(listing, ctx.auto_promote, ctx.auto_promote_rate)
        _resolve_category(listing)
        _assign_store_category(listing, ctx.uid)
        # Fill item specifics (and the maker) up front so the draft the
        # seller reviews carries real specifics, not just the generic
        # first pass — one consolidated call.
        _enrich_listing(listing, paths, tags=result.tags)
        # A note the fill just answered must not outlive it: it is
        # what the dashboard's "Fill in details" reads, and a fresh
        # draft carrying "size" beside a filled Size was suggested
        # for a fill that then found nothing to do.
        _drop_answered_missing_info(listing)
        # Google's answer too: a print Google named still has its margin
        # and its mount read, under Google's name. See _lookup_artwork.
        _lookup_artwork(listing, paths, sid, result.raw_observations,
                        tags=result.tags, uid=ctx.uid or "", google=google)
        # Whether or not Google answered: gated to the drafts that need it,
        # and it only raises. Not on an identified card (see identify()).
        if not card_service.handles(listing):
            _research_draft(listing, paths, result.raw_observations,
                            result.confidence)
        # Research may have replaced a hedged title with the real one; if the
        # first attempt left this draft without a category NUMBER, the better
        # title gets it one now.
        _resolve_category_after_research(listing)
        # A card's condition (Graded/Ungraded and its descriptors) and its
        # specifics under this category's own aspect names.
        card_service.finish(listing)
        # Same last pass the single-item chain runs, and for the same reason:
        # the category that only arrived with the researched title still owes
        # this draft its item specifics, and forty drafts the seller has to
        # finish one by one is forty times the reason not to leave them.
        _fill_what_is_left(listing, paths, uid=ctx.uid, tags=result.tags)
        # Google's range, the eBay comps, then the tag — each only raising —
        # unless the seller typed this item's price on the review step.
        _price_draft(listing, google, ctx.uid, ctx.prefs,
                     seller_price=storage.load_item_price(sid), session_id=sid)
        storage.save_listing(sid, listing)
        db.upsert_listing(sid, listing.model_dump(), status="draft",
                          user_id=ctx.uid)
        item["listing"] = listing.model_dump()
        item["title"] = listing.title
    except Exception as exc:  # noqa: BLE001 - one bad item shouldn't kill the batch
        tokens.refund(spent)
        log.warning("bulk %s: item %d failed: %s", job_id, gi, exc)
        item["status"] = "error"
        # The card shows this. A decoder's complaint about the
        # model's JSON, a rate limit, a refusal -- none of them is
        # something a seller can act on as the SDK words it; the
        # sentence ai_error_message gives each of them is.
        item["error"] = (claude_ai.ai_error_message(exc)[1]
                         if claude_ai.is_ai_error(exc)
                         else str(exc))
        item["listing"] = None
        item["title"] = group["name"]
    # Published by the worker that produced it, not by whoever collects it: an
    # item that is saved and billed must reach the queue even if a SIBLING
    # item takes the whole batch down a moment later.
    progress.mark_done(gi, item)
    return item


def _draft_bulk_items(job_id: str, remaining: list, ctx: _BulkContext,
                      progress: _BulkProgress) -> None:
    """Draft every group in `remaining`, up to BULK_DRAFT_WORKERS at a time.

    Submission is bounded rather than handing the pool the whole pile at once:
    a batch the seller stops should have a handful of items to let finish, not
    two hundred queued ones to reason about. So a slot is waited for before
    each submit, and the stop is checked there -- the only place it can be
    checked for free, since an item already running has been paid for and is
    always finished and saved.

    Raises _BatchStopped once the pool has drained, so a stopped batch reports
    what it got to exactly as it always did. Anything else a worker raises is
    the batch's own failure and travels up unchanged: the drafts its siblings
    finished are already saved, billed and in the queue, because each worker
    publishes its own row rather than waiting to be collected.

    A server that is being stopped (a deploy) is treated like a stop that
    nobody asked the seller about: the items already running land and are
    saved, and no new one starts -- it would be paid for and then cut off by
    the kill. The worker parks instead, the process ends around it, and the
    next boot carries on from the mirror without counting the restart (see
    services/lifecycle and _resume_interrupted_batches).
    """
    from .services import lifecycle

    def _label(gi) -> str:
        return f"bulk {job_id} item {gi}"

    def _park(left: int) -> None:
        log.info("bulk %s: the server is stopping; %d item(s) left for the "
                 "next boot", job_id, left)
        lifecycle.park()

    workers = min(BULK_DRAFT_WORKERS, len(remaining))
    if workers <= 1:
        # One at a time, in group order: the old behaviour exactly, and what
        # BULK_DRAFT_WORKERS=1 buys as an off switch. No warm-up either --
        # the first item warms the cache by drafting, so a separate prefill
        # would be a second write for nothing.
        for n, gi in enumerate(remaining):
            if lifecycle.stopping():
                _park(len(remaining) - n)
            _stop_if_cancelled(job_id)
            with lifecycle.track("draft", _label(gi)):
                if _draft_one_bulk_item(job_id, gi, ctx, progress) is None:
                    break
    else:
        # The identify prompt's static half is prompt-cached, and a cache entry
        # only becomes readable once the request that wrote it starts answering
        # -- so workers started together would every one of them MISS it and
        # each write its own copy. One cheap prefill first, and they all read.
        # Not while the server is stopping: no worker starts below, and the
        # boot that carries the batch on buys its own.
        if not lifecycle.stopping():
            claude_ai.warm_identify_cache()
        pending: dict = {}
        stopped = False
        with ThreadPoolExecutor(max_workers=workers,
                                thread_name_prefix="bulk-draft") as pool:
            queue = list(remaining)
            while queue or pending:
                while (queue and not stopped and len(pending) < workers
                       and not lifecycle.stopping()):
                    if jobstore.cancel_requested(job_id):
                        stopped = True
                        break
                    gi = queue.pop(0)
                    pending[pool.submit(lifecycle.run_tracked, "draft",
                                        _label(gi), _draft_one_bulk_item,
                                        job_id, gi, ctx, progress)] = gi
                if not pending:
                    if queue and not stopped and lifecycle.stopping():
                        _park(len(queue))
                        continue
                    break
                for fut in wait(list(pending), return_when=FIRST_COMPLETED).done:
                    pending.pop(fut)
                    # The worker answered for its own failures and published
                    # its own row; None means it never started because the
                    # batch was called off under it.
                    if fut.result() is None:
                        stopped = True
                if stopped:
                    queue.clear()
    # Whether the stop was noticed at a submit or inside a worker, this is
    # where the batch leaves -- after every item already paid for has landed.
    _stop_if_cancelled(job_id)


def _group_pile(job_id: str, opt_dir: Path, names: list[str],
                notes: str) -> tuple[list[str], list[dict]]:
    """Sort a pile of optimized photos into items: (the photos that could be
    read, in pile order; the groups, as {"name", "indices"} into that list).

    The grouping pass of a batch, on its own so a single upload the seller
    wants sorted after all (see split_pending_upload) runs exactly the pass a
    batch would have. `notes` is the seller's inventory of the pile, which is
    where it earns the most: "two lacoste polos" answers the one question
    grouping keeps getting wrong before it is asked.

    One unreadable photo must not sink the whole pile (it did: a truncated
    upload failed the batch right here) — it is dropped and the rest are
    grouped. Grouped in API-sized chunks: resellers shoot item-by-item, so
    photos of the same item land in the same chunk except right at a boundary,
    where worst case one item shows up as two entries to merge by hand.
    """
    thumbs, readable = [], []
    for n in names:
        try:
            thumbs.append(images.thumb_jpeg(opt_dir / n))
            readable.append(n)
        except Exception as exc:  # noqa: BLE001 - skip one bad photo
            log.warning("bulk %s: skipping unreadable photo %s: %s",
                        job_id, n, exc)
    # A pile the card scanner shot already says which photos are one card,
    # front then back: its pairing stands, and the grouping model is not
    # asked to guess it (and never merges two slabs that look alike).
    scanned = card_service.scanned_groups(opt_dir.parent.name, readable)
    if scanned:
        return readable, scanned
    groups: list[dict] = []
    for base in range(0, len(thumbs), BULK_GROUP_CHUNK):
        _stop_if_cancelled(job_id)
        part = claude_ai.group_photos(
            thumbs[base:base + BULK_GROUP_CHUNK], notes=notes)["groups"]
        groups.extend({"name": g["name"],
                       "indices": [base + i for i in g["indices"]]}
                      for g in part)
    return readable, groups


def _run_bulk_job(job_id: str, staging_id: str, strip_bg: bool,
                  uid: Optional[str], resumed: bool = False,
                  resume_from: Optional[dict] = None,
                  item_notes: Optional[dict] = None,
                  lookups: Optional[dict] = None,
                  item_prices: Optional[dict] = None) -> None:
    """Background worker: optimize -> group -> ask -> per-item identify. Every
    item lands as a draft for review; publishing is always an explicit choice.

    `item_notes` is what the seller typed at the guidance step, keyed by group
    index, and its being None vs. {} is the whole difference between the two
    halves of a batch. None means nobody has been asked yet, so this run stops
    at _AWAITING_NOTES once the pile is split and returns. A dict -- even an
    empty one, from a seller who skipped every box -- means the question has
    been put and answered, so this run drafts. See bulk_notes for the hand-off.

    `resumed` marks a batch being picked back up after the machine went away
    mid-run (see _resume_interrupted_batches). The only thing it changes is
    billing: the background-removal tokens were already taken on the first
    attempt, so this run must not charge for them a second time. It also can't
    refund them — the receipt that made a refund possible died with the
    process — but the work is being finished rather than abandoned, which is
    what that charge was for. Everything else re-runs as normal, because a
    resume of the photo phases restarts nothing that had drafted anything.

    `resume_from` is a batch picked up while DRAFTING (see _drafting_plan):
    the grouping and photo order it was working from, the items already
    saved, and the one in flight. The photo pass and the grouping are skipped
    — the pile is still on the volume, the plan says how it was split — and
    drafting continues from the first item without a draft. The in-flight
    item is finished in the session that already holds its photos, without
    being charged again."""
    prefs = _load_prefs(uid)                   # one DB read for the whole batch
    strategy = _pricing_strategy(uid, prefs)
    auto_promote = _auto_promote_enabled(uid)  # ditto
    # The rate it runs at is only worth reading when it is on.
    auto_promote_rate = _auto_promote_settings(uid)[1] if auto_promote else None
    billing = tokens.enabled() and uid is not None
    # The seller's hints for this pile, saved with the staging session by the
    # endpoint. Read from disk rather than passed in so a batch RESUMED after
    # a restart is grouped with the same hints as the first attempt — the
    # resume re-runs grouping, and grouping is where they matter most.
    notes = storage.load_notes(staging_id)
    # Background-removal billing, tracked across the whole job: what was
    # debited up front, and how much has already gone back. A batch that never
    # reaches the end returns the whole un-refunded remainder (see finally) —
    # the abort case is the common one, since the grouping call raises on any
    # Anthropic 429/overload, and it used to keep the entire charge for zero
    # delivered work. db.token_refund does not remember earlier partial
    # refunds, so the running total has to be kept here.
    bg_spent = None
    bg_charged = 0
    bg_refunded = 0
    # And the month's count of cutouts (services/bg_removal), reserved and
    # given back on the same terms as the tokens. It remembers what it has
    # given back itself, so it needs no running total here.
    bg_held = None
    n_photos = 0
    delivered = False
    # Stopped at the guidance step rather than finished. It guards the staging
    # purge below: the pile is what the continuation run copies each item's
    # photos out of, so dropping it here would take the batch with it.
    paused = False
    # The drafting status, and the one thing several workers share. Declared
    # out here so a batch the seller stops can still report the items it had
    # drafted by then — they are saved listings, not a partial result.
    progress = _BulkProgress(job_id)
    # Every group with no draft yet. A fresh batch is all of them.
    remaining: list[int] = []
    precharged: dict[int, str] = {}
    try:
        if resume_from is not None:
            # Picked back up mid-draft. The pile is still on the volume and
            # the plan says how it was split, so neither the photo pass nor
            # the grouping runs again; what is left is the drafting.
            names = list(resume_from["names"])
            groups = list(resume_from["groups"])
            done = list(resume_from.get("done") or [])
            remaining = list(resume_from.get("remaining") or [])
            precharged = dict(resume_from.get("precharged") or {})
            opt_dir = storage.optimized_dir(staging_id)
            progress.seed(done)
            _bulk_set(job_id, total_items=len(groups), total_photos=len(names),
                      _names=names, _groups=groups)
        else:
            # Bulk background removal is switched on per seller, counted
            # against the month's allowance and metered per photo, all before
            # the engine runs. Any of those saying no -> photos are kept as-is
            # (with a visible reason) rather than failing the whole batch.
            if strip_bg and not resumed:
                n_photos = sum(1 for p in storage.original_dir(staging_id).iterdir()
                               if p.is_file())
                try:
                    bg_held = bg_removal.reserve(uid, n_photos)
                except bg_removal.Refused as exc:
                    strip_bg = False
                    _bulk_set(job_id, bg_error=(
                        f"{exc} The photos were kept as shot."))
            if strip_bg and billing and not resumed:
                bg_spent = tokens.spend(uid, "image_ai", units=n_photos)
                if bg_spent is not None and not bg_spent.get("ok"):
                    strip_bg = False
                    if bg_held is not None:
                        bg_held.release()
                        bg_held = None
                    _bulk_set(job_id, bg_error=(
                        "Not enough tokens for background removal — photos were "
                        "kept as shot. " + tokens.insufficient_message(bg_spent)))
                    bg_spent = None
                elif bg_spent is not None:
                    # What was actually debited, so the settlement below can give
                    # back exactly the unused remainder. db.token_refund does not
                    # remember earlier partial refunds — a partial refund followed
                    # by a full one would pay the user twice — so the accounting
                    # has to live here.
                    bg_charged = tokens.cost("image_ai", n_photos)
            _stop_if_cancelled(job_id)
            _bulk_set(job_id, phase="optimizing", current=0)
            # Whether the seller's device takes the backgrounds off this pile
            # (free, nothing sent anywhere). Read off the job rather than
            # passed in, so every path that starts this worker -- the upload,
            # a resume, a split -- answers it the same way.
            device = (not strip_bg) and bool(
                _cutout_fields(jobstore.internal(job_id, uid)))
            opt_results = images.optimize_all(
                storage.original_dir(staging_id), storage.optimized_dir(staging_id),
                strip_bg or device,
                progress=lambda done, total: _bulk_set(job_id, current=done,
                                                       total_photos=total),
                # The photo pass is where a long batch spends its time, so the stop
                # has to reach inside it rather than waiting for the whole pile.
                should_stop=lambda: jobstore.cancel_requested(job_id),
                device=device, background=_cutout_colour(uid, prefs),
                on_result=_record_pending(staging_id, uid) if device else None)
            # Surface a background-removal failure on the job so the UI can say WHY the photos came back with
            # their backgrounds intact — silence here reads as "the feature is
            # broken" when the photo was deliberately kept unchanged.
            # A photo that failed to process AT ALL (corrupt/truncated file, a
            # decoder that gave up) got no cutout either and owes nothing — count
            # it the same way /api/upload does. Photos the batch never even looked
            # at (a .mov in the pile: optimize_all filters by extension) never
            # reach opt_results, and the settlement below returns those.
            bg_failed = [r for r in opt_results
                         if r.get("bg_error") or r.get("error")]
            # Files the charge counted but optimize_all never looked at — it takes
            # only known image extensions, while the charge counts everything in
            # the staging dir, so a video or PDF in the pile was billed and could
            # not even fail visibly.
            unprocessed = max(0, n_photos - len(opt_results))
            owed_now = (len(bg_failed) + unprocessed) * tokens.COSTS.get("image_ai", 1)
            if bg_held is not None:
                bg_held.release(len(bg_failed) + unprocessed)
            if bg_failed:
                reason = next((r["bg_error"] for r in bg_failed if r.get("bg_error")), None)
                _bulk_set(job_id, bg_failed=len(bg_failed),
                          **({"bg_error": reason} if reason else {}))
            if owed_now:
                # Photos that kept their background weren't the AI they paid for.
                #
                # Counted only if it actually LANDED. `bg_refunded` is subtracted
                # from the final settlement below, so counting a refund that did
                # not commit would shrink the remainder by money the seller never
                # got. A failure here is also queued for a later pass (see
                # services/owed_refunds), and db.token_refund caps every refund at
                # what the spend has left — so the two paths converge on the right
                # total and neither can over-pay.
                if tokens.refund(bg_spent, units=owed_now):
                    bg_refunded += owed_now
            names = storage.list_optimized(staging_id)
            if not names:
                _bulk_set(job_id, done=True, error="No usable photos in the upload.")
                return
            opt_dir = storage.optimized_dir(staging_id)

            _bulk_set(job_id, phase="grouping", total_photos=len(names), current=0)
            names, groups = _group_pile(job_id, opt_dir, names, notes)
            if not names:
                _bulk_set(job_id, done=True, error="No usable photos in the upload.")
                return
            # The plan, written down before the first draft: this is what lets a
            # restart continue from the next item instead of ending the batch.
            _bulk_set(job_id, total_items=len(groups), _names=names, _groups=groups,
                      _done=[], _inflight=[])
            remaining = list(range(len(groups)))

            if item_notes is None:
                # The guidance step. Everything the draft is about to guess at
                # is already known to the person who owns these things, and
                # this is the last moment before it starts guessing -- so the
                # batch stops and asks, once, per item.
                #
                # It RETURNS rather than waiting; see _AWAITING_NOTES. The two
                # flags are what make that safe. `paused` keeps the staging
                # pile, which the continuation copies each item's photos out
                # of. `delivered` keeps the background-removal charge, and
                # that is a deliberate call: those cutouts exist and the
                # seller is about to be looking at them, so they were bought,
                # unlike the abort-mid-photo-pass case the refund is for.
                paused = True
                delivered = True
                _bulk_set(job_id, phase=_AWAITING_NOTES, current=0,
                          pending_items=_pending_items(staging_id, names, groups),
                          google_enabled=_google_on())
                log.info("bulk %s: %d photo(s) -> %d item(s); waiting on the "
                         "seller's notes", job_id, len(names), len(groups))
                # Google's answer for each item, onto its card as it lands:
                # the review step shows what each one is and sells for
                # before the seller approves anything.
                _start_google_lookups(job_id, uid)
                return

        ctx = _BulkContext(uid=uid, prefs=prefs, strategy=strategy,
                           auto_promote=auto_promote,
                           auto_promote_rate=auto_promote_rate, billing=billing,
                           notes=notes, names=names, groups=groups,
                           opt_dir=opt_dir, precharged=precharged,
                           item_notes=item_notes or {},
                           item_prices=item_prices or {},
                           lookups=lookups or {},
                           staging_id=staging_id)
        _bulk_set(job_id, phase="identifying")
        _draft_bulk_items(job_id, remaining, ctx, progress)

        delivered = True
        items = progress.items()
        progress.finish(phase="done", done=True)
        log.info("bulk %s: %d photos -> %d items", job_id, len(names), len(items))
    except (_BatchStopped, images.Stopped):
        # The seller stopped this batch. Every item it had already drafted was
        # saved as it finished, so this reports them rather than throwing them
        # away; the rest never ran, so it never charged. The job is already
        # marked done by the request itself (see jobstore.request_cancel) —
        # this is the worker agreeing, and handing over what it got to.
        #
        # `delivered` here is about the background-removal charge, which was
        # taken per photo up front: cutouts that rode out on a saved draft were
        # delivered and stand, and a stop before the first draft delivered
        # nothing, so the `finally` below gives the whole remainder back.
        stopped_items = progress.items()
        delivered = bool(stopped_items)
        progress.finish(phase="stopped", done=True, cancelled=True)
        log.info("bulk %s: stopped by the seller after %d item(s)",
                 job_id, len(stopped_items))
    except OSError as exc:  # disk-level failure — reclaim, then say so plainly
        if exc.errno == errno.ENOSPC:
            freed = reclaim_space(aggressive=True)
            log.warning("bulk %s hit a full volume; reclaimed %.1f MB",
                        job_id, freed / 1e6)
            _bulk_set(job_id, done=True, error=(
                "The server ran out of photo storage mid-batch. Space has been "
                "reclaimed automatically — please run this batch again."))
        else:
            reference = deps.support_reference()
            log.warning("bulk %s failed [%s]: %s", job_id, reference, exc)
            _bulk_set(job_id, done=True,
                      error=_try_again("process this batch", reference))
    except Exception as exc:  # noqa: BLE001 - job-level failure
        reference = deps.support_reference()
        log.warning("bulk %s failed [%s]: %s", job_id, reference, exc)
        _bulk_set(job_id, done=True,
                  error=_try_again("process this batch", reference))
    finally:
        # Give back whatever the batch charged for and never delivered. On an
        # abort that is the whole un-refunded remainder; on a completed batch
        # it is the photos the pile contained but optimize_all never processed
        # (a video or PDF among the photos), which were charged and can't fail
        # visibly because they never appear in the results at all.
        if bg_spent is not None and not delivered:
            owed = bg_charged - bg_refunded
            if owed > 0:
                tokens.refund(bg_spent, units=owed)
                log.info("bulk %s: refunded %d unused background-removal token(s)",
                         job_id, owed)
        if bg_held is not None and not delivered:
            bg_held.release()
        # Staging photos were only needed to optimize + split into per-item
        # sessions; drop them so the volume doesn't grow with every batch.
        # Not at the guidance step, though: the pile is what the continuation
        # run copies each item's photos out of, and the seller may be away for
        # hours. A pause nobody ever comes back to is swept with every other
        # orphan (storage.sweep_orphan_sessions).
        if not paused:
            storage.purge_session(staging_id)
            # Its photos' device-queue rows went into each item's own session
            # at the split; the pile's own are left behind with nothing to cut.
            db.cutout_forget(staging_id)


@app.post("/api/bulk/upload")
async def bulk_upload(
    request: Request,
    files: list[UploadFile] = File(...),
    remove_bg: str = Form("false"),
    notes: str = Form(""),
    cutout: str = Form(""),
    card_scan: str = Form(""),
) -> dict:
    """Bulk mode: accept a photo dump spanning multiple items, then process in
    the background (poll /api/bulk/status/{job_id}). Every item queues as a
    draft for review — publishing stays an explicit, per-listing action.

    notes: the seller's comma-separated inventory of the pile. Saved with the
    staging session, which is also what makes it survive a restart — a resumed
    batch re-reads it from disk exactly like the first run did.

    card_scan: the card scanner's pairing of the pile -- which photos are the
    front, back and label of one card -- plus any code decoded off a label.
    With it, grouping takes the scanner's word (one draft per physical card)
    instead of guessing; see services/cards/service.parse_scan."""
    if not config.vision_ready():
        raise HTTPException(400, NO_VISION_BACKEND)
    # The AI gate (deps.ai_gate), whatever billing says: the pile is sorted
    # and drafted by AI, and the worker thread can't return a refusal, so it
    # is answered here. services/body_limit already ran its first three
    # steps (signed in, not paused, agreed) before the body was read.
    await run_in_threadpool(deps.ai_gate, request, "group")
    if not files:
        raise HTTPException(400, "No files uploaded")
    # Same reason for background removal: the worker counts the cutouts
    # against the month's allowance, but whether this seller may have any at
    # all is answered here, while there is still a request to say no on.
    strip_bg = _truthy(remove_bg)
    device = _wants_device(cutout, strip_bg)
    if strip_bg:
        try:
            await run_in_threadpool(
                bg_removal.check, await run_in_threadpool(deps.uid, request))
        except bg_removal.Refused as exc:
            raise _cutout_refused(exc) from exc
    if len(files) > MAX_BULK_FILES:
        raise HTTPException(
            400, f"Too many photos ({len(files)}) — bulk mode takes up to "
                 f"{MAX_BULK_FILES} at a time. Split the pile and run a second batch.")

    staging_id = storage.new_session_id()
    orig = storage.original_dir(staging_id)
    await run_in_threadpool(storage.save_notes, staging_id,
                            listing_prompt.clean_seller_notes(notes))
    await run_in_threadpool(functools.partial(
        card_service.save_scan, staging_id,
        card_service.parse_scan(card_scan, len(files)), pile=True))
    batch_bytes = 0
    try:
        for i, f in enumerate(files):
            data = await f.read()
            if len(data) > MAX_UPLOAD_BYTES:
                raise HTTPException(
                    400, f"'{f.filename or 'image'}' is too large (max {MAX_UPLOAD_BYTES // (1024 * 1024)}MB per image)")
            # Checked BEFORE the write, so the batch stops at the budget
            # instead of discovering it as an ENOSPC that has already taken
            # the volume down for everyone else.
            batch_bytes += len(data)
            if batch_bytes > MAX_BULK_BATCH_BYTES:
                raise HTTPException(
                    413, f"That batch is over {MAX_BULK_BATCH_BYTES // (1024 * 1024)}MB "
                         "of photos in total. Split the pile and run a second batch.")
            suffix = Path(f.filename or f"upload_{i}").suffix or ".jpg"
            # Same reason as /api/upload — and more so here: a 250-photo
            # batch is on the order of a gigabyte of blocking writes.
            await run_in_threadpool(
                (orig / f"src_{i:03d}{suffix}").write_bytes, data)
    except OSError as exc:
        # Disk full / write failure — clean up the partial staging and report it
        # clearly instead of a raw 500. Old orphans are swept on restart.
        await run_in_threadpool(storage.purge_session, staging_id)
        log.error("bulk upload: disk write failed (%s)", exc)
        raise HTTPException(
            507, "The server is low on storage right now, so the upload couldn't "
                 "be saved. Space is reclaimed automatically — try again in a "
                 "minute, or delete a few old listings to free some up.") from exc

    # Capture per-request context now — the worker thread has no Request.
    uid = await run_in_threadpool(deps.uid, request)
    job_id = storage.new_session_id()
    await run_in_threadpool(_register_bulk_job, job_id, {
        "id": job_id, "phase": "uploading", "done": False,
        "error": None, "items": [], "total_items": 0, "current": 0,
        "total_photos": len(files),
        # Public: the queue's progress text claimed backgrounds were being
        # removed on every batch, including the ones that never asked for it.
        "remove_bg": strip_bg,
        # Mirrored (see jobstore.MIRROR_FIELDS) so a restart can pick this
        # batch back up instead of throwing away the photo work it finished.
        "_staging_id": staging_id, "_strip_bg": strip_bg, "_resumes": 0,
        # The device takes the backgrounds off this pile: public so the
        # queue's progress text says so, mirrored so a resume keeps asking.
        **({"_cutout": "device", "cutout": "device"} if device else {}),
    }, uid=uid)
    threading.Thread(
        target=_run_bulk_job,
        args=(job_id, staging_id, strip_bg, uid),
        daemon=True,
    ).start()
    log.info("bulk %s: started (%d files)", job_id, len(files))
    return {"job_id": job_id}


@app.get("/api/bulk/status/{job_id}")
def bulk_status(job_id: str, request: Request) -> Response:
    """A job's live status — or, for one the server no longer has running, the
    mirrored record of how it ended (see services/jobstore). A batch cut short
    by a restart reports itself done with the reason, so the client can settle
    instead of polling an id that will never answer.

    None from the store means "no such job" OR "not yours"; both answer 404, so
    the reply never confirms that someone else's id exists. The body is served
    pre-serialized: a 30-item batch is a ~1MB dict and every client polls this
    every 1.5s, on the same shared CPUs running photo inference.
    """
    body = jobstore.snapshot_json(job_id, deps.uid(request))
    if body is None:
        raise HTTPException(404, "Unknown bulk job.")
    return Response(content=body, media_type="application/json")


@app.post("/api/bulk/cancel/{job_id}")
def bulk_cancel(job_id: str, request: Request) -> dict:
    """Stop a running batch.

    The seller's way off a batch that is taking longer than they are willing to
    wait — or one that has stopped moving. It settles the job for the client
    straight away and asks the worker to stand down at its next checkpoint
    (between photos, between items), so nothing is abandoned mid-item and
    nothing is charged for work that never runs.

    Nothing is deleted: every item the batch had already drafted is a saved
    listing and stays in Drafts. 404 covers both an unknown id and someone
    else's, exactly as the status endpoints do.
    """
    uid = deps.uid(request)
    # Read BEFORE the cancel, which is what marks the job finished. A batch
    # paused at the guidance step has no worker to stand down, so nothing else
    # is ever going to drop its photo pile -- the purge that normally happens
    # in _run_bulk_job's finally has to happen here instead. Keyed on
    # _staging_id, which only a photo batch has: a paused single upload's
    # session holds the seller's own photos and is not this route's to delete.
    was = jobstore.internal(job_id, uid)
    outcome = jobstore.request_cancel(job_id, uid)
    if outcome is None:
        raise HTTPException(404, "Unknown bulk job.")
    if was and was.get("phase") == _AWAITING_NOTES and was.get("_staging_id"):
        storage.purge_session(str(was["_staging_id"]))
    if was and was.get("phase") == _AWAITING_NOTES and was.get("_refunds"):
        # The same missing worker: a paused job's up-front charge was taken
        # for drafting that will now never run, and nothing else in this
        # process is going to give it back. Keyed refunds, so the boot pass
        # that also settles cancelled mirrors cannot pay it twice.
        tokens.refund_all(was["_refunds"])
    # "It had already finished" is not a failure — the seller asked for it to
    # be over, and it is. Say which happened so the UI can word it honestly.
    return {"ok": True, "stopped": outcome == "stopping",
            "already_finished": outcome == "finished"}


def _photos_gone(job_id: str, verb: str, reason: str) -> HTTPException:
    """Finish a claimed job whose photos are gone, and hand back its 409.

    By the time this can be known the job has already been taken out of the
    pause, so it cannot be left where it was: a job in "identifying" with no
    worker behind it is a progress bar that never moves again. It is finished
    with the reason instead — which is what the client is polling for — and
    the caller raises what comes back.
    """
    _bulk_set(job_id, done=True, error=reason)
    log.warning("job %s: answered after its photos were gone", job_id)
    return HTTPException(409, f"Those photos are no longer on the server — "
                              f"please {verb}.")


# --- the review step: Google's answer for every item, before any draft -----
#
# The guidance step used to ask one thing — "anything the photos don't show?"
# — and then let a vision model guess at the rest. It now SHOWS the seller what
# Google image search says each item is and what it sells for, the moment the
# pile is sorted, and asks them to approve it or correct it. A correction
# ("it's the 403, not the 404") is asked of Google again with the photo, so
# what the seller approves is Google's answer for the item they described.
#
# The answers live on the job's public `google` field, keyed by the item's
# `key` (which survives the renumbering a removed item causes), and arrive on
# the client's normal status poll. They are written through jobstore.annotate,
# which does NOT move the job's revision: the seller's deletes and merges are
# written against it, and a lookup landing between their read and their write
# must not turn their tap into a refusal.

# Searches in flight at once, across every seller. Each one is a paid SerpApi
# call holding a connection open for several seconds, and a 40-item batch
# should fill its cards in order rather than open forty connections at once.
_GOOGLE_POOL = ThreadPoolExecutor(
    max_workers=max(1, int(os.getenv("GOOGLE_LOOKUP_WORKERS", "4") or 4)),
    thread_name_prefix="google-lookup")
# How many times one item may be asked about again. Each ask is a paid search;
# a seller still correcting after this many is better served by approving and
# fixing the draft in the editor.
GOOGLE_ASKS_PER_ITEM = 6
# What a lookup entry carries that the drafting run has no use for.
_LOOKUP_BOOKKEEPING = ("ticket", "photo", "asks")


def _photo_on_disk(url: str) -> Optional[tuple[str, Path]]:
    """(session id, path) for a pending item's photo URL, as _pending_items
    built it: /media/<session>/optimized/<name>. None for anything else."""
    parts = str(url or "").split("?", 1)[0].strip("/").split("/")
    if len(parts) != 4 or parts[0] != "media" or parts[2] != "optimized":
        return None
    try:
        sid = storage.safe_session_name(parts[1])
    except Exception:  # noqa: BLE001 - not one of ours
        return None
    name = Path(parts[3]).name
    if not name or name != parts[3]:
        return None
    return sid, storage.optimized_path(sid) / name


def _google_item_worker(job_id: str, key: str, photo: str, hint: str,
                        asks: int, ticket: str, temporary: bool) -> None:
    """Run one item's lookup and put the answer on its card. Never raises."""
    try:
        where = _photo_on_disk(photo)
        if where and where[1].is_file():
            found = _google_lookup_photo(where[0], where[1], hint,
                                         temporary=temporary)
        else:
            found = google_lookup.failed(
                "That photo is no longer on the server.", hint)
        entry = {**found, "photo": photo, "hint": hint, "asks": asks,
                 "ticket": ticket}
        # Only over the lookup it was started as: a photo removed or a newer
        # "Submit Changes" since has started another, and that one's answer
        # is the one the card is waiting for.
        jobstore.annotate(job_id, "google", key, entry,
                          expect_phase=_AWAITING_NOTES,
                          when=lambda cur: (cur or {}).get("ticket") == ticket)
    except Exception as exc:  # noqa: BLE001 - a pool thread must not die loud
        log.warning("google lookup: job %s item %s failed: %s", job_id, key, exc)
        jobstore.annotate(
            job_id, "google", key,
            {**google_lookup.failed("Couldn't reach image search — try again "
                                    "in a moment.", hint),
             "photo": photo, "asks": asks, "ticket": ticket},
            expect_phase=_AWAITING_NOTES,
            when=lambda cur: (cur or {}).get("ticket") == ticket)


def _ask_google_for_item(job_id: str, key: str, photo: str, hint: str = "",
                         asks: int = 0, temporary: bool = True) -> Optional[dict]:
    """Put one item's card into "asking Google" and start the lookup.

    Returns the pending entry, or None when the job is no longer paused."""
    ticket = secrets.token_hex(12)
    pending = {"status": "pending", "photo": photo, "hint": hint,
               "asks": asks, "ticket": ticket}
    if not jobstore.annotate(job_id, "google", key, pending,
                             expect_phase=_AWAITING_NOTES):
        return None
    _GOOGLE_POOL.submit(_google_item_worker, job_id, key, photo, hint, asks,
                        ticket, temporary)
    return pending


def _start_google_lookups(job_id: str, uid: Optional[str],
                          restart: bool = False) -> int:
    """Ask Google about every item of a paused job that has no answer for the
    photo it now leads with. Returns how many lookups it started.

    Called whenever the guidance step's items change — the pause itself, a
    photo removed, items merged, a single upload sorted into a batch — and
    idempotent across all of them: an item whose answer is for its current
    first photo keeps it. `restart` re-asks the ones a dead process left
    "pending", whose worker died with it.

    A batch's photos are in the staging pile, which is never mirrored to the
    bucket, so each goes up only for the length of its own call
    (`temporary`); a single upload's session is mirrored already.
    """
    if not _google_on():
        return 0
    job = jobstore.internal(job_id, uid)
    if not job or job.get("done") or job.get("phase") != _AWAITING_NOTES:
        return 0
    temporary = job.get("kind") != "pipeline"
    current = job.get("google") or {}
    started = 0
    for row in job.get("pending_items") or []:
        photos = row.get("photos") or []
        if not photos:
            continue
        key = str(row.get("key", row.get("gi")))
        entry = current.get(key) or {}
        same_photo = entry.get("photo") == photos[0]
        if same_photo and entry.get("status") in ("done", "failed"):
            continue
        if same_photo and entry.get("status") == "pending" and not restart:
            continue
        if _ask_google_for_item(job_id, key, photos[0],
                                hint=str(entry.get("hint") or ""),
                                asks=int(entry.get("asks") or 0),
                                temporary=temporary):
            started += 1
    if started:
        log.info("job %s: asking Google about %d item(s)", job_id, started)
    return started


def _approved_lookups(job: dict) -> dict[int, dict]:
    """{group index: the Google answer its card showed}, off a paused job.

    Only answers for the photo each item still leads with — anything else is
    about a photo that has since been removed — and stripped of the card's
    bookkeeping. A failed lookup is carried too, so the draft knows it was
    tried; _google_for_draft asks again rather than drafting from it.
    """
    google = job.get("google") or {}
    if not google:
        return {}
    if job.get("kind") == "pipeline":
        sid = str(job.get("_session_id") or "")
        names = storage.list_optimized(sid) if sid else []
        firsts = {0: (f"/media/{sid}/optimized/{names[0]}" if names else "", 0)}
    else:
        staging = str(job.get("_staging_id") or "")
        names = [n for n in (job.get("_names") or []) if isinstance(n, str)]
        firsts = {}
        for gi, group in enumerate(job.get("_groups") or []):
            idx = [i for i in (group.get("indices") or []) if 0 <= i < len(names)]
            firsts[gi] = (f"/media/{staging}/optimized/{names[idx[0]]}"
                          if idx else "", group.get("key", gi))
    out: dict[int, dict] = {}
    for gi, (photo, key) in firsts.items():
        entry = google.get(str(key))
        if not isinstance(entry, dict) or not photo:
            continue
        if entry.get("photo") != photo or entry.get("status") not in ("done", "failed"):
            continue
        out[gi] = {k: v for k, v in entry.items() if k not in _LOOKUP_BOOKKEEPING}
    return out


def _lookups_kwarg(lookups: dict) -> dict:
    """`lookups=` for _run_bulk_job, only when there are any — a batch on a
    server without Google starts its drafting run exactly as it always has."""
    return {"lookups": lookups} if lookups else {}


def _prices_kwarg(prices: dict) -> dict:
    """`item_prices=` for _run_bulk_job, only when the seller typed any — a
    batch whose prices were all left alone starts exactly as it always has."""
    return {"item_prices": prices} if prices else {}


@app.post("/api/bulk/notes/{job_id}/google")
def ask_google_again(job_id: str, req: PendingLookupRequest,
                     request: Request) -> dict:
    """The review step's "Submit Changes": ask Google about one item again,
    with what the seller typed.

    The seller has read Google's answer for this item and it is wrong, or not
    specific enough — "it's the 2.5 qt one", "these are the 1990s reissue".
    Their line goes to Google WITH the photo, so the answer that comes back is
    Google's reading of the item they described, priced as that item, and it
    is that answer they then approve. The line is also the item's note for
    the draft, exactly as it was before this step learned to ask Google.

    Answers at once, with the card in "asking Google"; the result arrives on
    the job's status like every other lookup. Nothing is charged for it.
    """
    uid = deps.uid(request)
    seen = jobstore.internal(job_id, uid)
    if seen is None:
        raise HTTPException(404, "Unknown job.")
    if seen.get("done") or seen.get("phase") != _AWAITING_NOTES:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    if not _google_on():
        raise HTTPException(
            400, "Image search isn't set up on this server — approve "
                 "the item and your note goes to the AI with the photos.")
    deps.ai_gate(request, "search")
    photo = (req.photo or "").strip()
    row = next((r for r in seen.get("pending_items") or []
                if r.get("gi") == req.gi), None)
    if row is None or photo not in (row.get("photos") or []):
        raise _pending_photo_gone()
    key = str(row.get("key", row.get("gi")))
    entry = (seen.get("google") or {}).get(key) or {}
    asks = int(entry.get("asks") or 0)
    if asks >= GOOGLE_ASKS_PER_ITEM:
        raise HTTPException(
            429, "That's as many times as one item can be looked up. "
                 "Approve it, and fix anything left in the listing editor.")
    first = (row.get("photos") or [photo])[0]
    pending = _ask_google_for_item(
        job_id, key, first, hint=listing_prompt.clean_item_notes(req.notes),
        asks=asks + 1, temporary=seen.get("kind") != "pipeline")
    if pending is None:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    log.info("job %s: seller asked Google again about item %s (ask %d)",
             job_id, key, asks + 1)
    return {"ok": True, "google": {key: pending}}


@app.post("/api/bulk/notes/{job_id}")
def bulk_notes(job_id: str, req: ItemNotesRequest, request: Request) -> dict:
    """Answer the guidance step, and let the job get on with it.

    The job is paused at _AWAITING_NOTES with no worker of its own -- the
    photos are optimized, a batch is split, and nothing has been drafted or
    charged for a draft. This takes what the seller typed (one line per item,
    every one of them optional) and starts the run that drafts.

    Serves both flows, because from here they differ only in what the answer
    is saved to. A single upload has one item and one session, so the line
    goes on that session and the identify chain starts. A batch has the pile
    still on the volume and its grouping written down, so this is the exact
    hand-off a restart already does (see _drafting_plan): the continuation run
    copies each item's photos out of the pile, saves that item's line beside
    them, and drafts from the first group on.

    Every box left blank is the same request as pressing Skip, and lands on
    the same drafts a run without the step at all would have produced.
    """
    uid = deps.uid(request)
    seen = jobstore.internal(job_id, uid)
    if seen is None:
        raise HTTPException(404, "Unknown job.")
    # The AI gate: this answer starts the drafting. A batch's items are
    # counted here, a draft each; a single upload's one item was counted when
    # it was uploaded, so it is checked again but not counted twice.
    deps.ai_gate(request, "draft",
                 0 if seen.get("kind") == "pipeline"
                 else len(seen.get("_groups") or [{}]))
    # The seller's text, per item, scrubbed and clamped before it goes near a
    # prompt or the volume. An index this job has no item for is dropped: the
    # client builds its boxes from `pending_items`, so anything else is a
    # stale tab, and guessing which item it meant is worse than ignoring it.
    total = len(seen.get("_groups") or [{}])
    cleaned: dict[int, str] = {}
    for key, value in (req.notes or {}).items():
        try:
            gi = int(key)
        except (TypeError, ValueError):
            continue
        text = listing_prompt.clean_item_notes(value)
        if text and 0 <= gi < total:
            cleaned[gi] = text
    # The prices typed on the rows, the same way: an item this job has none
    # for is dropped, and so is anything that is not a price — none, a
    # negative, a slip of the keyboard past _SELLER_PRICE_MAX.
    prices: dict[int, float] = {}
    for key, value in (req.prices or {}).items():
        try:
            gi, price = int(key), round(float(value), 2)
        except (TypeError, ValueError):
            continue
        if 0 <= gi < total and 0 < price <= _SELLER_PRICE_MAX:
            prices[gi] = price
    pipeline = seen.get("kind") == "pipeline"

    # Take the job out of the pause, and only then start anything. Read and
    # write happen under one lock (jobstore.claim) because check-then-act is a
    # race that costs real money here: two answers arriving together — a
    # double tap, a retry beside the original — would both start a drafting
    # run over the same pile and charge for every item twice.
    #
    # It also settles the harmless cases in one place: a tab left open on a
    # batch that has finished, an answer that crossed with a Stop. Nothing the
    # seller did wrong, and "too late" is the honest answer to all of them.
    job = jobstore.claim(
        job_id, _AWAITING_NOTES, uid,
        phase=_DRAFTING_PHASE, pending_items=None,
        **({"beat": time.time()} if pipeline
           # Mirrored so a deploy between here and the last item still drafts
           # with what the seller typed; string keys, because JSON has no
           # other kind.
           else {"_item_notes": {str(gi): t for gi, t in cleaned.items()},
                 "_item_prices": {str(gi): p for gi, p in prices.items()}}))
    if job is None:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")

    if pipeline:
        # One item, one session. The up-front identify charge is still held on
        # the job; hand its receipt to the chain so a failure refunds it the
        # way it always has (tokens.receipts carries exactly the fields
        # tokens.refund reads).
        session_id = str(job.get("_session_id") or "")
        if not session_id or not storage.list_optimized(session_id):
            raise _photos_gone(
                job_id, "upload them again",
                "Those photos are no longer on the server — they were "
                "cleared while this waited for your notes. Please upload "
                "them again.")
        storage.save_item_notes(session_id, cleaned.get(0, ""))
        storage.save_item_price(session_id, prices.get(0))
        # The Google answer the seller just approved, beside the note, so the
        # chain drafts from it rather than asking Google again.
        approved = _approved_lookups(job)
        if 0 in approved:
            storage.save_lookup(session_id, approved[0])
        receipts = job.get("_refunds") or []
        threading.Thread(
            target=_run_identify_job,
            args=(job_id, session_id, uid, receipts[0] if receipts else None),
            daemon=True,
        ).start()
        log.info("pipeline %s: notes in (%d char(s)); drafting",
                 job_id, len(cleaned.get(0, "")))
        return {"ok": True, "items": 1}

    staging_id = str(job.get("_staging_id") or "")
    plan = _drafting_plan(job, staging_id) if staging_id else None
    if plan is None:
        # The pile went away while the seller was deciding — swept, or a
        # volume that did not come back. Nothing left to draft from, and no AI
        # was ever charged for this batch, so it ends here rather than
        # pretending.
        raise _photos_gone(
            job_id, "run it again",
            "This batch's photos are no longer on the server — they were "
            "cleared while it waited for your notes. Please run the batch "
            "again.")
    threading.Thread(
        target=_run_bulk_job,
        args=(job_id, staging_id, bool(job.get("_strip_bg")), uid),
        # resumed: the background-removal tokens were taken by the run that
        # optimized the pile, and must not be taken again here.
        kwargs={"resumed": True, "resume_from": plan, "item_notes": cleaned,
                **_prices_kwarg(prices),
                **_lookups_kwarg(_approved_lookups(job))},
        daemon=True,
    ).start()
    log.info("bulk %s: notes in for %d of %d item(s); drafting",
             job_id, len(cleaned), len(plan["groups"]))
    return {"ok": True, "items": len(plan["groups"])}


# What the guidance step will not let the seller delete their way past. An
# item with no photos is not an item -- the drafting run would copy an empty
# directory into its session and charge for an identify with nothing to look
# at -- so the last one stays, and the client greys its button out for the
# same reason rather than discovering this.
_MIN_ITEM_PHOTOS = 1


def _pending_photo_gone() -> HTTPException:
    """The photo named is not one of that item's. A stale tab, a double tap
    that crossed, or a delete the seller already made from somewhere else —
    all of them mean the same thing to the client, which is that its row is
    out of date and the next poll will say so."""
    return HTTPException(409, "That photo isn't part of this item any more — "
                              "reload to see what's left.")


@app.post("/api/bulk/notes/{job_id}/delete-photo")
def delete_pending_photo(job_id: str, req: PendingPhotoRequest,
                         request: Request) -> dict:
    """Take one photo off one item, while the job is still asking about it.

    The guidance step is where a seller sees the photos the AI is about to
    read, as the AI has them: optimized, grouped, and not yet drafted from.
    It is therefore the one moment a bad shot — the blurred one, the one of
    the floor, the receipt that got swept up with the pile — can be dropped
    for nothing. Afterwards it costs a draft that had to look at it and an
    edit to undo.

    The job stays PAUSED (jobstore.revise, not claim): this changes what the
    question is about, it does not answer it. And it is checked against the
    item's own photos rather than trusted as a path, so the only thing a
    caller can delete is a photo they were just shown.

    Both flows, like the answer itself, and they differ in what "off this
    item" means:

      * a batch is a pile split into groups, so the photo leaves the pile —
        out of `_names` and out of the group that held it, with every later
        index renumbered so the two stay in step. Nothing has been drafted
        yet, so the grouping is the only thing those indices are read by.
      * a single upload has no grouping at all: the item IS the session's
        optimized directory, which the identify chain re-reads from disk
        (including months later, on a "Start over"). So the file goes, the
        same way the editor's own delete takes one off a saved listing.
    """
    uid = deps.uid(request)
    seen = jobstore.internal(job_id, uid)
    if seen is None:
        raise HTTPException(404, "Unknown job.")
    if seen.get("done") or seen.get("phase") != _AWAITING_NOTES:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    # Google is asked again about the item it changes: the AI gate.
    deps.ai_gate(request, "search")
    rev = seen.get("_rev")
    photo = (req.photo or "").strip()

    if seen.get("kind") == "pipeline":
        session_id = str(seen.get("_session_id") or "")
        names = storage.list_optimized(session_id) if session_id else []
        if not names:
            raise _photos_gone(
                job_id, "upload them again",
                "Those photos are no longer on the server — they were "
                "cleared while this waited for your notes. Please upload "
                "them again.")
        urls = [f"/media/{session_id}/optimized/{n}" for n in names]
        if req.gi != 0 or photo not in urls:
            raise _pending_photo_gone()
        if len(names) <= _MIN_ITEM_PHOTOS:
            raise HTTPException(
                400, "Keep at least one photo — the AI has nothing to write "
                     "from otherwise.")
        # The FILE first here, and the job's copy of the question after it.
        # The identify chain reads the directory, not the status, so a job
        # that has been told the photo is gone while the file is still there
        # would draft from the photo the seller just deleted. The other order
        # can only leave a file nothing points at.
        name = names[urls.index(photo)]
        _drop_optimized_image(session_id, name, uid)
        left = storage.list_optimized(session_id)
        pending = _pending_items(
            session_id, left, [{"name": "", "indices": list(range(len(left)))}])
        job = jobstore.revise(job_id, _AWAITING_NOTES, uid, expect_rev=rev,
                              pending_items=pending, total_photos=len(left))
        if job is None:
            # The photo IS deleted — it went first, on purpose — and the job
            # moved on while this ran. Saying so is the honest answer: the
            # draft it is making no longer has that photo in it either.
            raise HTTPException(
                409, "That photo is gone, but this job had already moved on — "
                     "reload to see where it got to.")
        log.info("pipeline %s: seller dropped a photo at the question "
                 "(%d left)", job_id, len(left))
        # The photo Google was shown may be the one that went.
        _start_google_lookups(job_id, uid)
        return {"ok": True, "pending_items": pending}

    staging = str(seen.get("_staging_id") or "")
    names = [n for n in (seen.get("_names") or []) if isinstance(n, str)]
    groups = [g for g in (seen.get("_groups") or [])
              if isinstance(g, dict) and isinstance(g.get("indices"), list)]
    if not staging or not names or not groups:
        raise _photos_gone(
            job_id, "run it again",
            "This batch's photos are no longer on the server — they were "
            "cleared while it waited for your notes. Please run the batch "
            "again.")
    if not 0 <= req.gi < len(groups):
        raise _pending_photo_gone()
    mine = [i for i in groups[req.gi]["indices"] if 0 <= i < len(names)]
    urls = {f"/media/{staging}/optimized/{names[i]}": i for i in mine}
    idx = urls.get(photo)
    if idx is None:
        raise _pending_photo_gone()
    # Out of the pile and out of the grouping in one move. Renumbering is what
    # keeps `_names` and `_groups` describing the same pile, and it is only
    # safe because nothing has been drafted: at this phase the indices are
    # read by the grouping alone (see _drafting_plan), never by a finished
    # item pointing back at one.
    kept = [i for i in range(len(names)) if i != idx]
    moved = {old: new for new, old in enumerate(kept)}
    left = [names[i] for i in kept]
    regrouped = [{**g, "indices": [moved[i] for i in g.get("indices") or []
                                   if i in moved]}
                 for g in groups]
    # Checked over EVERY item, not just the one the seller tapped. The
    # grouping is the model's, and nothing stops it from putting one photo
    # under two items — in which case dropping it from the one with three
    # shots would empty the one it was the only shot of, and that item would
    # be drafted from an empty directory. Rare, and silent if it happened.
    if any(len(g["indices"]) < _MIN_ITEM_PHOTOS for g in regrouped):
        raise HTTPException(
            400, "Keep at least one photo — an item with none can't be "
                 "drafted at all.")
    pending = _pending_items(staging, left, regrouped)
    job = jobstore.revise(job_id, _AWAITING_NOTES, uid, expect_rev=rev,
                          _names=left, _groups=regrouped,
                          pending_items=pending, total_photos=len(left))
    if job is None:
        # Nothing has been touched: the pile is still whole and the batch is
        # drafting from it, or another delete landed first and this one was
        # written against the list it changed.
        raise HTTPException(
            409, "This batch moved on while that was sent — reload to see "
                 "what it's working from.")
    # Now that no plan points at it. Best-effort and never fatal: the photo is
    # already off the item either way, and a pile that keeps one orphaned file
    # until the batch ends is a tidiness problem, not the seller's. The pile
    # is never mirrored to R2 (only the per-item sessions the drafting run
    # copies into are), so the local file is the whole of it.
    #
    # optimized_path, not optimized_dir: the latter ensures the session, and a
    # delete must not re-create the tree an orphan sweep has just taken away.
    stray = storage.optimized_path(staging) / names[idx]
    try:
        if stray.is_file():
            stray.unlink()
    except OSError as exc:
        log.info("bulk %s: couldn't drop %s from the pile: %s",
                 job_id, names[idx], exc)
    log.info("bulk %s: seller dropped a photo from item %d (%d left on it, "
             "%d in the pile)", job_id, req.gi,
             len(regrouped[req.gi]["indices"]), len(left))
    # The photo Google was shown may be the one that went.
    _start_google_lookups(job_id, uid)
    return {"ok": True, "pending_items": pending}


@app.post("/api/bulk/notes/{job_id}/delete-item")
def delete_pending_item(job_id: str, req: PendingItemRequest,
                        request: Request) -> dict:
    """Take a whole item out of a batch, while the batch is still asking.

    The photo delete's bigger sibling, for the same moment and the same
    reason: the pile is sorted and nothing has been drafted, so the thing the
    seller decided not to sell after all — or the stray group the model made
    out of three shots of the tablecloth — costs nothing to drop here, and a
    draft, a charge and a delete to drop anywhere later.

    Same rules as the photo delete: the job stays PAUSED (revise, not claim),
    and the item is checked against its own photos rather than trusted as an
    index, so a tap from a tab that has not seen the last removal is refused
    instead of taking out whichever item slid into that slot.

    Batches only. A single upload has one item, and removing it is not an
    edit to the question — it is walking away, which the uploader already
    offers. The last item of a batch stays for the same reason; stopping the
    batch is the honest way to drop that one.

    The photos go with the item — out of `_names`, with every index
    renumbered — except one the model also put under another item, which
    that item still needs.
    """
    uid = deps.uid(request)
    seen = jobstore.internal(job_id, uid)
    if seen is None:
        raise HTTPException(404, "Unknown job.")
    if seen.get("done") or seen.get("phase") != _AWAITING_NOTES:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    if seen.get("kind") == "pipeline":
        raise HTTPException(
            400, "A single upload is one item — start over instead of "
                 "removing it.")
    rev = seen.get("_rev")
    photo = (req.photo or "").strip()

    staging = str(seen.get("_staging_id") or "")
    names = [n for n in (seen.get("_names") or []) if isinstance(n, str)]
    groups = [g for g in (seen.get("_groups") or [])
              if isinstance(g, dict) and isinstance(g.get("indices"), list)]
    if not staging or not names or not groups:
        raise _photos_gone(
            job_id, "run it again",
            "This batch's photos are no longer on the server — they were "
            "cleared while it waited for your notes. Please run the batch "
            "again.")
    if not 0 <= req.gi < len(groups):
        raise _pending_item_gone()
    mine = [i for i in groups[req.gi]["indices"] if 0 <= i < len(names)]
    if photo not in {f"/media/{staging}/optimized/{names[i]}" for i in mine}:
        raise _pending_item_gone()
    if len(groups) <= 1:
        raise HTTPException(
            400, "That's the only item left — stop the batch instead.")

    # Stamped with their key on the way through: until the first removal an
    # item's key IS its slot (see _pending_items), and this is the call that
    # makes the two differ.
    others = [{**g, "key": g.get("key", gi)}
              for gi, g in enumerate(groups) if gi != req.gi]
    still_used = {i for g in others for i in g.get("indices") or []}
    dropped = [i for i in mine if i not in still_used]
    gone = set(dropped)
    kept = [i for i in range(len(names)) if i not in gone]
    moved = {old: new for new, old in enumerate(kept)}
    left = [names[i] for i in kept]
    regrouped = [{**g, "indices": [moved[i] for i in g.get("indices") or []
                                   if i in moved]}
                 for g in others]
    pending = _pending_items(staging, left, regrouped)
    job = jobstore.revise(job_id, _AWAITING_NOTES, uid, expect_rev=rev,
                          _names=left, _groups=regrouped,
                          pending_items=pending, total_photos=len(left),
                          total_items=len(regrouped))
    if job is None:
        raise HTTPException(
            409, "This batch moved on while that was sent — reload to see "
                 "what it's working from.")
    # Now that no plan points at them; best-effort, as for a single photo.
    pile = storage.optimized_path(staging)
    for i in dropped:
        try:
            if (pile / names[i]).is_file():
                (pile / names[i]).unlink()
        except OSError as exc:
            log.info("bulk %s: couldn't drop %s from the pile: %s",
                     job_id, names[i], exc)
    log.info("bulk %s: seller removed item %d (%d photo(s)); %d item(s), "
             "%d photo(s) left", job_id, req.gi, len(dropped),
             len(regrouped), len(left))
    return {"ok": True, "pending_items": pending}


def _pending_item_gone() -> HTTPException:
    """The item named is not where the client thinks it is — see
    PendingItemRequest. Same meaning as _pending_photo_gone."""
    return HTTPException(409, "That item has changed since you saw it — "
                              "reload to see what's left.")


@app.post("/api/bulk/notes/{job_id}/merge-items")
def merge_pending_items(job_id: str, req: PendingMergeRequest,
                        request: Request) -> dict:
    """Fold two or more items of a batch into one, while the batch is still
    asking about them.

    The grouping is the model's guess, and the guess it keeps getting wrong
    is the split: one bell shot from seven angles comes back as three items,
    an overview and its close-up as two. The merge pass exists to catch that
    and does not always. The seller, looking at the sorted pile with nothing
    drafted yet, can see it at a glance -- and here the fix is free, where
    after drafting it is three drafts paid for, a merge dialog and two
    deletes.

    Same rules as the item delete: the job stays PAUSED (revise, not claim),
    batches only, and every item is checked against its own photos rather
    than trusted as a slot, so a tap from a tab that has not seen the last
    change is refused instead of folding together whatever slid into those
    slots.

    The merged item keeps the earliest slot and its key, so it stays where it
    was in the queue and whatever the seller typed under it stays with it. It
    takes every photo of the items folded in, once each and in pile order --
    which puts the overview first -- and the name the model's own merges give
    (claude_ai.merged_group_name). The pile itself is untouched: no photo
    leaves it, only the grouping that reads it changes.
    """
    uid = deps.uid(request)
    seen = jobstore.internal(job_id, uid)
    if seen is None:
        raise HTTPException(404, "Unknown job.")
    if seen.get("done") or seen.get("phase") != _AWAITING_NOTES:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    if seen.get("kind") == "pipeline":
        raise HTTPException(
            400, "A single upload is already one item — there's nothing to "
                 "merge it with.")
    # Google is asked again about the merged item: the AI gate.
    deps.ai_gate(request, "search")
    rev = seen.get("_rev")

    staging = str(seen.get("_staging_id") or "")
    names = [n for n in (seen.get("_names") or []) if isinstance(n, str)]
    groups = [g for g in (seen.get("_groups") or [])
              if isinstance(g, dict) and isinstance(g.get("indices"), list)]
    if not staging or not names or not groups:
        raise _photos_gone(
            job_id, "run it again",
            "This batch's photos are no longer on the server — they were "
            "cleared while it waited for your notes. Please run the batch "
            "again.")
    picked: list[int] = []
    for it in req.items:
        if not 0 <= it.gi < len(groups):
            raise _pending_item_gone()
        mine = [i for i in groups[it.gi]["indices"] if 0 <= i < len(names)]
        photo = (it.photo or "").strip()
        if photo not in {f"/media/{staging}/optimized/{names[i]}" for i in mine}:
            raise _pending_item_gone()
        if it.gi not in picked:
            picked.append(it.gi)
    if len(picked) < 2:
        raise HTTPException(400, "Pick at least two items to merge.")
    picked.sort()

    # Stamped with their key on the way through, as for a removal: until the
    # first edit an item's key IS its slot, and this renumbers every slot
    # after the first one it folds in.
    stamped = [{**g, "key": g.get("key", gi)} for gi, g in enumerate(groups)]
    into = picked[0]
    folded = [stamped[gi] for gi in picked]
    combined = sorted({i for g in folded for i in g["indices"]
                       if 0 <= i < len(names)})
    merged = {**stamped[into], "indices": combined,
              "name": claude_ai.merged_group_name(folded)}
    absorbed = set(picked[1:])
    regrouped = [merged if gi == into else g
                 for gi, g in enumerate(stamped) if gi not in absorbed]
    pending = _pending_items(staging, names, regrouped)
    job = jobstore.revise(job_id, _AWAITING_NOTES, uid, expect_rev=rev,
                          _groups=regrouped, pending_items=pending,
                          total_items=len(regrouped))
    if job is None:
        raise HTTPException(
            409, "This batch moved on while that was sent — reload to see "
                 "what it's working from.")
    log.info("bulk %s: seller merged items %s into one (%d photo(s)); %d "
             "item(s) left", job_id, picked, len(combined), len(regrouped))
    # The merged item may now lead with a photo Google has not seen.
    _start_google_lookups(job_id, uid)
    return {"ok": True, "pending_items": pending, "merged": into}


# The seller said "sort it" to a pile the uploader took as one item, and the
# sort found one item. The question goes back up with this beside it, so the
# seller knows the pile is still one listing rather than wondering what the
# button did -- and knows the one thing that changes the answer.
_STILL_ONE_ITEM = (
    "The AI still sees one item in these photos. If there is more than one, "
    "say what they are in the box and try again — e.g. “a blue polo, a "
    "champagne bottle”.")


@app.post("/api/bulk/notes/{job_id}/split")
def split_pending_upload(job_id: str, req: PendingSplitRequest,
                         request: Request) -> dict:
    """Sort a single upload into items, while it is still asking about them.

    The way back from the toggle the seller did not tick. A pile of two items
    uploaded with bulk mode off reaches the guidance step as ONE item with
    every photo under it, and until now the only way out was to write the
    listing and split it afterwards: one draft paid for, a split, and two
    more drafts. Here nothing has been drafted or charged for a draft, so the
    pile can still become the batch it should have been.

    It becomes exactly that. The grouping pass a batch runs (see _group_pile)
    sorts the session's optimized photos into items, with `notes` -- what the
    seller typed under the one item, read as the inventory of the pile -- and
    the job turns into a paused batch: the session is its staging pile, the
    groups are its plan, and from here the batch screen's own tools apply
    (merge two cards, drop one, the answer that drafts them all). The AI
    charge the upload took up front is given back, because a batch charges
    per item as each one is drafted.

    The sort runs on a thread the client polls, the same as every other pass
    (phase "grouping"; the question comes back as "awaiting_notes"). A sort
    that finds one item, or fails, puts the single-item question back as it
    was with `split_error` beside it: the seller has lost nothing, and is told
    why nothing changed.
    """
    uid = deps.uid(request)
    seen = jobstore.internal(job_id, uid)
    if seen is None:
        raise HTTPException(404, "Unknown job.")
    if seen.get("done") or seen.get("phase") != _AWAITING_NOTES:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    if seen.get("kind") != "pipeline":
        raise HTTPException(
            400, "These photos are already sorted into items — tick Same item "
                 "to merge two, or remove one.")
    # The pile is sorted by AI again: the AI gate.
    deps.ai_gate(request, "group")
    session_id = str(seen.get("_session_id") or "")
    names = storage.list_optimized(session_id) if session_id else []
    if not names:
        raise _photos_gone(
            job_id, "upload them again",
            "Those photos are no longer on the server — they were cleared "
            "while this waited for your notes. Please upload them again.")
    if len(names) < 2:
        raise HTTPException(
            400, "One photo can only be one item — add the other item's "
                 "photos to sort them into separate listings.")
    hint = listing_prompt.clean_seller_notes(req.notes)

    # Out of the pause and into the sort under one lock, for the reason
    # bulk_notes gives: two taps arriving together must not both run it.
    job = jobstore.claim(
        job_id, _AWAITING_NOTES, uid,
        phase="grouping", pending_items=None, current=0,
        total_photos=len(names), split_error=None, beat=time.time())
    if job is None:
        raise HTTPException(
            409, "This job isn't waiting for notes — it has already moved on. "
                 "Reload to see where it got to.")
    threading.Thread(
        target=_run_split_job,
        args=(job_id, session_id, uid, hint, job.get("_refunds") or []),
        daemon=True,
    ).start()
    log.info("pipeline %s: seller asked for the pile to be sorted into items "
             "(%d photo(s))", job_id, len(names))
    return {"ok": True, "job_id": job_id}


def _run_split_job(job_id: str, session_id: str, uid: Optional[str],
                   hint: str, receipts: list) -> None:
    """Worker for split_pending_upload: sort the session's photos, and either
    turn the job into a paused batch or put the single-item question back.

    `receipts` is the identify charge the upload took up front. It is given
    back only once the pile has really become a batch -- a batch charges per
    item -- and never on the way back to the single question, which still
    spends it on the one draft when the seller answers (see bulk_notes).
    """
    names = storage.list_optimized(session_id)
    single = _pending_items(
        session_id, names, [{"name": "", "indices": list(range(len(names)))}])

    def back_to_one(why: str) -> None:
        # The question as it was, with why nothing changed beside it. A
        # revise/claim is not needed: this worker is the only thing that
        # touches a job in "grouping".
        _bulk_set(job_id, phase=_AWAITING_NOTES, pending_items=single,
                  split_error=why, kind="pipeline", beat=time.time())
        _start_google_lookups(job_id, uid)

    if not names:
        back_to_one("Those photos are no longer on the server.")
        return
    # The pile's own notes from the uploader, and the line typed under the
    # item here, read together as the inventory of the pile. Saved back to
    # the session, which is the staging pile from here on, so every item
    # drafted out of it inherits both (see _bulk_item_session).
    pile = storage.load_notes(session_id)
    notes = ", ".join(p for p in (pile, hint) if p)
    try:
        readable, groups = _group_pile(
            job_id, storage.optimized_dir(session_id), names, notes)
    except Exception as exc:  # noqa: BLE001 - the question must come back
        reference = deps.support_reference()
        log.warning("pipeline %s: couldn't sort the pile [%s]: %s",
                    job_id, reference, exc)
        back_to_one("Couldn't sort these photos just now — "
                    + (claude_ai.ai_error_message(exc)[1]
                       if claude_ai.is_ai_error(exc)
                       else _try_again("sort these photos", reference)))
        return
    if not readable:
        back_to_one("None of these photos could be read.")
        return
    if len(groups) < 2:
        back_to_one(_STILL_ONE_ITEM)
        return
    if hint:
        storage.save_notes(session_id, notes)
    # A batch now: the up-front charge goes back, and each item is charged
    # for as it is drafted. The refund lands before the record changes, so a
    # process that dies between the two leaves a pipeline record whose boot
    # settlement refunds the same receipts -- which the ledger rejects as
    # already paid rather than paying twice (see tokens.refund_all).
    tokens.refund_all(receipts)
    _bulk_set(job_id,
              # kind is absent on photo batches; None reads the same way
              # everywhere a batch is told apart from a pipeline job.
              kind=None, phase=_AWAITING_NOTES, split_error=None,
              pending_items=_pending_items(session_id, readable, groups),
              total_items=len(groups), total_photos=len(readable), current=0,
              items=[], remove_bg=False, beat=time.time(),
              _staging_id=session_id, _strip_bg=False, _resumes=0,
              _names=readable, _groups=groups, _done=[], _inflight=[],
              _refunds=[])
    log.info("pipeline %s: sorted %d photo(s) into %d item(s); now a batch "
             "waiting on the seller's notes", job_id, len(readable),
             len(groups))
    # One question became several: each new item gets its own answer (the
    # first keeps the one it had, when it still leads with the same photo).
    _start_google_lookups(job_id, uid)


@app.get("/api/bulk/status/{job_id}/brief")
def bulk_status_brief(job_id: str, request: Request) -> Response:
    """Just "is this batch finished?" — the same status without the drafted
    items. The app shell watches a running batch from every screen so its
    "a bulk batch is processing" banner stops the moment the batch ends; the
    full body is ~1MB and is for the queue screen that actually renders it."""
    body = jobstore.brief_json(job_id, deps.uid(request))
    if body is None:
        raise HTTPException(404, "Unknown bulk job.")
    return Response(content=body, media_type="application/json")


def _show_auto_promote(listing: Listing, auto: bool,
                       rate: Optional[float]) -> None:
    """Carry the account's Promote default onto a fresh draft, so its card
    shows what will actually happen at publish rather than an unchecked box
    that promotes anyway -- and the rate it will run at, so the card shows the
    number the seller typed rather than a blank that bills at it anyway.

    One helper for both draft chains: only the bulk one used to do this, so
    every single upload, Start over and split showed Promote off on a draft
    that publish then promoted."""
    listing.promote = listing.promote or auto
    if auto and not listing.ad_rate_percent and rate:
        listing.ad_rate_percent = rate


def _run_identify_job(job_id: str, session_id: str, uid: Optional[str],
                      spent: Optional[dict] = None,
                      carry: Optional[dict] = None) -> None:
    """Background worker for a single-item identify. Claude vision over several
    photos can take long enough that a synchronous request outlives the
    proxy/browser timeout ('server taking too long'); running it as a job the
    client polls avoids that entirely and still saves the draft when done.
    `spent` is the token charge taken by the endpoint — refunded on failure."""
    try:
        opt_dir = storage.optimized_dir(session_id)
        names = storage.list_optimized(session_id)
        if not names:
            # No AI ran, so the up-front charge goes back. This fires when the
            # session's photos disappear between the endpoint's check and this
            # thread's read — a concurrent delete of the last photo, or the
            # reclaim pass offloading the local copies — and it billed a full
            # draft for an error message.
            tokens.refund(spent)
            _bulk_set(job_id, done=True, error="No optimized images found for this session.")
            return
        def _beat(phase: str) -> None:
            # Stage heartbeats: the client resets its poll deadline whenever
            # the phase advances, so a legitimately long chain isn't declared
            # dead at a fixed wall-clock cutoff.
            _bulk_set(job_id, phase=phase, beat=time.time())

        prefs = _load_prefs(uid)  # once — strategy and defaults both read it
        # The seller's hints were saved with the session -- the pile's at
        # upload time, this item's at the guidance step -- so they are read
        # here rather than passed in: this worker also runs "Start over",
        # which re-drafts months later with no request to carry them, and a
        # re-run that has forgotten what the seller told it makes exactly the
        # mistake they typed the note to prevent.
        item_notes = storage.load_item_notes(session_id)
        # Google first, for the same reason and from the same place: the
        # answer the seller approved at the guidance step is saved with the
        # session, and only a missing or stale one is asked for again.
        _beat("google")
        google = _google_for_draft(session_id, [opt_dir / n for n in names],
                                   item_notes)
        _beat("identifying")
        result = claude_ai.identify([opt_dir / n for n in names], names,
                                    strategy=_pricing_strategy(uid, prefs),
                                    notes=storage.load_notes(session_id),
                                    item_notes=item_notes,
                                    **_lookup_kwarg(google))
        # Onto the draft itself, not only the job's answer: the editor reads
        # the job, the cards read the record (see Listing.ai_confidence).
        result.listing.ai_confidence = result.confidence
        _apply_listing_defaults(result.listing, uid, prefs)
        _show_auto_promote(result.listing, *_auto_promote_settings(uid))
        barcodes.apply_to_listing(result.listing, result.identifiers)
        # The card pass (a trading card: which one, and its certificate).
        # Before the category, so the resolver reads the card's own title.
        _card_pass(result.listing, [opt_dir / n for n in names], names,
                   session_id, observations=result.raw_observations,
                   identifiers=result.identifiers, progress=_beat)
        _beat("category")
        _resolve_category(result.listing)
        _assign_store_category(result.listing, uid)
        # The seller's own settings a caller asked to keep (split: the
        # shipping, store shelf and promotion the listing had). Applied after
        # the account defaults and the store-category pick above, which are
        # exactly what used to overwrite them.
        for key, value in (carry or {}).items():
            if key in Listing.model_fields:
                setattr(result.listing, key, value)
        # Fill the category's item specifics (and hunt the maker) so the draft
        # is SEO-ready, in one consolidated call.
        added = _enrich_listing(result.listing, [opt_dir / n for n in names],
                                tags=result.tags, progress=_beat)
        # Tell the editor whether the server-side fill actually FILLED
        # anything, so its own autofill effect doesn't re-run (and re-charge)
        # work that is already done — and does run when the pass came back
        # empty. This was `added is not None`, which reported an empty pass as
        # filled and stood the fallback down over a draft with every required
        # specific still blank.
        # See the bulk path: a note the fill answered stops being asked here,
        # rather than outliving the pass that answered it.
        _drop_answered_missing_info(result.listing)
        _beat("artwork")
        _lookup_artwork(result.listing, [opt_dir / n for n in names],
                        session_id, result.raw_observations, tags=result.tags,
                        uid=uid or "", google=google)
        # Whether or not Google answered: gated to the drafts that need it,
        # and it only raises. Not on a card the card pass identified: that
        # pass is this lookup, made from the card's number and certificate.
        if not card_service.handles(result.listing):
            _beat("research")
            _research_draft(result.listing, [opt_dir / n for n in names],
                            result.raw_observations, result.confidence)
        # Research may have replaced a hedged title with the real one; if the
        # first attempt left this draft without a category NUMBER, the better
        # title gets it one now.
        _resolve_category_after_research(result.listing)
        # A card's eBay condition (Graded or Ungraded, with the descriptors
        # this category requires) and its specifics under the category's own
        # aspect names -- both need the category number, which is why here.
        card_service.finish(result.listing)
        # ...and with a number at last, the specifics pass that had nothing to
        # ask eBay about gets its turn, along with Etsy's own boxes. The draft
        # that lands in the editor is FINISHED — there is no second pass for
        # the seller to find and press.
        _beat("finishing")
        # `is not None`, not `or`: the late pass answers 0 for "ran and filled
        # nothing", which is a different fact from the first pass's None for
        # "never ran" — and `0 or None` would quietly turn the first back into
        # the second.
        late = _fill_what_is_left(result.listing, [opt_dir / n for n in names],
                                  uid=uid, tags=result.tags, progress=_beat)
        if late is not None:
            added = late
        # Tell the editor whether the server-side fill actually FILLED
        # anything, so its own autofill effect doesn't re-run (and re-charge)
        # work that is already done — and does run when every pass came back
        # empty. This was `added is not None`, which reported an empty pass as
        # filled and stood the fallback down over a draft with every required
        # specific still blank.
        result.specifics_autofilled = _specifics_were_filled(added)
        # Google's range, the eBay comps, then the tag — each only raising —
        # unless the seller typed the price on the review step.
        _price_draft(result.listing, google, uid, prefs,
                     seller_price=storage.load_item_price(session_id),
                     session_id=session_id)
        # The redraft replaces the listing, so it lands only while the
        # listing is still a draft, judged on the row as it is at the write
        # rather than when the job started: a publish or a sale that landed
        # while the AI worked is newer than anything this draft knows, and
        # writing over it erased the eBay id and turned a live listing back
        # into a draft. Ends like the other failures: a sentence, and the
        # charge back.
        saved = listing_writes.write_if_status(
            session_id, result.listing.model_dump(),
            may_write=listing_writes.may_redraft, status="draft", user_id=uid,
            store=db)
        if isinstance(saved, listing_writes.StatusMoved):
            tokens.refund(spent)
            log.info("identify job %s: %s is %s now; redraft not saved",
                     job_id, session_id, saved.status)
            _bulk_set(job_id, done=True,
                      error=listing_writes.redraft_overtaken(saved.status))
            return
        if db.enabled() and not saved:
            raise errors.StorageUnavailable(
                "Couldn't save the new draft just now. Your photos are safe "
                "— try again in a moment.")
        storage.save_listing(session_id, result.listing)
        _bulk_set(job_id, done=True, phase="done", result=result.model_dump())
    except errors.StorageUnavailable as exc:
        # Same as the synchronous route: refund, and report it as what it is
        # rather than as an AI failure the seller could act on.
        tokens.refund(spent)
        log.warning("identify job %s: storage unavailable: %s", job_id, exc)
        _bulk_set(job_id, done=True, error=str(exc))
        return
    except Exception as exc:  # noqa: BLE001 - surface a clear reason to the UI
        tokens.refund(spent)
        log.warning("identify job %s failed: %s", job_id, exc)
        reason = claude_ai.ai_error_message(exc)[1]
        # The upload must never vanish: without a DB record the photos are
        # invisible in the app AND the orphan sweep deletes the session dir
        # within hours — "my shirt never saved as a draft". Save a stub draft
        # so the photos land in Drafts and Start over can retry the AI.
        try:
            names = storage.list_optimized(session_id)
            if names and not db.get_listing_best_effort(session_id):
                stub = Listing(images=names, missing_info=[
                    f"The AI couldn't identify this item ({reason}). "
                    "Your photos are safe — use Start over to retry, or fill "
                    "the listing in by hand."])
                storage.save_listing(session_id, stub)
                db.upsert_listing(session_id, stub.model_dump(),
                                  status="draft", user_id=uid)
                log.info("identify job %s: saved stub draft for session=%s",
                         job_id, session_id)
        except Exception as exc2:  # noqa: BLE001 - stub save is best-effort
            log.warning("identify job %s: couldn't save stub draft: %s",
                        job_id, exc2)
        _bulk_set(job_id, done=True, error=reason)


def _run_pipeline_job(job_id: str, session_id: str, uid: Optional[str],
                      strip_bg: bool, bg_spent: Optional[dict],
                      identify_spent: Optional[dict], bg_held=None,
                      device: bool = False) -> None:
    """Background worker for the single-listing upload pipeline: optimize the
    photos (with live per-photo progress) and then run the identify chain, as
    ONE job the client polls. The upload endpoint returns the moment the
    originals are on disk, so the seller watches real stages advance instead
    of holding a silent multi-minute request open."""
    try:
        _bulk_set(job_id, phase="optimizing", current=0, beat=time.time())
        opt_dir = storage.optimized_dir(session_id)
        opt_results = images.optimize_all(
            storage.original_dir(session_id), opt_dir, strip_bg or device,
            progress=lambda done, total: _bulk_set(
                job_id, current=done, total_photos=total, beat=time.time()),
            device=device, background=_cutout_colour(uid),
            on_result=_record_pending(session_id, uid) if device else None)
        optimized = storage.list_optimized(session_id)
        if not optimized:
            _refund_cutouts(bg_spent, bg_held)
            tokens.refund(identify_spent)
            errs = "; ".join(r["error"] for r in opt_results if r.get("error"))
            _bulk_set(job_id, done=True, error=(
                "Could not process the uploaded image(s)"
                + (f": {errs}" if errs else ". Unsupported or corrupt file format.")))
            return
        # Photos whose cutout failed (Photoroom found no item, or couldn't be
        # reached) kept their background — give those back, exactly as
        # /api/upload does.
        bg_failed = sum(1 for r in opt_results
                        if r.get("bg_error") or r.get("error"))
        if strip_bg and bg_failed:
            _refund_cutouts(bg_spent, bg_held, bg_failed)
        # The upload summary the old synchronous response carried (per-photo
        # results for the rotation/bg toasts, the photo list) rides on the job.
        _bulk_set(job_id, upload={"optimized": optimized,
                                  "optimize_results": opt_results})
        deps.in_background(objstore.upload_optimized, session_id, opt_dir,
                           optimized, what="R2 push (pipeline)")
    except OSError as exc:
        _refund_cutouts(bg_spent, bg_held)
        tokens.refund(identify_spent)
        if getattr(exc, "errno", None) == errno.ENOSPC:
            freed = reclaim_space(aggressive=True)
            log.warning("pipeline %s hit a full volume; reclaimed %.1f MB",
                        job_id, freed / 1e6)
        log.warning("pipeline %s: optimize failed: %s", job_id, exc)
        _bulk_set(job_id, done=True, error=(
            "The server ran out of photo storage — try again shortly."))
        return
    except Exception as exc:  # noqa: BLE001 - job-level failure must surface
        _refund_cutouts(bg_spent, bg_held)
        tokens.refund(identify_spent)
        reference = deps.support_reference()
        log.warning("pipeline %s: optimize failed [%s]: %s",
                    job_id, reference, exc)
        _bulk_set(job_id, done=True,
                  error=_try_again("process those photos", reference))
        return
    # Photos are ready, and nothing has been drafted yet -- so before the
    # identify chain runs, the guidance step. One item here, so one question,
    # with the optimized photos beside it: the seller sees what the AI is
    # about to read and says what it is.
    #
    # It RETURNS rather than waiting; see _AWAITING_NOTES. The up-front
    # identify charge stays held rather than being refunded: bulk_notes spends
    # it on the chain the moment the answer lands, and a restart that finds
    # this job still waiting gives it back in full (_settle_interrupted_jobs),
    # because a pipeline job is not one of the kinds a boot picks back up.
    _bulk_set(job_id, phase=_AWAITING_NOTES, beat=time.time(),
              pending_items=_pending_items(
                  session_id, optimized,
                  [{"name": "", "indices": list(range(len(optimized)))}]),
              google_enabled=_google_on())
    log.info("pipeline %s: photos ready; waiting on the seller's notes", job_id)
    _start_google_lookups(job_id, uid)


@app.post("/api/identify-async/{session_id}")
def identify_async(session_id: str, request: Request) -> dict:
    """Start a background identify; poll /api/bulk/status/{job_id} for the
    result. Same outcome as POST /api/identify, but it never holds a long
    synchronous request open, so slow vision calls can't time out the browser."""
    if not config.vision_ready():
        raise HTTPException(400, NO_VISION_BACKEND)
    deps.assert_session_owner(session_id, request)
    if not storage.list_optimized(session_id):
        raise HTTPException(404, "No optimized images found for this session.")
    # "Start over" is for drafts; the dashboard offering it only on drafts
    # was the only thing keeping it there. See identify.
    stage = (db.get_listing(session_id) or {}).get("status")
    if not listing_writes.may_redraft(stage):
        return listing_writes.not_a_draft(stage)
    deps.ai_gate(request, "draft")
    uid = deps.uid(request)
    spent = deps.charge_ai(request, "identify")  # up front: a broke caller 402s here
    return {"job_id": _start_identify_job(session_id, uid, spent)}


def _start_identify_job(session_id: str, uid: Optional[str],
                        spent: Optional[dict],
                        carry: Optional[dict] = None) -> str:
    """Register and start a background identify over a session's photos, and
    return the job id to poll. `spent` is the charge the caller already took
    for it; the job refunds it if the chain fails. `carry` is listing fields
    the new draft keeps rather than taking fresh (see _run_identify_job)."""
    job_id = storage.new_session_id()
    _register_bulk_job(job_id, {
        "id": job_id, "kind": "identify", "phase": "identifying",
        "done": False, "error": None, "result": None,
        "_refunds": tokens.receipts(spent),
    }, uid=uid)
    threading.Thread(
        target=_run_identify_job, args=(job_id, session_id, uid, spent, carry),
        daemon=True,
    ).start()
    log.info("identify job %s: started (session=%s)", job_id, session_id)
    return job_id


@app.post("/api/shelf-scan")
async def shelf_scan(request: Request, files: list[UploadFile] = File(...)) -> dict:
    """Shop Mode 'Scan a shelf': the client samples frames from a recorded
    video and posts them here; Claude flags items worth a closer look. No
    pricing, no persistence — pure triage."""
    if not config.anthropic_ready():
        raise HTTPException(400, "ANTHROPIC_API_KEY not configured.")
    if not files:
        raise HTTPException(400, "No frames provided.")
    # Bounds before a frame is read (audit AI-11): no more than a frame needs
    # to be. services/body_limit stopped anything larger while it arrived.
    if any((f.size or 0) > config.SHELF_SCAN_FRAME_BYTES for f in files[:8]):
        raise HTTPException(400, "A frame was too large.")
    await run_in_threadpool(deps.ai_gate, request, "scan")
    frames: list[bytes] = []
    for f in files[:8]:
        data = await f.read()
        if len(data) > config.SHELF_SCAN_FRAME_BYTES:
            raise HTTPException(400, "A frame was too large.")
        if data:
            frames.append(data)
    if not frames:
        raise HTTPException(400, "No readable frames.")
    spent = await run_in_threadpool(deps.charge_ai, request, "shelf_scan")
    try:
        result = await run_in_threadpool(claude_ai.scan_shelf, frames)
    except Exception as exc:  # noqa: BLE001
        await run_in_threadpool(tokens.refund, spent)
        code, message = claude_ai.ai_error_message(exc)
        log.warning("shelf scan failed: %s", exc)
        raise HTTPException(code, message) from exc
    log.info("shelf scan: %d frames -> %d candidates", len(frames),
             len(result.get("items", [])))
    return result


def _staged_as_bought(current: Optional[str]) -> str:
    """Shop Mode's "Buy": a scan or a draft becomes unlisted inventory; a
    record already past that keeps its stage (see _sticky_status)."""
    status = _sticky_status({"status": current})
    return status if status != "draft" else "unlisted"


@app.post("/api/inventory/add")
def inventory_add(req: PublishRequest, request: Request) -> dict:
    """Shop Mode 'Buy': save a scanned item to the user's unlisted inventory
    (status='unlisted'), so it shows up in the Sell dashboard to finish + list
    later. Reuses the listing record; mode is ignored.

    This is the PROMOTION of the row /api/identify wrote at scan time (see
    db.SCANNED): the scan is invisible to every seller-facing read, and this
    is the first point the seller has asked for the item to become a listing.
    Writing the same id is what carries the scan's photos and draft across."""
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Log in to save items to your inventory.")
    deps.assert_session_owner(req.session_id, request)
    if db.enabled():
        # The restore and the stage judged on the row as it is under the
        # lock, as a save does (_write_copy_locked): a publish that landed
        # between a read and this write is not undone. No row yet: below.
        saved = _write_copy_locked(req.session_id, req.listing, uid,
                                   stage=_staged_as_bought)
        if saved:
            try:
                storage.save_listing(
                    req.session_id, listing_writes.as_listing(saved, req.listing))
            except Exception as exc:  # noqa: BLE001 - the DB row is the truth
                log.warning("inventory add: disk mirror not updated for %s: %s",
                            req.session_id, exc)
            log.info("inventory add: session=%s user=%s", req.session_id, uid)
            return {"ok": True, "id": req.session_id}
        if db.get_listing_strict(req.session_id) is not None:
            raise errors.StorageUnavailable(
                "Couldn't save that to your inventory just now. Try again in a "
                "moment.")
    # The client's copy goes through the same restore every save does, and a
    # record already past this stage keeps its stage: a second tap on Buy for
    # an item since published used to blank its eBay id and move it back to
    # "unlisted" -- and the next publish then made a DUPLICATE live listing.
    prev = _restore_server_state(req.session_id, req.listing)
    status = _sticky_status(prev)
    storage.save_listing(req.session_id, req.listing)
    # Shop Mode's "Buy" is a decision made in a shop, on this answer: the
    # seller taps it and then pays for the item. A write that did not land
    # means the thing they just bought is not in the dashboard they will look
    # for it in, and `ok: true` gave them no reason to check.
    landed = db.upsert_listing(req.session_id, req.listing.model_dump(),
                               status=status if status != "draft" else "unlisted",
                               user_id=uid)
    if db.enabled() and not landed:      # see the note in merge_listings
        raise errors.StorageUnavailable(
            "Couldn't save that to your inventory just now. Try again in a "
            "moment.")
    log.info("inventory add: session=%s user=%s", req.session_id, uid)
    return {"ok": True, "id": req.session_id}


# One cap for "the whole store, mirrored": every consumer of the list (the
# grid, sync reconciliation, insights) has to see at least what the import
# brought in, or it silently hides part of the store.
#
# It has to stay ahead of the import, not match it: at 600 — with the active
# import capped at 300 + 100 sold + 100 ended — a seller with 616 active
# listings lost the overflow twice over, once on import and again on read.
LIST_CAP = int(os.getenv("LISTING_LIST_CAP", "3000") or "3000")

# The stages services/recommender gives a suggestion to (it returns nothing
# for any other). The routes that rank suggestions ask the database for these
# alone: LIST_CAP over EVERY status is the newest 3,000 records, and on a
# store whose sold archive has grown past that, the older live listings never
# got a suggestion and "Finish everything" never reached them -- while each
# dashboard load read thousands of archive blobs to discard them.
RECOMMENDABLE_STATUSES = ("published", "live", "unlisted")
# How many listings one unlink pass may release. Each one is its own
# write, so an unbounded pass over a switched-account store outlives the
# gateway; the remainder is reported so a second press finishes the job.
RELEASE_CAP = int(os.getenv("EBAY_RELEASE_CAP", "500") or "500")

# Fields dropped from each record's `listing` by GET /api/listings ONLY.
#
# A realistic record -- description, twelve photos, eighteen item specifics,
# a synced shadow -- serialises to about 6.2 KB, so a seller at LIST_CAP was
# downloading ~17.8 MiB on the app's busiest route, on a phone. Just under
# half of that is `remote_shadow`: a complete second copy of the listing,
# recording what eBay last said it contained. It is the base the three-way
# merge reconciles against and nothing outside the server has ever read it.
# `dirty_fields`, the set of fields edited since that shadow, is the same.
#
# Deliberately an omission list rather than an allowlist. An allowlist names
# what the client may see, so it fails by dropping a field the UI needs, and
# that failure is silent and looks like missing data. This fails the other
# way: a new field is merely bigger than it had to be.
#
# GET /api/listings/{id} is NOT projected -- opening one listing still answers
# with everything, which is where the editor and the merge dialog read from.
# tests/test_the_list_does_not_ship_the_sync_ledger.py holds both halves, and
# fails if the frontend ever starts referencing one of these names.
LIST_OMITTED_LISTING_FIELDS = ("remote_shadow", "dirty_fields")


def _projected_for_list(rec: dict) -> dict:
    """`rec` without the sync ledger. Copies rather than mutating: the dict
    under "listing" belongs to the row it was loaded from."""
    listing = rec.get("listing")
    if not isinstance(listing, dict):
        return rec
    if not any(k in listing for k in LIST_OMITTED_LISTING_FIELDS):
        return rec
    trimmed = {k: v for k, v in listing.items()
               if k not in LIST_OMITTED_LISTING_FIELDS}
    return {**rec, "listing": trimmed}


def _cursor_for(rec: dict) -> Optional[str]:
    """The page cursor naming one listing (deps.page_cursor has the format).

    The read it feeds is scoped by `user_id` exactly like every other, so a
    cursor says WHERE to start and never whose store to start in. None when
    the row cannot name a place in the order — defensive, as `updated_at` is
    non-nullable, but a blank half would mint a token the next request
    refuses mid-walk.
    """
    return deps.page_cursor(rec.get("updated_at"), rec.get("id"))


@app.get("/api/listings")
def listings(request: Request, limit: int = LIST_CAP,
             before: str = "") -> dict:
    """History of the current user's saved listings (most recent first)."""
    user = auth.current_user(request)
    # Clamped like /api/notifications does, and for both of its reasons: a
    # caller-supplied ?limit had no ceiling (so one request could ask for every
    # listing JSON blob the store holds) and no floor (?limit=-1 is a Postgres
    # error, which db.list_listings used to swallow into [] -- an empty store
    # reported as a 200; it now raises, and the clamp keeps it from arising).
    limit = max(1, min(limit, LIST_CAP))
    # One row more than will be returned, so the answer can say whether it is
    # the WHOLE store. Without that, a seller past the cap gets a page
    # indistinguishable from a complete one -- and the counts, the tabs, the
    # dashboard groups, the duplicate advisory and the checkboxes a bulk
    # reprice runs over are all built on it, none of them able to tell they
    # are working from a partial view.
    #
    # Same rule as the awaiting-shipment list and the sampled status sweep: an
    # answer that could not show everything says so. A probe row rather than a
    # COUNT(*) because this is the busiest route in the app, and because the
    # question the seller has is "is this all of them?" -- `truncated` answers
    # that honestly, where a total this endpoint does not have would have to be
    # invented.
    # The last row of the previous page, when the client is walking older
    # ones. Empty means "from the top", which is what a client sends on first
    # load and is not a malformed cursor.
    cursor = deps.cursor_from(before) if before else None
    rows = (db.list_listings(limit=limit + 1, user_id=user["id"], before=cursor)
            if user else [])
    items, truncated = rows[:limit], len(rows) > limit
    # And, only for the seller who is actually past the cap, how many there
    # are. The probe row above still decides -- free, on every load -- so
    # nobody under the cap pays for this; the rare seller over it gets
    # "3,000 of 4,812" instead of "there are more", which is the difference
    # between a page that admits it was cut and one that says what from.
    #
    # Tolerant on purpose, and the only read on this route that is: the answer
    # is already honest without a total, so a count that could not be taken
    # costs the sentence a number rather than costing the seller a truth. A
    # guessed one would do the opposite.
    total = None
    if truncated:
        try:
            total = db.count_listings(user["id"])
        except errors.StorageUnavailable as exc:
            log.info("listings: couldn't count the store for user=%s: %s",
                     user["id"], exc)
    return {"listings": [_projected_for_list(r) for r in items],
            # configured/connected only. The probe's `error` is the raw
            # driver text (the Neon host and role on an auth failure), which
            # /api/health stopped publishing for that reason; it belongs on
            # /api/admin/diagnostics, behind the token.
            "db": {k: v for k, v in db.db_status().items() if k != "error"},
            "authed": bool(user),
            "truncated": truncated, "total": total,
            # Only when there IS a next page. A cursor on the last page is how
            # a client loops for ever.
            "next_cursor": _cursor_for(items[-1]) if truncated and items
                           else None}


# How many records one export reads at a time. Because the response streams,
# this is the ONLY part of the seller's store that is ever in memory at once:
# a store of any size costs one page, not one store.
EXPORT_PAGE_SIZE = 200
# And how many listings one export may cover in total. Far above LIST_CAP on
# purpose -- that cap exists because the grid downloads full JSON records to a
# phone, and this is a file the seller asked for. It is a resource guard, not
# a product limit, and when it bites the answer says so in its headers rather
# than handing over a short file that looks complete.
#
# Floored at one because the cap is also a query's `limit`, and a zero or a
# negative out of the environment is a Postgres error rather than a smaller
# export -- the same trap the clamp on /api/listings?limit exists for.
EXPORT_CAP = max(1, int(os.getenv("LISTING_EXPORT_CAP", "25000") or "25000"))
# One seller may kick off this many exports per rate-limit window. An export
# walks the whole store, so a held-down button is a self-inflicted outage;
# generous enough that nobody doing this by hand will ever see it.
EXPORT_MAX_PER_WINDOW = 12


def _export_pages(uid: str, first: list[dict]):
    """The seller's store, page after page, starting from one already read.

    The first page is fetched by the ROUTE, before the response begins, so the
    ordinary failure -- the database being unreachable -- is a 503 with a
    sentence in it rather than a file that downloads and turns out to be a
    header row. Once bytes are on the wire nothing can change the status code,
    so a later page that fails stops the walk and is logged; the headers
    already say how many rows were expected, which is what lets a short file
    be recognised as short.
    """
    sent, page = 0, first
    while page:
        yield page
        sent += len(page)
        if len(page) < EXPORT_PAGE_SIZE or sent >= EXPORT_CAP:
            return
        # The same keyset token the grid pages with, so "what comes after this
        # row" means one thing in the app rather than two. Round-tripped
        # through the pair that mints and reads it because that pair is what
        # normalises a stored timestamp; a token this just minted cannot fail
        # to parse, and if one ever did, stopping beats raising a 400 into the
        # middle of a file the browser is already writing to disk.
        token = _cursor_for(page[-1])
        if not token:
            return
        try:
            cursor = deps.cursor_from(token)
        except HTTPException:
            return
        try:
            page = db.list_listings(limit=min(EXPORT_PAGE_SIZE, EXPORT_CAP - sent),
                                    user_id=uid, before=cursor)
        except errors.StorageUnavailable as exc:
            log.warning("listings export: store became unreadable after %d "
                        "rows for user=%s: %s", sent, uid, exc)
            return


@app.get("/api/listings/export.csv")
def listings_export_csv(request: Request):
    """The seller's WHOLE store as a CSV, photo links included.

    Not the tab they are looking at and not the page the grid has loaded --
    every listing on the account, in every state, which is what makes the file
    usable as a backup, an inventory count or the thing they hand an
    accountant. services/listing_export.py holds the columns and says why each
    one is shaped the way it is.

    Registered ABOVE `/api/listings/{listing_id}`, and it has to stay there:
    routes match in definition order, so below it this path would be read as a
    listing whose id is "export.csv".
    """
    user = auth.current_user(request)
    if not user:
        raise HTTPException(401, "Log in to export your listings.")
    uid = user["id"]
    if not ratelimit.check(f"listing-export:{uid}",
                           max_attempts=EXPORT_MAX_PER_WINDOW):
        raise HTTPException(
            429, "That's a lot of exports at once — give it a few minutes and "
                 "try again.")
    # Raises StorageUnavailable (503 with a sentence) rather than streaming a
    # header row that reads as "you have no listings".
    first = db.list_listings(limit=min(EXPORT_PAGE_SIZE, EXPORT_CAP),
                             user_id=uid)
    # What the store HOLDS, so the file can be checked against it -- and so
    # the rare seller past the cap is told the download was cut instead of
    # discovering it by counting rows. Tolerant like the count on
    # /api/listings: a total nobody could measure costs the headers a number,
    # and the file is still every row this walk could read.
    headers = {
        "Content-Disposition":
            f'attachment; filename="thryft-listings-'
            f'{datetime.now(timezone.utc).date().isoformat()}.csv"',
    }
    try:
        total = db.count_listings(uid)
        headers["X-Export-Total"] = str(total)
        if total > EXPORT_CAP:
            headers["X-Export-Truncated"] = str(EXPORT_CAP)
    except errors.StorageUnavailable as exc:
        log.info("listings export: couldn't count the store for user=%s: %s",
                 uid, exc)
    log.info("listings export: user=%s first_page=%d", uid, len(first))
    return StreamingResponse(
        listing_export.iter_csv(_export_pages(uid, first), _base_url(request)),
        # charset spelled out: without it a browser saving the file, and Excel
        # opening it, both fall back to a local codepage. The BOM the writer
        # emits covers Excel; this covers everything that reads the header.
        media_type="text/csv; charset=utf-8",
        headers=headers)


def _live_ebay_id_map(items: list) -> dict:
    """{eBay listing id: our record id} for the user's live listings."""
    out = {}
    for it in items:
        if it.get("status") in ("published", "live"):
            eid = (it.get("listing") or {}).get("ebay_listing_id")
            if eid:
                out[str(eid)] = it["id"]
    return out


def _metrics_by_record_id(creds: Optional[dict], items: list,
                          status: Optional[dict] = None,
                          fresh: bool = False) -> dict:
    """eBay views/watchers for the user's live listings, keyed by OUR listing
    record id. Best-effort — {} when eBay isn't connected / scope not granted.
    Pass a `status` dict to also learn whether the traffic report was readable
    ({traffic_ok, needs_reconnect}), so blank numbers can be explained.
    `fresh` bypasses the short read-cache — see metrics.listing_metrics."""
    id_by_ebay = _live_ebay_id_map(items)
    if not creds or not id_by_ebay:
        return {}
    try:
        raw = metrics.listing_metrics(creds, list(id_by_ebay), status,
                                      fresh=fresh)
    except Exception as exc:  # noqa: BLE001 - metrics never break a request
        log.info("listing metrics unavailable: %s", exc)
        return {}
    return {id_by_ebay[eid]: m for eid, m in raw.items() if eid in id_by_ebay}


def _offer_eligible(creds: Optional[dict], metrics_by_id: dict):
    """The eBay listing ids eBay will carry an offer for right now, or None.

    What the "Send offers" suggestion is gated on, so it names only listings
    the button can actually send to (see recommender.recommend_for). Only
    asked when some listing HAS watchers — the rule needs one, so on a store
    nobody is watching the answer could not change anything and the call is
    not spent. None when eBay could not be asked; the rule then falls back to
    the watch count.
    """
    if not creds or not any((m or {}).get("watchers")
                            for m in (metrics_by_id or {}).values()):
        return None
    return ebay_offers.eligible_cached(creds)


@app.get("/api/ebay/listing-metrics")
def listing_metrics_route(request: Request, refresh: int = 0) -> dict:
    """eBay views/impressions/watchers/pending offers for the user's live
    listings, keyed by our listing record id. Empty when eBay isn't connected.

    `refresh=1` is the seller pressing "Sync with eBay", and it is the one
    call that must not be answered from the short cache these numbers share:
    the thing they most plausibly just did — accept, counter or decline a Best
    Offer, which can only be done in eBay — is exactly what a copy from two
    minutes ago would still be reporting as waiting on them.
    """
    user = auth.current_user(request)
    if not user:
        return {"metrics": {}}
    # Best effort: no numbers is a thinner panel, not a wrong statement, and
    # it decides nothing that gets written. Live only, because
    # `_live_ebay_id_map` drops everything else -- reading the whole page to
    # keep the live rows left a big store's older live listings with no
    # numbers at all.
    items = db.list_listings_best_effort(limit=LIST_CAP, user_id=user["id"],
                                         statuses=("published", "live"))
    status: dict = {}
    by_id = _metrics_by_record_id(deps.ebay_creds_for(request), items, status,
                                  fresh=bool(refresh))
    return {"metrics": by_id,
            "traffic_ok": bool(status.get("traffic_ok")),
            "needs_reconnect": bool(status.get("needs_reconnect"))}


# A backstop on the size of the dismissal ledger, which lives inside the user
# row's JSON. The prune below already bounds it to the groups a seller
# actually has — this only matters if that ever stops being true.
_MAX_DISMISSALS = 500


def _scan_duplicates(user_id: str) -> list[dict]:
    """Every suspected-duplicate group on this account, dismissals included.

    Never raises — an advisory scan must not take the Dashboard with it, and
    must not fail a dismissal either.
    """
    try:
        # duplicates.find skips anything not live on its first line, so ask
        # for live ones: on a big store the unfiltered page is the wrong rows.
        return duplicates.find(
            db.list_listings(limit=LIST_CAP, user_id=user_id,
                             statuses=duplicates.LIVE_STATUSES))
    except Exception as exc:  # noqa: BLE001 - advisory feature, never fatal
        log.warning("duplicate scan failed for user=%s: %s", user_id, exc)
        return []


@app.get("/api/ebay/duplicates")
def duplicate_listings(request: Request) -> dict:
    """Live listings that look like the same item listed more than once.

    Cleanup for the duplicates the old publish race left behind: those are two
    real eBay listings, so the app can't merge them — only the seller can
    decide which to end. This finds the likely pairs and hands over the
    evidence. Nothing is ended here; see /api/ebay/end-listing, one at a time.

    Groups the seller has already waved away are left out, for as long as they
    stand exactly as they stood when they waved them away — see
    duplicates.fingerprint. `dismissed` counts them, so the card can say the
    scan found something and is holding its tongue about it.

    Never raises — a failure here must not take the Dashboard with it.
    """
    user = auth.current_user(request)
    if not user:
        return {"groups": [], "total": 0}
    groups = _scan_duplicates(user["id"])
    dismissed = db.duplicate_dismissals(user["id"])
    live = [g for g in groups if g["fingerprint"] not in dismissed]
    return {"groups": live, "total": len(live),
            "dismissed": len(groups) - len(live),
            "listings": sum(len(g["listings"]) for g in live)}


@app.post("/api/ebay/duplicates/dismiss")
def dismiss_duplicate_listings(request: Request,
                               payload: Optional[dict] = None) -> dict:
    """Stop reminding the seller about duplicate groups they've looked at.

    Nothing is ended, listed or written to eBay: this is a note to ourselves
    that the seller has already read this particular pair and decided it is
    fine. It holds only while the pair stands as they left it — edit either
    listing's price or format, relist one, or let a third turn up under the
    same title, and the fingerprint moves and the group is back on the
    Dashboard. That is the whole reason this can be a plain "dismiss" rather
    than a "never show me this title again".

    `fingerprints` is what the card had on screen, so pressing "Dismiss all"
    dismisses what the seller was looking at rather than whatever the scan
    happens to find a second later; a fingerprint matching no current group is
    ignored. Omit it to dismiss every group the scan finds right now.
    """
    user = deps.signed_in_user(request)
    groups = _scan_duplicates(user["id"])
    current = {g["fingerprint"] for g in groups}
    asked = {str(f) for f in ((payload or {}).get("fingerprints") or []) if f}
    target = (asked & current) if asked else current
    if not target:
        # Nothing to remember. Said plainly rather than as an error: the card
        # is gone either way, and the seller pressed a button on a list that
        # had already moved on.
        return {"ok": True, "dismissed": 0}

    # The read is strict on purpose: `{}` out of a broken read would not hide
    # a card here, it would erase what the seller dismissed last week.
    kept = db.duplicate_dismissals(user["id"], strict=True)
    # Drop the digests of groups that no longer exist — a listing ended, a
    # price edited — so the ledger tracks the account instead of growing for
    # the life of it.
    ledger = {fp: when for fp, when in kept.items() if fp in current}
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    for fp in target:
        ledger.setdefault(fp, now)
    if len(ledger) > _MAX_DISMISSALS:
        ledger = dict(sorted(ledger.items(), key=lambda kv: kv[1],
                             reverse=True)[:_MAX_DISMISSALS])
    if not db.save_duplicate_dismissals(user["id"], ledger):
        raise HTTPException(
            503, "No database configured — remembering a dismissal needs "
                 "DATABASE_URL set.")
    return {"ok": True, "dismissed": len(target)}


# How many DISTINCT categories one /api/insights may look up live. The
# Taxonomy API runs on a single application-wide allowance shared by every
# seller, so a dashboard that fetched aspects for a whole store's worth of
# categories would spend everyone's quota on a screen nobody asked a question
# on. Anything already cached is free and always read; past this budget the
# rest of the store simply reports "nobody counted" this time and the
# recommendation falls back to the notes. The cache is six hours deep, so a
# store's categories fill in over the first few dashboard loads and stay
# filled.
_INSIGHTS_ASPECT_LOOKUPS = 12


def _blank_specifics_by_id(items: list[dict]) -> dict:
    """{listing id: how many of eBay's item specifics it still has blank}.

    This is what "Fill in details" is for, and what the group had no way of
    knowing: `missing_info` notes are what the AI said about an item, and a
    listing imported from eBay has none of them however empty its specifics
    grid is. Only listings a recommendation could actually be made for are
    counted, and the categories they sit in are looked up most-common first,
    so the budget above buys the most listings it can.

    Best-effort by construction: a listing whose category is not counted is
    simply absent from the map, which recommender.recommend_for reads as
    "nobody counted" rather than as "nothing is blank". Never raises —
    insights must not break over a suggestion.
    """
    by_category: dict[str, list[tuple[str, dict]]] = {}
    for it in items:
        # The same statuses recommend_for will actually emit a rec for; every
        # other record returns early there, so looking its category up would
        # spend the budget on an answer nobody reads.
        if it.get("status") not in ("published", "live"):
            continue
        listing = it.get("listing") or {}
        if str(listing.get("enriched_at") or "").strip():
            continue  # the fill has run; the count cannot change the answer
        cid = str(listing.get("category_id") or "").strip()
        lid = it.get("id")
        if cid and lid:
            by_category.setdefault(cid, []).append((lid, listing))
    if not by_category:
        return {}
    out: dict[str, int] = {}
    spent = 0
    # Biggest categories first: one lookup that answers for forty listings is
    # worth more than one that answers for a single listing.
    for cid, rows in sorted(by_category.items(), key=lambda kv: -len(kv[1])):
        aspects = taxonomy.cached_item_aspects(cid)
        if aspects is None:
            if spent >= _INSIGHTS_ASPECT_LOOKUPS or not config.taxonomy_ready():
                continue
            try:
                aspects = taxonomy.item_aspects(cid)
            except Exception as exc:  # noqa: BLE001 - a count, never a blocker
                log.info("insights: no aspects for category %s: %s", cid, exc)
                continue
            spent += 1
        names = aspects.get("aspects") or []
        if not names:
            continue
        for lid, listing in rows:
            try:
                out[lid] = len(taxonomy.fillable_blanks(
                    Listing(**listing), names))
            except Exception:  # noqa: BLE001 - one bad record, not the screen
                continue
    return out


# How many recommendation ROWS of one type the dashboard is sent. Per type,
# not across the lot: the screen renders these as groups, and a flat cap makes
# one group's membership depend on how busy the others are — past a storeful
# of stale prices, "Fill in details" fell off the payload entirely, taking the
# only button that clears it with it.
#
# It is a payload size, never a count. What each group SAYS it holds comes
# from `group_totals` below, counted before any of this. Comfortably above
# every bulk run cap, so one tap still fills a whole run's worth from the rows
# that did arrive.
INSIGHTS_GROUP_CAP = 50


# The suggestion groups "Finish everything" clears. One, now: "Fill in
# details" -- the listings the AI has not read yet. It used to be two, the
# other being "Check details" (the notes the fill could not settle), and that
# group is gone; a seller looking at 131 of one and 203 of the other was
# looking at one chore presented as two, and the second half had no bulk verb
# at all. Its work did not go anywhere -- the job below still accepts whatever
# notes survive the fill on every listing it touches, free and in the same
# press (see recommender and _accept_remaining_notes). Groups that need a
# decision per listing stay out: a price cut needs a percentage, photos need
# someone holding the item.
FINISH_ALL_TYPES = ("specifics",)


def _finish_all_plan(recs: list[dict], items: list[dict]) -> dict:
    """What one press of "Finish everything" would do, before it is pressed.

    Split by what it COSTS, because that is the part the seller is agreeing
    to. Every listing in the set now costs the same thing -- a vision pass and
    an eBay revise -- because the set is exactly the listings the AI has never
    read (FINISH_ALL_TYPES). `accept` stays in the answer at zero: the free
    half still happens, on these same listings, after their fill, and the
    dashboard reads the key.
    """
    wanted = {r["listing_id"] for r in recs if r["type"] in FINISH_ALL_TYPES}
    enrich = sum(1 for it in items if it.get("id") in wanted)
    return {"total": enrich, "enrich": enrich, "accept": 0}


@app.get("/api/insights")
def insights(request: Request) -> dict:
    """Ranked 'what to do next' actions across the signed-in user's listings —
    offer watchers a discount, finish drafts, fill in details. Folds in eBay
    watch counts when available. Returns an empty list for logged-out users.
    Never raises."""
    user = auth.current_user(request)
    if not user:
        return {"recommendations": [], "group_totals": {},
                "finish_all": {"total": 0, "enrich": 0, "accept": 0},
                "bulk_caps": _bulk_caps()}
    try:
        items = db.list_listings(limit=LIST_CAP, user_id=user["id"],
                                 statuses=RECOMMENDABLE_STATUSES)
        creds = deps.ebay_creds_for(request)
        metrics_by_id = _metrics_by_record_id(creds, items)
        recs = recommender.ranked(
            items, metrics_by_id=metrics_by_id,
            blanks_by_id=_blank_specifics_by_id(items),
            offer_eligible=_offer_eligible(creds, metrics_by_id))
        return {"recommendations": recommender.capped_by_type(
                    recs, INSIGHTS_GROUP_CAP),
                # How big each group actually is, counted on the whole
                # ranking. The dashboard used to read this off the rows it
                # received, which is the cap and not the count: 80 listings
                # needing the fill showed 50, "Enrich all" filled 25 of them,
                # and the badge still read 50 afterwards because 25 that had
                # been below the line took their place. See
                # recommender.totals_by_type.
                "group_totals": recommender.totals_by_type(recs),
                # What one press of "Finish everything" reaches, and how much
                # of it costs.
                "finish_all": _finish_all_plan(recs, items),
                # What one tap on a group can actually reach in a single run —
                # the group renders its button, so it has to know. See
                # _bulk_caps.
                "bulk_caps": _bulk_caps()}
    except Exception as exc:  # noqa: BLE001 - insights must never break the app
        log.warning("insights failed for user=%s: %s", user["id"], exc)
        return {"recommendations": [], "group_totals": {},
                "finish_all": {"total": 0, "enrich": 0, "accept": 0},
                "bulk_caps": _bulk_caps()}


# How many ids one bulk request may NAME. Far below anything that makes an
# `IN (...)` a problem, and well above what one screen of ticks can hold.
# Same role as the 200 the bulk delete already applies.
BULK_SELECT_CAP = int(os.getenv("BULK_SELECT_CAP", "200") or "200")


def _ticked_ids(payload: dict, none_picked: str) -> list[str]:
    """The listing ids a bulk button was pressed over: trimmed, each once, in
    the order sent -- or a 400, saying `none_picked` when there are none.

    Bounded, because the bulk actions read their listings BY id, and an
    unbounded body is an unbounded `IN (...)` -- a way to make one request
    expensive for everyone. Nothing useful is lost: the cap is more than a
    screen of ticks, and a run that takes fewer than it was handed gives the
    rest back as `deferred` for a second run.
    """
    ids = [str(i).strip() for i in (payload.get("listing_ids") or [])
           if str(i).strip()]
    ids = list(dict.fromkeys(ids))
    if not ids:
        raise HTTPException(400, none_picked)
    if len(ids) > BULK_SELECT_CAP:
        raise HTTPException(
            400, f"That's too many listings for one go — pick up to "
                 f"{BULK_SELECT_CAP} and run it again for the rest.")
    return ids


def _ticked_records(ids: list[str], uid: str) -> list[dict]:
    """The seller's records for `ids`, then a "missing" row for each id that
    is not theirs or is gone -- reported by the run rather than silently
    dropped from its totals.

    The ids, asked for -- never the seller's newest LIST_CAP records filtered
    down, which reported anything outside that window as "Listing not
    found." Ownership is enforced inside the read (db.get_listings).
    """
    mine = db.get_listings(ids, uid)
    found = {r["id"] for r in mine}
    return mine + [{"id": rid, "status": "missing", "listing": {}}
                   for rid in sorted(set(ids) - found)]


def _lower_one(rec: dict, percent: float, uid: str, creds: dict,
               base_url: str, provider) -> dict:
    """Cut ONE listing's price by `percent` and push it to eBay.

    Returns a bulk_actions outcome: {"ok": True, "was", "now"}, {"skip":
    reason}, or {"message": why eBay refused}. One listing of the Manage
    tab's "Lower prices…" job (see lower_prices below).
    """
    if rec.get("status") not in ("published", "live"):
        return {"skip": "No longer live on eBay."}
    data = rec.get("listing") or {}
    new_price = bulk_actions.lower_price(data.get("price"), percent)
    if new_price is None:
        return {"skip": "Price is already at the floor for a bulk drop."}
    listing = Listing(**data)
    was = listing.price
    listing.price = new_price
    # When the price was last marked down, recorded on the listing the way
    # every other write path records it. See recommender.price_drop_stamp.
    listing.price_lowered_at = recommender.price_drop_stamp(data, new_price)
    # This edit never passes through a save, so there is no diff for
    # dirty_fields to find — and a revise only carries fields marked as
    # changed. Unmarked, this would send eBay an empty revise: the record
    # would show the new price, the seller would be told it worked, and
    # the listing would still be at the old one.
    #
    # And the price ALONE. The marks are stored on the record, and a revise
    # eBay refused leaves its marks in place so the retry carries them —
    # which is right for the editor, where the seller is looking at that
    # edit, and was wrong here. Item specifics an earlier "Enrich all" push
    # had filled and eBay had turned down rode along on every listing's
    # price drop, were turned down again, and took the price with them:
    # "Lower 500+ prices" lowered the one listing with nothing else pending
    # and failed the rest over "The item specific Size Type has an invalid
    # value." (The revise sets the two specifics refusals it knows aside —
    # see ebay_trading.revise_listing — and any other sank the whole edit.)
    # Those edits are not this button's to send. They stay marked, untouched,
    # for the next save that is about them.
    pending = [f for f in listing.dirty_fields if f != "price"]
    listing.clear_dirty()
    listing.mark_dirty("price")
    # Through the provider, so each listing takes whichever revise path it
    # belongs to (Trading for store listings, the Inventory API for the
    # older app-published ones) and the record's status is written by the
    # same code a single publish uses.
    outcome = provider.publish(
        PublishContext(session_id=rec["id"], listing=listing, mode="live",
                       base_url=base_url, uid=uid, prev_record=rec),
        creds)
    if not outcome.ok:
        # A refused revise writes its attempt to the record: the new price,
        # marked pending, and the stamp above. That is the editor's contract
        # ("your new price is saved here either way") and not this one's. The
        # seller never opened this listing and eBay still shows the old
        # price, so the record must not claim the new one. Put it back as it
        # was. Not when the outcome is UNKNOWN: eBay may have taken the price,
        # and the pending mark is what lets a later revise settle it.
        if not getattr(outcome, "outcome_unknown", False):
            _restore_record(rec, uid)
        if _photos_block_revise(outcome):
            # The listing's own photos, not the price: eBay will not revise
            # it at all until they are replaced. An errand for the seller,
            # and reported as one rather than as the button failing.
            return {"skip": f"{_PHOTOS_TOO_SMALL} Its price is unchanged."}
        return {"message": outcome.message or "eBay rejected the new price."}
    if pending:
        _keep_marked(rec["id"], pending, uid)
    return {"ok": True, "was": was, "now": new_price}


# What a bulk run says about a listing eBay will not revise because its photos
# are below eBay's minimum (see ebay_errors.photos_too_small). eBay checks the
# photos the listing ALREADY has, even on a revise that sends none, so a price
# drop on a listing first put up with small photos is refused over something
# the drop never touched. That used to come back as "2 failed" in red, with
# eBay's policy sentence, on a run that had worked as designed. Nothing the app
# can resend clears it. Only new photos can, so it is reported as a skip that
# is the seller's to act on, in words that say what to do.
_PHOTOS_TOO_SMALL = (
    "eBay won't take any change to this listing until its photos are at "
    f"least {ebay_errors.PHOTO_MIN_SIDE} pixels on the longest side. Open it "
    "and swap in bigger ones.")


def _photos_block_revise(outcome) -> bool:
    """Did eBay refuse this revise over the listing's photo size?"""
    texts = [outcome.message or ""] + [
        str(i.get("ebay_message") or "") for i in (outcome.issues or [])]
    return any(ebay_errors.photos_too_small(t) for t in texts)


# What each one-field bulk revise (_lower_one, _move_one) changes on the
# record, by the one mark it hands the revise. A refused revise writes its
# attempt -- these fields, with that mark in place of the ones the listing
# had -- and _restore_record puts exactly that back.
_BULK_REVISE_FIELDS = {
    "price": ("price", "price_lowered_at"),
    "store_category_id": ("store_category_id", "store_category_name"),
}


def _restore_record(rec: dict, uid: str) -> None:
    """Put back what a refused one-field bulk revise changed -- its fields
    (_BULK_REVISE_FIELDS) and the marks -- as they were in `rec`, the record
    the run read. Best-effort: a bulk run reports the refusal either way, and
    one listing's bookkeeping must not sink it.

    Only those, under the row lock: writing `rec` back whole undid whatever
    landed while eBay was answering -- a sale the sync recorded went back to
    "published", a title typed on a phone went back to the old one."""
    before = rec.get("listing") or {}

    def _put_back(data: dict) -> dict:
        tried = [mark for mark, fields in _BULK_REVISE_FIELDS.items()
                 if any(data.get(f) != before.get(f) for f in fields)]
        if not tried:
            return data
        for mark in tried:
            for key in _BULK_REVISE_FIELDS[mark]:
                if key in before:
                    data[key] = before[key]
                else:
                    data.pop(key, None)
        data["dirty_fields"] = listing_writes.merge_marks(
            [str(m) for m in data.get("dirty_fields") or ()], tried,
            [str(m) for m in before.get("dirty_fields") or ()])
        return data

    try:
        listing_writes.mutate_or_fallback(
            rec["id"], _put_back, user_id=uid, store=db,
            fallback=lambda: db.upsert_listing(
                rec["id"], before, status=rec.get("status") or "published",
                user_id=uid))
    except Exception as exc:  # noqa: BLE001 - one listing, not the run
        log.warning("price drop: couldn't put %s back after a refusal: %s",
                    rec.get("id"), exc)


def _keep_marked(rid: str, fields: list[str], uid: str) -> None:
    """Re-mark `fields` as pending on the stored record. The revise that just
    landed cleared every mark it was handed, and it was handed the price
    alone; these are the edits it was kept from sending. The marks alone,
    under the row lock: whatever else was saved since the read stays."""
    try:
        cur = db.get_listing(rid)
        if not cur:
            return
        data = dict(cur.get("listing") or {})
        marks = sorted(set(data.get("dirty_fields") or ()) | set(fields))
        if marks == list(data.get("dirty_fields") or ()):
            return
        data["dirty_fields"] = marks
        listing_writes.save_changes(
            rid, cur, data, fallback_status=cur.get("status") or "published",
            user_id=uid, store=db)
    except Exception as exc:  # noqa: BLE001 - one listing, not the run
        log.warning("price drop: couldn't keep %s's pending edits marked: %s",
                    rid, exc)


class _OneRunPerAccount(dict):
    """user id -> the job id of the one run of a kind the account has going.

    Each bulk action that spends money or eBay calls runs once per account at
    a time, because a second press while the first is going does the same
    work twice: cuts the same prices again, pays twice to fill the same
    blanks, puts the same listings on Etsy twice. A dict, so a test can clear
    it or ask whether an account still holds its slot.
    """

    def __init__(self) -> None:
        super().__init__()
        self.lock = threading.Lock()

    def reserve(self, uid: str, job_id: str) -> Optional[tuple[str, dict]]:
        """Make `job_id` this account's run -- or, while an earlier one is
        still going, leave the slot be and return (its id, its status) for
        the caller to hand back instead.

        Check and reserve are one critical section: a double tap that passed
        the check twice would start two runs over the same listings.
        """
        with self.lock:
            running = self.get(uid)
            if running:
                snap = jobstore.snapshot(running, uid)
                if snap and not snap.get("done"):
                    return running, snap
            self[uid] = job_id
        return None

    def release(self, uid: str, job_id: str) -> None:
        """Give the slot back, if `job_id` still holds it. A run that started
        and then failed, or finished, frees it; without that the next press
        is told "already running" for a run that is not."""
        with self.lock:
            if self.get(uid) == job_id:
                self.pop(uid, None)


# The price drops running right now: user id -> job id. One per account, and
# not for tidiness — a second press while the first is still going would cut
# the same prices twice, 20% off and then 20% off that.
_REPRICE_JOBS = _OneRunPerAccount()


def _run_lower_prices_job(job_id: str, records: list[dict], uid: str,
                          creds: dict, base_url: str, percent: float) -> None:
    """Background worker for the Manage tab's "Lower prices…": every ticked
    listing's price, cut and pushed to eBay one serial revise at a time, with
    the job saying which listing it is on as it goes."""
    provider = marketplaces.get("ebay")
    # The listings in an eBay sale right now, read once for the run. eBay
    # takes a listing OUT of its sale when its price is revised (and a sale
    # set to block revisions refuses the revise outright, see
    # ebay_errors.sale_locked), so a price cut on one would quietly end the
    # discount the seller set up. Those are left alone, with the sale named.
    on_sale = sale_events.membership_best_effort(uid, creds)

    def _apply(rec: dict) -> dict:
        if jobstore.cancel_requested(job_id):
            return {"skip": "Stopped before this one was started."}
        sale = on_sale.get(str((rec.get("listing") or {}).get("ebay_listing_id") or ""))
        if sale:
            return {"skip": f"It's in the sale “{sale.get('name') or 'a sale'}” — eBay "
                            "takes a listing out of its sale when its price changes. "
                            "Take it out of the sale first, or let the sale end."}
        # Re-read: the set was fixed when the button was pressed, and a run
        # over a page of ticks takes a while. A listing that has sold or been
        # repriced since is judged on what it is now, not on then.
        # And owned: an id that is not this seller's is queued as missing by
        # the route, and this re-read is not scoped, so the check the by-id
        # lookup made has to be made again here.
        fresh = _owned_by(rec["id"], uid)
        if not fresh:
            return {"skip": "Listing not found.", "needs_you": False}
        return _lower_one(fresh, percent, uid, creds, base_url, provider)

    try:
        result = bulk_actions.run(
            records, _apply,
            on_each=lambda i, title: jobstore.update(
                job_id, phase="repricing", current=i, current_title=title[:80]))
        # WARNING when eBay refused any of them, with its first reason: at
        # INFO a run that lowered 1 of 500 never reached the error feed, and
        # the only record of why was a toast the seller had already lost.
        log.log(logging.WARNING if result.failed else logging.INFO,
                "lower-prices %s: user=%s percent=%s listings=%d changed=%d "
                "skipped=%d failed=%d first_refusal=%s", job_id, uid, percent,
                len(records), len(result.changed), len(result.skipped),
                len(result.failed),
                (result.failed[0].get("message") or "")[:200]
                if result.failed else "-")
        jobstore.update(job_id, done=True, phase="done", current=len(records),
                        result={"percent": percent, **result.as_dict()})
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("lower-prices job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish lowering these prices. Try again in a moment — "
            f"if it keeps happening, quote {reference} to support."))
    finally:
        _REPRICE_JOBS.release(uid, job_id)


@app.post("/api/ebay/lower-prices")
def lower_prices(payload: dict, request: Request) -> dict:
    """Lower the ticked live listings' prices by one percentage, and push each
    change to eBay — the Manage tab's "Lower prices…", beside End & relist.

    The caller names the listings (the ticks on the Manage tab), so this can
    never widen to the seller's whole store, and the read is by id with the
    ownership enforced inside it. Per listing: skipped when it isn't live or
    the cut wouldn't change the price, failed with eBay's reason when the
    revise is rejected, and neither stops the rest of the run.

    Runs as a job — each listing is its own serial eBay revise, and a page of
    ticks outlives any request — and returns {"job_id"} at once; poll
    /api/bulk/status/{job_id} for progress and the per-listing report. One
    per account at a time: a second press while one is running joins it
    rather than cutting the same prices twice.
    """
    user = deps.signed_in_user(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    try:
        percent = bulk_actions.validate_percent(payload.get("percent"))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    ids = _ticked_ids(payload, "Pick at least one listing to reprice.")
    uid = user["id"]
    # Check AND reserve in one critical section: a double tap that passed the
    # check twice would start two runs over the same listings.
    job_id = storage.new_session_id()
    joined = _REPRICE_JOBS.reserve(uid, job_id)
    if joined:
        running, snap = joined
        return {"job_id": running, "running": True, "joined": True,
                "total": snap.get("total_items") or 0}
    try:
        records = _ticked_records(ids, uid)
        base_url = _base_url(request)
    except BaseException:
        # The reservation stands for a job that will never start; without this
        # the next press is told "already running".
        _REPRICE_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "reprice", "phase": "repricing", "done": False,
        "error": None, "current": 0, "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_lower_prices_job,
                     args=(job_id, records, uid, creds, base_url, percent),
                     daemon=True).start()
    log.info("lower-prices %s: started for user=%s percent=%s listings=%d",
             job_id, uid, percent, len(records))
    return {"job_id": job_id, "running": True, "total": len(records)}


# How many listings one "Send offers" run touches. Each is a separate eBay
# call — the Negotiation API takes exactly one listing per request (see
# services/ebay_offers) — so this is the same gateway-patience budget the
# price cap above is, and the remainder comes back as `deferred`.
BULK_OFFER_CAP = int(os.getenv("BULK_OFFER_CAP", "40") or "40")


def _offer_one(rec: dict, percent: float, message: str, uid: str,
               creds: dict, http: httpx.Client,
               eligible: Optional[set]) -> dict:
    """Offer ONE listing's watchers `percent` off, and stamp the listing.

    `eligible` is eBay's sweep of the listings it will carry an offer for, or
    None when it could not be read (the send then goes ahead and eBay refuses
    what it will not carry). Returns a bulk_actions outcome. Shared by the
    route that is handed ids and the job that works its own set out, so an
    offer is one thing however it was asked for.
    """
    if rec.get("status") not in ("published", "live"):
        return {"skip": "No longer live on eBay."}
    data = rec.get("listing") or {}
    item_id = str(data.get("ebay_listing_id") or "").strip()
    if not item_id:
        return {"skip": "This listing isn't on eBay."}
    if eligible is not None and item_id not in eligible:
        return {"skip": "eBay has no interested buyers for it right now."}
    try:
        sent = ebay_offers.send_offer(creds, item_id, percent,
                                      message=message, client=http)
    except ebay_offers.OfferRefused as exc:
        if ebay_offers.skippable(exc):
            return {"skip": str(exc)}
        return {"message": str(exc)}
    # Recorded on the listing, and this is the half of the button that
    # makes the group shrink. The nudge is computed from the watch count,
    # which an offer does not move — without the stamp the group comes
    # straight back with the same listings and the same count, which is
    # what a button that does nothing looks like. See
    # recommender.OFFER_QUIET_DAYS.
    stamp = recommender.offer_sent_stamp()
    db.mutate_listing_data(
        rec["id"], lambda d: {**d, "offer_sent_at": stamp}, user_id=uid)
    return {"ok": True, "percent": percent, "offer_id": sent.get("offer_id")}


@app.post("/api/ebay/send-offers")
def send_offers(payload: dict, request: Request) -> dict:
    """Offer several live listings to their watchers at one discount — eBay's
    "Send offers to interested buyers", applied to the Dashboard's "Send
    offers" suggestion group in one go.

    What this does NOT do is move any price. The discount goes privately to
    the buyers eBay says are interested in each listing; everyone else goes on
    seeing the listing at what it has always cost. That is the whole reason
    this ranks above the price drop on a listing that has watchers.

    The caller names the listings (the group's own membership), so this can
    never widen to the seller's whole store, and eBay's own eligibility sweep
    narrows it further: a listing eBay does not currently consider to have
    interested buyers is skipped without spending a call to be told so. Per
    listing, eBay's refusal comes back in the seller's language, and neither a
    skip nor a failure stops the rest of the run.
    """
    user = auth.current_user(request)
    creds = deps.ebay_creds_for(request)
    if not user or not creds:
        raise HTTPException(400, "Connect eBay first.")
    try:
        percent = ebay_offers.validate_discount(payload.get("percent"))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    # eBay refuses HTML and caps the note at 2,000 characters; cleaned here so
    # a seller finds out at the boundary rather than one listing at a time.
    message = ebay_offers.clean_message(payload.get("message"))
    ids = _ticked_ids(payload, "Pick at least one listing to offer.")
    wanted = set(ids)
    mine = db.get_listings(ids, user["id"])
    records, deferred = mine[:BULK_OFFER_CAP], mine[BULK_OFFER_CAP:]
    # WHICH listings eBay will carry an offer for, asked once for the whole
    # account rather than discovered one rejected call at a time. eBay counts
    # more than watchers here and is the only party that knows the rest, so
    # this is its answer and not our guess.
    #
    # A sweep that cannot be READ is not an empty sweep. Falling through to
    # None means "we could not ask", and the run then sends to every listing
    # the seller named and lets eBay refuse the ones it will not carry — which
    # costs calls but does what was asked. Reading an unreadable sweep as "no
    # listings are eligible" would instead report every listing as skipped and
    # look exactly like a store nobody is watching.
    #
    # One connection carries the whole run — the sweep and then every offer.
    # A capped run is up to BULK_OFFER_CAP serial calls to one host, and a
    # fresh client per listing is that many TLS handshakes added to a request
    # the gateway is already timing.
    #
    # Not asked at all when there is nothing to send to: every listing the
    # caller named has since been deleted, or belongs to somebody else. eBay's
    # allowances are shared by the whole app, and this would spend one to
    # narrow an empty run.
    eligible: Optional[set] = None
    http = httpx.Client(timeout=30)
    try:
        if records:
            eligible = ebay_offers.eligible_items(creds, client=http)
    except ebay_offers.ScopeError:
        http.close()
        raise HTTPException(
            400, "Reconnect your eBay account to send offers to buyers, then "
                 "try again.") from None
    except Exception as exc:  # noqa: BLE001 - the send can still be attempted
        log.info("eligible-items sweep unavailable for user=%s: %s",
                 user["id"], exc)

    try:
        result = bulk_actions.run(
            records, lambda rec: _offer_one(rec, percent, message, user["id"],
                                            creds, http, eligible))
    finally:
        http.close()
    missing = wanted - {r["id"] for r in mine}
    for rid in sorted(missing):
        result.skipped.append({"listing_id": rid, "title": "this listing",
                               "message": "Listing not found."})
    log.info("bulk send-offers: user=%s percent=%s sent=%d skipped=%d "
             "failed=%d deferred=%d", user["id"], percent, len(result.changed),
             len(result.skipped), len(result.failed), len(deferred))
    return {"percent": percent, "deferred": len(deferred), **result.as_dict()}


# The offer runs going right now: user id -> job id. One per account, for the
# same reason as the price drop's: a second press mid-run would offer the
# same watchers again, and eBay refuses a second seller offer while the first
# is live — every one of those would come back as a refusal.
_OFFER_JOBS = _OneRunPerAccount()
# The suggestion group "Send offers…" clears.
SEND_OFFERS_ALL_TYPES = ("send_offers",)


def _run_send_offers_job(job_id: str, records: list[dict], uid: str,
                         creds: dict, percent: float, message: str) -> None:
    """Background worker for "Send offers…": every listing in the group, one
    Negotiation API call each, with the job saying which listing it is on."""
    http = httpx.Client(timeout=30)
    try:
        # The same sweep, asked the same way, as the route that takes ids:
        # once for the run, on the connection the offers then go out on.
        eligible: Optional[set] = None
        try:
            eligible = ebay_offers.eligible_items(creds, client=http)
        except ebay_offers.ScopeError:
            jobstore.update(job_id, done=True, phase="failed", error=(
                "Reconnect your eBay account to send offers to buyers, then "
                "try again."))
            return
        except Exception as exc:  # noqa: BLE001 - the send can still be attempted
            log.info("eligible-items sweep unavailable for user=%s: %s",
                     uid, exc)

        def _apply(rec: dict) -> dict:
            if jobstore.cancel_requested(job_id):
                return {"skip": "Stopped before this one was started."}
            # Re-read: the set was worked out when the button was pressed,
            # and a listing may have sold, ended or been offered since.
            # And owned: the Manage tab's run is handed ids from a request
            # (send_offers_ticked), queued as missing when they are not this
            # seller's, and this re-read by id alone is not scoped.
            fresh = _owned_by(rec["id"], uid)
            if not fresh:
                return {"skip": "This listing is gone.", "needs_you": False}
            return _offer_one(fresh, percent, message, uid, creds, http,
                              eligible)

        result = bulk_actions.run(
            records, _apply,
            on_each=lambda i, title: jobstore.update(
                job_id, phase="offering", current=i, current_title=title[:80]))
        log.info("send-offers-all %s: user=%s percent=%s listings=%d sent=%d "
                 "skipped=%d failed=%d", job_id, uid, percent, len(records),
                 len(result.changed), len(result.skipped), len(result.failed))
        jobstore.update(job_id, done=True, phase="done", current=len(records),
                        result={"percent": percent, "deferred": 0,
                                **result.as_dict()})
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("send-offers-all job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish sending these offers. Try again in a moment — "
            f"if it keeps happening, quote {reference} to support."))
    finally:
        http.close()
        _OFFER_JOBS.release(uid, job_id)


@app.post("/api/ebay/send-offers-all")
def send_offers_all(payload: dict, request: Request) -> dict:
    """Offer every listing in the dashboard's "Send offers" group to its
    watchers at one discount.

    Takes NO ids, and has no cap — the same fix "Lower all…" got. The route
    above is handed the group's rows and offers at most BULK_OFFER_CAP of them
    per request, so the group button reached a slice of the badge and
    deferred the rest. The set is worked out here from the same ranking the
    dashboard renders, and run as a job so its length costs time rather than
    a gateway timeout. A single row's offer still goes through the route
    above: it names its one listing, and one call fits in any request.

    Returns {"job_id"} immediately; poll /api/bulk/status/{job_id}.
    """
    user = deps.signed_in_user(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    try:
        percent = ebay_offers.validate_discount(payload.get("percent"))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    message = ebay_offers.clean_message(payload.get("message"))
    uid = user["id"]
    # Check AND reserve in one critical section: a double tap that passed the
    # check twice would start two runs offering the same watchers.
    job_id = storage.new_session_id()
    joined = _OFFER_JOBS.reserve(uid, job_id)
    if joined:
        return {"job_id": joined[0], "running": True, "total": 0,
                "deferred": 0}
    try:
        items = db.list_listings(limit=LIST_CAP, user_id=uid,
                                 statuses=RECOMMENDABLE_STATUSES)
        records = _suggestion_set(items, creds, SEND_OFFERS_ALL_TYPES)
        if not records:
            raise HTTPException(400, "There's nobody left to send an offer to.")
    except BaseException:
        # The reservation stands for a job that will never start; without this
        # the next press is told "already running".
        _OFFER_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "offers", "phase": "offering", "done": False,
        "error": None, "current": 0, "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_send_offers_job,
                     args=(job_id, records, uid, creds, percent, message),
                     daemon=True).start()
    log.info("send-offers-all %s: started for user=%s percent=%s listings=%d",
             job_id, uid, percent, len(records))
    return {"job_id": job_id, "running": True, "total": len(records),
            "deferred": 0}


@app.post("/api/ebay/send-offers-ticked")
def send_offers_ticked(payload: dict, request: Request) -> dict:
    """Offer the TICKED live listings to their watchers at one discount — the
    Manage tab's "Send offers to watchers…", beside Lower prices.

    The same offer as the dashboard's group button (one Negotiation API call
    per listing, eBay's eligibility sweep first, the listing stamped as it
    goes) over the listings the seller picked rather than the ones the
    dashboard ranked. Runs as the same job, in the same one-per-account slot:
    a dashboard run and a Manage run at once would offer the same watchers
    twice, and eBay refuses a second seller offer while the first is live.

    Returns {"job_id"} at once; poll /api/bulk/status/{job_id}.
    """
    user = deps.signed_in_user(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    try:
        percent = ebay_offers.validate_discount(payload.get("percent"))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    message = ebay_offers.clean_message(payload.get("message"))
    ids = _ticked_ids(payload, "Pick at least one listing to offer.")
    uid = user["id"]
    job_id = storage.new_session_id()
    joined = _OFFER_JOBS.reserve(uid, job_id)
    if joined:
        running, snap = joined
        return {"job_id": running, "running": True, "joined": True,
                "total": snap.get("total_items") or 0}
    try:
        records = _ticked_records(ids, uid)
    except BaseException:
        _OFFER_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "offers", "phase": "offering", "done": False,
        "error": None, "current": 0, "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_send_offers_job,
                     args=(job_id, records, uid, creds, percent, message),
                     daemon=True).start()
    log.info("send-offers-ticked %s: started for user=%s percent=%s "
             "listings=%d", job_id, uid, percent, len(records))
    return {"job_id": job_id, "running": True, "total": len(records)}


# ---- Move to store category ----------------------------------------------
# The Manage tab's "Move to store category…": the ticked live listings put on
# one shelf of the seller's own eBay Store, each pushed to eBay as a revise
# that carries the shelf and nothing else.
#
# Real shelves only. A revise sends <Storefront> only when the listing HAS a
# shelf (ebay_trading._item_fields), because an empty StoreCategoryID is not
# "leave it" — eBay reads 0 as "back to the top level" — so there is no path
# from here to the top level, and the route refuses rather than pretending.

# The moves running right now: user id -> job id. One per account: two runs
# at once would race each other's revises over the same listings.
_STORE_CATEGORY_JOBS = _OneRunPerAccount()


def _move_one(rec: dict, cat_id: str, cat_name: str, uid: str, creds: dict,
              base_url: str, provider) -> dict:
    """Put ONE live listing on store shelf `cat_id` and push it to eBay.

    Returns a bulk_actions outcome. Built the way _lower_one is, for the same
    reasons: the shelf alone is marked for the revise (other pending edits stay
    marked for the save that is about them), a refused revise puts the record
    back as it was, and a listing eBay will not revise over its photos is the
    seller's errand rather than the button's failure.
    """
    if rec.get("status") not in ("published", "live"):
        return {"skip": "No longer live on eBay."}
    data = rec.get("listing") or {}
    if str(data.get("store_category_id") or "").strip() == cat_id:
        return {"skip": f"Already on “{cat_name}”.", "needs_you": False}
    listing = Listing(**data)
    was = listing.store_category_name or ""
    pending = [f for f in listing.dirty_fields if f != "store_category_id"]
    listing.store_category_id = cat_id
    listing.store_category_name = cat_name
    listing.clear_dirty()
    listing.mark_dirty("store_category_id")
    outcome = provider.publish(
        PublishContext(session_id=rec["id"], listing=listing, mode="live",
                       base_url=base_url, uid=uid, prev_record=rec),
        creds)
    if not outcome.ok:
        if not getattr(outcome, "outcome_unknown", False):
            _restore_record(rec, uid)
        if _photos_block_revise(outcome):
            return {"skip": f"{_PHOTOS_TOO_SMALL} It's still on its old shelf."}
        return {"message": outcome.message or "eBay didn't take the move."}
    if pending:
        _keep_marked(rec["id"], pending, uid)
    return {"ok": True, "was": was, "now": cat_name}


def _run_move_store_category_job(job_id: str, records: list[dict], uid: str,
                                 creds: dict, base_url: str, cat_id: str,
                                 cat_name: str) -> None:
    """Background worker for "Move to store category…": one serial revise per
    ticked listing, the job saying which one it is on."""
    provider = marketplaces.get("ebay")

    def _apply(rec: dict) -> dict:
        if jobstore.cancel_requested(job_id):
            return {"skip": "Stopped before this one was started."}
        fresh = _owned_by(rec["id"], uid)
        if not fresh:
            return {"skip": "Listing not found.", "needs_you": False}
        return _move_one(fresh, cat_id, cat_name, uid, creds, base_url,
                         provider)

    try:
        result = bulk_actions.run(
            records, _apply,
            on_each=lambda i, title: jobstore.update(
                job_id, phase="moving", current=i, current_title=title[:80]))
        log.log(logging.WARNING if result.failed else logging.INFO,
                "store-category %s: user=%s shelf=%s listings=%d changed=%d "
                "skipped=%d failed=%d first_refusal=%s", job_id, uid, cat_id,
                len(records), len(result.changed), len(result.skipped),
                len(result.failed),
                (result.failed[0].get("message") or "")[:200]
                if result.failed else "-")
        jobstore.update(job_id, done=True, phase="done", current=len(records),
                        result={"store_category_id": cat_id,
                                "store_category_name": cat_name,
                                **result.as_dict()})
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("store-category job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish moving these listings. Try again in a moment "
            f"— if it keeps happening, quote {reference} to support."))
    finally:
        _STORE_CATEGORY_JOBS.release(uid, job_id)


@app.post("/api/ebay/move-store-category")
def move_store_category(payload: dict, request: Request) -> dict:
    """Put the ticked live listings on one shelf of the seller's eBay Store.

    `store_category_id` must be one of the account's own shelves (checked
    against the same cached GetStore the editor's picker reads), and the
    listings are the ticks — read by id, ownership enforced inside the read,
    never widened. Runs as a job; poll /api/bulk/status/{job_id}.
    """
    user = deps.signed_in_user(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    cat_id = str(payload.get("store_category_id") or "").strip()
    if not cat_id or cat_id == "0":
        raise HTTPException(400, "Pick a store category to move them to.")
    uid = user["id"]
    try:
        shelves = _store_categories(uid, creds["access_token"])
    except ebay_trading.NoStore as exc:
        raise HTTPException(
            400, "This eBay account doesn't have a Store, so there are no "
                 "store categories to move listings to.") from exc
    except ebay_trading.TradingError as exc:
        raise HTTPException(
            502, "We couldn't read your eBay Store's categories just now — "
                 "try again in a moment.") from exc
    shelf = next((c for c in shelves if str(c.get("id")) == cat_id), None)
    if not shelf:
        raise HTTPException(
            400, "That store category isn't in your eBay Store any more — "
                 "refresh and pick another.")
    cat_name = str(shelf.get("name") or shelf.get("path") or cat_id)
    ids = _ticked_ids(payload, "Pick at least one listing to move.")
    job_id = storage.new_session_id()
    joined = _STORE_CATEGORY_JOBS.reserve(uid, job_id)
    if joined:
        running, snap = joined
        return {"job_id": running, "running": True, "joined": True,
                "total": snap.get("total_items") or 0}
    try:
        records = _ticked_records(ids, uid)
        base_url = _base_url(request)
    except BaseException:
        _STORE_CATEGORY_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "store-category", "phase": "moving",
        "done": False, "error": None, "current": 0,
        "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_move_store_category_job,
                     args=(job_id, records, uid, creds, base_url, cat_id,
                           cat_name),
                     daemon=True).start()
    log.info("store-category %s: started for user=%s shelf=%s listings=%d",
             job_id, uid, cat_id, len(records))
    return {"job_id": job_id, "running": True, "total": len(records)}


# How many listings one enrich run touches. Far below the price cap above
# because the work per listing is a different order of magnitude: a Claude
# vision pass over that listing's photos (plus, for an imported one, a
# download of those photos first) and then an eBay revise. Whatever is left
# over comes back as `deferred` for the seller to run again.
BULK_ENRICH_CAP = int(os.getenv("BULK_ENRICH_CAP", "25") or "25")


def _bulk_caps() -> dict:
    """How many listings ONE tap on a suggestion group's bulk button reaches,
    keyed by the recommendation type that carries the button.

    A bulk action that names ids caps a single run and hands the remainder
    back as `deferred` (see the constants above). The dashboard had no way to
    know that, so it promised the whole group: a 46-listing "Fill in details"
    asked the seller to confirm 46, quoted the AI cost of 46 — and then ran 25
    and reported "1 of 25" against a group badge reading 46. The caps ride
    along with the recommendations so the group can say what this pass will
    actually do before the seller agrees to spend anything on it.

    "send_offers" is absent because its button is no longer capped: "Send
    offers…" runs /api/ebay/send-offers-all, which takes the whole group.
    Absent reads on the dashboard as "one run covers the badge", which is now
    the truth.
    """
    return {"specifics": BULK_ENRICH_CAP}


# The enrichment runs as a background job, one per account at a time: it
# spends AI credits per listing, and two tabs firing it at the same store
# would pay twice to fill the same blanks.
# user id -> job id of the enrich currently running for them.
_ENRICH_JOBS = _OneRunPerAccount()


def _drop_answered_missing_info(listing: Listing) -> int:
    """Drop the 'a human should check this' notes an enrichment has answered.

    `missing_info` is the whole reason the dashboard says "Fill in details",
    so a listing whose blanks were just filled has to stop asking — otherwise
    the button that filled them leaves its own suggestion on screen and reads
    as a no-op.

    A note is answered when an item specific (or the brand) of that name now
    holds a value: "exact model number" by a filled Model, "size" by Size.
    Whole words only — "Type" must not answer "typewriter model" — and a note
    nothing filled is KEPT, because a blank the AI could not settle is still
    a real one and silencing it would be the more expensive lie.

    Returns how many notes were settled.
    """
    filled = {s.name.strip().lower() for s in listing.item_specifics
              if (s.value or "").strip() and s.name.strip()}
    if (listing.brand or "").strip():
        filled.add("brand")
    kept = list(listing.missing_info)
    # _needs_a_category's own note, answered by the category it asked for:
    # the fill resolves one before it runs, and a draft that now has a
    # category must stop saying it has none.
    if str(listing.category_id or "").strip():
        kept = [note for note in kept if "ebay category" not in note.lower()]
    if filled:
        kept = [note for note in kept
                if not any(re.search(rf"\b{re.escape(name)}\b", note.lower())
                           for name in filled)]
    settled = len(listing.missing_info) - len(kept)
    listing.missing_info = kept
    return settled


def _enrich_one(rec: dict, uid: str, creds: Optional[dict], base_url: str,
                note_charge=None) -> dict:
    """Fill ONE listing's blanks: eBay's recommended item specifics for its
    category, read off its own photos, plus the maker double-check — the same
    enrichment a fresh AI draft gets, applied to a listing that is already
    live. Pushed to eBay when the listing is live, saved locally otherwise.

    `note_charge(receipts)` (optional) is told about the AI charge while it is
    outstanding, and told `None` once it has been settled in this process —
    so a restart mid-listing can pay back a charge that bought nothing rather
    than leaving the seller to spot it (see _settle_interrupted_jobs).

    Returns a bulk_actions outcome: {"ok": True, ...}, {"skip": reason}, or
    {"message": why it failed}.
    """
    rid = rec["id"]
    # Judged on the record as it is NOW, like every other bulk worker. The
    # jobs hand over what they read when the button was pressed, and "Finish
    # everything" is uncapped -- a listing can sell, be deleted or be edited
    # hours before the run reaches it. Acting on that copy re-downloaded a
    # sold listing's photos and wrote it back as live, recreated a deleted
    # one, and saved over the seller's edits.
    fresh = _owned_by(rid, uid)
    if fresh is None:
        return {"skip": "This listing was removed before the run reached it.",
                "needs_you": False}
    rec = fresh
    status = rec.get("status") or ""
    if status in ("sold", "ended"):
        # A settled listing is an archive record: its photos are purged on
        # sale, and eBay will not revise a finished item. Relist is the verb
        # for those, and it is a different suggestion.
        # Not the seller's to do: nobody can revise a finished eBay item.
        # Counted under "still need you" it was an errand that does not exist.
        return {"skip": "Sold and ended listings can't be revised.",
                "needs_you": False}
    if status in ("published", "live") and not creds:
        # Checked BEFORE the charge: filling in a live listing that we then
        # cannot revise leaves the buyer-facing page exactly as blank as it
        # was, and billing for that is billing for nothing the seller can see.
        return {"skip": "Connect eBay first — this one is live there."}
    # An imported listing's photos live on eBay, and the AI reads files, so
    # adopt them the way the editor does before it will open one. Adoption
    # WRITES the local filenames onto the record, which is why it happens
    # before the model is built: a Listing read a moment earlier carries an
    # empty `images`, and the save below would put that straight back over
    # the photos this just downloaded.
    _adopt_imported_images(rid, rec)
    listing = Listing(**(rec.get("listing") or {}))
    # Item specifics are per category, so a listing without one has nothing to
    # fill. Imported listings usually do carry eBay's own category; the ones
    # that don't get the same best-effort resolve a fresh draft gets, which is
    # what keeps this a one-click action instead of a detour through the editor.
    _resolve_category(listing)
    if not listing.category_id:
        return {"skip": "No eBay category yet — open it and pick one."}
    paths = _photos_for_fill(rid, listing, rec)
    if not paths:
        return {"skip": _NO_PHOTOS}

    before_brand = (listing.brand or "").strip()
    before = [(s.name, s.value) for s in listing.item_specifics]
    spent = deps.charge_uid(uid, "specifics")
    if note_charge:
        note_charge(tokens.receipts(spent))
    try:
        try:
            added = _enrich_listing(listing, paths)
        except Exception:
            tokens.refund(spent)
            raise
        if added is None:
            # The enrichment never ran (no taxonomy, no model, no aspects for
            # this category). `_enrich_listing` swallows its own failures, so
            # "didn't run" is the return value rather than an exception — and
            # nothing was earned, so the charge goes back.
            tokens.refund(spent)
            # Ours or eBay's, either way not theirs — there is no version of
            # this a seller fixes by opening the listing.
            return {"skip": "The AI couldn't read eBay's details for that "
                            "category.", "needs_you": False}
        settled = _drop_answered_missing_info(listing)
        filled = _specifics_filled(before, before_brand, listing)
        if not added and not settled:
            # The AI did run and found nothing the photos could answer, which
            # is a real (billable) answer — the same one the single-listing
            # autofill gives. What it is not is done.
            #
            # It IS, however, an answer worth keeping. `_enrich_listing`
            # stamped enriched_at, and saving that is what stops this listing
            # coming back in "Fill in details" tomorrow to be asked the same
            # question and give the same answer — the loop a seller reads,
            # correctly, as the button not working. Nothing else on the
            # listing changed, so there is nothing to push to eBay.
            if not listing_writes.save_fill(
                    rid, rec, listing, fallback_status=_sticky_status(rec),
                    user_id=uid, store=db):
                tokens.refund(spent)
                return {"message": listing_writes.FILL_NOT_SAVED}
            return {"skip": "Nothing the photos could answer — this one needs you."}

        if status in ("published", "live") and creds:
            # A revise carries only what is marked changed (see dirty_fields),
            # and this edit never passed through a save, so nothing marked it.
            # Unmarked, eBay would receive an empty revise: the record would
            # show the new specifics, the seller would be told it worked, and
            # the live listing would still be blank — the exact silence this
            # button exists to end.
            listing.mark_dirty("item_specifics")
            if (listing.brand or "").strip() != before_brand:
                listing.mark_dirty("brand")
            outcome = marketplaces.get("ebay").publish(
                PublishContext(session_id=rid, listing=listing, mode="live",
                               base_url=base_url, uid=uid, prev_record=rec),
                creds)
            if not outcome.ok:
                if _photos_block_revise(outcome):
                    # The fill is kept here and stays marked to send. It goes
                    # to eBay with the save that replaces the photos.
                    return {"skip": f"{_PHOTOS_TOO_SMALL} The details filled "
                                    "in here go with that save."}
                return {"message": outcome.message or "eBay rejected the new details."}
            return {"ok": True, "added": added, "settled": settled, "pushed": True,
                    "filled": filled}
        # A draft (or a seller with no eBay connection): the fill is still
        # worth keeping, it just has nowhere to go yet.
        if not listing_writes.save_fill(
                rid, rec, listing, fallback_status=_sticky_status(rec),
                user_id=uid, store=db):
            tokens.refund(spent)
            return {"message": listing_writes.FILL_NOT_SAVED}
        return {"ok": True, "added": added, "settled": settled, "pushed": False,
                "filled": filled}
    finally:
        # Settled either way by the time we get here: earned by a fill that
        # landed, or handed back above. Anything still recorded as outstanding
        # would be refunded a second time on the next boot.
        if note_charge:
            note_charge(None)


def _run_enrich_job(job_id: str, records: list[dict], uid: str,
                    creds: Optional[dict], base_url: str,
                    deferred: int = 0) -> None:
    """Background worker for "Enrich all". One vision pass per listing means a
    dozen of them take minutes — far longer than a browser (or the proxy in
    front of us) holds a request open — so this is a job the client polls, and
    every listing it finishes is saved as it goes rather than at the end."""
    result = bulk_actions.BulkResult()
    stopped = ""
    finished = 0
    try:
        for i, rec in enumerate(records):
            title = ((rec.get("listing") or {}).get("title")
                     or rec.get("title") or "this listing")
            jobstore.update(job_id, phase="enriching", current=i,
                            current_title=title[:80])
            try:
                outcome = _enrich_one(
                    rec, uid, creds, base_url,
                    note_charge=lambda r: jobstore.update(job_id, _refunds=r)) or {}
            except HTTPException as exc:
                # Out of AI credits (402) or logged out from under the job.
                # Whatever is already filled is filled; say where it stopped
                # instead of reporting the rest as failures.
                stopped = str(exc.detail)
                break
            except Exception as exc:  # noqa: BLE001 - one listing can't sink the run
                log.warning("enrich failed for %s: %s", rec.get("id"), exc)
                result.failed.append({"listing_id": rec.get("id") or "",
                                      "title": title, "message": str(exc)[:200]})
                finished = i + 1
                continue
            if outcome.get("skip"):
                result.skipped.append({
                    "listing_id": rec.get("id") or "", "title": title,
                    "message": outcome["skip"],
                    # Same field bulk_actions.run records, and for the same
                    # reason: a skip nobody can act on must not be counted as
                    # one the seller has to.
                    "needs_you": outcome.get("needs_you", True)})
            elif outcome.get("ok"):
                result.changed.append({"listing_id": rec.get("id") or "",
                                       "title": title,
                                       **{k: v for k, v in outcome.items() if k != "ok"}})
            else:
                result.failed.append({
                    "listing_id": rec.get("id") or "", "title": title,
                    "message": outcome.get("message") or "Couldn't fill this one in."})
            finished = i + 1
        filled = sum(int(c.get("added") or 0) for c in result.changed)
        log.info("bulk enrich %s: user=%s listings=%d changed=%d skipped=%d "
                 "failed=%d specifics=%d deferred=%d", job_id, uid, len(records),
                 len(result.changed), len(result.skipped), len(result.failed),
                 filled, deferred)
        jobstore.update(job_id, done=True, phase="done", current=finished,
                        result={"deferred": deferred, "filled": filled,
                                "stopped": stopped, **result.as_dict()})
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("enrich job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish filling these in. Try again in a moment — if "
            f"it keeps happening, quote {reference} to support."))
    finally:
        _ENRICH_JOBS.release(uid, job_id)


@app.post("/api/listings/enrich")
def enrich_listings(payload: dict, request: Request) -> dict:
    """Fill in the blanks on several listings at once — the dashboard's "Fill
    in details" group applied in one go instead of opening a dozen listings to
    make the same edit on each.

    Per listing: eBay's recommended item specifics for its category, read off
    its own photos, merged in WITHOUT touching anything the seller already
    wrote, and pushed to eBay when the listing is live.

    The caller names the listings (the group's own membership), so this can
    never widen to the seller's whole store — which matters more here than it
    does for a price drop, because every listing this touches spends AI
    credits. Returns {"job_id"} immediately; poll /api/bulk/status/{job_id}.
    """
    user = deps.signed_in_user(request)
    if not config.anthropic_ready():
        raise HTTPException(400, "ANTHROPIC_API_KEY not configured.")
    ids = _ticked_ids(payload, "Pick at least one listing to fill in.")
    deps.ai_gate(request, "draft", min(len(ids), BULK_ENRICH_CAP))
    uid = user["id"]
    # Check AND reserve in one critical section, the way the import route
    # does. Releasing the lock between the two let a double tap pass the
    # check twice -- both saw no job, both went off to read the listings,
    # both registered -- and the seller paid for the same blanks twice.
    job_id = storage.new_session_id()
    joined = _ENRICH_JOBS.reserve(uid, job_id)
    if joined:
        # Two tabs, or a double tap. Hand back the job already running
        # rather than paying a second time to fill the same blanks.
        return {"job_id": joined[0], "running": True, "total": 0,
                "deferred": 0}
    try:
        # Ownership is enforced inside the read, and an id the seller doesn't
        # own is simply absent from the answer (see db.get_listings).
        mine = db.get_listings(ids, uid)
        records, deferred = mine[:BULK_ENRICH_CAP], mine[BULK_ENRICH_CAP:]
        if not records:
            raise HTTPException(404, "None of those listings are here anymore.")
        creds = deps.ebay_creds_for(request)
        base_url = _base_url(request)
    except BaseException:
        # The reservation stands for a job that will never start; without
        # this the next press is told "already running" until the snapshot
        # is looked up and found missing.
        _ENRICH_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "enrich", "phase": "enriching", "done": False,
        "error": None, "current": 0, "total_items": len(records),
    }, uid=uid)
    threading.Thread(
        target=_run_enrich_job,
        args=(job_id, records, uid, creds, base_url, len(deferred)),
        daemon=True,
    ).start()
    log.info("bulk enrich %s: started for user=%s listings=%d deferred=%d",
             job_id, uid, len(records), len(deferred))
    return {"job_id": job_id, "running": True, "total": len(records),
            "deferred": len(deferred)}




def _accept_remaining_notes(rec: dict, uid: str) -> dict:
    """Record the seller's "these are fine" on ONE listing's leftover notes.

    `missing_info` is what the AI declined to invent — a measurement, a
    signature to confirm, an exact model number. No pass will ever answer
    those, so they used to sit on the dashboard as their own suggestion group
    that could only shrink one hand-checked listing at a time; on a store of
    203 that is not a to-do list, it is wallpaper. The group is gone and this
    is where its work went: the same press that fills a listing in also
    retires the notes that survived the fill.

    The notes are NOT deleted. The editor still shows them, and a buyer never
    saw them either way — `missing_info` is a note to the seller, never
    listing content. All that changes is that the dashboard stops asking,
    because the seller has answered. Nothing here reaches eBay: there is
    nothing in this to push.
    """
    rid = rec["id"]
    listing = Listing(**(rec.get("listing") or {}))
    notes = [n for n in (listing.missing_info or []) if str(n or "").strip()]
    if not notes:
        return {"noop": True}
    if str(listing.notes_accepted_at or "").strip():
        return {"noop": True}   # already answered; saying so again writes nothing
    listing.notes_accepted_at = datetime.now(timezone.utc).isoformat(
        timespec="seconds")
    # The stamp alone onto the row as it is now: `rec` is the run's read, and
    # writing it back whole undid whatever the seller saved since.
    saved = listing_writes.save_changes(
        rid, rec, listing.model_dump(), fallback_status=_sticky_status(rec),
        user_id=uid, store=db)
    if db.enabled() and not saved:
        return {"message": "Couldn't record that just now — try again in a "
                           "moment."}
    storage.save_listing(rid, listing_writes.as_listing(saved, listing))
    return {"ok": True, "accepted": len(notes)}


def _run_finish_job(job_id: str, records: list[dict], uid: str,
                    creds: Optional[dict], base_url: str) -> None:
    """Background worker for "Finish everything" — the whole suggestions list
    cleared in one press.

    Two things happen to each listing, and which ones depend only on whether
    the AI has read it before:

      * never enriched -> the full fill (a vision pass over its own photos,
        eBay's recommended item specifics merged in, pushed to the live
        listing). This is the "Fill in details" half, and it is what costs;
      * always, afterwards -> whatever notes are still outstanding are
        accepted. This is free, and it is the whole of what "Check details"
        used to ask the seller to do by hand, one listing at a time.

    The record is re-read between the two: the fill writes to it (and drops
    the notes it managed to answer), so the notes to accept are whatever
    genuinely survived the pass — never the ones it just settled.

    UNCAPPED, deliberately. Every other bulk action here takes a slice and
    hands back a `deferred` remainder, which is right for a button that says
    "Enrich all" on one group and wrong for one that says "finish this list":
    a seller with 308 outstanding does not want to press it thirteen times.
    It is a polled background job with a live progress line, so length costs
    nothing but time.
    """
    result = bulk_actions.BulkResult()
    stopped = ""
    finished = accepted = filled_total = 0
    try:
        for i, rec in enumerate(records):
            rid = rec.get("id") or ""
            title = ((rec.get("listing") or {}).get("title")
                     or rec.get("title") or "this listing")
            jobstore.update(job_id, phase="finishing", current=i,
                            current_title=title[:80])
            data = rec.get("listing") or {}
            # The AI half — only for listings it has never read. `enriched_at`
            # is the record of that (see Listing.enriched_at), and skipping
            # the ones that carry it is what keeps this button from charging
            # a second time for the same empty answer.
            if not str(data.get("enriched_at") or "").strip():
                try:
                    outcome = _enrich_one(
                        rec, uid, creds, base_url,
                        note_charge=lambda r: jobstore.update(job_id, _refunds=r)
                    ) or {}
                except HTTPException as exc:
                    # Out of AI credits (402) or logged out from under the job.
                    # Whatever is filled is filled; say where it stopped rather
                    # than reporting the rest as failures.
                    stopped = str(exc.detail)
                    break
                except Exception as exc:  # noqa: BLE001 - one listing can't sink the run
                    log.warning("finish: enrich failed for %s: %s", rid, exc)
                    result.failed.append({"listing_id": rid, "title": title,
                                          "message": str(exc)[:200]})
                    outcome = {}
                if outcome.get("skip"):
                    result.skipped.append({
                        "listing_id": rid, "title": title,
                        "message": outcome["skip"],
                        "needs_you": outcome.get("needs_you", True)})
                elif outcome.get("ok"):
                    filled_total += int(outcome.get("added") or 0)
                    result.changed.append({"listing_id": rid, "title": title,
                                           **{k: v for k, v in outcome.items()
                                              if k != "ok"}})
                elif outcome.get("message"):
                    result.failed.append({"listing_id": rid, "title": title,
                                          "message": outcome["message"]})
            # The notes half, for every listing either way — including one the
            # fill could not run on. A listing whose photos are gone still has
            # notes the seller has now answered, and leaving it on the list
            # would be this button failing at the one thing it promised.
            #
            # Re-read: the fill above just wrote to this record and dropped
            # the notes it answered, so `rec` is stale by exactly the field
            # this reads.
            # A listing that is gone (deleted, or no longer this seller's)
            # is skipped: `or rec` used to hand the stale copy on, and
            # accepting its notes WROTE it back -- a deleted listing returned.
            try:
                fresh = _owned_by(rid, uid)
            except Exception:  # noqa: BLE001 - a stale read, not a lost run
                fresh = None
            try:
                if fresh is not None and _accept_remaining_notes(fresh, uid).get("ok"):
                    accepted += 1
            except Exception as exc:  # noqa: BLE001 - one listing, not the run
                log.warning("finish: couldn't accept notes on %s: %s", rid, exc)
            finished = i + 1
        log.info("finish-all %s: user=%s listings=%d changed=%d skipped=%d "
                 "failed=%d specifics=%d accepted=%d", job_id, uid,
                 len(records), len(result.changed), len(result.skipped),
                 len(result.failed), filled_total, accepted)
        jobstore.update(job_id, done=True, phase="done", current=finished,
                        result={"deferred": 0, "filled": filled_total,
                                "accepted": accepted, "stopped": stopped,
                                **result.as_dict()})
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("finish-all job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish your list. Try again in a moment — if it "
            f"keeps happening, quote {reference} to support."))
    finally:
        _ENRICH_JOBS.release(uid, job_id)


def _suggestion_set(items: list[dict], creds: Optional[dict],
                    types: tuple[str, ...]) -> list[dict]:
    """The records in the dashboard's suggestion groups of `types`, all of
    them — what a group's "all" button acts on.

    Read off the SAME ranking the screen is built from (recommender.ranked,
    strongest rec per listing), so the button clears exactly the group the
    seller is looking at — no more, and nothing the screen isn't showing. A
    set assembled from its own rules would drift from the badge the moment
    either side changed.
    """
    metrics_by_id = _metrics_by_record_id(creds, items)
    recs = recommender.ranked(
        items, metrics_by_id=metrics_by_id,
        blanks_by_id=_blank_specifics_by_id(items),
        offer_eligible=_offer_eligible(creds, metrics_by_id))
    wanted = {r["listing_id"] for r in recs if r["type"] in types}
    return [it for it in items if it.get("id") in wanted]


@app.post("/api/listings/finish-all")
def finish_all(request: Request) -> dict:
    """Clear the whole "what to do next" list in one press: fill in every
    listing the AI has never read, push each to eBay, and accept whatever
    notes it left for a person on the ones it just read.

    Takes NO ids. Every other bulk route is handed the group's membership by
    the client, which is right when the client is naming a selection and
    wrong here: the recommendations payload is a capped slice per type, so a
    client-named set could only ever reach the rows it had been sent, and the
    seller pressing this one is asking for the number on the badge — all of
    it. The set is worked out here, from the same ranking the dashboard
    renders.

    Returns {"job_id"} immediately; poll /api/bulk/status/{job_id}.
    """
    user = deps.signed_in_user(request)
    if not config.anthropic_ready():
        raise HTTPException(400, "ANTHROPIC_API_KEY not configured.")
    deps.ai_gate(request, "draft")
    uid = user["id"]
    # Check AND reserve in one critical section, sharing the enrich route's
    # reservation: both spend AI credits on the same listings, and two of them
    # running at once would pay twice to fill the same blanks.
    job_id = storage.new_session_id()
    joined = _ENRICH_JOBS.reserve(uid, job_id)
    if joined:
        return {"job_id": joined[0], "running": True, "total": 0,
                "deferred": 0}
    try:
        items = db.list_listings(limit=LIST_CAP, user_id=uid,
                                 statuses=RECOMMENDABLE_STATUSES)
        creds = deps.ebay_creds_for(request)
        records = _suggestion_set(items, creds, FINISH_ALL_TYPES)
        if not records:
            raise HTTPException(400, "There's nothing left on your list.")
        base_url = _base_url(request)
    except BaseException:
        # The reservation stands for a job that will never start; without this
        # the next press is told "already running".
        _ENRICH_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "finish", "phase": "finishing", "done": False,
        "error": None, "current": 0, "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_finish_job,
                     args=(job_id, records, uid, creds, base_url),
                     daemon=True).start()
    log.info("finish-all %s: started for user=%s listings=%d",
             job_id, uid, len(records))
    return {"job_id": job_id, "running": True, "total": len(records),
            "deferred": 0}


@app.get("/api/listings/{listing_id}")
def get_listing(listing_id: str, request: Request) -> dict:
    rec = _owned_listing(listing_id, request)
    # Deliberately no photo adoption here. This used to download every remote
    # photo, write them to disk, upsert the row and start an R2 upload — on a
    # read. A prefetch, a retry, a crawler, a link preview or a double-click
    # each started that work, two opens raced over one directory, and a GET
    # could fail or bill storage for something the seller never asked for.
    # storage.py states the rule. Adoption is now POST prepare-for-editing.
    #
    # `conflicts` is the raw map on the record turned into something the
    # editor can render: what was held back from eBay and what the two sides
    # say. Pure formatting of data already in `rec`, so this stays a read.
    return {**rec,
            "conflicts": sync_merge.describe_conflicts(
                (rec.get("listing") or {}).get("conflicts"))}


@app.post("/api/listings/{listing_id}/prepare-for-editing")
def prepare_for_editing(listing_id: str, request: Request) -> dict:
    """Copy an imported listing's eBay-hosted photos into app storage.

    The editor works only on images the app owns — ebayimg URLs never reach
    it — so this has to happen before an imported listing can be edited. It
    used to happen invisibly on the first GET; now the seller asks for it,
    which is what makes the cost (up to 24 downloads and 48 files) something
    they chose.

    Idempotent: a listing whose photos are already local is reported ready
    without fetching anything.
    """
    rec = _owned_listing(listing_id, request)
    names = _adopt_imported_images(listing_id, rec)
    return {"ok": True, "images": names,
            "listing": (rec.get("listing") or {})}


@app.post("/api/listings/{listing_id}/resolve-conflict")
def resolve_conflict(listing_id: str, payload: dict, request: Request) -> dict:
    """Settle one field the seller and eBay both changed.

    The sync records these and sends neither value, which is right — picking
    one silently is how a Seller Hub fix gets overwritten. What was missing is
    the way to answer. Until this exists, a conflicted field is an edit that
    never reaches eBay and never explains itself.

    `choice` is "mine" or "ebay". Keeping the local value queues it for the
    next revise, so answering actually pushes it; taking eBay's writes it in
    and asks for nothing. Either way the base moves to eBay's current value —
    see services/sync_merge.resolve for why that is true even for "mine".
    """
    rec = _owned_listing(listing_id, request)

    listing = Listing(**(rec.get("listing") or {}))
    try:
        sync_merge.resolve(listing, str(payload.get("field", "")),
                           str(payload.get("choice", "")))
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    data = listing.model_dump()
    # Strict, unlike the ordinary save: an answer the seller gave that did not
    # commit must not be reported as settled. They would move on believing the
    # question closed and find the same one waiting after the next sync -- and
    # a "keep mine" that never persisted means their value is still not going
    # to eBay, which is the silence this whole route exists to end.
    #
    # Only when a database is configured at all: without one, disk below IS
    # the record, and the row this could not write does not exist to want.
    # Only what the answer changed (the field, its base, the conflict and the
    # mark) goes onto the row as it is now: a price saved on another device
    # since the read above stays.
    revision: dict = {}
    if db.enabled():
        saved = listing_writes.save_changes(
            listing_id, rec, data, fallback_status=rec.get("status"),
            user_id=rec.get("user_id"), store=db)
        if not saved:
            raise errors.StorageUnavailable(
                "Couldn't save that choice just now. Try again in a moment.")
        listing = listing_writes.as_listing(saved, listing)
        data = listing.model_dump()
        # The editor keeps the copy this answer hands back; without the
        # revision it moved to, the editor's next If-Match save is refused
        # over the seller's own answer.
        revision = listing_writes.revision_of(saved)
    storage.save_listing(listing_id, listing)
    return {"ok": True, "listing": data, **revision,
            "conflicts": sync_merge.describe_conflicts(listing.conflicts),
            "message": ("Saved. It'll go to eBay the next time you update "
                        "this listing."
                        if payload.get("choice") == "mine"
                        else "Saved — this listing now matches eBay.")}


def _reachable(listing_id: str, names: list[str]) -> bool:
    """Is at least one of these photos still somewhere we can get it from?

    The names on a record and the files behind them are two different facts,
    and adoption used to conflate them: a record carrying `images` was taken
    as a record whose photos are here, so it returned those names and fetched
    nothing. That holds right up until the reclaim pass frees the local copies
    (_offload_to_r2) — after which the names are still on the record, the
    files are not, and "ready" is a claim about a listing with no photos on it.

    One HEAD against the bucket answers it without pulling anything back; the
    caller re-downloads from eBay when this says no. Cheap enough to ask on
    every adoption, and a listing whose first photo is present has not been
    offloaded, so the common path costs a single stat."""
    opt_dir = storage.optimized_dir(listing_id)
    for n in names:
        if (opt_dir / n).is_file():
            return True
    if not objstore.enabled():
        return False
    return any(objstore.exists(objstore.key_for(listing_id, n)) for n in names)


def _adopt_imported_images(listing_id: str, rec: dict) -> list[str]:
    """Copy an imported eBay listing's EPS-hosted photos into app storage so
    they're editable exactly like uploaded ones (the app owns every editable
    image; ebayimg URLs never reach the browser editor). Returns the local
    filenames, or [] when there was nothing to do.

    Best-effort: on failure the record is left unchanged and the UI falls back
    to the read-only eBay photo strip."""
    listing = rec.get("listing") or {}
    if (listing.get("source") or "") != "ebay" or not listing.get("image_urls"):
        return []
    if listing.get("images") and _reachable(listing_id, listing["images"]):
        return list(listing["images"])
    if (rec.get("status") or "") == "sold":
        # Archived — its session dir is purged on sale; adopting here would
        # re-download photos for a listing that can't be edited anyway.
        return []
    with _adopt_lock(listing_id):
        # Decided again on the row as it is now: a run that held the lock may
        # have adopted the photos while this one waited, and its files are
        # exactly what the clear below would otherwise remove.
        try:
            fresh = db.get_listing(listing_id) if db.enabled() else None
        except errors.StorageUnavailable:
            fresh = None
        mine = (fresh or {}).get("listing") or {}
        if mine.get("images") and _reachable(listing_id, mine["images"]):
            rec["listing"] = dict(mine)
            return list(mine["images"])
        return _adopt_locked(listing_id, rec, listing)


# One adoption at a time per listing. Adoption clears whatever in the folder
# no import vouched for before it downloads again, and four paths adopt (the
# editor, a bulk fill, end-and-relist, a crosspost): two at once had the
# second clear the files the first was still writing.
_adopt_locks: dict[str, threading.Lock] = {}
_adopt_locks_guard = threading.Lock()


def _adopt_lock(listing_id: str) -> threading.Lock:
    with _adopt_locks_guard:
        if len(_adopt_locks) > 4096:
            for k in [k for k, v in _adopt_locks.items() if not v.locked()]:
                _adopt_locks.pop(k, None)
        return _adopt_locks.setdefault(listing_id, threading.Lock())


def _adopt_locked(listing_id: str, rec: dict, listing: dict) -> list[str]:
    """_adopt_imported_images' download and write, under its lock."""
    # A previous run may have imported the files but failed the DB write:
    # reuse exactly the files that import vouched for (its manifest), and
    # nothing else that happens to be in the folder -- an `ebay-<item>`
    # folder name is predictable, so a file nobody imported is never adopted
    # as this seller's photo. Whatever is not vouched for is removed before
    # the photos are fetched from eBay again.
    names = image_import.trusted_local(listing_id)
    image_import.clear_untrusted(listing_id, names)
    if not names:
        names = image_import.import_listing_images(listing_id,
                                                   listing["image_urls"])
    if not names:
        return []
    # Mirror to R2 like uploads do — otherwise imported listings are the one
    # kind of session the offload sweep can never free from the volume.
    deps.in_background(objstore.upload_optimized, listing_id,
                       storage.optimized_dir(listing_id), names,
                       what="adopted-import R2 push")
    before = listing_writes.snapshot(rec)
    listing["images"] = names
    rec["listing"] = listing
    try:
        # The photo names alone onto the row as it is now: the download takes
        # a while, and writing the early read back whole undid an edit, a
        # sale or a publish that landed meanwhile.
        saved = listing_writes.save_changes(
            listing_id, before, listing,
            fallback_status=rec.get("status") or "published",
            user_id=rec.get("user_id"), store=db)
        if isinstance(saved, dict) and saved:
            listing = dict(saved)
            rec["listing"] = listing
        storage.save_listing(listing_id, Listing(
            **{k: v for k, v in listing.items() if k in Listing.model_fields}))
    except Exception as exc:  # noqa: BLE001 - files are on disk; a retry redoes the DB
        log.warning("image import: couldn't persist adopted photos for %s: %s",
                    listing_id, exc)
    return names


# Fields that describe THIS sale and THIS eBay item, and so must never ride
# along into the fresh draft a relist creates: carrying any of them over
# would make the copy look like the sold listing it came from — and let a
# publish try to revise an eBay item that is already finished.
_SALE_ONLY_FIELDS = {
    "ebay_listing_id": "", "sku": "", "source": "", "ebay_start_time": "",
    "view_url": "", "watch_count": 0, "sold_quantity": 0,
    "sold_price": None, "sold_at": "",
    # `sold_at`'s sibling, and the one that was missed. The draft this makes
    # has never been listed, so it has never ended -- and carrying the old
    # date is not merely untidy, it DELETES the new listing: stamp_ended never
    # overwrites an `ended_at` it already finds (so the new listing keeps the
    # old date when it ends), and grace_expired measures ENDED_GRACE_DAYS from
    # it. An original that ended more than 30 days ago therefore takes its
    # relist with it -- record dropped and photos purged, local and R2, within
    # minutes of the new listing ending, instead of the grace period the
    # seller is owed. Relisting from the Inactive tab is exactly the path that
    # hits this.
    "ended_at": "",
    # A markdown made on the listing that has already sold. Carried over, it
    # would buy the NEW listing three weeks of silence from a price nudge it
    # has done nothing to earn — the new draft is priced from scratch.
    "price_lowered_at": "",
}


@app.post("/api/listings/{listing_id}/relist")
def relist_listing(listing_id: str, request: Request) -> dict:
    """Copy a settled (sold / ended) listing into a BRAND-NEW draft.

    A sold listing is an archive record: what one finished sale was. The app
    no longer lets it be edited back onto eBay (/api/publish refuses it), so
    selling another of the same item is a NEW listing — which is what this
    makes. The draft carries the copy, the specifics and whatever photos
    survive; every field belonging to the finished sale (item id, sale price,
    sale date, per-marketplace state) is cleared. The sold record itself is
    left exactly as it was.

    Photos: a sale purges the session's images to reclaim storage, so a
    relist of an app-created listing usually starts with none — `photos: 0`
    says so, and the editor opens on the upload card. Listings imported from
    eBay keep their eBay-hosted `image_urls`, which the copy carries as-is.
    """
    rec = _owned_listing(listing_id, request)
    uid = deps.uid(request)
    new_id, listing, copied = _clone_listing(listing_id, rec, uid)
    log.info("relist: %s -> new draft %s (%d photo(s), %d eBay-hosted) user=%s",
             listing_id, new_id, len(copied), len(listing.image_urls or []), uid)
    return {"ok": True, "id": new_id, "from": listing_id,
            "photos": len(copied) + len(listing.image_urls or []),
            "listing": listing.model_dump()}


def _clone_listing(listing_id: str, rec: dict,
                   uid: Optional[str]) -> tuple[str, Listing, list[str]]:
    """Copy one record into a BRAND-NEW draft; the ownership check is the
    caller's. Returns (new id, the draft, the photo names copied).

    The body of the relist route, shared with End and Relist, which makes the
    same copy of a listing that is still live: every field belonging to the
    old listing's life on eBay is cleared, the photos are copied, and the
    original is left exactly as it was.
    """
    data = dict(rec.get("listing") or {})
    data.update(_SALE_ONLY_FIELDS)
    data["marketplaces"] = marketplace_state.carry_live_others(
        data.get("marketplaces") or {})
    # The AI's confidence in the ORIGINAL draft, from before the seller
    # reviewed it, published it and sold it. Carried over, "AI: low" would sit
    # on the new draft's card as a verdict on copy that has already sold once.
    data["ai_confidence"] = ""
    # The old item's sync bookkeeping, which _DUPLICATE_CLEARED already drops
    # for a duplicate: carried here, the new draft opened with the old item's
    # conflicts, the next sync diffed it against the OLD item's shadow, offer
    # nudges stayed silenced, and its video entries named files this copy
    # never made.
    data.update({"dirty_fields": [], "remote_shadow": {}, "conflicts": {},
                 "offer_sent_at": "", "publish_error": "", "videos": []})
    listing = Listing(**{k: v for k, v in data.items() if k in Listing.model_fields})

    new_id = storage.new_session_id()
    # Photos are COPIED, never moved: the sold record keeps whatever it still
    # has, and a copy that fails leaves the seller a draft to re-upload into
    # rather than no draft at all.
    src_dir = storage.optimized_dir(listing_id)
    names = [n for n in (listing.images or storage.list_optimized(listing_id))
             if (src_dir / n).is_file()]
    copied: list[str] = []
    if names:
        dst_dir = storage.optimized_dir(new_id)
        dst_dir.mkdir(parents=True, exist_ok=True)
        for name in names:
            try:
                shutil.copyfile(src_dir / name, dst_dir / name)
            except OSError as exc:
                raise HTTPException(
                    507, "The server is out of storage space — try again shortly.") from exc
            copied.append(name)
        objstore.upload_optimized(new_id, dst_dir, copied)
    listing.images = copied

    _save_new_draft(new_id, listing, uid)
    return new_id, listing, copied


def _save_new_draft(new_id: str, listing: Listing, uid: Optional[str]) -> None:
    """Write a brand-new draft to the volume and to its row, or raise.

    The rule merge_listings states, at lower stakes: nothing is deleted here,
    but answering with a new draft id that is not in the store sends the
    client to a listing that does not exist. Shared by relist, duplicate and
    split, the three routes that mint a draft from another listing.
    """
    storage.save_listing(new_id, listing)
    landed = db.upsert_listing(new_id, listing.model_dump(),
                               status="draft", user_id=uid)
    if db.enabled() and not landed:
        raise errors.StorageUnavailable(
            "Couldn't create the new draft just now. Try again in a moment.")


# Everything a duplicate starts WITHOUT. The sale-only fields above, and on
# top of them every piece of state the app keeps about a listing's life on
# a marketplace: where it is live (a relist deliberately carries a live Etsy
# copy over; a duplicate is a second item and must not claim the first one's
# Etsy listing), its video (eBay reviews one per listing, and a copy would
# be a second review of the same file), the sync's bookkeeping, and the
# AI's verdict on a draft that has since been read and edited.
_DUPLICATE_CLEARED = {
    **_SALE_ONLY_FIELDS,
    "marketplaces": {}, "videos": [], "dirty_fields": [], "remote_shadow": {},
    "conflicts": {}, "ai_confidence": "", "offer_sent_at": "",
}


def _copy_photos(src_id: str, new_id: str, names: list[str]) -> list[str]:
    """Copy a listing's optimized photos into a new session, by name.

    From disk when the file is there; from R2 when it has been offloaded
    (housekeeping frees local copies of anything the bucket holds, so a
    listing that has sat for a while may have none of its photos on disk).
    relist's copy reads the disk only, which is right for a sale -- selling
    purges the photos everywhere -- and wrong for a duplicate, whose point
    is to start with the same photos. A photo found nowhere is skipped, not
    fatal: the seller gets a draft missing one photo rather than no draft.
    Returns the names copied, in the listing's order.
    """
    src_dir = storage.optimized_dir(src_id)
    dst_dir = storage.optimized_dir(new_id)
    copied: list[str] = []
    for name in names:
        # The same containment every name-taking route gets: these come from a
        # stored record, and a "../" name would copy a file from outside the
        # session into one /media serves.
        if (_photo_path(src_id, name, create=False) is None
                or _photo_path(new_id, name, create=False) is None):
            continue
        src = src_dir / name
        dst = dst_dir / name
        try:
            if src.is_file():
                dst_dir.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(src, dst)
            elif not objstore.restore(objstore.key_for(src_id, name), dst):
                continue
        except OSError as exc:
            raise HTTPException(
                507, "The server is out of storage space — try again shortly.") from exc
        copied.append(name)
    if copied:
        objstore.upload_optimized(new_id, dst_dir, copied)
    return copied


@app.post("/api/listings/{listing_id}/duplicate")
def duplicate_listing(listing_id: str, request: Request) -> dict:
    """Copy ANY listing -- draft, live, ended or sold -- into a brand-new draft.

    "Sell similar", for the seller with a second of the same thing: the
    title, price, condition, specifics, description, shipping and photos ride
    along, and nothing that belongs to the first listing's life on a
    marketplace does (see _DUPLICATE_CLEARED). The original is left exactly
    as it was. The draft opens with `confidence` unset on the client, so the
    paid specifics fill does not run again over specifics that are already
    filled.

    Photos are copied, from disk or from R2, so the copy is ours: once a
    file has been copied the eBay-hosted `image_urls` an imported listing
    carries are dropped, because a draft that has the files does not need
    the fallback strip and the editor would otherwise show both.
    """
    rec = _owned_listing(listing_id, request)
    uid = deps.uid(request)
    data = dict(rec.get("listing") or {})
    data.update(_DUPLICATE_CLEARED)
    listing = Listing(**{k: v for k, v in data.items() if k in Listing.model_fields})

    new_id = storage.new_session_id()
    copied = _copy_photos(listing_id, new_id,
                          list(listing.images or storage.list_optimized(listing_id)))
    listing.images = copied
    if copied:
        listing.image_urls = []
    _save_new_draft(new_id, listing, uid)
    log.info("duplicate: %s -> new draft %s (%d photo(s)) user=%s",
             listing_id, new_id, len(copied), uid)
    return {"ok": True, "id": new_id, "from": listing_id,
            "photos": len(copied) + len(listing.image_urls or []),
            "listing": listing.model_dump()}


# What a draft split leaves on the new draft while the AI writes it: the
# photos, and the fields that are about the SELLER rather than the item, so
# the second listing publishes with the same shipping and store category the
# first one had before the seller got to it. Nothing that describes the item
# -- that is what the identify chain is for, and the title it would copy was
# written for both items.
_SPLIT_CARRIED_FIELDS = (
    "fulfillment_policy_id", "return_policy_id",
    "store_category_id", "store_category_name", "currency", "quantity",
    "package_weight_lb", "package_weight_oz", "promote", "ad_rate_percent",
)


def _unlink_optimized(session_id: str, name: str) -> None:
    """Take one optimized photo's bytes off the volume and out of the R2
    mirror, once nothing refers to them any more. Best-effort: the listing
    has already been saved without the photo, and a file that outlives it is
    a tidiness problem for the reclaim pass, not the seller's."""
    path = _photo_path(session_id, name)
    if path is None:
        return
    try:
        if path.is_file():
            path.unlink()
    except OSError as exc:
        log.info("split: couldn't drop %s from %s: %s", name, session_id, exc)
    if objstore.enabled():
        deps.in_background(objstore.delete, objstore.key_for(session_id, name),
                           what="split R2 delete")


@app.post("/api/listings/{listing_id}/split")
def split_listing(listing_id: str, req: SplitListingRequest,
                  request: Request) -> dict:
    """Split a draft written for two items into two drafts.

    The fix for the uploader's bulk toggle left off: every photo of two items
    went into one upload, and the AI wrote one listing describing both. The
    seller names the photos that belong to the OTHER item (`photos`, by file
    name as in Listing.images); those move to a brand-new draft -- copied
    over and taken off this one -- and the identify chain writes that draft
    from them. With `redraft` (the default) the chain runs over the photos
    this listing keeps as well, because its title and description were
    written for both; off, this listing only loses the photos and keeps its
    text.

    Drafts only. A live listing's photos are the real listing's photos, and
    taking half of them away is a revision the seller would make on purpose
    in the editor, with Update Live Listing, not through a split.

    Both chains are charged for up front like /api/identify-async, so a broke
    caller gets its 402 before a photo has moved. The new draft lands as a
    stub (its photos and the seller-side fields of this one) the moment this
    returns, so it is in Drafts while the AI writes it; the drafts' jobs are
    returned to poll (`jobs.new`, and `jobs.original` with `redraft`).
    """
    if not config.vision_ready():
        raise HTTPException(400, NO_VISION_BACKEND)
    rec = _owned_listing(listing_id, request)
    uid = deps.uid(request)
    if (rec.get("status") or "draft") not in ("draft", "dry_run"):
        raise HTTPException(
            409, "Only a draft can be split. This listing is on a marketplace "
                 "— end it first, or duplicate it and edit the copy.")
    data = dict(rec.get("listing") or {})
    images = [str(n) for n in (data.get("images") or [])] \
        or storage.list_optimized(listing_id)
    wanted = {str(n).strip() for n in (req.photos or [])}
    picked = [n for n in images if n in wanted]
    if not picked:
        raise HTTPException(
            400, "Pick at least one photo for the other item.")
    if len(picked) >= len(images):
        raise HTTPException(
            400, "Leave at least one photo on this listing — a draft with "
                 "none can't be written.")

    # Charged before anything moves, like every identify: a 402 here costs
    # nothing, where one after the photos had moved would leave the seller
    # with a draft nobody is going to write.
    deps.ai_gate(request, "draft", 2 if req.redraft else 1)
    spent_new = deps.charge_ai(request, "identify")
    spent_old = None
    if req.redraft:
        try:
            spent_old = deps.charge_ai(request, "identify")
        except HTTPException:
            tokens.refund(spent_new)
            raise

    def _undo_charges() -> None:
        tokens.refund(spent_new)
        tokens.refund(spent_old)

    new_id = storage.new_session_id()
    try:
        copied = _copy_photos(listing_id, new_id, picked)
    except HTTPException:
        _undo_charges()
        raise
    if not copied:
        _undo_charges()
        raise HTTPException(
            409, "Those photos aren't on the server any more — reload the "
                 "listing and try again.")
    # The notes the seller gave the first draft are about the pile both items
    # came from, so the new draft inherits them; what they said about THIS
    # item is written beside them, the way the guidance step does.
    storage.save_notes(new_id, storage.load_notes(listing_id))
    storage.save_item_notes(new_id, listing_prompt.clean_item_notes(req.notes))

    # Off this listing: its order first (the row is the truth), and only then
    # the bytes, so a save that cannot be written deletes nothing. Same order
    # as _drop_optimized_image, for the same reason.
    moved = set(copied)
    remaining = [n for n in images if n not in moved]
    try:
        remaining = _save_image_order(listing_id, rec, remaining, uid)
    except Exception:
        _undo_charges()
        storage.purge_session(new_id)
        raise
    for name in copied:
        _unlink_optimized(listing_id, name)
    if req.redraft and req.keep_notes is not None:
        storage.save_item_notes(
            listing_id, listing_prompt.clean_item_notes(req.keep_notes))

    carried = {k: data[k] for k in _SPLIT_CARRIED_FIELDS
               if k in data and k in Listing.model_fields}
    stub = Listing(**carried, images=copied)
    try:
        _save_new_draft(new_id, stub, uid)
    except errors.StorageUnavailable:
        _undo_charges()
        raise
    # The stub carried these, but the identify job saves a fresh draft over
    # it -- so they are handed to the job as well, or the second listing
    # lost its shipping, store shelf and promotion the moment it was written.
    jobs = {"new": _start_identify_job(new_id, uid, spent_new, carry=carried)}
    if req.redraft:
        # The original keeps what is the seller's, not the AI's: the same
        # settings, plus what they paid and the video still on it.
        keep = {**carried, **{k: data[k] for k in ("purchase_price", "videos")
                              if k in data}}
        jobs["original"] = _start_identify_job(listing_id, uid, spent_old,
                                               carry=keep)
    log.info("split: %s -> new draft %s (%d photo(s) moved, %d kept, "
             "redraft=%s) user=%s", listing_id, new_id, len(copied),
             len(remaining), req.redraft, uid)
    return {"ok": True, "id": new_id, "from": listing_id,
            "photos": len(copied), "remaining": remaining,
            "listing": stub.model_dump(), "jobs": jobs}


@app.delete("/api/listings/{listing_id}")
def delete_listing(listing_id: str, request: Request) -> dict:
    """Remove a saved listing/draft and clean up its files. A missing (or
    not-owned) listing is a 404. One DB round-trip — delete_listing does its
    own ownership check — and the disk/R2 cleanup runs in the background, so
    the button doesn't hang on a cold database + file I/O."""
    if not db.delete_listing(listing_id, deps.uid(request)):
        raise HTTPException(404, "Listing not found")
    deps.in_background(_purge_session_images_best_effort, listing_id,
                       what="delete cleanup")
    log.info("listing deleted: id=%s user=%s", listing_id, deps.uid(request))
    return {"ok": True}


@app.post("/api/listings/bulk-delete")
def bulk_delete_listings(payload: dict, request: Request) -> dict:
    """Mass-delete listings (drafts) in ONE request: each id is deleted with
    the same per-row ownership check as the single delete; file/R2 cleanup for
    all of them runs in the background. Ids that don't exist or aren't owned
    are skipped and reported back."""
    ids = [str(s).strip() for s in (payload.get("ids") or []) if str(s).strip()]
    ids = list(dict.fromkeys(ids))[:200]
    if not ids:
        raise HTTPException(400, "No listings selected.")
    uid = deps.uid(request)
    # Each id on its own: the documented behaviour is that ids which do not
    # exist or are not owned are skipped and reported back, and a row the
    # database refused belongs in the same list rather than sinking the other
    # nineteen. What must not happen -- and is why the reader below is
    # separate -- is that one being reported as "not yours".
    deleted = []
    refused = []
    for lid in ids:
        try:
            if db.delete_listing(lid, uid):
                deleted.append(lid)
        except errors.StorageUnavailable as exc:
            log.warning("bulk delete: couldn't remove %s: %s", lid, exc)
            refused.append(lid)
    for lid in deleted:
        deps.in_background(_purge_session_images_best_effort, lid,
                           what="bulk-delete cleanup")
    log.info("bulk delete: %d/%d removed user=%s", len(deleted), len(ids), uid)
    # `refused` is the subset of `skipped` the database turned away (try
    # again), as against ids that are gone or not this seller's.
    return {"ok": True, "deleted": deleted,
            "skipped": [i for i in ids if i not in deleted],
            "refused": refused}


# --- Merging duplicate drafts ------------------------------------------------
# One item photographed twice leaves a bulk batch as two half-right drafts, so
# consolidating them is a decision, not a button: which draft is the master,
# and — where the drafts disagree — whose entry survives. Both steps run the
# same validation and the same field walk (services/listing_merge.py), so the
# review screen can promise exactly what the merge delivers.

def _merge_ids(payload: dict, request: Request) -> tuple[str, list[str]]:
    """The master and the drafts being consolidated into it, ownership-checked.
    The master is never also a source, and a draft named twice is one draft."""
    target_id = str(payload.get("target_id") or "").strip()
    raw_sources = [str(s).strip() for s in (payload.get("source_ids") or [])]
    source_ids = [s for s in dict.fromkeys(raw_sources) if s and s != target_id]
    if not target_id or not source_ids:
        raise HTTPException(400, "Pick a target and at least one duplicate to merge.")
    deps.assert_session_owner(target_id, request)
    for sid in source_ids:
        deps.assert_session_owner(sid, request)
    return target_id, source_ids


def _merge_records(target_id: str,
                   source_ids: list[str]) -> tuple[dict, list[tuple[str, dict]]]:
    """The master's record, and each draft to consolidate in merge order.

    A live listing is refused at either end: as the master because a published
    listing is not a draft to pour photos into, as a source because merging
    deletes it here while it stays up on eBay with nothing left pointing at it.
    """
    trec = db.get_listing(target_id)
    if not trec:
        raise HTTPException(404, "Listing not found")
    if trec.get("status") in ("published", "live"):
        raise HTTPException(400, "Merge into a draft — this target is already live on eBay.")
    sources: list[tuple[str, dict]] = []
    for sid in source_ids:
        srec = db.get_listing(sid) or {}
        if srec.get("status") in ("published", "live"):
            raise HTTPException(
                400, "One of the drafts you picked is already live on eBay — "
                     "end that listing first, then merge.")
        sources.append((sid, srec.get("listing") or {}))
    return trec, sources


def _merge_row(listing_id: str, data: dict) -> dict:
    """One draft as the review screen lists it."""
    return {"listing_id": listing_id,
            "title": str(data.get("title") or "").strip(),
            "photos": len(data.get("images") or storage.list_optimized(listing_id))}


@app.post("/api/listings/merge/preview")
def merge_listings_preview(payload: dict, request: Request) -> dict:
    """A merge, worked out but not performed: with `target_id` as the master,
    every field these drafts disagree about — each entry on offer and which
    draft it came from — plus the blanks on the master a duplicate can fill in.

    Writes nothing. The seller's answers go to /api/listings/merge as
    `field_choices`, and re-previewing with a different `target_id` is how the
    master changes."""
    target_id, source_ids = _merge_ids(payload, request)
    trec, sources = _merge_records(target_id, source_ids)
    tdata = trec.get("listing") or {}
    consolidating = [_merge_row(sid, data) for sid, data in sources]
    return {"ok": True, "target_id": target_id,
            "target": _merge_row(target_id, tdata),
            "sources": consolidating,
            "added_photos": sum(row["photos"] for row in consolidating),
            **listing_merge.review([(target_id, tdata), *sources])}


@app.post("/api/listings/merge")
def merge_listings(payload: dict, request: Request) -> dict:
    """Merge duplicate drafts into one listing. `target_id` names the master:
    every source listing's photos are appended to it (order preserved), the
    fields named in `field_choices` ({field key: the listing id whose entry
    wins}, both straight out of /api/listings/merge/preview) are written over
    the master's, any field the master left blank is filled from the first
    duplicate that has one, and the sources are then deleted (DB + disk + R2).
    The fix-up for bulk grouping splitting one item's photos into several
    draft listings.

    Sent without `field_choices` — every client from before the review step —
    each of the master's own entries stands, exactly as it used to; only its
    blanks fill in."""
    target_id, source_ids = _merge_ids(payload, request)
    trec, sources = _merge_records(target_id, source_ids)
    uid = deps.uid(request)

    data, applied = listing_merge.resolve(
        [(target_id, trec.get("listing") or {}), *sources],
        payload.get("field_choices"))
    listing = Listing(**data)
    tdir = storage.optimized_dir(target_id)
    tdir.mkdir(parents=True, exist_ok=True)

    base = list(listing.images) or storage.list_optimized(target_id)
    nxt = max((storage.image_index(n)
               for n in base + storage.list_optimized(target_id)), default=-1) + 1
    added: list[str] = []
    for sid, s_listing in sources:
        for n in (s_listing.get("images") or storage.list_optimized(sid)):
            # _photo_path, not `sdir / n`: these names come from the stored
            # record's raw dict, which never passed Listing's name guard if it
            # was saved before that existed -- and the copy below lands under
            # a server-minted name that /media serves to anyone.
            src = _photo_path(sid, n, create=False)
            if src is None or not src.is_file():
                continue  # photo already lost from disk — skip, keep merging
            dst_name = f"img_{nxt:03d}.jpg"
            try:
                shutil.copyfile(src, tdir / dst_name)
            except OSError as exc:
                raise HTTPException(
                    507, "The server is out of storage space — try again shortly.") from exc
            added.append(dst_name)
            nxt += 1

    listing.images = base + added
    if added:
        objstore.upload_optimized(target_id, tdir, added)
    # BEFORE the destructive half, and checked. db.upsert_listing swallows its
    # failures by design, so this write could fail while the deletes below
    # went ahead regardless -- leaving the seller with the sources gone, their
    # photos purged, the master still on its pre-merge record, and `ok: true`
    # on the screen. Unlike almost everything else here that is not
    # recoverable by trying again: there is nothing left to try it on.
    #
    # The order is the fix, not the check. Same strict rule as PATCH
    # /api/listings/{id}, applied where it decides whether anything may be
    # deleted at all.
    #
    # Only what the merge changed goes onto the master as it is now (its
    # photos, the fields it filled or was told to take), so a price saved on
    # another device while the photos were copied stays, and so does a
    # publish that landed meanwhile; "draft" still settles a dry run.
    landed = listing_writes.save_changes(
        target_id, trec, listing.model_dump(), status="draft",
        fallback_status="draft", user_id=uid, store=db)
    # Called unconditionally and only ENFORCED when there is a database:
    # `db.enabled() and not db.upsert_listing(...)` short-circuits, so
    # without one the write never happens at all. Here that would skip the
    # save and still delete the sources.
    if db.enabled() and not landed:
        raise errors.StorageUnavailable(
            "Couldn't save the merged listing just now, so nothing was "
            "merged or removed. Try again in a moment.")
    listing = listing_writes.as_listing(landed, listing)
    storage.save_listing(target_id, listing)
    # Sources are consumed: remove their records and reclaim their storage.
    #
    # `removed` is a list the client ACTS on — it drops those cards — so it
    # reports the deletes that actually happened rather than the ones that
    # were attempted. A source whose delete failed is still a real listing;
    # saying it is gone hides a duplicate the seller was told had been
    # consumed. Its photos stay too: they are the only copy left of it.
    removed: list[str] = []
    for sid in source_ids:
        try:
            removed_it = db.delete_listing(sid, uid)
        except errors.StorageUnavailable as exc:
            # Same outcome as a refusal: the source and its photos stay, and
            # the caller is told which ones did not go. Raising here would
            # abandon the sources after this one with the merge already
            # committed.
            log.warning("merge: couldn't remove source %s: %s", sid, exc)
            removed_it = False
        if not removed_it:
            log.warning("merge: couldn't remove source %s — leaving it and "
                        "its photos alone", sid)
            continue
        removed.append(sid)
        _purge_session_images_best_effort(sid)
    log.info("merged %d/%d listing(s) into %s (+%d photos, %d field(s) carried over) user=%s",
             len(removed), len(source_ids), target_id, len(added), len(applied), uid)
    return {"ok": True, "added": len(added), "removed": removed,
            "applied": applied, "listing": listing.model_dump()}


# --- why a publish did not go live, on the record ----------------------------
#
# A refused publish is the seller's to fix, and until now the app said so
# exactly twice: in a toast that is gone in seconds, and in a React state map
# that is gone on reload. What survived was a card sitting in Drafts looking
# like a draft nobody had ever tried to publish. The seller knows they pressed
# Publish, so the app reads as broken -- "I published it and it will not clear
# from Drafts" -- when what actually happened is that eBay said no and nothing
# kept the sentence.
#
# So the reason goes on the record, and the card reads it back.


def _refusal_sentence(outcome) -> str:
    """The one sentence a refused publish should leave behind.

    The same pick the browser makes (publishShared.blockedReason): an issue
    the app worked out beats the marketplace's own message, because eBay's
    catch-all for an account-level hold blames the title -- and a placeholder
    ("the publish stopped and nobody said why") goes last, so it can never
    hide a diagnosis standing beside it.
    """
    errors = [i for i in (outcome.issues or [])
              if isinstance(i, dict) and i.get("level") != "warn" and i.get("title")]
    named = [i for i in errors if not i.get("placeholder")]
    best = (next((i for i in named
                  if i.get("target") and i.get("target") != "generic"), None)
            or (named[0] if named else None)
            or (errors[0] if errors else None))
    return str((best or {}).get("title") or outcome.message or "").strip()


def _record_publish_verdict(session_id: str, uid: Optional[str],
                            outcomes: list, mode: str) -> None:
    """Persist (or clear) why the last LIVE publish did not land.

    Cleared the moment anything goes live -- including a fan-out where one
    marketplace refused and another did not, because the listing is live and
    the refusal it still carries is per-marketplace state, not this.

    Left ALONE for the two outcomes that are not refusals: an answer that
    never came back (the listing may be live, and calling that a refusal is
    what sends someone to list it twice) and a dry run. A draft save is not a
    publish attempt at all.

    Never raises: this is bookkeeping about a publish, and a publish that
    already happened must not be reported as failed because of it.
    """
    if mode != "live" or not outcomes:
        return
    try:
        if any(o.ok and o.status == "published" for o in outcomes):
            reason = ""
        elif any(o.outcome_unknown for o in outcomes) or all(o.dry_run for o in outcomes):
            return
        else:
            reason = "; ".join(
                dict.fromkeys(filter(None, (_refusal_sentence(o) for o in outcomes))))[:300]
            if not reason:
                return

        def _set(data: dict) -> dict:
            data["publish_error"] = reason
            return data

        db.mutate_listing_data(session_id, _set, user_id=uid)
    except Exception as exc:  # noqa: BLE001 - never fail a publish over this
        log.warning("publish verdict not recorded for %s: %s", session_id, exc)


def _publish_targets(session_id: str, listing: Listing, mode: str,
                     targets: list[str], uid: Optional[str], base_url: str,
                     prev_rec: dict, attempt_key: str = "") -> dict:
    """Publish one listing to several marketplaces, and record what happened.

    Everything the publish route does past its legacy single-eBay path: the
    concurrent fan-out, the per-marketplace failure isolation, the fold of
    every outcome into the record under the row lock, and the refusal
    verdict. Its own function because the crosspost job publishes through
    exactly this and must not carry a second copy — a copy would be free to
    drift on the two rules that cost a seller a duplicate live listing (a
    deep copy of the listing per provider, and a fold that reads and writes
    inside one critical section).
    """
    def _ctx(key: str) -> PublishContext:
        # Its own deep copy: concurrent providers each mutate
        # listing.marketplaces, and the fold below reads outcomes and a fresh
        # DB record, never these working copies.
        return PublishContext(
            session_id=session_id, listing=listing.model_copy(deep=True),
            mode=mode, base_url=base_url, uid=uid, prev_record=prev_rec,
            attempt_key=attempt_key)

    def _publish_one(key: str) -> PublishOutcome:
        provider = marketplaces.get(key)
        if provider is None:
            return PublishOutcome(ok=False, message=f"Unknown marketplace '{key}'.")
        try:
            return provider.publish(_ctx(key), provider.creds_for(uid))
        except HTTPException as exc:
            return PublishOutcome(ok=False, message=str(exc.detail))
        except Exception as exc:  # noqa: BLE001 - isolate marketplace failures
            log.warning("%s publish crashed: session=%s: %s", key, session_id, exc)
            return PublishOutcome(
                ok=False, message=f"{provider.label} publish failed: {exc}")

    # Fan out CONCURRENTLY: each marketplace is its own network pipeline (eBay
    # ingests photo URLs, Etsy uploads photo bytes), so a multi-marketplace
    # publish costs the slowest one instead of the sum. Failure isolation is
    # per-provider inside _publish_one; the same-listing duplicate guard stays
    # intact (only the eBay provider takes it, per listing, not per thread).
    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
        outcomes = dict(zip(targets, pool.map(_publish_one, targets)))

    # Fold every outcome into the record under the row lock. The read and the
    # write have to be one critical section: providers (eBay especially) write
    # the same row from inside publish, including from a background thread that
    # can still be running here — a plain re-read-then-upsert loses whichever
    # side commits first. (Concurrent providers make that race likelier, not
    # rarer: each one is writing its own marketplace's state at the same time.)
    base_status = prev_rec.get("status") or ""
    top = marketplace_state.derive_top_status(base_status, outcomes)

    def _fold(data: dict) -> dict:
        for key, outcome in outcomes.items():
            marketplace_state.merge_state(data, key, outcome)
        return data

    def _top(current: Optional[str]) -> Optional[str]:
        # The stage as the row has it under the lock, not as the request
        # read it: moved only when the fan-out moved it, only while the row
        # is still where the request found it, and never off sold. A sale
        # recorded while the marketplaces were answering is newer than
        # anything this publish knew.
        if (current or "") == "sold" or top == base_status:
            return None
        return top if (current or "") == base_status else None

    data = db.mutate_listing_data(session_id, _fold, status=_top, user_id=uid)
    if data is None:
        # No row yet (or no DB): fall back to creating one from the request.
        data = _fold(listing.model_dump())
        db.upsert_listing(session_id, data, status=top, user_id=uid)

    _record_publish_verdict(session_id, uid, list(outcomes.values()), mode)
    return outcomes


def _publish_body(outcomes: dict, mode: str) -> dict:
    """The multi-marketplace publish response: what went live, what didn't,
    and one sentence naming both."""
    live = [k for k, o in outcomes.items() if o.ok and o.status == "published"]
    failed = [k for k, o in outcomes.items() if not o.ok]
    dry = [k for k, o in outcomes.items() if o.dry_run]

    def _names(keys: list[str]) -> str:
        labels = [_marketplace_label(k) for k in keys]
        return " and ".join(part for part in
                            [", ".join(labels[:-1]), labels[-1]] if part)

    if live:
        message = f"Live on {_names(live)}."
        if failed:
            message += f" {_names(failed)} didn't make it — details below."
    elif failed:
        message = (f"{_names(failed)} rejected the listing — "
                   "fix the issues below and try again.")
    elif mode == "draft":
        message = "Draft saved."
    elif dry:
        message = f"Dry run only — connect {_names(dry)} to post for real."
    else:
        message = "Nothing was published."
    states = {key: publish_attempts.answer_state(o, mode)
              for key, o in outcomes.items()}

    return {
        "multi": True,
        "mode": mode,
        "published": bool(live),
        "message": message,
        "results": {
            key: {
                "ok": o.ok,
                "published": o.ok and o.status == "published",
                "dry_run": o.dry_run,
                "listing_id": o.listing_id,
                "url": o.url,
                "message": o.message,
                "issues": o.issues,
                # Only when true, like the two below it: a marketplace that
                # refused the listing says nothing here, and the clients read
                # its absence as "this outcome is known". What it means when
                # present is in PublishOutcome — the seller must check that
                # marketplace before publishing again, not fix a field.
                **({"outcome_unknown": True} if o.outcome_unknown else {}),
                # Where this marketplace's attempt stands: "confirmed",
                # "failed", "unknown" or "pending" (an earlier create for it
                # is still on the wire). Absent for a draft save or a dry
                # run. Added beside outcome_unknown, which stays.
                **({"state": states[key]} if states[key] else {}),
                **({"attempt_id": o.attempt_id} if o.attempt_id else {}),
                **({"promote_status": o.raw["promote_status"]}
                   if o.raw.get("promote_status") else {}),
                **({"record_warning": o.raw["record_warning"]}
                   if o.raw.get("record_warning") else {}),
            } for key, o in outcomes.items()
        },
    }


@app.post("/api/publish")
def publish(req: PublishRequest, request: Request,
            pre: listing_writes.Precondition = listing_writes.PRECONDITION,
            ) -> JSONResponse:
    """Publish orchestrator.

    No `marketplaces` in the request (every pre-multi client) → the legacy
    single-eBay path: the eBay provider (Trading-vs-Inventory routing,
    imported revise/relist, preflight, promotion — moved verbatim to
    marketplaces/ebay_provider.py) returns its legacy JSON body, returned
    here untouched.

    With `marketplaces` → fan out to each named provider independently: one
    marketplace failing never blocks or rolls back the others, and the
    response carries a per-marketplace result map.
    """
    if req.mode not in ("draft", "live"):
        raise HTTPException(400, "mode must be 'draft' or 'live'")
    deps.assert_session_owner(req.session_id, request)
    uid = deps.uid(request)
    # The client's key for this press of Publish (the body's
    # idempotency_key, or the Idempotency-Key header). Optional: a client
    # that sends none gets a server key that names the attempt and replays
    # nothing, which is every installed app.
    sent_key = (req.idempotency_key
                or request.headers.get("idempotency-key") or "").strip()
    try:
        attempt_key = publish_attempts.client_key_for(sent_key)
    except publish_attempts.BadKey as exc:
        return listing_writes.refusal(400, "bad_idempotency_key", str(exc))
    targets = _marketplace_targets(req.marketplaces)
    legacy = not targets or targets == ["ebay"]
    # A key this listing was already answered under gets that answer again,
    # and nothing is sent: the client is retrying a request whose response
    # it lost. Before the precondition, which the first request has moved on.
    if sent_key and req.mode == "live" and legacy:
        answered = publish_attempts.answered_before(
            req.session_id, "ebay", attempt_key)
        if answered is not None:
            return JSONResponse(answered,
                                headers={"Idempotent-Replayed": "true"})
    prev_rec = db.get_listing(req.session_id) or {}
    # The client's precondition (If-Match: <rev>, or base_updated_at), before
    # anything is sent anywhere: a publish made from a copy older than the
    # row would put that copy on the marketplace. None sent: as before.
    if pre.invalid:
        return listing_writes.bad_precondition()
    try:
        listing_writes.check(pre, prev_rec or None)
    except listing_writes.ListingChanged as exc:
        return exc.response()
    # A sold listing is an archive record, not a draft: it says what one
    # finished sale was, and republishing it in place would overwrite that
    # history with a second listing's life (and, for an imported item, ask
    # eBay to revise an item that has already ended). Selling another of the
    # same thing is a NEW listing — POST /api/listings/{id}/relist makes one
    # from this record's copy and photos, leaving the sale intact.
    if (prev_rec.get("status") or "") == "sold":
        raise HTTPException(
            409, "This listing has sold — it's archived under Inactive. "
                 "Use Relist as new listing to sell another one.")

    # The server owns per-marketplace state: whatever map the client sent is
    # replaced with the stored record's before anything reads it (or gets
    # mirrored to disk), so a stale browser tab can never wipe another
    # marketplace's listing id.
    _restore_server_state(req.session_id, req.listing, prev_rec)
    storage.save_listing(req.session_id, req.listing)

    if legacy:
        # Legacy path — the provider's own body, with `state` added beside
        # `outcome_unknown` (and nothing renamed or removed); the provider
        # already persisted the record exactly as the old inline code did
        # (including racing rules around the background EPS refresh), so no
        # second upsert here.
        provider = marketplaces.get("ebay")
        ctx = PublishContext(
            session_id=req.session_id, listing=req.listing, mode=req.mode,
            base_url=_base_url(request), uid=uid, prev_record=prev_rec,
            attempt_key=attempt_key)
        outcome = provider.publish(ctx, provider.creds_for(uid))
        _record_publish_verdict(req.session_id, uid, [outcome], req.mode)
        body = outcome.raw
        state = publish_attempts.answer_state(outcome, req.mode)
        if state and "state" not in body:
            body["state"] = state
        if sent_key and state in ("confirmed", "failed"):
            publish_attempts.remember_answer(outcome.attempt_id, body)
        return JSONResponse(body)

    outcomes = _publish_targets(req.session_id, req.listing, req.mode, targets,
                                uid, _base_url(request), prev_rec,
                                attempt_key=attempt_key)
    return JSONResponse(_publish_body(outcomes, req.mode))


@app.post("/api/listings/{listing_id}/reconcile")
def reconcile_listing(listing_id: str, request: Request) -> dict:
    """Check a publish whose outcome is in doubt, and send nothing.

    The "Check again" behind a publish that came back unconfirmed: the open
    attempt in the ledger is put to eBay by the SKU it travelled under, and
    the answer says what came of it -- `state` "confirmed" (eBay has it, and
    the record now names that item), "failed" (eBay says it isn't there; a
    publish may go), "unknown" (still can't tell, `retry_after` says when to
    ask again), "pending" (a create is still on its way) or "none" (nothing
    was in doubt). See ebay_provider.reconcile.

    Never creates, revises or ends anything on eBay. eBay only: Etsy and
    Depop keep no attempt ledger yet (PB-06), and stay switched off in
    production until they do.

    The record as it is afterwards rides along (`listing`, `status`, `rev`,
    `updated_at`), so the editor holding it can carry on from the new
    revision instead of meeting its own check as a conflict.
    """
    _owned_listing(listing_id, request)
    uid = deps.uid(request)
    bucket = f"reconcile:{uid or deps.limit_client(request)}"
    if not ratelimit.check(bucket, max_attempts=ratelimit.RECONCILE_MAX_CALLS):
        raise deps.too_many(
            "That's a lot of checks in a short time. Wait a few minutes, "
            "then check again.",
            ratelimit.retry_after(bucket,
                                  max_attempts=ratelimit.RECONCILE_MAX_CALLS))
    provider = marketplaces.get("ebay")
    body = ebay_provider.reconcile(listing_id, uid, provider.creds_for(uid))
    if body.get("adopted"):
        # The publish this check settled is live after all: whatever refusal
        # the listing still carries from an earlier press is history.
        _record_publish_verdict(
            listing_id, uid,
            [PublishOutcome(ok=True, status="published",
                            listing_id=body.get("listing_id") or "")], "live")
    rec = db.get_listing(listing_id) or {}
    if rec:
        body.update(listing=rec.get("listing") or {},
                    status=rec.get("status") or "",
                    **listing_writes.revision_of_record(rec))
    return body


@app.post("/api/ebay/end-listing")
def end_listing(req: SessionOnlyRequest, request: Request) -> dict:
    """End (withdraw) this session's live eBay listing, and settle the record.

    What happens to the record depends on whose work is in it: a mirror the
    sync made is removed on the spot, and a listing this app created is kept
    as `ended` for the grace period (listing_sync.ENDED_GRACE_DAYS) so it can
    still be relisted, then swept. `removed` in the answer says which
    happened. A SALE is the exception to both — ending can discover the item
    already sold on eBay, and that is archived like every other sale. See
    listing_sync.settle_ended.
    """
    rec = _owned_listing(req.session_id, request)
    creds = deps.ebay_creds_for(request)
    # Ending goes through EndItem, which needs the seller's own token. The
    # env-configured single-tenant credentials used to serve here via
    # withdrawOffer; they are the OPERATOR's, and with the Inventory engine
    # gone there is nothing they could end that this app created.
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    return _settle_ending(req.session_id, rec, creds, deps.uid(request))


def _settle_ending(session_id: str, rec: dict, creds: dict,
                   uid: Optional[str]) -> dict:
    """End one listing on eBay and settle its record; the ownership check and
    the connection are the caller's. The body of the End route, shared with
    End and Relist so an ending is one thing however it was asked for.
    Raises HTTPException with the seller-facing reason when it cannot."""
    listing = Listing(**(rec.get("listing") or {}))
    # The record as the caller read it, before eBay was asked: what the
    # writes below change is worked out against this, and only that goes onto
    # the row as it is when eBay has answered.
    read = listing_writes.snapshot(rec)
    # Never end another eBay account's listing: the item id on this record was
    # minted by a store that isn't connected any more, and EndItem would either
    # fail confusingly or (worse) act on the wrong seller's item.
    #
    # named_account_of, not account_of: a record whose owner could not be named
    # carries the UNKNOWN_ACCOUNT sentinel, and comparing that as if it were a
    # username refuses the ending with "this is on your other eBay account
    # (@previous account)" — a store that does not exist and cannot be
    # reconnected, leaving the listing un-endable here for good. Only a NAMED
    # other account is evidence of a different store. The publish path already
    # draws the line here (marketplaces/ebay_provider); this one did not.
    owner = listing_sync.named_account_of(listing)
    connected = (creds or {}).get("ebay_username", "")
    if creds and owner and connected and owner != connected:
        raise HTTPException(
            400, f"This listing is on your other eBay account (@{owner}) — "
                 f"you're connected as @{connected}. Reconnect that account "
                 "to end it.")
    try:
        # One ending for every listing: EndItem. The old branch sent
        # non-imported records to withdrawOffer, but everything this app
        # publishes goes out through Trading and is stamped source="ebay", so
        # that branch only ever served Inventory-API listings from an older
        # build. A record with no item id has nothing on eBay to end.
        if not listing.ebay_listing_id:
            res = {"ended": False, "not_live": True,
                   "message": "This listing isn't on eBay — nothing to end."}
        else:
            res = listing_sync.end(creds["access_token"], listing)
    except ValueError as exc:
        raise HTTPException(502, str(exc)) from exc
    # Ending can discover the listing already finished on eBay — and how. A
    # sale is archived; an ending is a removal. The third case is neither:
    # `not_live` with no status is a record that is not on eBay AT ALL (no
    # item id), and removing that one would delete a listing over a mis-press
    # on a card that should not have offered End in the first place. It goes
    # back to being a draft, which is what it is.
    ended = bool(res.get("ended")) or res.get("status") == "ended"
    if res.get("status") == "sold":
        data = rec.get("listing") or {}
        if creds:
            # Record the amount it actually went for, not the asking price.
            sales = listing_sync.recent_sales(creds["access_token"])
            data = listing_sync.stamp_sale(
                data, sales.get(str(data.get("ebay_listing_id") or "")),
                mark_now=True)
        # Checked, because the branch below DELETES the photos. Same rule as
        # the merge: nothing is destroyed for a status change that did not
        # happen, or the record goes on saying the listing is live with
        # nothing left to edit or relist it from.
        landed = listing_writes.save_changes(
            session_id, read, data, status="sold", fallback_status="sold",
            user_id=uid, store=db)
        if db.enabled() and not landed:
            log.error("end-listing: eBay ended %s but the status write failed "
                      "— photos kept", session_id)
            raise errors.StorageUnavailable(
                "It came off eBay, but we couldn't update your copy here. "
                "Refresh in a moment — don't end it again.")
        if rec.get("status") != "sold":
            notifications.notify_sold(
                uid or rec.get("user_id"), session_id, data,
                sold_quantity=data.get("sold_quantity") or 0)
            # Same item, same box: a copy still live on Etsy is taking
            # orders for stock this seller no longer has.
            inventory_mirror.on_ebay_finished(
                uid or rec.get("user_id"), session_id, data,
                "sold on eBay")
            _purge_session_images_best_effort(session_id)
        res = {**res, "status": "sold"}
    elif ended:
        # eBay took it down (or had already), so the ending is definitive.
        # settle_ended decides what that costs: a mirror goes now, the
        # seller's own listing is filed as ended and swept once its grace
        # period is up. `removed` tells the client whether to drop the card
        # or reload it into Inactive.
        # Ended on eBay by the seller: the Etsy copy was listed as one of a
        # pair and is now the only one for sale. Down it comes too.
        inventory_mirror.on_ebay_finished(
            uid or rec.get("user_id"), session_id,
            rec.get("listing") or {}, "ended on eBay")
        try:
            removed = listing_sync.settle_ended(
                session_id, rec.get("listing") or {}, rec,
                uid, why="ended by the seller")
        except errors.StorageUnavailable as exc:
            log.error("end-listing: eBay ended %s but the record didn't "
                      "settle: %s", session_id, exc)
            raise errors.StorageUnavailable(
                "It came off eBay, but we couldn't update your copy here. "
                "Refresh in a moment — don't end it again.") from exc
        res = {**res, "status": "ended", "removed": removed}
    elif res.get("not_live"):
        # Nothing on eBay to end. The record is a local draft that was
        # mislabelled live, so it is demoted rather than removed — the seller
        # keeps their photos and their work, and the trash button is right
        # there if they want it gone.
        data = rec.get("listing") or {}
        landed = listing_writes.save_changes(
            session_id, read, data, status="draft", fallback_status="draft",
            user_id=uid, store=db)
        if db.enabled() and not landed:
            raise errors.StorageUnavailable(
                "We couldn't update your copy here — refresh in a moment.")
        res = {**res, "status": "draft"}
    return res


# ---- End and Relist ------------------------------------------------------
# The Manage tab's bulk verb for a stale listing: end it on eBay, and put the
# same item straight back up as a NEW listing with fresh copy. A relist mints
# a new item id and a new "listed" date, which is the search placement a
# listing that has sat for months has lost; the new title and description
# are what make it read as new to the buyers eBay already showed the old one.
#
# The order per listing is chosen so that nothing irreversible happens until
# everything it needs is in hand:
#
#   1. copy the listing into a new draft (the photos are copied, never moved);
#   2. write the new title and description onto the copy — the AI call that
#      can fail, and it fails here, before anything has come off eBay;
#   3. end the original on eBay, and settle its record exactly as the End
#      button does (kept under Inactive, or removed if it was a mirror);
#   4. publish the copy live.
#
# A failure at 1 or 2 leaves the original live and the draft removed, so the
# seller has exactly what they had. A failure at 4 is reported as what it
# is: the old listing is ended and the new one is saved as a draft with its
# fresh copy, one Publish away — never silently, and never by re-listing the
# old one, which would put the seller's own item up twice.

# The runs going right now: user id -> job id. One per account: a second
# press while the first is still going would end the listings the first is
# already ending, and the copy it has already made.
_END_RELIST_JOBS = _OneRunPerAccount()


def _remove_draft_quietly(draft_id: str, uid: Optional[str], why: str) -> None:
    """Take back a draft End and Relist made and then could not use. Best
    effort: a draft left behind is a card the seller can delete, which is a
    smaller wrong than failing the listing over the cleanup."""
    try:
        db.delete_listing(draft_id, uid)
    except Exception as exc:  # noqa: BLE001 - the cleanup, not the action
        log.warning("end-and-relist: couldn't remove draft %s (%s): %s",
                    draft_id, why, exc)
        return
    _purge_session_images_best_effort(draft_id)


def _end_and_relist_one(rec: dict, uid: str, creds: dict, base_url: str,
                        provider) -> dict:
    """End ONE live listing and relist it as a new one with fresh copy.

    Returns a bulk_actions outcome: {"ok": True, "new_id", "new_title",
    "url"} when the new listing is live, {"skip": reason} when this listing
    cannot take the action, or {"message": why} when it failed part-way —
    with the message saying exactly where, because "failed" on a listing
    that has already come off eBay is a different situation from one that
    is still up.
    """
    listing_id = rec["id"]
    if rec.get("status") not in ("published", "live"):
        return {"skip": "No longer live on eBay.", "needs_you": False}
    data = rec.get("listing") or {}
    if not data.get("ebay_listing_id"):
        return {"skip": "This listing isn't on eBay — nothing to end.",
                "needs_you": False}
    # The same two refusals the End button makes, before anything is copied.
    owner = listing_sync.named_account_of(data)
    connected = (creds or {}).get("ebay_username", "")
    if owner and connected and owner != connected:
        return {"skip": f"This listing is on your other eBay account "
                        f"(@{owner}) — you're connected as @{connected}."}

    # The new listing needs photos it can send to eBay, and a fresh publish
    # sends only the app's own copies (services/ebay.image_urls_for), never
    # the eBay-hosted URLs an imported listing carries. Adopt those first —
    # the same call the editor and the crosspost make — and pull back any
    # copy the reclaim pass moved to R2, so the clone below finds files.
    try:
        _adopt_imported_images(listing_id, rec)
        rec = db.get_listing(listing_id) or rec
        data = rec.get("listing") or {}
    except Exception as exc:  # noqa: BLE001 - reported below as "no photos"
        log.warning("end-and-relist: photo adoption failed for %s: %s",
                    listing_id, exc)
    src_dir = storage.optimized_dir(listing_id)
    # Contained names only: these come from the stored record's raw dict, and
    # _ensure_local WRITES to the path it is given.
    names = [n for n in (data.get("images") or [])
             if _photo_path(listing_id, n, create=False) is not None]
    for name in names:
        _ensure_local(listing_id, name, src_dir / name)
    if not any((src_dir / n).is_file() for n in names):
        return {"message": "This listing has no photos we can relist with — "
                           "open it and add one, then try again."}
    # Photos eBay would refuse for size. The new listing carries these same
    # files, and eBay refuses a listing with any photo under its minimum. So
    # finding out at step 4 means the original is ALREADY ended, and the seller
    # is left with the item off eBay and a draft. Checked here instead, before
    # anything is copied or ended, so they still have exactly what they had.
    # The common case is an imported listing first put up with small photos:
    # its adopted copies are the same size, since nothing here upscales.
    small = images.below_ebay_minimum([src_dir / n for n in names])
    if small:
        total = len(names)
        which = ("Its photo is" if total == 1 else
                 "Its photos are" if len(small) == total else
                 f"{len(small)} of its {total} photos are")
        return {"skip": f"{which} under eBay's {ebay_errors.PHOTO_MIN_SIDE}-"
                        "pixel minimum, so eBay would refuse the new listing. "
                        "Nothing was ended. Open it, swap in bigger photos, "
                        "then relist."}

    # 1. The copy, as a draft. Nothing on eBay has changed yet.
    new_id, listing, copied = _clone_listing(listing_id, rec, uid)

    # 2. Fresh copy, charged like a refine and refunded when the AI fails.
    # A failure here costs the seller nothing: the draft goes, the listing
    # is still live, and the message says what happened.
    try:
        spent = deps.charge_uid(uid, "refine")
    except HTTPException as exc:
        _remove_draft_quietly(new_id, uid, "not enough tokens")
        return {"message": str(exc.detail)}
    try:
        fresh = claude_ai.fresh_copy(listing)
    except Exception as exc:  # noqa: BLE001 - the AI's reason, in the seller's words
        tokens.refund(spent)
        _remove_draft_quietly(new_id, uid, "AI copy failed")
        _code, message = claude_ai.ai_error_message(exc)
        log.warning("end-and-relist: fresh copy failed for %s: %s", listing_id, exc)
        return {"message": f"Couldn't write the new copy: {message}"}
    listing.title = fresh["title"]
    listing.description = fresh["description"]
    listing.mark_dirty("title", "description")
    storage.save_listing(new_id, listing)
    landed = db.upsert_listing(new_id, listing.model_dump(), status="draft",
                               user_id=uid)
    if db.enabled() and not landed:
        _remove_draft_quietly(new_id, uid, "copy did not save")
        return {"message": "Couldn't save the new copy just now — nothing "
                           "was ended. Try again in a moment."}

    # 3. End the original. From here on the old listing is (or may be) off
    # eBay, so every answer below has to say so.
    try:
        ended = _settle_ending(listing_id, rec, creds, uid)
    except HTTPException as exc:
        _remove_draft_quietly(new_id, uid, "ending refused")
        return {"message": f"Couldn't end it on eBay: {exc.detail}"}
    except Exception as exc:  # noqa: BLE001 - one listing must not sink the run
        _remove_draft_quietly(new_id, uid, "ending failed")
        return {"message": f"Couldn't end it on eBay: {str(exc)[:160]}"}
    if ended.get("status") == "sold":
        # Ending discovered a sale: the item is somebody's now, and the copy
        # would list stock the seller no longer has. The sale is archived
        # exactly as the End button archives it.
        _remove_draft_quietly(new_id, uid, "it sold")
        return {"skip": "Turns out this one sold on eBay — it's archived "
                        "under Inactive, so there's nothing to relist.",
                "needs_you": False}
    if ended.get("status") == "draft":
        # Nothing was on eBay to end after all (the record had an item id
        # that eBay does not know). The seller is left with what they had,
        # and the draft with the new copy would only be a duplicate of it.
        _remove_draft_quietly(new_id, uid, "not on eBay")
        return {"skip": ended.get("message")
                or "This listing isn't on eBay — nothing to end."}

    # 4. The new listing, live. The provider re-reads the draft under its
    # own lock, so the create-vs-revise decision is made from the record
    # that was just written — a draft with no item id, which is a create.
    new_rec = db.get_listing(new_id) or {"id": new_id, "status": "draft",
                                          "listing": listing.model_dump(),
                                          "user_id": uid}
    outcome = provider.publish(
        PublishContext(session_id=new_id, listing=listing, mode="live",
                       base_url=base_url, uid=uid, prev_record=new_rec),
        creds)
    _record_publish_verdict(new_id, uid, [outcome], "live")
    if outcome.ok and outcome.status == "published":
        return {"ok": True, "new_id": new_id, "new_title": listing.title,
                "url": outcome.url or "", "photos": len(copied),
                "removed": bool(ended.get("removed"))}
    if outcome.outcome_unknown:
        return {"message": "Ended on eBay, and the new listing was sent — "
                           "but eBay's answer never came back. Check your "
                           "eBay listings before publishing the draft "
                           "again, so it doesn't go up twice."}
    why = outcome.message or "eBay refused the new listing."
    if outcome.issues:
        why = "; ".join(dict.fromkeys(
            str(i.get("title") or i.get("fix") or "") for i in outcome.issues
            if i.get("title") or i.get("fix"))) or why
    return {"message": f"Ended on eBay, but the new listing was refused: "
                       f"{why[:200]} It's saved as a draft with the new copy "
                       "— fix that and publish it."}


def _run_end_and_relist_job(job_id: str, records: list[dict], uid: str,
                            creds: dict, base_url: str) -> None:
    """Background worker: each ticked listing ended and relisted in turn,
    the job saying which one it is on. Serial on purpose — every listing is
    an AI call, an EndItem and an AddItem, and a seller watching the bar is
    better served by a run that finishes than by one eBay starts refusing
    half way through."""
    provider = marketplaces.get("ebay")

    def _apply(rec: dict) -> dict:
        if jobstore.cancel_requested(job_id):
            return {"skip": "Stopped before this one was started."}
        # Re-read: the set was worked out when the button was pressed, and
        # each listing takes a while. One that sold or was ended in another
        # tab since is judged on what it is now.
        # And owned: the route reports an id that is not this seller's by
        # queuing it as missing, and this re-read is not scoped, so the
        # check the by-id lookup made has to be made again here.
        fresh = _owned_by(rec["id"], uid)
        if not fresh:
            return {"skip": "This listing is gone.", "needs_you": False}
        return _end_and_relist_one(fresh, uid, creds, base_url, provider)

    try:
        result = bulk_actions.run(
            records, _apply,
            on_each=lambda i, title: jobstore.update(
                job_id, phase="relisting", current=i, current_title=title[:80]))
        log.info("end-and-relist %s: user=%s listings=%d relisted=%d skipped=%d "
                 "failed=%d", job_id, uid, len(records), len(result.changed),
                 len(result.skipped), len(result.failed))
        jobstore.update(job_id, done=True, phase="done", current=len(records),
                        result=result.as_dict())
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("end-and-relist job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish relisting these. Check the Active and "
            "Inactive tabs for where each one got to — if it keeps "
            f"happening, quote {reference} to support."))
    finally:
        _END_RELIST_JOBS.release(uid, job_id)


@app.post("/api/ebay/end-and-relist")
def end_and_relist(payload: dict, request: Request) -> dict:
    """End the ticked live listings on eBay and relist each as a NEW listing
    with a fresh AI-written title and description.

    The caller names the listings (the ticks on the Manage tab), so this can
    never widen to the seller's whole store, and the read is by id with the
    ownership enforced inside it. Runs as a job — each listing is an AI call
    and two eBay calls — and returns {"job_id"} at once; poll
    /api/bulk/status/{job_id} for progress and the per-listing report.
    """
    user = deps.signed_in_user(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    if not config.anthropic_ready():
        raise HTTPException(
            400, "The fresh copy is written by the AI, which isn't set up on "
                 "this server (ANTHROPIC_API_KEY).")
    ids = _ticked_ids(payload, "Pick at least one listing to end and relist.")
    deps.ai_gate(request, "text", len(ids))
    uid = user["id"]
    # Check AND reserve in one critical section: a double tap that passed the
    # check twice would end, and copy, the same listings twice.
    job_id = storage.new_session_id()
    joined = _END_RELIST_JOBS.reserve(uid, job_id)
    if joined:
        running, snap = joined
        return {"job_id": running, "running": True, "joined": True,
                "total": snap.get("total_items") or 0}
    try:
        records = _ticked_records(ids, uid)
        base_url = _base_url(request)
    except BaseException:
        # The reservation stands for a job that will never start; without
        # this the next press is told "already running".
        _END_RELIST_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "end-and-relist", "phase": "relisting",
        "done": False, "error": None, "current": 0,
        "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_end_and_relist_job,
                     args=(job_id, records, uid, creds, base_url),
                     daemon=True).start()
    log.info("end-and-relist %s: started for user=%s listings=%d",
             job_id, uid, len(records))
    return {"job_id": job_id, "running": True, "total": len(records)}


# ---- End listings ---------------------------------------------------------
# The Manage tab's "End listings": the ticked live listings taken off eBay,
# each settled exactly as the card's own End button settles one — kept under
# Inactive for the grace period, or removed at once if it was a mirror the
# sync made, or archived as a sale if ending discovers it already sold.

# The endings running right now: user id -> job id. One per account, like
# every other run that spends eBay calls on the same listings.
_END_JOBS = _OneRunPerAccount()


def _end_one(rec: dict, uid: str, creds: dict) -> dict:
    """End ONE live listing. A bulk_actions outcome around _settle_ending,
    which is the End route's body: an ending is one thing however it was
    asked for."""
    if rec.get("status") not in ("published", "live"):
        return {"skip": "No longer live on eBay.", "needs_you": False}
    try:
        res = _settle_ending(rec["id"], rec, creds, uid)
    except HTTPException as exc:
        return {"message": str(exc.detail)}
    status = res.get("status")
    if status == "sold":
        # Not a failure, and not an ending: the item had already gone to a
        # buyer. It is archived as a sale, which is what the seller would
        # want to hear about first.
        return {"skip": "Turns out this one had already sold — it's archived "
                        "under Inactive.", "needs_you": False}
    if status == "draft":
        return {"skip": "It wasn't on eBay, so there was nothing to end — "
                        "it's a draft again.", "needs_you": False}
    if status != "ended":
        return {"message": res.get("message") or "eBay didn't end it."}
    return {"ok": True, "removed": bool(res.get("removed"))}


def _run_end_listings_job(job_id: str, records: list[dict], uid: str,
                          creds: dict) -> None:
    """Background worker: each ticked listing ended in turn, the job saying
    which one it is on."""
    def _apply(rec: dict) -> dict:
        if jobstore.cancel_requested(job_id):
            return {"skip": "Stopped before this one was started."}
        fresh = _owned_by(rec["id"], uid)
        if not fresh:
            return {"skip": "Listing not found.", "needs_you": False}
        return _end_one(fresh, uid, creds)

    try:
        result = bulk_actions.run(
            records, _apply,
            on_each=lambda i, title: jobstore.update(
                job_id, phase="ending", current=i, current_title=title[:80]))
        removed = sum(1 for r in result.changed if r.get("removed"))
        log.info("end-listings %s: user=%s listings=%d ended=%d removed=%d "
                 "skipped=%d failed=%d", job_id, uid, len(records),
                 len(result.changed), removed, len(result.skipped),
                 len(result.failed))
        jobstore.update(job_id, done=True, phase="done", current=len(records),
                        result={"removed": removed, **result.as_dict()})
    except Exception as exc:  # noqa: BLE001 - the job must always answer
        reference = deps.support_reference()
        log.warning("end-listings job %s failed for user=%s [%s]: %s",
                    job_id, uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't finish ending these. Check the Active and Inactive "
            "tabs for where each one got to — if it keeps happening, quote "
            f"{reference} to support."))
    finally:
        _END_JOBS.release(uid, job_id)


@app.post("/api/ebay/end-listings")
def end_listings(payload: dict, request: Request) -> dict:
    """End the ticked live listings on eBay, without relisting them.

    The caller names the listings (the ticks on the Manage tab); the read is
    by id with ownership enforced inside it, and never widens. Runs as a job
    — one EndItem per listing — and returns {"job_id"} at once; poll
    /api/bulk/status/{job_id}. One per account at a time: a second press
    while one is running joins it.
    """
    user = deps.signed_in_user(request)
    creds = deps.ebay_creds_for(request)
    if not creds:
        raise HTTPException(400, "Connect eBay first.")
    ids = _ticked_ids(payload, "Pick at least one listing to end.")
    uid = user["id"]
    job_id = storage.new_session_id()
    joined = _END_JOBS.reserve(uid, job_id)
    if joined:
        running, snap = joined
        return {"job_id": running, "running": True, "joined": True,
                "total": snap.get("total_items") or 0}
    try:
        records = _ticked_records(ids, uid)
    except BaseException:
        _END_JOBS.release(uid, job_id)
        raise
    jobstore.register(job_id, {
        "id": job_id, "kind": "end-listings", "phase": "ending",
        "done": False, "error": None, "current": 0,
        "total_items": len(records),
    }, uid=uid)
    threading.Thread(target=_run_end_listings_job,
                     args=(job_id, records, uid, creds),
                     daemon=True).start()
    log.info("end-listings %s: started for user=%s listings=%d",
             job_id, uid, len(records))
    return {"job_id": job_id, "running": True, "total": len(records)}


# How many still-live listings one status sweep re-checks. Each is its own
# eBay round trip, so this is the per-run share of the account's daily quota
# the background sweep is allowed to spend; the rest of the store is covered
# by later syncs, because the sample is random rather than the first N.
SWEEP_SAMPLE = int(os.getenv("EBAY_SWEEP_SAMPLE", "100") or "100")


@app.post("/api/ebay/sync-listings")
def sync_listings(request: Request, payload: Optional[dict] = None) -> dict:
    """Reconcile our 'live' listings with eBay: a sold item is auto-archived
    (status 'sold', its photos purged to reclaim storage), a listing that
    ended without selling is settled (a mirror removed outright, the seller's
    own filed as ended and swept after the grace period), and missing eBay
    item ids are backfilled. Definitive answers only — an API blip changes
    nothing.

    `force` (body) runs the full sweep — that's the manual "Sync store"
    button. Without it the per-item sweeps are rate-limited per account (see
    _SWEEP_COOLDOWN); the cheap finished-list reconcile always runs, so an
    item that ended or sold on eBay still moves on the very next sync.
    """
    creds = deps.ebay_creds_for(request)
    user = auth.current_user(request)
    if not (creds or config.ebay_ready()) or not user:
        return {"checked": 0, "changed": 0}
    force = bool((payload or {}).get("force"))
    # Only the connected account's listings. A record left behind by a
    # previously-connected eBay account is another seller's item as far as this
    # token is concerned — and since eBay answers item lookups for anyone, a
    # sweep over it doesn't fail, it just keeps reporting the old store as
    # live and healthy under the new account.
    # The whole creds bundle, not just the username: ownership is decided on
    # eBay's immutable account id where the record carries one, and falls back
    # to the name only for records too old to have it (listing_sync.owns).
    account = creds or {}
    # Live listings, asked for as live listings. This used to read the newest
    # LIST_CAP records of ANY kind and drop the rest here -- so on a store
    # whose recent records are mostly drafts, the older live listings fell off
    # the end and never reached the sweep at all, for as long as the store
    # stayed that shape. A sale or an ending on eBay went unnoticed here
    # indefinitely. The filter moves the boundary from "the newest 3,000
    # records" to "the first 3,000 LIVE ones", which for any real store is all
    # of them -- and `capped` now says the truer thing.
    #
    # One row past the cap, so the answer can tell a sweep that covered the
    # whole store from one that could not even READ it: `partial` was computed
    # from the sample alone, so a capped sync reported itself complete.
    rows = db.list_listings(limit=LIST_CAP + 1, user_id=user["id"],
                            statuses=("published", "live"))
    capped = len(rows) > LIST_CAP
    # Ended listings do not pile up, and this is the pass that clears the
    # ones that have run out of road: the mirrors of eBay's unsold list a
    # store collects (at once — there is nothing in one the seller made), and
    # the seller's own listings past their grace period. It reads ended rows
    # only, so on a store with none it is one empty query and no eBay calls,
    # and it runs before the sweeps below rather than after: a seller watching
    # this sync is watching for those cards to go.
    removed = listing_sync.clear_ended(user["id"])
    live = [i for i in rows[:LIST_CAP]
            if listing_sync.owns(i.get("listing") or {}, account)]
    changed = 0
    # First, the cheap sweep that scales to any store: eBay's own sold/unsold
    # lists name every item that finished recently, so a listing that ended
    # (or sold) ON eBay moves off Active on this very sync — it never has to
    # wait for its turn under the per-item caps below.
    handled: set[str] = set()
    if live and creds:
        try:
            got, handled = listing_sync.reconcile_recent(
                creds["access_token"], user["id"], live, account=account)
            changed += got
        except Exception as exc:  # noqa: BLE001 - sync is best-effort
            log.info("ebay sync: finished-list reconcile failed: %s", exc)
    live = [i for i in live if i["id"] not in handled]
    # One sweep for every record. The old code split these in two: imported
    # listings went through the Trading API, and "app-created" ones through an
    # Inventory offer lookup keyed by SKU. That second path only ever served
    # listings the Inventory engine published, and it is gone — everything this
    # app puts live now goes out through Trading and carries an item id.
    #
    # Capped so one sync click can't fan out into hundreds of eBay calls —
    # SAMPLED, not sliced, so on a store bigger than the cap every record still
    # gets its turn across a few syncs instead of the same first N being
    # re-checked forever.
    #
    # Ask for the cooldown only when there is actually something to sweep.
    # sweep_due() STARTS the cooldown on the call that says yes, so asking
    # first and finding nothing to do spent the whole six hours on zero eBay
    # calls — and the next sync, the one with real work, was refused. The
    # cooldown exists to ration eBay's daily quota, so it should only ever be
    # consumed by a run that spends some of it.
    if live and not creds:
        # Nothing can be swept without a connection, and asking sweep_due()
        # would start the six-hour cooldown anyway -- so a seller who
        # reconnected eBay found the item-by-item checks refused until it ran
        # out.
        live = []
    elif live and not sync_guard.sweep_due(user["id"], force):
        # Cooled down: the finished-list reconcile above already ran (and is
        # what actually moves ended/sold records), so skip the per-item sweeps
        # rather than spending the account's daily eBay quota on a background
        # poll.
        log.debug("ebay sync: per-item sweeps skipped (cooldown) for user=%s",
                  user["id"])
        live = []
    # A sweep is one eBay call per listing, so a big store is deliberately
    # only sampled. Randomly, so every listing gets its turn across successive
    # syncs rather than the same first 100 being re-checked forever.
    #
    # The count is REPORTED rather than left implicit. This is the pass a
    # "full sync" appears to run, and answering only `checked` let a caller
    # read partial coverage as complete -- so the response now says how many
    # were eligible and whether it covered all of them. Nothing may describe
    # this as a full sync while `partial` is true.
    eligible = len(live)
    if eligible > SWEEP_SAMPLE:
        live = random.sample(live, SWEEP_SAMPLE)
    if live and creds:
        try:
            changed += listing_sync.refresh_statuses(
                creds["access_token"], user["id"], live, account=account)
        except Exception as exc:  # noqa: BLE001 - sync is best-effort
            log.info("ebay sync: status refresh failed: %s", exc)
    if changed:
        log.info("ebay sync: %d listing(s) updated for user=%s",
                 changed, user["id"])
    # `archived` used to ride along here, counted by the per-item Inventory
    # loop that no longer exists. refresh_statuses does the archiving now and
    # reports only a change count, and nothing read the field — the frontend
    # uses `changed` alone — so it is gone rather than reported as a constant 0.
    return {"checked": len(live) + len(handled), "changed": changed,
            # Ended records swept off this store. Separate from `changed`,
            # which counts listings whose state eBay corrected: these are
            # cards that disappeared, and the client reloads on them.
            "removed": removed,
            # What the sweep COULD have covered, and whether it did. `checked`
            # alone reads as "that is the whole store" on a store where it is
            # a sample of it.
            "eligible": eligible + len(handled),
            # True when the sweep did not cover everything, for EITHER reason:
            # it sampled, or the store is bigger than one read of it. Nothing
            # may describe this as a full sync while it is set, and `eligible`
            # is what the read could see rather than what the seller has --
            # a number this route cannot know without counting the store.
            "partial": eligible > len(live) or capped,
            "sample_size": SWEEP_SAMPLE}


# Bounds one import run. A store bigger than this imports across repeated
# syncs rather than tying up a single request indefinitely.
IMPORT_LIMIT = listing_sync.ACTIVE_LIMIT


# The store mirror runs as a background job, one per account at a time.
# user id -> job id of the import currently running for them.
_IMPORT_JOBS = _OneRunPerAccount()


def _run_import_job(job_id: str, token: str, uid: str,
                    account: "str | dict" = "") -> None:
    """Background worker for the store mirror. One GetItem per listing means a
    real store takes minutes — far longer than a browser (or the proxy in
    front of us) will hold a request open, which is why this is a job the
    client polls rather than the response to the POST."""
    # Every update writes the job's status mirror to disk, and a 2500-listing
    # store ticks twice per listing — so the count is published on a beat
    # rather than on every item. A phase change and the last tick of a phase
    # always get through, so the client never sits on a stale "142 of 380".
    beat = {"at": 0.0, "phase": ""}

    def _progress(phase: str, done: int, total: int) -> None:
        now = time.monotonic()
        if phase == beat["phase"] and done < total and now - beat["at"] < 0.5:
            return
        beat.update(at=now, phase=phase)
        jobstore.update(job_id, phase=phase, current=done, total_items=total)
    try:
        result = listing_sync.import_active(
            token, uid, limit=IMPORT_LIMIT, on_progress=_progress,
            account=account)
        jobstore.update(job_id, done=True, phase="done", error=None, **result)
    except ebay_trading.TradingError as exc:
        jobstore.update(job_id, done=True, phase="failed", error=str(exc))
    except Exception as exc:  # noqa: BLE001 - surface a clear reason
        # The TradingError arm above carries eBay's own mapped sentence. This
        # one is whatever was thrown, and for an httpx failure that is the API
        # base, the path and a status line — rendered in the import panel.
        reference = deps.support_reference()
        log.warning("import-listings failed for user=%s [%s]: %s",
                    uid, reference, exc)
        jobstore.update(job_id, done=True, phase="failed", error=(
            "We couldn't import your eBay listings just now. Try again in a "
            f"moment — if it keeps happening, quote {reference} to support."))
    finally:
        _IMPORT_JOBS.release(uid, job_id)


@app.post("/api/ebay/import-listings")
def import_listings(request: Request) -> dict:
    """Start pulling the seller's ENTIRE active eBay store into the app.

    The Inventory API only knows about listings this app published, so listings
    created on eBay directly (or with another tool) are fetched through the
    Trading API instead. Imported listings become normal records the seller can
    open, edit, and push back — see services/listing_sync.

    Returns {"job_id"} immediately; poll /api/ebay/import-status/{job_id} for
    progress and the final counts. A second call while one is still running
    hands back the SAME job rather than starting a parallel import — two tabs
    (or a reload mid-sync) would otherwise double the eBay calls this spends.
    """
    user = auth.current_user(request)
    creds = deps.ebay_creds_for(request)
    if not user:
        raise HTTPException(401, "Log in first.")
    if not creds:
        raise HTTPException(400, "Connect eBay first — Settings → Connect eBay.")
    if not db.enabled():
        raise HTTPException(503, "No database configured — imported listings need "
                                 "DATABASE_URL set.")
    uid = user["id"]
    job_id = storage.new_session_id()
    joined = _IMPORT_JOBS.reserve(uid, job_id)
    if joined:
        return {"job_id": joined[0], "running": True}
    jobstore.register(job_id, {
        "id": job_id, "kind": "ebay-import", "phase": "listing", "done": False,
        "error": None, "current": 0, "total_items": 0,
    }, uid=uid)
    threading.Thread(
        target=_run_import_job,
        # The whole creds bundle, not just the username — the same argument the
        # status sweep passes, and for the same reason. Ownership is decided on
        # eBay's immutable account id wherever the record carries one
        # (listing_sync.owns), and every listing this app publishes carries it.
        # Handed a name alone, the sync matched NONE of its own records, so it
        # re-imported each of them as an "ebay-<item>" mirror on every run —
        # the duplicate pairs, one Thryft and one eBay, of the same listing.
        args=(job_id, creds["access_token"], uid, creds),
        daemon=True,
    ).start()
    log.info("import-listings %s: started for user=%s", job_id, uid)
    return {"job_id": job_id, "running": True}


@app.get("/api/ebay/import-status/{job_id}")
def import_status(job_id: str, request: Request) -> Response:
    """A store import's live progress, or the mirrored record of how it ended
    (see services/jobstore) — an import cut short by a restart reports itself
    done with the reason, so the client settles instead of polling forever."""
    body = jobstore.snapshot_json(job_id, deps.uid(request))
    if body is None:
        raise HTTPException(404, "Unknown import job.")
    return Response(content=body, media_type="application/json")


# --- notifications and buyer messages --------------------------------------
#
# The bell and the inbox: routers/inbox.py, included where the routes were
# defined so they keep their place in the route order.

app.include_router(inbox_routes.router)
app.include_router(ai_consent_routes.router)


# --- sale events: eBay markdown sales, both ways ---------------------------
# routers/sale_events.py; the work is services/sale_events.

app.include_router(sale_event_routes.router)


# --- media tickets: the native shells' key to their own photos ---------------
# routers/media.py; the rules are services/media_access.

app.include_router(media_routes.router)


# --- background removal: the per-seller switch ------------------------------
# Registered above the generic /api/{marketplace}/status routes, which would
# otherwise catch /api/bg-removal/status. See services/bg_removal.

@app.get("/api/bg-removal/status")
def bg_removal_status(request: Request) -> dict:
    """Whether background removal is available, switched on for this seller,
    and how much of this month's allowance is used. Answers anonymous callers
    too (switched off): the shell asks at boot, before login. Registered
    above the generic /api/{marketplace}/status, which would catch it."""
    return bg_removal.status(deps.uid(request))


@app.post("/api/bg-removal/activate")
def bg_removal_activate(request: Request) -> dict:
    """Switch background removal on for this seller. The Settings card only
    calls this after the seller has confirmed that the photos they choose
    will be sent to Photoroom — this route is where that consent is
    recorded."""
    uid = deps.uid(request)
    if not uid and bg_removal.needs_activation():
        raise HTTPException(401, "Log in first.")
    if uid and not ratelimit.check(f"bg-removal-activate:{uid}"):
        raise HTTPException(429, "Too many attempts. Wait a few minutes and "
                                 "try again.")
    try:
        return bg_removal.activate(uid)
    except bg_removal.Refused as exc:
        raise _cutout_refused(exc) from exc


@app.post("/api/bg-removal/deactivate")
def bg_removal_deactivate(request: Request) -> dict:
    uid = deps.uid(request)
    if not uid and bg_removal.needs_activation():
        raise HTTPException(401, "Log in first.")
    return bg_removal.deactivate(uid)


@app.get("/media/{session_id}/optimized/{name}")
def media(session_id: str, name: str, request: Request = None, sig: str = ""):
    """A listing photo, for whoever services/media_access says may have it:
    the owner (cookie or bearer token), anyone holding a signed link (`sig`,
    what a publish hands eBay), anyone at all for a published listing's
    photo, and everyone exactly as before while no database is configured.
    A refusal is the same 404 a missing file gets.

    The same file is served at /media/t/<ticket>/... (routers/media.py) for
    the native shells, whose <img> cannot carry their bearer token.
    """
    path = media_access.photo_path(session_id, name)
    if path is None:
        return media_access.not_found()
    grant = media_access.authorize(
        request, session_id, name, media_access.PHOTO, sig=sig,
        identity=lambda: deps.uid(request))
    if grant.refusal is not None:
        return grant.refusal
    return media_access.photo_response(request, session_id, name, path, grant)


@app.get("/media/{session_id}/video/{name}")
def media_video(session_id: str, name: str, request: Request = None):
    """Serve a listing's video — the local copy, or the bucket's — to its
    owner.

    Deliberately a separate route from /media/.../optimized/{name} rather than
    one with a `kind` parameter: the two answer to different rules. A photo is
    mutable at a stable URL (rotate, crop, cut out) and is revalidated on
    every use; a video is written once under a name of its own and never
    rewritten. And a video is played, not shown, so this one has to answer
    Range requests for a browser to seek in it — which FileResponse does and
    a redirect cannot, hence the local copy first.

    Only the editor reads this. eBay never does: a video reaches eBay by being
    uploaded through the Media API, not by being fetched from a URL, which is
    why no published or signed form opens a video to anyone but its owner.
    """
    found = media_access.video_file(session_id, name)
    if found is None:
        return media_access.not_found()
    safe, path = found
    grant = media_access.authorize(
        request, session_id, safe, media_access.VIDEO,
        identity=lambda: deps.uid(request))
    if grant.refusal is not None:
        return grant.refusal
    return media_access.video_response(session_id, safe, path, grant)


# Clean URLs for the static policy pages (StaticFiles only serves them under
# their exact .html filenames). These are linked from eBay's app settings, the
# App Store listing, and — since a native app has no address bar — from inside
# the app's own Settings screen.
@app.get("/privacy-policy")
def privacy_policy():
    return FileResponse(FRONTEND_DIR / "privacy-policy.html")


@app.get("/terms")
def terms():
    return FileResponse(FRONTEND_DIR / "terms.html")


@app.get("/about")
def about():
    return FileResponse(FRONTEND_DIR / "about.html")


# --- marketplaces (generic connect/status plumbing) ------------------------
# Registered AFTER every literal /api/ebay/* route on purpose: FastAPI matches
# in registration order, so eBay keeps its original handlers (with their
# account-preserving policy logic) and the {marketplace} patterns serve
# everything registered later (Etsy, Depop, ...).


@app.get("/api/marketplaces")
def marketplace_roster(request: Request) -> dict:
    """Every registered marketplace + this user's connection state — drives
    the Settings connection cards and the publish-target chips in one call."""
    uid = deps.uid(request)
    out = []
    for p in marketplaces.all_providers():
        status = p.account_status(uid)
        # "Coming soon": integration built, access still pending on the
        # marketplace's side (Depop's partner review). Self-clears once the
        # credentials land, so the UI needs no second deploy.
        soon, soon_note = marketplaces.coming_soon(p)
        # The other kind of "not yet": configured and working, but the
        # marketplace itself won't let THIS seller authorize it (Etsy's
        # seller-app wall). Per-user, so it can't be folded into coming_soon.
        pending, pending_note = marketplaces.access_pending(p, uid)
        # And the case neither of those covers: the marketplace's wall is up
        # and nothing here knows who gets past it, so the Connect button is
        # live but its outcome is the marketplace's to decide, off-site, with
        # no callback. The UI says so before the seller leaves.
        unverified, unverified_note = marketplaces.access_unverified(p)
        out.append({
            "key": p.key,
            "label": p.label,
            "oauth_ready": p.oauth_ready(),
            "oauth_missing": p.oauth_missing(),
            "coming_soon": soon,
            "coming_soon_note": soon_note,
            "access_pending": pending,
            "access_pending_note": pending_note,
            "access_unverified": unverified,
            "access_unverified_note": unverified_note,
            "connected": bool(status.get("connected")),
            "needs_reconnect": bool(status.get("needs_reconnect")),
            "username": status.get("username", ""),
            "env": status.get("env", "production"),
            "supports": p.supports(),
        })
    return {"marketplaces": out}


# Etsy-specific: the Settings pickers for the shop's shipping profiles,
# return policies and processing profiles (Etsy's analog of
# /api/ebay/policies), and the AI category suggestion. Literal paths, so they
# must sit above the {marketplace} routes.
#
# The per-account Etsy defaults a seller may save: one id per picker. Each is
# an Etsy numeric id, checked on the way in, because a stray value here used
# to surface as int() crashing inside the publish rather than as a 400 at the
# moment the seller could still fix it.
ETSY_SETTING_KEYS = ("shipping_profile_id", "return_policy_id", "readiness_state_id")


@app.get("/api/etsy/settings-options")
def etsy_settings_options(request: Request) -> dict:
    provider = _marketplace_or_404("etsy")
    creds = provider.creds_for(deps.uid(request))
    if not creds:
        raise HTTPException(400, "Connect Etsy first.")
    try:
        profiles = etsy_auth.list_shipping_profiles(
            creds["access_token"], creds["shop_id"])
        policies = etsy_auth.list_return_policies(
            creds["access_token"], creds["shop_id"])
        readiness = etsy_auth.list_readiness_states(
            creds["access_token"], creds["shop_id"])
    except Exception as exc:  # noqa: BLE001
        # `str(exc)` here is httpx's, so it carries the Etsy API base, the
        # path and the seller's own shop_id. Same rule as the eBay lookups.
        raise _lookup_failed("load your Etsy shop's shipping, return and "
                             "processing options", exc) from exc
    settings = creds.get("settings") or {}
    return {
        "shipping_profiles": profiles,
        "return_policies": policies,
        "readiness_states": readiness,
        "currency_code": str(settings.get("currency_code") or ""),
        "selected": {
            key: str(settings.get(key) or "") for key in ETSY_SETTING_KEYS
        },
    }


@app.post("/api/etsy/settings-options")
def save_etsy_settings_options(request: Request, payload: dict) -> dict:
    _marketplace_or_404("etsy")
    uid = deps.signed_in_uid(request)
    fields = {k: str(payload.get(k) or "").strip()
              for k in ETSY_SETTING_KEYS if k in payload}
    if not fields:
        raise HTTPException(400, "No settings provided.")
    stray = [k for k, v in fields.items() if v and not v.isdigit()]
    if stray:
        raise HTTPException(
            400, f"{', '.join(stray)} must be an Etsy id (a number) — pick "
                 "one from the list.")
    # The answer is a claim about a write. P0-06's rule, on a route that kept
    # its own copy of the old behaviour: a save that did not land must not
    # come back as `{"ok": true}`, or the seller closes Settings believing
    # their shipping profile is chosen and every Etsy publish goes out with
    # the old one.
    if not db.save_marketplace_account(uid, "etsy", settings=fields):
        raise errors.StorageUnavailable(
            "Couldn't save your Etsy settings just now. Try again in a "
            "moment.")
    return {"ok": True, "selected": fields}


@app.post("/api/etsy/suggest-taxonomy/{session_id}")
def etsy_suggest_taxonomy(session_id: str, request: Request, payload: dict) -> dict:
    """Best Etsy category for this listing: cheap keyword shortlist over the
    cached seller taxonomy, then one small Claude pick."""
    # 400, not the 404 the other Etsy routes give: this path carries a
    # session_id, and a 404 on a listing-scoped route reads as "your listing
    # is gone" (test_a_listing_we_cannot_read_is_not_missing enforces that).
    # Withheld and unconfigured are one sentence to a seller — this server
    # does not do Etsy — and neither of them is news about their listing.
    if marketplaces.get("etsy") is None or not config.etsy_oauth_ready():
        raise HTTPException(400, "Etsy isn't configured on the server.")
    # A login, and a ceiling per login: this is a Claude call, and it used to
    # be the one AI route anyone could press without signing in.
    uid = deps.uid(request)
    if not uid:
        raise HTTPException(401, "Log in to get an Etsy category suggestion.")
    if not ratelimit.check(f"etsy-taxonomy:{uid}",
                           max_attempts=ratelimit.ETSY_SUGGEST_MAX_CALLS):
        raise HTTPException(
            429, "Too many category lookups at once. Wait a moment and try again.")
    deps.assert_session_owner(session_id, request)
    if config.anthropic_ready():
        deps.ai_gate(request, "text")
    listing = Listing(**(payload.get("listing") or {}))
    try:
        return etsy_service.suggest_taxonomy(listing)
    except Exception as exc:  # noqa: BLE001
        raise _lookup_failed("work out an Etsy category for this listing",
                             exc) from exc


# --- Crosspost: an eBay store, onto Etsy ------------------------------------
# The seller ticks live listings in the manager and answers Etsy's three
# policy questions once for the batch; everything else is filled from what
# eBay already holds (services/crosspost), shown for review, and then
# published through the same door /api/publish uses — never a second copy of
# the fan-out, because the rules that stop a duplicate live listing live
# there.
_CROSSPOST_JOBS = _OneRunPerAccount()
# How long the worker waits between listings. Etsy's limit is 10 requests a
# second for the whole app and a publish is a dozen of them, so a batch that
# went flat out would spend the allowance every seller shares.
CROSSPOST_PACE_SECONDS = float(os.getenv("CROSSPOST_PACE_SECONDS", "0.5") or 0.5)


def _etsy_provider_for(request: Request):
    """The Etsy provider and this user's credentials, or a 400 saying which
    part is missing — withheld, not connected, or not yet seated by Etsy."""
    provider = _marketplace_or_404("etsy")
    uid = deps.signed_in_uid(request)
    pending, note = marketplaces.access_pending(provider, uid)
    if pending:
        raise HTTPException(400, note or "Etsy hasn't opened this app to your shop yet.")
    creds = provider.creds_for(uid)
    if not creds:
        raise HTTPException(400, "Connect your Etsy shop in Settings first.")
    return provider, uid, creds


def _crosspost_candidates(records: list[dict]) -> tuple[list[dict], list[dict]]:
    """(can go, left out) among the records the seller ticked.

    The same three refusals the browser shows before the wizard opens, made
    again here because the browser's copy is a convenience and this one is
    the rule: a listing already on Etsy would be duplicated, an auction is
    something Etsy does not do, and a listing with variations is one this app
    cannot represent as a single price and stock count.
    """
    ready, skipped = [], []
    for rec in records:
        listing = rec.get("listing") or {}
        state = (listing.get("marketplaces") or {}).get("etsy") or {}
        if state.get("status") in ("published", "draft"):
            why = "Already on Etsy."
        elif (rec.get("status") or "") not in ("published", "live"):
            why = "Not live on eBay."
        elif str(listing.get("listing_format") or "FIXED_PRICE").upper() != "FIXED_PRICE":
            why = "An auction — Etsy only does Buy It Now."
        elif listing.get("has_variations"):
            why = "Has variations, which Etsy gets as one price and one stock count."
        else:
            ready.append(rec)
            continue
        skipped.append({"id": rec.get("id"),
                        "title": listing.get("title") or "",
                        "why": why})
    return ready, skipped


@app.post("/api/crosspost/etsy/review")
def crosspost_etsy_review(request: Request, payload: dict) -> dict:
    """What the crosspost would send, per listing, before anything is sent.

    One row each: the tidied title Etsy will get, the category and where it
    was found, the attribution after the batch answers are applied, the tags
    and materials read off the item's own details, and what Etsy would still
    refuse it over.
    """
    _, uid, creds = _etsy_provider_for(request)
    ids = [str(i) for i in (payload.get("listing_ids") or []) if str(i).strip()]
    if not ids:
        raise HTTPException(400, "No listings selected.")
    if len(ids) > BULK_SELECT_CAP:
        raise HTTPException(
            400, f"That's {len(ids)} listings — crosspost up to {BULK_SELECT_CAP} "
                 "at a time and run it again for the rest.")
    # One model call per listing at worst, so it is metered like the single
    # suggestion it is made of.
    if not ratelimit.check(f"crosspost-review:{uid}",
                           max_attempts=ratelimit.ETSY_SUGGEST_MAX_CALLS):
        raise HTTPException(
            429, "Too many crosspost reviews at once. Wait a moment and try again.")
    # Each listing's category may be an AI pick: the AI gate, a text each.
    if config.anthropic_ready():
        deps.ai_gate(request, "text", len(ids))
    mode = "live" if payload.get("mode") == "live" else "draft"
    batch = payload.get("defaults") or {}
    settings = creds.get("settings") or {}
    ready, skipped = _crosspost_candidates(db.get_listings(ids, uid))
    rows, ai_calls = [], 0
    for rec in ready:
        listing = Listing(**(rec.get("listing") or {}))
        row = crosspost.review_row(listing, settings, batch, mode,
                                   suggest=etsy_service.suggest_taxonomy)
        row["id"] = rec.get("id")
        if row["taxonomy"].get("source") == "ai":
            ai_calls += 1
        rows.append(row)
    return {"rows": rows, "skipped": skipped, "ai_calls": ai_calls, "mode": mode}


@app.post("/api/crosspost/etsy/start")
def crosspost_etsy_start(request: Request, payload: dict) -> dict:
    """Run the crosspost the seller reviewed, as a job they can watch and stop."""
    _, uid, _creds = _etsy_provider_for(request)
    items = [i for i in (payload.get("items") or []) if isinstance(i, dict)
             and str(i.get("id") or "").strip()]
    if not items:
        raise HTTPException(400, "Nothing to crosspost.")
    if len(items) > BULK_SELECT_CAP:
        raise HTTPException(
            400, f"That's {len(items)} listings — crosspost up to "
                 f"{BULK_SELECT_CAP} at a time.")
    mode = "live" if payload.get("mode") == "live" else "draft"

    # Check AND reserve in one critical section, like the enrich route: a
    # double tap that passed the check twice would put every listing on Etsy
    # twice, which is the one mistake this whole feature must not make.
    job_id = storage.new_session_id()
    joined = _CROSSPOST_JOBS.reserve(uid, job_id)
    if joined:
        return {"job_id": joined[0], "running": True, "joined": True}
    try:
        records = {r.get("id"): r for r in db.get_listings(
            [str(i["id"]) for i in items], uid)}
        queued = [i for i in items if records.get(str(i["id"]))]
        if not queued:
            raise HTTPException(404, "None of those listings are here anymore.")
        base_url = _base_url(request)
    except BaseException:
        _CROSSPOST_JOBS.release(uid, job_id)
        raise

    jobstore.register(job_id, {
        "id": job_id, "kind": "crosspost-etsy", "phase": "publishing",
        "done": False, "error": None, "current": 0, "total_items": len(queued),
        "items": [{"id": str(i["id"]),
                   "title": (records[str(i["id"])].get("listing") or {}).get("title") or "",
                   "status": "queued"} for i in queued],
        "_ids": [str(i["id"]) for i in queued], "_mode": mode,
        "_queue": [_crosspost_queue_item(i) for i in queued],
        "_done": [], "_inflight": [],
    }, uid=uid)
    threading.Thread(target=_run_crosspost_job,
                     args=(job_id, uid, queued, mode, base_url),
                     daemon=True).start()
    log.info("crosspost %s: started for user=%s listings=%d mode=%s",
             job_id, uid, len(queued), mode)
    return {"job_id": job_id, "running": True, "total": len(queued)}


def _crosspost_queue_item(item: dict) -> dict:
    """What a crosspost needs to send one listing, small enough to mirror:
    its id and what the seller reviewed for it in the wizard."""
    return {"id": str(item.get("id") or ""),
            "etsy": dict(item.get("etsy") or {}),
            "title_override": str(item.get("title_override") or "")}


def _crosspost_one(job_id: str, uid: str, item: dict, mode: str,
                   base_url: str) -> dict:
    """One listing onto Etsy: write the Etsy fields the seller reviewed, then
    publish through the shared fan-out. Returns the row the job reports."""
    listing_id = str(item["id"])
    rec = _owned_by(listing_id, uid)
    if not rec:
        return {"status": "skipped", "message": "That listing isn't here any more."}
    ready, skipped = _crosspost_candidates([rec])
    if skipped:
        return {"status": "skipped", "message": skipped[0]["why"]}

    # An imported listing's photos live on eBay until something adopts them,
    # and Etsy uploads BYTES — the same call "Edit" makes, so the crosspost
    # sends the seller's own photos rather than re-fetching eBay's per item.
    try:
        _adopt_imported_images(listing_id, rec)
        rec = db.get_listing(listing_id) or rec
    except Exception as exc:  # noqa: BLE001 - the publish can still fetch them
        log.warning("crosspost %s: photo adoption failed for %s: %s",
                    job_id, listing_id, exc)

    fields = dict(item.get("etsy") or {})
    title = str(item.get("title_override") or "").strip()

    def _apply(data: dict) -> dict:
        data["etsy"] = {**(data.get("etsy") or {}), **fields}
        if title:
            data["title"] = title
        return data

    data = db.mutate_listing_data(listing_id, _apply, user_id=uid)
    if data is None:
        data = _apply(dict(rec.get("listing") or {}))
    listing = Listing(**{k: v for k, v in data.items() if k in Listing.model_fields})
    outcomes = _publish_targets(listing_id, listing, mode, ["etsy"], uid,
                                base_url, rec)
    outcome = outcomes["etsy"]
    if outcome.ok:
        status = "published" if outcome.status == "published" else "draft"
    elif outcome.outcome_unknown:
        status = "unknown"
    else:
        status = "refused"
    return {"status": status, "listing_id": outcome.listing_id,
            "url": outcome.url, "message": outcome.message,
            "issues": outcome.issues}


def _run_crosspost_job(job_id: str, uid: str, items: list[dict], mode: str,
                       base_url: str, done_ids: Optional[list] = None) -> None:
    """Publish each reviewed listing to Etsy, one at a time.

    Sequential and paced on purpose: Etsy's rate limit is the whole app's,
    a publish is a dozen calls, and a seller watching a progress bar is
    better served by a run that finishes than by one Etsy starts refusing
    half way through. Cancellation is checked between listings — never
    inside one, where stopping would leave a listing created and no photos
    on it.
    """
    done = list(done_ids or [])
    try:
        for index, item in enumerate(items):
            listing_id = str(item["id"])
            if listing_id in done:
                continue
            if jobstore.cancel_requested(job_id):
                log.info("crosspost %s: stopped by the seller at %d of %d",
                         job_id, len(done), len(items))
                break
            jobstore.update(job_id, _inflight=[listing_id])
            try:
                result = _crosspost_one(job_id, uid, item, mode, base_url)
            except etsy_service.RateLimited as exc:
                # Etsy's own "slow down". One wait, then one retry: it is the
                # only refusal that is nobody's mistake and cures itself.
                time.sleep(min(float(getattr(exc, "retry_after", 5.0)), 30.0))
                try:
                    result = _crosspost_one(job_id, uid, item, mode, base_url)
                except Exception as retry_exc:  # noqa: BLE001 - one row, not the run
                    result = {"status": "refused", "message": str(retry_exc)}
            except Exception as exc:  # noqa: BLE001 - one listing must not stop the rest
                log.warning("crosspost %s: %s failed: %s", job_id, listing_id, exc)
                result = {"status": "refused", "message": str(exc)}
            done.append(listing_id)
            snapshot = jobstore.snapshot(job_id, uid) or {}
            reported = list(snapshot.get("items") or [])
            for row in reported:
                if row.get("id") == listing_id:
                    row.update(result)
            jobstore.update(job_id, items=reported, current=len(done),
                            _done=list(done), _inflight=[])
            if index + 1 < len(items):
                time.sleep(CROSSPOST_PACE_SECONDS)
        if not jobstore.cancel_requested(job_id):
            jobstore.update(job_id, done=True, phase="done", _inflight=[])
    except Exception as exc:  # noqa: BLE001 - the job must always settle
        log.exception("crosspost %s: run failed", job_id)
        jobstore.update(job_id, done=True, phase="failed", error=str(exc))
    finally:
        _CROSSPOST_JOBS.release(uid, job_id)


def _resume_interrupted_crossposts(records: list[dict]) -> set[str]:
    """Pick a crosspost back up where the restart left it.

    What matters here is the listing that was IN FLIGHT: Etsy may have
    created it before the process went away, so re-running it blind is how
    one listing becomes two in the seller's shop. It is recorded as unknown
    — the same answer a lost reply gets everywhere else in this app — and
    the run carries on with the rest.
    """
    resumed: set[str] = set()
    for record in records:
        job_id, uid = record.get("id"), record.get("_uid")
        if record.get("kind") != "crosspost-etsy" or not job_id or not uid:
            continue
        if record.get("_cancel") or record.get("done"):
            continue
        ids = [str(i) for i in (record.get("_ids") or [])]
        done = [str(i) for i in (record.get("_done") or [])]
        inflight = [str(i) for i in (record.get("_inflight") or []) if str(i) not in done]
        left = [i for i in ids if i not in done and i not in inflight]
        if not ids:
            continue
        mode = str(record.get("_mode") or "draft")
        try:
            owned = {r.get("id"): r for r in db.get_listings(ids, uid)}
        except Exception as exc:  # noqa: BLE001 - nothing to resume from
            log.warning("crosspost %s: could not re-read its listings: %s", job_id, exc)
            continue
        items = [{"id": i, "title": (owned[i].get("listing") or {}).get("title") or "",
                  "status": "queued"} for i in ids if i in owned]
        for row in items:
            if row["id"] in done:
                row["status"] = "done"
            elif row["id"] in inflight:
                row.update(status="unknown", message=(
                    "The server restarted while this one was being sent, so we "
                    "can't tell whether Etsy created it. Check your Etsy shop's "
                    "drafts before running it again."))
        # Each listing as the seller reviewed it: its Etsy category and
        # attestations, and any title of its own. A bare id sent the rest of
        # the run to Etsy with none of them.
        reviewed = {str(q.get("id")): q for q in (record.get("_queue") or [])
                    if isinstance(q, dict)}
        queue = [reviewed.get(i) or {"id": i} for i in ids if i in owned]
        jobstore.register(job_id, {
            "id": job_id, "kind": "crosspost-etsy", "phase": "publishing",
            "done": False, "error": None, "current": len(done) + len(inflight),
            "total_items": len(items), "items": items,
            "_ids": ids, "_mode": mode, "_done": done + inflight, "_inflight": [],
            "_queue": [_crosspost_queue_item(q) for q in queue],
        }, uid=uid)
        with _CROSSPOST_JOBS.lock:
            _CROSSPOST_JOBS[uid] = job_id
        threading.Thread(
            target=_run_crosspost_job,
            args=(job_id, uid, queue, mode, "", done + inflight),
            daemon=True).start()
        log.info("crosspost %s: resumed with %d left (%d in flight when it died)",
                 job_id, len(left), len(inflight))
        resumed.add(job_id)
    return resumed


def _flow_cookie(marketplace: str) -> str:
    return f"{marketplace}_oauth_flow"


def _marketplace_or_404(marketplace: str):
    """The provider, or 404 — for an unknown key and equally for one this
    deployment withholds (config.MARKETPLACES_ENABLED). A withheld
    marketplace is absent from the roster the UI is built from, so the only
    way to reach these routes for one is by hand; "unknown" is the right
    amount to tell that caller, and it keeps every marketplace route on one
    failure mode instead of two."""
    provider = marketplaces.get(marketplace)
    if provider is None:
        raise HTTPException(404, "Unknown marketplace")
    return provider


@app.get("/api/{marketplace}/connect")
def marketplace_connect(marketplace: str, request: Request,
                        ticket: str = "", native: str = "",
                        return_to: str = "", confirm: str = ""):
    # Pages, not JSON, for every refusal: see ebay_connect.
    provider = marketplaces.get(marketplace)
    if provider is None:
        # The same "unknown" _marketplace_or_404 answers, for a key this
        # deployment does not have or withholds.
        return _connect_stop(
            "Unknown marketplace",
            "Thryft Shop doesn't connect to that marketplace.",
            _connect_back(request, native, return_to), 404)
    if not provider.oauth_ready():
        log.warning("%s connect: OAuth not configured (missing %s)", marketplace,
                    ", ".join(provider.oauth_missing()))
        return _connect_not_ready(request, provider.label, native, return_to)
    try:
        uid, how = _connect_identity(request, ticket, confirm)
        if how == "confirmed" and not uid:
            return _connect_confirm_refused(request, provider.label, native,
                                            return_to)
        if not uid:
            return _connect_refused(request, provider.label, how, native,
                                    return_to)
        if how == "confirmed" and not _connect_account_live(uid):
            return _connect_unavailable(request, provider.label, native,
                                        return_to)
        # Refuse before the redirect, not after: a marketplace that only lets
        # certain accounts authorize it (Etsy, pre-Commercial Access) says so
        # on its OWN page, off-site, with no callback to us — so a seller sent
        # there lands on a dead end we never hear about and cannot explain.
        #
        # Back into the app rather than a raw 403: the Settings button is
        # already disabled for these sellers, so the way to arrive here is a
        # roster fetched before the gate went up — and stranding them on an
        # error page is the exact thing the gate exists to prevent. No flow
        # cookie has been set yet, so the way home is read from this request.
        pending, _ = marketplaces.access_pending(provider, uid)
        if pending:
            _connect_verified(request, uid)
            return _finish_connect(request, f"/?connect_pending={marketplace}",
                                   mode=_connect_mode(request, native))
        # Etsy and Depop match redirect_uri exactly, so — like eBay's RuName —
        # the callback comes back to one origin. Start the flow on it, not here.
        offsite = _offsite_connect(request, uid, f"/api/{marketplace}/connect",
                                   native)
        if offsite is not None:
            return offsite
        # The same stop as eBay's: a ticket alone asks first.
        if how == "ticket":
            return _confirm_connect_page(request, uid, provider.label,
                                         f"/api/{marketplace}/connect", native,
                                         return_to)
    except db.StorageUnavailable:
        return _connect_storage_down(request, provider.label, native, return_to)
    nonce = secrets.token_urlsafe(24)
    url, flow = provider.authorize_url(auth.make_state(uid, nonce))
    resp = RedirectResponse(url)
    # Bind the flow to this browser, exactly like the eBay nonce cookie: the
    # callback requires the nonce here to match the one in the signed state
    # (CSRF protection). Flow secrets (e.g. Etsy's PKCE code_verifier) ride
    # along — httponly, 10 minutes, this browser only.
    _set_flow_cookie(resp, request, _flow_cookie(marketplace),
                     json.dumps({"nonce": nonce, **flow}))
    _mark_native_flow(resp, request, native)
    _mark_return_origin(resp, request, return_to)
    return resp


@app.get("/api/{marketplace}/callback")
def marketplace_callback(marketplace: str, request: Request,
                         code: str = "", state: str = ""):
    provider = marketplaces.get(marketplace)
    if provider is None:
        # Not echoed into a landing: the key is whatever the URL said.
        return _connect_stop(
            "Unknown marketplace",
            "Thryft Shop doesn't connect to that marketplace.",
            _connect_back_to(request,
                             request.cookies.get(NATIVE_RETURN_COOKIE, ""),
                             request.cookies.get(RETURN_ORIGIN_COOKIE, "")), 404)
    # A decline (error=access_denied, no code) is the seller's choice, and
    # is reported as one; anything else that fails here reads as before.
    declined = request.query_params.get("error", "") == "access_denied"
    failed = (f"/?connect_error={marketplace}&why=declined" if declined
              else f"/?connect_error={marketplace}")
    verified = auth.verify_state(state)
    if not verified:
        return _finish_connect(request, failed)
    uid, nonce = verified
    try:
        flow = json.loads(request.cookies.get(_flow_cookie(marketplace), "") or "{}")
    except ValueError:
        flow = {}
    # The nonce in the signed state must match the cookie set at connect time,
    # so a callback can only bind an account to the browser that started the
    # flow (blocks CSRF authorization-code injection).
    if not flow.get("nonce") or flow.get("nonce") != nonce:
        log.warning("%s callback: nonce mismatch (uid=%s)", marketplace, uid)
        return _finish_connect(request, failed)
    _connect_flow_ends(request, _flow_cookie(marketplace))
    # As on eBay's callback: no store for an account deleted or disabled
    # while its seller was at the marketplace.
    try:
        live = _connect_account_live(uid)
    except db.StorageUnavailable:
        return _finish_connect(request,
                               f"/?connect_error={marketplace}&why=storage")
    if not live:
        log.warning("%s callback: uid=%s is gone or disabled", marketplace, uid)
        return _finish_connect(request, f"/?connect_error={marketplace}&why=expired")
    _connect_verified(request, uid)
    if not code:
        return _finish_connect(request, failed)
    try:
        fields = provider.exchange_code(code, flow)
    except Exception as exc:  # noqa: BLE001 - the redirect is the error surface
        log.warning("%s connect failed (uid=%s): %s", marketplace, uid, exc)
        return _finish_connect(request, f"/?connect_error={marketplace}")
    # Same reasoning as the eBay callback: the marketplace authorised, so the
    # grant is real and the seller has no reason to doubt a screen that says
    # "connected" -- while every later publish fails on it. A connection that
    # did not commit is a failed connect, and this is the one moment the
    # seller is still here to retry it.
    if not db.save_marketplace_account(uid, marketplace, **fields):
        log.warning("%s connect authorised but did not persist (uid=%s)",
                    marketplace, uid)
        return _finish_connect(request, f"/?connect_error={marketplace}")
    # Connecting a different account of the same marketplace must not leave the
    # previous account's access token cached against this user id.
    forget = getattr(provider, "forget_cached_creds", None)
    if callable(forget):
        forget(uid)
    # _finish_connect (not a bare RedirectResponse): the native shell needs the
    # ticket handoff this does.
    return _finish_connect(request, f"/?connected={marketplace}")


@app.get("/api/{marketplace}/status")
def marketplace_status(marketplace: str, request: Request) -> dict:
    provider = _marketplace_or_404(marketplace)
    return provider.account_status(deps.uid(request))


@app.post("/api/{marketplace}/disconnect")
def marketplace_disconnect(marketplace: str, request: Request) -> dict:
    provider = _marketplace_or_404(marketplace)
    uid = deps.signed_in_uid(request)
    # A disconnect that did not land is a failed disconnect, and saying so
    # is the whole point: the seller is told nothing changed and can retry,
    # instead of reloading onto a card that still says connected after being
    # told it was not. The write failure is logged with its cause.
    if not provider.disconnect(uid):
        raise HTTPException(503, f"Couldn't disconnect {provider.label} just "
                                 f"now — nothing changed. Try again in a moment.")
    return {"ok": True}


@app.post("/api/{marketplace}/end-listing")
def marketplace_end_listing(marketplace: str, req: SessionOnlyRequest,
                            request: Request) -> dict:
    """End this session's live listing on ONE marketplace. eBay keeps its
    original /api/ebay/end-listing route (registered earlier, so it wins);
    this generic one serves every other provider.

    The record survives as long as the listing is live SOMEWHERE — that
    marketplace's entry is marked ended and the card keeps the state of the
    ones still running. Once nothing is live anywhere, the listing has ended,
    and listing_sync.settle_ended decides what that costs: a mirror is
    removed with its photos, the seller's own listing is filed as ended and
    swept after the grace period. `removed` in the answer says which, so the
    client knows whether to drop the card."""
    provider = _marketplace_or_404(marketplace)
    rec = _owned_listing(req.session_id, request)
    uid = deps.uid(request)
    creds = provider.creds_for(uid)
    if not creds:
        raise HTTPException(400, f"Connect {provider.label} first.")
    # A copy: `rec` stays the record as read, which the writes below are
    # judged against, so the ending's own change (this marketplace's entry)
    # is what reaches the row -- over whatever landed while it was asked.
    data = listing_writes.snapshot(rec.get("listing") or {})
    ctx = PublishContext(
        session_id=req.session_id,
        listing=Listing(**{k: v for k, v in data.items()
                           if k in Listing.model_fields}),
        mode="live", base_url=_base_url(request), uid=uid, prev_record=rec)
    try:
        res = provider.end(ctx, creds)
    except NotImplementedError as exc:
        raise HTTPException(400, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    states = data.setdefault("marketplaces", {})
    entry = dict(states.get(marketplace) or {})
    entry["status"] = "ended"
    entry["error"] = ""
    states[marketplace] = entry
    still_live = any((v or {}).get("status") == "published"
                     for v in states.values())
    # A pre-multi eBay listing may be live without an entry in the map.
    if (not still_live and data.get("ebay_listing_id")
            and not states.get("ebay")
            and rec.get("status") in ("published", "live")):
        still_live = True
    prev_status = rec.get("status") or ""
    if prev_status in ("published", "live") and not still_live:
        # Live nowhere any more: the listing has ended. settle_ended decides
        # whether that means removing the record now (a mirror) or keeping it
        # as ended for its grace period (the seller's own). The provider
        # really did end it, so a write that would not land is reported
        # rather than retried: the alternative is a card that goes on
        # offering to revise and repromote a listing that is gone. Same rule
        # as the eBay route.
        try:
            removed = listing_sync.settle_ended(
                req.session_id, data, rec, uid or rec.get("user_id"),
                why=f"ended on {marketplace}")
        except errors.StorageUnavailable as exc:
            raise errors.StorageUnavailable(
                f"{provider.label} ended the listing, but we couldn't update "
                "your copy here — refresh in a moment to see the right "
                "state.") from exc
        return {"ok": True, **res, "removed": removed}
    # The marketplace really did end the listing, so `ok` is not the lie —
    # the lost write is. The record would still say `published`, and the app
    # would go on offering to revise and repromote something that is gone.
    # Same check the eBay end route already makes.
    landed = listing_writes.save_changes(
        req.session_id, rec, data, fallback_status=prev_status or "draft",
        user_id=uid or rec.get("user_id"), store=db)
    if db.enabled() and not landed:
        raise errors.StorageUnavailable(
            f"{provider.label} ended the listing, but we couldn't record it "
            "just now — refresh in a moment to see the right state.")
    return {"ok": True, **res}


# Serve the frontend (index.html + assets) at the root.
app.mount("/", StaticFiles(directory=str(FRONTEND_DIR), html=True), name="frontend")
