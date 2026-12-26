"""What monitoring needs to see that nothing measured before.

The health-watch alarm reads /api/ready every two hours, and an operator
opens /api/admin/diagnostics when something looks wrong. Neither could see:

  * a promise kept waiting -- an erasure somebody asked for (a deleted
    account's photos, an eBay account-deletion notice) or a refund a seller is
    owed -- that has sat in its queue for days, because the queue is only
    visible as a count behind the admin token and a count that never comes
    back down looks the same as a busy one;
  * how much memory the process holds, on a machine sized to the megabyte;
  * a machine that keeps restarting. A process killed for running out of
    memory gets no signal and runs no shutdown, so it leaves no clean-stop
    marker (jobstore.note_clean_stop) -- a boot that finds none is a boot
    after a crash, and a run of them is the restart loop.

Everything public stays a boolean or a number, and nothing here puts a
database call on the readiness probe: the backlog ages are computed by a
thread of their own (and when an operator asks) and only read from memory by
the probe.
"""
from __future__ import annotations

import datetime as _dt
import json
import os
import sys
import threading
import time
from pathlib import Path
from typing import Optional

from .. import config, db
from ..config import log
from . import jobstore, owed_refunds

# An erasure or a refund still owed after this long is overdue. Both queues
# are drained at boot and on every housekeeping pass (a few hours apart), so
# a day is several passes that did not manage it -- stuck, not busy.
OVERDUE_AFTER_S = 24 * 3600
# How often the backlog ages are recomputed, and how soon after boot first.
REFRESH_EVERY_S = 600.0
_FIRST_REFRESH_S = 30.0
# The boot record: enough to see a loop, small enough to rewrite every boot.
_BOOTS_KEPT = 50
_BOOTS_WINDOW_S = 7 * 24 * 3600
_DAY_S = 24 * 3600

_started = time.monotonic()
_lock = threading.Lock()
_backlog: dict = {"checked_at": None, "oldest_erasure_at": None,
                  "oldest_refund_at": None, "errors": {}}
_boots: list[dict] = []
_thread: Optional[threading.Thread] = None
_generation = 0     # bumped by _reset(): an older refresher stops at its wake


def uptime_s() -> int:
    """Seconds since this process started serving (since this module loaded)."""
    return int(time.monotonic() - _started)


# --- memory -----------------------------------------------------------------

def _proc_kb(path: str, field: str) -> Optional[float]:
    try:
        with open(path) as fh:
            for line in fh:
                if line.startswith(field + ":"):
                    return float(line.split()[1])
    except (OSError, ValueError, IndexError):
        return None
    return None


def memory() -> dict:
    """The process's resident memory now and at its peak, and the machine's
    total and still-available memory, in MB; None for whatever this platform
    does not say (only Linux has /proc)."""
    rss = _proc_kb("/proc/self/status", "VmRSS")
    peak = _proc_kb("/proc/self/status", "VmHWM")
    if peak is None:
        try:
            import resource

            raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            peak = raw / 1024 if sys.platform == "darwin" else float(raw)
        except Exception:  # noqa: BLE001 - not on this platform
            peak = None

    def mb(kb: Optional[float]) -> Optional[float]:
        return None if kb is None else round(kb / 1024, 1)

    return {"rss_mb": mb(rss), "rss_peak_mb": mb(peak),
            "machine_total_mb": mb(_proc_kb("/proc/meminfo", "MemTotal")),
            "machine_available_mb": mb(_proc_kb("/proc/meminfo",
                                                "MemAvailable"))}


# --- restarts ---------------------------------------------------------------

def _boots_path() -> Path:
    # Per call: config.DATA_DIR is reloadable (tests). Not under jobs/, whose
    # *.json files are job mirrors.
    return config.DATA_DIR / "boots.json"


def note_boot() -> None:
    """Record this boot, and whether the process before it stopped on purpose.

    Must run before the job mirrors are adopted: the resume pass reads the
    clean-stop marker and removes it. Never raises."""
    global _boots
    path = _boots_path()
    known = True
    try:
        history = json.loads(path.read_text())
    except FileNotFoundError:
        history, known = [], False
    except Exception:  # noqa: BLE001 - torn: start again, judge nothing
        history, known = [], False
    if not isinstance(history, list):
        history, known = [], False
    history = [b for b in history
               if isinstance(b, dict) and isinstance(b.get("at"), (int, float))]
    # With no record at all this is the first boot that keeps one (a new
    # volume, or the deploy that brought this in, whose predecessor never
    # wrote a marker): unknown, not a crash.
    clean = jobstore.clean_stop_recorded() if known else None
    now = time.time()
    history.append({"at": now, "clean": clean})
    history = [b for b in history if now - b["at"] <= _BOOTS_WINDOW_S]
    history = history[-_BOOTS_KEPT:]
    with _lock:
        _boots = history
    part = path.with_name(path.name + ".part")
    try:
        part.write_text(json.dumps(history))
        os.replace(part, path)
    except Exception as exc:  # noqa: BLE001 - a full volume must not stop a boot
        log.warning("vitals: could not record this boot: %s", exc)
    if clean is False:
        log.warning("vitals: the last process stopped without being asked to "
                    "(no clean-stop marker): it crashed, or was killed for "
                    "memory")


def restarts() -> dict:
    """Boots in the last day, how many of them followed a stop nobody asked
    for, and the last few, newest first."""
    now = time.time()
    with _lock:
        boots = list(_boots)
    day = [b for b in boots if now - b["at"] <= _DAY_S]
    return {
        "boots_24h": len(day),
        "unclean_24h": sum(1 for b in day if b.get("clean") is False),
        "last": [{"at": _iso(b["at"]), "after_a_clean_stop": b.get("clean")}
                 for b in reversed(boots[-10:])],
    }


# --- backlogs ---------------------------------------------------------------

def refresh() -> dict:
    """Recompute how old the oldest owed erasure and refund are. Off the
    request path: the refresher thread, or an operator's diagnostics. Never
    raises; a queue that cannot be read is reported as such, not as empty."""
    errors: dict = {}
    erasure: Optional[float] = None
    refund: Optional[float] = None
    try:
        oldest = db.oldest_owed_erasure()
        erasure = oldest.timestamp() if oldest is not None else None
    except Exception as exc:  # noqa: BLE001 - unknown is the answer
        errors["erasures"] = f"could not read the erasure queue: {exc}"[:200]
    try:
        stamps = []
        for debt in owed_refunds.pending():
            try:
                stamps.append(os.stat(debt["_path"]).st_mtime)
            except (OSError, KeyError):
                continue
        refund = min(stamps) if stamps else None
    except Exception as exc:  # noqa: BLE001
        errors["refunds"] = f"could not read the owed refunds: {exc}"[:200]
    with _lock:
        previous = dict(_backlog)
        _backlog.update(checked_at=time.time(), oldest_erasure_at=erasure,
                        oldest_refund_at=refund, errors=errors)
        # An unreadable queue keeps what was last known about it: the
        # database going away for a pass does not make an overdue erasure
        # stop being overdue.
        if "erasures" in errors:
            _backlog["oldest_erasure_at"] = previous["oldest_erasure_at"]
        if "refunds" in errors:
            _backlog["oldest_refund_at"] = previous["oldest_refund_at"]
    return backlog()


def _overdue(stamp: Optional[float], now: float) -> bool:
    return stamp is not None and now - stamp > OVERDUE_AFTER_S


def backlog_flags() -> dict:
    """For /api/ready: from memory, no I/O. False until the first refresh."""
    now = time.time()
    with _lock:
        erasure = _backlog["oldest_erasure_at"]
        refund = _backlog["oldest_refund_at"]
    return {"erasures_overdue": _overdue(erasure, now),
            "refunds_overdue": _overdue(refund, now)}


def backlog() -> dict:
    """The ages behind the flags, for the operator."""
    now = time.time()
    with _lock:
        state = dict(_backlog)

    def hours(stamp: Optional[float]) -> Optional[float]:
        return None if stamp is None else round((now - stamp) / 3600, 1)

    return {
        "oldest_erasure_age_h": hours(state["oldest_erasure_at"]),
        "oldest_refund_age_h": hours(state["oldest_refund_at"]),
        "overdue_after_h": OVERDUE_AFTER_S // 3600,
        **backlog_flags(),
        "checked_at": _iso(state["checked_at"]),
        "errors": dict(state["errors"]),
    }


def _iso(stamp: Optional[float]) -> Optional[str]:
    if stamp is None:
        return None
    return _dt.datetime.fromtimestamp(stamp, _dt.timezone.utc).isoformat(
        timespec="seconds")


def start() -> None:
    """Keep the backlog ages current, on a daemon thread. Idempotent."""
    global _thread
    with _lock:
        if _thread is not None and _thread.is_alive():
            return
        _thread = threading.Thread(target=_loop, args=(_generation,),
                                   name="vitals", daemon=True)
        _thread.start()


def _loop(generation: int) -> None:
    time.sleep(_FIRST_REFRESH_S)
    while generation == _generation:
        try:
            refresh()
        except Exception as exc:  # noqa: BLE001 - monitoring never dies
            log.warning("vitals: refresh failed: %s", exc)
        time.sleep(REFRESH_EVERY_S)


def diagnostics() -> dict:
    """Everything above, for /api/admin/diagnostics, plus what the other
    infra pieces know at runtime. Refreshes the backlog ages first: the
    operator is looking now, and that is worth two small queries."""
    from .. import objstore
    from . import lifecycle

    return {
        "uptime_s": uptime_s(),
        "memory": memory(),
        "restarts": restarts(),
        "backlog": refresh(),
        "database_timeouts": db.timeouts_in_force(),
        "object_storage": objstore.runtime_health(),
        "in_flight": lifecycle.in_flight()[:20],
    }


def _reset() -> None:
    """For tests: forget the record and the ages, and retire the refresher."""
    global _boots, _generation, _thread
    with _lock:
        _backlog.update(checked_at=None, oldest_erasure_at=None,
                        oldest_refund_at=None, errors={})
        _boots = []
        _generation += 1
        _thread = None
