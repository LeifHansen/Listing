"""A photo bucket that fails after a good start is noticed, and not waited on.

Until now only the boot-time bucket check could mark object storage as
broken. A bucket that stopped answering an hour later, or a token that
stopped being accepted, left /api/ready saying `degraded: false`: every upload
quietly failed with a warning, photos piled up on the 1GB volume, and the
first automated signal was a full disk. And each of those failing calls cost
its full timeout, on a request thread or on the one housekeeping thread.

What is pinned here, against the real boto3 client talking HTTP to a local
stand-in for the bucket:

  * a few calls in a row with no usable answer mark storage as degraded, and
    then calls fail at once (with the honest "not reachable right now")
    instead of each waiting out its timeout -- until, after a cool-off, one
    call is let through and finds the bucket back;
  * an answer is not a failure: a 404 for a photo that is not there is the
    bucket working;
  * writes the bucket turns away are reported too, until a write succeeds;
  * an erasure is still never told "nothing was there" while the bucket is
    failing, and a presigned URL, which needs no call, is still handed out;
  * /api/ready's `object_storage.degraded` says so, and the operator's view
    says why.
"""
from __future__ import annotations

import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import pytest

pytest.importorskip("boto3")

import boto3  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402

from backend import objstore  # noqa: E402

KEY = "sessions/abc123/optimized/img_000.jpg"
R2 = {"R2_ACCOUNT_ID": "acct", "R2_ACCESS_KEY_ID": "k",
      "R2_SECRET_ACCESS_KEY": "s"}


class _Bucket:
    """What the stand-in does, set by the test: "ok", "error" (500 on
    everything), "refuse" (403 on writes) or "stall" (never answers)."""

    def __init__(self) -> None:
        self.mode = "ok"
        self.objects: dict[str, bytes] = {KEY: b"jpeg"}
        self.requests: list[tuple[str, str]] = []
        self.release = threading.Event()


def _handler(bucket: _Bucket):
    class _Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args) -> None:
            pass

        def _body(self) -> bytes:
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                data = b""
                while True:
                    size = int(self.rfile.readline().split(b";")[0].strip()
                               or b"0", 16)
                    if size == 0:
                        while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                            pass
                        return data
                    data += self.rfile.read(size)
                    self.rfile.readline()
            length = int(self.headers.get("Content-Length") or 0)
            return self.rfile.read(length) if length else b""

        def _reply(self, status: int, body: bytes = b"",
                   headers: dict | None = None) -> None:
            self.send_response(status)
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _error(self, status: int, code: str) -> None:
            self._reply(status, (
                '<?xml version="1.0" encoding="UTF-8"?>'
                f"<Error><Code>{code}</Code><Message>{code}</Message></Error>"
            ).encode(), {"Content-Type": "application/xml"})

        def _handle(self) -> None:
            body = self._body() if self.command in ("PUT", "POST") else b""
            bucket.requests.append((self.command, self.path))
            if bucket.mode == "stall":
                bucket.release.wait(30)
                self.close_connection = True
                return
            if bucket.mode == "error":
                return self._error(500, "InternalError")
            write = self.command in ("PUT", "POST", "DELETE")
            if bucket.mode == "refuse" and write:
                return self._error(403, "AccessDenied")
            # Path-style: /<bucket>/<key>; the bucket itself is /<bucket>.
            parts = urlsplit(self.path).path.lstrip("/").split("/", 1)
            key = parts[1] if len(parts) > 1 else ""
            if not key:
                return self._reply(200)
            if self.command == "PUT":
                bucket.objects[key] = body
                return self._reply(200, headers={"ETag": '"e"'})
            if self.command == "DELETE":
                bucket.objects.pop(key, None)
                return self._reply(204)
            if key not in bucket.objects:
                return self._error(404, "NoSuchKey")
            return self._reply(200, bucket.objects[key], {
                "Content-Type": "image/jpeg", "ETag": '"e"',
                "Last-Modified": "Wed, 01 Jan 2025 00:00:00 GMT"})

        do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = _handle

    return _Handler


@pytest.fixture()
def bucket(monkeypatch):
    """The real boto3 client, pointed at a local stand-in for R2."""
    state = _Bucket()
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(state))
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    endpoint = f"http://127.0.0.1:{server.server_address[1]}"
    real = boto3.client

    def _pointed(*args, **kwargs):
        kwargs["endpoint_url"] = endpoint     # only the address changes
        return real(*args, **kwargs)

    monkeypatch.setattr(boto3, "client", _pointed)
    yield state
    state.release.set()
    server.shutdown()
    server.server_close()


@pytest.fixture()
def started(fresh_config, bucket):
    """Storage configured, checked and running against the stand-in, with
    one-second reads and one attempt so a failing call is quick to make."""
    fresh_config(**R2, R2_READ_TIMEOUT="1", R2_MAX_ATTEMPTS="1")
    objstore.probe()
    assert objstore.enabled() and objstore._get_client() is not None
    assert objstore.runtime_degraded() is False
    return bucket


def _timed(fn):
    start = time.monotonic()
    try:
        out = fn()
    except Exception as exc:  # noqa: BLE001 - the test inspects it
        out = exc
    return out, time.monotonic() - start


def test_a_bucket_that_stops_answering_is_reported_and_not_waited_on(started):
    started.mode = "stall"
    for _ in range(objstore._TRIP_AFTER):
        found, took = _timed(lambda: objstore.exists(KEY))
        assert found is False
        assert took < 5, f"a stalled call took {took:.1f}s"

    assert objstore.runtime_degraded() is True
    assert objstore.reachable() is False
    assert objstore.enabled() is True, "the boot latch is a different thing"

    sent = len(started.requests)
    found, took = _timed(lambda: objstore.exists(KEY))
    assert found is False and took < 0.5, f"waited {took:.1f}s on a known-bad bucket"
    raised, took = _timed(lambda: objstore.put_bytes(b"x", "logs/a.gz", "x/y"))
    assert isinstance(raised, objstore.ObjectStoreUnavailable)
    assert "not reachable right now" in str(raised)
    assert took < 0.5
    assert len(started.requests) == sent, "calls were still sent to the bucket"


def test_an_erasure_is_not_told_nothing_was_there(started):
    started.mode = "error"
    for _ in range(objstore._TRIP_AFTER):
        objstore.exists(KEY)
    assert objstore.runtime_degraded() is True

    with pytest.raises(objstore.ObjectStoreUnavailable):
        objstore.delete_prefix_strict(objstore.session_prefix("abc123"))


def test_a_presigned_url_needs_no_call_and_is_still_handed_out(started):
    started.mode = "error"
    for _ in range(objstore._TRIP_AFTER):
        objstore.exists(KEY)
    assert objstore.reachable() is False

    url, took = _timed(lambda: objstore.url_for(KEY))
    assert isinstance(url, str) and KEY in url
    assert took < 0.5


def test_the_bucket_is_tried_again_and_used_when_it_is_back(started,
                                                            monkeypatch):
    monkeypatch.setattr(objstore, "_COOL_OFF", 0.3)
    started.mode = "error"
    for _ in range(objstore._TRIP_AFTER):
        assert objstore.exists(KEY) is False
    assert objstore.runtime_degraded() is True

    started.mode = "ok"
    assert objstore.exists(KEY) is False, "still cooling off: not asked"
    time.sleep(0.4)
    assert objstore.exists(KEY) is True, "after the cool-off one call goes through"
    assert objstore.runtime_degraded() is False
    assert objstore.runtime_health()["state"] == "ok"


def test_a_missing_photo_is_an_answer_not_a_failure(started):
    for _ in range(5):
        assert objstore.exists("sessions/abc123/optimized/gone.jpg") is False
        assert objstore.head("sessions/abc123/optimized/gone.jpg") is None
    assert objstore.runtime_degraded() is False
    health = objstore.runtime_health()
    assert health["state"] == "ok" and health["failed_calls"] == 0
    assert health["calls"] >= 10


def test_writes_the_bucket_turns_away_are_reported(started):
    started.mode = "refuse"
    for _ in range(objstore._REFUSED_WRITES):
        with pytest.raises(ClientError):
            objstore.put_bytes(b"x", "logs/a.gz", "application/gzip")
    assert objstore.runtime_degraded() is True
    assert objstore.reachable() is True, "a quick refusal is not waited on"
    assert objstore.exists(KEY) is True, "reads still go through"

    started.mode = "ok"
    objstore.put_bytes(b"x", "logs/a.gz", "application/gzip")
    assert objstore.runtime_degraded() is False


def test_the_operator_sees_why(started):
    assert objstore.exists(KEY) is True
    started.mode = "error"
    for _ in range(objstore._TRIP_AFTER):
        objstore.exists(KEY)
    health = objstore.runtime_health()
    assert health["state"] == "unreachable"
    assert health["failures_in_a_row"] == objstore._TRIP_AFTER
    assert "HeadObject" in health["last_failure"]
    assert "500" in health["last_failure"]
    assert health["last_success_at"] is not None
    assert health["retry_in_s"] is not None
    assert health["bounds"] == {"connect_timeout_s": 3.0, "read_timeout_s": 1.0,
                                "max_attempts": 1}


def test_ready_reports_a_bucket_that_fails_after_boot(started):
    pytest.importorskip("fastapi")
    pytest.importorskip("PIL")
    from fastapi.testclient import TestClient

    from backend import main

    client = TestClient(main.app)
    state = client.get("/api/ready").json()["object_storage"]
    assert state == {"configured": True, "degraded": False}

    started.mode = "error"
    for _ in range(objstore._TRIP_AFTER):
        objstore.exists(KEY)
    res = client.get("/api/ready")
    assert res.json()["object_storage"]["degraded"] is True
    assert "error" not in str(res.json()["object_storage"]).lower(), (
        "booleans only on the public payload")


def test_the_offload_pass_stops_asking_a_failing_bucket(started, caplog):
    """The reclaim pass asks the bucket about up to 4000 files and uploads
    up to 300, one after another, on the thread the erasure and refund
    passes wait behind. Once the bucket is known to be failing, the rest of
    the pass is skipped rather than refused 4000 times; nothing local goes."""
    import os

    pytest.importorskip("fastapi")
    pytest.importorskip("PIL")
    from backend import config, main

    photos = config.SESSIONS_DIR / "abc123" / "optimized"
    photos.mkdir(parents=True, exist_ok=True)
    for i in range(20):
        photo = photos / f"img_{i + 1:03d}.jpg"
        photo.write_bytes(b"jpeg")
        os.utime(photo, (1, 1))
    started.mode = "error"

    freed, took = _timed(lambda: main._offload_to_r2(max_age_seconds=60))

    assert freed == 0
    assert len(list(photos.iterdir())) == 20, "a local copy went"
    health = objstore.runtime_health()
    assert health["state"] == "unreachable"
    assert health["calls_failed_fast"] == 0, (
        f"the pass kept asking: {health['calls_failed_fast']} calls refused")
    assert sum("upload failed" in r.getMessage() for r in caplog.records) <= 1
    assert took < 10
