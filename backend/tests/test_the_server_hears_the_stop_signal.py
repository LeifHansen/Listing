"""The production server hears the platform's stop signal and shuts down.

The image started the server as `sh -c "uvicorn ..."`, and /bin/sh in the
image is dash, which runs a lone -c command as a child and waits for it. Fly
stops a machine by signalling that main process. SIGINT, its default, was held
by the shell until the child exited -- which it never did, because the child
never heard the signal -- and SIGTERM ended the shell alone. Either way the
server ran on until the SIGKILL at the end of the grace period and never ran
its shutdown: the error-log flush, the wait for work in flight, and the
clean-stop marker that keeps a deploy from using up a batch's resume budget
(test_a_deploy_does_not_spend_a_batchs_second_chance).

So the command `exec`s the server, and bounds how long the server waits for
requests still open before that shutdown (a phone half-way through an upload
would otherwise hold it until the kill). What is pinned here:

  * the Dockerfile's own command, run under /bin/sh and signalled the way the
    platform does it (that process alone), shuts the server down: the
    shutdown runs, the marker is written, the process is gone in seconds;
  * the drain is bounded, and inside the time the platform allows;
  * the flags eBay's image fetches depend on are still there.
"""
from __future__ import annotations

import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
import tomllib
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
# What Fly allows a machine to stop when fly.toml does not say.
FLY_DEFAULT_KILL_TIMEOUT_S = 5


def _cmd() -> list[str]:
    lines = [line for line in (ROOT / "Dockerfile").read_text().splitlines()
             if line.startswith("CMD ")]
    assert lines, "the Dockerfile has no CMD"
    return json.loads(lines[-1][len("CMD "):])


def _script() -> str:
    cmd = _cmd()
    assert cmd[:2] == ["sh", "-c"] and len(cmd) == 3, cmd
    return cmd[2]


def test_the_server_replaces_the_shell():
    assert _script().startswith("exec uvicorn "), (
        "without exec the stop signal reaches the shell, not the server")


def test_the_flags_ebay_depends_on_are_still_there():
    script = _script()
    for flag in ("backend.main:app", "--host 0.0.0.0", "--port ${PORT:-8080}",
                 "--proxy-headers", "--forwarded-allow-ips='*'"):
        assert flag in script, flag


def _kill_timeout_s(fly: dict) -> float:
    raw = fly.get("kill_timeout")
    if raw is None:
        return FLY_DEFAULT_KILL_TIMEOUT_S
    if isinstance(raw, (int, float)):
        return float(raw)
    match = re.fullmatch(r"(\d+)s", str(raw).strip())
    assert match, f"kill_timeout {raw!r}: write it as whole seconds, e.g. '30s'"
    return float(match.group(1))


def test_the_drain_is_bounded_and_fits_the_platforms_grace():
    match = re.search(r"--timeout-graceful-shutdown \$\{"
                      r"UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN:-(\d+)\}", _script())
    assert match, "an open request could hold the shutdown until the kill"
    fly = tomllib.loads((ROOT / "fly.toml").read_text())
    env = fly.get("env", {})
    drain = int(env.get("UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN", match.group(1)))
    assert drain < _kill_timeout_s(fly), (
        "the server would still be draining requests when the platform kills "
        "it, so its own shutdown would never run")


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.mark.parametrize("signum", [signal.SIGINT, signal.SIGTERM],
                         ids=["SIGINT", "SIGTERM"])
def test_the_image_command_shuts_the_server_down(tmp_path, signum):
    # The real server: uvicorn's own script beside this interpreter, and an
    # app that imports Pillow. The narrow "Lint + unit tests" job has
    # neither; the job with every requirement runs this.
    pytest.importorskip("uvicorn")
    pytest.importorskip("PIL")
    port = _free_port()
    data = tmp_path / "data"
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(("R2_", "ANTHROPIC", "STRIPE", "EBAY_",
                                  "DATABASE_URL", "SMTP", "PHOTOROOM"))}
    env.update({
        # The interpreter running these tests, and the server it installed.
        "PATH": os.path.dirname(sys.executable) + os.pathsep + env.get("PATH", ""),
        "PORT": str(port),
        "DATA_DIR": str(data),
        "DATABASE_URL": f"sqlite:///{tmp_path / 'stop.db'}",
        "SECRET_KEY": "stop-signal-test-" + "0" * 32,
        "PYTHONUNBUFFERED": "1",
    })
    out = tmp_path / "server.log"
    with out.open("w") as log:
        server = subprocess.Popen(["sh", "-c", _script()], cwd=ROOT, env=env,
                                  stdout=log, stderr=subprocess.STDOUT,
                                  start_new_session=True)
    try:
        deadline = time.monotonic() + 90
        while True:
            assert server.poll() is None, out.read_text()[-3000:]
            try:
                with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/api/health", timeout=2) as r:
                    if r.status == 200:
                        break
            except OSError:
                pass
            assert time.monotonic() < deadline, "the server never answered"
            time.sleep(0.25)

        os.kill(server.pid, signum)          # that process alone, as Fly does
        try:
            server.wait(timeout=20)
        except subprocess.TimeoutExpired:
            pytest.fail("the server was still running 20s after the stop "
                        "signal:\n" + out.read_text()[-3000:])
        text = out.read_text()
        assert "Application shutdown complete" in text, text[-3000:]
        assert (data / "jobs" / "clean-stop.marker").exists(), (
            "the shutdown did not leave the clean-stop marker")
    finally:
        # Whatever is still running in the session it started (without exec,
        # the server the shell left behind).
        try:
            os.killpg(server.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        server.wait(timeout=10)
