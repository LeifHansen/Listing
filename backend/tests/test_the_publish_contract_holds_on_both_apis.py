"""The publish ledger's contract, run against both eBay clients (PB-13 step 6).

The plan's step 6: "Publish, last. The publish-ledger contract tests run
against both clients first, so the switch can't pass by losing a check: no
blind republish, Check again, adopting a duplicate, an edit under a new
key." Each test here runs twice through the real /api/publish and
/api/listings/{id}/reconcile routes:

  trading      the switch off; eBay faked at ebay_trading._call, as the
               ledger's own tests do.
  listing_api  "end,edit,publish" on, for a connection that asked for the
               Listing API's scopes; eBay faked at the GraphQL transport, so
               the new client's own error mapping is under test. Trading's
               lookups are blind here (they find nothing), the worst case for
               a listing the Listing API made: nothing yet shows Trading can
               see one, so recovery must not depend on it.

What has to hold on both:
  - a lost create is written down and not sent again while eBay can't say;
  - a lost create eBay did make is found and adopted, at once or by Check
    again, and nothing is sent;
  - an absence is believed only past the settle window;
  - "already listed" adopts the listing eBay names or the lookup finds;
  - an edit after the create landed goes out as an edit, not a create.

And, on the Listing API only: a create it refused goes to Trading under the
same key; a create it lost is still looked for there after the switch is
turned off; and an absence Trading reports that the Listing API can't
confirm keeps the publish unsent.

No eBay call is made: both APIs are faked.
"""
from __future__ import annotations

import json

import httpx
import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from backend import config  # noqa: E402
from backend.services import ebay_listing_api as api  # noqa: E402
from backend.services import ebay_trading  # noqa: E402
from backend.services import listing_api_route as route  # noqa: E402
from backend.services import listing_shadow as shadow  # noqa: E402
from backend.services import publish_attempts  # noqa: E402

from .test_a_publish_that_may_have_landed_is_checked_before_it_is_sent_again import (  # noqa: E402,E501
    CREDS, ITEM, SID, _ebay_state, _listing, _publish, ebay)

__all__ = ["ebay"]  # the fixture, re-exported for pytest

GQL = "https://graphql.example.test/graphql"
NEW_SCOPES = [api.LISTING_SCOPE, api.LISTING_READ_SCOPE,
              "https://api.ebay.com/oauth/api_scope"]
TRADING_CREATES = ("AddFixedPriceItem", "AddItem")
TRADING_WRITES = TRADING_CREATES + ("ReviseFixedPriceItem", "ReviseItem",
                                    "EndItem", "EndFixedPriceItem", "RelistItem")
GQL_WRITES = ("createListing", "updateListing", "endListing")


class Market:
    """eBay through whichever API this run uses. `add` is what a create
    gets ("ok", "lost", "refused", "duplicate", "duplicate-unnamed", and
    "unnamed": made, without saying which listing);
    `lookup` is what looking a create up by its SKU finds ("found",
    "absent", "error")."""

    def __init__(self, trading_fake, which: str):
        self.trading = trading_fake
        self.which = which
        self.gql: list[tuple[str, dict]] = []
        self._add = "lost"
        self._lookup = "error"
        if which == "listing_api":
            # Blind: Trading finds nothing the Listing API made.
            self.trading.lookup = "absent"
            self.trading.add = "refused"

    # -- the two switches, on whichever API is in use
    @property
    def add(self):
        return self._add

    @add.setter
    def add(self, value):
        self._add = value
        if self.which == "trading":
            self.trading.add = value

    @property
    def lookup(self):
        return self._lookup

    @lookup.setter
    def lookup(self, value):
        self._lookup = value
        if self.which == "trading":
            self.trading.lookup = value

    # -- Trading, with "already listed" added to the ledger tests' fake
    def trading_call(self, call, token, body, *a, **k):
        if call in TRADING_CREATES and self.which == "trading" and \
                self._add.startswith("duplicate"):
            self.trading.calls.append((call, body))
            # eBay's 488, which names the item in its text when it does.
            named = (f"; ListedByRequestAppId=1, item ID={ITEM}"
                     if self._add == "duplicate" else "")
            raise ebay_trading.TradingError(
                f"The specified UUID has already been used{named}.",
                code="488")
        return self.trading(call, token, body, *a, **k)

    # -- the Listing API
    def graphql(self, url, headers=None, content=None, timeout=None, **_):
        if self.which != "listing_api":
            raise AssertionError("the Listing API was asked on a Trading run")
        body = json.loads(content.decode("utf-8"))
        op = _operation(body["query"])
        self.gql.append((op, body["variables"]))
        if op == "createListing":
            return self._create(body["variables"]["input"])
        if op == "sellerListingSearch":
            return self._search(body["variables"])
        if op == "updateListing":
            return _ok({"updateListing": {
                "__typename": "UpdateListingSuccess",
                "listing": {"listingId": ITEM}, "warnings": []}})
        if op == "endListing":
            return _ok({"endListing": {
                "__typename": "EndListingSuccess",
                "listing": {"listingId": ITEM}, "warnings": []}})
        raise AssertionError(f"unexpected Listing API operation {op}")

    def _create(self, given: dict):
        if self._add == "lost":
            raise httpx.ReadTimeout("the answer never came")
        if self._add == "refused":
            return _ok(_refusal("createListing", "CreateListingValidationError",
                                "LSTNG_INVALID_INPUT",
                                [_violation("LSTNG_PACKAGE_WEIGHT_REQUIRED",
                                            "Add a package weight.")]))
        if self._add.startswith("duplicate"):
            info = ([{"name": "listingId", "value": ITEM}]
                    if self._add == "duplicate" else [])
            return _ok(_refusal("createListing", "CreateListingValidationError",
                                "LSTNG_SKU_IN_USE",
                                [_violation("LSTNG_SKU_IN_USE",
                                            "This SKU is already in use.",
                                            info=info)]))
        listing = {"listingId": ITEM, "sku": given.get("sku")}
        if self._add == "unnamed":
            del listing["listingId"]
        return _ok({"createListing": {
            "__typename": "CreateListingSuccess", "listing": listing,
            "warnings": []}})

    def _search(self, variables: dict):
        if self._lookup == "error":
            return httpx.Response(503, text="unavailable")
        sku = variables["active"]["filters"]["skus"][0]
        rows = []
        if self._lookup == "found":
            rows = [{"listingId": ITEM, "listing": {
                "items": [{"sku": sku}],
                "listingTerms": {"lifecycleTerms": {
                    "listingStatus": "ACTIVE",
                    "createdAt": "2099-01-01T00:00:00Z",
                    "startAt": "2099-01-01T00:00:00Z"}}}}]

        def bucket(found):
            return {"__typename": "SellerListings", "listings": found,
                    "pagination": {"totalPages": 1, "totalElements": len(found)}}
        return _ok({"sellerListingSearch": {
            "activeListings": bucket(rows), "scheduledListings": bucket([]),
            "endedListings": bucket([])}})

    # -- what was sent
    def creates(self) -> int:
        return (sum(1 for c, _ in self.trading.calls if c in TRADING_CREATES)
                + sum(1 for op, _ in self.gql if op == "createListing"))

    def writes(self) -> int:
        return (sum(1 for c, _ in self.trading.calls if c in TRADING_WRITES)
                + sum(1 for op, _ in self.gql if op in GQL_WRITES))

    def edits(self) -> int:
        return (sum(1 for c, _ in self.trading.calls
                    if c in ("ReviseFixedPriceItem", "ReviseItem"))
                + sum(1 for op, _ in self.gql if op == "updateListing"))

    def trading_creates(self) -> list[str]:
        return [b for c, b in self.trading.calls if c in TRADING_CREATES]

    def listing_api_creates(self) -> list[dict]:
        return [v["input"] for op, v in self.gql if op == "createListing"]


def _operation(query: str) -> str:
    # The field the document asks for, which is what the fake answers by.
    for name in ("createListing", "updateListing", "endListing"):
        if f"{name}(" in query:
            return name
    if "sellerListingSearch {" in query:
        return "sellerListingSearch"
    raise AssertionError(f"unrecognised document: {query[:60]}")


def _ok(data: dict):
    return httpx.Response(200, json={"data": data})


def _refusal(op, typename, code, violations):
    return {op: {"__typename": typename, "errorCode": code,
                 "errorMessage": "developer text", "warnings": [],
                 "violations": violations}}


def _violation(code, description, info=None):
    return {"violationCode": code, "violationDescription": description,
            "inputPath": ["input"], "additionalInformation": info or []}


def _set_up(which: str, ebay, monkeypatch) -> Market:
    m = Market(ebay, which)
    shadow.reset()
    route.reset()
    monkeypatch.setattr(ebay_trading, "_call", m.trading_call)
    monkeypatch.setattr(api.httpx, "post", m.graphql)
    monkeypatch.setattr(config, "EBAY_GRAPHQL_URL", GQL)
    monkeypatch.setattr(config, "EBAY_MARKETPLACE_ID", "EBAY_US")
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW", frozenset())
    if which == "listing_api":
        monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES",
                            frozenset({"end", "edit", "publish"}))
        shadow.note_token(CREDS["access_token"], NEW_SCOPES)
    else:
        monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES", frozenset())
    return m


@pytest.fixture(params=["trading", "listing_api"])
def market(request, ebay, monkeypatch):
    """Each contract test, once per API."""
    yield _set_up(request.param, ebay, monkeypatch)
    shadow.reset()
    route.reset()


@pytest.fixture()
def new_api(ebay, monkeypatch):
    """The tests about the Listing API's switch alone."""
    yield _set_up("listing_api", ebay, monkeypatch)
    shadow.reset()
    route.reset()


def _check(market):
    return market.trading.client.post(f"/api/listings/{SID}/reconcile")


def _record(market) -> dict:
    return market.trading.db.get_listing(SID)


# --- a publish that lands ----------------------------------------------------------------

def test_a_publish_eBay_answers_is_one_listing(market):
    market.add = "ok"
    body = _publish(market.trading).json()
    assert body.get("published") is True
    assert market.creates() == 1
    assert _record(market)["listing"]["ebay_listing_id"] == ITEM
    if market.which == "listing_api":
        assert market.trading_creates() == []
        assert route.health()["counts"]["publish"]["listing_api"] == 1


# --- no blind republish ---------------------------------------------------------------

def test_a_lost_publish_is_not_sent_again_while_eBay_cant_say(market):
    market.add, market.lookup = "lost", "error"
    body = _publish(market.trading).json()
    assert body["outcome_unknown"] is True and body["state"] == "unknown"
    assert _ebay_state(market.trading)["attempt_state"] == "unknown"

    again = _publish(market.trading).json()

    assert again["outcome_unknown"] is True
    assert market.creates() == 1, "a create was sent again while eBay could not say"


def test_a_lost_publish_eBay_made_is_found_at_once(market):
    market.add, market.lookup = "lost", "found"
    body = _publish(market.trading).json()
    assert body.get("published") is True
    assert _record(market)["listing"]["ebay_listing_id"] == ITEM
    assert market.creates() == 1


# --- made, without eBay saying which listing --------------------------------------------
#
# eBay answered the create with success and no item id. That used to be a
# refusal on Trading: the attempt was settled failed and the next publish
# sent a second create. It is an unknown outcome on both APIs now.

def test_a_publish_eBay_made_without_naming_it_is_not_sent_again(market):
    market.add, market.lookup = "unnamed", "error"
    body = _publish(market.trading).json()
    assert body["outcome_unknown"] is True and body["state"] == "unknown"
    assert body["message"] == ebay_trading._UNNAMED_MESSAGE
    assert _ebay_state(market.trading)["attempt_state"] == "unknown"

    again = _publish(market.trading).json()

    assert again["outcome_unknown"] is True
    assert market.creates() == 1, "a listing eBay made was sent a second time"


def test_a_publish_eBay_made_without_naming_it_is_found_at_once(market):
    market.add, market.lookup = "unnamed", "found"
    body = _publish(market.trading).json()
    assert body.get("published") is True
    assert _record(market)["listing"]["ebay_listing_id"] == ITEM
    assert market.creates() == 1


def test_check_again_adopts_a_publish_eBay_made_without_naming_it(market):
    market.add, market.lookup = "unnamed", "error"
    _publish(market.trading)
    market.lookup = "found"
    writes = market.writes()

    body = _check(market).json()

    assert body["state"] == "confirmed" and body["listing_id"] == ITEM
    assert market.writes() == writes, "a check sent something to eBay"


# --- Check again -----------------------------------------------------------------------

def test_check_again_adopts_a_lost_publish_and_sends_nothing(market):
    market.add, market.lookup = "lost", "error"
    _publish(market.trading)
    market.lookup = "found"
    writes = market.writes()

    body = _check(market).json()

    assert body["state"] == "confirmed" and body["listing_id"] == ITEM
    assert market.writes() == writes, "a check sent something to eBay"
    assert market.trading.db.open_publish_attempt(SID, "ebay") is None
    _publish(market.trading)
    assert market.creates() == 1, "a found listing was created a second time"


def test_an_absence_is_believed_only_past_the_window(market, monkeypatch):
    market.add, market.lookup = "lost", "error"
    _publish(market.trading)
    market.lookup = "absent"

    early = _check(market).json()
    assert early["state"] == "unknown" and early["lookup"] == "early"

    monkeypatch.setattr(publish_attempts, "SETTLE_WINDOW_S", 0)
    settled = _check(market).json()
    assert settled["state"] == "failed"
    assert market.creates() == 1, "the check itself sent a create"

    market.add = "ok"
    assert _publish(market.trading).json().get("published") is True
    assert market.creates() == 2


# --- adopting a duplicate --------------------------------------------------------------

def test_already_listed_adopts_the_listing_eBay_names(market):
    market.add = "duplicate"
    body = _publish(market.trading).json()
    assert body.get("published") is True
    assert _record(market)["listing"]["ebay_listing_id"] == ITEM
    assert market.creates() == 1
    if market.which == "listing_api":
        assert market.trading_creates() == [], "a duplicate went to Trading"


def test_already_listed_without_a_name_is_looked_up_not_sent_again(market):
    market.add, market.lookup = "duplicate-unnamed", "found"
    body = _publish(market.trading).json()
    assert body.get("published") is True
    assert _record(market)["listing"]["ebay_listing_id"] == ITEM
    assert market.creates() == 1


def test_already_listed_that_cant_be_found_is_a_refusal_not_a_retry(market):
    market.add, market.lookup = "duplicate-unnamed", "absent"
    body = _publish(market.trading).json()
    assert body.get("published") is not True
    assert "duplicate" in json.dumps(body).lower()
    assert market.creates() == 1


# --- an edit under a new key --------------------------------------------------------

def test_an_edit_after_the_create_landed_is_sent_as_an_edit(market):
    market.add = "ok"
    first = _publish(market.trading, idempotency_key="pk-create")
    assert first.json().get("published") is True

    replayed = _publish(market.trading, idempotency_key="pk-create")
    assert replayed.headers.get("Idempotent-Replayed") == "true"
    assert market.edits() == 0

    edited = market.trading.client.post("/api/publish", json={
        "session_id": SID, "listing": _listing(price=52.0), "mode": "live",
        "idempotency_key": "pk-edit"})

    assert edited.status_code == 200, edited.text
    assert edited.headers.get("Idempotent-Replayed") is None
    assert market.creates() == 1
    assert market.edits() == 1


# --- the Listing API only ----------------------------------------------------------

def test_a_create_the_listing_api_refused_goes_to_trading_under_the_same_key(new_api):
    new_api.add = "refused"
    new_api.trading.add = "ok"

    body = _publish(new_api.trading).json()

    assert body.get("published") is True
    (sent,) = new_api.listing_api_creates()
    (trading_body,) = new_api.trading_creates()
    assert f"<SKU>{sent['sku']}</SKU>" in trading_body
    counts = route.health()["counts"]["publish"]
    assert counts["fallback"] == 1 and counts["listing_api"] == 0


def test_a_lost_create_is_never_sent_to_trading(new_api):
    new_api.add, new_api.lookup = "lost", "error"
    _publish(new_api.trading)
    assert new_api.trading_creates() == []
    assert route.health()["counts"]["publish"]["unknown"] == 1


def test_an_absence_the_listing_api_cant_confirm_keeps_the_publish_unsent(
        new_api, monkeypatch):
    # Trading (blind) says absent; the Listing API can't be read. Believing
    # Trading would send a second create for a listing that may be live.
    new_api.add, new_api.lookup = "lost", "error"
    _publish(new_api.trading)
    monkeypatch.setattr(publish_attempts, "SETTLE_WINDOW_S", 0)

    body = _check(new_api).json()

    assert body["state"] == "unknown" and body["lookup"] == "error"
    assert new_api.trading.db.open_publish_attempt(SID, "ebay") is not None
    new_api.add = "ok"
    _publish(new_api.trading)
    assert new_api.creates() == 1
    assert route.health()["lookups"]["held"] >= 1


def test_a_create_lost_with_the_switch_on_is_found_after_it_is_turned_off(
        new_api, monkeypatch):
    # Turning the switch back must not strand a create made while it was on:
    # the lookups ask the Listing API for as long as the connection can.
    new_api.add, new_api.lookup = "lost", "error"
    _publish(new_api.trading)
    monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES", frozenset())
    new_api.lookup = "found"

    body = _check(new_api).json()

    assert body["state"] == "confirmed" and body["listing_id"] == ITEM
    assert route.health()["lookups"]["found_only_there"] == 1
    assert new_api.creates() == 1


def test_a_seller_who_hasnt_reconnected_publishes_on_trading(new_api):
    shadow.reset()  # this connection asked for none of the new scopes
    shadow.note_token(CREDS["access_token"], None)
    new_api.trading.add = "ok"

    assert _publish(new_api.trading).json().get("published") is True
    assert len(new_api.trading_creates()) == 1
    assert new_api.listing_api_creates() == []
    assert not [op for op, _ in new_api.gql if op == "sellerListingSearch"]
