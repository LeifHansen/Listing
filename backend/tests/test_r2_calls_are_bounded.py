"""Calls to the photo bucket are bounded, and no caller waits behind another's.

The R2 client was built with no Config at all, so botocore's defaults applied:
60s to connect, 60s per read, and "legacy" retries (five attempts). Against an
endpoint that accepts the connection and then says nothing -- a Cloudflare
stall, a black-holed route -- the startup bucket check was measured at 306s
(five connections, one a minute). It ran INSIDE the module lock, so a /media
request that needed the client in the meantime waited 305.6s behind it. After
a successful start the same untimed client served every later call, so an
upload, a restore at publish time or an erasure had the same five-minute
worst case, on a request thread or on the one housekeeping thread.

What is pinned here:

  * every client is built with connect and read timeouts and the bounded
    "standard" retry mode (exponential backoff with jitter);
  * the bucket check runs on its own thread with no lock held, once however
    many callers arrive together; a caller that arrives while it is running
    waits a moment at most and is then told "not available right now", which
    every caller already handles;
  * against a real socket that accepts and never answers, the check gives up
    in seconds and the latch still trips, as before;
  * the settings can be tuned, and a value that is not a number cannot stop
    the app.
"""
from __future__ import annotations

import socket
import threading
import time

import pytest

pytest.importorskip("boto3")

import boto3  # noqa: E402
from botocore.exceptions import EndpointConnectionError  # noqa: E402

from backend import objstore  # noqa: E402

KEY = "sessions/abc123/optimized/img_000.jpg"
R2 = {"R2_ACCOUNT_ID": "acct", "R2_ACCESS_KEY_ID": "k",
      "R2_SECRET_ACCESS_KEY": "s"}


class _Healthy:
    """A bucket that answers at once."""

    def head_bucket(self, Bucket):  # noqa: N803 - boto3's argument names
        return {}

    def generate_presigned_url(self, *_a, **_k):
        return "https://signed.example/img_000.jpg"

    def upload_file(self, *_a, **_k):
        return None


@pytest.fixture()
def built(monkeypatch):
    """Every boto3.client() call the module makes: (kwargs, client)."""
    calls: list[dict] = []

    def _client(*_args, **kwargs):
        calls.append(kwargs)
        return _Healthy()

    monkeypatch.setattr(boto3, "client", _client)
    return calls


def test_every_client_is_built_with_timeouts_and_a_bounded_retry_mode(
        fresh_config, built):
    fresh_config(**R2)

    objstore.probe()

    assert built, "the bucket check never built a client"
    for kwargs in built:
        cfg = kwargs.get("config")
        assert cfg is not None, "a client with botocore's 60s/60s defaults"
        assert 0 < cfg.connect_timeout <= 5
        assert 0 < cfg.read_timeout <= 15
        assert cfg.retries["mode"] == "standard"
        assert 1 <= cfg.retries["total_max_attempts"] <= 3
    assert objstore._get_client() is not None, "a healthy bucket is usable"


def test_the_bucket_check_itself_is_held_to_tighter_bounds(fresh_config,
                                                           built):
    """It runs at every boot, and a boot is when nobody can wait."""
    fresh_config(**R2)

    objstore.probe()

    check, runtime = built[0]["config"], built[-1]["config"]
    assert check.read_timeout <= runtime.read_timeout
    assert check.retries["total_max_attempts"] <= 2


@pytest.fixture()
def stalled_check(monkeypatch):
    """A bucket check that hangs until released: (entered, release, calls)."""
    entered, release = threading.Event(), threading.Event()
    calls: list[str] = []

    class _Stalled(_Healthy):
        def head_bucket(self, Bucket):  # noqa: N803
            calls.append(Bucket)
            entered.set()
            release.wait(10)
            return {}

    monkeypatch.setattr(boto3, "client", lambda *_a, **_k: _Stalled())
    yield entered, release, calls
    release.set()


def _timed(fn):
    start = time.monotonic()
    out = fn()
    return out, time.monotonic() - start


def test_a_request_does_not_wait_behind_a_stalled_bucket_check(
        fresh_config, stalled_check, tmp_path):
    """The regression: /media in presigned mode and an upload both used to
    queue on the lock the check held for as long as it took."""
    entered, release, _calls = stalled_check
    fresh_config(**R2)
    boot = threading.Thread(target=objstore.probe, daemon=True)
    boot.start()
    assert entered.wait(5), "the bucket check never started"

    url, waited = _timed(lambda: objstore.url_for(KEY))
    assert waited < 2.5, f"a request waited {waited:.1f}s behind the check"
    assert url is None, "not available yet is the honest answer"

    photo = tmp_path / "img_000.jpg"
    photo.write_bytes(b"jpeg")
    uploaded, waited = _timed(lambda: objstore.upload(photo, KEY))
    assert waited < 2.5, f"an upload waited {waited:.1f}s behind the check"
    assert uploaded is None, "the photo stays local and is backfilled later"

    release.set()
    boot.join(5)
    assert not boot.is_alive()
    assert objstore.url_for(KEY) == "https://signed.example/img_000.jpg", (
        "once the check has passed, the bucket is used")


def test_many_callers_at_once_run_one_bucket_check(fresh_config,
                                                   stalled_check):
    entered, release, calls = stalled_check
    fresh_config(**R2)
    threads = [threading.Thread(target=objstore._get_client, daemon=True)
               for _ in range(6)]
    for t in threads:
        t.start()
    assert entered.wait(5)
    release.set()
    for t in threads:
        t.join(5)
    assert calls == [objstore.config.R2_BUCKET], (
        "one check, not one per caller")


def test_a_failed_check_still_latches_storage_off(fresh_config, monkeypatch):
    """Unchanged: misconfigured storage must look exactly like no storage."""
    class _Down(_Healthy):
        def head_bucket(self, Bucket):  # noqa: N803
            raise EndpointConnectionError(endpoint_url="https://r2.invalid")

    monkeypatch.setattr(boto3, "client", lambda *_a, **_k: _Down())
    fresh_config(**R2)

    objstore.probe()

    assert objstore.enabled() is False
    assert "unreachable" in (objstore.last_error() or "")
    assert objstore.config.r2_configured() is True


@pytest.fixture()
def black_hole():
    """A real socket that accepts connections and never answers."""
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(64)
    held: list[socket.socket] = []
    stop = threading.Event()

    def _accept():
        srv.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = srv.accept()
                held.append(conn)
            except OSError:
                continue

    threading.Thread(target=_accept, daemon=True).start()
    yield f"http://127.0.0.1:{srv.getsockname()[1]}", held
    stop.set()
    for conn in held:
        conn.close()
    srv.close()


def test_a_bucket_that_accepts_and_never_answers_is_given_up_on_in_seconds(
        fresh_config, monkeypatch, black_hole):
    """The audit's probe, as a test: the real boto3 against a real socket.
    It took 306s with the defaults; the bounds here make it a few seconds."""
    endpoint, held = black_hole
    real = boto3.client

    def _pointed(*args, **kwargs):
        kwargs["endpoint_url"] = endpoint     # only the address changes
        return real(*args, **kwargs)

    monkeypatch.setattr(boto3, "client", _pointed)
    fresh_config(**R2, R2_CONNECT_TIMEOUT="1", R2_READ_TIMEOUT="1")

    boot = threading.Thread(target=objstore.probe, daemon=True)
    started = time.monotonic()
    boot.start()
    boot.join(20)
    took = time.monotonic() - started

    assert not boot.is_alive(), "the bucket check is still hanging after 20s"
    assert took < 15, f"the bucket check took {took:.1f}s"
    assert objstore.enabled() is False, "a check that never answered latches"
    assert len(held) <= 2, f"{len(held)} connections for one check"


def test_the_bounds_can_be_tuned_and_nonsense_cannot_stop_the_app(
        fresh_config, built):
    fresh_config(**R2, R2_CONNECT_TIMEOUT="2", R2_READ_TIMEOUT="ten",
                 R2_MAX_ATTEMPTS="1")

    objstore.probe()

    runtime = built[-1]["config"]
    assert runtime.connect_timeout == 2
    assert runtime.read_timeout == objstore.DEFAULT_READ_TIMEOUT
    assert runtime.retries["total_max_attempts"] == 1
