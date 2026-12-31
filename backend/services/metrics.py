"""eBay listing metrics — views/impressions (Sell Analytics) + watchers and
pending Best Offers (Trading API).

Best-effort and fail-soft: metrics are a nice-to-have overlay, never allowed to
break a page. Each source is fetched independently, so one failing (e.g. the
seller hasn't granted the analytics scope yet) doesn't sink the other. Results
are cached briefly so the dashboard's insights + the listing grid don't double
up the same eBay calls.

Views/impressions come from Sell Analytics getTrafficReport (needs the
sell.analytics.readonly scope), asked for 200 listings at a time because that
is all eBay's listing_ids filter takes. Watch counts come from the Trading
API's GetMyeBaySelling, paged over the active list (the Sell APIs don't expose
watchers). Pending Best Offers come from one unscoped GetBestOffers, which
answers "who is waiting on you right now" for the whole account in a single
call; the per-listing form of that question, shortlisted off the sweep's
BestOfferCount, is kept only as the fallback for when that reply can't be
read.

Fail-soft is not the same as fail-silent: when the traffic report can't be
read, `listing_metrics` says so through its `status` out-dict, so the UI can
explain the blank numbers instead of showing every listing 0 views.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx

from .. import config
from .ebay import is_scope_error
from . import ebay_trading, listing_shadow

log = logging.getLogger("thryft.metrics")

_CACHE: dict[str, tuple[float, dict, dict]] = {}
_TTL = 120  # seconds — enough to dedupe the insights + grid fetches

# The traffic report gets its own, much longer cache. eBay's Sell Analytics
# report is a DAILY figure — it holds data through yesterday, and the request
# below asks for exactly that — so a fresh read every two minutes learns
# nothing new and spends the one allowance that is capped for the whole app.
# Production hit that cap: 28 `traffic_report 429` refusals in 36 hours, every
# dashboard load after the allowance was spent, from ONE store asking 2 pages
# on every open. An hour is still generous against a number that changes once
# a day; watchers, bids and pending offers keep the short cache above, because
# a buyer can act on a listing in the next minute.
#
# Keyed by the SELLER'S EBAY ACCOUNT, not like _CACHE by token + id set:
# {account: (fetched_at, report, asked)}. Both parts of that key moved on
# their own while the report did not. The access token is re-minted every two
# hours, and the id set changes with every listing that goes live, sells or
# ends -- a bulk publish of twenty drafts changed it twenty times -- so each
# of those re-read the whole store's report, every page of it, against the
# app-wide daily allowance that production kept finding spent. Now a listing
# the held report was never asked about is read on its own and joins it (see
# _traffic_report), and a token that changed is still the same seller.
_TRAFFIC_CACHE: dict[str, tuple[float, dict, set]] = {}
_TRAFFIC_TTL = 60 * 60

# How many sellers either cache holds before it evicts.
_CACHE_MAX = 200

# One computation per cache key at a time. The dashboard's insights and the
# store's metrics load fire in the same render, and both used to MISS the short
# cache together -- each then walked the account's active listings, asked about
# up to 25 pending offers, and read the traffic report, the whole set twice,
# which is exactly what the cache exists to prevent. The second caller now
# waits for the first and is answered from what it cached.
_INFLIGHT: dict[str, threading.Lock] = {}
_INFLIGHT_GUARD = threading.Lock()


def _make_room(cache: dict, ttl: float, cap: int = _CACHE_MAX) -> None:
    """Keep a cache bounded without flushing it.

    Both caches here enforced their cap with `.clear()`, which is the bug
    marketplaces/ebay_provider._make_room was written to fix and documents at
    length: on a busy instance it threw away every seller's entry the moment
    the 201st arrived, so all 200 of them re-hit eBay together -- and the
    instance busy enough to fill the cache is exactly the one that could least
    afford it. Here that means the whole app's daily Sell Analytics allowance,
    which is the one thing this module already goes to lengths to spend
    carefully (see the latch below).

    Stale entries go first; they were dead anyway, and past the TTL that is
    almost always all of them. Only if the cache is still full does anything
    live get dropped, oldest first -- whoever was closest to a refetch
    regardless.

    Both caches key on `(fetched_at, ...)`, which is what lets one helper
    serve them.
    """
    # Over a SNAPSHOT of the entries: both caches are written by other
    # requests' threads with no lock, and iterating the live dict while one
    # of them inserts raises "dictionary changed size during iteration" --
    # a 500 on the dashboard from a cache trim. list() copies it in one step.
    now = time.time()
    for key, entry in list(cache.items()):
        if now - entry[0] >= ttl:
            cache.pop(key, None)
    while len(cache) >= cap:
        entries = list(cache.items())
        if not entries:
            break
        cache.pop(min(entries, key=lambda kv: kv[1][0])[0], None)


# When eBay answers the report with 429 the app's daily allowance for the
# Analytics API is spent — an APPLICATION limit, shared by every seller, that
# resets at midnight Pacific. Asking again before then is a guaranteed refusal
# and a WARNING row in the error feed each time, so the refusal is remembered
# here and the report is skipped, quietly, until the reset. A stale report is
# served meanwhile where one is held: yesterday's traffic figures are still
# yesterday's traffic figures.
_traffic_quota_spent_until = 0.0

# How far back the report reaches. eBay answers up to 90 days in one request,
# and Seller Hub's own "views" column counts a listing's whole life — so a
# 30-day window read low against both: a listing live since spring showed one
# month of its traffic under a label a seller reads as "how many people have
# looked at this". 90 is the most eBay will answer for.
_WINDOW_DAYS = 90

# eBay's listing_ids filter takes at most 200 ids per request. The report used
# to be asked for once, with `listing_ids[:200]` quietly dropping the rest —
# and then the nought-filling at the bottom of listing_metrics, which cannot
# tell "eBay said nothing about this listing" from "eBay was never asked about
# it", filled every dropped listing in as 0 views. Ids are sorted, and eBay's
# are ascending, so the effect was precise: the oldest 200 listings carried
# real numbers and everything newer read as traffic nobody had.
_ID_CHUNK = 200

# The traffic metrics we ask for, in request order, and the field each one
# lands in. eBay echoes the columns back in this order, which is the fallback
# when the response header doesn't name them.
_METRICS = ["LISTING_IMPRESSION_TOTAL", "LISTING_VIEWS_TOTAL"]
_FIELD_BY_METRIC = {
    "LISTING_IMPRESSION_TOTAL": "impressions",
    "LISTING_VIEWS_TOTAL": "views",
}


class TrafficUnavailable(RuntimeError):
    """getTrafficReport couldn't be read. `needs_reconnect` flags the one cause
    the seller can fix: a token granted before sell.analytics.readonly was
    requested (refreshes keep the originally approved scopes, so only
    reconnecting adds it).

    `quota` flags the one cause NOBODY can fix right now: eBay's daily
    allowance for the report is spent (HTTP 429). It is not a fault in the
    app or the account, so callers log it as information rather than as a
    failure. `skipped` says the report was not even asked for, because that
    refusal is still being remembered (see _traffic_quota_spent_until)."""

    def __init__(self, message: str, needs_reconnect: bool = False,
                 quota: bool = False, skipped: bool = False):
        super().__init__(message)
        self.needs_reconnect = needs_reconnect
        self.quota = quota
        self.skipped = skipped


def _quota_reset_time(now: Optional[datetime] = None) -> float:
    """When eBay's daily API allowance comes back, as a POSIX timestamp: the
    next midnight in Pacific time, which is when eBay resets application call
    limits. Without zoneinfo data on the box the reset is approximated in
    PDT, at worst an hour early for half the year — a spare 429 then, not a
    latch that never lifts."""
    try:
        tz = ZoneInfo("America/Los_Angeles")
    except ZoneInfoNotFoundError:
        tz = timezone(timedelta(hours=-7))
    now = (now or datetime.now(timezone.utc)).astimezone(tz)
    reset = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0,
                                                microsecond=0)
    return reset.timestamp()


def _metric_keys(data: dict) -> list[str]:
    """The metric name of each metricValues column, in order.

    eBay names them in header.metrics[].key (an array of objects carrying
    key/dataType/localizedName). Reading only header.metricKeys — which the
    live API never sends — yielded no columns at all, so every record parsed
    into an empty dict and every listing read as 0 views. Both spellings are
    accepted now, as strings or objects; [] means the header named nothing.
    """
    header = data.get("header") or {}
    for field in ("metrics", "metricKeys"):
        raw = header.get(field) or []
        keys = [k if isinstance(k, str) else (k or {}).get("key") for k in raw]
        keys = [str(k) for k in keys if k]
        if keys:
            return keys
    return []


def _metric_value(cell) -> int:
    """One metricValues entry as an int. Values arrive as {'value': n} (ints,
    floats, or numeric strings depending on the metric); anything unparseable
    counts as 0."""
    raw = cell.get("value") if isinstance(cell, dict) else cell
    try:
        return int(float(raw)) if raw is not None else 0
    except (TypeError, ValueError):
        return 0


def _refusal(r) -> str:
    """What eBay said about a refused report, short enough for a log line.

    The first 160 characters of the body used to be logged, and eBay's error
    envelope opens with errorId, domain and category -- so the second most
    common row in the error feed (x317) read `{"errors":[{"errorId":50026,
    "domain":"API_ANALYTICS","category":"REQUES` and stopped, one field short
    of the sentence saying what was wrong with the request. The id and that
    sentence are what the line is for; the raw head of the body is the
    fallback when the answer is not the envelope."""
    try:
        err = (r.json().get("errors") or [None])[0]
    except Exception:  # noqa: BLE001 - not JSON, or not shaped like eBay's
        err = None
    if not isinstance(err, dict):
        return r.text[:160]
    said = str(err.get("longMessage") or err.get("message") or "").strip()
    if not said:
        return r.text[:160]
    named = ", ".join(
        f"{p.get('name')}={str(p.get('value'))[:60]}"
        for p in (err.get("parameters") or []) if isinstance(p, dict))
    text = f"errorId {err.get('errorId')}: {said}"
    return (f"{text} ({named})" if named else text)[:400]


def _traffic_page(token: str, listing_ids: list[str], start, end) -> dict[str, dict]:
    """One getTrafficReport call, for at most _ID_CHUNK listing ids."""
    filters = [
        "marketplace_ids:{%s}" % config.EBAY_MARKETPLACE_ID,
        f"date_range:[{start:%Y%m%d}..{end:%Y%m%d}]",
        "listing_ids:{%s}" % "|".join(listing_ids),
    ]
    r = httpx.get(
        f"{config.EBAY_API_BASE}/sell/analytics/v1/traffic_report",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
        params={
            "dimension": "LISTING",
            "metric": ",".join(_METRICS),
            "filter": ",".join(filters),
        },
        timeout=30,
    )
    if r.status_code != 200:
        raise TrafficUnavailable(f"traffic_report {r.status_code}: {_refusal(r)}",
                                 needs_reconnect=is_scope_error(r),
                                 quota=r.status_code == 429)
    data = r.json()
    keys = _metric_keys(data)
    out: dict[str, dict] = {}
    for rec in data.get("records", []) or []:
        dims = rec.get("dimensionValues") or []
        lid = str((dims[0] or {}).get("value")) if dims else ""
        if not lid:
            continue
        vals = rec.get("metricValues") or []
        # No named columns: fall back to the order we asked for, but only when
        # the widths match — a mismatch means guessing, and a wrong number is
        # worse than none.
        cols = keys or (_METRICS if len(vals) == len(_METRICS) else [])
        m: dict[str, int] = {}
        for i, k in enumerate(cols):
            field = _FIELD_BY_METRIC.get(k)
            if field and i < len(vals):
                m[field] = _metric_value(vals[i])
        out[lid] = m
    return out


def _traffic(token: str, listing_ids: list[str],
             covered: Optional[set] = None) -> dict[str, dict]:
    """views + impressions per listing over the report window, via Sell
    Analytics getTrafficReport. {listing_id: {'views': n, 'impressions': n}}.

    eBay answers for at most _ID_CHUNK ids at a time, so a store with more live
    listings than that is asked in several passes and the answers merged.

    `covered` (an out-parameter) collects the ids eBay was successfully ASKED
    about — which is not the same set as the ids it answered with, and not the
    same set as the ids passed in. Only a listing eBay was asked about can be
    read as one nobody looked at; a listing in a pass that failed is one
    nothing is known about. Keeping the two apart is the whole point of
    reporting it rather than inferring it from the ids we sent.
    """
    global _traffic_quota_spent_until
    if not listing_ids:
        return {}
    # Yesterday, not today. eBay rejects the whole report — "Neither the start
    # date nor the end date can be in the future" — for any end date it
    # considers future, and it judges that in Pacific time while the app runs
    # in UTC: for the seven hours after UTC midnight, "today" here is still
    # tomorrow there. The report only holds data through yesterday anyway, so
    # stepping back a day costs nothing and is safe in every timezone.
    end = datetime.now(timezone.utc).date() - timedelta(days=1)
    start = end - timedelta(days=_WINDOW_DAYS)
    out: dict[str, dict] = {}
    asked: set[str] = set()
    failure: Optional[TrafficUnavailable] = None
    for i in range(0, len(listing_ids), _ID_CHUNK):
        chunk = listing_ids[i:i + _ID_CHUNK]
        try:
            out.update(_traffic_page(token, chunk, start, end))
        except TrafficUnavailable as exc:
            # A refusal the seller has to fix — a token without the analytics
            # scope — will refuse every remaining pass the same way. Stop,
            # rather than spend a dozen more round trips learning that.
            if exc.needs_reconnect:
                raise
            failure = exc
            if exc.quota:
                # So will a spent allowance, and every call until midnight
                # Pacific besides. Remember it, and stop asking.
                _traffic_quota_spent_until = _quota_reset_time()
                # WARNING once, here, when the latch is set: one row a day
                # in the error feed is the right amount of noise for a fact
                # the operator should see (the allowance is too small for
                # the stores on it). Every skip after it is information.
                log.warning("traffic report: eBay's daily allowance is spent; "
                            "not asking again until %s",
                            datetime.fromtimestamp(_traffic_quota_spent_until,
                                                   timezone.utc).isoformat())
                break
            log.info("traffic report pass failed (%d ids): %s", len(chunk), exc)
            continue
        asked.update(chunk)
    # Every pass failed: that is a report that could not be read, not a store
    # nobody has visited. Say so, so the zeros never get filled in.
    if failure is not None and not asked:
        raise failure
    if covered is not None:
        covered.update(asked)
    return out


def _held(entry: tuple[float, dict, set], ids: list[str],
          covered: set) -> dict[str, dict]:
    """The part of a held report that answers for `ids`, and which of them
    it was actually asked about. One seller's report holds every listing it
    has been asked about this hour, including ones that have since ended; an
    answer is only ever about the listings in this request."""
    _at, report, asked = entry
    wanted = set(ids)
    covered.update(asked & wanted)
    return {lid: m for lid, m in report.items() if lid in wanted}


def _traffic_report(token: str, ids: list[str], covered: set,
                    account: str = "") -> dict[str, dict]:
    """`_traffic`, behind the hour-long cache and the spent-allowance latch.

    `account` names whose report this is (see _TRAFFIC_CACHE); without one
    the token stands in, as it always used to.

    Served in this order: a report younger than _TRAFFIC_TTL that has already
    been asked about every listing here; while the allowance is spent,
    whatever report is held however old (and, holding none, a `skipped`
    TrafficUnavailable rather than a request eBay will refuse); otherwise a
    live read — of only the listings a current report has never been asked
    about, or of all of them when there is no current report — whose answer,
    and which ids it actually covered, is kept for the rest of the hour."""
    key = account or f"token:{token[-12:]}"
    now = time.time()
    hit = _TRAFFIC_CACHE.get(key)
    current = hit is not None and now - hit[0] < _TRAFFIC_TTL
    missing = [i for i in ids if i not in hit[2]] if current else list(ids)
    if not missing:
        return _held(hit, ids, covered)
    if now < _traffic_quota_spent_until:
        if hit:
            return _held(hit, ids, covered)
        raise TrafficUnavailable(
            "traffic report not asked for: eBay's daily allowance is spent "
            "until midnight Pacific", quota=True, skipped=True)
    asked: set[str] = set()
    try:
        report = _traffic(token, missing, asked)
    except TrafficUnavailable as exc:
        if exc.quota and hit:
            # The allowance ran out on this very read. Yesterday's figures
            # are still yesterday's figures, so the held report stands in.
            return _held(hit, ids, covered)
        raise
    if current:
        # Only the newcomers were read. They join the held report without
        # moving its clock, so the whole of it is still re-read an hour after
        # its oldest figures were — never later than that.
        entry = (hit[0], {**hit[1], **report}, hit[2] | asked)
    else:
        entry = (now, report, set(asked))
    if key not in _TRAFFIC_CACHE and len(_TRAFFIC_CACHE) >= _CACHE_MAX:
        _make_room(_TRAFFIC_CACHE, _TRAFFIC_TTL)
    _TRAFFIC_CACHE[key] = entry
    return _held(entry, ids, covered)


def _active_counts(token: str, status: Optional[dict] = None) -> dict[str, dict]:
    """{item_id: {"watchers": n, "offers_received": n}} for every active
    listing. The Sell APIs expose neither number, so this goes through the
    Trading API — via ebay_trading so the endpoint honors EBAY_ENV (the old
    inline call hardcoded production) and errors surface with the shared
    handling. One GetMyeBaySelling walk carries both; see
    ebay_trading.active_listing_counts for why they travel together.

    `status` (out) takes {'complete': bool}: whether the walk reached the end
    of the account's active listings. A walk that stopped short says nothing
    about the listings past where it stopped, and "not reached" is neither
    "nobody is watching it" nor "nobody has offered on it"."""
    return ebay_trading.active_listing_counts(token, status=status)


# How many listings one sweep may ask GetBestOffers about. The ActiveList walk
# hands over which listings have EVER had an offer; each of those costs one
# more Trading call to turn into "and how many are pending right now". Most
# stores have a handful, so the cap is never reached; the store that has
# haggled on hundreds of listings gets the busiest of them answered rather
# than spending its whole Trading allowance on a badge.
_OFFER_LOOKUPS = 25


def _offers(token: str, counts: dict[str, dict], ids: list[str],
            complete: bool = True) -> tuple[dict[str, dict], set[str]]:
    """({item_id: pending-offer summary}, ids we can honestly report on).

    One unscoped GetBestOffers answers the whole account, and that is the path
    taken whenever eBay gives a reply this can recognise. Everything below it
    is the fallback for when eBay doesn't: the per-listing question, gated on
    a shortlist drawn from the ActiveList sweep's BestOfferCount.

    The second return value is which listings the caller may state a number
    for: a lookup that came back, or a zero the sweep actually reported. A
    listing whose lookup failed is left out entirely rather than reported as
    nought, because "no offer" and "we could not ask" are different things to
    tell a seller about money on the table.

    `complete` is the same distinction one level up, and it applies to the
    fallback only. The sweep is bounded, so a big store can run out of pages
    before it runs out of listings, and a listing past that cap is simply
    absent from `counts` — indistinguishable, without this, from one the sweep
    reached and found no offers on. Reading absence as zero is how the page
    cap would have quietly reported a store's newest listings as offer-free.
    """
    # One unscoped GetBestOffers answers the whole store, so ask that first.
    # The shortlist below is the fallback, and it is a fallback because its
    # gate cannot do the job on a store that haggles: `offers_received` counts
    # offers RECEIVED — a listing whose offers were all declined months ago
    # keeps counting them forever, and outranks the listing with one offer
    # waiting right now. Past the lookup cap the budget is spent entirely on
    # listings whose offers are settled, and the one with money on the table
    # is never asked about at all. It then says nothing rather than "no
    # offers", which is honest and still leaves the seller unaware.
    ost: dict = {}
    try:
        everyone = ebay_trading.all_pending_offers(token, status=ost)
        listing_shadow.offers(token, everyone, ost)
    except Exception as exc:  # noqa: BLE001 - fall back to the shortlist
        log.info("account-wide offer lookup unavailable: %s", exc)
        ost = {}
        everyone = {}
    if ost.get("answered"):
        found = {i: everyone[i] for i in ids if i in everyone}
        # eBay answered for the whole account, so this needs nothing from the
        # ActiveList sweep — a listing the sweep never reached still gets its
        # badge, and its nought. Only a walk cut short by the page cap leaves
        # anything unknown, and then only the listings it never got to.
        known = set(ids) if ost.get("complete") else set(found)
        return found, known

    reached = {i for i in ids if complete or i in counts}
    known = {i for i in reached
             if not (counts.get(i) or {}).get("offers_received")}
    candidates = [i for i in ids if (counts.get(i) or {}).get("offers_received")]
    # Busiest first, so a store past the cap gets the listings with the most
    # offers answered rather than whichever happened to sort first.
    candidates.sort(key=lambda i: -counts[i]["offers_received"])
    out: dict[str, dict] = {}
    for item_id in candidates[:_OFFER_LOOKUPS]:
        try:
            summary = ebay_trading.pending_offers(token, item_id)
        except Exception as exc:  # noqa: BLE001 - one listing, not the sweep
            log.info("pending offers unavailable for %s: %s", item_id, exc)
            continue
        known.add(item_id)
        if summary.get("count"):
            out[item_id] = summary
    return out, known


def listing_metrics(creds: Optional[dict], listing_ids: list[str],
                    status: Optional[dict] = None,
                    fresh: bool = False) -> dict[str, dict]:
    """Combined {listing_id: {views, impressions, watchers, offers, bids}}
    for the given eBay listing ids. Best-effort per source; returns {} if
    nothing was fetched. Cached for a short window keyed by the token + id
    set.

    `bids` (with `high_bid` and `bid_currency` once it is above zero) is the
    auction-side twin of `offers`: both say a buyer has acted on a live
    listing, and the grid draws and orders the card on either.

    `ends_at` rides along on an auction: the instant the bidding stops, which
    the card turns into a clock. It is the deadline itself and not a duration
    on purpose — this answer is cached, then read by a browser minutes later,
    and "2 hours left" would still be saying two hours by then.

    Pass a `status` dict to also learn whether the traffic report itself came
    back — it gets {'traffic_ok': bool, 'needs_reconnect': bool}, which is how
    the UI tells "nobody has viewed these yet" apart from "we couldn't ask".

    `fresh` skips the READ of that cache (the answer is still cached for
    everyone else). It exists for the one call the seller makes on purpose —
    "Sync with eBay" — where answering from a two-minute-old copy would report
    the Best Offer they have this minute gone to eBay and declined as still
    waiting on them. Every other caller takes the cache: the whole point of it
    is that the dashboard and the grid asking at once cost one set of eBay
    calls, and those are capped per day for the whole app.
    """
    token = (creds or {}).get("access_token")
    ids = sorted({str(i) for i in listing_ids if i})
    if not token or not ids:
        if status is not None:
            status.update({"traffic_ok": False, "needs_reconnect": False})
        return {}
    cache_key = f"{token[-12:]}:{','.join(ids)}"
    hit = _CACHE.get(cache_key)
    if hit and not fresh and time.time() - hit[0] < _TTL:
        if status is not None:
            status.update(hit[2])
        return hit[1]
    with _INFLIGHT_GUARD:
        lock = _INFLIGHT.setdefault(cache_key, threading.Lock())
    try:
        with lock:
            # Whoever held the lock may have just answered this very question.
            # A `fresh` read (the seller pressing Sync) still asks eBay itself.
            hit = _CACHE.get(cache_key)
            if hit and not fresh and time.time() - hit[0] < _TTL:
                if status is not None:
                    status.update(hit[2])
                return hit[1]
            return _compute(creds, token, ids, cache_key, status)
    finally:
        with _INFLIGHT_GUARD:
            if _INFLIGHT.get(cache_key) is lock and not lock.locked():
                _INFLIGHT.pop(cache_key, None)


def _compute(creds: dict, token: str, ids: list[str], cache_key: str,
             status: Optional[dict]) -> dict[str, dict]:
    """listing_metrics' eBay reads, run by the one caller holding its key."""
    out: dict[str, dict] = {}
    st = {"traffic_ok": True, "needs_reconnect": False}
    # The ids eBay actually answered a report for. Not `ids`: a store bigger
    # than one request is asked in several passes, and a pass that failed
    # leaves its listings unknown rather than idle.
    covered: set[str] = set()
    # Whose traffic this is. The immutable eBay user id rather than the
    # username, for the reason creds_for gives; the app user as well, so two
    # of this app's accounts can never share a report.
    uid = (creds or {}).get("_uid") or ""
    account = (f"{uid}:{creds.get('ebay_user_id') or creds.get('ebay_username') or ''}"
               if uid else "")
    try:
        for lid, m in _traffic_report(token, ids, covered, account).items():
            out.setdefault(lid, {}).update(m)
    except Exception as exc:  # noqa: BLE001 - missing scope / API blip
        st = {"traffic_ok": False,
              "needs_reconnect": bool(getattr(exc, "needs_reconnect", False))}
        covered = set()
        if getattr(exc, "quota", False):
            # Not a fault: eBay's daily allowance for the report is spent.
            # The refusal that set the latch was logged once, in _traffic;
            # every load after it is skipped by design, and a WARNING per
            # skip is what filled the error feed with 28 rows of one fact.
            log.info("traffic metrics skipped: %s", exc)
        else:
            log.warning("traffic metrics unavailable: %s", exc)
    watchers_ok = True
    offers_known: set = set()
    wst: dict = {}
    try:
        counts = _active_counts(token, wst)
        for lid in ids:
            if lid in counts:
                entry = counts[lid]
                m = out.setdefault(lid, {})
                m["watchers"] = entry["watchers"]
                # Same sweep, third question: bids on an auction. Zero is a
                # real answer here (the sweep reached the listing and eBay
                # said nobody has bid), which is what lets the card tell it
                # apart from a listing the walk never got to. The high bid
                # rides along only where there is one -- see
                # ebay_trading.active_listing_counts for why CurrentPrice
                # without a bid is not a bid.
                bids = int(entry.get("bids") or 0)
                m["bids"] = bids
                if bids:
                    m["high_bid"] = entry.get("high_bid")
                    m["bid_currency"] = entry.get("bid_currency") or ""
                # Same sweep, fourth question: when this auction stops taking
                # bids, so the card can count down to it. Carried only where
                # eBay gave one -- it is an auction-only field (see
                # ebay_trading._auction_ends_at), and an empty string would
                # have every Buy It Now on the grid claiming a deadline of
                # the epoch.
                ends_at = str(entry.get("ends_at") or "")
                if ends_at:
                    m["ends_at"] = ends_at
        # Same sweep, second question — see _offers. Its own failure is its
        # own: a Best Offer lookup that times out must not blank the watch
        # counts that already came back in the call above.
        try:
            summaries, offers_known = _offers(
                token, counts, ids, bool(wst.get("complete", True)))
            for lid, summary in summaries.items():
                out.setdefault(lid, {}).update({
                    "offers": summary["count"],
                    "top_offer": summary["top"],
                    "offer_currency": summary["currency"],
                    "offer_expires_at": summary["expires_at"],
                })
        except Exception as exc:  # noqa: BLE001
            offers_known = set()
            log.info("pending offers unavailable: %s", exc)
    except Exception as exc:  # noqa: BLE001
        watchers_ok = False
        log.info("watch counts unavailable: %s", exc)
    # The walk over the account's active listings is bounded, so a very large
    # store can run out of pages before it runs out of listings. The ones it
    # never reached are unknown, not unwatched. `complete` missing means the
    # call didn't report — read as complete, which is what it was before
    # anyone asked.
    watchers_complete = watchers_ok and bool(wst.get("complete", True))

    result = {lid: m for lid, m in out.items() if m}
    # A listing nobody has looked at is MISSING from eBay's traffic report —
    # it lists what happened, not what didn't — and the same goes for the
    # watch counts. Left as absent, those listings showed no views row at all
    # while the ones eBay did mention showed "0 views", so a seller's grid
    # read as though the app knew about some listings and not others. It knew
    # about all of them: the report answered, and its answer for these is
    # nought. Filled in only where the call actually SUCCEEDED — a report that
    # could not be read stays blank everywhere rather than turning an outage
    # into a store with no traffic — and, since a big store takes several
    # passes, filled per listing rather than for the store as a whole.
    for lid in ids:
        if lid in covered:
            result.setdefault(lid, {}).setdefault("views", 0)
        if watchers_complete:
            result.setdefault(lid, {}).setdefault("watchers", 0)
            # Bids come from the same walk, so what is known about them is
            # known on the same terms: a listing the sweep reached and did
            # not mention has none, and one past the page cap is unknown.
            result.setdefault(lid, {}).setdefault("bids", 0)
        # Only where the answer is actually known — a listing past the lookup
        # cap, or one whose lookup failed, says nothing rather than "no
        # offers". See _offers.
        if lid in offers_known:
            result.setdefault(lid, {}).setdefault("offers", 0)
    if len(_CACHE) >= _CACHE_MAX:
        _make_room(_CACHE, _TTL)
    _CACHE[cache_key] = (time.time(), result, st)
    if status is not None:
        status.update(st)
    return result
