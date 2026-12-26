"""A small sliding-window rate limiter, in process.

It began as the guard on the auth endpoints -- login, signup, the password
checks -- which an attacker can hammer for free: bcrypt makes each attempt
expensive for US too, so an unthrottled login is a CPU exhaustion vector on a
shared-cpu VM as much as a credential-stuffing one. It now also holds the
ceilings on the paid and quota-spending routes (the studio, cutouts, the eBay
lookups) and the crash-report endpoint, which is why one kind of traffic must
never be able to wipe another kind's counts (see "Room" below).

Deliberately in-process rather than Redis-backed: fly.toml runs a single
always-on machine, so a dict is an accurate view of all traffic and adds no
dependency. Past one machine the limit becomes per-machine — still a
meaningful ceiling, and worth revisiting only if the app ever scales out.

Kept out of main.py so the tests can exercise it without importing the image
stack (CI installs only the light dependencies).
"""
from __future__ import annotations

import bisect
import heapq
import logging
import math
import threading
import time

log = logging.getLogger("thryft")

WINDOW_SECONDS = 900        # 15 minutes
MAX_ATTEMPTS = 10           # per client, per window, per bucket
# FAILED logins per email address per window, from any number of addresses.
# The per-client limit above is no ceiling for an attacker with an address
# pool, so one account also gets its own. Failures only, so a seller who signs
# in often never meets it; twice the per-client number, so one person
# mistyping on two devices doesn't either; and a window rather than a lock,
# so it lifts on its own once the guessing stops.
ACCOUNT_MAX_FAILURES = 20
# The photo studio's background removal is a paid Photoroom call on the
# app's own account, and each one holds a threadpool slot for the length of
# the round trip — so an unthrottled client could both run up the bill and,
# with enough slots taken, slow the whole site. The token charge and the
# monthly count are per seller; this per-IP ceiling is what stops one client
# hammering it. Generous: far above real editing.
STUDIO_MAX_CALLS = 120
# The eBay lookups that need no login: category suggestions, item aspects and
# price comps. They call eBay with the APPLICATION token, which is why they
# need no seller — and why an unauthenticated flood spends an allowance shared
# by EVERY seller (eBay's default is 5,000 calls a day for the whole
# application). The answers are cached, but the cache is bounded, so distinct
# queries evict it and force a live call each.
#
# Exhausting it does not degrade the attacker; it degrades every seller at
# once — no categories, no item specifics, no price comps, on a listing they
# are trying to publish. Same argument as STUDIO_MAX_CALLS above, with a
# third-party quota in place of the CPU.
#
# Generous on purpose: an identify looks up categories, aspects and comps per
# item and a bulk batch does that for a pile, so this has to sit far above a
# real session and far below a day's allowance.
TAXONOMY_MAX_CALLS = 300
# The Etsy category suggestion is one Claude call per press, behind a login
# and keyed on the user rather than the address: the cost is the model's, so
# the budget belongs to whoever is signed in. A crosspost review of a whole
# store makes one per listing, which is what the size allows for.
ETSY_SUGGEST_MAX_CALLS = 120
# Saving a cutout the seller's own device made (/api/cutout/apply) costs
# Pillow only -- no third party, no bill -- but each one is a decode, a
# composite and an encode on the one shared CPU, and a device queue works
# through a whole bulk pile one photo after another. Per seller, and set to
# clear a 250-photo batch with room for retries inside one window while still
# stopping a runaway client long before it matters.
CUTOUT_APPLY_MAX_CALLS = 600
# The Photoroom fallback a device asks for when it cannot cut a photo itself
# (/api/cutout/cloud). A paid call, per seller, on top of the token charge
# and the monthly count -- the same ceiling as the studio's.
CUTOUT_CLOUD_MAX_CALLS = 120
# "Check again" on a publish eBay never confirmed
# (/api/listings/{id}/reconcile): one GetItem on the seller's own token per
# press. Per seller. A batch that lost its answers can leave a screenful of
# listings to check, which this clears with room to spare; a client looping
# on the button is stopped long before eBay's call allowance notices.
RECONCILE_MAX_CALLS = 60
# The card panel's routes (/api/cards/*): each may ask PSA, a catalogue or
# eBay's comps. Per seller; far above a seller working through a binder, far
# below a client looping on the certificate lookup -- PSA's own daily budget
# (config.PSA_DAILY_LIMIT) is the hard stop behind it.
CARD_MAX_CALLS = 240
# How many keys one BUCKET may track at once (a bucket is the text of a key
# before its first ':' -- "login", "studio", "login-account"). See "Room".
_MAX_KEYS = 2048
# How often a bucket drops the keys that have gone quiet, at most.
_SWEEP_SECONDS = 60.0

# Room.
#
# Memory has to stay bounded under a spray of distinct keys, and that once
# was done by dropping the coldest keys of ONE table shared by every limit --
# which forgave them. A key refused a moment ago was, a moment later, the
# coldest in the table, so 2,048 crash reports from 2,048 addresses (no
# login, one IPv6 /64) wiped every login throttle, every resting account and
# the studio's paid ceiling (tests/test_a_flood_cannot_forgive_a_blocked_login
# and test_a_spray_cannot_forgive_a_paid_limit). So now:
#
# - each bucket has its own room (_MAX_KEYS, or what `configure` sets), so a
#   flood can only ever crowd out its own kind;
# - inside a bucket, the keys dropped to make room are the idle ones first,
#   then the coldest of those still UNDER their limit, in a batch down to 7/8
#   of the room so a spray does not rescan the bucket on every request;
# - a key AT its limit goes last. Only when everything left is at its limit
#   are some of those dropped: the few whose blocks end soonest, so the
#   least is forgiven and the newcomer still gets in;
# - a STRICT bucket (configure(..., strict=True), for limits that guard
#   money) drops only keys with nothing left in the window, so nothing it
#   has counted is ever forgiven. When that leaves no room the newcomer is
#   turned away instead (check answers False, take says how long to wait)
#   until the earliest key ages out.
#
# Why an ordinary bucket lets a blocked key go rather than turn a newcomer
# away: it once turned newcomers away, and a full bucket of blocked keys is
# cheap to make. For login it took ten requests from each of 2,048 addresses
# with not one bcrypt among them -- naming an account that is resting gets a
# 429 before the password is looked at -- and a single IPv6 /48 holds 65,536
# /64s. After that no seller who had not already tried within the window
# could sign in, for as long as the flood was kept up
# (tests/test_a_flood_of_blocked_addresses_cannot_lock_everyone_out). What
# forgiving gives such an attacker instead is a few more attempts per
# address than a pool that size already has; the ceiling that matters at
# that size is the per-account one (ACCOUNT_MAX_FAILURES), whose keys fill
# only with bcrypt-checked failures. A strict bucket keeps the refusal, so
# it is only for keys an attacker cannot mint by the thousand -- never an
# address -- and its room has to be sized to the number of accounts.

_hits: dict[str, list[float]] = {}     # key -> its newest attempts, ascending
_limits: dict[str, int] = {}           # key -> the limit it was last counted with
_members: dict[str, set[str]] = {}     # bucket -> its keys
_full_until: dict[str, float] = {}     # bucket -> no room before this time
_next_sweep: dict[str, float] = {}     # bucket -> drop idle keys after this
_caps: dict[str, int] = {}             # bucket -> room, when not _MAX_KEYS
_strict: set[str] = set()              # buckets that never drop a live key
_next_warning: dict[str, float] = {}   # bucket -> say it forgives again after
_lock = threading.Lock()


def _bucket(key: str) -> str:
    return key.split(":", 1)[0]


def _cap(bucket: str) -> int:
    return max(1, _caps.get(bucket, _MAX_KEYS))


def configure(bucket: str, cap: int | None = None,
              strict: bool = False) -> None:
    """Set how many keys `bucket` may track (None: the default _MAX_KEYS) and
    whether it is strict (see "Room"). Configuration, not state: `reset`
    keeps it. A module that owns a bucket calls this once at import."""
    with _lock:
        if cap is None:
            _caps.pop(bucket, None)
        else:
            _caps[bucket] = max(1, int(cap))
        if strict:
            _strict.add(bucket)
        else:
            _strict.discard(bucket)
        _full_until.pop(bucket, None)


def _drop(key: str) -> None:
    _hits.pop(key, None)
    _limits.pop(key, None)
    members = _members.get(_bucket(key))
    if members is not None:
        members.discard(key)


def _idle(hits: list[float] | None, now: float) -> bool:
    return not hits or now - hits[-1] >= WINDOW_SECONDS


def _at_limit(hits: list[float], limit: int, now: float) -> bool:
    """Has `hits` used up `limit`? The lists are kept in ascending order, so
    the limit-th newest attempt decides it."""
    if limit <= 0:
        return True
    return len(hits) >= limit and now - hits[-limit] < WINDOW_SECONDS


def _make_room(bucket: str, members: set[str], now: float) -> bool:
    """Free room in a full bucket, forgiving as little as it can (see
    "Room"). Caller holds the lock. False only for a strict bucket with no
    room to be had; it then turns newcomers away until _full_until."""
    cap = _cap(bucket)
    strict = bucket in _strict
    idle: list[str] = []
    under: list[tuple[float, str]] = []
    blocked: list[tuple[float, str]] = []   # (when its block ends, key)
    for k in members:
        hits = _hits.get(k)
        if _idle(hits, now):
            idle.append(k)
            continue
        limit = _limits.get(k, MAX_ATTEMPTS)
        if strict or limit <= 0:
            blocked.append((hits[-1] + WINDOW_SECONDS, k))
        elif _at_limit(hits, limit, now):
            blocked.append((hits[-limit] + WINDOW_SECONDS, k))
        else:
            under.append((hits[-1], k))
    for k in idle:
        _drop(k)
    excess = len(members) - (cap - max(1, cap // 8))
    if excess > 0 and under:
        under.sort()
        for _last, k in under[:excess]:
            _drop(k)
    if len(members) < cap:
        _full_until.pop(bucket, None)
        return True
    # Everything left is blocked (or, strict, still counting).
    if strict:
        soonest = min(blocked)[0]
        if bucket not in _full_until:
            log.warning("ratelimit: every %s key is still counting; new "
                        "clients wait %.0fs", bucket, soonest - now)
        _full_until[bucket] = soonest
        return False
    # A small batch, so a spray of newcomers does not rescan the bucket on
    # every request; the blocks that end soonest, so the least is forgiven.
    batch = heapq.nsmallest(max(1, cap // 64), blocked)
    for _ends, k in batch:
        _drop(k)
    if now >= _next_warning.get(bucket, float("-inf")):
        _next_warning[bucket] = now + WINDOW_SECONDS
        log.warning("ratelimit: every %s key is at its limit; letting the "
                    "%d whose blocks end soonest go early", bucket, len(batch))
    return True


def _admit(key: str, now: float) -> bool:
    """Make `key` a member of its bucket, or say there is no room (a strict
    bucket, see "Room"). Caller holds the lock."""
    bucket = _bucket(key)
    members = _members.setdefault(bucket, set())
    if key in members:
        return True
    if now >= _next_sweep.get(bucket, 0.0):
        # Quiet keys hold memory and decide nothing; collect them now and
        # then, not only when the bucket fills.
        _next_sweep[bucket] = now + _SWEEP_SECONDS
        for k in [k for k in members if _idle(_hits.get(k), now)]:
            _drop(k)
    if len(members) >= _cap(bucket):
        if now < _full_until.get(bucket, float("-inf")):
            return False
        if not _make_room(bucket, members, now):
            return False
    members.add(key)
    return True


def _seconds(wait: float) -> int:
    """A wait as a Retry-After: whole seconds, at least one."""
    if wait == float("inf"):
        return WINDOW_SECONDS
    return max(1, math.ceil(wait))


def check(key: str, now: float | None = None,
          max_attempts: int | None = None) -> bool:
    """Record an attempt for `key`; return True when it is still within the
    allowance and False once the window's limit is exceeded.

    Every attempt is counted, successful or not: a real person logs in rarely
    enough never to notice, while credential stuffing trips it immediately.

    `max_attempts` overrides the default for callers whose traffic is
    legitimately chattier than an auth endpoint (see STUDIO_MAX_CALLS).

    False also when `key` is new and its bucket is a strict one with no room
    it can free without forgiving somebody (see "Room"); nothing is recorded
    then.
    """
    now = time.time() if now is None else now
    limit = MAX_ATTEMPTS if max_attempts is None else max_attempts
    with _lock:
        if not _admit(key, now):
            return False
        hits = [t for t in _hits.get(key, ()) if now - t < WINDOW_SECONDS]
        bisect.insort(hits, now)
        # Only the newest limit+1 attempts can ever decide an answer: a key is
        # over its limit exactly while its (limit+1)th most recent attempt is
        # inside the window, so anything older changes nothing. Kept, they
        # made a flood its own amplifier -- every refused attempt was stored
        # and every check copied the whole list under the one global lock, so
        # a single address hammering /api/client-errors (no login needed) or
        # the studio grew one list without bound and made each check slower
        # than the last, on the event loop for the async callers.
        if len(hits) > limit + 1:
            del hits[:len(hits) - (limit + 1)]
        _hits[key] = hits
        _limits[key] = limit
        return len(hits) <= limit


def allowed(key: str, now: float | None = None,
            max_attempts: int | None = None) -> bool:
    """Is `key` still under its allowance? Records NOTHING.

    For a limit that counts only some outcomes (ACCOUNT_MAX_FAILURES counts
    failed logins): ask here first, then `check` the key once the attempt
    turns out to be one that counts. A key a strict bucket could not take on
    right now is not under its allowance either: its failures could not be
    counted.
    """
    now = time.time() if now is None else now
    limit = MAX_ATTEMPTS if max_attempts is None else max_attempts
    with _lock:
        hits = _hits.get(key)
        if hits is None and now < _full_until.get(_bucket(key),
                                                  float("-inf")):
            return False
        recent = sum(1 for t in hits or () if now - t < WINDOW_SECONDS)
    return recent < limit


def take(key: str, limit: int, cost: int = 1,
         now: float | None = None) -> tuple[bool, int]:
    """Spend `cost` units of `key`'s `limit` for this window, all or none.

    For a quota rather than a throttle: a refusal spends nothing, and a call
    that is many units (a batch of photos) is counted as that many. Returns
    (True, 0), or (False, seconds until `cost` units would fit) -- the
    number a Retry-After needs. A cost larger than the whole limit can never
    fit and says so with a full window.
    """
    now = time.time() if now is None else now
    cost = int(cost)
    if cost <= 0:
        return True, 0
    with _lock:
        if cost > limit:
            return False, WINDOW_SECONDS
        old = _hits.get(key)
        if old is None:
            if not _admit(key, now):
                return False, _seconds(
                    _full_until.get(_bucket(key), now) - now)
            hits: list[float] = []
        else:
            hits = [t for t in old if now - t < WINDOW_SECONDS]
        over = len(hits) + cost - limit
        if over > 0:
            _hits[key] = hits
            return False, _seconds(hits[over - 1] + WINDOW_SECONDS - now)
        for _ in range(cost):
            bisect.insort(hits, now)
        _hits[key] = hits
        _limits[key] = limit
        return True, 0


def retry_after(key: str, now: float | None = None,
                max_attempts: int | None = None, cost: int = 1) -> int:
    """Seconds until `cost` more attempts by `key` would be allowed; 0 when
    they would be now. For the Retry-After of a refusal `check` gave."""
    now = time.time() if now is None else now
    limit = MAX_ATTEMPTS if max_attempts is None else max_attempts
    with _lock:
        hits = _hits.get(key)
        if hits is None:
            until = _full_until.get(_bucket(key))
            return _seconds(until - now) if until and now < until else 0
        recent = [t for t in hits if now - t < WINDOW_SECONDS]
    over = len(recent) + cost - limit
    if over <= 0:
        return 0
    if cost > limit:
        return WINDOW_SECONDS
    return _seconds(recent[over - 1] + WINDOW_SECONDS - now)


def forget(key: str) -> None:
    """Drop one key's count -- for a limit the caller has a reason to lift,
    such as an account's rest once its password has been reset."""
    with _lock:
        _drop(key)
        _full_until.pop(_bucket(key), None)


def reset() -> None:
    """Forget every count (tests). How buckets were configured stays."""
    with _lock:
        _hits.clear()
        _limits.clear()
        _members.clear()
        _full_until.clear()
        _next_sweep.clear()
        _next_warning.clear()
