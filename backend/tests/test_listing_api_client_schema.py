"""Every request the Listing API client can send is valid by eBay's schema.

The client (services/ebay_listing_api.py) has never sent a request to eBay.
What it can be held to without one is eBay's published schema, cut down in
tests/data/ebay_listing_api.graphqls (its header says from where and how).
These tests check, for every operation:

  * the document validates: every field and fragment exists where it is
    selected, and every argument is the type eBay declares;
  * the variables the client builds coerce to eBay's input types: no unknown
    field, nothing required missing, every enum value one eBay defines;
  * eBay's own scalars hold the values: graphql-core takes a custom scalar
    on trust, so their documented formats are checked here;
  * an answer shaped exactly as the schema shapes it, produced by running
    the client's own document against the schema, reads back as the client
    expects;
  * the scopes the client says it needs are the ones eBay puts on the
    operations.

graphql-core is a test-only dependency, installed in CI's smoke job.
"""
from __future__ import annotations

import datetime as dt
import json
import re
from pathlib import Path

import httpx
import pytest

graphql = pytest.importorskip("graphql")

from graphql import (GraphQLEnumType, GraphQLInputObjectType,  # noqa: E402
                     GraphQLList, GraphQLNonNull, GraphQLScalarType,
                     build_schema, graphql_sync, parse, validate)
from graphql.execution.values import get_variable_values  # noqa: E402
from graphql.language import OperationDefinitionNode  # noqa: E402

from backend import config  # noqa: E402
from backend.models import (ConditionDescriptor, ItemSpecific,  # noqa: E402
                            Listing, ListingVideo)
from backend.services import ebay_listing_api as api  # noqa: E402
from backend.services import ebay_trading as trading  # noqa: E402

SDL = (Path(__file__).parent / "data" / "ebay_listing_api.graphqls").read_text()
SCHEMA = build_schema(SDL)
KEY = "qf-schema-1"
URLS = ["https://app.example.test/media/s/optimized/a.jpg"]


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    def refuse(*_a, **_k):
        raise AssertionError("a test reached for the network")
    monkeypatch.setattr(api.httpx, "post", refuse)
    monkeypatch.setattr(config, "EBAY_GRAPHQL_URL", "https://graphql.example.test/g")
    monkeypatch.setattr(config, "EBAY_MARKETPLACE_ID", "EBAY_US")


# --- documents ----------------------------------------------------------------------

# The root each document calls: the writes are mutations, the reads queries.
ROOT_OF = {
    "CreateListing": ("mutation", "createListing"),
    "UpdateListing": ("mutation", "updateListing"),
    "EndListing": ("mutation", "endListing"),
    "FindListingsBySku": ("query", "sellerListingSearch"),
    "ActiveListingIds": ("query", "sellerListingSearch"),
    "EndedListings": ("query", "sellerListingSearch"),
    "SellerListing": ("query", "sellerListings"),
    "SellerOrders": ("query", "orders"),
    "SellerOffers": ("query", "sellerNegotiationHistory"),
}


def test_every_document_is_accounted_for():
    assert set(api.OPERATIONS) == set(ROOT_OF)


@pytest.mark.parametrize("name", sorted(api.OPERATIONS))
def test_the_document_is_valid_against_ebays_schema(name):
    errors = validate(SCHEMA, parse(api.OPERATIONS[name]))
    assert errors == [], [e.message for e in errors]


@pytest.mark.parametrize("name", sorted(api.OPERATIONS))
def test_each_document_is_one_named_operation_calling_its_root(name):
    doc = parse(api.OPERATIONS[name])
    ops = [d for d in doc.definitions if isinstance(d, OperationDefinitionNode)]
    assert len(ops) == 1 and ops[0].name is not None
    assert api._operation_name(api.OPERATIONS[name]) == ops[0].name.value == name
    kind, root = ROOT_OF[name]
    assert ops[0].operation.value == kind
    fields = [s.name.value for s in ops[0].selection_set.selections]
    assert fields == [root]


# --- variables ----------------------------------------------------------------------

def _coerce(document: str, variables: dict) -> dict:
    op = next(d for d in parse(document).definitions
              if isinstance(d, OperationDefinitionNode))
    result = get_variable_values(SCHEMA, op.variable_definitions, variables)
    assert not isinstance(result, list), [e.message for e in result]
    return result


_HEX32 = re.compile(r"[0-9a-fA-F]{32}")
_DECIMAL = re.compile(r"-?\d+(\.\d+)?")


def _scalar_ok(name: str, value) -> bool:
    """eBay's documented formats for its own scalars."""
    if name == "Decimal":
        return isinstance(value, str) and bool(_DECIMAL.fullmatch(value))
    if name == "IdempotencyKey":
        # "32 characters long, contain only hexadecimal characters".
        return isinstance(value, str) and bool(_HEX32.fullmatch(value))
    if name == "HttpsUrl":
        return isinstance(value, str) and value.startswith("https://")
    if name == "CountryAlpha2Code":
        return isinstance(value, str) and bool(re.fullmatch(r"[A-Z]{2}", value))
    if name == "DateTime":
        return isinstance(value, str) and "T" in value
    return True


def _walk(t, value, path, out):
    """Every custom-scalar value in `value`, typed by `t`."""
    if value is None:
        return
    if isinstance(t, GraphQLNonNull):
        _walk(t.of_type, value, path, out)
    elif isinstance(t, GraphQLList):
        for i, v in enumerate(value):
            _walk(t.of_type, v, f"{path}[{i}]", out)
    elif isinstance(t, GraphQLInputObjectType):
        for k, v in value.items():
            _walk(t.fields[k].type, v, f"{path}.{k}", out)
    elif isinstance(t, GraphQLScalarType) and t.name not in (
            "String", "Int", "Float", "Boolean", "ID"):
        out.append((t.name, value, path))
    elif isinstance(t, GraphQLEnumType):
        pass


def _scalars(document: str, variables: dict) -> list:
    op = next(d for d in parse(document).definitions
              if isinstance(d, OperationDefinitionNode))
    found = []
    for vd in op.variable_definitions:
        name = vd.variable.name.value
        t = graphql.utilities.type_from_ast(SCHEMA, vd.type)
        _walk(t, variables.get(name), name, found)
    return found


def _check(document: str, variables: dict):
    _coerce(document, variables)
    bad = [(n, v, p) for n, v, p in _scalars(document, variables)
           if not _scalar_ok(n, v)]
    assert bad == []


def _listing(**kw) -> Listing:
    base = dict(
        title="A brass lamp", subtitle="Mid-century, rewired",
        description="A good lamp.\n\nWorks.", price=50.0, quantity=2,
        listing_format="FIXED_PRICE", condition="USED_EXCELLENT",
        condition_description="Light patina.", category_id="112581",
        store_category_id="7", brand="Stiffel",
        item_specifics=[ItemSpecific(name="Material", value="Brass"),
                        ItemSpecific(name="Features", value="Dimmable"),
                        ItemSpecific(name="Features", value="3-Way")],
        condition_descriptors=[ConditionDescriptor(id="27501", values=["275010"]),
                               ConditionDescriptor(id="27503", text="CERT-42")],
        videos=[ListingVideo(ebay_video_id="vid-1", status="LIVE")],
        package_weight_lb=2.0, package_weight_oz=3.4, package_length_in=10.0,
        package_width_in=8.0, package_height_in=4.0,
        fulfillment_policy_id="F1")
    base.update(kw)
    return Listing(**base)


POLICIES = {"fulfillment_policy_id": "F1", "payment_policy_id": "P1",
            "return_policy_id": "R1"}
TERMS = {"auto_accept_pct": 90, "auto_decline_pct": 60}

CREATES = {
    "fixed price, everything": dict(listing=_listing(), best_offer=True),
    "auction": dict(listing=_listing(listing_format="AUCTION",
                                     auction_start_price=9.99,
                                     auction_duration="DAYS_3")),
    "auction with buy it now": dict(listing=_listing(listing_format="AUCTION_BIN",
                                                     auction_start_price=5.0)),
    "bare": dict(listing=Listing(title="X", price=1.0, category_id="1")),
}


@pytest.mark.parametrize("case", sorted(CREATES))
@pytest.mark.parametrize("validate_only", [False, True])
def test_a_create_coerces_to_createlistinginput(case, validate_only):
    c = CREATES[case]
    variables = {"input": api.build_create_input(
        c["listing"], URLS, POLICIES, "97201", KEY,
        best_offer=c.get("best_offer", False), best_offer_terms=TERMS,
        validate=validate_only)}
    _check(api.CREATE_LISTING, variables)


@pytest.mark.parametrize("field", sorted(trading.REVISABLE_FIELDS))
def test_an_edit_of_each_field_coerces_to_updatelistinginput(field):
    variables = {"input": api.build_update_input(
        _listing().mark_dirty(field), "123456789012", URLS)}
    _check(api.UPDATE_LISTING, variables)


def test_an_edit_of_everything_at_once_coerces():
    variables = {"input": api.build_update_input(
        _listing().mark_dirty(*trading.REVISABLE_FIELDS), "123456789012", URLS)}
    _check(api.UPDATE_LISTING, variables)


@pytest.mark.parametrize("reason", sorted(api._END_REASONS))
def test_every_end_reason_is_one_ebay_defines(reason):
    assert api._END_REASONS[reason] in SCHEMA.get_type("EndListingReason").values
    _check(api.END_LISTING, {"input": {
        "listingIdentifier": {"listingId": "1"},
        "endListingReason": api._END_REASONS[reason]}})


def test_every_auction_length_is_one_ebay_defines():
    durations = SCHEMA.get_type("ListingDurationInDays").values
    assert api._AUCTION_DURATIONS <= set(durations)
    assert "GTC" in durations


def test_the_marketplace_is_one_ebay_defines():
    assert config.EBAY_MARKETPLACE_ID in SCHEMA.get_type("ListingMarketplace").values


# --- answers, produced by the schema itself -----------------------------------------

class SchemaEbay:
    """A fake eBay that answers by RUNNING the client's document against
    eBay's schema, over the given root value. The answer has exactly the
    shape eBay's schema gives the fields the client selected, no more."""

    def __init__(self, *roots):
        self.roots = list(roots)
        self.sent: list[dict] = []

    def __call__(self, url, headers=None, content=None, timeout=None, **_):
        body = json.loads(content.decode("utf-8"))
        self.sent.append(body)
        result = graphql_sync(SCHEMA, body["query"], root_value=self.roots.pop(0),
                              variable_values=body["variables"],
                              operation_name=body["operationName"])
        assert not result.errors, [e.message for e in result.errors]
        return httpx.Response(200, json={"data": result.data})


def _schema_fake(monkeypatch, *roots) -> SchemaEbay:
    fake = SchemaEbay(*roots)
    monkeypatch.setattr(api.httpx, "post", fake)
    return fake


def _seller_listing(listing_id, category="112581"):
    return {"listingId": listing_id, "sku": KEY,
            "sellerProduct": {"categories": {"primaryCategory": {
                "categoryId": category, "id": category, "name": "Lamps",
                "level": 3, "leafCategory": True, "ancestors": [],
                "children": []}}}}


def test_a_created_listing_reads_back(monkeypatch):
    _schema_fake(monkeypatch, {"createListing": {
        "__typename": "CreateListingSuccess",
        "listing": _seller_listing("223344556677"), "warnings": []}})
    out = api.create_listing("t", _listing(), URLS, POLICIES, "97201", KEY)
    assert out["listing_id"] == "223344556677"


def test_a_sku_in_use_refusal_reads_back(monkeypatch):
    _schema_fake(monkeypatch, {"createListing": {
        "__typename": "CreateListingValidationError",
        "errorCode": "LSTNG_CREATE_VALIDATION_ERROR", "errorMessage": "x",
        "violations": [{"__typename": "StandardListingValidationRuleViolation",
                        "violationCode": "LSTNG_SKU_IN_USE",
                        "violationDescription": "SKU in use",
                        "inputPath": ["input", "sku"],
                        "additionalInformation": [
                            {"name": "listingId", "value": "998877665544"}]}],
        "warnings": []}})
    with pytest.raises(trading.AlreadyListedError) as err:
        api.create_listing("t", _listing(), URLS, POLICIES, "97201", KEY)
    assert err.value.item_id == "998877665544"


def test_a_dry_run_reads_back(monkeypatch):
    _schema_fake(monkeypatch, {"createListing": {
        "__typename": "CreateListingValidationSuccess",
        "listing": _seller_listing("0"), "warnings": [
            {"__typename": "StandardListingWarning", "warningCode": "W",
             "warningMessage": "fyi"}]}})
    assert api.verify_listing("t", _listing(), URLS, POLICIES, "97201") is None


def test_an_edit_reads_back(monkeypatch):
    _schema_fake(monkeypatch, {"updateListing": {
        "__typename": "UpdateListingSuccess",
        "listing": _seller_listing("555", category="31"), "warnings": []}})
    out = api.revise_listing("t", "555", _listing().mark_dirty("price", "title"))
    assert out == {"ok": True, "listing_id": "555", "category_id": "31"}


def test_an_end_reads_back(monkeypatch):
    _schema_fake(monkeypatch, {"endListing": {
        "__typename": "EndListingSuccess", "listing": _seller_listing("555"),
        "warnings": []}})
    assert api.end_listing("t", "555") == {"ended": True, "listing_id": "555"}


def _found(listing_id, created):
    return {"__typename": "SellerListings", "pagination": {
        "totalPages": 1, "totalElements": 1},
        "listings": [{"listingId": listing_id, "listing": {
            "__typename": "SingleSkuListing", "listingId": listing_id,
            "items": [{"itemId": listing_id, "sku": KEY, "userNotes": []}],
            "listingTerms": {"lifecycleTerms": {
                "createdAt": created, "startAt": created,
                "listingStatus": "ENDED"}}}}]}


def _empty():
    return {"__typename": "SellerListings", "listings": [],
            "pagination": {"totalPages": 0, "totalElements": 0}}


def test_a_lookup_reads_back(monkeypatch):
    fake = _schema_fake(monkeypatch, {"sellerListingSearch": {
        "activeListings": _empty(), "scheduledListings": _empty(),
        "endedListings": _found("444", "2026-12-01T12:00:05.000Z")}})
    since = dt.datetime(2026, 12, 1, 12, 0, tzinfo=dt.timezone.utc)
    assert api.find_by_sku("t", KEY, since=since) == ("found", "444")
    _check(api.FIND_BY_SKU, fake.sent[0]["variables"])


# --- scopes -------------------------------------------------------------------------

def _scopes(type_name: str, field: str) -> set[str]:
    node = SCHEMA.get_type(type_name).fields[field].ast_node
    for d in node.directives:
        if d.name.value == "authorize":
            arg = next(a for a in d.arguments if a.name.value == "scopes")
            return {v.value for v in arg.value.values}
    return set()


@pytest.mark.parametrize("root", ["createListing", "updateListing", "endListing"])
def test_every_write_takes_the_listing_scope(root):
    assert api.LISTING_SCOPE in _scopes("Mutation", root)


def test_the_lookup_takes_either_listing_scope():
    assert _scopes("Query", "sellerListingSearch") == {
        api.LISTING_SCOPE, api.LISTING_READ_SCOPE}


# --- the reads (PB-13 step 3) -------------------------------------------------------

def _money(value, currency="USD"):
    return {"original": {"value": value, "currency": currency}}


def _single(listing_id="111", **over):
    """A single-SKU listing with every field the client selects."""
    out = {
        "__typename": "SingleSkuListing", "listingId": listing_id,
        "items": [{"itemId": "9001", "sku": KEY, "userNotes": [], "itemTerms": {
            "availability": {"quantityAvailable": 2, "quantitySold": 1},
            "pricingTerms": {"fixedPrice": _money("25.00"),
                             "auctionPrice": None}}}],
        "listingTerms": {
            "listingFormat": "FIXED_PRICE",
            "lifecycleTerms": {"createdAt": "2026-12-01T10:00:00.000Z",
                               "startAt": "2026-12-01T10:00:00.000Z",
                               "listingStatus": "ACTIVE"},
            "visualEnhancements": {"subtitle": "Signed"},
            "fulfillmentTerms": {"__typename": "BusinessPolicy",
                                 "businessPolicyId": "F1"},
            "listingFulfillmentTerms": {"packageSpecifications": {
                "packageWeight": {"majorUnit": 2, "minorUnit": 3, "unit": "POUND"},
                "packageDimensions": {"length": 12.0, "width": 9.0,
                                      "height": 4.0, "unit": "INCH"}}}},
        "sellerProduct": {
            "title": "Brass lamp", "description": "<p>Works.</p>",
            "aspects": [{"name": "Brand", "values": ["Stiffel"]},
                        {"name": "Color", "values": ["Gold", "Brass"]}],
            "categories": {
                "primaryCategory": {"categoryId": "112581", "id": "112581",
                                    "name": "Lamps", "level": 3,
                                    "leafCategory": True, "ancestors": [],
                                    "children": []},
                "storePrimaryCategory": {"id": "77"}},
            "itemCondition": {
                "itemConditionId": "3000", "displayName": "Used",
                "descriptors": [], "conditionDescription": "Light wear",
                "category": {"categoryId": "112581", "id": "112581",
                             "name": "Lamps", "level": 3, "leafCategory": True,
                             "ancestors": [], "children": []},
                "conditionDescriptors": []},
            "images": [{"ebayImageUrl": "https://i.ebayimg.com/b.jpg", "order": 2},
                       {"ebayImageUrl": "https://i.ebayimg.com/a.jpg", "order": 1}],
            "videos": []}}
    out.update(over)
    return out


def test_one_listing_reads_back(monkeypatch):
    fake = _schema_fake(monkeypatch, {"sellerListings": {
        "__typename": "ListingsSuccess", "listings": [{
            "__typename": "ListingSuccess", "listingId": "111",
            "listing": _single()}]}})
    out = api.get_listing("t", "111")
    _check(api.SELLER_LISTING, fake.sent[0]["variables"])
    assert fake.sent[0]["variables"] == {"input": {"listings": [{"listingId": "111"}]}}
    assert out["title"] == "Brass lamp" and out["subtitle"] == "Signed"
    assert out["price"] == 25.0 and out["currency"] == "USD"
    assert out["quantity"] == 2 and out["sold_quantity"] == 1
    assert out["listing_format"] == "FIXED_PRICE"
    assert out["category_id"] == "112581" and out["store_category_id"] == "77"
    assert out["condition"] == trading._CONDITION_BY_ID["3000"]
    assert out["brand"] == "Stiffel"
    assert {"name": "Color", "value": "Brass"} in out["item_specifics"]
    assert out["image_urls"] == ["https://i.ebayimg.com/a.jpg",
                                 "https://i.ebayimg.com/b.jpg"]
    assert (out["package_weight_lb"], out["package_weight_oz"]) == (2.0, 3.0)
    assert out["package_length_in"] == 12.0
    assert out["sku"] == KEY and out["has_variations"] is False
    assert out[trading.ITEM_STATE_KEY] == "published"


def test_the_listing_document_names_every_field_the_dict_carries():
    """The dict the Listing API read builds has every key the Trading read's
    has, so the comparison has a value for each."""
    keys = set(api.listing_to_dict(_single()))
    root = trading.ET.fromstring(
        "<Item><ItemID>1</ItemID><ListingType>FixedPriceItem</ListingType>"
        "<SellingStatus><ListingStatus>Active</ListingStatus></SellingStatus>"
        "</Item>")
    assert keys == set(trading._item_to_listing(root))


def test_a_variation_listing_reads_back(monkeypatch):
    listing = _single("222", __typename="VariationListing", sku="parent-sku")
    listing["items"].append({**listing["items"][0], "itemId": "9002", "sku": "child-b"})
    _schema_fake(monkeypatch, {"sellerListings": {
        "__typename": "ListingsSuccess", "listings": [{
            "__typename": "ListingSuccess", "listingId": "222",
            "listing": listing}]}})
    out = api.get_listing("t", "222")
    assert out["has_variations"] is True and out["sku"] == "parent-sku"
    assert out["quantity"] == 4 and out["sold_quantity"] == 2


def test_an_ended_listing_status_reads_back(monkeypatch):
    listing = _single("333")
    listing["listingTerms"]["lifecycleTerms"]["listingStatus"] = "ENDED"
    _schema_fake(monkeypatch, {"sellerListings": {
        "__typename": "ListingsSuccess", "listings": [{
            "__typename": "ListingSuccess", "listingId": "333",
            "listing": listing}]}})
    assert api.listing_status("t", "333") == ("sold", 1, 0)


def _ids_page(ids, cursor=None, ended=False):
    rows = []
    for i, sold in ids:
        row = {"listingId": i}
        if ended:
            row["listing"] = {"__typename": "SingleSkuListing", "listingId": i,
                              "items": [{"itemId": i, "userNotes": [], "itemTerms": {
                                  "availability": {"quantitySold": sold}}}]}
        rows.append(row)
    return {"__typename": "SellerListings", "listings": rows,
            "pagination": {"nextCursor": cursor, "totalPages": 2,
                           "totalElements": len(rows)}}


def test_the_active_list_reads_back_across_pages(monkeypatch):
    fake = _schema_fake(
        monkeypatch,
        {"sellerListingSearch": {"activeListings": _ids_page([("1", 0), ("2", 0)], "2")}},
        {"sellerListingSearch": {"activeListings": _ids_page([("3", 0)])}})
    assert api.active_listing_ids("t") == ["1", "2", "3"]
    for body in fake.sent:
        _check(api.ACTIVE_LISTING_IDS, body["variables"])
    assert fake.sent[0]["variables"]["active"]["pagination"] == {"maxPageSize": 200}
    assert fake.sent[1]["variables"]["active"]["pagination"] == {
        "pageCursor": "2", "pageIndex": 1}


def test_the_unsold_list_keeps_only_what_sold_nothing(monkeypatch):
    fake = _schema_fake(monkeypatch, {"sellerListingSearch": {
        "endedListings": _ids_page([("4", 0), ("5", 2), ("6", 0)], ended=True)}})
    assert api.unsold_listing_ids("t") == ["4", "6"]
    _check(api.ENDED_LISTINGS, fake.sent[0]["variables"])


def _order(listing_id, qty, subtotal, at):
    return {"orderId": f"o-{listing_id}-{at[-6:-4]}", "orderLineItems": [{
        "createdAt": at,
        "lineItem": {"__typename": "ContractListingItem", "quantity": qty,
                     "item": {"itemId": "x", "userNotes": [],
                              "itemIdRestReference": f"v1|{listing_id}|0"}},
        "lineItemTotals": {"subtotal": _money(subtotal)}}]}


def test_sales_read_back_from_the_seller_orders(monkeypatch):
    fake = _schema_fake(
        monkeypatch,
        {"orders": {"sellerOrders": {"orders": [
            _order("700", 2, "50.00", "2026-12-10T10:00:00.000Z")],
            "pagination": {"nextCursor": "c2"}}}},
        {"orders": {"sellerOrders": {"orders": [
            _order("700", 1, "30.00", "2026-12-12T10:00:00.000Z"),
            _order("701", 1, "76.50", "2026-12-11T10:00:00.000Z")],
            "pagination": {"nextCursor": None}}}})
    out = api.sold_sales("t")
    for body in fake.sent:
        _check(api.SELLER_ORDERS, body["variables"])
    assert out["700"] == {"price": 30.0, "currency": "USD", "quantity": 3,
                          "sold_at": "2026-12-12T10:00:00Z"}
    assert out["701"]["price"] == 76.5
    assert fake.sent[1]["variables"] == {"input": {"ordersPage": {
        "maxPageSize": 100, "pageCursor": "c2"}}}


def _negotiation(status, role, price, expires):
    return {"latestOffer": {"status": status, "offerCreatorRole": role,
                            "expiresAt": expires, "offerPrice": _money(price)}}


def test_pending_offers_read_back(monkeypatch):
    fake = _schema_fake(monkeypatch, {"sellerNegotiationHistory": {
        "__typename": "SellerNegotiationHistorySuccess",
        "itemNegotiations": [
            {"item": {"itemId": "a", "userNotes": [],
                      "itemIdRestReference": "v1|800|0"},
             "negotiations": [
                 _negotiation("PENDING", "BUYER", "40.00", "2026-12-23T10:00:00Z"),
                 _negotiation("PENDING", "BUYER", "45.00", "2026-12-22T10:00:00Z"),
                 _negotiation("PENDING", "SELLER", "60.00", "2026-12-21T10:00:00Z"),
                 _negotiation("DECLINED", "BUYER", "99.00", "2026-12-21T10:00:00Z")]},
            {"item": {"itemId": "b", "userNotes": [],
                      "itemIdRestReference": "v1|801|0"},
             "negotiations": [
                 _negotiation("EXPIRED", "BUYER", "10.00", "2026-12-20T10:00:00Z")]}],
        "pagination": {"nextCursor": None}}})
    status: dict = {}
    out = api.all_pending_offers("t", status=status)
    _check(api.SELLER_OFFERS, fake.sent[0]["variables"])
    assert out == {"800": {"count": 2, "top": 45.0, "currency": "USD",
                           "expires_at": "2026-12-22T10:00:00Z"}}
    assert status == {"answered": True, "complete": True}


READ_ROOTS = {"find": "sellerListingSearch", "listing": "sellerListings",
              "active": "sellerListingSearch", "unsold": "sellerListingSearch",
              "sold": "orders", "offers": "sellerNegotiationHistory"}


@pytest.mark.parametrize("read", sorted(READ_ROOTS))
def test_each_read_asks_for_scopes_ebay_puts_on_its_root(read):
    ebay = _scopes("Query", READ_ROOTS[read])
    assert api.READ_SCOPES[read] and api.READ_SCOPES[read] <= ebay


def test_the_check_asks_for_the_scope_ebay_puts_on_createListing():
    """The pre-publish check (PB-13 step 4) is a createListing, so its token
    needs the write scope even though nothing is created."""
    assert api.CHECK_SCOPES and api.CHECK_SCOPES <= _scopes("Mutation", "createListing")
    assert api.CHECK_SCOPES & set(config.EBAY_LISTING_API_SCOPE_LIST)


def test_every_read_has_a_scope_the_connect_flow_can_ask_for():
    asked = set(config.EBAY_LISTING_API_SCOPE_LIST)
    for read, scopes in api.READ_SCOPES.items():
        assert scopes & asked, read
    assert api.STORES_SCOPE in asked
