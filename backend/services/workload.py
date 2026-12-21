"""How much heavy work this process does at once (package media-pipeline).

One server process serves every seller, on a machine with 2GB of memory and
no swap. Most of what it does is small, but decoding a photo is not always:
a JPEG decodes at a reduced scale (`draft`) and costs a few tens of MB,
while a PNG, HEIC, WebP or TIFF has no such shortcut and lands in memory at
full size -- about 120MB for a 12MP HEIC, 130MB for a 24MP PNG. Each upload
request and each batch used to decode on its own, so ten sellers uploading
large photos at once was enough to run the machine out of memory, taking
down every request in flight with it.

So a decode that cannot be reduced first takes one of
config.IMAGE_DECODE_CONCURRENCY slots, shared by the whole process. The
wait is bounded: a photo that gets no slot within
config.IMAGE_DECODE_WAIT_SECONDS is refused with Busy, a sentence the
seller can act on, rather than queued for ever, and nothing can deadlock on
a slot. A thread that already holds a slot does not take a second one.
"""
from __future__ import annotations

import threading
from contextlib import contextmanager
from typing import Iterator, Optional

from .. import config
from ..config import log

BUSY = ("The server is busy with other photos right now — try this one again "
        "in a minute.")


class Busy(RuntimeError):
    """No decode slot came free in time. Carries the seller's sentence; the
    photo pass reports it against the one photo and goes on."""


_LOCK = threading.Lock()
_LOCAL = threading.local()
# The semaphore for the current ceiling, how big it is and how many of its
# slots are taken. Rebuilt when the setting changes (a test, an operator):
# a holder of the old one still gives back the one it took.
_STATE: dict = {"slots": None, "size": 0, "held": 0}


def _ceiling() -> int:
    try:
        return max(1, int(getattr(config, "IMAGE_DECODE_CONCURRENCY", 2)))
    except (TypeError, ValueError):
        return 2


def _current() -> threading.BoundedSemaphore:
    size = _ceiling()
    with _LOCK:
        slots: Optional[threading.BoundedSemaphore] = _STATE["slots"]
        if slots is None or size != _STATE["size"]:
            slots = threading.BoundedSemaphore(size)
            _STATE.update(slots=slots, size=size, held=0)
        return slots


def _count(slots: threading.BoundedSemaphore, delta: int) -> None:
    with _LOCK:
        if _STATE["slots"] is slots:
            _STATE["held"] += delta


@contextmanager
def decode_slot(heavy: bool = True) -> Iterator[None]:
    """Hold one of the process's decode slots for the body of the `with`.

    `heavy` False -- a JPEG decoded at a reduced scale -- holds nothing. Raises
    Busy when no slot comes free within config.IMAGE_DECODE_WAIT_SECONDS.
    The slot is given back however the body ends."""
    if not heavy or getattr(_LOCAL, "depth", 0):
        _LOCAL.depth = getattr(_LOCAL, "depth", 0) + (1 if heavy else 0)
        try:
            yield
        finally:
            if heavy:
                _LOCAL.depth -= 1
        return
    slots = _current()
    try:
        wait = max(0.0, float(getattr(config, "IMAGE_DECODE_WAIT_SECONDS", 120)))
    except (TypeError, ValueError):
        wait = 120.0
    if not slots.acquire(timeout=wait):
        log.warning("photo decode: no slot came free in %.0fs (%d in use)",
                    wait, _ceiling())
        raise Busy(BUSY)
    _count(slots, +1)
    _LOCAL.depth = 1
    try:
        yield
    finally:
        _LOCAL.depth = 0
        _count(slots, -1)
        slots.release()


def decode_slots_free() -> int:
    """How many decode slots are free right now (for tests and diagnostics)."""
    _current()
    with _LOCK:
        return _STATE["size"] - _STATE["held"]
