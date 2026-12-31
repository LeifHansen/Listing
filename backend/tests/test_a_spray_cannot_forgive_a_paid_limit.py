"""A paid call's limit holds whatever else is going on in the limiter.

The studio's background removal is a Photoroom call on the app's own
account, and its per-address ceiling sat in the same 2,048-key table as every
crash report and lookup. Measured against the old module: a client refused
at its 121st call was no longer tracked once 2,053 other keys had been
touched later in the same window, and its next call was allowed. Anything
able to mint keys -- and /api/client-errors needs no login -- could reset a
paid limit at will.

Two tools come with the fix, for limits that guard money:

- a STRICT bucket never drops a key that still has calls inside the window,
  so nothing it has counted is ever forgiven; a newcomer is turned away when
  the bucket is full instead, and the room comes back as old calls age out;
- `take(key, limit, cost)` spends several units at once (a batch of photos
  is many calls), refuses without spending when they do not fit, and says
  how many seconds until they would -- the number a Retry-After needs.
"""
from __future__ import annotations

import pytest

from backend import ratelimit


@pytest.fixture(autouse=True)
def _clean():
    ratelimit.reset()
    yield
    ratelimit.reset()


def _ip(i: int) -> str:
    return f"10.{i // 65536}.{(i // 256) % 256}.{i % 256}"


def test_a_spray_of_other_keys_does_not_forgive_a_studio_client():
    """The measurement, as a regression."""
    t = 2000.0
    client = "studio:203.0.113.7"
    for _ in range(ratelimit.STUDIO_MAX_CALLS + 1):
        ratelimit.check(client, now=t, max_attempts=ratelimit.STUDIO_MAX_CALLS)
    assert not ratelimit.check(client, now=t,
                               max_attempts=ratelimit.STUDIO_MAX_CALLS)

    for i in range(ratelimit._MAX_KEYS + 5):
        t += 0.01
        ratelimit.check(f"clienterr:{_ip(i)}", now=t, max_attempts=20)
        ratelimit.check(f"studio:{_ip(i)}", now=t,
                        max_attempts=ratelimit.STUDIO_MAX_CALLS)

    assert not ratelimit.check(client, now=t,
                               max_attempts=ratelimit.STUDIO_MAX_CALLS)


def test_a_strict_bucket_never_forgives_a_key_with_calls_in_the_window():
    ratelimit.configure("ai-photo", cap=16, strict=True)
    try:
        t = 5000.0
        for i in range(16):
            assert ratelimit.take(f"ai-photo:u{i}", 100, cost=1, now=t)[0]
        # Full of keys that are all well under their limit: a newcomer waits.
        ok, wait = ratelimit.take("ai-photo:newcomer", 100, now=t + 1)
        assert not ok and 0 < wait <= ratelimit.WINDOW_SECONDS
        for i in range(16):
            assert ratelimit._hits[f"ai-photo:u{i}"], i
        # When the first calls age out the room comes back.
        later = t + ratelimit.WINDOW_SECONDS + 1
        assert ratelimit.take("ai-photo:newcomer", 100, now=later)[0]
    finally:
        ratelimit.configure("ai-photo", cap=None, strict=False)


def test_take_spends_units_and_refuses_without_spending():
    t = 100.0
    assert ratelimit.take("ai-draft:u1", 10, cost=6, now=t) == (True, 0)
    ok, wait = ratelimit.take("ai-draft:u1", 10, cost=6, now=t + 10)
    assert not ok
    # Six units were spent at t; four more fit now, six only when those age
    # out at t + WINDOW.
    assert wait == ratelimit.WINDOW_SECONDS - 10
    assert ratelimit.take("ai-draft:u1", 10, cost=4, now=t + 10) == (True, 0)
    assert not ratelimit.take("ai-draft:u1", 10, cost=1, now=t + 11)[0]
    # The refusals spent nothing.
    assert len(ratelimit._hits["ai-draft:u1"]) == 10


def test_a_request_bigger_than_the_whole_allowance_is_refused_outright():
    ok, wait = ratelimit.take("ai-draft:u2", 5, cost=6, now=1.0)
    assert not ok and wait == ratelimit.WINDOW_SECONDS
    assert "ai-draft:u2" not in ratelimit._hits


def test_retry_after_says_when_the_next_check_would_pass():
    t = 50.0
    key = "studio:198.51.100.1"
    for i in range(3):
        ratelimit.check(key, now=t + i, max_attempts=3)
    assert ratelimit.retry_after(key, now=t + 5, max_attempts=3) == \
        ratelimit.WINDOW_SECONDS - 5
    assert ratelimit.retry_after("studio:nobody", now=t, max_attempts=3) == 0
