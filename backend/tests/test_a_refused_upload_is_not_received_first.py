"""An upload that is going to be refused is refused before it is received
(audit IN-01, AI-12, ME-03).

FastAPI reads and spools a whole multipart body before the handler or any
dependency runs, so every check used to come after the upload: a 150 MB photo
was received whole and then refused as too large, an anonymous bulk upload
was received whole and then answered 401, and nothing limited how often an
address could make the machine do that. services/body_limit decides first:

  * a Content-Length over the route's ceiling: 413 before a byte is read;
  * the routes that always go to AI (bulk upload, shelf scan, an upload that
    asks for the pipeline in its query string): signed in, not paused, a
    current agreement, from the headers alone;
  * uploads per address and per seller per 15 minutes;
  * the body counted as it streams, and each part of an upload against the
    per-photo cap, so the parser is stopped as soon as either is passed.

The app is driven as ASGI here, with a body that counts what the server
pulls from it: "refused before it is received" is a number of bytes.
"""
from __future__ import annotations

import asyncio
import json

import pytest

pytest.importorskip("fastapi")
# backend.main imports Pillow and the Anthropic SDK at load; the lint job
# installs neither, and the full suite (smoke) runs this file with both.
pytest.importorskip("PIL")
pytest.importorskip("anthropic")

from backend import config  # noqa: E402

BOUNDARY = "thryftboundary7d1"
CHUNK = 64 * 1024
MIB = 1024 * 1024


def _part(name: str, filename: str, size: int) -> bytes:
    head = (f"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"; "
            f"filename=\"{filename}\"\r\nContent-Type: image/jpeg\r\n\r\n")
    return head.encode() + b"\xff" * size + b"\r\n"


def _body(*sizes: int) -> bytes:
    parts = b"".join(_part("files", f"p{i}.jpg", n) for i, n in enumerate(sizes))
    return parts + f"--{BOUNDARY}--\r\n".encode()


class _Client:
    """One request's body, handed over in chunks, counting what was taken."""

    def __init__(self, body: bytes, declare: bool = True):
        self.body = body
        self.declare = declare
        self.taken = 0
        self._done = asyncio.Event()

    async def receive(self):
        if self.taken < len(self.body):
            chunk = self.body[self.taken:self.taken + CHUNK]
            self.taken += len(chunk)
            return {"type": "http.request", "body": chunk,
                    "more_body": self.taken < len(self.body)}
        await self._done.wait()        # a client that stays connected
        return {"type": "http.disconnect"}


def _call(path: str, body: bytes, declare: bool = True, query: str = "",
          headers: tuple = (), method: str = "POST",
          content_type: str = f"multipart/form-data; boundary={BOUNDARY}"):
    """(status, headers, json body, bytes the server pulled)."""
    from backend import main

    client = _Client(body, declare)
    raw = [(b"host", b"testserver"), (b"content-type", content_type.encode())]
    if declare:
        raw.append((b"content-length", str(len(body)).encode()))
    raw += [(k.encode(), v.encode()) for k, v in headers]
    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1",
        "method": method, "scheme": "http", "path": path,
        "raw_path": path.encode(), "query_string": query.encode(),
        "root_path": "", "headers": raw,
        "client": ("203.0.113.9", 50000), "server": ("testserver", 80),
    }
    out = {"status": None, "headers": {}, "body": b""}

    async def send(message):
        if message["type"] == "http.response.start":
            out["status"] = message["status"]
            out["headers"] = {k.decode().lower(): v.decode()
                              for k, v in message.get("headers", [])}
        elif message["type"] == "http.response.body":
            out["body"] += message.get("body", b"")

    async def run():
        task = asyncio.ensure_future(main.app(scope, client.receive, send))
        try:
            await asyncio.wait_for(task, timeout=60)
        finally:
            client._done.set()

    asyncio.run(run())
    try:
        data = json.loads(out["body"] or b"null")
    except ValueError:
        data = out["body"]
    return out["status"], out["headers"], data, client.taken


@pytest.fixture()
def accounts(dbmod):
    """A server with accounts, and nobody signed in unless a test says so."""
    from backend import main
    return main


def test_an_anonymous_bulk_upload_is_refused_before_it_is_received(accounts):
    status, _, data, taken = _call("/api/bulk/upload", _body(2 * MIB, 2 * MIB))
    assert status == 401
    assert data["code"] == "login_required"
    assert taken == 0


def test_an_upload_that_asks_for_drafting_is_refused_before_it_is_received(
        accounts):
    status, _, data, taken = _call("/api/upload", _body(MIB),
                                   query="pipeline=true")
    assert (status, data["code"], taken) == (401, "login_required", 0)


@pytest.mark.real_ai_consent
def test_a_seller_who_has_not_agreed_is_asked_before_the_upload(
        accounts, monkeypatch):
    monkeypatch.setattr(accounts.deps, "uid", lambda request: "u-asked")
    status, _, data, taken = _call("/api/bulk/upload", _body(MIB))
    assert status == 428
    assert data["code"] == "ai_consent_required"
    assert data["consent"]["version"]
    assert taken == 0


def test_a_declared_body_over_the_ceiling_is_refused_unread(monkeypatch):
    monkeypatch.setattr(config, "REQUEST_MAX_UPLOAD_BYTES", 2 * MIB)
    status, _, data, taken = _call("/api/upload", _body(MIB, MIB, MIB))
    assert status == 413
    assert data["code"] == "too_large"
    assert taken == 0


def test_a_photo_over_the_cap_is_stopped_as_it_arrives(monkeypatch):
    """No Content-Length to go on: the one part is counted as it streams and
    the parser stopped just past the per-photo cap, not after the whole of
    it has been spooled."""
    monkeypatch.setattr(config, "REQUEST_MAX_PHOTO_BYTES", MIB)
    status, _, data, taken = _call("/api/upload", _body(6 * MIB), declare=False)
    assert status == 413
    assert data["code"] == "too_large"
    assert "over 1 MB" in data["detail"]
    assert taken <= MIB + 64 * 1024 + 2 * CHUNK


def test_a_body_with_no_length_is_counted_against_the_ceiling(monkeypatch):
    """A JSON route takes a few megabytes at most; a chunked body that keeps
    coming is stopped at the ceiling."""
    monkeypatch.setattr(config, "REQUEST_MAX_BYTES", MIB)
    body = b'{"listing_ids": ["' + b"x" * (5 * MIB) + b'"]}'
    status, _, data, taken = _call("/api/listings/enrich", body, declare=False,
                                   content_type="application/json")
    assert status == 413
    assert data["code"] == "too_large"
    assert taken <= MIB + CHUNK


def test_a_refusal_carries_the_app_shells_cors_headers(monkeypatch):
    monkeypatch.setattr(config, "REQUEST_MAX_UPLOAD_BYTES", MIB)
    status, headers, _, _ = _call(
        "/api/upload", _body(2 * MIB),
        headers=(("origin", "capacitor://localhost"),))
    assert status == 413
    assert headers.get("access-control-allow-origin") == "capacitor://localhost"


def test_uploads_from_one_address_are_throttled(monkeypatch):
    monkeypatch.setattr(config, "UPLOAD_LIMIT_REQUESTS", (0, 2))
    monkeypatch.setattr(config, "REQUEST_MAX_PHOTO_BYTES", MIB)
    big = _body(2 * MIB)        # counted, then refused for the photo's size
    for _ in range(2):
        status, _, _, _ = _call("/api/upload", big)
        assert status == 413
    status, headers, data, taken = _call("/api/upload", big)
    assert status == 429
    assert data["code"] == "upload_rate_limited"
    assert int(headers["retry-after"]) > 0
    assert data["retry_after"] == int(headers["retry-after"])
    assert taken == 0


def test_megabytes_per_address_are_throttled_too(monkeypatch):
    monkeypatch.setattr(config, "UPLOAD_LIMIT_MB", (0, 16))
    monkeypatch.setattr(config, "REQUEST_MAX_PHOTO_BYTES", MIB)
    status, _, _, _ = _call("/api/upload", _body(9 * MIB))   # two 8 MB steps
    assert status == 413        # counted, then refused for the photo's size
    status, _, data, taken = _call("/api/upload", _body(MIB // 2))
    assert (status, data["code"], taken) == (429, "upload_rate_limited", 0)


def test_a_body_of_no_declared_length_is_counted_as_it_arrives(monkeypatch):
    """With no Content-Length there is nothing to charge up front: each 8 MB
    is charged as it arrives, and the body is stopped when the allowance
    runs out rather than taken whole and counted afterwards."""
    monkeypatch.setattr(config, "UPLOAD_LIMIT_MB", (0, 16))
    body = _body(7 * MIB, 7 * MIB, 7 * MIB)
    status, headers, data, taken = _call("/api/upload", body, declare=False)
    assert (status, data["code"]) == (429, "upload_rate_limited")
    assert data["retry_after"] == int(headers["retry-after"]) > 0
    assert 16 * MIB < taken <= 16 * MIB + CHUNK


def test_a_plain_upload_from_an_installed_app_still_goes_through(monkeypatch):
    """Backward compatibility (B5): an anonymous plain upload, the way apps
    built before this send one, is accepted as before."""
    from io import BytesIO

    from fastapi.testclient import TestClient
    from PIL import Image

    from backend import main
    monkeypatch.setattr(main.objstore, "enabled", lambda: False)
    buf = BytesIO()
    Image.new("RGB", (320, 240), (10, 120, 200)).save(buf, "JPEG")
    res = TestClient(main.app).post(
        "/api/upload", data={"remove_bg": "false"},
        files=[("files", ("a.jpg", buf.getvalue(), "image/jpeg"))])
    assert res.status_code == 200, res.text
    assert res.json()["session_id"]
