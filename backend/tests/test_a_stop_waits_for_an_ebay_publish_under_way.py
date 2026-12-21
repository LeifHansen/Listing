"""A stop waits for an eBay publish under way, for a bounded time.

An eBay publish is the one step in this app that cannot safely be cut in
half. If it is killed between eBay's answer and the record's write, it
leaves a live listing that the app still shows as a draft, and nothing says
so (audit PB-07). Every deploy stops the only machine.

The server's shutdown already waited for the drafting items it tracks. But a
publish runs in the eBay provider, under publish_guard's per-listing lock,
and nothing tracked it. So the shutdown returned while the publish was still
running. A real server measured in scratch, with the server's own drain
bounded at 1 second and a 6-second publish under way:

  * after SIGTERM the process ended about a second after the signal, and
    the publish ended with it;
  * after SIGINT the process lingered until the publish finished, but only
    after its shutdown (the error-log flush) had already run, and with no
    bound except the platform's kill.

The lock is held for the whole publish, so a held lock means a publish is
under way. What is pinned here:

  * a publish under way is listed with the work in flight, which is what the
    operator's diagnostics read before a merge;
  * the server's own shutdown waits for it to finish;
  * that wait lasts only SHUTDOWN_GRACE_S, and then the log names the
    publish it gave up on;
  * a probe that breaks (for example, if the guard's internals change)
    reports nothing and never stands in the way of a stop.
"""
from __future__ import annotations

import logging
import threading
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main  # noqa: E402
from backend.services import jobstore, lifecycle, publish_guard  # noqa: E402

LISTING = "abc123"


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    """A data root of this test's own (the shutdown writes its marker
    there), and no stop or probe left behind."""
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    jobstore.reset()
    lifecycle._reset()
    yield
    lifecycle._reset()
    jobstore.reset()


@pytest.fixture
def quiet_boot(monkeypatch):
    """The real lifespan, without the boot's own background work."""
    monkeypatch.setattr(main, "_warm_models", lambda: None)
    monkeypatch.setattr(main, "_adopt_job_mirrors", lambda: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *_a, **_k: None)


class _Publish:
    """A publish of LISTING, holding the lock the eBay provider holds, until
    told to finish (or for `hold` seconds)."""

    def __init__(self, hold: float = 10.0):
        self.hold = hold
        self.has_lock = threading.Event()
        self.finish = threading.Event()
        self.finished = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        with publish_guard.session_lock(LISTING):
            self.has_lock.set()
            self.finish.wait(self.hold)
            self.finished.set()

    def start(self):
        self.thread.start()
        assert self.has_lock.wait(5), "the publish never took its lock"
        return self

    def end(self):
        self.finish.set()
        self.thread.join(5)


def _publishes(rows: list[dict]) -> list[dict]:
    return [row for row in rows if row["kind"] == "publish"]


def test_a_publish_under_way_is_listed_with_the_work_in_flight(quiet_boot,
                                                               monkeypatch):
    monkeypatch.setattr(config, "ADMIN_TOKEN", "s3cret")
    with TestClient(main.app) as api:
        publish = _Publish().start()
        try:
            seen = _publishes(lifecycle.in_flight())
            runtime = api.get("/api/admin/diagnostics",
                              headers={"x-admin-token": "s3cret"}).json()["runtime"]
        finally:
            publish.end()
        assert [row["label"] for row in seen] == [f"listing {LISTING}"]
        assert [row["label"] for row in _publishes(runtime["in_flight"])] == [
            f"listing {LISTING}"], "the operator cannot see the publish"
        # Once it is over, a lock nobody holds is not work.
        assert _publishes(lifecycle.in_flight()) == []


def test_the_shutdown_waits_for_the_publish_to_finish(quiet_boot, monkeypatch):
    monkeypatch.setattr(lifecycle, "SHUTDOWN_GRACE_S", 5.0)
    with TestClient(main.app):
        publish = _Publish(hold=0.6).start()
    assert publish.finished.is_set(), (
        "the shutdown returned with the publish still under way")
    publish.end()


def test_but_not_for_ever_and_the_log_names_it(quiet_boot, monkeypatch,
                                                caplog):
    monkeypatch.setattr(lifecycle, "SHUTDOWN_GRACE_S", 0.3)
    with caplog.at_level(logging.WARNING, logger="thryft"):
        started = time.monotonic()
        with TestClient(main.app):
            publish = _Publish().start()
        took = time.monotonic() - started
    publish.end()
    assert took < 3, f"the shutdown waited {took:.1f}s"
    assert any(f"publish listing {LISTING}" in r.getMessage()
               for r in caplog.records), "the publish cut off is not named"


def test_a_probe_that_breaks_reports_nothing_and_blocks_nothing(caplog):
    def _broken():
        raise AttributeError("the guard changed shape")

    lifecycle.watch("publish", _broken)
    with caplog.at_level(logging.WARNING, logger="thryft"):
        assert lifecycle.in_flight() == []
        assert lifecycle.in_flight() == []
    warnings = [r for r in caplog.records if "publish" in r.getMessage()]
    assert len(warnings) == 1, "a broken probe is reported once, not per poll"
