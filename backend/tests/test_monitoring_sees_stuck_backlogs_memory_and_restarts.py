"""Monitoring sees a stuck backlog, the memory in use and a restart loop.

The health-watch alarm reads /api/ready; an operator reads
/api/admin/diagnostics. Neither could see:

  * an erasure somebody asked for (a deleted account's photos, an eBay
    account-deletion notice) or a refund a seller is owed that has sat in its
    queue for days. The queues were counts behind the admin token, and a count
    that never comes back down looks exactly like a busy one;
  * how much memory the process holds, on a machine sized to the megabyte;
  * a machine that keeps restarting. A process killed for memory gets no
    signal and runs no shutdown, so it leaves no clean-stop marker: a boot
    that finds none followed a crash, and a run of them is the loop.

What is pinned: the booleans and numbers on /api/ready, outside `checks`
(which keeps exactly its three keys and alone decides the 503); the ages,
memory and restarts on the diagnostics; the boot record itself; and that the
probe stays free of database calls, because the ages are computed off the
request path.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main, storage  # noqa: E402
from backend.services import jobstore, owed_refunds, vitals  # noqa: E402

DAY = 24 * 3600


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(owed_refunds, "_DIR", tmp_path / "owed-refunds")
    jobstore.reset()
    vitals._reset()
    yield
    vitals._reset()
    jobstore.reset()


@pytest.fixture
def client(monkeypatch):
    """/api/ready on a machine whose own checks pass, so that only the new
    signals are under test."""
    monkeypatch.setattr(storage, "disk_free_bytes", lambda: 9_000 * 1_000_000)
    monkeypatch.setattr(storage, "writable", lambda: True)
    monkeypatch.setattr(main.db, "db_status",
                        lambda: {"configured": True, "connected": True})
    return TestClient(main.app)


def _ago(seconds: float) -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=seconds)


def _owe_erasure(dbmod, listing_id: str, age_s: float) -> None:
    from sqlalchemy.orm import Session

    with Session(dbmod._get_engine()) as s:
        s.add(dbmod.MediaPurge(listing_id=listing_id, user_id="u1",
                               requested_at=_ago(age_s)))
        s.commit()


def _owe_notice(dbmod, notification_id: str, state: str, age_s: float) -> None:
    from sqlalchemy.orm import Session

    with Session(dbmod._get_engine()) as s:
        s.add(dbmod.DeletionNotice(notification_id=notification_id,
                                   ebay_user_id="e1", state=state,
                                   received_at=_ago(age_s)))
        s.commit()


def _owe_refund(entry_id: str, age_s: float) -> None:
    owed_refunds.owe({"ok": True, "entry_id": entry_id, "user_id": "u1"})
    path = next(p for p in owed_refunds._DIR.glob("*.json")
                if entry_id in p.read_text())
    stamp = time.time() - age_s
    os.utime(path, (stamp, stamp))


# ------------------------------------------------------- the public payload

def test_ready_carries_the_new_signals_outside_the_checks(client):
    res = client.get("/api/ready")
    body = res.json()

    assert set(body["checks"]) == {"storage_writable", "disk_space", "database"}
    assert body["backlog"] == {"erasures_overdue": False,
                               "refunds_overdue": False}
    assert isinstance(body["uptime_s"], int) and body["uptime_s"] >= 0
    assert body["restarts"] == {"unclean_24h": 0}
    assert res.status_code == 200


def test_an_erasure_owed_for_more_than_a_day_is_overdue(dbmod, client):
    _owe_erasure(dbmod, "listing-1", 25 * 3600)
    vitals.refresh()

    res = client.get("/api/ready")

    assert res.json()["backlog"]["erasures_overdue"] is True
    # Overdue is for the alarm, not the load balancer: still serving.
    assert res.status_code == 200 and res.json()["ready"] is True


def test_an_erasure_asked_for_an_hour_ago_is_only_busy(dbmod):
    _owe_erasure(dbmod, "listing-1", 3600)

    report = vitals.refresh()

    assert report["erasures_overdue"] is False
    assert 0.9 <= report["oldest_erasure_age_h"] <= 1.1


def test_a_failed_deletion_notice_is_still_owed_until_somebody_acts(dbmod):
    """A notice that stopped being retried is exactly when somebody has to
    look; one that was carried out is no longer owed."""
    _owe_notice(dbmod, "done-long-ago", "done", 30 * 24 * 3600)
    assert vitals.refresh()["oldest_erasure_age_h"] is None

    _owe_notice(dbmod, "gave-up", "failed", 30 * 3600)
    assert vitals.refresh()["erasures_overdue"] is True


def test_a_refund_owed_for_more_than_a_day_is_overdue(client):
    _owe_refund("entry-1", 2 * DAY)
    vitals.refresh()

    assert client.get("/api/ready").json()["backlog"]["refunds_overdue"] is True


def test_a_refund_owed_since_this_morning_is_not(client):
    _owe_refund("entry-1", 3 * 3600)
    vitals.refresh()

    assert client.get("/api/ready").json()["backlog"]["refunds_overdue"] is False


def test_the_probe_makes_no_database_call(client, monkeypatch):
    """A probe that does real work falls over under the load it is meant to
    detect: the ages are read from memory, computed elsewhere."""
    calls: list[str] = []
    monkeypatch.setattr(main.db, "oldest_owed_erasure",
                        lambda: calls.append("erasures"))
    monkeypatch.setattr(owed_refunds, "pending",
                        lambda: calls.append("refunds") or [])

    for _ in range(3):
        assert client.get("/api/ready").status_code == 200

    assert calls == []


def test_an_unreadable_queue_is_not_an_empty_one(dbmod, client, monkeypatch):
    _owe_erasure(dbmod, "listing-1", 2 * DAY)
    vitals.refresh()

    def _down():
        raise RuntimeError("connection to server at db.internal refused")

    monkeypatch.setattr(main.db, "oldest_owed_erasure", _down)
    report = vitals.refresh()

    assert report["erasures_overdue"] is True, (
        "the database going away for a pass made an overdue erasure vanish")
    assert "could not read the erasure queue" in report["errors"]["erasures"]
    text = client.get("/api/ready").text
    assert "db.internal" not in text and "could not read" not in text


def test_the_monitoring_thread_never_opens_the_database_itself(dbmod):
    """The engine is built by the boot's own status loop. A refresher that
    built it would be one more thing connecting first, on a thread nobody
    waits on, with whatever settings happened to be in force."""
    assert dbmod._engine is None

    report = vitals.refresh()

    assert dbmod._engine is None
    assert "not connected yet" in report["errors"]["erasures"]
    assert report["erasures_overdue"] is False


def test_the_ages_are_kept_current_off_the_request_path(dbmod, monkeypatch):
    monkeypatch.setattr(vitals, "_FIRST_REFRESH_S", 0.0)
    monkeypatch.setattr(vitals, "_thread", None)
    _owe_erasure(dbmod, "listing-1", 2 * DAY)

    vitals.start()
    deadline = time.monotonic() + 5
    while not vitals.backlog_flags()["erasures_overdue"]:
        assert time.monotonic() < deadline, "the refresher never ran"
        time.sleep(0.05)


# ------------------------------------------------------------- restarts

def test_a_first_boot_judges_nothing():
    """No record yet -- a new volume, or the deploy that brings this in,
    whose predecessor never wrote a marker -- is not a crash."""
    vitals.note_boot()

    assert vitals.restarts()["unclean_24h"] == 0
    assert vitals.restarts()["last"][0]["after_a_clean_stop"] is None


def test_a_boot_after_a_stop_on_purpose_is_clean():
    vitals.note_boot()
    jobstore.note_clean_stop()          # the signal, or the server's shutdown

    vitals.note_boot()

    assert vitals.restarts()["last"][0]["after_a_clean_stop"] is True
    assert vitals.restarts()["unclean_24h"] == 0


def test_a_boot_after_a_crash_is_counted(client):
    vitals.note_boot()
    vitals.note_boot()                  # no marker: killed, not stopped
    vitals.note_boot()

    assert vitals.restarts()["unclean_24h"] == 2
    assert client.get("/api/ready").json()["restarts"] == {"unclean_24h": 2}


def test_only_the_last_day_counts_and_the_record_stays_small():
    now = time.time()
    old = ([{"at": now - 3 * DAY, "clean": False}] * 30
           + [{"at": now - 9 * DAY, "clean": False}] * 30
           + [{"at": now - 3600, "clean": False}])
    (config.DATA_DIR / "boots.json").write_text(json.dumps(old))

    vitals.note_boot()

    assert vitals.restarts()["unclean_24h"] == 2   # the hour-old one and this
    kept = json.loads((config.DATA_DIR / "boots.json").read_text())
    assert len(kept) <= 50
    assert all(now - b["at"] <= 7 * DAY for b in kept)


def test_a_torn_record_starts_again():
    (config.DATA_DIR / "boots.json").write_text('[{"at": 17')

    vitals.note_boot()

    assert vitals.restarts()["boots_24h"] == 1
    assert vitals.restarts()["last"][0]["after_a_clean_stop"] is None


def test_the_boot_is_judged_before_the_resume_pass_takes_the_marker(monkeypatch):
    """The resume pass reads the marker and removes it; the boot record has
    to look first, or every deploy would read as a crash."""
    monkeypatch.setattr(main, "_warm_models", lambda: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *_a, **_k: None)
    taken = []
    real_take = jobstore.take_clean_stop
    monkeypatch.setattr(jobstore, "take_clean_stop",
                        lambda: taken.append(1) or real_take())
    vitals.note_boot()                  # an earlier boot, so this one is judged
    jobstore.note_clean_stop()

    with TestClient(main.app):
        deadline = time.monotonic() + 5
        while not taken and time.monotonic() < deadline:
            time.sleep(0.02)

    assert taken, "the resume pass never read the marker"
    assert vitals.restarts()["last"][0]["after_a_clean_stop"] is True


# ---------------------------------------------------------- the operator

@pytest.fixture
def admin(monkeypatch):
    monkeypatch.setattr(config, "ADMIN_TOKEN", "s3cret")
    return TestClient(main.app), {"x-admin-token": "s3cret"}


def test_the_operator_sees_ages_memory_restarts_and_timeouts(dbmod, admin):
    api, headers = admin
    _owe_erasure(dbmod, "listing-1", 25 * 3600)
    vitals.note_boot()

    runtime = api.get("/api/admin/diagnostics", headers=headers).json()["runtime"]

    assert 24.9 <= runtime["backlog"]["oldest_erasure_age_h"] <= 25.1
    assert runtime["backlog"]["erasures_overdue"] is True
    assert runtime["restarts"]["boots_24h"] == 1
    assert isinstance(runtime["uptime_s"], int)
    assert set(runtime["memory"]) == {"rss_mb", "rss_peak_mb",
                                      "machine_total_mb", "machine_available_mb"}
    if sys.platform.startswith("linux"):
        assert runtime["memory"]["rss_mb"] > 0
        assert runtime["memory"]["machine_total_mb"] > 0
    assert set(runtime["database_timeouts"]) >= {"statement_timeout"}
    assert "state" in runtime["object_storage"]
    assert runtime["in_flight"] == []


def test_none_of_that_is_public(dbmod, client):
    _owe_erasure(dbmod, "listing-1", 25 * 3600)
    vitals.refresh()

    text = client.get("/api/ready").text

    for private in ("oldest_", "rss", "listing-1", "machine_", "statement_timeout"):
        assert private not in text, private


def test_a_broken_runtime_report_does_not_take_the_page_down(admin, monkeypatch):
    """The diagnostics page is what an operator opens during an outage."""
    api, headers = admin

    def _broken():
        raise RuntimeError("boom")

    monkeypatch.setattr(vitals, "diagnostics", _broken)
    res = api.get("/api/admin/diagnostics", headers=headers)

    assert res.status_code == 200
    assert "could not collect" in res.json()["runtime"]["error"]
