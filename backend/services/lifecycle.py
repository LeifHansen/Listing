"""What a stopping process owes the work it is in the middle of.

Every merge is a deploy, and a deploy stops the one machine this app runs on.
Before this module, nothing in the app knew it was being stopped: a batch kept
starting new items (each a chain of paid AI calls) right up to the kill, the
shutdown waited for nothing but the error log, and the next boot could not
tell "the machine was replaced" from "this batch crashed the machine", so a
long batch interrupted by a few deploys used up its resume budget and was
abandoned and refunded.

Three small things, deliberately independent of each other:

  * `track()` marks a unit of work as in flight (a drafting item), `watch()`
    counts work that runs under somebody else's lock where `track()` cannot
    reach it (an eBay publish, see `ebay_publishes_under_way`), and `settle()`
    lets the shutdown wait for both -- bounded, because the platform kills the
    machine at the end of its grace period whatever we are doing;
  * `install_signal_hook()` chains a hook in front of the server's own handler
    for the stop signal, so the stop is known the moment it is asked for:
    `stopping()` turns true and the callbacks run (the clean-stop marker is
    written then, before the drain, so even a kill that lands mid-drain finds
    it on disk);
  * `park()` holds a worker that should not start anything new while the
    process stops. The process ends around it; the work it would have done is
    picked up by the next boot from the job's mirror.

The hook is installed only where it can be: from the main thread, over a
handler that is a Python callable (uvicorn's). Anywhere else (the test client,
a server that left the default handler) it is a no-op, and everything here
then behaves exactly as before: `stopping()` stays false.
"""
from __future__ import annotations

import asyncio
import contextlib
import itertools
import signal
import threading
import time
from typing import Any, Callable, Iterable, Iterator

from .. import config
from ..config import log

# How long the shutdown waits for tracked and watched work once the server
# has stopped taking requests. The platform kills the machine at the end of
# its own grace period whatever this says, so the two are set together:
# fly.toml's kill_timeout has to cover uvicorn's graceful drain, this, and a
# few seconds (docs/RUNBOOK.md, "Stopping and deploying").
SHUTDOWN_GRACE_S = config.env_float("SHUTDOWN_GRACE_S", 10.0)

_lock = threading.Lock()
_inflight: dict[int, tuple[str, str, float]] = {}
_tokens = itertools.count(1)
_stop = threading.Event()        # a stop signal has arrived
_released = threading.Event()    # parked workers may carry on (tests only)
_callbacks: list[Callable[[], None]] = []
_installed = False
_watchers: dict[str, Callable[[], Iterable[str]]] = {}
_failing_probes: set[str] = set()


def stopping() -> bool:
    """True once the process has been told to stop."""
    return _stop.is_set()


@contextlib.contextmanager
def track(kind: str, label: str = "") -> Iterator[None]:
    """Mark a unit of work as in flight for as long as the block runs."""
    token = next(_tokens)
    with _lock:
        _inflight[token] = (kind, label, time.monotonic())
    try:
        yield
    finally:
        with _lock:
            _inflight.pop(token, None)


def watch(kind: str, probe: Callable[[], Iterable[str]]) -> None:
    """Count work this module cannot wrap in `track()`: `probe()` names the
    units of `kind` running right now. One probe per kind; a second call
    replaces the first."""
    with _lock:
        _watchers[kind] = probe


def _watched() -> list[dict]:
    """What the probes see. A probe that fails reports nothing -- it must
    never stand in the way of a stop -- and is logged once, not on every
    poll of a shutdown."""
    with _lock:
        probes = list(_watchers.items())
    rows = []
    for kind, probe in probes:
        try:
            labels = [str(label) for label in probe()]
        except Exception as exc:  # noqa: BLE001 - see the docstring
            if kind not in _failing_probes:
                _failing_probes.add(kind)
                log.warning("lifecycle: cannot see the %s work under way "
                            "(%s: %s)", kind, type(exc).__name__, exc)
            continue
        _failing_probes.discard(kind)
        # When it started is not known here, so no age is made up for it.
        rows += [{"kind": kind, "label": label, "running_s": None}
                 for label in labels]
    return rows


def in_flight() -> list[dict]:
    """What is running now: tracked work oldest first, then what the probes
    see (whose age is not known, so `running_s` is None)."""
    now = time.monotonic()
    with _lock:
        rows = sorted(_inflight.values(), key=lambda row: row[2])
    tracked = [{"kind": kind, "label": label,
                "running_s": round(now - began, 1)}
               for kind, label, began in rows]
    return tracked + _watched()


def ebay_publishes_under_way() -> list[str]:
    """The eBay publishes running now, one label per listing.

    A publish holds publish_guard's lock for its listing from the moment it
    reads the record to the moment it writes the outcome (see
    EbayProvider.publish), which is exactly the stretch that must not be cut
    in half: cut between eBay's answer and the write, it leaves a live
    listing the app shows as a draft. So a held lock is a publish under way.
    The guard keeps its locks to itself; read under its own registry lock,
    and only `locked()`, which never blocks."""
    from . import publish_guard

    with publish_guard._registry_lock:
        held = [key for key, lock in publish_guard._locks.items()
                if lock.locked()]
    return [f"listing {key}" for key in sorted(held)]


def run_tracked(kind: str, label: str, fn: Callable[..., Any], *args,
                **kwargs) -> Any:
    """`fn(*args, **kwargs)`, tracked for as long as it runs. For handing
    tracked work to a thread pool."""
    with track(kind, label):
        return fn(*args, **kwargs)


async def settle(timeout: float, poll: float = 0.1) -> list[dict]:
    """Wait up to `timeout` seconds for tracked work to finish; what is still
    running then (empty when everything finished).

    Polls from the event loop rather than waiting on a thread: the shutdown
    runs there, and the thread pool may be full of the requests the server's
    drain gave up on."""
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        left = in_flight()
        if not left or time.monotonic() >= deadline:
            return left
        await asyncio.sleep(poll)


def park() -> None:
    """Block the calling worker while the process stops.

    In production the process ends with the worker still here, which is the
    point: it starts nothing that the kill would cut in half. The only way
    out is `_reset()`, for a process that turns out not to be stopping (a
    test)."""
    _released.wait()


def install_signal_hook(on_stop: Callable[[], None],
                        signals: tuple = (signal.SIGTERM, signal.SIGINT)) -> bool:
    """Run `on_stop` (once, on its own thread) as soon as a stop signal
    arrives, then let the server's own handler do what it always did.

    The handler itself only sets an event: it runs between two bytecodes of
    whatever the main thread was doing, which may be holding a lock that
    `on_stop` needs. Returns whether the hook went in."""
    global _installed
    if threading.current_thread() is not threading.main_thread():
        return False
    if on_stop not in _callbacks:
        _callbacks.append(on_stop)
    if _installed:
        return True
    hooked = False
    for sig in signals:
        previous = signal.getsignal(sig)
        if not callable(previous):
            # The default action (or ignore): wrapping it would change what
            # the signal does. Leave it exactly as it is.
            continue

        def _handler(signum, frame, _previous=previous):
            _stop.set()
            _previous(signum, frame)

        signal.signal(sig, _handler)
        hooked = True
    if hooked:
        _installed = True
        threading.Thread(target=_watch, name="stop-watch", daemon=True).start()
    return hooked


def _watch() -> None:
    _stop.wait()
    log.info("lifecycle: stop requested; finishing what is in flight, "
             "starting nothing new")
    for callback in list(_callbacks):
        try:
            callback()
        except Exception as exc:  # noqa: BLE001 - never stand in the way of a stop
            log.warning("lifecycle: stop callback failed: %s", exc)


def _reset() -> None:
    """For tests: withdraw a stop, release parked workers, forget the work
    and the hook (a test that installs one restores the handlers itself)."""
    global _released, _installed
    _stop.clear()
    released, _released = _released, threading.Event()
    released.set()
    with _lock:
        _inflight.clear()
        _watchers.clear()
    _failing_probes.clear()
    _callbacks.clear()
    _installed = False
