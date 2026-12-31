"""How much of a request the server takes, and from whom, decided before it
is read.

FastAPI parses a multipart body before the handler or any dependency runs,
and Starlette's parser writes every file part to a temporary file with no
size limit of its own. So every check a handler made -- the 60 MB per photo,
the 400 MB per batch, the login -- came after the whole body had been
received and spooled (audit IN-01, AI-12, ME-03): a 150 MB photo was read
whole before being refused as too large, and an anonymous caller chose how
much temporary disk and upload bandwidth the one machine spent on requests
that were going to be answered 401.

This middleware sits between CORS and the routes (registered in main.py just
before CORSMiddleware, so refusals still carry the CORS, security and
request-id headers) and decides, in this order:

  1. SIZE BY DECLARATION. A Content-Length over the route's ceiling is
     answered 413 before a byte is read.
  2. WHO, for the routes that always send the photos to an AI provider (the
     bulk upload, the shelf scan, and an upload that asks for the drafting
     pipeline in its query string, `?pipeline=true`): signed in, AI not
     paused, a current AI agreement -- the first three steps of
     deps.ai_gate, from the headers alone. A refusal is sent before the
     upload is accepted. (An upload that asks for the pipeline only in its
     form fields, as apps built before this did, is gated by the handler
     after the body: the size limits below still bound it.)
  3. HOW OFTEN, for the upload routes: requests and megabytes per address
     and per signed-in seller, per 15 minutes (429, Retry-After). Megabytes
     are counted in 8 MB steps, by the declared length; a body with no
     declared length is counted as it arrives and stopped when it runs out.
  4. SIZE AS IT ARRIVES. The body is counted as it streams in, against the
     same ceiling (a missing or false Content-Length gains nothing), and on
     the upload and scan routes each multipart part is counted too, so one
     photo over the per-photo cap is stopped as soon as it passes it, not
     after it has all been spooled. The parser is then made to stop, which
     closes (deletes) the temporary files it had written, and the answer is
     a 413 (or the 429 of step 3).

It also finishes the AI gate's refusals (services/ai_guard): a refusal a
handler turned into a plain HTTPException of its own on the way out gets its
`code`, its `retry_after` and its Retry-After header back here.
"""
from __future__ import annotations

import json
import math
import re
from typing import Optional

from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, QueryParams
from starlette.exceptions import HTTPException
from starlette.formparsers import MultiPartException
from starlette.requests import Request

from .. import config
from ..config import log
from ..errors import StorageUnavailable
from . import ai_guard

_MIB = 1024 * 1024
# A part's own headers and the boundary lines around it, on top of the photo.
_PART_SLACK = 64 * 1024
# The shelf scan reads at most this many frames (main.shelf_scan).
_SCAN_FRAMES = 8
# The upload throttle counts megabytes in steps of this size: the limiter
# keeps one timestamp per unit, so a 1 MB step would let 2,048 addresses
# hold half a gigabyte of them. A step is rounded up, so a single photo is
# one step.
_UPLOAD_STEP = 8 * _MIB
_BOUNDARY_RE = re.compile(r'boundary\s*=\s*"?([^";,\s]+)"?', re.I)
_TRUE = ("1", "true", "yes", "on")

TOO_LARGE = "too_large"
UPLOAD_RATE_LIMITED = "upload_rate_limited"


class BodyTooLarge(MultiPartException):
    """Raised into whoever is reading the body once it has passed a cap.
    A MultiPartException, so Starlette's parser closes the temporary files
    it already wrote and stops; the middleware then answers 413."""


# --- which route is which ------------------------------------------------------

def family(path: str) -> str:
    if (path in ("/api/upload", "/api/bulk/upload")
            or path.startswith("/api/upload-more/")):
        return "upload"
    if path == "/api/shelf-scan":
        return "scan"
    if path.startswith("/api/listings/") and path.endswith("/video"):
        return "video"
    if (path in ("/api/edit-image", "/api/image/remove-bg")
            or path.startswith("/api/cutout/")):
        return "image"
    return "default"


def ceiling(kind: str) -> int:
    """The largest body a route of this kind takes, in bytes."""
    if kind == "upload":
        return config.REQUEST_MAX_UPLOAD_BYTES
    if kind == "scan":
        return _SCAN_FRAMES * config.SHELF_SCAN_FRAME_BYTES + _MIB
    if kind == "video":
        return config.REQUEST_MAX_VIDEO_BYTES
    if kind == "image":
        return config.REQUEST_MAX_IMAGE_BYTES
    return config.REQUEST_MAX_BYTES


def part_cap(kind: str) -> Optional[int]:
    """The largest one multipart part may be on a route of this kind."""
    if kind == "upload":
        return config.REQUEST_MAX_PHOTO_BYTES + _PART_SLACK
    if kind == "scan":
        return config.SHELF_SCAN_FRAME_BYTES + _PART_SLACK
    return None


def wants_ai(scope) -> bool:
    """Whether this request always sends what it carries to an AI provider."""
    path = scope.get("path", "")
    if path in ("/api/bulk/upload", "/api/shelf-scan"):
        return True
    if path == "/api/upload":
        query = QueryParams(scope.get("query_string", b"").decode("latin-1"))
        return (query.get("pipeline") or "").strip().lower() in _TRUE
    return False


def _mb(n: int) -> int:
    return max(1, n // _MIB)


def _too_large_sentence(kind: str) -> str:
    if kind == "upload":
        return (f"That's more than {_mb(ceiling(kind))} MB of photos at once. "
                "Upload fewer at a time.")
    if kind == "scan":
        return "Those frames are too large to scan. Try a shorter video."
    if kind == "video":
        return f"That video is too large (max {_mb(ceiling(kind))} MB)."
    if kind == "image":
        return "That photo is too large to edit here."
    return "That request is too large."


def _part_too_large_sentence(kind: str) -> str:
    if kind == "scan":
        return "A frame was too large."
    return (f"One of those photos is over {_mb(config.REQUEST_MAX_PHOTO_BYTES)}"
            " MB. Upload a smaller copy of it.")


def _declared(headers: Headers) -> Optional[int]:
    raw = headers.get("content-length")
    if raw is None:
        return None
    try:
        n = int(raw)
    except ValueError:
        return None
    return n if n >= 0 else None


def _boundary(headers: Headers) -> Optional[bytes]:
    ctype = headers.get("content-type", "")
    if not ctype.lower().startswith("multipart/"):
        return None
    found = _BOUNDARY_RE.search(ctype)
    return found.group(1).encode("latin-1") if found else None


# --- the part meter --------------------------------------------------------------

class PartMeter:
    """The size of the multipart part being received, counted as the body
    streams in and without parsing it: the bytes since the last boundary.

    A delimiter split across two chunks is found through a tail of the last
    len(delimiter) - 1 bytes; positions are absolute, so nothing is counted
    twice. Boundaries cannot contain CR or LF, so a delimiter never overlaps
    itself."""

    def __init__(self, boundary: bytes, cap: int):
        self.delim = b"\r\n--" + boundary
        self.cap = cap
        self.tail = b""
        self.fed = 0
        self.part_start = 0

    def feed(self, chunk: bytes) -> bool:
        """Count `chunk`; False once a part has passed the cap."""
        if not chunk:
            return True
        data = self.tail + chunk
        base = self.fed - len(self.tail)
        at = max(0, self.part_start - base)
        while True:
            found = data.find(self.delim, at)
            if found < 0:
                break
            if base + found - self.part_start > self.cap:
                return False
            self.part_start = base + found + len(self.delim)
            at = found + len(self.delim)
        self.fed += len(chunk)
        keep = len(self.delim) - 1
        self.tail = data[-keep:]
        return self.fed - self.part_start <= self.cap


# --- answers ------------------------------------------------------------------------

def _encode(body: dict) -> bytes:
    return json.dumps(body, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":")).encode("utf-8")


async def _answer(send, status: int, body: dict,
                  headers: Optional[dict] = None) -> None:
    data = _encode(body)
    raw = [(b"content-type", b"application/json"),
           (b"content-length", str(len(data)).encode())]
    for name, value in (headers or {}).items():
        raw.append((name.lower().encode("latin-1"), str(value).encode("latin-1")))
    await send({"type": "http.response.start", "status": status,
                "headers": raw})
    await send({"type": "http.response.body", "body": data})


def _with_code(start: dict, body: bytes, refusal: ai_guard.Refused):
    """A handler's own rendering of an AI refusal, with the refusal's code,
    retry_after and Retry-After put back. Anything else is left as it is."""
    try:
        data = json.loads(body or b"null")
    except ValueError:
        return start, body
    if (not isinstance(data, dict) or "code" in data
            or data.get("detail") != refusal.detail):
        return start, body
    data = {**data, **refusal.body()}
    new = _encode(data)
    headers = [(k, v) for k, v in start.get("headers", [])
               if k.lower() not in (b"content-length", b"retry-after")]
    headers.append((b"content-length", str(len(new)).encode()))
    if refusal.retry_after:
        headers.append((b"retry-after", str(refusal.retry_after).encode()))
    return {**start, "headers": headers}, new


class _Intake:
    """One request's receive and send, counted and watched."""

    def __init__(self, receive, send, kind: str, limit: int,
                 meter: Optional[PartMeter], charge=None):
        self._receive = receive
        self._send = send
        self.kind = kind
        self.limit = limit
        self.meter = meter
        # charge(bytes so far) -> None, or the answer that stops the body
        # (the upload throttle, for a body with no declared length).
        self.charge = charge
        self.total = 0
        # (status, body, headers) once this middleware has refused the body.
        self.refusal: Optional[tuple] = None
        self.started = False
        self.answered = False
        self._held: Optional[dict] = None
        self._held_body: list[bytes] = []
        self._held_refusal: Optional[ai_guard.Refused] = None

    async def receive(self):
        if self.refusal is not None:
            raise BodyTooLarge(self.refusal[1]["detail"])
        message = await self._receive()
        if message.get("type") == "http.request":
            chunk = message.get("body", b"") or b""
            self.total += len(chunk)
            sentence = None
            if self.total > self.limit:
                sentence = _too_large_sentence(self.kind)
            elif self.meter is not None and not self.meter.feed(chunk):
                sentence = _part_too_large_sentence(self.kind)
            if sentence is not None:
                log.info("intake: refused a %s body at %d bytes", self.kind,
                         self.total)
                self.refusal = (413, {"detail": sentence, "code": TOO_LARGE},
                                {})
            elif self.charge is not None:
                self.refusal = self.charge(self.total)
            if self.refusal is not None:
                raise BodyTooLarge(self.refusal[1]["detail"])
        return message

    async def answer_refusal(self) -> None:
        self.answered = True
        status, body, headers = self.refusal
        await _answer(self._send, status, body, headers)

    async def send(self, message) -> None:
        kind = message.get("type")
        if self.answered:
            return  # the route's answer to a body this middleware refused
        if kind == "http.response.start":
            if self.refusal is not None and not self.started:
                await self.answer_refusal()
                return
            refusal = ai_guard.pending_refusal()
            if refusal is not None and message.get("status") == refusal.status_code:
                self._held, self._held_body = message, []
                self._held_refusal = refusal
                return
            self.started = True
            await self._send(message)
            return
        if kind == "http.response.body" and self._held is not None:
            self._held_body.append(message.get("body", b"") or b"")
            if message.get("more_body", False):
                return
            start, body = _with_code(self._held, b"".join(self._held_body),
                                     self._held_refusal)
            self._held = None
            self.started = True
            await self._send(start)
            await self._send({"type": "http.response.body", "body": body})
            return
        await self._send(message)


class BodyLimit:
    """The middleware. `deps` is routers/deps, passed in by main.py and read
    at call time (a test that patches deps.uid is seen here too)."""

    def __init__(self, app, deps=None):
        self.app = app
        self.deps = deps

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        token = ai_guard.begin_request()
        try:
            await self._http(scope, receive, send)
        finally:
            ai_guard.end_request(token)

    async def _http(self, scope, receive, send) -> None:
        kind = family(scope.get("path", ""))
        limit = ceiling(kind)
        headers = Headers(scope=scope)
        declared = _declared(headers)
        if declared is not None and declared > limit:
            log.info("intake: refused a %s body of %d bytes before reading it",
                     kind, declared)
            await _answer(send, 413, {"detail": _too_large_sentence(kind),
                                      "code": TOO_LARGE})
            return
        charge = None
        if scope.get("method") == "POST" and kind in ("upload", "scan"):
            refused, charge = await self._before_body(scope, kind, declared)
            if refused is not None:
                status, body, extra = refused
                await _answer(send, status, body, extra)
                return
        boundary = _boundary(headers)
        cap = part_cap(kind)
        meter = PartMeter(boundary, cap) if boundary and cap else None
        intake = _Intake(receive, send, kind, limit, meter, charge)
        try:
            await self.app(scope, intake.receive, intake.send)
        except Exception:
            if intake.refusal is not None and not intake.started:
                if not intake.answered:
                    await intake.answer_refusal()
                return
            raise

    async def _before_body(self, scope, kind: str, declared: Optional[int]):
        """(refusal or None, the throttle's charge for a body of unknown
        length, or None)."""
        request = Request(scope)
        try:
            return await run_in_threadpool(self._admit, request, scope, kind,
                                           declared)
        except ai_guard.Refused as exc:
            return (exc.status_code, exc.body(), dict(exc.headers or {})), None
        except HTTPException as exc:
            return (exc.status_code, {"detail": exc.detail},
                    dict(exc.headers or {})), None
        except StorageUnavailable as exc:
            return (503, {"detail": str(exc) or "Storage is unavailable right "
                                                 "now — please try again in a "
                                                 "moment."}, {}), None

    def _admit(self, request: Request, scope, kind: str,
               declared: Optional[int]):
        deps = self.deps
        user_id = deps.uid(request) if deps is not None else None
        if wants_ai(scope):
            ai_guard.check_caller(user_id)
        if kind != "upload":
            return None, None
        client = deps.limit_client(request) if deps is not None else "?"
        return _throttle(user_id, client, declared)


def _steps(n_bytes: int) -> int:
    return max(1, math.ceil(n_bytes / _UPLOAD_STEP))


def _throttled(key: str, wait: int):
    log.info("intake: upload throttled (%s)", key.split(":", 1)[0])
    wait = max(1, int(wait))
    minutes = max(1, round(wait / 60))
    return (429, {
        "detail": ("That's a lot of uploading in a short time. Try again in "
                   f"about {minutes} minute{'' if minutes == 1 else 's'}."),
        "code": UPLOAD_RATE_LIMITED, "retry_after": wait},
        {"Retry-After": str(wait)})


def _throttle(user_id: Optional[str], client: str, declared: Optional[int]):
    """Upload requests and megabytes, per address and per seller, per 15
    minutes: (refusal or None, charge or None). A body with no declared
    length is charged its first step now and each further step as it
    arrives, by the charge this returns, which stops it when it runs out."""
    req_account, req_address = config.UPLOAD_LIMIT_REQUESTS
    mb_account, mb_address = config.UPLOAD_LIMIT_MB
    steps = _steps(declared or 0)
    mb_keys = []
    if mb_address:
        mb_keys.append((f"upload-mb-ip:{client}", _steps(mb_address * _MIB)))
    if user_id and mb_account:
        mb_keys.append((f"upload-mb:{user_id}", _steps(mb_account * _MIB)))
    checks = []
    if req_address:
        checks.append((f"upload-ip:{client}", req_address, 1))
    if user_id and req_account:
        checks.append((f"upload:{user_id}", req_account, 1))
    checks += [(key, limit, steps) for key, limit in mb_keys]
    for key, limit, units in checks:
        ok, wait = ai_guard.take(key, limit, units)
        if not ok:
            return _throttled(key, wait), None
    if declared is not None or not mb_keys:
        return None, None
    charged = 1

    def charge(total: int):
        nonlocal charged
        while charged < _steps(total):
            for key, limit in mb_keys:
                ok, wait = ai_guard.take(key, limit, 1)
                if not ok:
                    return _throttled(key, wait)
            charged += 1
        return None

    return None, charge
