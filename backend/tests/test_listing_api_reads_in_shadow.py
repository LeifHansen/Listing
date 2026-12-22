"""The Listing API's reads run in shadow beside the Trading reads (PB-13 step 3).

The plan's step 3: both APIs are asked, Trading's answer is used, and
differences are logged until there are none, by ids and field names only.
What has to hold while that runs:

  - Off unless switched on, per read (config.EBAY_LISTING_API_SHADOW), and
    only for a connection that asked eBay for the read's scope. Every
    connection on the day this ships asked for none of them.
  - Trading's answer is what the caller gets, whatever the second read does:
    it can fail, hang or disagree and the caller never hears of it.
  - A per-minute cap on the extra calls, so a store sync can't spend the
    seller's eBay call limits twice.
  - Logs and diagnostics carry ids and field names, never values.
  - A token eBay refuses for want of a scope is not asked again.

No eBay call is made here: the client's reads are replaced by fakes. That
the client's requests are valid against eBay's schema, and that eBay's
answers read back into these shapes, is test_listing_api_client_schema.py.
"""
from __future__ import annotations

import logging
import threading

import pytest

from backend import config
from backend.services import ebay_listing_api as api
from backend.services import ebay_trading as trading
from backend.services import listing_shadow as shadow

TOKEN = "v^1.1#i^1#access-token-for-tests"
LISTING_SCOPES = [api.LISTING_SCOPE]
EVERY_SCOPE = list(config.EBAY_LISTING_API_SCOPE_LIST)


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    shadow.reset()
    monkeypatch.setattr(shadow, "_run_inline", True)
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW", frozenset())
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW_PER_MINUTE", 100)
    yield
    shadow.reset()


def _on(monkeypatch, *reads):
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW",
                        frozenset(reads or config.EBAY_LISTING_API_SHADOW_READS))


def _listing(**over) -> dict:
    """A listing as ebay_trading.get_listing answers it."""
    out = {
        "title": "Brass lamp", "subtitle": "", "brand": "Stiffel",
        "condition": "used", "condition_description": "",
        "condition_descriptors": [], "category_id": "112581",
        "category_suggestion": "Lamps", "store_category_id": "",
        "store_category_name": "", "description": "<p>Works.</p>",
        "price": 25.0, "currency": "USD", "quantity": 1,
        "listing_format": "FIXED_PRICE", "auction_start_price": None,
        "package_weight_lb": 2.0, "package_weight_oz": 0.0,
        "package_length_in": 12.0, "package_width_in": 9.0,
        "package_height_in": 4.0,
        "item_specifics": [{"name": "Brand", "value": "Stiffel"}],
        "image_urls": ["https://i.ebayimg.com/a.jpg"], "videos": [],
        "ebay_listing_id": "111", "ebay_start_time": "2026-12-01T10:00:00Z",
        "view_url": "https://www.ebay.com/itm/111", "watch_count": 3,
        "has_variations": False, "sku": "k1", "sold_quantity": 0,
        trading.ITEM_STATE_KEY: "published",
    }
    out.update(over)
    return out


class Asked:
    """A stand-in for one client read: records each call, answers `answer`
    or raises it."""

    def __init__(self, answer):
        self.answer = answer
        self.calls = 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer


# --- off unless asked for --------------------------------------------------------------

def test_off_by_default_nothing_is_asked(monkeypatch):
    """No EBAY_LISTING_API_SHADOW, no second call, even for a connection
    with every scope."""
    asked = Asked(_listing())
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 0
    assert shadow.health()["counts"] == {}


def test_the_switch_is_off_in_this_build():
    """Unless the server's environment names reads, none is shadowed."""
    assert config._shadow_reads("") == frozenset()


def test_a_connection_without_the_scope_is_not_asked(monkeypatch):
    """The state of every connection on the day this ships: made before the
    app asked for the Listing API's scopes."""
    _on(monkeypatch)
    asked = Asked(_listing())
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.note_token(TOKEN, None)
    shadow.listing(TOKEN, "111", _listing())
    shadow.note_token(TOKEN, list(config.EBAY_OAUTH_SCOPES))
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 0


def test_an_unknown_token_is_not_asked(monkeypatch):
    _on(monkeypatch)
    asked = Asked(_listing())
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 0


def test_one_read_switched_on_leaves_the_others_off(monkeypatch):
    _on(monkeypatch, "listing")
    shadow.note_token(TOKEN, EVERY_SCOPE)
    one, ids = Asked(_listing()), Asked(["1"])
    monkeypatch.setattr(api, "get_listing", one)
    monkeypatch.setattr(api, "active_listing_ids", ids)
    shadow.listing(TOKEN, "111", _listing())
    shadow.active_ids(TOKEN, None, ["1"])
    assert (one.calls, ids.calls) == (1, 0)


def test_a_read_needs_its_own_scope_not_just_any(monkeypatch):
    """The listing scope reads listings; it doesn't read offers or orders."""
    _on(monkeypatch)
    shadow.note_token(TOKEN, LISTING_SCOPES)
    offers, sold = Asked(({}, {})), Asked({})
    monkeypatch.setattr(api, "all_pending_offers", offers)
    monkeypatch.setattr(api, "sold_sales", sold)
    shadow.offers(TOKEN, {}, {"answered": True})
    shadow.sold(TOKEN, None, {})
    assert (offers.calls, sold.calls) == (0, 0)


def test_the_read_only_scope_is_enough_to_read(monkeypatch):
    _on(monkeypatch, "listing")
    shadow.note_token(TOKEN, [api.LISTING_READ_SCOPE])
    asked = Asked(_listing())
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 1


def test_every_read_has_a_switch_and_a_scope():
    assert set(shadow.SWITCH.values()) == set(config.EBAY_LISTING_API_SHADOW_READS)
    assert set(shadow.SWITCH) == set(shadow._SCOPES)


@pytest.mark.parametrize("raw, want", [
    ("", frozenset()),
    ("all", frozenset(config.EBAY_LISTING_API_SHADOW_READS)),
    ("listing, offers", frozenset({"listing", "offers"})),
    ("LISTING", frozenset({"listing"})),
    ("listing,nonsense", frozenset({"listing"})),
])
def test_the_switch_reads_names(raw, want):
    assert config._shadow_reads(raw) == want


# --- Trading's answer stands -----------------------------------------------------------

def test_a_failing_second_read_reaches_nobody(monkeypatch):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    monkeypatch.setattr(api, "get_listing", Asked(RuntimeError("boom")))
    monkeypatch.setattr(api, "store_categories",
                        Asked(trading.Unreachable("down")))
    shadow.listing(TOKEN, "111", _listing())        # raises nothing
    shadow.shelves(TOKEN, [])
    counts = shadow.health()["counts"]
    assert counts["listing"]["failed"] == 1
    assert counts["shelves"]["failed"] == 1


def test_a_comparison_that_breaks_reaches_nobody(monkeypatch):
    """An answer of a shape the comparison doesn't expect is a failure
    counted here, not an exception at the call site."""
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    monkeypatch.setattr(api, "sold_sales", Asked({"1": "not a sale"}))
    shadow.sold(TOKEN, None, {"1": {"price": 1}})
    assert shadow.health()["counts"]["sold"]["failed"] == 1


def test_the_call_site_keeps_trading_s_answer(monkeypatch):
    """listing_sync.end on a listing that already sold on eBay: the shadow
    read says it is still live, fails, or both, and the seller is told what
    Trading said."""
    from backend.models import Listing
    from backend.services import listing_sync

    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)

    def _refuse(token, item_id):
        raise trading.TradingError("The auction has already been closed.")
    monkeypatch.setattr(listing_sync.ebay_trading, "end_listing", _refuse)
    monkeypatch.setattr(listing_sync.ebay_trading, "listing_status",
                        lambda token, item_id: ("sold", 1, 0))
    asked = Asked(("published", 0, 0))
    monkeypatch.setattr(api, "listing_status", asked)
    listing = Listing(title="Brass lamp", ebay_listing_id="111")
    assert listing_sync.end(TOKEN, listing)["status"] == "sold"
    assert asked.calls == 1
    assert shadow.health()["counts"]["status"]["different"] == 1

    monkeypatch.setattr(api, "listing_status", Asked(RuntimeError("boom")))
    assert listing_sync.end(TOKEN, listing)["status"] == "sold"
    assert shadow.health()["counts"]["status"]["failed"] == 1


def test_a_hung_second_read_does_not_hold_the_caller(monkeypatch):
    """In the background, as in production: the call returns while eBay is
    still being asked."""
    monkeypatch.setattr(shadow, "_run_inline", False)
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    release, started = threading.Event(), threading.Event()

    def _slow(token, item_id):
        started.set()
        release.wait(5)
        return _listing()
    monkeypatch.setattr(api, "get_listing", _slow)
    shadow.listing(TOKEN, "111", _listing())        # returns at once
    assert started.wait(5)
    assert "listing" not in shadow.health()["counts"]
    release.set()
    shadow._pool().submit(lambda: None).result(5)
    for _ in range(50):
        if shadow.health()["counts"].get("listing"):
            break
        threading.Event().wait(0.05)
    assert shadow.health()["counts"]["listing"]["same"] == 1


# --- the cap --------------------------------------------------------------------------

def test_past_the_per_minute_cap_reads_are_skipped_and_counted(monkeypatch):
    _on(monkeypatch)
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW_PER_MINUTE", 2)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    asked = Asked(_listing())
    monkeypatch.setattr(api, "get_listing", asked)
    for _ in range(5):
        shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 2
    assert shadow.health()["counts"]["listing"]["skipped"] == 3


def test_a_cap_of_zero_sends_nothing(monkeypatch):
    _on(monkeypatch)
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW_PER_MINUTE", 0)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    asked = Asked(_listing())
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 0


# --- a refused token ------------------------------------------------------------------

def test_a_token_ebay_refuses_for_scope_is_not_asked_again(monkeypatch):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    asked = Asked(trading.TradingError(api._RECONNECT_MESSAGE, code="403"))
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.listing(TOKEN, "111", _listing())
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 1


def test_any_other_failure_is_asked_again(monkeypatch):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    asked = Asked(trading.Unreachable("eBay is down"))
    monkeypatch.setattr(api, "get_listing", asked)
    shadow.listing(TOKEN, "111", _listing())
    shadow.listing(TOKEN, "111", _listing())
    assert asked.calls == 2


def test_the_token_itself_is_not_kept():
    shadow.note_token(TOKEN, EVERY_SCOPE)
    assert TOKEN not in repr(shadow._SCOPES_BY_TOKEN)
    assert TOKEN not in repr(shadow.health())


# --- what is said about a difference --------------------------------------------------

def test_a_difference_is_logged_by_field_name_never_value(monkeypatch, caplog):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    monkeypatch.setattr(api, "get_listing", Asked(_listing(
        title="Bronze lamp", price=31.5, description="<p>Secret words</p>")))
    with caplog.at_level(logging.DEBUG):
        shadow.listing(TOKEN, "111", _listing())
    text = caplog.text + repr(shadow.health())
    assert "title" in text and "price" in text and "description" in text
    for value in ("Bronze", "Brass", "31.5", "25.0", "Secret", "Works",
                  TOKEN):
        assert value not in text
    assert shadow.health()["counts"]["listing"] == {
        "compared": 1, "same": 0, "different": 1, "failed": 0, "skipped": 0}


def test_a_sale_difference_names_listings_not_amounts(monkeypatch, caplog):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    monkeypatch.setattr(api, "sold_sales", Asked({
        "700": {"price": 30.0, "currency": "USD", "quantity": 1,
                "sold_at": "2026-12-12T10:00:00Z"},
        "702": {"price": 9.0, "currency": "USD", "quantity": 1,
                "sold_at": "2026-12-12T10:00:00Z"}}))
    with caplog.at_level(logging.INFO):
        shadow.sold(TOKEN, None, {
            "700": {"price": 33.0, "currency": "USD", "quantity": 1,
                    "sold_at": "2026-12-12T10:00:30Z"},
            "701": {"price": 76.5, "currency": "USD", "quantity": 1,
                    "sold_at": "2026-12-11T10:00:00Z"}})
    assert "price differs on 1 (700)" in caplog.text
    assert "only on Trading (701)" in caplog.text
    assert "only on the Listing API (702)" in caplog.text
    for value in ("33", "30.0", "76.5", "9.0"):
        assert value not in caplog.text


def test_an_agreeing_read_is_counted_and_said_quietly(monkeypatch, caplog):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    monkeypatch.setattr(api, "get_listing", Asked(_listing(
        # The two fields the Listing API has no place for are not compared.
        watch_count=0, view_url="", store_category_name="")))
    with caplog.at_level(logging.INFO):
        shadow.listing(TOKEN, "111", _listing())
    assert "listing" not in caplog.text
    assert shadow.health()["counts"]["listing"]["same"] == 1


# --- how answers are compared ---------------------------------------------------------

def test_listing_fields_compare_in_one_form():
    a = _listing(price=25, item_specifics=[{"name": "B", "value": "2"},
                                           {"name": "A", "value": "1"}])
    b = _listing(price=25.0, item_specifics=[{"name": "A", "value": "1"},
                                             {"name": "B", "value": "2"}],
                 ebay_start_time="2026-12-01T10:00:00.000Z")
    assert shadow.diff_listing(a, b) == []
    assert shadow.diff_listing(_listing(), _listing(quantity=2, image_urls=[])) == [
        "differs in quantity, image_urls"]
    assert shadow.diff_listing(_listing(), _listing(
        ebay_start_time="2026-12-01T10:05:00Z")) == ["differs in ebay_start_time"]


def test_every_listing_key_is_compared_or_known_to_be_missing():
    compared = set(shadow.LISTING_FIELDS) | {"ebay_start_time"}
    assert set(_listing()) == compared | set(api.NOT_ON_THE_LISTING_API)


def test_status_compares_state_and_sold_not_watchers():
    assert shadow.diff_status(("published", 0, 4), ("published", 0, 0)) == []
    assert shadow.diff_status(("sold", 1, 0), ("ended", 1, 0)) == [
        "status sold on Trading, ended on the Listing API"]
    assert shadow.diff_status(("sold", 2, 0), ("sold", 1, 0)) == [
        "differs in sold quantity"]


def test_status_is_not_compared_when_trading_couldnt_tell(monkeypatch):
    _on(monkeypatch)
    shadow.note_token(TOKEN, EVERY_SCOPE)
    asked = Asked(("published", 0, 0))
    monkeypatch.setattr(api, "listing_status", asked)
    shadow.status(TOKEN, "111", (None, 0, 0))
    assert asked.calls == 0


def test_found_compares_the_outcome_and_the_listing():
    assert shadow.diff_found(("found", "111", True), ("found", "111", True)) == []
    assert shadow.diff_found(("error", "a"), ("error", "b")) == []
    assert shadow.diff_found(("absent", ""), ("found", "111", True)) == [
        "Trading says absent, the Listing API says found 111"]
    assert shadow.diff_found(("found", "111", True), ("found", "112", True)) == [
        "Trading says found 111, the Listing API says found 112"]


def test_find_by_sku_is_shadowed_with_the_same_question(monkeypatch):
    _on(monkeypatch, "find")
    shadow.note_token(TOKEN, EVERY_SCOPE)
    seen = []

    def _find(token, listing, sku, since=None):
        seen.append((sku, since))
        return ("found", "111", True)
    monkeypatch.setattr(api, "find_created", _find)
    shadow.found(TOKEN, object(), "k1", "2026-12-01T10:00:00Z",
                 ("absent", ""))
    assert seen == [("k1", "2026-12-01T10:00:00Z")]
    assert shadow.health()["last_difference"]["find"].startswith("sku k1:")


def test_membership_names_a_few_ids_then_counts():
    out = shadow.diff_ids([str(i) for i in range(10)], [], None)
    assert out == ["10 only on Trading (0, 1, 2, 3, 4 and 5 more)"]
    assert shadow.diff_ids(["1"], ["1"], 200) == []


def test_offers_are_compared_only_when_both_answered():
    assert shadow.diff_offers({"1": {"count": 1}}, {"answered": False},
                              {}, {"answered": False}) == []
    assert shadow.diff_offers({}, {"answered": True}, {}, {"answered": False}) == [
        "answered on Trading: True, on the Listing API: False"]
    a = {"1": {"count": 2, "top": 45.0, "currency": "USD",
               "expires_at": "2026-12-22T10:00:00Z"}}
    b = {"1": {"count": 1, "top": 45.0, "currency": "USD",
               "expires_at": "2026-12-22T10:00:30Z"}}
    assert shadow.diff_offers(a, {"answered": True}, b, {"answered": True}) == [
        "count differs on 1 (1)"]


def test_shelves_compare_as_a_set_and_no_store_matches_no_store():
    nostore = trading.NoStore("none")
    assert shadow.diff_shelves(nostore, trading.NoStore("none")) == []
    one = [{"id": "5", "name": "Lamps", "path": "Lamps", "level": 1}]
    assert shadow.diff_shelves(nostore, one) == [
        "Trading says no store, the Listing API says 1 shelves"]
    two = one + [{"id": "6", "name": "Rugs", "path": "Rugs", "level": 1}]
    assert shadow.diff_shelves(two, list(reversed(two))) == []
    renamed = [dict(one[0], path="Lighting", name="Lighting")]
    assert shadow.diff_shelves(one, renamed) == [
        "the same shelves, named or placed differently"]


def test_no_store_on_the_listing_api_side_is_an_answer(monkeypatch):
    _on(monkeypatch, "shelves")
    shadow.note_token(TOKEN, EVERY_SCOPE)
    monkeypatch.setattr(api, "store_categories", Asked(trading.NoStore("none")))
    shadow.shelves(TOKEN, trading.NoStore("none"))
    assert shadow.health()["counts"]["shelves"]["same"] == 1


# --- whose token can do what ----------------------------------------------------------

def test_creds_for_notes_the_connection_s_scopes(monkeypatch):
    from backend.marketplaces import ebay_provider

    monkeypatch.setattr(ebay_provider.db, "get_ebay_account", lambda uid: {
        "refresh_token": "r", "granted_scopes": EVERY_SCOPE})
    monkeypatch.setattr(ebay_provider, "access_token_for", lambda rt: TOKEN)
    monkeypatch.setattr(ebay_provider, "_with_current_policies",
                        lambda uid, acct, token: acct)
    ebay_provider.creds_for("u1")
    assert shadow._can("listing", TOKEN) and shadow._can("shelves", TOKEN)


def test_the_token_registry_is_bounded():
    for i in range(shadow._TOKENS_KEPT + 50):
        shadow.note_token(f"t{i}", EVERY_SCOPE)
    assert len(shadow._SCOPES_BY_TOKEN) == shadow._TOKENS_KEPT
    assert shadow._can("listing", f"t{shadow._TOKENS_KEPT + 49}")
    assert not shadow._can("listing", "t0")
