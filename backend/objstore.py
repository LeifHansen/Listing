"""Cloudflare R2 (S3-compatible) object storage for optimized images.

Optional and resilient: with no credentials configured everything is a no-op
and images are served from local disk. When configured, optimized photos are
uploaded to R2 so they survive restarts and are reliably fetchable by eBay —
served through short-lived presigned GETs handed out by the /media route,
never a public bucket URL, whatever R2_PUBLIC_BASE_URL says (see public_url).

The bucket is ensured lazily on first use (created if absent). If that fails —
wrong credentials, an unreachable endpoint — a latch flips the whole module
back to disabled-with-a-reason rather than letting every photo edit degrade
into a 502: misconfigured storage must look exactly like no storage. The
latch expires after a few minutes so a transient blip (DNS at boot, a
Cloudflare hiccup) can't quietly disable storage until the next deploy.

Every call is bounded (connect and read timeouts, a few attempts with
backoff), the bucket check runs on its own thread with no lock held, and a
bucket that starts failing after a good start is noticed: calls fail at once
for a while instead of each waiting out its timeout, and `runtime_degraded()`
tells /api/ready. See "Bounds on every call" and "Runtime health" below.
"""
from __future__ import annotations

import contextlib
import os
import time
import threading
from pathlib import Path
from typing import Optional

from . import config, storage
from .config import log


class ObjectStoreUnavailable(RuntimeError):
    """The bucket could not be reached, or refused the operation.

    Everything else in this module is best-effort by design: a photo that
    cannot be offloaded stays local, a URL that cannot be signed falls back.
    This exists for the one operation where "we could not tell" and "there is
    nothing there" have to be different answers — an erasure. See
    `delete_prefix_strict`.
    """

_RETRY_AFTER = 600  # seconds a failed init latches storage off before retrying

# --- Bounds on every call to the bucket ---------------------------------------
# The client used to be built with no Config at all, so botocore's defaults
# applied: 60s to connect, 60s per read and five "legacy" attempts. Against an
# endpoint that accepted the connection and never answered, the boot-time
# bucket check took 306s, and every later call (an upload, a restore at
# publish time, an erasure) had the same five-minute worst case, on a request
# thread or on the one housekeeping thread. The timeouts are per socket
# operation, not per transfer, so a long upload or download is not cut short
# by them. Tunable from the environment; a value that is not a number costs
# its default and a log line, never the boot.
DEFAULT_CONNECT_TIMEOUT = 3.0
DEFAULT_READ_TIMEOUT = 10.0
DEFAULT_MAX_ATTEMPTS = 3        # "standard" retry mode: backoff with jitter
# The bucket check runs at every boot, when nobody can wait for it: a shorter
# read and at most two attempts, about ten seconds at worst.
_CHECK_READ_TIMEOUT = 5.0
_CHECK_MAX_ATTEMPTS = 2
# A caller that finds the check under way waits this long for it and is then
# told "not available right now", which every caller already handles: a
# photo stays local and is backfilled by the offload pass, an erasure keeps
# its debt (delete_prefix_strict raises for a configured bucket).
_INIT_WAIT = 0.5
_PROBE_WAIT = 120.0             # probe() waits for the check itself; a backstop

_lock = threading.Lock()        # guards the state below; never held across a call
_client = None
_error: Optional[str] = None    # latest init failure, surfaced in /api/health
_error_at: float = 0.0          # when it happened — the latch expires
_generation = 0                 # bumped by _reset_runtime: a check that started
                                # before cannot install its client or latch
_checking: Optional[threading.Event] = None  # set when the check under way ends
_bounds_in_force: dict = {}     # what the live client was built with


def _latched() -> bool:
    return _error is not None and time.time() - _error_at < _RETRY_AFTER


def enabled() -> bool:
    return config.r2_configured() and not _latched()


def last_error() -> Optional[str]:
    """Why object storage shut itself off (None while healthy)."""
    return _error if _latched() else None


def _fail(reason: str) -> None:
    global _error, _error_at
    _error, _error_at = reason, time.time()
    log.warning("objstore: %s — object storage disabled for %d min",
                reason, _RETRY_AFTER // 60)


def _bound(name: str, default: float, low: float, high: float) -> float:
    value = config.env_float(name, default)
    if value <= 0:
        return default  # 0 would mean "do not wait at all", not "no limit"
    return min(max(value, low), high)


def _bounds() -> dict:
    return {
        "connect_timeout_s": _bound("R2_CONNECT_TIMEOUT",
                                    DEFAULT_CONNECT_TIMEOUT, 0.5, 30.0),
        "read_timeout_s": _bound("R2_READ_TIMEOUT",
                                 DEFAULT_READ_TIMEOUT, 0.5, 120.0),
        "max_attempts": int(_bound("R2_MAX_ATTEMPTS",
                                   DEFAULT_MAX_ATTEMPTS, 1, 5)),
    }


def _build(bounds: dict, check: bool = False):
    """A client held to `bounds` (tighter still for the bucket check)."""
    import boto3  # imported lazily so the dep is only needed when used
    from botocore.config import Config

    read, attempts = bounds["read_timeout_s"], bounds["max_attempts"]
    if check:
        read = min(read, _CHECK_READ_TIMEOUT)
        attempts = min(attempts, _CHECK_MAX_ATTEMPTS)
    return boto3.client(
        "s3",
        endpoint_url=f"https://{config.R2_ACCOUNT_ID}.r2.cloudflarestorage.com",
        aws_access_key_id=config.R2_ACCESS_KEY_ID,
        aws_secret_access_key=config.R2_SECRET_ACCESS_KEY,
        region_name="auto",
        config=Config(
            connect_timeout=bounds["connect_timeout_s"], read_timeout=read,
            retries={"total_max_attempts": attempts, "mode": "standard"},
            # upload_optimized runs 8 uploads at once, each of which may
            # split into parts; botocore's default pool of 10 discarded
            # connections under that.
            max_pool_connections=32),
    )


def _ensure_bucket(client) -> Optional[str]:
    """Why the configured bucket is not usable; None when it is (created if
    absent).

    A 403 on the existence check is NOT a failure: a narrowly-scoped token
    (object read/write only, no bucket-level ops) can't answer head_bucket
    but works fine for every object operation this module does — and such
    tokens predate this check, so treating 403 as fatal would break
    deployments that used to work.
    """
    from botocore.exceptions import ClientError

    try:
        client.head_bucket(Bucket=config.R2_BUCKET)
        return None
    except ClientError as exc:
        code = str(exc.response.get("Error", {}).get("Code", ""))
        if code in ("403", "AccessDenied"):
            log.info("objstore: token can't head_bucket (scoped to objects?) — "
                     "assuming bucket %r exists", config.R2_BUCKET)
            return None
        if code not in ("404", "NoSuchBucket"):
            return f"bucket check failed: {exc}"
    try:
        client.create_bucket(Bucket=config.R2_BUCKET)
        log.info("objstore: created R2 bucket %r", config.R2_BUCKET)
        return None
    except ClientError as exc:
        code = str(exc.response.get("Error", {}).get("Code", ""))
        if code in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists"):
            return None  # racing creator — the bucket is there, which is all we need
        return (f"couldn't create bucket {config.R2_BUCKET!r}: {exc}. Create it "
                "once in the Cloudflare dashboard, or use an API token with "
                "Admin R2 access.")


def _get_client():
    """The shared S3 client, or None when disabled, latched, or not ready.

    The first use starts the bucket check on a thread of its own and waits a
    moment for it. The check used to run here, inside the module lock, so a
    request that needed the client queued behind a stalled check for as long
    as it took (305.6s measured). Failures latch the module off until the
    retry window opens, as before."""
    if not enabled():
        return None
    if _client is None:
        done = _start_check()
        if done is not None:
            done.wait(_INIT_WAIT)
    return _client if enabled() else None


def _start_check() -> Optional[threading.Event]:
    """Start the bucket check unless one is under way: one check however
    many callers arrive together. Returns the event set when it ends, or
    None when there is nothing to check."""
    global _checking
    with _lock:
        if _client is not None or _latched():
            return None
        if _checking is not None:
            return _checking
        done = _checking = threading.Event()
        generation = _generation
    try:
        threading.Thread(target=_check, args=(generation, done),
                         name="r2-bucket-check", daemon=True).start()
    except RuntimeError as exc:  # no thread to be had: try again next time
        log.warning("objstore: could not start the bucket check: %s", exc)
        with _lock:
            if _checking is done:
                _checking = None
        done.set()
    return done


def _check(generation: int, done: threading.Event) -> None:
    """The bucket check, with no lock held while it talks to the bucket."""
    global _client, _error, _checking, _bounds_in_force
    client = reason = None
    bounds: dict = {}
    try:
        bounds = _bounds()
        reason = _ensure_bucket(_build(bounds, check=True))
        if reason is None:
            client = _watched(_build(bounds))
    except Exception as exc:  # noqa: BLE001 - endpoint/DNS/etc.
        reason = f"R2 unreachable: {exc}"
    finally:
        with _lock:
            current = generation == _generation
            if current and client is not None:
                _client, _error, _bounds_in_force = client, None, bounds
        if current and client is None:
            _fail(reason or "R2 unreachable")
        with _lock:
            if _checking is done:
                _checking = None
        done.set()
    if current and client is not None:
        log.info("objstore: R2 active (bucket=%s, urls=%s)", config.R2_BUCKET,
                 "public" if config.r2_public_urls() else "presigned")


def probe() -> None:
    """Resolve the bucket check (and any latch) at startup, not on a seller's
    first photo edit; /api/health then reports the real state immediately.
    Waits for the check, which is bounded; main runs this on a thread of its
    own. Best-effort by construction."""
    if not enabled():
        return
    done = _start_check()
    if done is not None:
        done.wait(_PROBE_WAIT)


def _reset_runtime() -> None:
    """Forget the client, any check under way and the runtime health.

    For tests, with every reload of the settings: a check still running from
    before cannot install its client or latch storage off afterwards."""
    global _client, _error, _error_at, _generation, _checking, _bounds_in_force
    with _lock:
        _generation += 1
        _client, _error, _error_at = None, None, 0.0
        _checking, _bounds_in_force = None, {}
    _health.reset()


# --- Runtime health -----------------------------------------------------------
# The latch above only ever saw the boot-time check: a bucket that stopped
# answering an hour later, or a token that stopped being accepted, left
# /api/ready reporting all well while photos piled up on the 1GB volume.
# Every call the live client makes is counted now, through botocore's own
# call events so that no call site can forget, and two things follow:
#
#   * after _TRIP_AFTER calls in a row with no usable answer (no answer at
#     all, a 5xx, throttling), calls fail at once with ObjectStoreUnavailable
#     for _COOL_OFF seconds instead of each costing the full timeout; then
#     one call is let through to find out whether the bucket is back;
#   * `runtime_degraded()` says so, for /api/ready and the health alarm.
#
# An answer is not a failure: a 404 for a photo that is not there is the
# bucket working. A refusal (a write turned away, the bucket gone) is quick,
# so it opens nothing, but _REFUSED_WRITES of them in a row degrade until a
# write succeeds again. Presigning a URL makes no call and is never refused.
_TRIP_AFTER = 2
_COOL_OFF = 30.0
_REFUSED_WRITES = 3
_WRITES = frozenset({
    "PutObject", "CopyObject", "CreateMultipartUpload", "UploadPart",
    "UploadPartCopy", "CompleteMultipartUpload", "DeleteObject",
    "DeleteObjects"})


class _Health:
    """Outcomes of the calls the live client has made since boot."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self.failures = 0        # calls in a row with no usable answer
            self.refusals = 0        # writes in a row the bucket turned away
            self.open_until = 0.0    # time.monotonic(): refuse at once until
            self.calls = self.failed = self.refused = self.shed = 0
            self.last_failure: Optional[str] = None
            self.last_failure_at: Optional[float] = None
            self.last_success_at: Optional[float] = None

    def _state(self) -> str:
        if self.failures >= _TRIP_AFTER:
            return "unreachable"
        if self.refusals >= _REFUSED_WRITES:
            return "refusing"
        return "failing" if self.failures else "ok"

    def state(self) -> str:
        with self._lock:
            return self._state()

    def admit(self) -> Optional[str]:
        """None to let a call through; otherwise why it is refused at once."""
        with self._lock:
            if self.failures < _TRIP_AFTER:
                return None
            now = time.monotonic()
            if now >= self.open_until:
                # The cool-off is over. This call finds out whether the
                # bucket is back; the rest keep failing fast until it does.
                self.open_until = now + _COOL_OFF
                return None
            self.shed += 1
            return (f"object storage is not reachable right now "
                    f"({self.failures} calls in a row failed, last: "
                    f"{self.last_failure}); trying again in "
                    f"{self.open_until - now:.0f}s")

    def record(self, op: str, outcome: str, detail: str = "") -> None:
        """`outcome` is "ok", "failed" (no usable answer) or "refused"."""
        with self._lock:
            before = self._state()
            self.calls += 1
            if outcome == "failed":
                self.failed += 1
                self.failures += 1
                self.last_failure, self.last_failure_at = detail, time.time()
                if self.failures >= _TRIP_AFTER:
                    self.open_until = time.monotonic() + _COOL_OFF
            else:
                self.failures, self.open_until = 0, 0.0
                if outcome == "refused":
                    self.refused += 1
                    self.refusals += 1
                    self.last_failure, self.last_failure_at = detail, time.time()
                else:
                    self.last_success_at = time.time()
                    if op in _WRITES:
                        self.refusals = 0
            after = self._state()
            failures, refusals, last = self.failures, self.refusals, self.last_failure
        if after == before:
            return
        if after == "unreachable":
            log.warning("objstore: %d calls to the bucket failed in a row "
                        "(last: %s); calls fail at once for %ds between tries",
                        failures, last, int(_COOL_OFF))
        elif after == "refusing":
            log.warning("objstore: the bucket refused %d writes in a row "
                        "(last: %s)", refusals, last)
        elif before in ("unreachable", "refusing"):
            log.info("objstore: the bucket is answering again")

    def snapshot(self) -> dict:
        def _iso(ts: Optional[float]) -> Optional[str]:
            if ts is None:
                return None
            return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))

        with self._lock:
            wait = self.open_until - time.monotonic()
            return {
                "state": self._state(),
                "failures_in_a_row": self.failures,
                "refused_writes_in_a_row": self.refusals,
                "calls": self.calls,
                "failed_calls": self.failed,
                "refused_calls": self.refused,
                "calls_failed_fast": self.shed,
                "retry_in_s": (round(wait, 1)
                               if self.failures >= _TRIP_AFTER and wait > 0
                               else None),
                "last_failure": self.last_failure,
                "last_failure_at": _iso(self.last_failure_at),
                "last_success_at": _iso(self.last_success_at),
            }


_health = _Health()


def _before_call(**_kwargs) -> None:
    refusal = _health.admit()
    if refusal is not None:
        raise ObjectStoreUnavailable(refusal)


def _after_call(http_response=None, parsed=None, model=None, **_kwargs) -> None:
    status = int(getattr(http_response, "status_code", 0) or 0)
    op = str(getattr(model, "name", "") or "")
    code = str(((parsed or {}).get("Error") or {}).get("Code") or "")
    detail = f"{op}: HTTP {status} {code}".strip()
    if status >= 500 or status == 429:
        _health.record(op, "failed", detail)
    elif code == "NoSuchBucket" or (status in (401, 403) and op in _WRITES):
        _health.record(op, "refused", detail)
    else:
        _health.record(op, "ok")


def _after_call_error(exception=None, event_name: str = "", **_kwargs) -> None:
    op = event_name.rsplit(".", 1)[-1]
    _health.record(op, "failed", f"{op}: {type(exception).__name__}: {exception}")


def _watched(client):
    """`client`, with every call it makes counted (and refused while the
    bucket is unreachable). A stand-in without botocore's events is
    returned as it is."""
    events = getattr(getattr(client, "meta", None), "events", None)
    if events is not None:
        events.register("before-call.s3", _before_call)
        events.register("after-call.s3", _after_call)
        events.register("after-call-error.s3", _after_call_error)
    return client


def runtime_degraded() -> bool:
    """True while a bucket that started fine is failing calls: a run of
    calls with no usable answer, or of writes it refused."""
    return _health.state() in ("unreachable", "refusing")


def reachable() -> bool:
    """False while calls are being refused at once after a run of failures:
    a pass that would ask the bucket thousands of things should stop."""
    return _health.state() != "unreachable"


def runtime_health() -> dict:
    """How the bucket has answered since boot, and the bounds in force. For
    the operator's diagnostics: it carries error text."""
    return {**_health.snapshot(), "bounds": dict(_bounds_in_force) or None}


def _no_client(what: str) -> RuntimeError:
    """What a raw call raises with no client to make it with. "Not
    configured" only when that is true: a configured bucket that is latched
    off, or not checked yet, is a different answer and says so."""
    if config.r2_configured():
        return ObjectStoreUnavailable(
            f"could not {what}: object storage is not reachable right now "
            f"({last_error() or 'its bucket check has not finished'})")
    return RuntimeError("object storage (R2) is not configured")


def key_for(session_id: str, name: str, kind: str = "optimized") -> str:
    # Same sanitization as the on-disk session dir, so the key a photo is
    # uploaded under (raw id, e.g. "ebay-123") and the key housekeeping checks
    # (dir name "ebay123") can never diverge.
    #
    # `kind` is the session subdirectory -- "optimized" for photos,
    # storage.VIDEO_SUBDIR for a listing video. It mirrors the on-disk layout
    # deliberately: session_prefix() below is what the erasure and the orphan
    # sweep delete by, and both already cover everything under the session, so
    # a new media kind is cleaned up the day it is added rather than the day
    # somebody remembers it.
    return f"sessions/{storage.safe_session_name(session_id)}/{kind}/{name}"


def video_key_for(session_id: str, name: str) -> str:
    """The bucket key for one listing video."""
    return key_for(session_id, storage.safe_video_name(name),
                   kind=storage.VIDEO_SUBDIR)


# The one folder of the bucket a public URL may name: nothing lives there
# today. Everything else in the bucket is private -- a listing's photos and
# videos (sessions/, a draft's included, pushed there at upload) and the
# error archive (ops/) -- and a public URL to any of it is a permanent copy
# that anyone can fetch and no check in the app can take back. So
# R2_PUBLIC_BASE_URL applies under this prefix only; anything meant for the
# public belongs here or, better, in a bucket of its own.
PUBLIC_PREFIX = "public/"


def _publishable(key: str) -> bool:
    parts = key.split("/")
    return (key.startswith(PUBLIC_PREFIX) and len(parts) > 1
            and all(part not in ("", ".", "..") for part in parts))


def public_url(key: str) -> str:
    """The bucket's public URL for a key under PUBLIC_PREFIX. Raises
    ValueError for any other key: a listing's media must never get one."""
    if not _publishable(key):
        raise ValueError(f"only keys under {PUBLIC_PREFIX} have a public URL")
    return f"{config.R2_PUBLIC_BASE_URL}/{key}"


def url_for(key: str, expires: int = 3600) -> Optional[str]:
    """A browser/eBay-fetchable URL for an object: a presigned GET good for
    `expires` seconds -- or, when R2_PUBLIC_BASE_URL is set, the public URL
    of a key under PUBLIC_PREFIX, and of nothing else. None when disabled or
    the presign fails."""
    if not enabled():
        return None
    if config.r2_public_urls() and _publishable(key):
        return public_url(key)
    try:
        return presigned_get(key, expires)
    except Exception as exc:  # noqa: BLE001 - never break the request
        log.warning(f"objstore: presign failed: {exc}")
        return None


def upload(local_path: Path, key: str,
           content_type: str = "image/jpeg") -> Optional[str]:
    """Upload a file to R2 and return a fetchable URL. None on failure/disabled.

    `content_type` defaults to image/jpeg because for most of this module's
    life every object was one. It is not cosmetic for a video: a browser
    handed an MP4 as image/jpeg will not play it, and the /media route
    redirects straight at the bucket rather than re-stating the type.
    """
    try:
        client = _get_client()
        if client is None:
            return None
        client.upload_file(
            str(local_path), config.R2_BUCKET, key,
            ExtraArgs={"ContentType": content_type},
        )
        return url_for(key)
    except Exception as exc:  # noqa: BLE001 - never break the request
        log.warning(f"objstore: upload failed: {exc}")
        return None


def upload_video(session_id: str, local_path: Path, name: str) -> Optional[str]:
    """Best-effort offload of one listing video to R2.

    The volume this app runs on is 1GB and a video may be 150MB of it, so the
    bucket is where a video lives for anything but the minutes around its
    upload. Best-effort like the photo path: a video that cannot be offloaded
    stays local and is served from there.
    """
    if not enabled() or not local_path.is_file():
        return None
    return upload(local_path, video_key_for(session_id, name),
                  content_type="video/mp4")


def upload_optimized(session_id: str, local_dir: Path, names: list[str]) -> None:
    """Best-effort upload of a session's optimized images to R2.

    Uploads run concurrently: these are network round trips, and a pile of 40
    photos done one at a time added tens of seconds to whatever was waiting on
    it. boto3 clients are thread-safe for this, and the per-file upload already
    swallows its own failures, so a slow or failing photo can't hold up the
    rest."""
    if not enabled():
        return
    paths = [(local_dir / name, name) for name in names]
    paths = [(p, n) for p, n in paths if p.is_file()]
    if not paths:
        return
    if len(paths) == 1:
        upload(paths[0][0], key_for(session_id, paths[0][1]))
        return
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(max_workers=min(8, len(paths))) as pool:
        for path, name in paths:
            pool.submit(upload, path, key_for(session_id, name))


# --- Raw object access --------------------------------------------------------
# Unlike the best-effort functions above, these RAISE on failure, because
# their callers need to know: the error-log archive (put_bytes) must not
# report a day as archived that never reached the bucket, and an imported
# listing's own offloaded photo (get_bytes, via image_import) is either read
# back or reported as one missing photo.

def put_bytes(data: bytes, key: str, content_type: str) -> None:
    """Upload raw bytes to R2. Raises when R2 is unconfigured or the put fails."""
    client = _get_client()
    if client is None:
        raise _no_client(f"store {key}")
    client.put_object(Bucket=config.R2_BUCKET, Key=key, Body=data,
                      ContentType=content_type)


def get_bytes(key: str) -> bytes:
    """Download an object's bytes from R2. Raises on failure."""
    client = _get_client()
    if client is None:
        raise _no_client(f"read {key}")
    return client.get_object(Bucket=config.R2_BUCKET, Key=key)["Body"].read()


def presigned_get(key: str, expires: int = 3600) -> str:
    """Presigned GET URL for a private bucket (see url_for). Raises on failure."""
    client = _get_client()
    if client is None:
        raise RuntimeError("object storage (R2) is not configured")
    return client.generate_presigned_url(
        "get_object", Params={"Bucket": config.R2_BUCKET, "Key": key},
        ExpiresIn=expires)


def _temp_beside(path: Path) -> Path:
    """A temp name next to `path` that no other writer can be using.

    Unique per process and thread, as images._save_atomic's is, and for the
    same reason: a fixed `<name>.tmp` let two restores of one photo share a
    file -- the second write truncated the first, and the second rename found
    nothing and reported the photo gone.
    """
    return path.with_name(
        f".{path.name}.{os.getpid():x}.{threading.get_ident():x}.tmp")


def _discard(tmp: Optional[Path]) -> None:
    """Remove a temp file a failed restore left behind; a no-op after a
    rename. Unique names that were never cleaned up would be litter on a 1GB
    volume under names nothing reuses."""
    if tmp is not None:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)


def restore(key: str, local_path: Path) -> bool:
    """Bring an offloaded object back to disk (atomically). Used at publish
    time so eBay always fetches a locally-served file — never a redirect to a
    short-lived signed URL whose handling by eBay's image fetcher we don't
    control. False on any failure; never raises."""
    tmp = None
    try:
        client = _get_client()
        if client is None:
            return False
        data = client.get_object(Bucket=config.R2_BUCKET, Key=key)["Body"].read()
        local_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = _temp_beside(local_path)
        tmp.write_bytes(data)
        tmp.replace(local_path)
        return True
    except Exception as exc:  # noqa: BLE001 - caller falls back to its clear error
        log.warning(f"objstore: restore of {key} failed: {exc}")
        return False
    finally:
        _discard(tmp)


def download(key: str, local_path: Path) -> bool:
    """`restore`, streamed — for objects too big to hold in memory.

    restore() above reads the whole object into a bytes and then writes it,
    which is fine for a photo and is two copies of a 150MB video on a small
    box. boto3's download_file chunks
    it. Same contract otherwise: atomic via a temp name, False on any
    failure, never raises.
    """
    tmp = None
    try:
        client = _get_client()
        if client is None:
            return False
        local_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = _temp_beside(local_path)
        client.download_file(config.R2_BUCKET, key, str(tmp))
        tmp.replace(local_path)
        return True
    except Exception as exc:  # noqa: BLE001 - caller falls back to its own error
        log.warning(f"objstore: download of {key} failed: {exc}")
        return False
    finally:
        _discard(tmp)


def exists(key: str) -> bool:
    """True when the object is really in the bucket. Used before freeing a
    local copy — the upload path is best-effort, so "we tried to upload it"
    is NOT proof, and deleting an un-uploaded photo would break a live
    listing's images. False on any doubt (including a client error)."""
    try:
        client = _get_client()
        if client is None:
            return False
        client.head_object(Bucket=config.R2_BUCKET, Key=key)
        return True
    except Exception:  # noqa: BLE001 - missing object or transient error
        return False


def head(key: str) -> Optional[dict]:
    """{"size": bytes, "modified": epoch seconds} for an object in the
    bucket, or None when it is missing or cannot be asked about -- the same
    "None on any doubt" as exists()."""
    try:
        client = _get_client()
        if client is None:
            return None
        meta = client.head_object(Bucket=config.R2_BUCKET, Key=key)
        modified = meta.get("LastModified")
        return {"size": int(meta.get("ContentLength") or 0),
                "modified": modified.timestamp() if modified else 0.0}
    except Exception:  # noqa: BLE001 - missing object or transient error
        return None


def delete(key: str) -> None:
    """Best-effort delete of an object from R2. Never raises."""
    try:
        client = _get_client()
        if client is None:
            return
        client.delete_object(Bucket=config.R2_BUCKET, Key=key)
    except Exception as exc:  # noqa: BLE001 - never break the request
        log.warning(f"objstore: delete failed: {exc}")


def session_prefix(session_id: str) -> str:
    """The key prefix holding one session's objects — the bucket-side
    counterpart of storage.session_dir(). Shares safe_session_name with
    key_for so the two can never disagree about a session's name."""
    return f"sessions/{storage.safe_session_name(session_id)}/"


class _KeysRefused(Exception):
    """A bulk delete that answered, but refused some of its keys."""

    def __init__(self, prefix: str, removed: int, refused: list[dict]):
        self.removed = removed
        first = refused[0]
        super().__init__(
            f"{len(refused)} object(s) under {prefix} were not deleted "
            f"(first: {first.get('Key')}: {first.get('Code')} {first.get('Message')})")


def _delete_under(client, prefix: str) -> int:
    """Delete every object under `prefix` with `client`; how many went.
    Raises whatever the client raises — the two callers below decide what a
    failure means.

    A bulk delete can SUCCEED while refusing some of its keys: with Quiet it
    answers only the failures, in `Errors`. Counting every key sent as gone
    let an erasure that left photos behind report itself complete, and the
    deletion queue then dropped the debt for good. Every page is still
    attempted; refusals raise _KeysRefused at the end, carrying the count of
    what did go."""
    removed = 0
    refused: list[dict] = []
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=config.R2_BUCKET, Prefix=prefix):
        keys = [{"Key": o["Key"]} for o in page.get("Contents", [])]
        if not keys:
            continue
        # delete_objects caps at 1000 keys per call, which is also the
        # paginator's default page size, so a page always fits.
        resp = client.delete_objects(Bucket=config.R2_BUCKET,
                                     Delete={"Objects": keys, "Quiet": True})
        errors = (resp or {}).get("Errors") or []
        refused.extend(errors)
        removed += len(keys) - len(errors)
    if refused:
        raise _KeysRefused(prefix, removed, refused)
    return removed


def delete_prefix(prefix: str) -> int:
    """Delete every object under `prefix`; returns how many were removed.

    The bucket — not the local directory — is the authority on what a session
    still has stored. Deleting by walking the local dir silently missed every
    photo the reclaim pass had already offloaded (it uploads to R2 and then
    unlinks the local copy), which for any listing older than the offload TTL
    is all of them. Best-effort like the rest of this module; never raises.
    """
    try:
        client = _get_client()
        if client is None:
            return 0
        return _delete_under(client, prefix)
    except _KeysRefused as exc:
        log.warning(f"objstore: delete_prefix({prefix}): {exc}")
        return exc.removed
    except Exception as exc:  # noqa: BLE001 - never break the request
        log.warning(f"objstore: delete_prefix({prefix}) failed: {exc}")
        return 0


def delete_prefix_strict(prefix: str) -> int:
    """delete_prefix, but a failure is reported rather than counted as zero.

    For erasure. The deletion queue drops a listing's debt the moment its
    purge returns without raising -- `db.finish_media_purge` says so in its
    own docstring -- so a delete that answers `0` for an unreachable bucket
    leaves the photos in R2 for ever, with the account that owned them
    already gone. That is the failure the durable queue exists to prevent,
    and it was reachable through the one line that swallowed the error.

    Returns the same count as its tolerant twin, so a caller that wants both
    the number and the truth has one call to make.
    """
    client = _get_client()
    if client is None:
        # No bucket CONFIGURED is a configuration, not a failure: there is
        # genuinely nothing in object storage to erase.
        #
        # A bucket that IS configured and merely unreachable is the opposite
        # answer, and `_get_client` returns None for both. That is the hole
        # this function was written to close, re-opened one layer down: the
        # latch above flips the module off for ten minutes after a single
        # failed init — a DNS blip at boot, which this app takes often
        # because the background remover is memory-hungry and gets
        # restarted — and every erasure landing in that window returned 0.
        # Zero reads as "nothing there", `finish_media_purge` drops the
        # debt, and the photos stay in R2 for ever with the account that
        # owned them already deleted.
        #
        # `r2_configured` is the honest question here, not `enabled`:
        # `enabled` is false while latched, which is precisely the case that
        # must raise.
        if config.r2_configured():
            raise ObjectStoreUnavailable(
                f"could not erase objects under {prefix}: object storage is "
                f"not reachable ({_error or 'no client'})")
        return 0
    try:
        return _delete_under(client, prefix)
    except Exception as exc:  # noqa: BLE001 - re-raised as our own type
        log.warning(f"objstore: delete_prefix_strict({prefix}) failed: {exc}")
        raise ObjectStoreUnavailable(
            f"could not erase objects under {prefix}: {exc}") from exc
