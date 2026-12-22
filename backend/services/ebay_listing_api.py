"""eBay Listing API (GraphQL): publish, check, edit, end and find a listing.

eBay is retiring the Trading API by June 30, 2027 (audit PB-13, and the plan
in MOBILE_RELEASE_AUDIT.md, "Plan: moving off eBay's Trading API"). This is
the replacement for the Trading calls the publish path makes:

  AddItem, AddFixedPriceItem       -> createListing
  VerifyAddItem, VerifyAdd...      -> createListing, options.operationMode VALIDATE
  ReviseItem, ReviseFixedPriceItem -> updateListing
  EndItem                          -> endListing
  GetItem by SKU, the PB-03 walk   -> sellerListingSearch, skus filter

**Not wired in.** Nothing calls this module yet. Every call site still goes
through services/ebay_trading, and the per-operation switch that moves them
is the next step of the plan. Every request shape here is checked against
eBay's published schema in the tests (tests/fixtures/ebay_listing_api
.graphqls); none has been sent to eBay.

**The same contract as ebay_trading.** Same function names and arguments,
the same return dicts, and the same errors (TradingError, UnknownOutcome,
Unreachable, RateLimited, AlreadyListedError, imported from there), so a
call site can move by changing which module it calls. In particular:

  * A write whose answer never arrived is UnknownOutcome, never a failure.
    The publish ledger (services/publish_attempts) then asks eBay before
    anything is sent again.
  * createListing requires an `idempotencyKey`: "32 characters long, contain
    only hexadecimal characters (0-9 and A-F), and be unique for the seller
    across all eBay marketplaces". That is ebay_trading._uuid_form of the
    listing's key, the UUID the Trading create already sends, so a resend of
    the same publish carries the same key on either API.
  * The listing's key also goes on as its SKU, for auctions and fixed price
    alike. With inventoryTrackingBySku at its default (true), "The SKU must
    be unique across active listings", so eBay refuses a second create of
    the same listing, and sellerListingSearch finds the first one by it.

**Scopes.** Every operation here needs a scope the app's connect flow does
not ask for yet (LISTING_SCOPE, LISTING_READ_SCOPE). A token refresh keeps
the scopes the seller first granted, so a seller has to reconnect eBay once
before this module can work for them. The scopes go into
config.EBAY_OAUTH_SCOPES only after the owner has added them to the keyset:
asking for a scope the keyset lacks fails the whole consent screen.

**GraphQL errors arrive in an HTTP 200.** The operation's result is a typed
union (CreateListingSuccess, CreateListingValidationError, ...), read by
__typename and violation code, never by message text. eBay's messages are
"intended for developers and should not be displayed directly to end
users", so the seller-facing headline is the violation's own description.
"""
from __future__ import annotations

import datetime as _dt
import json
import logging
import math
import uuid
from typing import Any, Optional
from urllib.parse import urlparse

import httpx

from .. import config
from ..config import log
from ..models import SUBTITLE_MAX_CHARS, TITLE_MAX_CHARS, Listing
from . import ebay_trading as trading
from .ebay import NEVER_SENT, is_scope_error
from .ebay_trading import (AlreadyListedError, RateLimited, TradingError,
                           UnknownOutcome, Unreachable)

# The scopes eBay's schema puts on these operations (@authorize). The writes
# take sell.listing only; the two reads take either.
LISTING_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.listing"
LISTING_READ_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.listing.read"

_TIMEOUT = 45

# What the seller is told when eBay refuses the token for these calls. The
# usual cause, while the move is under way, is a connection made before the
# app asked for the Listing API's scopes.
_RECONNECT_MESSAGE = (
    "eBay needs a fresh connection before Thryft Shop can do this — "
    "reconnect eBay in Settings and try again.")

_NOT_CONFIGURED_MESSAGE = (
    "eBay's new listing service isn't set up for this server yet, so "
    "nothing was sent.")


# --- the operations ----------------------------------------------------------
#
# Fixed documents with every input passed as a variable: eBay supports "input
# arguments only through variables". Each selects only what this module
# reads.

_VIOLATIONS = """
      violations {
        violationCode
        violationDescription
        inputPath
        additionalInformation { name value }
      }"""
_WARNINGS = "warnings { warningCode warningMessage }"

CREATE_LISTING = """
mutation CreateListing($input: CreateListingInput!) {
  createListing(input: $input) {
    __typename
    ... on CreateListingSuccess {
      listing {
        listingId
        sku
        sellerProduct { categories { primaryCategory { categoryId } } }
      }
      %(warnings)s
    }
    ... on CreateListingValidationSuccess {
      %(warnings)s
    }
    ... on CreateListingValidationError {
      errorCode
      errorMessage%(violations)s
      %(warnings)s
    }
  }
}
""" % {"warnings": _WARNINGS, "violations": _VIOLATIONS}

UPDATE_LISTING = """
mutation UpdateListing($input: UpdateListingInput!) {
  updateListing(input: $input) {
    __typename
    ... on UpdateListingSuccess {
      listing {
        listingId
        sellerProduct { categories { primaryCategory { categoryId } } }
      }
      %(warnings)s
    }
    ... on UpdateListingValidationSuccess {
      %(warnings)s
    }
    ... on UpdateListingValidationError {
      errorCode
      errorMessage%(violations)s
      %(warnings)s
    }
  }
}
""" % {"warnings": _WARNINGS, "violations": _VIOLATIONS}

END_LISTING = """
mutation EndListing($input: EndListingInput!) {
  endListing(input: $input) {
    __typename
    ... on EndListingSuccess {
      listing { listingId }
      %(warnings)s
    }
    ... on EndListingValidationError {
      errorCode
      errorMessage%(violations)s
      %(warnings)s
    }
  }
}
""" % {"warnings": _WARNINGS, "violations": _VIOLATIONS}

_SEARCH_RESULT = """{
      __typename
      ... on SellerListings {
        listings {
          listingId
          listing {
            items { sku }
            listingTerms { lifecycleTerms { createdAt startAt listingStatus } }
          }
        }
        pagination { totalPages totalElements }
      }
      ... on SellerListingSearchInvalidInput {
        errorCode
        errorMessage
      }
    }"""

FIND_BY_SKU = """
query FindListingsBySku(
  $active: SellerActiveListingSearchInput,
  $scheduled: SellerScheduledListingSearchInput,
  $ended: SellerEndedListingSearchInput
) {
  sellerListingSearch {
    activeListings(searchInput: $active) %(r)s
    scheduledListings(searchInput: $scheduled) %(r)s
    endedListings(searchInput: $ended) %(r)s
  }
}
""" % {"r": _SEARCH_RESULT}

# Every document this module can send, by the root field it calls. The tests
# validate each against eBay's schema and read the scope eBay puts on it.
OPERATIONS = {
    "createListing": CREATE_LISTING,
    "updateListing": UPDATE_LISTING,
    "endListing": END_LISTING,
    "sellerListingSearch": FIND_BY_SKU,
}


# --- transport ---------------------------------------------------------------

def _endpoint() -> str:
    return config.EBAY_GRAPHQL_URL


def _headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        # The marketplace the request is about. createListing and
        # updateListing also carry it in the input, which is what decides
        # the listing's site; this header is eBay's request-level default.
        "X-EBAY-C-MARKETPLACE-ID": config.EBAY_MARKETPLACE_ID,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }


def _retry_after(resp: httpx.Response) -> Optional[int]:
    return trading._retry_after_seconds(resp.headers.get("Retry-After", ""))


def _graphql(token: str, operation: str, document: str, variables: dict,
             *, write: bool) -> dict:
    """POST one operation and return its `data` object.

    `write` says whether the operation can change something on eBay. It is
    the same line ebay_trading draws with _WRITE_CALLS, and for the same
    reason: an answer that went missing means "we don't know" for a write
    and only "it failed" for a read.
    """
    url = _endpoint()
    if not url:
        # Nothing has been sent, so this is a definite answer.
        raise TradingError(_NOT_CONFIGURED_MESSAGE)

    def _lost(reason: str) -> TradingError:
        if write:
            return UnknownOutcome(trading._UNKNOWN_MESSAGE, call=operation,
                                  detail=reason)
        return Unreachable(reason)

    payload = {"query": document, "variables": variables,
               "operationName": _operation_name(document)}
    try:
        resp = httpx.post(url, headers=_headers(token),
                          content=json.dumps(payload).encode("utf-8"),
                          timeout=_TIMEOUT)
    except NEVER_SENT as exc:
        raise Unreachable(f"Couldn't reach eBay: {exc}") from exc
    except Exception as exc:  # noqa: BLE001 - sent, or sent-ness unproven
        raise _lost(f"Couldn't reach eBay: {exc}") from exc
    if resp.status_code == 429:
        raise RateLimited(trading._RATE_LIMITED_MESSAGE,
                          retry_after=_retry_after(resp))
    if resp.status_code >= 500:
        raise _lost(f"eBay returned {resp.status_code} for {operation}.")
    if resp.status_code != 200:
        # Refused at the gate, before eBay acted: a definite no.
        if is_scope_error(resp):
            raise TradingError(_RECONNECT_MESSAGE,
                               code=str(resp.status_code),
                               detail=resp.text[:300])
        raise TradingError(f"eBay returned {resp.status_code} for {operation}.",
                           code=str(resp.status_code), detail=resp.text[:300])
    try:
        body = resp.json()
    except ValueError as exc:
        raise _lost(f"eBay sent an unreadable response for {operation}.") from exc
    if not isinstance(body, dict):
        raise _lost(f"eBay sent an unreadable response for {operation}.")
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    errors = [e for e in (body.get("errors") or []) if isinstance(e, dict)]
    if errors and data.get(operation) is None:
        raise _request_error(operation, errors, write)
    if errors:
        log.info("listing api: %s answered with %d error(s) beside its data: %s",
                 operation, len(errors), _errors_line(errors)[:300])
    if operation not in data:
        raise _lost(f"eBay's answer to {operation} left it out.")
    return data


def _operation_name(document: str) -> str:
    head = document.strip().split("(", 1)[0].split("{", 1)[0].split()
    return head[1] if len(head) > 1 else ""


def _errors_line(errors: list[dict]) -> str:
    return " | ".join(
        f"{e.get('message', '')} ({(e.get('extensions') or {}).get('code', '?')})"
        for e in errors)


# The words eBay's GraphQL errors use for a call limit and for a refused
# token. Matched on extensions.code and message together: eBay's code table
# for these is not in the pages read for this client, and a call limit or a
# refused token answered as a rejection sends the seller after the wrong fix.
_RATE_WORDS = ("rate limit", "too many requests", "too_many_requests",
               "call limit", "quota")
_AUTH_WORDS = ("unauthenticated", "unauthorized", "insufficient", "forbidden",
               "access_denied", "invalid token", "invalid_token", "scope")


def _request_error(operation: str, errors: list[dict], write: bool
                   ) -> TradingError:
    """The error for a response that carried errors and no result.

    An error with no `path` never reached the operation: the request was
    malformed or refused before it ran, so nothing happened. One WITH a path
    ran and failed. eBay grades those REQUEST, BUSINESS or APPLICATION;
    the first two are refusals, and APPLICATION (or no grade at all) is
    eBay failing on its side, which for a write means the outcome is unknown.
    """
    first = errors[0]
    ext = first.get("extensions") if isinstance(first.get("extensions"), dict) else {}
    code = str(ext.get("code") or "")
    category = str(ext.get("category") or "").upper()
    message = str(first.get("message") or "eBay refused the request.")
    detail = _errors_line(errors)[:600]
    hay = f"{code} {message}".lower()
    log.warning("listing api: %s failed — code=%s category=%s errors=%d %s",
                operation, code or "?", category or "?", len(errors),
                detail[:300])
    if any(w in hay for w in _RATE_WORDS):
        return RateLimited(trading._RATE_LIMITED_MESSAGE, code=code,
                           detail=detail,
                           retry_after=trading._rate_limit_wait(message))
    if any(w in hay for w in _AUTH_WORDS):
        return TradingError(_RECONNECT_MESSAGE, code=code, detail=detail)
    ran = any(e.get("path") for e in errors)
    if write and ran and category not in ("REQUEST", "BUSINESS"):
        return UnknownOutcome(trading._UNKNOWN_MESSAGE, call=operation,
                              code=code, detail=detail)
    return TradingError(message[:300], code=code, detail=detail,
                        codes=[str((e.get("extensions") or {}).get("code") or "")
                               for e in errors if isinstance(e.get("extensions"), dict)
                               and (e.get("extensions") or {}).get("code")])


def _result(data: dict, operation: str) -> dict:
    out = data.get(operation)
    if not isinstance(out, dict) or not out.get("__typename"):
        # The operation ran (no error said otherwise) and its result is
        # missing or unreadable. Unknown, not refused.
        raise UnknownOutcome(trading._UNKNOWN_MESSAGE, call=operation,
                             detail=f"eBay's answer to {operation} was unreadable.")
    return out


def _warnings(result: dict, operation: str) -> None:
    rows = [w for w in (result.get("warnings") or []) if isinstance(w, dict)]
    if rows:
        log.info("listing api: %s ok with %d warning(s): %s", operation,
                 len(rows), " | ".join(
                     f"{w.get('warningMessage', '')} ({w.get('warningCode', '?')})"
                     for w in rows)[:400])


def _validation_error(result: dict, operation: str) -> TradingError:
    """TradingError for a ...ValidationError result: eBay looked at the
    request and refused it, so this is a definite answer."""
    violations = [v for v in (result.get("violations") or [])
                  if isinstance(v, dict)]
    said = " ".join(str(v.get("violationDescription") or "").strip()
                    for v in violations).strip()
    code = str(result.get("errorCode") or "")
    codes = [code] + [str(v.get("violationCode") or "") for v in violations]
    headline = (str(violations[0].get("violationDescription") or "").strip()
                if violations else "") or "eBay refused the listing."
    extras = [str(result.get("errorMessage") or "")]
    extras += [f"{v.get('violationDescription', '')} ({v.get('violationCode', '?')}"
               f" at {'.'.join(v.get('inputPath') or []) or '?'})"
               for v in violations]
    extras += [f"{w.get('warningMessage', '')} ({w.get('warningCode', '?')})"
               for w in (result.get("warnings") or []) if isinstance(w, dict)]
    detail = " ".join(x for x in extras if x)[:600]
    # A refusal of a dry run is the answer to a question asked on purpose,
    # not a failure; the same rule as ebay_trading._failure.
    log.log(logging.INFO if operation == "validate" else logging.WARNING,
            "listing api: %s refused — code=%s violations=%d %s",
            operation, code or "?", len(violations), detail[:300])
    return TradingError(headline[:300], code=code, detail=detail, said=said,
                        codes=[c for c in codes if c])


def _violation_codes(result: dict) -> set[str]:
    return {str(v.get("violationCode") or "")
            for v in (result.get("violations") or []) if isinstance(v, dict)}


def _named_listing(result: dict) -> str:
    """A listing id eBay put in a violation's additional information, when it
    names the listing a refusal is about."""
    for v in result.get("violations") or []:
        for pair in (v.get("additionalInformation") or []) if isinstance(v, dict) else []:
            name = str((pair or {}).get("name") or "").lower().replace("_", "")
            value = str((pair or {}).get("value") or "").strip()
            if value.isdigit() and name in ("listingid", "itemid", "existinglistingid"):
                return value
    return ""


# --- what goes into a listing --------------------------------------------------

def _clean(value: Any) -> str:
    """Text without the characters eBay's Trading parser refused. JSON can
    carry them, but nothing a seller meant is lost by dropping them, and the
    two clients then send the same words."""
    return trading._xml_text(value if value is not None else "").strip()


def _money(amount: float) -> str:
    """eBay's Decimal scalar: "String-encoded decimal value"."""
    return f"{float(amount):.2f}"


def _marketplace() -> str:
    return config.EBAY_MARKETPLACE_ID or "EBAY_US"


def _country() -> str:
    return (config.EBAY_MARKETPLACE_ID or "EBAY_US")[-2:] or "US"


def _is_eps(url: str) -> bool:
    host = (urlparse(url).hostname or "").lower().rstrip(".")
    return host == "ebayimg.com" or host.endswith(".ebayimg.com")


def check_photos(image_urls: Optional[list[str]]) -> list[str]:
    """The photo links as eBay will take them, or a TradingError before
    anything is sent.

    Two rules from eBay's schema that the Trading API did not have:
    `imageUrls` is `[HttpsUrl!]`, and "Either all eBay Picture Services (EPS)
    or all self-hosted picture URLs may be used in this array, but not a
    combination of both". A listing whose unedited photos are still on eBay
    and whose edited ones are on this app's /media (services/image_import)
    is such a mix, and has to be sent all self-hosted.
    """
    urls = [str(u).strip() for u in (image_urls or []) if str(u or "").strip()][:24]
    if any(urlparse(u).scheme != "https" for u in urls):
        raise TradingError("eBay only takes photos from secure (https) links. "
                           "Nothing was sent.")
    eps = sum(1 for u in urls if _is_eps(u))
    if 0 < eps < len(urls):
        raise TradingError("eBay won't take a mix of its own photos and "
                           "uploaded ones on one listing. Nothing was sent.")
    return urls


# eBay's ListingDurationInDays values for the auction lengths the editor
# offers. The model stores the editor's spelling, which is eBay's here too.
_AUCTION_DURATIONS = {"DAYS_1", "DAYS_3", "DAYS_5", "DAYS_7", "DAYS_10"}


def _auction_duration(listing: Listing) -> str:
    chosen = str(listing.auction_duration or "").strip().upper()
    return chosen if chosen in _AUCTION_DURATIONS else "DAYS_7"


def _condition(listing: Listing, *, with_id: bool, with_descriptors: bool,
               with_description: bool) -> dict:
    out: dict = {}
    cond_id = trading._CONDITION_TO_ID.get((listing.condition or "").upper())
    if cond_id and with_id:
        out["conditionId"] = cond_id
    if with_descriptors:
        rows = []
        for d in listing.condition_descriptors or []:
            did = (d.id or "").strip()
            values = [str(v).strip() for v in d.values if str(v).strip()]
            text = (d.text or "").strip()
            if not did or not (values or text):
                # Same rule as the Trading client: an empty descriptor is a
                # malformed request, not "no grade".
                continue
            row: dict = {"name": did}
            if values:
                row["values"] = values
            if text:
                row["additionalInformation"] = _clean(text)[:30]
            rows.append(row)
        if rows:
            out["conditionDescriptors"] = rows
    if listing.condition_description and with_description:
        out["conditionDescription"] = _clean(listing.condition_description)[:1000]
    return out


def _package(listing: Listing) -> Optional[dict]:
    """packageSpecifications, or None when there is no weight.

    eBay's weight here is whole pounds and whole ounces ("Maximum value: 15"
    ounces). The Trading client sent tenths of an ounce, so the total is
    rounded UP to the next ounce: under-declaring a package is postage the
    seller pays on every sale. Dimensions are whole inches rounded up, the
    same numbers the Trading client sends (_whole_inches).
    """
    total_oz = (float(listing.package_weight_lb or 0) * 16
                + float(listing.package_weight_oz or 0))
    if total_oz <= 0:
        return None
    lb, oz = divmod(int(math.ceil(round(total_oz, 6))), 16)
    out: dict = {"measurementSystem": "ENGLISH",
                 "packageWeight": {"majorUnit": int(lb), "minorUnit": int(oz)}}
    length = trading._whole_inches(listing.package_length_in)
    width = trading._whole_inches(listing.package_width_in)
    height = trading._whole_inches(listing.package_height_in)
    if length and width and height:
        out["packageDimensions"] = {"length": float(length),
                                    "width": float(width),
                                    "height": float(height)}
    return out


def _product(listing: Listing, image_urls: Optional[list[str]],
             only: Optional[set[str]] = None) -> dict:
    """The listing's content, for createListing's or updateListing's
    `product`. `only` limits it to the named fields, as
    ebay_trading._item_fields does for a revise: every field sent is a
    field eBay overwrites."""
    def wanted(name: str) -> bool:
        return only is None or name in only

    out: dict = {}
    if listing.title and wanted("title"):
        out["title"] = _clean(listing.title)[:TITLE_MAX_CHARS]
    if listing.description and wanted("description"):
        out["description"] = trading._description_html(listing.description)
    categories: dict = {}
    if listing.category_id and wanted("category_id"):
        categories["primaryCategoryId"] = str(listing.category_id).strip()
    if listing.store_category_id and wanted("store_category_id"):
        categories["storePrimaryCategoryId"] = str(listing.store_category_id).strip()
    if categories:
        out["categories"] = categories
    condition = _condition(
        listing,
        with_id=wanted("condition") or wanted("condition_descriptors"),
        with_descriptors=wanted("condition") or wanted("condition_descriptors"),
        with_description=wanted("condition_description"))
    if condition:
        out["itemCondition"] = condition
    groups = trading.aspect_groups(listing, wanted("item_specifics") or wanted("brand"))
    if groups:
        out["aspects"] = [{"name": name, "values": values}
                          for name, values in groups]
    if image_urls and (wanted("image_urls") or wanted("images")):
        urls = check_photos(image_urls)
        if urls:
            out["imageUrls"] = urls
    if wanted("videos"):
        # Only when there is a video to send: on an update an EMPTY array
        # removes the listing's video, which the seller did not ask for.
        ids = trading.video_ids(listing)
        if ids:
            out["videoIds"] = ids
    return out


def _subtitle(listing: Listing) -> Optional[dict]:
    if not listing.subtitle:
        return None
    return {"subtitle": _clean(listing.subtitle)[:SUBTITLE_MAX_CHARS]}


def _idempotency_key(key: str) -> str:
    """The 32-hex-character key eBay requires on every createListing.

    The listing's own key when it has one, in the form the Trading UUID
    already takes. Without one a fresh random key: the call is then
    repeatable only by the ledger's own lookup, which is what "" has always
    meant for the Trading create."""
    return trading._uuid_form(key) if key else uuid.uuid4().hex


def build_create_input(listing: Listing, image_urls: list[str],
                       policies: Optional[dict] = None,
                       postal_code: str = "",
                       idempotency_key: str = "",
                       best_offer: bool = False,
                       best_offer_terms: Optional[dict] = None,
                       international_shipping: bool = False,
                       validate: bool = False) -> dict:
    """createListing's `input` for a NEW listing: build_add_item's twin.

    Built without the network, so the dry run and the publish cannot
    describe two different requests. `validate` asks eBay to check the
    listing and create nothing (VerifyAddItem's replacement).

    `international_shipping` is accepted and sends nothing. eBay's schema:
    eBay International Shipping "is an account-level setting ... If the
    seller's account is opted into this feature, no boolean flag needs to
    be set in the listing", and the per-listing field is deprecated.
    """
    del international_shipping
    is_auction = trading._is_auction_listing(listing)
    fmt = (listing.listing_format or "FIXED_PRICE").upper()

    pricing: dict
    if is_auction:
        start = listing.auction_start_price or listing.price or 0
        pricing = {"auctionPrice": {"startingBidPrice": _money(start)}}
        if fmt == "AUCTION_BIN" and listing.price:
            pricing["fixedPrice"] = _money(listing.price)
        # eBay: "For auction listings, this value must always be 1."
        quantity = 1
    else:
        pricing = {"fixedPrice": _money(listing.price or 0)}
        quantity = max(1, int(listing.quantity or 1))
    item: dict = {"itemTerms": {"availability": {"quantityAvailable": quantity},
                                "pricingTerms": pricing}}

    location: dict = {"country": _country()}
    if postal_code:
        location["postalCode"] = _clean(postal_code)[:32]
    terms: dict = {
        "listingFormat": "AUCTION" if is_auction else "FIXED_PRICE",
        # "All fixed price listings must be set to GTC".
        "lifecycleTerms": {"listingDurationInDays":
                           _auction_duration(listing) if is_auction else "GTC"},
        "itemLocation": location,
    }
    subtitle = _subtitle(listing)
    if subtitle:
        terms["visualEnhancements"] = subtitle
    # Best Offer is fixed price only, as on the Trading create: asking for it
    # on an auction refuses the whole publish.
    if best_offer and not is_auction:
        offer: dict = {"bestOfferEnabled": True}
        accept, decline = trading.best_offer_amounts(listing, best_offer_terms)
        if accept:
            offer["autoAcceptThreshold"] = _money(accept)
        if decline:
            offer["autoDeclineThreshold"] = _money(decline)
        terms["bestOfferTerms"] = offer
    p = policies or {}
    fulfillment: dict = {}
    if p.get("fulfillment_policy_id"):
        fulfillment["shippingTerms"] = {"businessPolicy": {
            "businessPolicyId": str(p["fulfillment_policy_id"])}}
    package = _package(listing)
    if package:
        fulfillment["packageSpecifications"] = package
    if fulfillment:
        terms["fulfillmentTerms"] = fulfillment
    if p.get("payment_policy_id"):
        terms["paymentTerms"] = {"businessPolicyId": str(p["payment_policy_id"])}
    if p.get("return_policy_id"):
        terms["returnTerms"] = {"businessPolicyId": str(p["return_policy_id"])}

    out: dict = {
        "idempotencyKey": _idempotency_key("" if validate else idempotency_key),
        "marketplace": _marketplace(),
        "product": _product(listing, image_urls),
        "listingItems": {"items": [item]},
        "listingTerms": terms,
    }
    # The SKU only on a real create, as on the Trading side: a dry run that
    # carried it would be refused as "SKU in use" while the listing it is
    # checking is live.
    if idempotency_key and not validate:
        out["sku"] = _clean(idempotency_key)[:50]
    if validate:
        out["options"] = {"operationMode": "VALIDATE"}
    return out


def create_listing(token: str, listing: Listing, image_urls: list[str],
                   policies: Optional[dict] = None,
                   postal_code: str = "",
                   idempotency_key: str = "",
                   best_offer: bool = False,
                   best_offer_terms: Optional[dict] = None,
                   international_shipping: bool = False) -> dict:
    """Publish a NEW listing. ebay_trading.create_listing's contract:
    {"published": True, "listing_id", "view_url"[, "category_id"]}, or
    AlreadyListedError when this listing's SKU is already live on eBay."""
    if not postal_code:
        raise TradingError(
            "eBay needs to know where this ships from. Add your ship-from ZIP "
            "under Settings → Shipping and publish again.")
    variables = {"input": build_create_input(
        listing, image_urls, policies, postal_code, idempotency_key,
        best_offer=best_offer, best_offer_terms=best_offer_terms,
        international_shipping=international_shipping)}
    data = _graphql(token, "createListing", CREATE_LISTING, variables, write=True)
    result = _result(data, "createListing")
    kind = result["__typename"]
    if kind == "CreateListingValidationError":
        if idempotency_key and "LSTNG_SKU_IN_USE" in _violation_codes(result):
            # This listing's own key is already the SKU of a live listing:
            # an earlier publish of it landed. Adopt, don't duplicate.
            log.info("listing api: create refused as already listed (key=%s)",
                     idempotency_key)
            raise AlreadyListedError(
                "This listing was already published to eBay.",
                code="LSTNG_SKU_IN_USE", item_id=_named_listing(result),
                detail=str(result.get("errorMessage") or ""))
        raise _validation_error(result, "createListing")
    if kind != "CreateListingSuccess":
        # VALIDATE was not asked for, so a validation-only answer means
        # nothing was created. eBay answered; that is definite.
        raise TradingError("eBay checked the listing but didn't create it.",
                           code=kind)
    _warnings(result, "createListing")
    listing_out = result.get("listing") or {}
    item_id = str(listing_out.get("listingId") or "")
    if not item_id:
        raise TradingError("eBay accepted the listing but returned no item id.")
    log.info("listing api: createListing ok item=%s", item_id)
    out = {"published": True, "listing_id": item_id,
           "view_url": f"https://www.ebay.com/itm/{item_id}"}
    remapped = _category_of(listing_out)
    if remapped and remapped != (listing.category_id or "").strip():
        log.warning("listing api: eBay put item %s in category %s, not %s",
                    item_id, remapped, listing.category_id or "?")
        out["category_id"] = remapped
    return out


def _category_of(listing_out: dict) -> str:
    try:
        return str(listing_out["sellerProduct"]["categories"]
                   ["primaryCategory"]["categoryId"] or "")
    except (KeyError, TypeError):
        return ""


def verify_listing(token: str, listing: Listing, image_urls: list[str],
                   policies: Optional[dict] = None,
                   postal_code: str = "",
                   best_offer: bool = False,
                   best_offer_terms: Optional[dict] = None,
                   international_shipping: bool = False) -> None:
    """Ask eBay whether it WOULD accept this listing; nothing is listed.
    None when it would, TradingError when it wouldn't.

    createListing requires an idempotencyKey even here. A fresh one is sent,
    never the listing's own: a check must not collide with the publish it
    is diagnosing."""
    variables = {"input": build_create_input(
        listing, image_urls, policies, postal_code, "",
        best_offer=best_offer, best_offer_terms=best_offer_terms,
        international_shipping=international_shipping, validate=True)}
    # A dry run creates nothing, so a lost answer is only a failure.
    data = _graphql(token, "createListing", CREATE_LISTING, variables, write=False)
    out = data.get("createListing")
    if not isinstance(out, dict) or not out.get("__typename"):
        raise Unreachable("eBay's answer to the listing check was unreadable.")
    if out["__typename"] == "CreateListingValidationError":
        raise _validation_error(out, "validate")
    if out["__typename"] != "CreateListingValidationSuccess":
        # eBay created a listing for a request marked VALIDATE. Never
        # expected; say so loudly rather than report a check.
        log.error("listing api: a VALIDATE createListing came back %s",
                  out["__typename"])
        raise TradingError("eBay's listing check answered unexpectedly.",
                           code=str(out["__typename"]))
    _warnings(out, "validate")


# --- editing ---------------------------------------------------------------------

def build_update_input(listing: Listing, item_id: str,
                       image_urls: Optional[list[str]] = None,
                       without: frozenset = frozenset()) -> dict:
    """updateListing's `input`: build_revise_item's twin. Only the fields the
    seller changed; "Only fields that are changing need to be included", and
    every one included overwrites what eBay has."""
    if not item_id:
        raise TradingError("This listing has no eBay item id to update.")
    if listing.has_variations:
        raise TradingError(
            "This listing has size or colour variations, and Thryft Shop "
            "can't edit those yet — changing it here could remove them. "
            "Edit it on eBay in Seller Hub; everything else about it still "
            "works here.")
    dirty = set(listing.dirty_fields) - set(without)
    out: dict = {"listingIdentifier": {"listingId": str(item_id)},
                 "marketplace": _marketplace()}
    product = _product(listing, image_urls, only=dirty)
    if product:
        out["product"] = product
    terms: dict = {}
    if "subtitle" in dirty:
        subtitle = _subtitle(listing)
        if subtitle:
            terms["visualEnhancements"] = subtitle
    if "fulfillment_policy_id" in dirty and listing.fulfillment_policy_id:
        terms["fulfillmentTerms"] = {"shippingTerms": {"businessPolicy": {
            "businessPolicyId": str(listing.fulfillment_policy_id)}}}
    if terms:
        out["listingTerms"] = terms
    item_terms: dict = {}
    if "price" in dirty and listing.price is not None and listing.price > 0:
        # fixedPrice is the price of a fixed-price listing and the Buy It Now
        # of an auction: the same field the Trading revise picks per format.
        item_terms["pricingTerms"] = {"fixedPrice": _money(listing.price)}
    if listing.is_dirty("quantity") and listing.quantity is not None:
        item_terms["availability"] = {
            "quantityAvailable": max(0, int(listing.quantity))}
    if item_terms:
        # No `sku` on the item, ever: eBay, "the presence of a SKU in the
        # item object will cause the listing to be treated as a multiple-SKU
        # (MSKU) listing".
        out["listingItems"] = {"items": [{"itemTerms": item_terms}]}
    return out


def revise_listing(token: str, item_id: str, listing: Listing,
                   image_urls: Optional[list[str]] = None) -> dict:
    """Push the seller's edit to a live listing. ebay_trading.revise_listing's
    contract, including the retry without item specifics when eBay will not
    take them right now, and `unsent` / `deferred` in the result."""
    deferred: list[str] = []
    deferred_why, deferred_aspect = "", ""
    try:
        result = _update(token, build_update_input(listing, item_id, image_urls))
    except TradingError as exc:
        if exc.outcome_unknown or exc.unreachable:
            raise
        held = sorted(set(listing.dirty_fields or ()) & trading.SPECIFICS_LOCKED_FIELDS)
        aspect = trading.missing_required_specific(exc)
        why = "locked" if trading.specifics_locked(exc) else ("missing" if aspect else "")
        if not why or not held:
            raise
        remaining = (set(listing.dirty_fields) - trading.SPECIFICS_LOCKED_FIELDS
                     ) & trading.REVISABLE_FIELDS
        if not remaining:
            raise
        log.info("listing api: eBay won't take item specifics on %s (%s: %s) — "
                 "sending the rest of the edit without them", item_id, why, exc)
        result = _update(token, build_update_input(
            listing, item_id, image_urls,
            without=trading.SPECIFICS_LOCKED_FIELDS))
        deferred, deferred_why, deferred_aspect = held, why, aspect
    listing_out = result.get("listing") or {}
    returned = str(listing_out.get("listingId") or item_id)
    log.info("listing api: updateListing ok item=%s", returned)
    out: dict = {"ok": True, "listing_id": returned}
    remapped = _category_of(listing_out)
    if remapped and remapped != (listing.category_id or "").strip():
        log.warning("listing api: eBay has item %s in category %s, not %s",
                    returned, remapped, listing.category_id or "?")
        out["category_id"] = remapped
    unsent = sorted(set(trading.unsendable_revise_fields(listing)) - set(deferred))
    if unsent:
        out["unsent"] = unsent
    if deferred:
        out["deferred"] = deferred
        out["deferred_why"] = deferred_why
        if deferred_aspect:
            out["deferred_aspect"] = deferred_aspect
    return out


def _update(token: str, update_input: dict) -> dict:
    data = _graphql(token, "updateListing", UPDATE_LISTING,
                    {"input": update_input}, write=True)
    result = _result(data, "updateListing")
    if result["__typename"] == "UpdateListingValidationError":
        raise _validation_error(result, "updateListing")
    if result["__typename"] != "UpdateListingSuccess":
        raise TradingError("eBay checked the edit but didn't make it.",
                           code=str(result["__typename"]))
    _warnings(result, "updateListing")
    return result


# --- ending ------------------------------------------------------------------------

# The Trading EndingReason values the app can send, as eBay's
# EndListingReason. Only NotAvailable is sent today (listing_sync.end_*).
_END_REASONS = {
    "NotAvailable": "NOT_AVAILABLE",
    "Incorrect": "ERROR_IN_LISTING",
    "OtherListingError": "ERROR_IN_LISTING",
    "LostOrBroken": "LOST",
    "SellToHighBidder": "END_AUCTION_AND_SELL",
}


def end_listing(token: str, item_id: str, reason: str = "NotAvailable") -> dict:
    """End a live listing. {"ended": True, "listing_id"}."""
    if not item_id:
        raise TradingError("This listing has no eBay item id to end.")
    why = _END_REASONS.get(reason)
    if not why:
        raise TradingError(f"There is no eBay reason to end a listing called "
                           f"{reason!r}. Nothing was sent.")
    data = _graphql(token, "endListing", END_LISTING, {"input": {
        "listingIdentifier": {"listingId": str(item_id)},
        "endListingReason": why}}, write=True)
    result = _result(data, "endListing")
    if result["__typename"] == "EndListingValidationError":
        raise _validation_error(result, "endListing")
    _warnings(result, "endListing")
    return {"ended": True, "listing_id": str(item_id)}


# --- finding a listing by its SKU -------------------------------------------------
#
# One lookup for both formats. eBay's SKU filter "returns all listings where
# the SKU exactly matches" and is documented for "AddItem and related calls",
# so it finds an auction the Trading create made as well as a fixed-price
# one. It is asked of all three of the seller's lists at once: active,
# scheduled, and ended, because a publish that landed and then sold or ended
# was still created.

_SEARCH_PAGE = 50
# eBay stamps the listing by its clock and the attempt was stamped by ours.
_CLOCK_SLACK = _dt.timedelta(minutes=15)


def _search_input() -> dict:
    return {"pagination": {"maxPageSize": _SEARCH_PAGE}}


def _utc(raw: Any) -> Optional[_dt.datetime]:
    if not raw:
        return None
    try:
        out = _dt.datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None
    return out if out.tzinfo else out.replace(tzinfo=_dt.timezone.utc)


def find_by_sku(token: str, sku: str, since: Optional[_dt.datetime] = None
                ) -> tuple:
    """Whether eBay has a listing carrying this SKU, in ebay_trading's three
    answers: ("found", item_id), ("absent",), ("error", reason).

    With `since` (when the create in question was sent), only a listing
    made from 15 minutes before then counts, in any of the three lists: an
    older one with the same SKU is an earlier publish of the same draft.
    Without it, only an active or scheduled listing counts, which is what
    eBay's "SKU in use" refusal is about.
    """
    if not sku:
        return ("error", "There is no key to look this listing up by.")
    filters = {"skus": [sku[:50]]}
    variables = {name: {**_search_input(), "filters": dict(filters)}
                 for name in ("active", "scheduled", "ended")}
    try:
        data = _graphql(token, "sellerListingSearch", FIND_BY_SKU, variables,
                        write=False)
    except TradingError as exc:
        log.info("listing api: lookup by sku %s could not tell (%s)", sku, exc)
        return ("error", str(exc))
    search = data.get("sellerListingSearch")
    if not isinstance(search, dict):
        return ("error", "eBay's answer to the lookup was unreadable.")
    floor = since - _CLOCK_SLACK if since else None
    complete = True
    for bucket in ("activeListings", "scheduledListings", "endedListings"):
        result = search.get(bucket)
        if not isinstance(result, dict) or result.get("__typename") != "SellerListings":
            why = (result or {}).get("errorMessage") if isinstance(result, dict) else ""
            return ("error", f"eBay couldn't search the seller's {bucket}: "
                             f"{why or 'no answer'}")
        if bucket == "endedListings" and floor is None:
            continue
        for row in result.get("listings") or []:
            if not isinstance(row, dict) or not row.get("listingId"):
                continue
            listing = row.get("listing") or {}
            skus = {str(i.get("sku") or "") for i in listing.get("items") or []
                    if isinstance(i, dict)}
            if skus and sku[:50] not in skus:
                # eBay answered a row the filter should have kept out. Don't
                # adopt a stranger; this lookup cannot be trusted to say
                # "absent" either.
                log.warning("listing api: sku search for %s returned %s "
                            "carrying %s", sku, row.get("listingId"), sorted(skus))
                complete = False
                continue
            if floor is not None:
                life = ((listing.get("listingTerms") or {})
                        .get("lifecycleTerms") or {})
                made = _utc(life.get("createdAt")) or _utc(life.get("startAt"))
                if made is None:
                    complete = False
                    continue
                if made < floor:
                    continue
            return ("found", str(row["listingId"]))
        pages = (result.get("pagination") or {}).get("totalPages")
        if isinstance(pages, int) and pages > 1:
            complete = False
    if not complete:
        return ("error", "eBay's answer didn't settle whether the listing is there.")
    return ("absent",)


def find_created(token: str, listing: Listing, sku: str,
                 since: Optional[_dt.datetime] = None) -> tuple:
    """ebay_trading.find_created's contract. One lookup serves both formats
    here, so `listing` is not consulted."""
    del listing
    return find_by_sku(token, sku, since=since)


def item_id_for_sku(token: str, sku: str) -> str:
    """The active listing carrying this SKU, or "". Never raises."""
    answer = find_by_sku(token, sku)
    return answer[1] if answer[0] == "found" else ""


def item_id_for_created(token: str, listing: Listing, sku: str,
                        since: Optional[_dt.datetime] = None) -> str:
    answer = find_created(token, listing, sku, since=since)
    return answer[1] if answer[0] == "found" else ""
