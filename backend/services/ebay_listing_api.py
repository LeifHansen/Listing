"""eBay Listing API (GraphQL), and the Stores API: the Trading calls' replacements.

eBay is retiring the Trading API by June 30, 2027 (audit PB-13, and the plan
in MOBILE_RELEASE_AUDIT.md, "Plan: moving off eBay's Trading API"). This is
the replacement for the Trading calls the app makes:

  AddItem, AddFixedPriceItem       -> createListing
  VerifyAddItem, VerifyAdd...      -> createListing, options.operationMode VALIDATE
  ReviseItem, ReviseFixedPriceItem -> updateListing
  EndItem                          -> endListing
  GetItem by SKU, the PB-03 walk   -> sellerListingSearch, skus filter
  GetItem by item id               -> sellerListings
  GetMyeBaySelling Active, Unsold  -> sellerListingSearch, active and ended
  GetMyeBaySelling SoldList        -> orders, sellerOrders
  GetBestOffers                    -> sellerNegotiationHistory
  GetStore                         -> the Stores API, getStoreCategories (REST)

**Reads and the pre-publish check in shadow; the writes behind a switch.**
The reads and verify_listing run beside their Trading namesakes through
services/listing_shadow, when config.EBAY_LISTING_API_SHADOW names them:
Trading's answer is used and this module's is only compared with it.
end_listing, revise_listing and create_listing are called through
services/listing_api_route when config.EBAY_LISTING_API_WRITES names them,
and their answer is the one used; find_created also answers the publish
recovery's lookups there, beside Trading's. Every GraphQL document here is
checked against eBay's published schema in the tests
(tests/data/ebay_listing_api.graphqls); none has been sent to eBay.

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
from ..models import MAX_VIDEOS, SUBTITLE_MAX_CHARS, TITLE_MAX_CHARS, Listing
from . import ebay_trading as trading
from . import ebay_video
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


# Three kinds of TradingError this module tells apart. Every caller that
# catches TradingError still catches each of them; the shadow check
# (services/listing_shadow) needs to know which errors are eBay's verdict
# on a listing and which mean there was none.

class Refused(TradingError):
    """eBay looked at the request and said no (a ...ValidationError
    result): a definite answer about the listing, not a failure to get
    one."""


class NotSent(TradingError):
    """This module refused the request itself, so nothing reached eBay:
    the endpoint isn't set, or the photos can't go as they are."""


class CheckCreatedListing(TradingError):
    """eBay CREATED a listing for a request marked VALIDATE. Never
    expected; eBay's schema defaults operationMode to EXECUTE, so it would
    mean the VALIDATE never arrived. `item_id` is the listing eBay made,
    which someone has to end."""

    def __init__(self, message: str, item_id: str = "", **kwargs: Any):
        super().__init__(message, **kwargs)
        self.item_id = item_id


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

# Every document this module can send is listed in OPERATIONS, at the end of
# the module, once the reads below have been defined.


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
        raise NotSent(_NOT_CONFIGURED_MESSAGE)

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


def _validation_error(result: dict, operation: str) -> Refused:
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
    return Refused(headline[:300], code=code, detail=detail, said=said,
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


def _photo_links(image_urls: Optional[list[str]]) -> list[str]:
    return [str(u).strip() for u in (image_urls or [])
            if str(u or "").strip()][:24]


def mixed_hosts(image_urls: Optional[list[str]]) -> bool:
    """True when the photos sent would be partly on eBay's servers and partly
    elsewhere: the set check_photos refuses whole. The imported-listing
    publish asks this first and sends the seller's working copies instead
    (marketplaces/ebay_provider, image_import.working_copies)."""
    urls = _photo_links(image_urls)
    eps = sum(1 for u in urls if _is_eps(u))
    return 0 < eps < len(urls)


def check_photos(image_urls: Optional[list[str]]) -> list[str]:
    """The photo links as eBay will take them, or a TradingError before
    anything is sent.

    Two rules from eBay's schema that the Trading API did not have:
    `imageUrls` is `[HttpsUrl!]`, and "Either all eBay Picture Services (EPS)
    or all self-hosted picture URLs may be used in this array, but not a
    combination of both". An imported listing's stored links can be such a
    mix: eBay doesn't always copy a picture onto its servers, and the store
    sync reads back whatever it holds. The publish sends that listing's
    working copies instead, all from this app (mixed_hosts); this refusal is
    for when it can't.
    """
    urls = _photo_links(image_urls)
    if any(urlparse(u).scheme != "https" for u in urls):
        raise NotSent("eBay only takes photos from secure (https) links. "
                      "Nothing was sent.")
    if mixed_hosts(urls):
        raise NotSent("eBay won't take a mix of its own photos and "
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
    if kind == "CreateListingValidationSuccess":
        # VALIDATE was not asked for, so a validation-only answer means
        # nothing was created. eBay answered; that is definite.
        raise TradingError("eBay checked the listing but didn't create it.",
                           code=kind)
    if kind != "CreateListingSuccess":
        # Not one of the three answers eBay's schema has: whether a listing
        # was made is unknown, so the ledger looks for it before anything is
        # sent again.
        raise UnknownOutcome(trading._UNKNOWN_MESSAGE, call="createListing",
                             code=str(kind),
                             detail=f"createListing answered {kind}.")
    _warnings(result, "createListing")
    listing_out = result.get("listing") or {}
    item_id = str(listing_out.get("listingId") or "")
    if not item_id:
        # eBay made a listing and didn't say which. Unknown, not refused: a
        # refusal would let the seller publish it a second time.
        raise UnknownOutcome(trading._UNKNOWN_MESSAGE, call="createListing",
                             detail="createListing succeeded with no listing id.")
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
        # expected; say so loudly, with the listing it made, rather than
        # report a check.
        made = str(((out.get("listing") or {}) if isinstance(out.get("listing"), dict)
                    else {}).get("listingId") or "")
        log.error("listing api: a VALIDATE createListing came back %s "
                  "(listing %s)", out["__typename"], made or "none named")
        if out["__typename"] == "CreateListingSuccess":
            raise CheckCreatedListing(
                "eBay created a listing for a check that asked it to create "
                "nothing.", item_id=made, code=str(out["__typename"]))
        raise TradingError("eBay's listing check answered unexpectedly.",
                           code=str(out["__typename"]))
    _warnings(out, "validate")


# --- editing ---------------------------------------------------------------------

# The edited fields build_update_input sends: ebay_trading.REVISABLE_FIELDS
# today, field for field (tested). services/listing_api_route moves an edit
# here only when every field it changes is in this set, so a field Trading's
# revise learns to send and this one doesn't keeps that edit on Trading
# instead of being dropped from it.
UPDATABLE_FIELDS = frozenset({
    "title", "subtitle", "description", "brand", "category_id", "condition",
    "condition_description", "condition_descriptors", "item_specifics",
    "images", "image_urls", "videos", "price", "quantity",
    "fulfillment_policy_id", "store_category_id",
})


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
    kind = result["__typename"]
    if kind == "UpdateListingValidationError":
        raise _validation_error(result, "updateListing")
    if kind == "UpdateListingValidationSuccess":
        # eBay only checked it: definitely not made.
        raise TradingError("eBay checked the edit but didn't make it.",
                           code=str(kind))
    if kind != "UpdateListingSuccess":
        # Not one of the three answers eBay's schema has, so what it did is
        # unknown, and services/listing_api_route must not send it again.
        raise UnknownOutcome(trading._UNKNOWN_MESSAGE, call="updateListing",
                             code=str(kind),
                             detail=f"updateListing answered {kind}.")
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
    kind = result["__typename"]
    if kind == "EndListingValidationError":
        raise _validation_error(result, "endListing")
    if kind != "EndListingSuccess":
        raise UnknownOutcome(trading._UNKNOWN_MESSAGE, call="endListing",
                             code=str(kind),
                             detail=f"endListing answered {kind}.")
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


# --- reading (PB-13 step 3) ----------------------------------------------------------
#
# The reads ebay_trading makes, asked of eBay's newer APIs. Each returns
# what its ebay_trading namesake returns, so services/listing_shadow can lay
# the two answers side by side. They run beside the Trading reads, never in
# place of them: Trading's answer is the one the app uses.
#
# Where eBay's schema has no field for something the Trading answer carries,
# the value here is the Trading default and the field is named in
# NOT_ON_THE_LISTING_API, which the comparison leaves out.

OFFER_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.offer"
OFFER_READ_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.offer.read"
ORDER_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.order"
ORDER_READ_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.order.read"
# Store shelves come from the Stores API, which is REST. eBay's contract for
# it (sell_stores_v1_oas3.json) puts sell.stores, the read-write scope, on
# every operation, the read of the category tree included.
STORES_SCOPE = "https://api.ebay.com/oauth/api_scope/sell.stores"

# Each read, and the scopes any one of which lets a token make it: the
# @authorize eBay puts on the root it calls. The schema test reads them back.
READ_SCOPES = {
    "find": frozenset({LISTING_SCOPE, LISTING_READ_SCOPE}),
    "listing": frozenset({LISTING_SCOPE, LISTING_READ_SCOPE}),
    "active": frozenset({LISTING_SCOPE, LISTING_READ_SCOPE}),
    "unsold": frozenset({LISTING_SCOPE, LISTING_READ_SCOPE}),
    "sold": frozenset({ORDER_SCOPE, ORDER_READ_SCOPE}),
    "offers": frozenset({OFFER_SCOPE, OFFER_READ_SCOPE}),
    "shelves": frozenset({STORES_SCOPE}),
}
# The pre-publish check is a createListing, so it takes the write scope even
# though it creates nothing: eBay's schema puts sell.listing alone on it.
CHECK_SCOPES = frozenset({LISTING_SCOPE})
# And the writes services/listing_api_route moves (endListing, updateListing).
WRITE_SCOPES = frozenset({LISTING_SCOPE})

# Fields of the Trading listing dict this API has no field for. Their values
# here are the Trading defaults, and the comparison leaves them out:
#   watch_count          the schema sorts listings by watch count but returns none
#   store_category_name  StoreCategory carries an id only
#   view_url             no listing link in the schema
NOT_ON_THE_LISTING_API = ("watch_count", "store_category_name", "view_url")

_AMOUNT = "original { value currency }"

_PACKAGE = """packageSpecifications {
          packageWeight { majorUnit minorUnit unit }
          packageDimensions { length width height unit }
        }"""

SELLER_LISTING = """
query SellerListing($input: SellerListingsInput!) {
  sellerListings(input: $input) {
    __typename
    ... on ListingsSuccess {
      listings {
        __typename
        ... on ListingSuccess {
          listingId
          listing { ...SellerListingFields }
        }
        ... on ListingPartialSuccess {
          listingId
          listing { ...SellerListingFields }
          errors { errorCode errorMessage }
        }
      }
    }
    ... on ListingIdsMaxLimitError {
      errorCode
      errorMessage
    }
  }
}

fragment SellerListingFields on ListingV2 {
  __typename
  listingId
  ... on VariationListing { sku }
  items {
    itemId
    sku
    itemTerms {
      availability { quantityAvailable quantitySold }
      pricingTerms {
        fixedPrice { %(amount)s }
        auctionPrice { startingBidPrice { %(amount)s } }
      }
    }
  }
  listingTerms {
    listingFormat
    lifecycleTerms { createdAt startAt listingStatus }
    visualEnhancements { subtitle }
    fulfillmentTerms {
      __typename
      ... on FulfillmentTerms {
        %(package)s
      }
    }
    listingFulfillmentTerms {
        %(package)s
    }
  }
  sellerProduct {
    title
    description
    aspects { name values }
    categories {
      primaryCategory { categoryId name }
      storePrimaryCategory { id }
    }
    itemCondition {
      itemConditionId
      conditionDescription
      conditionDescriptors {
        conditionDescriptor { conditionDescriptorId }
        conditionDescriptorValues { conditionDescriptorValueId }
        additionalInformation
      }
    }
    images { ebayImageUrl order }
    videos { videoId }
  }
}
""" % {"amount": _AMOUNT, "package": _PACKAGE}

_PAGE_INFO = "pagination { nextCursor totalPages totalElements }"
_INVALID = """... on SellerListingSearchInvalidInput {
        errorCode
        errorMessage
      }"""

ACTIVE_LISTING_IDS = """
query ActiveListingIds($active: SellerActiveListingSearchInput) {
  sellerListingSearch {
    activeListings(searchInput: $active) {
      __typename
      ... on SellerListings {
        listings { listingId }
        %(page)s
      }
      %(invalid)s
    }
  }
}
""" % {"page": _PAGE_INFO, "invalid": _INVALID}

ENDED_LISTINGS = """
query EndedListings($ended: SellerEndedListingSearchInput) {
  sellerListingSearch {
    endedListings(searchInput: $ended) {
      __typename
      ... on SellerListings {
        listings {
          listingId
          listing { items { itemTerms { availability { quantitySold } } } }
        }
        %(page)s
      }
      %(invalid)s
    }
  }
}
""" % {"page": _PAGE_INFO, "invalid": _INVALID}

# Only what a sale's amount needs. Nothing about the buyer is asked for.
SELLER_ORDERS = """
query SellerOrders($input: OrdersInput!) {
  orders {
    sellerOrders(input: $input) {
      orders {
        orderId
        orderLineItems {
          createdAt
          lineItem {
            __typename
            ... on ContractListingItem {
              quantity
              item { itemId itemIdRestReference }
            }
          }
          lineItemTotals { subtotal { %(amount)s } }
        }
      }
      pagination { nextCursor }
    }
  }
}
""" % {"amount": _AMOUNT}

# The latest offer of each thread: its state, its money and its deadline.
# Nothing about the buyer is asked for.
SELLER_OFFERS = """
query SellerOffers($input: SellerNegotiationHistoryInput!) {
  sellerNegotiationHistory(input: $input) {
    __typename
    ... on SellerNegotiationHistorySuccess {
      itemNegotiations {
        item { itemId itemIdRestReference }
        negotiations {
          latestOffer {
            status
            offerCreatorRole
            expiresAt
            offerPrice { %(amount)s }
          }
        }
      }
      pagination { nextCursor }
    }
  }
}
""" % {"amount": _AMOUNT}


def _num(value: Any) -> Optional[float]:
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _whole(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def _amount(node: Any) -> tuple[Optional[float], str]:
    """(value, currency) of a ConvertedAmount or AmountSet: the amount in the
    listing's own currency, never the converted one."""
    original = (node or {}).get("original") if isinstance(node, dict) else None
    if not isinstance(original, dict):
        return None, ""
    return _num(original.get("value")), str(original.get("currency") or "")


def _listing_id_of(item: Any) -> str:
    """The listing an Item belongs to. eBay's REST reference is
    "v1|<listingId>|<variationId>" ("|0" for a single-SKU listing); itemId
    alone names the purchasable item, which in a multi-SKU listing is not the
    listing."""
    if not isinstance(item, dict):
        return ""
    ref = str(item.get("itemIdRestReference") or "")
    parts = ref.split("|")
    if len(parts) >= 2 and parts[1].strip().isdigit():
        return parts[1].strip()
    return ""


def _items_of(listing: dict) -> list[dict]:
    return [i for i in listing.get("items") or [] if isinstance(i, dict)]


def _availability(item: dict) -> dict:
    return ((item.get("itemTerms") or {}).get("availability") or {})


def _sold_of(listing: dict) -> int:
    return sum(max(0, _whole(_availability(i).get("quantitySold")))
               for i in _items_of(listing))


def _state(listing: dict) -> Optional[str]:
    """ebay_trading._state_of's answer, from the Listing API's lifecycle:
    'published' | 'sold' | 'ended' | None (eBay didn't say; change nothing).
    SCHEDULED has no word in this app, the same as on Trading."""
    life = ((listing.get("listingTerms") or {}).get("lifecycleTerms") or {})
    status = str(life.get("listingStatus") or "").upper()
    if status == "ACTIVE":
        return "published"
    if status == "ENDED":
        return "sold" if _sold_of(listing) > 0 else "ended"
    return None


def _package_spec(terms: dict) -> dict:
    """The package specification, wherever this listing carries it: on its
    own fulfillment terms, or on fulfillment terms given in place of a
    business policy."""
    for holder in (terms.get("listingFulfillmentTerms"), terms.get("fulfillmentTerms")):
        spec = holder.get("packageSpecifications") if isinstance(holder, dict) else None
        if isinstance(spec, dict) and (spec.get("packageWeight")
                                       or spec.get("packageDimensions")):
            return spec
    return {}


def listing_to_dict(listing: dict) -> dict:
    """One ListingV2 in ebay_trading._item_to_listing's shape, with
    ITEM_STATE_KEY. Fields in NOT_ON_THE_LISTING_API carry Trading's
    defaults."""
    product = listing.get("sellerProduct") or {}
    terms = listing.get("listingTerms") or {}
    items = _items_of(listing)
    first = items[0] if items else {}
    pricing = (first.get("itemTerms") or {}).get("pricingTerms") or {}
    fixed, fixed_currency = _amount(pricing.get("fixedPrice"))
    start, start_currency = _amount((pricing.get("auctionPrice") or {})
                                    .get("startingBidPrice"))
    auction = str(terms.get("listingFormat") or "").upper() == "AUCTION"
    if auction:
        fmt = "AUCTION_BIN" if fixed else "AUCTION"
        price, auction_start = fixed, start
    else:
        fmt, price, auction_start = "FIXED_PRICE", fixed, None

    specifics: list[dict] = []
    for pair in product.get("aspects") or []:
        if not isinstance(pair, dict):
            continue
        name = str(pair.get("name") or "")
        for value in pair.get("values") or []:
            value = str(value or "").strip()
            if name and value:
                specifics.append({"name": name[:40], "value": value[:65]})

    condition = product.get("itemCondition") or {}
    descriptors = []
    for d in condition.get("conditionDescriptors") or []:
        if not isinstance(d, dict):
            continue
        did = str(((d.get("conditionDescriptor") or {}).get("conditionDescriptorId")) or "")
        if not did:
            continue
        descriptors.append({
            "id": did,
            "values": [str(v.get("conditionDescriptorValueId") or "")
                       for v in d.get("conditionDescriptorValues") or []
                       if isinstance(v, dict) and v.get("conditionDescriptorValueId")],
            "text": str(d.get("additionalInformation") or "")})

    categories = product.get("categories") or {}
    primary = categories.get("primaryCategory") or {}
    shelf = str((categories.get("storePrimaryCategory") or {}).get("id") or "")
    images = sorted((i for i in product.get("images") or [] if isinstance(i, dict)
                     and i.get("ebayImageUrl")),
                    key=lambda i: (i.get("order") is None, _whole(i.get("order"))))
    videos = [{"ebay_video_id": str(v.get("videoId")),
               "status": ebay_video.STATUS_LIVE}
              for v in product.get("videos") or []
              if isinstance(v, dict) and v.get("videoId")][:MAX_VIDEOS]

    spec = _package_spec(terms)
    weight = spec.get("packageWeight") or {}
    dims = spec.get("packageDimensions") or {}
    life = terms.get("lifecycleTerms") or {}
    variations = listing.get("__typename") == "VariationListing" or len(items) > 1
    sku = (listing.get("sku") if variations else first.get("sku")) or ""

    return {
        "title": str(product.get("title") or "")[:TITLE_MAX_CHARS],
        "subtitle": str((terms.get("visualEnhancements") or {}).get("subtitle") or ""),
        "brand": next((s["value"] for s in specifics
                       if s["name"].strip().lower() == "brand"), ""),
        "condition": trading._CONDITION_BY_ID.get(
            str(condition.get("itemConditionId") or ""), "USED_EXCELLENT"),
        "condition_description": str(condition.get("conditionDescription") or ""),
        "condition_descriptors": descriptors,
        "category_id": str(primary.get("categoryId") or ""),
        "category_suggestion": str(primary.get("name") or ""),
        "store_category_id": "" if shelf in ("", "0") else shelf,
        "store_category_name": "",
        "description": str(product.get("description") or ""),
        "price": round(price, 2) if price is not None else None,
        "currency": fixed_currency or start_currency or config.EBAY_CURRENCY,
        # eBay's "quantity available": what is still buyable, the number the
        # Trading read works out as Quantity less QuantitySold.
        "quantity": sum(max(0, _whole(_availability(i).get("quantityAvailable")))
                        for i in items),
        "listing_format": fmt,
        "auction_start_price": round(auction_start, 2) if auction_start else None,
        "package_weight_lb": float(_whole(weight.get("majorUnit"))),
        "package_weight_oz": round(_num(weight.get("minorUnit")) or 0.0, 1),
        "package_length_in": _num(dims.get("length")) or 0.0,
        "package_width_in": _num(dims.get("width")) or 0.0,
        "package_height_in": _num(dims.get("height")) or 0.0,
        "item_specifics": specifics,
        "images": [],
        "image_urls": [str(i["ebayImageUrl"]) for i in images],
        "videos": videos,
        "ebay_listing_id": str(listing.get("listingId") or ""),
        "has_variations": variations,
        "sku": str(sku),
        "source": "ebay",
        "watch_count": 0,
        "sold_quantity": _sold_of(listing),
        "view_url": "",
        "ebay_start_time": str(life.get("startAt") or life.get("createdAt") or ""),
        trading.ITEM_STATE_KEY: _state(listing) or "",
    }


def _seller_listing(token: str, item_id: str) -> dict:
    """The ListingV2 for one of the seller's listings, or TradingError."""
    data = _graphql(token, "sellerListings", SELLER_LISTING,
                    {"input": {"listings": [{"listingId": str(item_id)}]}},
                    write=False)
    out = data.get("sellerListings")
    if not isinstance(out, dict) or out.get("__typename") != "ListingsSuccess":
        why = (out or {}).get("errorMessage") if isinstance(out, dict) else ""
        raise TradingError(f"eBay returned no details for listing {item_id}.",
                           code=str((out or {}).get("errorCode") or "")
                           if isinstance(out, dict) else "",
                           detail=str(why or ""))
    for row in out.get("listings") or []:
        if not isinstance(row, dict) or str(row.get("listingId")) != str(item_id):
            continue
        if row.get("__typename") == "ListingPartialSuccess":
            log.info("listing api: listing %s came back in part: %s", item_id,
                     ", ".join(str((e or {}).get("errorCode") or "?")
                               for e in row.get("errors") or []))
        if isinstance(row.get("listing"), dict):
            return row["listing"]
    raise TradingError(f"eBay returned no details for listing {item_id}.")


def get_listing(token: str, item_id: str) -> dict:
    """ebay_trading.get_listing: one listing, in this app's Listing shape."""
    return listing_to_dict(_seller_listing(token, item_id))


def listing_status(token: str, item_id: str) -> tuple[Optional[str], int, int]:
    """ebay_trading.listing_status: (status, sold, watch_count), with
    (None, 0, 0) when eBay could not be asked. The watch count is always 0
    here (NOT_ON_THE_LISTING_API)."""
    try:
        listing = _seller_listing(token, item_id)
    except TradingError as exc:
        log.info("listing api: status check failed for %s: %s", item_id, exc)
        return None, 0, 0
    return _state(listing), _sold_of(listing), 0


# --- the store's lists ---------------------------------------------------------------

# eBay's largest page for sellerListingSearch, and the same 25-page bound the
# Trading walks have: 5,000 listings.
_LIST_PAGE = 200
_LIST_MAX_PAGES = 25
# How far back the ended and sold lists reach: Trading's UnsoldList and
# SoldList keep up to 60 days.
_RECENT_DAYS = 60


def _search_pages(token: str, document: str, bucket: str, variable: str,
                  search_input: dict, max_pages: int):
    """Each page of one of sellerListingSearch's lists, in order. Raises
    TradingError when eBay refuses the search or answers in a shape this
    can't read, so a list is never cut short in silence."""
    cursor: Optional[str] = None
    for index in range(max(1, max_pages)):
        # eBay: maxPageSize "should only be used/included in the initial
        # pagination query", and pageCursor and pageIndex together after it.
        pagination = ({"maxPageSize": _LIST_PAGE} if cursor is None
                      else {"pageCursor": cursor, "pageIndex": index})
        data = _graphql(token, "sellerListingSearch", document,
                        {variable: {**search_input, "pagination": pagination}},
                        write=False)
        result = (data.get("sellerListingSearch") or {}).get(bucket)
        if not isinstance(result, dict) or result.get("__typename") != "SellerListings":
            why = (result or {}).get("errorMessage") if isinstance(result, dict) else ""
            raise TradingError(f"eBay couldn't list the seller's {bucket}: "
                               f"{why or 'no answer'}")
        yield result
        cursor = str((result.get("pagination") or {}).get("nextCursor") or "") or None
        if cursor is None or not result.get("listings"):
            return


def _listing_ids(pages, limit: Optional[int], keep=None) -> list[str]:
    ids: list[str] = []
    seen: set[str] = set()
    for page in pages:
        for row in page.get("listings") or []:
            if not isinstance(row, dict) or not row.get("listingId"):
                continue
            if keep is not None and not keep(row):
                continue
            lid = str(row["listingId"])
            if lid not in seen:
                seen.add(lid)
                ids.append(lid)
        if limit is not None and len(ids) >= limit:
            break
    return ids[:limit] if limit is not None else ids


def _window(days: int) -> dict:
    now = _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0)
    return {"startAt": (now - _dt.timedelta(days=days)).isoformat().replace("+00:00", "Z"),
            "endAt": now.isoformat().replace("+00:00", "Z")}


def active_listing_ids(token: str, limit: Optional[int] = None,
                       max_pages: int = _LIST_MAX_PAGES) -> list[str]:
    """ebay_trading.active_listing_ids: every active listing id, soonest to
    end first (Trading's TimeLeft order)."""
    return _listing_ids(_search_pages(
        token, ACTIVE_LISTING_IDS, "activeListings", "active",
        {"sort": {"field": "TIME_LEFT", "sortOrder": "ASC"}}, max_pages), limit)


def unsold_listing_ids(token: str, limit: Optional[int] = None,
                       max_pages: int = _LIST_MAX_PAGES) -> list[str]:
    """ebay_trading.unsold_listing_ids: listings that ended in the last
    _RECENT_DAYS with nothing sold."""
    def unsold(row: dict) -> bool:
        listing = row.get("listing")
        return isinstance(listing, dict) and _sold_of(listing) == 0
    return _listing_ids(_search_pages(
        token, ENDED_LISTINGS, "endedListings", "ended",
        {"filters": {"endAtRange": _window(_RECENT_DAYS)}}, max_pages),
        limit, keep=unsold)


_ORDERS_PAGE = 100


def _iso(value: Any) -> str:
    when = _utc(value)
    return when.isoformat().replace("+00:00", "Z") if when else ""


def sold_sales(token: str, limit: Optional[int] = None,
               max_pages: int = _LIST_MAX_PAGES) -> dict[str, dict]:
    """ebay_trading.sold_sales: {listing id: {"price", "currency",
    "quantity", "sold_at"}} for what sold in the last _RECENT_DAYS, from the
    seller's confirmed orders.

    `price` is per unit: the line's subtotal over its quantity. Which of
    eBay's order amounts is the price a buyer actually paid after an
    accepted Best Offer is one of the plan's open questions (unknown 6); the
    shadow comparison is what answers it.
    """
    window = _window(_RECENT_DAYS)
    first = {"ordersFirstPage": {"maxPageSize": _ORDERS_PAGE, "filter": {
        "dateRange": {"dateType": "CONFIRMED", "dateTimeRange": {
            "startDateTime": window["startAt"], "endDateTime": window["endAt"]}},
        "filter": {"includeAbandoned": False, "includeCancelled": False,
                   "includeConfirmed": True, "includePlaced": False},
        "sort": {"sortField": "CONFIRMED_AT", "sortOrder": "DESC"}}}}
    out: dict[str, dict] = {}
    variables = first
    for _ in range(max(1, max_pages)):
        data = _graphql(token, "orders", SELLER_ORDERS, {"input": variables},
                        write=False)
        page = ((data.get("orders") or {}).get("sellerOrders")
                if isinstance(data.get("orders"), dict) else None)
        if not isinstance(page, dict):
            raise TradingError("eBay's answer about the seller's orders was unreadable.")
        found = 0
        for order in page.get("orders") or []:
            for line in (order or {}).get("orderLineItems") or []:
                source = (line or {}).get("lineItem") or {}
                if source.get("__typename") != "ContractListingItem":
                    continue
                listing_id = _listing_id_of(source.get("item"))
                if not listing_id:
                    continue
                found += 1
                qty = max(1, _whole(source.get("quantity")))
                total, currency = _amount((line.get("lineItemTotals") or {})
                                          .get("subtotal"))
                price = round(total / qty, 2) if total is not None else None
                sold_at = _iso(line.get("createdAt"))
                prior = out.get(listing_id)
                if prior is None:
                    out[listing_id] = {"price": price, "currency": currency,
                                       "quantity": qty, "sold_at": sold_at}
                    continue
                prior["quantity"] += qty
                if sold_at and sold_at > (prior.get("sold_at") or ""):
                    prior["sold_at"] = sold_at
                    if price is not None:
                        prior["price"], prior["currency"] = price, currency
        cursor = str((page.get("pagination") or {}).get("nextCursor") or "")
        if not cursor or not found or (limit is not None and len(out) >= limit):
            break
        variables = {"ordersPage": {"maxPageSize": _ORDERS_PAGE,
                                    "pageCursor": cursor}}
    return out


# --- Best Offers ---------------------------------------------------------------------

_OFFERS_PAGE = 100
_OFFERS_MAX_PAGES = 10


def all_pending_offers(token: str, max_pages: int = _OFFERS_MAX_PAGES,
                       status: Optional[dict] = None) -> dict[str, dict]:
    """ebay_trading.all_pending_offers: {listing id: {"count", "top",
    "currency", "expires_at"}} for every listing with a buyer's offer waiting
    on the seller, and `status` {'answered', 'complete'} on the same terms.

    One offer per negotiation thread, its latest: eBay returns "the latest
    offer per negotiation thread". It is waiting on the seller when it is
    PENDING and the buyer made it.
    """
    out: dict[str, dict] = {}
    answered = complete = False
    cursor: Optional[str] = None
    for _ in range(max(1, max_pages)):
        page_info: dict = {"maxPageSize": _OFFERS_PAGE}
        if cursor:
            page_info["pageCursor"] = cursor
        data = _graphql(token, "sellerNegotiationHistory", SELLER_OFFERS, {
            "input": {"filters": {"statusFilter": "PENDING",
                                  "negotiationCreatorRole": "BUYER",
                                  "pagination": page_info}}}, write=False)
        result = data.get("sellerNegotiationHistory")
        if not isinstance(result, dict) or \
                result.get("__typename") != "SellerNegotiationHistorySuccess":
            break
        answered = True
        buckets = [b for b in result.get("itemNegotiations") or [] if isinstance(b, dict)]
        for bucket in buckets:
            listing_id = _listing_id_of(bucket.get("item"))
            if not listing_id:
                continue
            summary = out.get(listing_id) or {"count": 0, "top": None,
                                              "currency": "", "expires_at": ""}
            for thread in bucket.get("negotiations") or []:
                offer = (thread or {}).get("latestOffer") or {}
                if str(offer.get("status") or "").upper() != "PENDING" or \
                        str(offer.get("offerCreatorRole") or "").upper() != "BUYER":
                    continue
                summary["count"] += 1
                price, currency = _amount(offer.get("offerPrice"))
                if price is not None and (summary["top"] is None or price > summary["top"]):
                    summary["top"], summary["currency"] = price, currency
                expires = _iso(offer.get("expiresAt"))
                if expires and (not summary["expires_at"] or expires < summary["expires_at"]):
                    summary["expires_at"] = expires
            if summary["count"]:
                out[listing_id] = summary
        cursor = str((result.get("pagination") or {}).get("nextCursor") or "") or None
        if cursor is None or not buckets:
            complete = True
            break
    if status is not None:
        status.update({"answered": answered, "complete": complete})
    return out


# --- store shelves (the Stores API, REST) ---------------------------------------------

# eBay's error for a seller without a Store: "User must have an active store
# subscription." (sell_stores_v1_oas3.json, getStoreCategories, 400).
_NO_STORE_ERROR = "225002"


def _stores_url() -> str:
    return f"{config.EBAY_API_BASE}/sell/stores/v1/store/categories"


def _shelves(nodes: Any, parent: str = "", level: int = 1) -> list[dict]:
    """ebay_trading._custom_categories' flattening: each shelf with its full
    path, most general first, in eBay's own order."""
    out: list[dict] = []
    rows = [n for n in nodes or [] if isinstance(n, dict)]
    rows.sort(key=lambda n: (n.get("order") is None, _whole(n.get("order"))))
    for node in rows:
        cid = str(node.get("categoryId") or "").strip()
        name = str(node.get("categoryName") or "").strip()
        if not cid or not name:
            continue
        path = f"{parent} > {name}" if parent else name
        out.append({"id": cid, "name": name, "path": path, "level": level})
        out.extend(_shelves(node.get("childrenCategories"), path, level + 1))
    return out


def store_categories(token: str) -> list[dict]:
    """ebay_trading.store_categories: the seller's store shelves, flattened.
    Raises ebay_trading.NoStore for an account without an eBay Store."""
    try:
        resp = httpx.get(_stores_url(), headers={
            "Authorization": f"Bearer {token}", "Accept": "application/json",
            "X-EBAY-C-MARKETPLACE-ID": config.EBAY_MARKETPLACE_ID},
            timeout=_TIMEOUT)
    except Exception as exc:  # noqa: BLE001 - a read: unreachable either way
        raise Unreachable(f"Couldn't reach eBay: {exc}") from exc
    if resp.status_code == 429:
        raise RateLimited(trading._RATE_LIMITED_MESSAGE,
                          retry_after=_retry_after(resp))
    if resp.status_code >= 500:
        raise Unreachable(f"eBay returned {resp.status_code} for its store shelves.")
    if resp.status_code != 200:
        try:
            errors = (resp.json() or {}).get("errors") or []
        except ValueError:
            errors = []
        ids = {str((e or {}).get("errorId") or "") for e in errors if isinstance(e, dict)}
        if _NO_STORE_ERROR in ids:
            raise trading.NoStore(trading._NO_STORE_MESSAGE)
        if is_scope_error(resp):
            raise TradingError(_RECONNECT_MESSAGE, code=str(resp.status_code),
                               detail=resp.text[:300])
        raise TradingError(f"eBay returned {resp.status_code} for its store shelves.",
                           code=str(resp.status_code), detail=resp.text[:300])
    try:
        body = resp.json()
    except ValueError as exc:
        raise TradingError("eBay sent an unreadable list of store shelves.") from exc
    if not isinstance(body, dict):
        raise TradingError("eBay sent an unreadable list of store shelves.")
    return _shelves(body.get("storeCategories"))


# Every GraphQL document this module can send, by operation name. The tests
# validate each against eBay's schema and read the scope eBay puts on the
# root it calls.
OPERATIONS = {_operation_name(doc): doc for doc in (
    CREATE_LISTING, UPDATE_LISTING, END_LISTING, FIND_BY_SKU,
    SELLER_LISTING, ACTIVE_LISTING_IDS, ENDED_LISTINGS, SELLER_ORDERS,
    SELLER_OFFERS)}
