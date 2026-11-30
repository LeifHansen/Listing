"""eBay traffic-report parsing.

The dashboard's views/impressions counters read every listing as 0 for as long
as the parser looked for the metric column names under `header.metricKeys` — a
field the live Analytics API never sends (it names them in `header.metrics`).
Nothing failed loudly: each record simply parsed into an empty dict. These
tests pin the response shapes eBay actually returns.
"""
from __future__ import annotations

import datetime as _dt
import time

import httpx
import pytest

from backend.services import metrics


@pytest.fixture(autouse=True)
def _clear_cache():
    _reset()
    yield
    _reset()


def _reset():
    """Both caches and the spent-allowance latch, so no test inherits the
    report — or the refusal — another one earned."""
    metrics._CACHE.clear()
    metrics._TRAFFIC_CACHE.clear()
    metrics._traffic_quota_spent_until = 0.0


def _record(listing_id: str, *values):
    return {"dimensionValues": [{"value": listing_id, "applicable": True}],
            "metricValues": [{"value": v, "applicable": True} for v in values]}


def _report(header: dict, records: list) -> dict:
    return {"header": header, "records": records,
            "startDate": "2026-07-19T07:00:00.000Z",
            "endDate": "2026-08-18T07:00:00.000Z"}


def _fake_traffic(data: dict):
    """Stand-in for `_traffic` that reports every id it was asked about as
    covered — which is what a successful report does, and what the nought
    filling keys off."""
    def fake(_token, ids, covered=None):
        if covered is not None:
            covered.update(ids)
        return data
    return fake


def _counts(watchers: dict, offers: dict | None = None) -> dict:
    """The ActiveList sweep's shape: watchers and offers-ever-received, per
    item id. `offers` defaults to none received anywhere."""
    offers = offers or {}
    return {iid: {"watchers": n, "offers_received": offers.get(iid, 0)}
            for iid, n in watchers.items()}


def _fake_counts(watchers: dict, offers: dict | None = None,
                 complete: bool = True):
    """Stand-in for `_active_counts`: one sweep carrying both numbers, and
    whether its walk reached the end of the account's active listings."""
    data = _counts(watchers, offers)

    def fake(_token, status=None):
        if status is not None:
            status["complete"] = complete
        return data
    return fake


def _serve(monkeypatch, payload, status: int = 200, text: str = ""):
    """Answer the traffic_report call with `payload`, and record the request."""
    seen: list[dict] = []

    def fake_get(url, **kw):
        seen.append({"url": url, **kw})
        if status != 200:
            return httpx.Response(status, text=text, request=httpx.Request("GET", url))
        return httpx.Response(status, json=payload, request=httpx.Request("GET", url))

    monkeypatch.setattr(metrics.httpx, "get", fake_get)
    return seen


# eBay's documented shape: header.metrics is a list of objects carrying the
# column's key, and metricValues line up with it positionally.
_LIVE_HEADER = {
    "dimensionKeys": [{"key": "LISTING"}],
    "metrics": [
        {"key": "LISTING_IMPRESSION_TOTAL", "dataType": "INTEGER",
         "localizedName": "Total impressions on eBay site"},
        {"key": "LISTING_VIEWS_TOTAL", "dataType": "INTEGER",
         "localizedName": "Total listing views"},
    ],
}


def test_parses_views_and_impressions(monkeypatch):
    _serve(monkeypatch, _report(_LIVE_HEADER, [_record("110040606450", 411, 37)]))
    assert metrics._traffic("tok", ["110040606450"]) == {
        "110040606450": {"impressions": 411, "views": 37}}


def test_columns_map_by_name_not_request_order(monkeypatch):
    """eBay may return the columns in its own order — follow the header."""
    header = {"metrics": [{"key": "LISTING_VIEWS_TOTAL"},
                          {"key": "LISTING_IMPRESSION_TOTAL"}]}
    _serve(monkeypatch, _report(header, [_record("42", 37, 411)]))
    assert metrics._traffic("tok", ["42"]) == {"42": {"views": 37, "impressions": 411}}


def test_accepts_metric_keys_as_plain_strings(monkeypatch):
    header = {"metricKeys": ["LISTING_IMPRESSION_TOTAL", "LISTING_VIEWS_TOTAL"]}
    _serve(monkeypatch, _report(header, [_record("42", 9, 3)]))
    assert metrics._traffic("tok", ["42"]) == {"42": {"impressions": 9, "views": 3}}


def test_unnamed_columns_fall_back_to_requested_order(monkeypatch):
    _serve(monkeypatch, _report({}, [_record("42", 9, 3)]))
    assert metrics._traffic("tok", ["42"]) == {"42": {"impressions": 9, "views": 3}}


def test_unnamed_columns_of_unexpected_width_are_not_guessed(monkeypatch):
    """Three unlabelled columns for two requested metrics: report nothing
    rather than pin the wrong number to a listing."""
    _serve(monkeypatch, _report({}, [_record("42", 9, 3, 1)]))
    assert metrics._traffic("tok", ["42"]) == {"42": {}}


def test_values_survive_floats_strings_and_junk(monkeypatch):
    _serve(monkeypatch, _report(_LIVE_HEADER, [
        _record("1", 411.0, "37"),
        _record("2", None, "n/a"),
    ]))
    assert metrics._traffic("tok", ["1", "2"]) == {
        "1": {"impressions": 411, "views": 37},
        "2": {"impressions": 0, "views": 0}}


def test_request_asks_for_the_metrics_it_parses(monkeypatch):
    seen = _serve(monkeypatch, _report(_LIVE_HEADER, []))
    metrics._traffic("tok", ["1", "2"])
    params = seen[0]["params"]
    assert params["dimension"] == "LISTING"
    assert set(params["metric"].split(",")) == set(metrics._FIELD_BY_METRIC)
    assert "listing_ids:{1|2}" in params["filter"]


def test_missing_scope_asks_for_a_reconnect(monkeypatch):
    _serve(monkeypatch, None, status=403,
           text='{"errors":[{"message":"Insufficient permissions to fulfill the request."}]}')
    with pytest.raises(metrics.TrafficUnavailable) as err:
        metrics._traffic("tok", ["42"])
    assert err.value.needs_reconnect is True


def test_server_blip_is_not_a_reconnect(monkeypatch):
    _serve(monkeypatch, None, status=500, text="internal error")
    with pytest.raises(metrics.TrafficUnavailable) as err:
        metrics._traffic("tok", ["42"])
    assert err.value.needs_reconnect is False


def test_traffic_failure_is_reported_and_watchers_survive(monkeypatch):
    monkeypatch.setattr(metrics, "_traffic", lambda *_a, **_k: (_ for _ in ()).throw(
        metrics.TrafficUnavailable("nope", needs_reconnect=True)))
    monkeypatch.setattr(metrics, "_active_counts", _fake_counts({"42": 5}))
    status: dict = {}
    out = metrics.listing_metrics({"access_token": "tok"}, ["42"], status)
    assert out == {"42": {"watchers": 5, "offers": 0, "bids": 0}}, \
        "no views where none could be read"
    assert status == {"traffic_ok": False, "needs_reconnect": True}


def test_status_reports_success(monkeypatch):
    monkeypatch.setattr(metrics, "_traffic", _fake_traffic({"42": {"views": 7}}))
    monkeypatch.setattr(metrics, "_active_counts", _fake_counts({}))
    status: dict = {}
    # Both calls answered, so all three numbers are known — the active list
    # simply had nothing to say about this listing, which is nought watchers
    # and nought offers.
    assert metrics.listing_metrics({"access_token": "tok"}, ["42"], status) == {
        "42": {"views": 7, "watchers": 0, "offers": 0, "bids": 0}}
    assert status == {"traffic_ok": True, "needs_reconnect": False}


# ------------------------------ a measured nought is a nought, on every card

def test_a_listing_nobody_viewed_reports_nought_rather_than_nothing(monkeypatch):
    """Reported as: "why do some listings say 0 views, and some don't show
    views at all."

    eBay's traffic report lists what happened, not what didn't, so a listing
    nobody has looked at is simply absent from it. Absent reached the card as
    "no numbers for this one" and it drew no views row, while the listing
    beside it — mentioned by the report, with a zero in it — drew "0 views".
    Same fact about two listings, two different cards, and a seller with no
    way to tell which meaning either one carried.

    The report answered for every id it was asked about. Its answer for these
    is nought.
    """
    monkeypatch.setattr(metrics, "_traffic", _fake_traffic({"42": {"views": 7}}))
    monkeypatch.setattr(metrics, "_active_counts", _fake_counts({"42": 3}))

    out = metrics.listing_metrics({"access_token": "tok"}, ["42", "43"], {})

    assert out == {"42": {"views": 7, "watchers": 3, "offers": 0, "bids": 0},
                   "43": {"views": 0, "watchers": 0, "offers": 0, "bids": 0}}


def test_a_report_that_could_not_be_read_fills_nothing(monkeypatch):
    """The other half, and the reason this is filled at the source rather than
    on the card: an outage must not read as a store nobody visited."""
    monkeypatch.setattr(metrics, "_traffic", lambda *_a, **_k: (_ for _ in ()).throw(
        metrics.TrafficUnavailable("nope", needs_reconnect=False)))
    monkeypatch.setattr(metrics, "_active_counts", _fake_counts({"42": 3}))
    status: dict = {}

    out = metrics.listing_metrics({"access_token": "tok"}, ["42", "43"], status)

    assert out == {"42": {"watchers": 3, "offers": 0, "bids": 0},
                   "43": {"watchers": 0, "offers": 0, "bids": 0}}
    assert "views" not in out["42"] and "views" not in out["43"]
    assert status["traffic_ok"] is False


def test_watch_counts_that_could_not_be_read_fill_nothing_either(monkeypatch):
    monkeypatch.setattr(metrics, "_traffic", _fake_traffic({"42": {"views": 7}}))
    monkeypatch.setattr(metrics, "_active_counts", lambda *_a, **_k: (_ for _ in ()).throw(
        RuntimeError("trading api down")))

    out = metrics.listing_metrics({"access_token": "tok"}, ["42", "43"], {})

    assert out == {"42": {"views": 7}, "43": {"views": 0}}


def test_cache_serves_the_status_too(monkeypatch):
    """A second call inside the TTL still has to answer "was traffic readable?"
    — the cached entry carries the status, not just the numbers."""
    calls = []

    def one_shot(_token, ids, covered=None):
        calls.append(ids)
        if covered is not None:
            covered.update(ids)
        return {"42": {"views": 7}}

    monkeypatch.setattr(metrics, "_traffic", one_shot)
    monkeypatch.setattr(metrics, "_active_counts", _fake_counts({}))
    first: dict = {}
    second: dict = {}
    assert metrics.listing_metrics({"access_token": "tok"}, ["42"], first) \
        == metrics.listing_metrics({"access_token": "tok"}, ["42"], second)
    assert first == second == {"traffic_ok": True, "needs_reconnect": False}
    assert len(calls) == 1


def test_no_creds_is_quiet():
    status: dict = {}
    assert metrics.listing_metrics(None, ["42"], status) == {}
    assert status == {"traffic_ok": False, "needs_reconnect": False}
    assert metrics.listing_metrics({"access_token": "tok"}, []) == {}


def test_a_refused_report_says_what_ebay_said(monkeypatch):
    """The second most common row in the error feed (x317) was a refused
    report logged as the first 160 characters of eBay's envelope -- errorId,
    domain, category, and then cut off one field before the sentence that
    says what was wrong with the request. The error now carries the id and
    eBay's own words, and the parameter eBay named."""
    import json
    body = json.dumps({"errors": [{
        "errorId": 50026, "domain": "API_ANALYTICS", "category": "REQUEST",
        "message": "The request is not valid.",
        "longMessage": "A listing in the filter cannot be reported on.",
        "parameters": [{"name": "listing_ids", "value": "110001"}]}]})
    _serve(monkeypatch, None, status=400, text=body)
    with pytest.raises(metrics.TrafficUnavailable) as err:
        metrics._traffic("tok", ["110001"])
    said = str(err.value)
    assert "errorId 50026" in said
    assert "A listing in the filter cannot be reported on." in said
    assert "listing_ids=110001" in said
    assert "{" not in said


def test_a_refusal_that_is_not_ebays_envelope_is_quoted_as_it_came(monkeypatch):
    _serve(monkeypatch, None, status=502, text="<html>Bad gateway</html>")
    with pytest.raises(metrics.TrafficUnavailable) as err:
        metrics._traffic("tok", ["110001"])
    assert "502" in str(err.value) and "Bad gateway" in str(err.value)


def test_the_report_never_asks_for_a_date_ebay_calls_the_future(monkeypatch):
    """eBay rejected the whole report — "Neither the start date nor the end
    date can be in the future" — because the end date was UTC *today* while
    eBay judges "future" in Pacific time. For the seven hours after UTC
    midnight the app was asking for tomorrow, so the dashboard lost views and
    impressions every night. The report only holds data through yesterday
    anyway, so ending there is both correct and safe in every timezone."""
    seen = _serve(monkeypatch, _report(_LIVE_HEADER, []))
    metrics._traffic("tok", ["42"])

    date_filter = next(f for f in seen[0]["params"]["filter"].split(",")
                       if f.startswith("date_range:"))
    start, end = date_filter[len("date_range:["):-1].split("..")
    today = _dt.datetime.now(_dt.timezone.utc).date()
    assert end == f"{today - _dt.timedelta(days=1):%Y%m%d}"
    assert start < end


# ---------------------------------------------------------- cache eviction

def test_a_full_cache_evicts_rather_than_flushing():
    """The 201st seller must not cost the other 200 a fresh eBay round trip.

    Both caches here enforced their cap with `.clear()` -- the bug
    marketplaces/ebay_provider._make_room was written to fix, and documents:
    the instance busy enough to fill a cache is exactly the one that cannot
    afford every entry in it re-fetching at once. Here that lands on the
    app-wide daily Sell Analytics allowance, which this module otherwise goes
    to real lengths to spend carefully.
    """
    now = time.time()
    # 200 live entries, minted at distinguishable times.
    cache = {f"k{i}": (now - i, {"seller": i}, set()) for i in range(200)}

    metrics._make_room(cache, ttl=3600)

    # Nearly all of them survive -- the opposite of what .clear() did.
    assert len(cache) == 199
    # And the one dropped is the oldest, which was closest to expiring anyway.
    assert "k199" not in cache
    assert "k0" in cache


def test_stale_entries_go_before_any_live_one_does():
    """Expired rows were dead regardless, so they are the cheapest room to
    make -- and past the TTL that is usually all the room needed."""
    now = time.time()
    cache = {
        "fresh-a": (now, {}, set()),
        "fresh-b": (now - 5, {}, set()),
        "stale": (now - 7200, {}, set()),
    }

    metrics._make_room(cache, ttl=3600, cap=3)

    assert "stale" not in cache
    # Dropping the stale one made the room, so neither live entry was touched.
    assert set(cache) == {"fresh-a", "fresh-b"}
