"""A deploy does not use up a batch's second chance, and a stop waits for work.

Every merge is a deploy, and a deploy stops the only machine. A resumed batch
counted the restart against BULK_MAX_RESUMES whatever had ended the process,
so a long batch caught by a few deploys in a row was abandoned and refunded
although nothing about it had failed -- while the guard exists for the batch
that keeps killing the machine (a photo that runs it out of memory). And the
process never knew it was stopping: the shutdown waited for nothing but the
error log, and a batch kept starting new items (each a chain of paid AI
calls) right up to the kill.

What is pinned here:

  * a process that stops on purpose leaves a marker naming the jobs it had
    not finished; the next boot reads it once and does not count that restart
    against them -- a crash leaves no marker and still counts, and a batch
    excused too many times is counted again, so nothing can loop for ever;
  * the server's own shutdown writes the marker, and waits for tracked work
    in flight, but only for so long;
  * a stop signal is seen at once, through a hook chained in front of the
    server's own handler (which still runs), and a drafting batch then starts
    no new item: it parks after the ones already running have landed, for
    the next boot to carry on from.
"""
from __future__ import annotations

import logging
import signal
import threading
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, storage  # noqa: E402
from backend.services import jobstore, lifecycle  # noqa: E402


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    """Mirrors in a data root of this test's own; every job finished and
    every stop withdrawn before the test ends (see test_bulk_resume)."""
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    jobstore.reset()
    lifecycle._reset()
    yield
    lifecycle._reset()
    for job_id in list(jobstore._JOBS):
        jobstore.update(job_id, done=True)
    jobstore.reset()


@pytest.fixture
def no_worker(monkeypatch):
    """Resume decisions without re-entering the photo pipeline."""
    started: list[str] = []
    monkeypatch.setattr(main, "_run_bulk_job",
                        lambda job_id, *_a, **_k: started.append(job_id))
    return started


def _running_batch(job_id: str, resumes: int = 0, **extra) -> str:
    """A batch mid photo pass, as a process would leave it: registered (so
    mirrored) and not done, with its originals on the volume."""
    staging = storage.new_session_id()
    originals = storage.original_dir(staging)
    (originals / "src_000.jpg").write_bytes(b"jpeg")
    jobstore.register(job_id, {
        "id": job_id, "phase": "optimizing", "done": False, "error": None,
        "_staging_id": staging, "_strip_bg": False, "_uid": "owner",
        "total_photos": 1, "_resumes": resumes, **extra})
    return staging


def _restart() -> list[dict]:
    """What the next process sees: nothing in memory, the mirrors on disk."""
    jobstore.reset()
    return jobstore.adopt_mirrors()


def _resumes_after(job_id: str) -> int:
    return int(jobstore.internal(job_id).get("_resumes") or 0)


def test_a_batch_stopped_by_a_deploy_keeps_its_second_chance(no_worker):
    _running_batch("job-1", resumes=main.BULK_MAX_RESUMES - 1)
    jobstore.note_clean_stop()

    picked = main._resume_interrupted_batches(_restart())

    assert picked == {"job-1"} and no_worker == ["job-1"]
    assert _resumes_after("job-1") == main.BULK_MAX_RESUMES - 1, (
        "a deploy was counted as the batch's own failure")
    assert jobstore.internal("job-1")["_clean_stops"] == 1


def test_a_batch_at_the_end_of_its_budget_survives_a_deploy(no_worker):
    """The budget counts the batch's own failures; a deploy is not one."""
    _running_batch("job-1", resumes=main.BULK_MAX_RESUMES)
    jobstore.note_clean_stop()

    assert main._resume_interrupted_batches(_restart()) == {"job-1"}
    assert _resumes_after("job-1") == main.BULK_MAX_RESUMES

    # ...and the next crash is still the end of it.
    assert main._resume_interrupted_batches(_restart()) == set()


def test_a_crash_still_counts(no_worker):
    _running_batch("job-1", resumes=0)
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 1

    # ...and the guard against a batch that keeps killing the machine holds.
    for _ in range(main.BULK_MAX_RESUMES):
        main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == main.BULK_MAX_RESUMES
    assert main._resume_interrupted_batches(_restart()) == set()


def test_the_marker_excuses_one_restart_only(no_worker):
    _running_batch("job-1")
    jobstore.note_clean_stop()
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 0
    assert not (config.DATA_DIR / "jobs" / jobstore.CLEAN_STOP).exists()

    main._resume_interrupted_batches(_restart())   # crashed this time
    assert _resumes_after("job-1") == 1


def test_only_the_jobs_left_running_at_the_stop_are_excused(no_worker):
    _running_batch("job-1")
    jobstore.note_clean_stop()
    _running_batch("job-2")          # started after the stop was recorded
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 0
    assert _resumes_after("job-2") == 1


def test_a_batch_excused_too_often_is_counted_again(no_worker):
    _running_batch("job-1", _clean_stops=jobstore.MAX_CLEAN_STOPS)
    jobstore.note_clean_stop()
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 1, (
        "a marker that is never cleared must not excuse a batch for ever")


def test_the_excuses_are_counted_over_the_batchs_life(no_worker):
    """A crash in between does not hand a batch its excuses back: the sixth
    deploy into the same batch counts, as docs/RUNBOOK.md says. The comment
    on MAX_CLEAN_STOPS once said "in a row"; a change that followed it, and
    gave the excuses back at a crash, fails here."""
    _running_batch("job-1", _clean_stops=jobstore.MAX_CLEAN_STOPS - 1)
    main._resume_interrupted_batches(_restart())   # crashed: counted
    assert _resumes_after("job-1") == 1

    jobstore.note_clean_stop()                     # a deploy: excused
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 1

    jobstore.note_clean_stop()                     # and the next one is not
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 2


def test_a_stop_during_the_next_boot_keeps_the_earlier_excuse(no_worker,
                                                              monkeypatch):
    """The next process can be told to stop before it has read the marker
    (a second deploy straight after the first). Its own marker must not
    replace the one it has not read yet."""
    _running_batch("job-1")
    jobstore.note_clean_stop()                    # the process before
    records = _restart()
    monkeypatch.setattr(jobstore, "_BOOT", "the-next-process")
    jobstore.note_clean_stop()                    # stopped while booting

    main._resume_interrupted_batches(records)
    assert _resumes_after("job-1") == 0


def test_the_second_write_of_that_stop_keeps_it_too(no_worker, monkeypatch):
    """A real stop writes the marker twice: the hook when the signal
    arrives, and the server's shutdown after the drain. The adopted job is
    done in this process's memory, so only the marker remembers it, and the
    second write used to replace the first with this process's own list."""
    _running_batch("job-1")
    jobstore.note_clean_stop()                    # the process before
    records = _restart()
    monkeypatch.setattr(jobstore, "_BOOT", "the-next-process")
    jobstore.note_clean_stop()                    # the signal, while booting
    jobstore.note_clean_stop()                    # the shutdown after it

    main._resume_interrupted_batches(records)
    assert _resumes_after("job-1") == 0


def test_a_torn_marker_excuses_nothing_and_is_removed(no_worker):
    _running_batch("job-1")
    marker = config.DATA_DIR / "jobs" / jobstore.CLEAN_STOP
    marker.write_text("{not json")
    main._resume_interrupted_batches(_restart())
    assert _resumes_after("job-1") == 1
    assert not marker.exists()


def test_the_marker_is_not_mistaken_for_a_job():
    jobstore.note_clean_stop()
    assert _restart() == []
    assert (config.DATA_DIR / "jobs" / jobstore.CLEAN_STOP).exists()


@pytest.fixture
def quiet_boot(monkeypatch):
    """The real lifespan, without the boot's own background work."""
    monkeypatch.setattr(main, "_warm_models", lambda: None)
    monkeypatch.setattr(main, "_adopt_job_mirrors", lambda: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *_a, **_k: None)


def test_the_servers_own_shutdown_writes_the_marker(quiet_boot):
    with TestClient(main.app):
        _running_batch("job-1")
    assert jobstore.take_clean_stop() == {"job-1"}


def test_the_shutdown_waits_for_work_in_flight(quiet_boot, monkeypatch):
    monkeypatch.setattr(lifecycle, "SHUTDOWN_GRACE_S", 5.0)
    finished = threading.Event()

    def _publish():
        with lifecycle.track("publish", "listing abc"):
            time.sleep(0.6)
            finished.set()

    with TestClient(main.app):
        worker = threading.Thread(target=_publish, daemon=True)
        worker.start()
        time.sleep(0.1)
    assert finished.is_set(), "the shutdown did not wait for the publish"


def test_but_not_for_ever(quiet_boot, monkeypatch, caplog):
    monkeypatch.setattr(lifecycle, "SHUTDOWN_GRACE_S", 0.3)
    release = threading.Event()

    def _stuck():
        with lifecycle.track("publish", "listing abc"):
            release.wait(10)

    worker = threading.Thread(target=_stuck, daemon=True)
    with caplog.at_level(logging.WARNING, logger="thryft"):
        started = time.monotonic()
        with TestClient(main.app):
            worker.start()
            time.sleep(0.1)
        took = time.monotonic() - started
    release.set()
    assert took < 3, f"the shutdown waited {took:.1f}s"
    assert any("listing abc" in r.getMessage() for r in caplog.records), (
        "what was still running is in the log")


@pytest.fixture
def stop_hook():
    """A server-like handler for SIGTERM, restored afterwards."""
    seen: list[int] = []
    previous = signal.signal(signal.SIGTERM, lambda signum, _f: seen.append(signum))
    yield seen
    signal.signal(signal.SIGTERM, previous)


def test_a_stop_signal_is_seen_at_once_and_the_server_still_gets_it(stop_hook):
    stopped = threading.Event()
    assert lifecycle.install_signal_hook(stopped.set, signals=(signal.SIGTERM,))

    signal.raise_signal(signal.SIGTERM)

    assert stop_hook == [signal.SIGTERM], "the server's own handler must still run"
    assert lifecycle.stopping()
    assert stopped.wait(5), "the stop callback never ran"


def test_the_default_action_is_never_wrapped():
    previous = signal.signal(signal.SIGTERM, signal.SIG_DFL)
    try:
        assert lifecycle.install_signal_hook(lambda: None,
                                             signals=(signal.SIGTERM,)) is False
        assert signal.getsignal(signal.SIGTERM) is signal.SIG_DFL
    finally:
        signal.signal(signal.SIGTERM, previous)


@pytest.mark.parametrize("workers", [1, 3])
def test_a_stopping_server_starts_no_new_item(monkeypatch, workers):
    """The items already running land; the rest wait for the next boot."""
    monkeypatch.setattr(main, "BULK_DRAFT_WORKERS", workers)
    monkeypatch.setattr(main.claude_ai, "warm_identify_cache", lambda: None)
    jobstore.register("job-1", {"id": "job-1", "done": False})
    started: list[int] = []
    all_running = threading.Event()
    release = threading.Event()

    def _draft(job_id, gi, ctx, progress):
        started.append(gi)
        if len(started) >= workers:
            all_running.set()
        release.wait(5)
        return {"gi": gi}

    monkeypatch.setattr(main, "_draft_one_bulk_item", _draft)
    batch = threading.Thread(target=main._draft_bulk_items,
                             args=("job-1", list(range(6)), None, None),
                             daemon=True)
    batch.start()
    assert all_running.wait(5)
    lifecycle._stop.set()                 # what the signal hook does
    release.set()
    time.sleep(0.5)
    assert batch.is_alive(), "the batch ran to an end instead of parking"
    assert sorted(started) == list(range(workers)), (
        f"new items started after the stop: {started}")

    lifecycle._reset()                     # a stop that never came (tests)
    batch.join(5)
    assert not batch.is_alive()
    assert sorted(started) == list(range(6)), "the parked batch did not carry on"


def test_a_batch_that_starts_drafting_during_a_stop_buys_no_warm_up(
        monkeypatch):
    """The warm-up is a paid AI call too. A batch whose photo pass ends after
    the stop was asked for parks before its first item, so it must not buy
    the prefill for workers this process will never start."""
    monkeypatch.setattr(main, "BULK_DRAFT_WORKERS", 3)
    warmed: list[bool] = []
    monkeypatch.setattr(main.claude_ai, "warm_identify_cache",
                        lambda: warmed.append(True))
    started: list[int] = []

    def _draft(job_id, gi, ctx, progress):
        started.append(gi)
        return {"gi": gi}

    monkeypatch.setattr(main, "_draft_one_bulk_item", _draft)
    parked = threading.Event()
    real_park = lifecycle.park

    def _park():
        parked.set()
        real_park()

    monkeypatch.setattr(lifecycle, "park", _park)
    jobstore.register("job-1", {"id": "job-1", "done": False})
    lifecycle._stop.set()                 # what the signal hook does
    batch = threading.Thread(target=main._draft_bulk_items,
                             args=("job-1", list(range(6)), None, None),
                             daemon=True)
    batch.start()
    try:
        assert parked.wait(5), "the batch did not park"
        assert warmed == [] and started == [], (
            f"paid for after the stop: warm-up {warmed}, items {started}")
    finally:
        lifecycle._reset()                 # a stop that never came (tests)
        batch.join(5)
    assert not batch.is_alive()
    assert sorted(started) == list(range(6)), "the parked batch did not carry on"
