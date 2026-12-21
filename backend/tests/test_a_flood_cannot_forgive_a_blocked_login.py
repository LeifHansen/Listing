"""A flood of new keys cannot buy anybody a clean slate.

Every key of every limit in the app lived in one table capped at 2,048, and
over the cap the coldest keys were dropped whatever they were -- which
forgave their attempts. A key that had just been blocked was, a moment later,
the coldest key in the table. So anyone could wipe the login throttles: send
2,048 crash reports from 2,048 addresses (no login, no bcrypt, one IPv6 /64
is enough) and the client that had just been refused could guess again; the
per-account ceiling of 20 never held either.

What has to be true instead, and is pinned here:

- each bucket (the text before the first ':' of a key) has its own room, so a
  flood of crash reports or lookups can only ever crowd out its own kind;
- inside a bucket, a key at its limit is the last one dropped to make room:
  idle keys go first, then the coldest keys still under their limit;
- a bucket whose every key is at its limit lets go of the few whose blocks
  end soonest rather than turn a newcomer away. Turning newcomers away was a
  lockout of everyone new for the price of cheap requests from enough
  addresses (test_a_flood_of_blocked_addresses_cannot_lock_everyone_out);
  only a strict bucket, meant for keys an attacker cannot mint, still does;
- memory stays bounded per bucket, and `forget` clears exactly one key.

Time is injected, as in test_ratelimit.py, and it ADVANCES here: with one
fixed instant the order of eviction fell to the key text, which is how the
old eviction test passed while the property it names did not hold.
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


def test_a_flood_of_crash_reports_cannot_forgive_a_blocked_login():
    t = 1000.0
    blocked = "login:2001:db8:1:1::/64"
    for _ in range(ratelimit.MAX_ATTEMPTS + 1):
        ratelimit.check(blocked, now=t)
    assert not ratelimit.check(blocked, now=t)

    for i in range(ratelimit._MAX_KEYS * 3):      # another bucket, later keys
        t += 0.005
        ratelimit.check(f"clienterr:2001:db8:aa:{i:x}::/64", now=t,
                        max_attempts=20)

    assert not ratelimit.check(blocked, now=t), \
        "a flood in another bucket bought a blocked login a fresh allowance"


def test_a_flood_of_blocked_crash_reports_cannot_forgive_a_blocked_login():
    """The same flood with each of its own keys blocked as well. A bucket
    full of blocked keys lets the ones whose blocks end soonest go (see
    "Room" in ratelimit.py), so it matters that the blocked login is not in
    the crash reports' bucket: in one table shared by every limit it would
    be the first to go."""
    t = 1000.0
    blocked = "login:2001:db8:1:1::/64"
    for _ in range(ratelimit.MAX_ATTEMPTS + 1):
        ratelimit.check(blocked, now=t)

    for i in range(ratelimit._MAX_KEYS + 64):
        t += 0.005
        key = f"clienterr:2001:db8:aa:{i:x}::/64"
        for _ in range(21):
            ratelimit.check(key, now=t, max_attempts=20)

    assert not ratelimit.check(blocked, now=t), \
        "a flood of blocked keys in another bucket forgave a blocked login"


def test_a_flood_cannot_reopen_an_account_that_is_resting():
    t = 1000.0
    key = "login-account:victim@example.com"
    for _ in range(ratelimit.ACCOUNT_MAX_FAILURES):
        ratelimit.check(key, now=t, max_attempts=ratelimit.ACCOUNT_MAX_FAILURES)
    assert not ratelimit.allowed(key, now=t,
                                 max_attempts=ratelimit.ACCOUNT_MAX_FAILURES)

    for i in range(ratelimit._MAX_KEYS * 3):
        t += 0.005
        ratelimit.check(f"taxonomy:{_ip(i)}", now=t,
                        max_attempts=ratelimit.TAXONOMY_MAX_CALLS)

    assert not ratelimit.allowed(key, now=t,
                                 max_attempts=ratelimit.ACCOUNT_MAX_FAILURES)


def test_inside_its_own_bucket_a_blocked_key_outlives_a_newer_spray():
    """The same flood, aimed at the blocked key's own bucket, with every key
    in it newer than the blocked one -- the order the old eviction dropped
    first."""
    t = 1000.0
    blocked = "reference:9.9.9.9"
    for _ in range(ratelimit.MAX_ATTEMPTS + 1):
        ratelimit.check(blocked, now=t)
    for i in range(ratelimit._MAX_KEYS * 2):
        t += 0.01
        ratelimit.check(f"reference:{_ip(i)}", now=t)

    assert not ratelimit.check(blocked, now=t)


def test_the_caller_being_counted_survives_with_a_clock_that_moves():
    """test_ratelimit.py's eviction test, with time passing as it does in
    production. At one fixed instant every key ties on recency, so it passed
    by the alphabet ('login:10.2...' sorts before 'login:9.9...')."""
    t = 1000.0
    attacker = "login:9.9.9.9"
    for _ in range(ratelimit.MAX_ATTEMPTS + 1):
        ratelimit.check(attacker, now=t)
    for i in range(ratelimit._MAX_KEYS * 2):
        t += 0.01
        ratelimit.check(f"login:10.2.{i // 256}.{i % 256}", now=t)

    assert not ratelimit.check(attacker, now=t), \
        "the flood bought the attacker a clean slate"


def test_a_bucket_full_of_blocked_keys_lets_the_soonest_free_go_first():
    """Nothing in it can be dropped without forgiving somebody. Turning the
    newcomer away instead was a lockout anyone with enough addresses could
    buy, so the newcomer gets in, the key let go is the one whose block was
    going to end first anyway, and the bucket does not grow past its room."""
    t = 1000.0
    cap = 64
    ratelimit.configure("studio", cap=cap)
    try:
        for i in range(cap):
            t += 1
            for _ in range(4):
                ratelimit.check(f"studio:{_ip(i)}", now=t, max_attempts=3)
        assert len(ratelimit._members["studio"]) == cap

        assert ratelimit.check("studio:10.99.0.1", now=t + 1, max_attempts=3)
        assert len(ratelimit._members["studio"]) <= cap
        assert f"studio:{_ip(0)}" not in ratelimit._hits, \
            "the key let go was not the one whose block ends first"
        for i in range(1, cap):
            assert not ratelimit.check(f"studio:{_ip(i)}", now=t + 2,
                                       max_attempts=3), i
    finally:
        ratelimit.configure("studio", cap=None)


def test_a_strict_bucket_full_of_blocked_keys_still_turns_a_newcomer_away():
    """A strict bucket forgives nothing it has counted, so there the newcomer
    waits -- until the window has moved on."""
    t = 1000.0
    cap = 16
    ratelimit.configure("strict-test", cap=cap, strict=True)
    try:
        for i in range(cap):
            for _ in range(4):
                ratelimit.check(f"strict-test:{_ip(i)}", now=t,
                                max_attempts=3)
        assert not ratelimit.check("strict-test:newcomer", now=t + 1,
                                   max_attempts=3)
        assert len(ratelimit._members["strict-test"]) == cap
        for i in range(cap):
            assert not ratelimit.check(f"strict-test:{_ip(i)}", now=t + 2,
                                       max_attempts=3), i

        later = t + ratelimit.WINDOW_SECONDS + 5
        assert ratelimit.check("strict-test:newcomer", now=later,
                               max_attempts=3)
    finally:
        ratelimit.configure("strict-test", cap=None, strict=False)


def test_room_is_made_from_idle_and_unblocked_keys_first():
    t = 1000.0
    cap = 32
    ratelimit.configure("taxonomy", cap=cap)
    try:
        blocked = [f"taxonomy:10.0.0.{i}" for i in range(8)]
        for key in blocked:
            for _ in range(3):
                ratelimit.check(key, now=t, max_attempts=2)
        for i in range(cap * 4):
            t += 1
            ratelimit.check(f"taxonomy:10.1.{i // 256}.{i % 256}", now=t,
                            max_attempts=2)
        for key in blocked:
            assert key in ratelimit._hits, key
            assert not ratelimit.check(key, now=t, max_attempts=2), key
        assert len(ratelimit._members["taxonomy"]) <= cap
    finally:
        ratelimit.configure("taxonomy", cap=None)


def test_every_bucket_stays_bounded():
    t = 1000.0
    for i in range(ratelimit._MAX_KEYS * 3):
        t += 0.001
        ratelimit.check(f"login:{_ip(i)}", now=t)
        ratelimit.check(f"clienterr:{_ip(i)}", now=t, max_attempts=20)
    assert len(ratelimit._members["login"]) <= ratelimit._MAX_KEYS
    assert len(ratelimit._members["clienterr"]) <= ratelimit._MAX_KEYS
    assert len(ratelimit._hits) == sum(len(m) for m in
                                       ratelimit._members.values())


def test_forget_clears_one_key_only():
    ratelimit.check("login-account:a@b.co", now=1.0)
    ratelimit.check("login-account:c@d.co", now=1.0)
    ratelimit.forget("login-account:a@b.co")
    assert "login-account:a@b.co" not in ratelimit._hits
    assert "login-account:c@d.co" in ratelimit._hits
    assert "login-account:a@b.co" not in ratelimit._members["login-account"]


def test_reset_keeps_how_a_bucket_was_configured():
    """A test's reset() must not undo a bucket another module sized at
    import: the configuration is code, the counts are state."""
    ratelimit.configure("ai-test-bucket", cap=7, strict=True)
    try:
        ratelimit.check("ai-test-bucket:x", now=1.0)
        ratelimit.reset()
        assert ratelimit._cap("ai-test-bucket") == 7
        assert "ai-test-bucket" in ratelimit._strict
        assert not ratelimit._hits
    finally:
        ratelimit.configure("ai-test-bucket", cap=None, strict=False)
