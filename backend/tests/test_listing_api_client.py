"""The eBay Listing API client (services/ebay_listing_api.py), against fakes.

The client is PB-13's replacement for the Trading calls eBay retires by June
30, 2027. It is not wired in: nothing in the app calls it yet. These tests
pin the contract a call site will rely on when it moves, which is the
Trading client's own:

  * the same answers (the dicts create/revise/end return, the three-state
    lookup) and the same errors, above all UnknownOutcome for a write whose
    answer never came back, so the publish ledger asks before resending;
  * the same listing content: what a create carries is checked against what
    ebay_trading.build_add_item sends for the same listing, so the two cannot
    drift while both exist;
  * nothing sent when the client already knows the answer is no.

No request here reaches eBay: httpx.post is replaced in every test, and a
test that forgets to replace it fails on the guard below rather than calling
out. Request shapes are checked against eBay's own schema in
test_listing_api_client_schema.py.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import os
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import httpx
import pytest

from backend import config
from backend.models import ConditionDescriptor, ItemSpecific, Listing, ListingVideo
from backend.services import ebay_listing_api as api
from backend.services import ebay_trading as trading
from backend.services.ebay_trading import (AlreadyListedError, RateLimited,
                                           TradingError, UnknownOutcome,
                                           Unreachable)

KEY = "qf-1234"
URLS = ["https://app.example.test/media/s1/optimized/a.jpg",
        "https://app.example.test/media/s1/optimized/b.jpg"]
GQL = "https://graphql.example.test/graphql"
ROOT = Path(__file__).resolve().parents[2]


# --- the fake eBay -------------------------------------------------------------

class FakeEbay:
    """Answers each POST from a queue and keeps what was sent."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.sent: list[dict] = []

    def __call__(self, url, headers=None, content=None, timeout=None, **_):
        body = json.loads(content.decode("utf-8"))
        self.sent.append({"url": url, "headers": headers, "body": body})
        if not self.answers:
            raise AssertionError("the client sent more requests than expected")
        answer = self.answers.pop(0)
        if isinstance(answer, BaseException):
            raise answer
        if isinstance(answer, httpx.Response):
            return answer
        return httpx.Response(200, json=answer)

    @property
    def variables(self) -> dict:
        return self.sent[-1]["body"]["variables"]


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    def refuse(*_a, **_k):
        raise AssertionError("a test reached for the network")
    monkeypatch.setattr(api.httpx, "post", refuse)
    monkeypatch.setattr(config, "EBAY_GRAPHQL_URL", GQL)
    monkeypatch.setattr(config, "EBAY_MARKETPLACE_ID", "EBAY_US")


def _fake(monkeypatch, *answers) -> FakeEbay:
    fake = FakeEbay(*answers)
    monkeypatch.setattr(api.httpx, "post", fake)
    return fake


def _fixed(**kw) -> Listing:
    base = dict(title="A brass lamp", price=25.0, quantity=1,
                listing_format="FIXED_PRICE", condition="USED_EXCELLENT",
                category_id="112581", package_weight_lb=1.0,
                description="A good lamp.\n\nWorks.")
    base.update(kw)
    return Listing(**base)


def _auction(**kw) -> Listing:
    return _fixed(listing_format="AUCTION", auction_start_price=9.99, **kw)


def _created(listing_id="123456789012", category="112581", warnings=None):
    return {"data": {"createListing": {
        "__typename": "CreateListingSuccess",
        "listing": {"listingId": listing_id, "sku": KEY, "sellerProduct": {
            "categories": {"primaryCategory": {"categoryId": category}}}},
        "warnings": warnings or []}}}


def _refused(op, typename, code, violations, **extra):
    return {"data": {op: {"__typename": typename, "errorCode": code,
                          "errorMessage": "developer text", "warnings": [],
                          "violations": violations, **extra}}}


def _violation(code, description, path=("input",), info=None):
    return {"violationCode": code, "violationDescription": description,
            "inputPath": list(path), "additionalInformation": info or []}


# --- transport: what a failure means -------------------------------------------

def test_without_an_endpoint_nothing_is_sent_and_the_answer_is_no(monkeypatch):
    monkeypatch.setattr(config, "EBAY_GRAPHQL_URL", "")
    with pytest.raises(TradingError) as err:
        api.create_listing("tok", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert not err.value.outcome_unknown and not err.value.unreachable
    assert "nothing was sent" in str(err.value)
    # The shadow check tells "never sent" apart from eBay's verdict.
    assert isinstance(err.value, api.NotSent)


@pytest.mark.parametrize("env,override,want", [
    ("sandbox", None, ""),
    ("production", None, "https://graphqlapi.ebay.com/graphql"),
    ("sandbox", "https://sandbox.example.test/graphql",
     "https://sandbox.example.test/graphql"),
])
def test_the_endpoint_is_ebays_in_production_and_unset_in_the_sandbox(
        env, override, want):
    # eBay documents the production host and not the sandbox one. A guessed
    # sandbox host would turn "not set up" into a confusing failure.
    environ = {k: v for k, v in os.environ.items() if k != "EBAY_GRAPHQL_URL"}
    environ["EBAY_ENV"] = env
    if override:
        environ["EBAY_GRAPHQL_URL"] = override
    out = subprocess.run(
        [sys.executable, "-c",
         "from backend import config\nprint(repr(config.EBAY_GRAPHQL_URL))"],
        cwd=ROOT, env=environ, capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    assert out.stdout.strip().splitlines()[-1] == repr(want)


def test_the_request_carries_the_token_marketplace_and_variables(monkeypatch):
    fake = _fake(monkeypatch, _created())
    api.create_listing("tok-1", _fixed(), URLS, postal_code="97201",
                       idempotency_key=KEY)
    sent = fake.sent[0]
    assert sent["url"] == GQL
    assert sent["headers"]["Authorization"] == "Bearer tok-1"
    assert sent["headers"]["X-EBAY-C-MARKETPLACE-ID"] == "EBAY_US"
    assert sent["body"]["operationName"] == "CreateListing"
    assert sent["body"]["query"] == api.CREATE_LISTING
    # Input only through variables, never spliced into the document.
    assert "A brass lamp" not in sent["body"]["query"]
    assert sent["body"]["variables"]["input"]["product"]["title"] == "A brass lamp"


def test_a_connection_never_made_is_unreachable(monkeypatch):
    _fake(monkeypatch, httpx.ConnectError("refused"))
    with pytest.raises(Unreachable):
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)


@pytest.mark.parametrize("answer", [
    httpx.ReadTimeout("slow"),
    httpx.RemoteProtocolError("cut off"),
    httpx.Response(502, text="bad gateway"),
    httpx.Response(200, text="<html>not json</html>"),
    httpx.Response(200, json=["not", "an", "object"]),
    httpx.Response(200, json={"data": {}}),
    httpx.Response(200, json={"data": {"createListing": None}}),
    httpx.Response(200, json={"data": {"createListing": {"listing": {}}}}),
])
def test_a_create_whose_answer_went_missing_is_unknown_not_failed(monkeypatch, answer):
    # The listing may be live. Reporting a failure here is how a seller ends
    # up publishing twice.
    _fake(monkeypatch, answer)
    with pytest.raises(UnknownOutcome) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert err.value.outcome_unknown
    assert err.value.call == "createListing"


@pytest.mark.parametrize("answer", [
    httpx.ReadTimeout("slow"), httpx.Response(503, text="down"),
    httpx.Response(200, text="garbage")])
def test_a_lookup_whose_answer_went_missing_cannot_tell(monkeypatch, answer):
    _fake(monkeypatch, answer)
    assert api.find_by_sku("t", KEY)[0] == "error"


def test_a_lost_dry_run_is_only_a_failure(monkeypatch):
    # VALIDATE creates nothing, so there is nothing to be unsure about.
    _fake(monkeypatch, httpx.ReadTimeout("slow"))
    with pytest.raises(Unreachable):
        api.verify_listing("t", _fixed(), URLS, postal_code="97201")


def test_a_call_limit_is_rate_limited_with_the_wait(monkeypatch):
    _fake(monkeypatch, httpx.Response(429, headers={"Retry-After": "30"}))
    with pytest.raises(RateLimited) as err:
        api.end_listing("t", "1")
    assert err.value.retry_after == 30


@pytest.mark.parametrize("status,body", [
    (401, '{"errors":[{"message":"Invalid access token"}]}'),
    (403, '{"errors":[{"message":"Insufficient permissions"}]}'),
])
def test_a_refused_token_asks_the_seller_to_reconnect(monkeypatch, status, body):
    # The usual cause while the move is under way: a connection made before
    # the app asked for the Listing API's scopes.
    _fake(monkeypatch, httpx.Response(status, text=body))
    with pytest.raises(TradingError) as err:
        api.end_listing("t", "1")
    assert "reconnect eBay" in str(err.value)
    assert not err.value.outcome_unknown


def test_a_graphql_error_before_the_operation_ran_is_a_definite_no(monkeypatch):
    # No `path`: the document or variables were refused, nothing ran.
    _fake(monkeypatch, {"errors": [{"message": "Variable '$input' got invalid "
                                               "value", "extensions": {
                                                   "code": "BAD_USER_INPUT"}}],
                        "data": None})
    with pytest.raises(TradingError) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert not err.value.outcome_unknown
    assert err.value.code == "BAD_USER_INPUT"


def test_an_error_inside_a_running_create_is_unknown(monkeypatch):
    # It ran and broke on eBay's side: it may have created the listing.
    _fake(monkeypatch, {"errors": [{"message": "Internal error",
                                    "path": ["createListing"],
                                    "extensions": {"category": "APPLICATION"}}],
                        "data": {"createListing": None}})
    with pytest.raises(UnknownOutcome):
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)


def test_a_business_refusal_inside_a_running_create_is_a_definite_no(monkeypatch):
    _fake(monkeypatch, {"errors": [{"message": "Seller is restricted",
                                    "path": ["createListing"],
                                    "extensions": {"category": "BUSINESS",
                                                   "code": "SELLER_BLOCKED"}}],
                        "data": {"createListing": None}})
    with pytest.raises(TradingError) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert not err.value.outcome_unknown
    assert err.value.codes == ["SELLER_BLOCKED"]


def test_a_call_limit_reported_as_a_graphql_error_is_rate_limited(monkeypatch):
    _fake(monkeypatch, {"errors": [{"message": "Too many requests",
                                    "extensions": {"code": "RATE_LIMITED"}}]})
    with pytest.raises(RateLimited):
        api.end_listing("t", "1")


# --- publishing -------------------------------------------------------------------

def test_a_publish_returns_what_the_trading_create_returns(monkeypatch):
    fake = _fake(monkeypatch, _created("223344556677"))
    out = api.create_listing("t", _fixed(), URLS, postal_code="97201",
                             idempotency_key=KEY)
    assert out == {"published": True, "listing_id": "223344556677",
                   "view_url": "https://www.ebay.com/itm/223344556677"}
    sent = fake.variables["input"]
    assert sent["idempotencyKey"] == trading._uuid_form(KEY)
    assert sent["sku"] == KEY
    assert "options" not in sent  # a real create, not a check


def test_a_category_eBay_moved_the_listing_to_is_reported(monkeypatch):
    _fake(monkeypatch, _created(category="99999"))
    out = api.create_listing("t", _fixed(), URLS, postal_code="97201",
                             idempotency_key=KEY)
    assert out["category_id"] == "99999"


def test_no_ship_from_zip_sends_nothing(monkeypatch):
    fake = _fake(monkeypatch)
    with pytest.raises(TradingError, match="ships from"):
        api.create_listing("t", _fixed(), URLS, idempotency_key=KEY)
    assert fake.sent == []


def test_this_listings_sku_already_live_is_adopted_not_duplicated(monkeypatch):
    _fake(monkeypatch, _refused(
        "createListing", "CreateListingValidationError",
        "LSTNG_CREATE_VALIDATION_ERROR",
        [_violation("LSTNG_SKU_IN_USE", "This SKU is already in use.",
                    ("input", "sku"),
                    [{"name": "listingId", "value": "998877665544"}])]))
    with pytest.raises(AlreadyListedError) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert err.value.item_id == "998877665544"


def test_sku_in_use_without_a_listing_named_still_refuses_to_duplicate(monkeypatch):
    # The caller then looks it up (listing_sync.create_on_ebay); it must not
    # read this as an ordinary rejection and publish again.
    _fake(monkeypatch, _refused(
        "createListing", "CreateListingValidationError",
        "LSTNG_CREATE_VALIDATION_ERROR",
        [_violation("LSTNG_SKU_IN_USE", "This SKU is already in use.")]))
    with pytest.raises(AlreadyListedError) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert err.value.item_id == ""


def test_a_refusal_tells_the_seller_ebays_reason_not_the_developer_text(monkeypatch):
    _fake(monkeypatch, _refused(
        "createListing", "CreateListingValidationError",
        "LSTNG_CREATE_VALIDATION_ERROR",
        [_violation("LSTNG_ASPECT_MISSING", "The item specific Inseam is missing.",
                    ("input", "product", "aspects"))]))
    with pytest.raises(TradingError) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    e = err.value
    assert str(e) == "The item specific Inseam is missing."
    assert e.said == "The item specific Inseam is missing."
    assert e.codes == ["LSTNG_CREATE_VALIDATION_ERROR", "LSTNG_ASPECT_MISSING"]
    assert "developer text" in e.detail and "product.aspects" in e.detail
    assert not isinstance(e, AlreadyListedError)


def test_a_validation_only_answer_to_a_real_create_is_not_a_listing(monkeypatch):
    _fake(monkeypatch, {"data": {"createListing": {
        "__typename": "CreateListingValidationSuccess", "warnings": []}}})
    with pytest.raises(TradingError) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert not err.value.outcome_unknown


def test_a_create_answered_outside_ebays_schema_is_unknown_not_refused(monkeypatch):
    # Refused would let the seller publish it again; whether a listing was
    # made is what nobody can say, so the ledger looks for it first.
    _fake(monkeypatch, {"data": {"createListing": {"__typename": "CreateListingQueued"}}})
    with pytest.raises(UnknownOutcome) as err:
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)
    assert err.value.code == "CreateListingQueued"


def test_a_create_that_succeeded_without_naming_the_listing_is_unknown(monkeypatch):
    _fake(monkeypatch, {"data": {"createListing": {
        "__typename": "CreateListingSuccess", "listing": {}, "warnings": []}}})
    with pytest.raises(UnknownOutcome):
        api.create_listing("t", _fixed(), URLS, postal_code="97201",
                           idempotency_key=KEY)


def test_the_dry_run_validates_under_a_key_of_its_own(monkeypatch):
    fake = _fake(monkeypatch, {"data": {"createListing": {
        "__typename": "CreateListingValidationSuccess", "warnings": []}}})
    assert api.verify_listing("t", _fixed(), URLS, postal_code="97201") is None
    sent = fake.variables["input"]
    assert sent["options"] == {"operationMode": "VALIDATE"}
    # No SKU: the check must not be refused as "in use" by the very listing
    # it is diagnosing, and must not collide with the publish's own key.
    assert "sku" not in sent
    assert len(sent["idempotencyKey"]) == 32
    assert sent["idempotencyKey"] != trading._uuid_form(KEY)


def test_a_dry_run_refusal_is_the_reason(monkeypatch):
    _fake(monkeypatch, _refused(
        "createListing", "CreateListingValidationError", "X",
        [_violation("LSTNG_BAD_CONDITION", "That condition isn't allowed.")]))
    with pytest.raises(TradingError, match="condition isn't allowed") as err:
        api.verify_listing("t", _fixed(), URLS, postal_code="97201")
    # eBay's verdict, not a failure to get one: the shadow check compares it.
    assert isinstance(err.value, api.Refused)
    assert err.value.codes == ["X", "LSTNG_BAD_CONDITION"]


def test_a_check_ebay_answered_by_creating_a_listing_names_the_listing(
        monkeypatch, caplog):
    """eBay's schema defaults operationMode to EXECUTE. Should a check ever
    come back as a created listing, the error says which one, so it can be
    ended, and is a TradingError like any other to every caller."""
    _fake(monkeypatch, _created("555000111222"))
    with caplog.at_level(logging.ERROR, logger="thryft"):
        with pytest.raises(api.CheckCreatedListing) as err:
            api.verify_listing("t", _fixed(), URLS, postal_code="97201")
    assert isinstance(err.value, TradingError)
    assert err.value.item_id == "555000111222"
    assert "555000111222" in caplog.text


def test_an_unexpected_check_answer_that_made_nothing_is_only_a_failure(monkeypatch):
    _fake(monkeypatch, {"data": {"createListing": {
        "__typename": "SomethingNew", "warnings": []}}})
    with pytest.raises(TradingError) as err:
        api.verify_listing("t", _fixed(), URLS, postal_code="97201")
    assert not isinstance(err.value, (api.CheckCreatedListing, api.Refused))


# --- what a create carries, against the Trading create ------------------------------

def _trading_item(listing, policies=None, key=KEY, best_offer=False, terms=None):
    body = trading.build_add_item(listing, URLS, policies or {}, "97201",
                                  idempotency_key=key, best_offer=best_offer,
                                  best_offer_terms=terms)[1]
    return ET.fromstring(body)


def _listing_api_input(listing, policies=None, key=KEY, best_offer=False, terms=None):
    return api.build_create_input(listing, URLS, policies or {}, "97201", key,
                                  best_offer=best_offer, best_offer_terms=terms)


def _rich() -> Listing:
    return _fixed(
        subtitle="Mid-century, rewired",
        brand="Stiffel, Inc",
        store_category_id="7",
        condition_description="Light patina on the base.",
        item_specifics=[ItemSpecific(name="Material", value="Brass"),
                        ItemSpecific(name="Features", value="Dimmable"),
                        ItemSpecific(name="Features", value="3-Way"),
                        ItemSpecific(name="Features", value="Dimmable")],
        condition_descriptors=[ConditionDescriptor(id="27501",
                                                   values=["275010"]),
                               ConditionDescriptor(id="27503", text="CERT-42")],
        videos=[ListingVideo(ebay_video_id="vid-1", status="LIVE")],
        package_weight_lb=2.0, package_weight_oz=3.4,
        package_length_in=10.2, package_width_in=8.0, package_height_in=4.0)


def test_a_create_carries_the_same_listing_as_the_trading_create():
    listing = _rich()
    item = _trading_item(listing, {"fulfillment_policy_id": "F1",
                                   "payment_policy_id": "P1",
                                   "return_policy_id": "R1"})
    got = _listing_api_input(listing, {"fulfillment_policy_id": "F1",
                                       "payment_policy_id": "P1",
                                       "return_policy_id": "R1"})
    product = got["product"]
    assert product["title"] == item.findtext("Title")
    assert product["description"] == item.findtext("Description")
    assert product["categories"] == {"primaryCategoryId": "112581",
                                     "storePrimaryCategoryId": "7"}
    assert product["itemCondition"]["conditionId"] == item.findtext("ConditionID")
    assert (product["itemCondition"]["conditionDescription"]
            == item.findtext("ConditionDescription"))
    assert product["itemCondition"]["conditionDescriptors"] == [
        {"name": "27501", "values": ["275010"]},
        {"name": "27503", "additionalInformation": "CERT-42"}]
    trading_aspects = [
        {"name": nv.findtext("Name"),
         "values": [v.text for v in nv.findall("Value")]}
        for nv in item.find("ItemSpecifics").findall("NameValueList")]
    assert product["aspects"] == trading_aspects
    assert product["aspects"][0] == {"name": "Brand", "values": ["Stiffel"]}
    assert product["imageUrls"] == [u.text for u in item.iter("PictureURL")]
    assert product["videoIds"] == ["vid-1"]
    terms = got["listingTerms"]
    assert terms["visualEnhancements"] == {"subtitle": item.findtext("SubTitle")}
    assert terms["itemLocation"] == {"country": item.findtext("Country"),
                                     "postalCode": item.findtext("PostalCode")}
    assert terms["fulfillmentTerms"]["shippingTerms"] == {
        "businessPolicy": {"businessPolicyId": "F1"}}
    assert terms["paymentTerms"] == {"businessPolicyId": "P1"}
    assert terms["returnTerms"] == {"businessPolicyId": "R1"}
    assert got["sku"] == item.findtext("SKU")
    assert got["idempotencyKey"] == item.findtext("UUID")
    assert got["marketplace"] == "EBAY_US"


def test_a_fixed_price_create_is_good_till_cancelled_at_its_quantity():
    got = _listing_api_input(_fixed(quantity=3))
    assert got["listingTerms"]["listingFormat"] == "FIXED_PRICE"
    assert got["listingTerms"]["lifecycleTerms"] == {"listingDurationInDays": "GTC"}
    assert got["listingItems"]["items"] == [{"itemTerms": {
        "availability": {"quantityAvailable": 3},
        "pricingTerms": {"fixedPrice": "25.00"}}}]


def test_an_auction_is_one_item_at_its_start_price():
    got = _listing_api_input(_auction(quantity=4, auction_duration="DAYS_3"))
    assert got["listingTerms"]["listingFormat"] == "AUCTION"
    assert got["listingTerms"]["lifecycleTerms"] == {"listingDurationInDays": "DAYS_3"}
    assert got["listingItems"]["items"] == [{"itemTerms": {
        "availability": {"quantityAvailable": 1},
        "pricingTerms": {"auctionPrice": {"startingBidPrice": "9.99"}}}}]
    # The auction carries its key as SKU too: the lookup the Trading client
    # could not do for auctions (PB-03) is the same one here.
    assert got["sku"] == KEY


def test_an_auction_with_buy_it_now_sends_the_price_as_buy_it_now():
    got = _listing_api_input(_fixed(listing_format="AUCTION_BIN",
                                    auction_start_price=5.0, price=40.0))
    assert got["listingItems"]["items"][0]["itemTerms"]["pricingTerms"] == {
        "auctionPrice": {"startingBidPrice": "5.00"}, "fixedPrice": "40.00"}


def test_an_unknown_auction_length_is_seven_days_as_on_trading():
    got = _listing_api_input(_auction(auction_duration="DAYS_30"))
    assert got["listingTerms"]["lifecycleTerms"]["listingDurationInDays"] == "DAYS_7"
    assert trading._auction_duration(_auction(auction_duration="DAYS_30")) == "Days_7"


def test_best_offer_carries_the_trading_limits_on_fixed_price_only():
    terms = {"auto_accept_pct": 90, "auto_decline_pct": 60}
    got = _listing_api_input(_fixed(price=50.0), best_offer=True, terms=terms)
    item = _trading_item(_fixed(price=50.0), best_offer=True, terms=terms)
    assert got["listingTerms"]["bestOfferTerms"] == {
        "bestOfferEnabled": True,
        "autoAcceptThreshold": item.findtext("ListingDetails/BestOfferAutoAcceptPrice"),
        "autoDeclineThreshold": item.findtext("ListingDetails/MinimumBestOfferPrice")}
    assert "bestOfferTerms" not in _listing_api_input(
        _auction(), best_offer=True, terms=terms)["listingTerms"]


def test_a_decline_limit_above_accept_is_dropped_as_on_trading():
    got = _listing_api_input(_fixed(price=50.0), best_offer=True,
                             terms={"auto_accept_pct": 60, "auto_decline_pct": 90})
    assert got["listingTerms"]["bestOfferTerms"] == {
        "bestOfferEnabled": True, "autoAcceptThreshold": "30.00"}


@pytest.mark.parametrize("lb,oz,want", [
    (1.0, 0.0, (1, 0)),
    (0.0, 0.5, (0, 1)),      # never under-declared: rounds UP to a whole ounce
    (1.0, 15.2, (2, 0)),     # and carries into the pound
    (2.0, 3.4, (2, 4)),
    (0.0, 16.0, (1, 0)),
])
def test_package_weight_is_whole_pounds_and_ounces_never_less(lb, oz, want):
    got = _listing_api_input(_fixed(package_weight_lb=lb, package_weight_oz=oz))
    weight = got["listingTerms"]["fulfillmentTerms"]["packageSpecifications"][
        "packageWeight"]
    assert (weight["majorUnit"], weight["minorUnit"]) == want
    assert 0 <= weight["minorUnit"] <= 15
    assert weight["majorUnit"] * 16 + weight["minorUnit"] >= lb * 16 + oz


def test_package_size_is_the_trading_inches_and_only_when_complete():
    full = _listing_api_input(_rich())["listingTerms"]["fulfillmentTerms"][
        "packageSpecifications"]
    assert full["packageDimensions"] == {"length": 11.0, "width": 8.0, "height": 4.0}
    partial = _listing_api_input(_fixed(package_length_in=5.0))["listingTerms"][
        "fulfillmentTerms"]["packageSpecifications"]
    assert "packageDimensions" not in partial


def test_no_weight_sends_no_package():
    got = _listing_api_input(_fixed(package_weight_lb=0.0))
    assert "fulfillmentTerms" not in got["listingTerms"]


def test_international_shipping_needs_no_flag_on_this_api():
    # eBay: eIS is an account-level setting; the per-listing field is
    # deprecated. On or off, the request is the same.
    on = api.build_create_input(_fixed(), URLS, {}, "97201", KEY,
                                international_shipping=True)
    off = api.build_create_input(_fixed(), URLS, {}, "97201", KEY,
                                 international_shipping=False)
    assert on == off


def test_a_publish_without_a_key_still_carries_a_valid_idempotency_key():
    got = api.build_create_input(_fixed(), URLS, {}, "97201", "")
    assert len(got["idempotencyKey"]) == 32
    assert "sku" not in got


# --- photos ----------------------------------------------------------------------

def test_a_mix_of_ebay_and_uploaded_photos_is_refused_before_sending(monkeypatch):
    fake = _fake(monkeypatch)
    mixed = ["https://i.ebayimg.com/images/g/abc/s-l1600.jpg", URLS[0]]
    with pytest.raises(TradingError, match="mix") as err:
        api.create_listing("t", _fixed(), mixed, postal_code="97201",
                           idempotency_key=KEY)
    assert fake.sent == []
    assert not err.value.outcome_unknown
    assert isinstance(err.value, api.NotSent)


def test_photos_all_on_ebay_or_all_uploaded_are_fine():
    assert api.check_photos(["https://i.ebayimg.com/a.jpg",
                             "https://i.ebayimg.com/b.jpg"])
    assert api.check_photos(URLS) == URLS
    # A lookalike host is an uploaded photo, not an eBay one.
    assert api.check_photos(["https://evil-ebayimg.com/a.jpg", URLS[0]])


def test_an_insecure_photo_link_is_refused_before_sending():
    with pytest.raises(TradingError, match="https"):
        api.check_photos(["http://app.example.test/a.jpg"])


def test_at_most_24_photos():
    many = [f"https://app.example.test/{i}.jpg" for i in range(30)]
    assert len(api.check_photos(many)) == 24


# --- editing -----------------------------------------------------------------------

def _updated(listing_id="555", category="112581"):
    return {"data": {"updateListing": {
        "__typename": "UpdateListingSuccess",
        "listing": {"listingId": listing_id, "sellerProduct": {
            "categories": {"primaryCategory": {"categoryId": category}}}},
        "warnings": []}}}


def test_an_edit_sends_only_what_the_seller_changed():
    listing = _rich().mark_dirty("price")
    got = api.build_update_input(listing, "555")
    assert got == {"listingIdentifier": {"listingId": "555"},
                   "marketplace": "EBAY_US",
                   "listingItems": {"items": [{"itemTerms": {
                       "pricingTerms": {"fixedPrice": "25.00"}}}]}}


def test_an_edited_item_never_carries_a_sku():
    # eBay: a SKU on the item turns the listing into a multi-SKU listing.
    listing = _fixed(quantity=2).mark_dirty("price", "quantity")
    item = api.build_update_input(listing, "555")["listingItems"]["items"][0]
    assert "sku" not in item
    assert item["itemTerms"]["availability"] == {"quantityAvailable": 2}


def test_an_auction_price_edit_is_its_buy_it_now_as_on_trading():
    listing = _fixed(listing_format="AUCTION_BIN", price=60.0).mark_dirty("price")
    got = api.build_update_input(listing, "555")
    assert got["listingItems"]["items"][0]["itemTerms"]["pricingTerms"] == {
        "fixedPrice": "60.00"}
    _, body = trading.build_revise_item(listing, "555")
    assert "<BuyItNowPrice>60.00</BuyItNowPrice>" in body


def test_each_content_field_goes_only_when_marked():
    listing = _rich()
    product = lambda *f: api.build_update_input(  # noqa: E731
        _rich().mark_dirty(*f), "555", URLS).get("product", {})
    assert product("title") == {"title": listing.title}
    assert set(product("description")) == {"description"}
    assert product("category_id") == {"categories": {"primaryCategoryId": "112581"}}
    assert product("store_category_id") == {
        "categories": {"storePrimaryCategoryId": "7"}}
    assert set(product("condition")["itemCondition"]) == {
        "conditionId", "conditionDescriptors"}
    assert product("condition_description") == {"itemCondition": {
        "conditionDescription": "Light patina on the base."}}
    assert set(product("item_specifics")) == {"aspects"}
    assert set(product("brand")) == {"aspects"}
    assert product("images") == {"imageUrls": URLS}
    assert product("videos") == {"videoIds": ["vid-1"]}
    sub = api.build_update_input(_rich().mark_dirty("subtitle"), "555")
    assert sub["listingTerms"] == {"visualEnhancements": {
        "subtitle": "Mid-century, rewired"}}


def test_a_video_edit_with_no_video_ready_sends_nothing():
    # An empty videoIds on an update REMOVES the listing's video.
    listing = _fixed(videos=[ListingVideo(ebay_video_id="v", status="BLOCKED")])
    got = api.build_update_input(listing.mark_dirty("videos"), "555")
    assert "product" not in got


def test_a_shipping_service_edit_sends_its_policy():
    listing = _fixed(fulfillment_policy_id="F9").mark_dirty("fulfillment_policy_id")
    got = api.build_update_input(listing, "555")
    assert got["listingTerms"] == {"fulfillmentTerms": {"shippingTerms": {
        "businessPolicy": {"businessPolicyId": "F9"}}}}


def test_a_listing_with_variations_is_refused_before_sending(monkeypatch):
    fake = _fake(monkeypatch)
    with pytest.raises(TradingError, match="variations"):
        api.revise_listing("t", "555", _fixed(has_variations=True).mark_dirty("price"))
    assert fake.sent == []


def test_a_revise_returns_what_the_trading_revise_returns(monkeypatch):
    _fake(monkeypatch, _updated(category="31"))
    listing = _fixed().mark_dirty("price", "format")
    out = api.revise_listing("t", "555", listing)
    assert out == {"ok": True, "listing_id": "555", "category_id": "31",
                   "unsent": ["format"]}


def test_frozen_specifics_go_later_and_the_rest_of_the_edit_lands(monkeypatch):
    fake = _fake(monkeypatch, _refused(
        "updateListing", "UpdateListingValidationError", "X",
        [_violation("LSTNG_X", "Item specifics cannot be changed if a fixed "
                               "price listing has a pending Best Offer.")],
        listingIdentifier={"listingId": "555"}), _updated())
    listing = _rich().mark_dirty("price", "item_specifics")
    out = api.revise_listing("t", "555", listing)
    assert out["deferred"] == ["item_specifics"]
    assert out["deferred_why"] == "locked"
    first, second = (s["body"]["variables"]["input"] for s in fake.sent)
    assert "aspects" in first["product"]
    assert "product" not in second
    assert second["listingItems"]["items"][0]["itemTerms"]["pricingTerms"]


def test_a_specifics_only_edit_eBay_wont_take_is_refused(monkeypatch):
    _fake(monkeypatch, _refused(
        "updateListing", "UpdateListingValidationError", "X",
        [_violation("LSTNG_X", "Item specifics cannot be changed.")],
        listingIdentifier={"listingId": "555"}))
    with pytest.raises(TradingError):
        api.revise_listing("t", "555", _rich().mark_dirty("item_specifics"))


def test_an_edit_whose_answer_went_missing_is_not_retried(monkeypatch):
    fake = _fake(monkeypatch, httpx.ReadTimeout("slow"))
    with pytest.raises(UnknownOutcome):
        api.revise_listing("t", "555", _rich().mark_dirty("price", "item_specifics"))
    assert len(fake.sent) == 1


# --- ending ------------------------------------------------------------------------

def test_ending_a_listing(monkeypatch):
    fake = _fake(monkeypatch, {"data": {"endListing": {
        "__typename": "EndListingSuccess", "listing": {"listingId": "555"},
        "warnings": []}}})
    assert api.end_listing("t", "555") == {"ended": True, "listing_id": "555"}
    assert fake.variables == {"input": {"listingIdentifier": {"listingId": "555"},
                                        "endListingReason": "NOT_AVAILABLE"}}


def test_an_end_eBay_refuses_says_why(monkeypatch):
    _fake(monkeypatch, _refused(
        "endListing", "EndListingValidationError", "LSTNG_LISTING_ON_HOLD",
        [_violation("LSTNG_LISTING_ON_HOLD", "This listing is on hold.")],
        listingIdentifier={"listingId": "555"}))
    with pytest.raises(TradingError, match="on hold"):
        api.end_listing("t", "555")


def test_an_end_answered_outside_ebays_schema_is_unknown_not_done(monkeypatch):
    # EndListingOutput is EndListingSuccess | EndListingValidationError. Any
    # other answer says nothing about whether the listing ended, so it is
    # neither reported ended nor sent again (services/listing_api_route).
    _fake(monkeypatch, {"data": {"endListing": {"__typename": "EndListingQueued"}}})
    with pytest.raises(UnknownOutcome) as caught:
        api.end_listing("t", "555")
    assert caught.value.code == "EndListingQueued"


def test_an_edit_answered_outside_ebays_schema_is_unknown(monkeypatch):
    _fake(monkeypatch, {"data": {"updateListing": {"__typename": "UpdateListingQueued"}}})
    with pytest.raises(UnknownOutcome):
        api.revise_listing("t", "555", _fixed().mark_dirty("price"))


def test_an_edit_eBay_only_checked_is_a_definite_no(monkeypatch):
    # UpdateListingValidationSuccess is VALIDATE's answer: nothing changed.
    _fake(monkeypatch, {"data": {"updateListing": {
        "__typename": "UpdateListingValidationSuccess"}}})
    with pytest.raises(TradingError) as caught:
        api.revise_listing("t", "555", _fixed().mark_dirty("price"))
    assert not caught.value.outcome_unknown
    assert "didn't make it" in str(caught.value)


def test_the_update_sends_every_field_the_trading_revise_sends():
    # services/listing_api_route keeps an edit on Trading when it changes a
    # field outside UPDATABLE_FIELDS. Equal today, so no edit is kept back;
    # a field added to Trading's revise fails this until the update sends
    # it too, or the difference is meant.
    assert api.UPDATABLE_FIELDS == trading.REVISABLE_FIELDS


def test_an_unknown_end_reason_sends_nothing(monkeypatch):
    fake = _fake(monkeypatch)
    with pytest.raises(TradingError):
        api.end_listing("t", "555", reason="Bored")
    assert fake.sent == []


# --- finding a listing by its SKU ----------------------------------------------------

def _row(listing_id, sku=KEY, created=None):
    life = {"listingStatus": "ACTIVE", "startAt": created, "createdAt": created}
    return {"listingId": listing_id, "listing": {
        "items": [{"sku": sku}], "listingTerms": {"lifecycleTerms": life}}}


def _search(active=(), scheduled=(), ended=(), pages=1):
    def bucket(rows):
        return {"__typename": "SellerListings", "listings": list(rows),
                "pagination": {"totalPages": pages, "totalElements": len(rows)}}
    return {"data": {"sellerListingSearch": {
        "activeListings": bucket(active), "scheduledListings": bucket(scheduled),
        "endedListings": bucket(ended)}}}


def test_a_live_listing_with_the_sku_is_found(monkeypatch):
    fake = _fake(monkeypatch, _search(active=[_row("111")]))
    assert api.find_by_sku("t", KEY) == ("found", "111")
    v = fake.variables
    assert v["active"]["filters"] == {"skus": [KEY]}
    assert v["scheduled"]["filters"] == {"skus": [KEY]}
    assert v["ended"]["filters"] == {"skus": [KEY]}


def test_a_scheduled_listing_counts(monkeypatch):
    _fake(monkeypatch, _search(scheduled=[_row("222")]))
    assert api.find_by_sku("t", KEY) == ("found", "222")


def test_nothing_anywhere_is_absent(monkeypatch):
    _fake(monkeypatch, _search())
    assert api.find_by_sku("t", KEY) == ("absent",)


def test_an_ended_listing_counts_only_when_it_is_this_attempts(monkeypatch):
    sent_at = dt.datetime(2026, 12, 1, 12, 0, tzinfo=dt.timezone.utc)
    old = _row("333", created="2026-10-01T00:00:00.000Z")
    new = _row("444", created="2026-12-01T12:00:05.000Z")
    _fake(monkeypatch, _search(ended=[old]), _search(ended=[old, new]),
          _search(ended=[old]))
    assert api.find_by_sku("t", KEY, since=sent_at) == ("absent",)
    assert api.find_by_sku("t", KEY, since=sent_at) == ("found", "444")
    # Without `since` only a live listing counts (what "SKU in use" means).
    assert api.find_by_sku("t", KEY) == ("absent",)


def test_a_listing_with_no_creation_time_cannot_settle_it(monkeypatch):
    sent_at = dt.datetime(2026, 12, 1, tzinfo=dt.timezone.utc)
    _fake(monkeypatch, _search(ended=[_row("333", created=None)]))
    assert api.find_by_sku("t", KEY, since=sent_at)[0] == "error"


def test_a_row_carrying_another_sku_is_never_adopted(monkeypatch):
    _fake(monkeypatch, _search(active=[_row("999", sku="someone-else")]))
    assert api.find_by_sku("t", KEY)[0] == "error"


def test_more_than_one_page_cannot_say_absent(monkeypatch):
    _fake(monkeypatch, _search(pages=3))
    assert api.find_by_sku("t", KEY)[0] == "error"


def test_a_refused_search_cannot_tell(monkeypatch):
    answer = _search()
    answer["data"]["sellerListingSearch"]["endedListings"] = {
        "__typename": "SellerListingSearchInvalidInput",
        "errorCode": "BAD_INPUT_VALUE", "errorMessage": "SKU too long"}
    _fake(monkeypatch, answer)
    assert api.find_by_sku("t", KEY)[0] == "error"


def test_a_refused_token_on_lookup_cannot_tell(monkeypatch):
    _fake(monkeypatch, httpx.Response(403, text="insufficient scope"))
    answer = api.find_by_sku("t", KEY)
    assert answer[0] == "error" and "reconnect" in answer[1]


def test_no_key_no_lookup(monkeypatch):
    fake = _fake(monkeypatch)
    assert api.find_by_sku("t", "")[0] == "error"
    assert fake.sent == []


def test_the_trading_shaped_helpers(monkeypatch):
    _fake(monkeypatch, _search(active=[_row("111")]), _search(),
          _search(active=[_row("222")]))
    assert api.item_id_for_sku("t", KEY) == "111"
    assert api.item_id_for_sku("t", KEY) == ""
    assert api.find_created("t", _auction(), KEY) == ("found", "222")
