"""eBay Trading API (XML) — the only API that sees a seller's WHOLE store.

The Sell Inventory API used everywhere else only knows about listings created
through it (i.e. ones this app published). Listings a seller made on eBay
directly, in Seller Hub, or with another tool are invisible to it. The Trading
API is eBay's legacy-but-fully-supported route that does see them, so it backs
bi-directional sync:

  - GetMyeBaySelling  -> enumerate every active listing on the account
  - GetItem           -> the full detail of one listing (specifics, description,
                         photos, shipping) so it can be edited in this app
  - ReviseItem        -> push an edit back to a listing we didn't create
  - EndItem           -> end one of those listings

It authenticates with the SAME user OAuth token as the REST APIs (passed in the
X-EBAY-API-IAF-TOKEN header), so a connected seller needs no extra setup and no
legacy Auth'n'Auth token or DevName/AppName/CertName header trio is involved.

Everything here returns plain dicts and raises TradingError with a user-facing
message on failure — no XML leaks past this module.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import html
import logging
import math
import re
from typing import Any, Optional
from xml.etree import ElementTree as ET

import httpx

from .. import config, ebay_errors
from ..config import log
from ..models import (MAX_VIDEOS, SUBTITLE_MAX_CHARS, TITLE_MAX_CHARS,
                      ItemSpecific, Listing)
from . import ebay_video, taxonomy
from .ebay import NEVER_SENT

# Trading API's XML namespace — every element in a response carries it.
_NS = "urn:ebay:apis:eBLBaseComponents"
_TAG = re.compile(r"^\{.*\}")  # strips the namespace from a tag name
# Compatibility level this client's request/response shapes were written for.
_COMPAT_LEVEL = "1227"
_TIMEOUT = 45


class TradingError(ValueError):
    """A Trading API call failed — carries a user-facing reason.

    `outcome_unknown` is False here and True on UnknownOutcome below: eBay
    answered, or never received the request, so this IS the outcome.

    `code` is eBay's own ErrorCode when the failure came back as a rejection
    rather than a transport problem, so callers can branch on a specific
    condition (see AlreadyListedError) instead of matching on message text.

    `detail` is everything else eBay said about the failure: the response's
    own <Message> element plus any errors after the first and any warnings.
    It rides along separately from `message` so callers can show the seller a
    clean headline and still have the specifics to act on.

    `said` is the response's <Message> element ON ITS OWN — where eBay puts
    the ACTUAL reason behind a catch-all rejection (see `_failure`). It is
    kept apart from `detail` because only <Message> is authoritative about
    WHY: `detail` also carries warnings and trailing errors, which are
    context. A caller that reads `detail` as eBay's reason will quote a
    warning as the cause of a rejection it had nothing to do with.

    `codes` is EVERY ErrorCode in the response, not just the first. eBay
    returns them as a list and the order is its own business: a request that
    is refused for two reasons can put either first. Asking "was this a 240?"
    of `code` alone therefore answers "no" for a response that plainly
    contains one — which is how a diagnosis that turns on that question ends
    up abandoning a listing eBay had already explained.
    """

    outcome_unknown = False
    # True only on Unreachable below: the request never left, so eBay did not
    # act and did not refuse. Read by backend/ebay_errors, which must not
    # title it as a rejection.
    unreachable = False

    def __init__(self, message: str, code: str = "", detail: str = "",
                 said: str = "", codes: Optional[list[str]] = None):
        super().__init__(message)
        self.code = code
        self.detail = detail
        self.said = said
        self.codes = list(codes) if codes else ([code] if code else [])


# eBay's seller-level call-limit error. Documented (developer.ebay.com KB
# 2137): returned in the response body with Ack=Failure, NOT as an HTTP
# status, when a seller's requests in the window reach the limit. The limits
# are per SELLER and windowed -- 5000 Add-listing calls / 30s, 1200 Revise /
# 30s -- so one busy store reaches them, not just a busy application.
_RATE_LIMIT_CODES = {"21919144"}

# The application-level daily quota is a separate refusal, and this repository
# cannot cite its numeric code with confidence -- so it is matched on eBay's
# published wording instead of a code invented to look authoritative. Narrow
# on purpose: it must not swallow a listing eBay refused on its merits, which
# is a seller-fixable problem and not something waiting will cure.
_RATE_LIMIT_PHRASES = (
    "exceeded usage limit",
    "exceeded your maximum call limit",
    "call limit exceeded",
)

# "…Try again after 5 seconds." — eBay answering the only question that
# matters here, in the body rather than a header.
_TRY_AGAIN_RE = re.compile(r"try again (?:in|after)\s+(\d+)\s*second",
                           re.IGNORECASE)


class RateLimited(TradingError):
    """eBay is refusing because of a call limit, not because of the request.

    Kept apart from every other TradingError because the right response is the
    opposite one. An ordinary rejection means this listing needs fixing and
    the next listing is fine; a rate limit means nothing was wrong with the
    listing and the NEXT call is the problem. Counting these as per-listing
    failures told sellers eBay had rejected listings it never looked at, and
    carrying on fired hundreds more calls into a windowed limit -- which does
    not merely fail, it holds the window open and lengthens the wait.

    `retry_after` is eBay's own answer in seconds, from the Retry-After header
    or from its message, and it is None when neither said. None rather than a
    default: a number here is a promise about when eBay will answer, and this
    client is not in a position to invent one.
    """

    def __init__(self, message: str, code: str = "", detail: str = "",
                 retry_after: Optional[int] = None):
        super().__init__(message, code=code, detail=detail)
        self.retry_after = retry_after


class UnknownOutcome(TradingError):
    """The request went out and we never learned what eBay did with it.

    Distinct from every other TradingError because it is not a failure --
    it is an absence of an answer, and the two lead somewhere different.
    "eBay rejected this" means fix the listing and try again; "we don't know"
    means find out FIRST, because trying again could mean a second live
    listing, a second ended one, or a revise applied twice.

    Only ever raised for a WRITE. A read that times out changed nothing, and
    sending a seller to check eBay after a failed GetItem is a false alarm on
    a call the sync makes thousands of times.

    `call` is the Trading call whose outcome is unknown, so a caller can say
    which operation is in doubt rather than "something went wrong".

    `outcome_unknown` is how the consumer-facing layer recognises this without
    importing the Trading client -- a flag rather than a class check, because
    a rejection and an unanswered request need DIFFERENT WORDS and the module
    that writes those words (backend/ebay_errors) has no business depending on
    the transport. TradingError carries it as False for the same reason: a
    caller should be able to ask any eBay error this question.
    """

    outcome_unknown = True

    def __init__(self, message: str, call: str = "", code: str = "",
                 detail: str = ""):
        super().__init__(message, code=code, detail=detail)
        self.call = call


class Unreachable(TradingError):
    """No connection was made, so eBay never saw the request.

    The other half of the UnknownOutcome rule, and the same reason: the fix
    panel and the short surfaces render an issue's TITLE, and the generic
    branch's "eBay rejected the listing" is a claim about something eBay did.
    On a refused connection it did nothing, and sending the seller hunting
    through fields when the problem is their network wastes the one thing
    that message is for.

    Unlike UnknownOutcome this one CAN say nothing was sent, which is the most
    useful sentence available here.
    """

    unreachable = True


# The calls that CHANGE something on eBay. A failure with no answer means
# something different for each side of this line, which is why the line is
# drawn explicitly rather than inferred from the call name -- "Verify..." and
# "Get..." both happen to start with a safe-looking word, and one wrong guess
# here either raises false alarms on every timed-out read or stays silent on
# a publish that may have landed.
#
# VerifyAddItem / VerifyAddFixedPriceItem are deliberately NOT here: they are
# eBay's dry run and create nothing, which is the entire reason this client
# calls them.
_WRITE_CALLS = frozenset({
    "AddItem", "AddFixedPriceItem", "ReviseItem", "ReviseFixedPriceItem",
    "ReviseInventoryStatus", "EndItem", "EndFixedPriceItem", "RelistItem",
    "RelistFixedPriceItem", "AddItems", "ReviseItems",
    # Only flips a read flag in the seller's eBay Messages, but it is still a
    # change on eBay's side, and this set is drawn on that line, not on how
    # much the change matters.
    "ReviseMyMessages",
})

# What the seller is told when a write's outcome is unknown. Deliberately does
# NOT say "nothing was changed" -- that is the one sentence that cannot be
# justified here, and it is the sentence that produces a duplicate when they
# act on it.
_UNKNOWN_MESSAGE = (
    "We lost contact with eBay while sending this, so we can't tell whether "
    "it went through. Check your eBay listings before trying again.")

# eBay answered a create with success and didn't say which listing it made.
# An unknown outcome too, in its own words: nothing was lost on the way, but
# what is live can't be told from the answer. Both clients say it.
_UNNAMED_MESSAGE = (
    "eBay took this listing but didn't say which listing it made, so we "
    "can't tell yet what's live. Check your eBay listings before trying "
    "again.")

# What the seller is told when eBay refuses on a call limit, whichever layer
# said so (an HTTP 429, or a call-limit error inside eBay's XML).
_RATE_LIMITED_MESSAGE = (
    "eBay is limiting how often we can talk to your account right "
    "now. Nothing was changed — this will pick up again shortly.")


def _retry_after_seconds(value: str) -> Optional[int]:
    """Seconds from a Retry-After header, or None.

    HTTP allows an HTTP-date as well as a delta in seconds. A date is not
    parsed into a wait here: it would need clock-skew handling to be worth
    anything, and "we do not know" is an honest answer that the caller
    already has to handle.
    """
    try:
        seconds = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    return seconds if seconds >= 0 else None


def _rate_limit_wait(text: str) -> Optional[int]:
    match = _TRY_AGAIN_RE.search(text or "")
    return int(match.group(1)) if match else None


def _is_rate_limit(codes: list[str], text: str) -> bool:
    if any(code in _RATE_LIMIT_CODES for code in codes):
        return True
    lowered = (text or "").lower()
    return any(phrase in lowered for phrase in _RATE_LIMIT_PHRASES)


class AlreadyListedError(TradingError):
    """eBay refused a create because THIS publish already produced a listing.

    Raised when the idempotency key on AddItem/AddFixedPriceItem (see
    `create_listing`) collides with one eBay has already seen — the signal that
    a retried or racing publish is about to mint a duplicate. `item_id` is the
    listing that already exists when eBay names it, so the caller can adopt it
    instead of creating a second one.
    """

    def __init__(self, message: str, code: str = "", item_id: str = "",
                 detail: str = ""):
        super().__init__(message, code, detail)
        self.item_id = item_id


def _endpoint() -> str:
    return ("https://api.sandbox.ebay.com/ws/api.dll" if config.EBAY_ENV != "production"
            else "https://api.ebay.com/ws/api.dll")


def _site_id() -> str:
    # 0 = eBay US. The marketplace id is the modern equivalent; map the common
    # ones and default to US.
    return {"EBAY_US": "0", "EBAY_GB": "3", "EBAY_DE": "77",
            "EBAY_AU": "15", "EBAY_CA": "2"}.get(config.EBAY_MARKETPLACE_ID, "0")


def _headers(call: str, token: str) -> dict[str, str]:
    return {
        "X-EBAY-API-COMPATIBILITY-LEVEL": _COMPAT_LEVEL,
        "X-EBAY-API-CALL-NAME": call,
        "X-EBAY-API-SITEID": _site_id(),
        # OAuth user token — the Trading API accepts the same token the REST
        # APIs use through this header (no legacy Auth'n'Auth token needed).
        "X-EBAY-API-IAF-TOKEN": token,
        "Content-Type": "text/xml",
    }


# Characters XML 1.0 does not allow ANYWHERE -- escaping does nothing for
# them and CDATA does not either. Text pasted from Word, a PDF or a
# spreadsheet carries them (Word's soft line break is a vertical tab), and a
# request containing one is refused whole by eBay's parser. The two that are
# whitespace become a space; the rest are dropped.
_XML_SPACE = re.compile("[\x0b\x0c]")
_XML_FORBIDDEN = re.compile("[\x00-\x08\x0e-\x1f\ufffe\uffff]")


def _xml_text(value: Any) -> str:
    return _XML_FORBIDDEN.sub("", _XML_SPACE.sub(" ", str(value)))


def _esc(value: Any) -> str:
    return html.escape(_xml_text(value if value is not None else ""), quote=False)


# Any tag at all. eBay renders <Description> as HTML, so a description that
# already carries markup — everything GetItem imports, and anything a seller
# typed by hand — has to go back exactly as it came.
_HTML_TAG_RE = re.compile(r"<[a-zA-Z][^>]*>")


def _description_html(text: str) -> str:
    """A listing description as the HTML eBay will render.

    The AI writes the description as plain text in labelled sections separated
    by blank lines, and the editor is a plain textarea, but eBay renders the
    field as markup: newlines collapse, so a 400-word description arrives as
    one unbroken wall. Plain text is escaped and rebuilt as paragraphs;
    anything already containing a tag is left alone.
    """
    text = (text or "").strip()
    if not text or _HTML_TAG_RE.search(text):
        return text
    blocks = [b for b in (b.strip() for b in re.split(r"\n\s*\n", text)) if b]
    return "".join(
        "<p>" + "<br>".join(_esc(line.strip()) for line in block.split("\n"))
        + "</p>"
        for block in blocks)


def _cdata(value: str) -> str:
    """Wrap text in CDATA so listing HTML survives intact.

    A literal "]]>" inside the text would otherwise close the section early and
    make the rest of the description parse as markup — eBay rejects the call at
    best, and at worst the description injects elements into the request. The
    standard fix is to split the sequence across two CDATA sections."""
    return ("<![CDATA[" + _xml_text(value or "").replace("]]>", "]]]]><![CDATA[>")
            + "]]>")


def _call(call: str, token: str, body: str) -> ET.Element:
    """POST one Trading API call and return the parsed response root."""
    xml = (
        '<?xml version="1.0" encoding="utf-8"?>'
        f'<{call}Request xmlns="{_NS}">'
        # No RequesterCredentials element: the IAF header carries the token, and
        # sending an empty credentials block makes eBay reject the call.
        "<ErrorLanguage>en_US</ErrorLanguage><WarningLevel>High</WarningLevel>"
        f"{body}"
        f"</{call}Request>"
    )
    # Whether an unanswered request may have changed something over there.
    # Only a write can be in doubt; see _WRITE_CALLS.
    writes = call in _WRITE_CALLS

    def _lost(reason: str, exc: Optional[Exception] = None) -> TradingError:
        """The error for a call that produced no usable answer.

        For a read this is an ordinary failure: nothing on eBay moved, and the
        caller retries or reports it. For a write it is an UNKNOWN OUTCOME,
        which is a different thing entirely -- the request was in eBay's hands
        and the answer is what went missing.
        """
        if writes:
            return UnknownOutcome(_UNKNOWN_MESSAGE, call=call, detail=reason)
        # A read, or a call whose sent-ness is unproven but which changes
        # nothing. Still not a rejection — see Unreachable.
        return Unreachable(f"Couldn't reach eBay: {reason}"
                           if exc is not None else reason)

    try:
        resp = httpx.post(_endpoint(), headers=_headers(call, token),
                          content=xml.encode("utf-8"), timeout=_TIMEOUT)
    except NEVER_SENT as exc:
        # No connection was made, so eBay never saw this. Safe to call a
        # failure even for a write.
        raise Unreachable(f"Couldn't reach eBay: {exc}") from exc
    except Exception as exc:  # noqa: BLE001 - sent, or sent-ness unproven
        raise _lost(str(exc), exc) from exc
    if resp.status_code == 429:
        # The transport refusing before eBay's XML is ever produced. Same
        # condition, different layer. Checked BEFORE the unknown-outcome rule:
        # a 429 is eBay declining to process the request, not a lost answer.
        raise RateLimited(
            _RATE_LIMITED_MESSAGE,
            retry_after=_retry_after_seconds(
                resp.headers.get("Retry-After", "")))
    if resp.status_code >= 500:
        # Something that already had the request in hand failed to answer for
        # it. eBay's own gateways sit in front of the API, so a 5xx on a write
        # is exactly the case that cannot be called a rejection.
        raise _lost(f"eBay returned {resp.status_code} for {call}.")
    if resp.status_code != 200:
        # 4xx: refused at the gate (auth, a malformed request) before eBay
        # processed it. A definite no.
        raise TradingError(f"eBay returned {resp.status_code} for {call}.")
    try:
        root = ET.fromstring(resp.content)
    except ET.ParseError as exc:
        # eBay answered and we could not read it. That is our failure to
        # establish the outcome, not evidence there wasn't one.
        raise _lost(f"eBay sent an unreadable response for {call}.") from exc
    graded = [((_text(e, "SeverityCode") or "").lower(), e)
              for e in _findall(root, "Errors")]
    errors = [e for sev, e in graded if sev == "error"]
    # Warnings used to be dropped here without even a log line, on failures
    # AND on successes. On a rejection they are sometimes the only place the
    # cause is named; on an acceptance they are how eBay says it changed
    # something — above all that it REMAPPED the category (eBay retires
    # categories and moves the listing itself when CategoryMappingAllowed is
    # true, which every publish here sets). Silently, the app then held an id
    # eBay had already replaced.
    warnings = [e for sev, e in graded if sev != "error"]
    ack = (_text(root, "Ack") or "").lower()
    if ack in ("failure", "partialfailure") and errors:
        raise _failure(call, root, errors, warnings)
    if warnings:
        log.info("trading: %s ok with %d warning(s): %s", call, len(warnings),
                 " | ".join(_error_line(w) for w in warnings)[:400])
    return root


def _error_line(err: ET.Element) -> str:
    """One <Errors> entry as a single readable line, code included."""
    text = (_text(err, "LongMessage") or _text(err, "ShortMessage") or "").strip()
    code = _text(err, "ErrorCode")
    return f"{text} (eBay error {code})" if code and text else text or f"eBay error {code}"


# eBay's catch-all rejections: the LongMessage lists every reason the code can
# mean and names none of them, so on its own it sends the seller looking at
# fields that were never the problem. eBay puts the real one in the response's
# <Message> element (Trading's AddItemResponse.Message, "returned when the
# item is not listed"), which this client used to drop on the floor.
_CATCH_ALL_CODES = {"240"}


def _failure(call: str, root: ET.Element, errors: list[ET.Element],
             warnings: Optional[list[ET.Element]] = None) -> TradingError:
    """Build the TradingError for a failed call, keeping everything eBay said.

    Only the first error became the message before this, and the response-level
    <Message> was never read at all — which is exactly the detail eBay attaches
    to error 240 ("The item cannot be listed or modified..."). A seller then saw
    a sentence listing four possible causes and no way to tell which was theirs.
    """
    first = errors[0]
    code = _text(first, "ErrorCode") or ""
    headline = (_text(first, "LongMessage") or _text(first, "ShortMessage")
                or "eBay rejected the request.").strip()
    # eBay's own detail for this rejection: the response-level <Message>, kept
    # apart from everything else because it is the ONLY part authoritative
    # enough to speak for a catch-all code (see the promotion below).
    said = _text(root, "Message").strip()
    extras = [said] + [_error_line(e) for e in errors[1:]]
    extras += [_error_line(e) for e in (warnings or [])]
    detail = " ".join(x for x in extras if x)[:600]
    # Always logged in full: a rejection the app can't explain is the one thing
    # a seller can't debug from the UI, and the fly logs are where it has to be.
    #
    # A Verify call's refusal is logged at INFO, though. Nothing but a
    # diagnosis asks one (ebay_account.probe_block_scope and the
    # diagnose-block route), its refusal is the ANSWER to a question asked on
    # purpose, and the probe logs its own conclusion at WARNING. At WARNING
    # each dry run became an error_events row of its own — graded high, since
    # the probe runs inside the publish's `except` and the capture handler
    # attached that live traceback — so one account-level 240 read in the
    # feed as a second, separate bug (09-24: x9 beside the publish's x18).
    level = logging.INFO if call.startswith("Verify") else logging.WARNING
    log.log(level, "trading: %s rejected — code=%s ack-errors=%d warnings=%d "
            "msg=%s detail=%s", call, code or "?", len(errors),
            len(warnings or []), headline[:200], detail[:300] or "(none)")
    all_codes = [c for c in (_text(e, "ErrorCode") or "" for e in errors) if c]
    # Checked before the branches below, because a call limit is not a
    # rejection of the request: nothing about the listing needs fixing, and
    # the next call is the problem. Telling the seller to reconnect eBay or to
    # correct a field would send them after something that is not there.
    if _is_rate_limit(all_codes, f"{headline} {detail}"):
        return RateLimited(
            _RATE_LIMITED_MESSAGE, code=code, detail=detail,
            retry_after=_rate_limit_wait(f"{headline} {detail}"))
    if code in ("931", "932", "16110", "21917053"):  # auth/token codes
        return TradingError(
            "eBay didn't accept the account connection — reconnect eBay "
            "in Settings and try again.", code=code, detail=detail, said=said,
            codes=all_codes)
    if code in _CATCH_ALL_CODES and said and len(said) <= 300:
        # eBay named the real reason — lead with it instead of the catch-all.
        # Only <Message> earns this: a trailing warning or a second error is
        # context, and promoting one of those to the headline would put words
        # in eBay's mouth about why the listing was refused.
        headline = said
    return TradingError(headline[:300], code=code, detail=detail, said=said,
                        codes=all_codes)


# --- tiny XML helpers (namespace-agnostic) ----------------------------------

def _name(el: ET.Element) -> str:
    return _TAG.sub("", el.tag)


def _find(parent: ET.Element, path: str) -> Optional[ET.Element]:
    """Follow a '/'-separated path of local (namespace-stripped) tag names,
    one child level per segment, and return the element it lands on."""
    node: Optional[ET.Element] = parent
    for part in path.split("/"):
        if node is None:
            return None
        node = next((c for c in node if _name(c) == part), None)
    return node


def _findall(parent: ET.Element, path: str) -> list[ET.Element]:
    """Like _find, but returns EVERY child matching the last path segment."""
    *head, last = path.split("/")
    node: Optional[ET.Element] = parent
    for part in head:
        if node is None:
            return []
        node = next((c for c in node if _name(c) == part), None)
    if node is None:
        return []
    return [c for c in node if _name(c) == last]


def _text(parent: Optional[ET.Element], path: str, default: str = "") -> str:
    if parent is None:
        return default
    el = _find(parent, path)
    return (el.text or "").strip() if el is not None and el.text else default


def _float(parent: Optional[ET.Element], path: str) -> Optional[float]:
    raw = _text(parent, path)
    try:
        return float(raw) if raw else None
    except ValueError:
        return None


def _int(parent: Optional[ET.Element], path: str, default: int = 0) -> int:
    raw = _text(parent, path)
    try:
        return int(float(raw)) if raw else default
    except ValueError:
        return default


def _store_category_id(item: ET.Element) -> str:
    """`Storefront/StoreCategoryID`, with eBay's "none" spelled as "".

    eBay reports a listing filed at the store's top level as category 0, and
    0 is not an id: stored as one it would show in the editor as a shelf the
    store does not have, and be sent back on the next revise.
    """
    raw = _text(item, "Storefront/StoreCategoryID").strip()
    return "" if raw in ("", "0", "-1") else raw


# --- condition mapping ------------------------------------------------------
# Trading's numeric ConditionID <-> the Inventory API's condition enum this app
# stores on Listing.condition.
# id -> enum comes from taxonomy, which is the one place that direction is
# defined. A local copy here disagreed on 2750: import read it as
# USED_EXCELLENT while _CONDITION_TO_ID sends LIKE_NEW back as 2750, so every
# revise of an imported "Like New" listing silently downgraded it to 3000.
_CONDITION_BY_ID = taxonomy.CONDITION_ID_TO_ENUM
# enum -> id is NOT the inverse: several ids share an enum (2000/2010,
# 2020/2030/2500), so this names the one id to publish for each.
_CONDITION_TO_ID = {
    "NEW": "1000", "NEW_OTHER": "1500", "NEW_WITH_DEFECTS": "1750",
    "CERTIFIED_REFURBISHED": "2000", "SELLER_REFURBISHED": "2500",
    # 2750 (Like New) exists in some categories (media, trading cards): the
    # taxonomy layer can offer LIKE_NEW, so the publish map must speak it too
    # — a missing key silently dropped <ConditionID>, and eBay then rejected
    # with "condition is required" (architect finding #5).
    "LIKE_NEW": "2750",
    # eBay's Pre-loved Apparel grades. Clothing categories accept these and
    # NOT 4000/5000/6000, which is what made "Used - Good" on a t-shirt come
    # back as error 25021 — see taxonomy.nearest_allowed_condition, which is
    # what puts a listing on the grade its category actually offers.
    "PRE_OWNED_EXCELLENT": "2990",
    "USED_EXCELLENT": "3000", "PRE_OWNED_FAIR": "3010",
    "USED_VERY_GOOD": "4000", "USED_GOOD": "5000",
    "USED_ACCEPTABLE": "6000", "FOR_PARTS_OR_NOT_WORKING": "7000",
}


# --- condition descriptors ---------------------------------------------------
# The second half of a trading card's condition (models.ConditionDescriptor).
# On the wire it is
#
#   <ConditionDescriptors>
#     <ConditionDescriptor><Name>27501</Name><Value>275010</Value></ConditionDescriptor>
#     <ConditionDescriptor><Name>27502</Name><Value>275020</Value></ConditionDescriptor>
#     <ConditionDescriptor><Name>27503</Name><AdditionalInfo>12345678</AdditionalInfo></ConditionDescriptor>
#   </ConditionDescriptors>
#
# Name is eBay's descriptor id, Value its value id (repeatable), and free text
# -- the certification number -- goes in AdditionalInfo, which is where the
# Inventory API's `additionalInfo` lands too. GetItem hands the same shape
# back, so the two functions below are each other's inverse.

def _condition_descriptors_xml(descriptors) -> str:
    parts = []
    for d in descriptors or []:
        did = (d.id or "").strip()
        if not did:
            continue
        inner = "".join(f"<Value>{_esc(v)}</Value>" for v in d.values if str(v).strip())
        if d.text and d.text.strip():
            inner += f"<AdditionalInfo>{_esc(d.text.strip())}</AdditionalInfo>"
        if not inner:
            # A descriptor with nothing in it is not "no grade", it is a
            # malformed request. Left out; the checklist has already said
            # the grade is missing.
            continue
        parts.append(f"<ConditionDescriptor><Name>{_esc(did)}</Name>{inner}"
                     "</ConditionDescriptor>")
    return f"<ConditionDescriptors>{''.join(parts)}</ConditionDescriptors>" if parts else ""


def _condition_descriptors_from(item: ET.Element) -> list[dict]:
    """GetItem's <ConditionDescriptors>, as ConditionDescriptor dicts. Labels
    are left empty -- the response carries ids only -- and the editor fills
    them in from eBay's table for the category when it opens the listing."""
    out = []
    for cd in _findall(item, "ConditionDescriptors/ConditionDescriptor"):
        did = _text(cd, "Name")
        if not did:
            continue
        values = [(v.text or "").strip() for v in cd
                  if _name(v) == "Value" and v.text and v.text.strip()]
        out.append({"id": did, "values": values,
                    "text": _text(cd, "AdditionalInfo")})
    return out


def _is_auction_type(listing_type: str) -> bool:
    """eBay's own name for a listing that takes bids. "Chinese" is the
    standard auction, with or without a Buy It Now riding on top of it;
    everything else on a seller's active list is fixed price."""
    lt = (listing_type or "").lower()
    return lt.startswith("chinese") or lt == "auction"


def _is_auction_listing(listing: Listing) -> bool:
    """Is this listing an auction (with or without Buy It Now) in this app's
    own vocabulary? The create, the revise and the revise call name all ask."""
    return (listing.listing_format or "").upper().startswith("AUCTION")


def _listing_format(listing_type: str, has_bin: bool) -> str:
    if _is_auction_type(listing_type):
        return "AUCTION_BIN" if has_bin else "AUCTION"
    return "FIXED_PRICE"


def _quantity_sold(selling: Optional[ET.Element]) -> int:
    """Units already sold on this listing (0 when eBay didn't say)."""
    return _int(selling, "QuantitySold") if selling is not None else 0


def _state_of(item: ET.Element) -> tuple[Optional[str], int, int]:
    """Where eBay says ONE listing is in its life, in this app's own words:
    (status, sold_quantity, watch_count).

    `status` is 'published' | 'sold' | 'ended' | None, and None means eBay did
    not say — a listing state this app has no word for, or a response without
    the SellingStatus the answer lives in. Nothing may be changed on a None:
    see listing_sync.drop_ended for what an ending costs and why it has to be
    definitive.

    ONE rule, because two callers ask the same question of the same response
    and used to answer it differently: `listing_status` below (the status
    sweep) and `_item_to_listing` (the store import, which carries it on every
    listing it maps — see ITEM_STATE_KEY).
    """
    selling = _find(item, "SellingStatus")
    state = (_text(selling, "ListingStatus") or "").upper()
    sold = _quantity_sold(selling)
    watch = _int(item, "WatchCount")
    if state == "ACTIVE":
        return "published", sold, watch
    if state in ("COMPLETED", "ENDED"):
        return ("sold" if sold > 0 else "ended"), sold, watch
    return None, sold, watch


# eBay's own answer about whether an imported listing is still running, carried
# on the dict `_item_to_listing` returns. Deliberately NOT a Listing field —
# the underscore says so, and the import pops it off before anything is stored.
#
# It is here because the response that carries a listing's CONTENT carries its
# STATE too, and the import used to throw the state away: it filed each record
# by which of eBay's lists the item id had arrived in. Those lists are a cached
# view of the store, so a listing that had already finished came back as live —
# including over a record this app had correctly archived, which is how an
# ended listing climbed back out of Inactive and into Active.
ITEM_STATE_KEY = "_ebay_state"


def _item_to_listing(item: ET.Element) -> dict:
    """Map one Trading API <Item> to this app's Listing shape (as a dict),
    plus ITEM_STATE_KEY — eBay's answer about the listing's state, which is
    not part of that shape and is read (and dropped) by the import."""
    selling = _find(item, "SellingStatus")
    listing_type = _text(item, "ListingType")
    bin_price = _float(item, "BuyItNowPrice")
    start_price = _float(item, "StartPrice")
    current = _float(selling, "CurrentPrice") if selling is not None else None
    fmt = _listing_format(listing_type, bool(bin_price))
    # A listing in an eBay sale (a markdown — Seller Hub's "sale event", or
    # one this app made, see services/sale_events) carries the price BEFORE
    # the sale here. eBay reports the discounted figure as the current
    # price, and `price` is a field the sync takes from eBay
    # (listing_sync._LIVE_FIELDS): read that instead and every sale would
    # overwrite the seller's asking price with the sale price — and be
    # stamped as a markdown the seller made (price_lowered_at), and stay
    # that way when the sale ended.
    promo = _find(selling, "PromotionalSaleDetails") if selling is not None else None
    original = _float(promo, "OriginalPrice") if promo is not None else None

    if fmt == "FIXED_PRICE":
        price = (original if original is not None
                 else start_price if start_price is not None else current)
        auction_start = None
    else:
        price = bin_price
        auction_start = start_price

    specifics: list[dict] = []
    for nvl in _findall(item, "ItemSpecifics/NameValueList"):
        name = _text(nvl, "Name")
        values = [(v.text or "").strip() for v in nvl
                  if _name(v) == "Value" and v.text]
        for value in values:
            if name and value:
                specifics.append({"name": name[:40], "value": value[:65]})

    pictures = [(u.text or "").strip() for u in
                _findall(item, "PictureDetails/PictureURL") if u.text]

    # A video the listing already has on eBay -- put there by this app, in
    # Seller Hub, or by the eBay app. Imported with no `file`: we never held
    # the bytes and never will, and the id is the whole of what a revise needs
    # to keep it. Without this an import would read as "no video", and the
    # first revise carrying <VideoDetails> would remove one the seller added
    # themselves. Status is LIVE because eBay only shows a video on a listing
    # once moderation has passed it.
    videos = [{"ebay_video_id": (v.text or "").strip(),
               "status": ebay_video.STATUS_LIVE}
              for v in _findall(item, "VideoDetails/VideoID")
              if (v.text or "").strip()][:MAX_VIDEOS]

    dims = _find(item, "ShippingPackageDetails")
    weight_major = _int(dims, "WeightMajor") if dims is not None else 0
    weight_minor = _float(dims, "WeightMinor") if dims is not None else None

    return {
        "title": _text(item, "Title")[:TITLE_MAX_CHARS],
        "subtitle": _text(item, "SubTitle"),
        "brand": next((s["value"] for s in specifics
                       if s["name"].strip().lower() == "brand"), ""),
        "condition": _CONDITION_BY_ID.get(_text(item, "ConditionID"), "USED_EXCELLENT"),
        "condition_description": _text(item, "ConditionDescription"),
        "condition_descriptors": _condition_descriptors_from(item),
        "category_id": _text(item, "PrimaryCategory/CategoryID"),
        "category_suggestion": _text(item, "PrimaryCategory/CategoryName"),
        # The store shelf, as eBay has it. "0" is eBay's way of writing "no
        # store category" on a listing that has none, and reading it back as
        # an id would file every such listing under a shelf that cannot
        # exist. Only the seller's own items report Storefront at all.
        "store_category_id": _store_category_id(item),
        "store_category_name": _text(item, "Storefront/StoreCategoryName"),
        "description": _text(item, "Description"),
        "price": round(price, 2) if price is not None else None,
        "currency": _text(item, "Currency") or config.EBAY_CURRENCY,
        # What is still BUYABLE, which is not what eBay puts in Item.Quantity.
        #
        # GetItem reports Item.Quantity as the quantity the listing was
        # created with and SellingStatus.QuantitySold as how many of those
        # have gone; the remainder is the difference. Importing Item.Quantity
        # directly overstates stock by exactly the number already sold — and
        # because ReviseFixedPriceItem reads the Quantity it is sent as the
        # new available stock, the next edit would put the sold units back on
        # sale. max(1, ...) compounded it by making a sold-out listing import
        # as "1 available", so the one listing with nothing left to sell was
        # the one offering a unit that does not exist.
        #
        # Zero is a real state here (eBay's out-of-stock control), so the
        # floor is 0, not 1. Clamped because eBay does report sold greater
        # than quantity on some variation/out-of-stock listings.
        # https://developer.ebay.com/devzone/xml/docs/reference/ebay/getitem.html
        "quantity": max(0, _int(item, "Quantity", 0) - _quantity_sold(selling)),
        "listing_format": fmt,
        "auction_start_price": round(auction_start, 2) if auction_start else None,
        "package_weight_lb": float(weight_major or 0),
        "package_weight_oz": round(weight_minor or 0.0, 1),
        # `_float`, not `float(_int(...))`. These are eBay MeasureType
        # (decimal) fields, and `_int` runs them through int() first -- so a
        # package eBay reported as 10.5 inches was read back as 10 and, on the
        # seller's next edit, sent back to eBay a shrunken box. Read what eBay
        # said; the ROUNDING belongs at the emit, where eBay's "whole number of
        # inches" rule applies (see _whole_inches).
        "package_length_in": _float(dims, "PackageLength") or 0.0,
        "package_width_in": _float(dims, "PackageWidth") or 0.0,
        "package_height_in": _float(dims, "PackageDepth") or 0.0,
        "item_specifics": specifics,
        "images": [],           # no local files — this listing came from eBay
        "image_urls": pictures,  # eBay-hosted photos, shown as-is
        "videos": videos,       # eBay's own video id(s), kept so a revise doesn't drop them
        "ebay_listing_id": _text(item, "ItemID"),
        # eBay's Variations container. Nothing here ever looked for it, so a
        # multi-variation listing imported as ONE flat record -- a single
        # price (eBay reports the lowest variation's), a single item-level
        # quantity, and no sign the other sizes exist. Knowing is the whole
        # point: it is what stops the revise below rewriting a structure this
        # app cannot see.
        "has_variations": _find(item, "Variations") is not None,
        "sku": _text(item, "SKU"),
        "source": "ebay",
        "watch_count": _int(item, "WatchCount"),
        "sold_quantity": _quantity_sold(selling),
        "view_url": _text(item, "ListingDetails/ViewItemURL"),
        # When the listing actually went live on eBay. The only true recency
        # signal an imported listing has — without it every listing looks as
        # new as the sync that pulled it in.
        "ebay_start_time": _text(item, "ListingDetails/StartTime"),
        # Not a Listing field — see ITEM_STATE_KEY. "" when eBay did not say,
        # which leaves the caller's own idea of the status standing.
        ITEM_STATE_KEY: _state_of(item)[0] or "",
    }


# --- public API -------------------------------------------------------------

# GetMyeBaySelling accepts up to 200 entries per page; 100 keeps each response
# small enough to parse quickly. _MAX_PAGES bounds the walk so a pathological
# account can never spin here forever.
_PAGE_SIZE = 100
_MAX_PAGES = 25


def _my_ebay_pages(token: str, container: str, sort: str, max_pages: int,
                   page_size: int = _PAGE_SIZE):
    """Yield one GetMyeBaySelling container element per page, following eBay's
    own PaginationResult. Callers `break` out early when they have enough."""
    page = 1
    while page <= max_pages:
        body = (
            f"<{container}><Include>true</Include>"
            f"<Pagination><EntriesPerPage>{page_size}</EntriesPerPage>"
            f"<PageNumber>{page}</PageNumber></Pagination>"
            + (f"<Sort>{sort}</Sort>" if sort else "")
            + f"</{container}>"
            "<DetailLevel>ReturnAll</DetailLevel>"
        )
        root = _call("GetMyeBaySelling", token, body)
        cont = _find(root, container)
        if cont is None:
            return
        yield cont
        total_pages = _int(cont, "PaginationResult/TotalNumberOfPages", 1)
        if page >= max(1, total_pages):
            return
        page += 1


def _my_ebay_ids(token: str, container: str, sort: str,
                 limit: Optional[int], max_pages: int) -> list[str]:
    """Item ids from one GetMyeBaySelling container (ActiveList / UnsoldList /
    SoldList), page by page. SoldList nests items inside order transactions
    rather than a flat ItemArray, so ids are swept from every ItemID element
    under the container (deduped, order kept)."""
    ids: list[str] = []
    seen: set[str] = set()
    for cont in _my_ebay_pages(token, container, sort, max_pages):
        # EXACT tag match: a suffix test also catches <OrderLineItemID>, whose
        # value is "<itemId>-<transactionId>". Those aren't item ids, and eBay
        # rejected every one of them ("Input data for tag <ItemID> is invalid")
        # — 50 bogus GetItem calls per sold-list sync.
        page_ids = [el.text.strip() for el in cont.iter()
                    if _name(el) == "ItemID" and el.text and el.text.strip()]
        for i in page_ids:  # dedupe as we go — a multi-qty sale repeats its id
            if i not in seen:
                seen.add(i)
                ids.append(i)
        if not page_ids or (limit is not None and len(ids) >= limit):
            break
    return ids[:limit] if limit is not None else ids


def active_listing_ids(token: str, limit: Optional[int] = None,
                       max_pages: int = _MAX_PAGES) -> list[str]:
    """Every ACTIVE listing id on the connected account, oldest page first.

    GetMyeBaySelling's ActiveList is the authoritative "what's live in my
    store" view — it includes listings created anywhere, not just by us.
    `limit` stops the walk as soon as that many ids are in hand, so a caller
    that only wants the first N doesn't pay for pages it will discard."""
    return _my_ebay_ids(token, "ActiveList", "TimeLeft", limit, max_pages)


def unsold_listing_ids(token: str, limit: Optional[int] = None,
                       max_pages: int = _MAX_PAGES) -> list[str]:
    """Listings that ENDED WITHOUT SELLING (eBay keeps ~90 days of these) —
    the store's inactive pile, importable so it mirrors here too."""
    return _my_ebay_ids(token, "UnsoldList", "", limit, max_pages)


def sold_sales(token: str, limit: Optional[int] = None,
               max_pages: int = _MAX_PAGES) -> dict[str, dict]:
    """What the recently-sold listings ACTUALLY brought in, keyed by item id:
    {item_id: {"price", "currency", "quantity", "sold_at"}}.

    The transaction is the only place the real money appears. An accepted Best
    Offer settles below the asking price and eBay never moves the item's own
    price to match, so a sold record built from GetItem alone reports what the
    seller ASKED — which is how a $76.50 sale showed up in the app as $89.99.
    SoldList nests one <Transaction> per sale under OrderTransactionArray, and
    TransactionPrice is the per-unit amount the buyer actually paid.

    Several transactions can share an item id (a multi-quantity listing sold
    in separate orders): quantities add up, and the most recent transaction
    owns the headline price and date.
    """
    out: dict[str, dict] = {}
    for cont in _my_ebay_pages(token, "SoldList", "", max_pages):
        found = 0
        for tx in cont.iter():
            if _name(tx) != "Transaction":
                continue
            item_id = _text(tx, "Item/ItemID")
            if not item_id:
                continue
            found += 1
            price_el = _find(tx, "TransactionPrice")
            price = _float(tx, "TransactionPrice")
            currency = (price_el.get("currencyID") or "") if price_el is not None else ""
            qty = max(1, _int(tx, "QuantityPurchased", 1))
            # CreatedDate is when the sale happened; PaidTime only exists once
            # the buyer has paid, so it can't be the primary signal.
            sold_at = _text(tx, "CreatedDate") or _text(tx, "PaidTime")
            prior = out.get(item_id)
            if prior is None:
                out[item_id] = {"price": price, "currency": currency,
                                "quantity": qty, "sold_at": sold_at}
                continue
            prior["quantity"] += qty
            # eBay's timestamps are ISO-8601 UTC ("2026-08-12T18:04:11.000Z"),
            # so a plain string compare orders them correctly.
            if sold_at and sold_at > (prior.get("sold_at") or ""):
                prior["sold_at"] = sold_at
                if price is not None:
                    prior["price"] = price
                    prior["currency"] = currency
        if not found or (limit is not None and len(out) >= limit):
            break
    return out


def _auction_ends_at(item: ET.Element) -> str:
    """When this listing stops taking bids, as eBay's ISO-8601 UTC instant —
    "" for anything that is not an auction.

    The type test is the whole point. eBay reports ListingDetails/EndTime for
    every active listing, and on a fixed-price one it is the Good 'Til
    Cancelled renewal date: a month out, moved by eBay itself, and nothing
    anybody is racing. A countdown drawn from that would be a deadline the
    app invented. An auction's EndTime is the real thing — the second the
    highest bid wins — so it is the only one carried.

    The instant, not eBay's TimeLeft duration ("P1DT5H12M30S"), which is only
    true as of the moment the response left eBay: a clock started from it
    runs slow by however long the sweep, the cache and the page load took,
    and this one is read again by a browser minutes later.
    """
    if not _is_auction_type(_text(item, "ListingType")):
        return ""
    return _text(item, "ListingDetails/EndTime")


# One sweep of the active list wants the whole list and nothing else from it,
# so it takes eBay's maximum page size rather than the gentler _PAGE_SIZE the
# id walks use: 25 pages of 200 reaches 5,000 live listings instead of 2,500.
_SWEEP_PAGE_SIZE = 200


def active_listing_counts(token: str, max_pages: int = _MAX_PAGES,
                          status: Optional[dict] = None) -> dict[str, dict]:
    """{item_id: {"watchers": n, "offers_received": n, "bids": n,
    "high_bid": float|None, "bid_currency": str, "ends_at": str}} for every
    active listing on the account. Backs the metrics overlay — the Sell APIs
    expose none of these numbers, and routing the call through here keeps the
    endpoint env-aware (sandbox vs production) with the shared error handling.

    ONE walk carries all of them, because one response already does:
    WatchCount, BestOfferDetails/BestOfferCount, SellingStatus/BidCount and
    ListingDetails/EndTime sit on the same <Item>. Asking twice would spend
    two of the account's Trading calls on a response we already had.

    `bids` is eBay's BidCount — how many bids an AUCTION has taken, which is
    the auction's own version of "a buyer is waiting": unlike a Best Offer a
    bid needs no answer, but it is the moment the listing stops being an
    item nobody wanted and starts being a sale in progress, and the grid
    lifts it to the top for exactly that reason. A Buy It Now listing has
    no bids and reports 0. `high_bid` is SellingStatus/CurrentPrice, and it
    is only read once there IS a bid: on an auction with none CurrentPrice
    is the starting price, and on a fixed-price listing it is the price — a
    number a card would otherwise show as money somebody put down.

    `ends_at` is when the bidding stops, and it is what the card counts down
    to. Auctions only — see _auction_ends_at for why a fixed-price listing's
    EndTime is not a deadline.

    Pass a `status` dict to learn whether the walk finished: it gets
    {'complete': bool}, false when eBay says there are more pages of active
    listings than `max_pages` allows. Callers fill a missing listing in as
    "0 watchers", which is only true of a listing the sweep actually reached —
    past the page cap the honest answer is that nothing is known. The same
    goes for its offers.

    `offers_received` is eBay's BestOfferCount, and it is exactly what its
    name says — how many Best Offers the listing has RECEIVED, not how many
    are still waiting on an answer. A declined offer from last week still
    counts here. So it is never shown to anyone; it decides which listings are
    worth asking `pending_offers` about, and for that its reliable half — zero
    means no offers of any kind, ever — is the half that covers most of a
    store.
    """
    out: dict[str, dict] = {}
    complete = False
    page = 1
    while page <= max_pages:
        body = (
            "<ActiveList><Include>true</Include>"
            f"<Pagination><EntriesPerPage>{_SWEEP_PAGE_SIZE}</EntriesPerPage>"
            f"<PageNumber>{page}</PageNumber></Pagination></ActiveList>"
            "<DetailLevel>ReturnAll</DetailLevel>"
        )
        root = _call("GetMyeBaySelling", token, body)
        cont = _find(root, "ActiveList")
        if cont is None:
            # eBay answered without the container: the account has no active
            # listings to walk, so the sweep is over and it is over honestly.
            complete = True
            break
        items = _findall(cont, "ItemArray/Item")
        for item in items:
            iid = _text(item, "ItemID")
            if iid:
                bids = _int(item, "SellingStatus/BidCount")
                price_el = _find(item, "SellingStatus/CurrentPrice") if bids else None
                out[iid] = {
                    "watchers": _int(item, "WatchCount"),
                    "offers_received": _int(item, "BestOfferDetails/BestOfferCount"),
                    "bids": bids,
                    "high_bid": _float(item, "SellingStatus/CurrentPrice") if bids else None,
                    "bid_currency": ((price_el.get("currencyID") or "")
                                     if price_el is not None else ""),
                    "ends_at": _auction_ends_at(item),
                }
        total_pages = _int(cont, "PaginationResult/TotalNumberOfPages", 1)
        if page >= max(1, total_pages) or not items:
            complete = True
            break
        page += 1
    if not complete:
        log.warning("active-list sweep stopped at the %d-page cap with more "
                    "active listings to read; %d listings covered",
                    max_pages, len(out))
    if status is not None:
        status["complete"] = complete
    return out


# eBay's BestOffer.Status, as GetBestOffers reports it. "Pending" is the only
# value that means a buyer is waiting on the seller: Accepted, Declined,
# Expired, Retracted and Countered are all offers somebody has already dealt
# with, and a badge built from those would call a week-old decline an offer
# needing an answer.
_PENDING = "pending"


def _summarize_offers(offers: list[ET.Element]) -> dict:
    """Fold a listing's BestOffer elements into the one line a card can show.

    {"count": n, "top": float|None, "currency": str, "expires_at": str} —
    `top` is the best money on the table right now, `expires_at` the SOONEST
    deadline among the pending offers (the one that runs out first is the one
    worth knowing about). Both are absent when eBay named neither.

    Filtered on Pending regardless of what the request asked for: eBay's
    request filter and its response status are two different enumerations, and
    the claim being made downstream — a buyer is waiting — should rest on the
    field that actually states it.
    """
    count = 0
    top: Optional[float] = None
    currency = ""
    expires = ""
    for offer in offers:
        if _text(offer, "Status").strip().lower() != _PENDING:
            continue
        count += 1
        price = _float(offer, "Price")
        if price is not None and (top is None or price > top):
            top = price
            price_el = _find(offer, "Price")
            currency = (price_el.get("currencyID") or "") if price_el is not None else ""
        # ISO-8601 UTC, so a string compare orders them.
        exp = _text(offer, "ExpirationTime")
        if exp and (not expires or exp < expires):
            expires = exp
    return {"count": count, "top": top, "currency": currency,
            "expires_at": expires}


def pending_offers(token: str, item_id: str) -> dict:
    """The Best Offers on ONE listing that are still waiting on the seller.

    The fallback shape of the question — see `all_pending_offers` for the one
    that answers the whole account in a single call.
    """
    root = _call("GetBestOffers", token,
                 f"<ItemID>{_esc(item_id)}</ItemID>"
                 "<BestOfferStatus>Active</BestOfferStatus>")
    return _summarize_offers(_findall(root, "BestOfferArray/BestOffer"))


# One unscoped GetBestOffers page. eBay pages this like every other list call;
# a seller with more than a page of listings-with-offers is rare enough that
# the cap exists only so a broken PaginationResult can't spin forever.
_OFFERS_PAGE_SIZE = 100
_OFFERS_MAX_PAGES = 10


def all_pending_offers(token: str, max_pages: int = _OFFERS_MAX_PAGES,
                       status: Optional[dict] = None) -> dict[str, dict]:
    """{item_id: pending-offer summary} for EVERY listing on the account.

    GetBestOffers with no ItemID is the whole feature in one call: eBay returns
    each listing that currently has Best Offers, in an `ItemBestOffersArray`,
    and answers for the entire store at once. Asked per listing instead, the
    question needs a shortlist to keep the call count sane, and the only field
    available to build one from is `BestOfferCount` — which counts offers
    RECEIVED, settled ones included. Ranking by it puts a listing whose nine
    offers were all declined months ago ahead of the one with a single offer
    waiting right now, which is the exact opposite of what the shortlist is
    for. Asking once, unscoped, removes the shortlist and the ranking with it.

    `status` (out) takes {'answered': bool, 'complete': bool}. `answered` is
    whether eBay's reply was recognisably a Best Offers response at all — the
    `ItemBestOffersArray` container is present, empty or not. Only then may a
    caller read a listing's ABSENCE from the result as "nobody is waiting on
    it"; a reply we could not parse must not be turned into that claim about
    every listing in the store. `complete` is whether the walk reached the
    last page, so listings past a truncated walk stay unknown too.
    """
    out: dict[str, dict] = {}
    answered = False
    complete = False
    page = 1
    while page <= max_pages:
        root = _call("GetBestOffers", token,
                     "<BestOfferStatus>Active</BestOfferStatus>"
                     f"<Pagination><EntriesPerPage>{_OFFERS_PAGE_SIZE}"
                     f"</EntriesPerPage><PageNumber>{page}</PageNumber>"
                     "</Pagination>")
        container = _find(root, "ItemBestOffersArray")
        if container is None:
            # Not a shape we recognise — eBay omits the container for an
            # account with no offers at all, and an unsupported or changed
            # response looks the same from here. Either way this call has told
            # us nothing we may state as fact, so it says exactly that.
            break
        answered = True
        groups = _findall(root, "ItemBestOffersArray/ItemBestOffers")
        for group in groups:
            iid = _text(group, "Item/ItemID")
            if not iid:
                continue
            summary = _summarize_offers(_findall(group, "BestOfferArray/BestOffer"))
            if summary["count"]:
                out[iid] = summary
        total_pages = _int(root, "PaginationResult/TotalNumberOfPages", 1)
        if page >= max(1, total_pages) or not groups:
            complete = True
            break
        page += 1
    if answered and not complete:
        log.warning("best-offer walk stopped at the %d-page cap; %d listings "
                    "with offers read", max_pages, len(out))
    if status is not None:
        status.update({"answered": answered, "complete": complete})
    return out


def get_listing(token: str, item_id: str) -> dict:
    """Full detail for one listing, mapped to this app's Listing shape."""
    body = (
        f"<ItemID>{_esc(item_id)}</ItemID>"
        "<DetailLevel>ReturnAll</DetailLevel>"
        "<IncludeItemSpecifics>true</IncludeItemSpecifics>"
    )
    root = _call("GetItem", token, body)
    item = _find(root, "Item")
    if item is None:
        raise TradingError(f"eBay returned no details for listing {item_id}.")
    return _item_to_listing(item)


# --- the seller's own store shelves -----------------------------------------

# eBay's own words when the account simply has no Store. That is not a failure
# — this feature has nothing to offer such a seller — so it is answered as
# "no store" rather than raised. Matched on WORDING, deliberately: eBay
# returns several codes here across sites and versions, and inventing a code
# table we cannot verify would turn a seller with no store into an error
# banner. Anything that does not read like this is re-raised, so a real
# failure (an expired token, a rate limit) still reaches the caller as one.
_NO_STORE = re.compile(
    r"(not (found|eligible)|does ?n[o']t (have|exist)|no .{0,12}store|"
    r"not a store (owner|subscriber)|store subscription)", re.I)


class NoStore(TradingError):
    """The account has no eBay Store, so there are no shelves to file into."""


_NO_STORE_MESSAGE = ("This eBay account doesn't have a Store, so it has "
                     "no store categories.")


# eBay names a shelf `CustomCategory` at the top of the store and
# `ChildCategory` everywhere below it — the same type, a different tag per
# level. Walking only the first drops every nested shelf, which is most of a
# real store's structure.
_SHELF_TAGS = ("CustomCategory", "ChildCategory")


def _custom_categories(node: ET.Element, parent: str = "",
                       level: int = 1) -> list[dict]:
    """One level of store shelves and everything under it, flattened.

    Each entry carries the full path as the seller reads it in their store's
    nav, because that is what the picker shows and what the matcher scores.
    eBay allows three levels; the walk does not assume it.
    """
    out: list[dict] = []
    for child in node:
        if _name(child) not in _SHELF_TAGS:
            continue
        cid = _text(child, "CategoryID").strip()
        name = _text(child, "Name").strip()
        if not cid or not name:
            continue
        path = f"{parent} > {name}" if parent else name
        out.append({"id": cid, "name": name, "path": path, "level": level})
        out.extend(_custom_categories(child, path, level + 1))
    return out


def store_categories(token: str) -> list[dict]:
    """The seller's store shelves, flattened, most-general first.

    Raises NoStore when the account has no eBay Store — the common case, and
    not an error. `CategoryStructureOnly` keeps the response to the tree
    rather than the whole storefront (theme, logo, subscription level), which
    is all this app has any use for.
    """
    body = "<CategoryStructureOnly>true</CategoryStructureOnly>"
    try:
        root = _call("GetStore", token, body)
    except TradingError as exc:
        if _NO_STORE.search(f"{exc} {getattr(exc, 'detail', '')}"):
            raise NoStore(_NO_STORE_MESSAGE) from exc
        raise
    store = _find(root, "Store")
    if store is None:
        raise NoStore(_NO_STORE_MESSAGE)
    # An Element's truth is its child count (and that test is deprecated):
    # a CustomCategories with nothing in it falls back to the Store, as before.
    custom = _find(store, "CustomCategories")
    cats = _custom_categories(custom if custom is not None and len(custom) else store)
    log.info("trading: GetStore -> %d store categories", len(cats))
    return cats


def item_id_for_sku(token: str, sku: str) -> str:
    """The item id of the listing carrying this SKU, or "".

    After a publish whose response never arrived, this answers "did that
    listing actually go up, and what is it?" without guessing from titles.

    GetItem accepts SKU in place of ItemID only for listings created with
    InventoryTrackingMethod=SKU, which is why build_add_item sets it on every
    fixed-price create. The previous version queried by
    InventoryTrackingNumber — not a GetItem input, and not an ItemType
    element either — so this recovery arm could never succeed and was in
    practice dead code. Never raises: a lookup failure just means "unknown".
    """
    if not sku:
        return ""
    try:
        root = _call("GetItem", token, f"<SKU>{_esc(sku)}</SKU>")
    except TradingError as exc:
        log.info("trading: no item for sku %s (%s)", sku, exc)
        return ""
    item = _find(root, "Item")
    return _text(item, "ItemID") if item is not None else ""


# The ErrorCodes eBay answers a GetItem with when there is no item to find.
# Deliberately short: a code that is not here reads "could not tell", which
# leaves an unknown publish unknown (safe), where a wrong entry here would
# let a create be sent again on the strength of a lookup that merely failed.
# To be confirmed against the sandbox for a lookup by SKU.
_NOT_FOUND_CODES = frozenset({"17"})


def find_by_sku(token: str, sku: str) -> tuple:
    """Whether eBay has a listing carrying this SKU, in three answers:
    ("found", item_id), ("absent",) when eBay said there is none, and
    ("error", reason) when the lookup itself could not tell -- a transport
    failure, a refused token, or an answer this client cannot read.

    item_id_for_sku answers "" for both of the last two, which is right for
    its callers (a "" leaves a lost publish unknown) and is not enough to
    ever settle one as "not created". This is that third answer.
    """
    if not sku:
        return ("error", "There is no key to look this listing up by.")
    try:
        root = _call("GetItem", token, f"<SKU>{_esc(sku)}</SKU>")
    except TradingError as exc:
        definite = not exc.unreachable and not exc.outcome_unknown
        if definite and set(exc.codes or []) & _NOT_FOUND_CODES:
            return ("absent",)
        log.info("trading: lookup by sku %s could not tell (%s)", sku, exc)
        return ("error", str(exc))
    item = _find(root, "Item")
    item_id = _text(item, "ItemID") if item is not None else ""
    if not item_id:
        return ("error", "eBay answered without naming a listing.")
    return ("found", item_id)


# --- finding a lost auction ---------------------------------------------------
#
# GetItem looks a SKU up only for a listing made with AddFixedPriceItem (or
# RelistFixedPriceItem) and InventoryTrackingMethod=SKU, which an auction
# cannot be. The seller's active list can find one: GetMyeBaySelling hands
# back each listing's SKU and start time, sorted newest first
# (StartTimeDescending), so a walk from the top reaches everything that went
# up since a create was sent and can stop there. GetSellerList's SKU filter
# would ask the same question more directly, but eBay deprecated it on
# November 30, 2026 (decommissioned June 30, 2027); GetMyeBaySelling carries
# no such notice and the store sync already depends on it.
#
# Small pages: the answer is almost always in the first few rows.
_RECENT_PAGE_SIZE = 25
_RECENT_MAX_PAGES = 8
# eBay stamps StartTime by its clock, the attempt was stamped by ours. Reading
# a little further back than the attempt costs a few rows; stopping short of
# it would call a listing absent that is merely a minute older than our clock.
_RECENT_CLOCK_SLACK = _dt.timedelta(minutes=15)


def _utc(raw: str) -> Optional[_dt.datetime]:
    """eBay's ISO-8601 instant ("2026-12-21T19:04:11.000Z") as an aware UTC
    datetime; None for anything else."""
    if not raw:
        return None
    try:
        when = _dt.datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return when if when.tzinfo else when.replace(tzinfo=_dt.timezone.utc)


def find_recent_by_sku(token: str, sku: str,
                       since: Optional[_dt.datetime] = None) -> tuple:
    """Whether a listing the seller has active on eBay carries this SKU,
    read from the active list newest first. The same three answers as
    find_by_sku:

      ("found", item_id)  a listing carries it;
      ("absent",)         the walk passed every listing that started since
                          `since` (less _RECENT_CLOCK_SLACK), or read the
                          whole active list, and none carries it;
      ("error", reason)   anything short of that: eBay could not be asked,
                          the list did not come back newest first, or more
                          listings went up since then than the walk reads.

    With no `since` there is nothing to stop at, so it never answers
    "absent": only "found" or "error". Sends nothing."""
    sku = (sku or "")[:50]
    if not sku:
        return ("error", "There is no key to look this listing up by.")
    floor = None
    if since is not None:
        if since.tzinfo is None:
            since = since.replace(tzinfo=_dt.timezone.utc)
        floor = since - _RECENT_CLOCK_SLACK
    previous: Optional[_dt.datetime] = None
    pages = 0
    total_pages = 1
    try:
        for cont in _my_ebay_pages(token, "ActiveList", "StartTimeDescending",
                                   _RECENT_MAX_PAGES,
                                   page_size=_RECENT_PAGE_SIZE):
            pages += 1
            total_pages = max(1, _int(cont, "PaginationResult/TotalNumberOfPages", 1))
            # Past the floor, the rest of the page (already in hand) is still
            # read: "absent" rests on the order, and a list that came back in
            # some other order shows it within a page. Only a page that holds
            # up end to end lets the walk stop.
            crossed = False
            for item in _findall(cont, "ItemArray/Item"):
                if _text(item, "SKU") == sku:
                    item_id = _text(item, "ItemID")
                    if not item_id:
                        return ("error", "eBay answered without naming a listing.")
                    return ("found", item_id)
                started = _utc(_text(item, "ListingDetails/StartTime"))
                if started is None:
                    continue
                if previous is not None and started > previous:
                    log.warning("trading: active list not newest first "
                                "(%s after %s); can't tell about sku %s",
                                started.isoformat(), previous.isoformat(), sku)
                    return ("error", "eBay's list of your listings didn't come "
                                     "back in order.")
                previous = started
                if floor is not None and started < floor:
                    crossed = True
            if crossed:
                return ("absent",)
    except TradingError as exc:
        log.info("trading: recent lookup by sku %s could not tell (%s)", sku, exc)
        return ("error", str(exc))
    if floor is None:
        return ("error", "No listing on the first pages carries this key.")
    if pages == 0 or pages >= total_pages:
        # eBay answered and there is no further page: every active listing has
        # been read (none at all when it sent no list), and none carries it.
        return ("absent",)
    return ("error", "More listings went up since then than this reads.")


def find_created(token: str, listing: Listing, sku: str,
                 since: Optional[_dt.datetime] = None) -> tuple:
    """found / absent / error for a create of `listing` sent under `sku`:
    GetItem by SKU for fixed price (tracked by SKU since the create), the
    active list for an auction (find_recent_by_sku). `since` is when that
    create was sent; only the auction walk uses it."""
    if _is_auction_listing(listing):
        return find_recent_by_sku(token, sku, since)
    return find_by_sku(token, sku)


def item_id_for_created(token: str, listing: Listing, sku: str,
                        since: Optional[_dt.datetime] = None) -> str:
    """item_id_for_sku for either format: the item id of the listing a
    create of `listing` under `sku` made, or "" (not found, or couldn't
    tell). Never raises."""
    if not _is_auction_listing(listing):
        return item_id_for_sku(token, sku)
    found = find_recent_by_sku(token, sku, since)
    return found[1] if found[0] == "found" else ""


def aspect_groups(listing: Listing, sending_specifics: bool
                  ) -> list[tuple[str, list[str]]]:
    """The listing's item specifics as (name, values) pairs, ready to send.

    Shared by this client's <ItemSpecifics> and the Listing API's
    `product.aspects` (services/ebay_listing_api.py), so the two can never
    disagree about which aspects a listing carries. Plain strings: each
    caller escapes for its own wire format.

    `sending_specifics` is whether the request carries the specifics at all.
    False returns nothing, brand included -- see the comment below.
    """
    specifics = ([s for s in listing.item_specifics
                  if s.name.strip() and s.value.strip()]
                 if sending_specifics else [])
    # CRITICAL: identify, the maker double-check, and the editor's Brand field
    # all write the brand to listing.brand — not to a specifics row. The old
    # Inventory path seeded the Brand aspect from it (services/ebay.py); this
    # Trading path must too, or every publish goes out brand-less: invisible
    # to brand filters and rejected outright in Brand-required categories.
    # First value only — Brand is a SINGLE-value aspect on eBay.
    #
    # Gated on `sending_specifics` with everything else. Outside the gate — as
    # this was — a listing with a brand put a one-row <ItemSpecifics> into
    # EVERY revise, however unrelated the edit: the gate above emptied the
    # list and this filled it straight back in. Two harms, and the second
    # locked sellers out of their own listings:
    #
    #   * <ItemSpecifics> on a revise REPLACES the aspect set. A price edit
    #     was quietly overwriting the live listing's specifics with a
    #     one-aspect snapshot — the clobber-by-omission that `only` exists to
    #     prevent, arriving through the one field that skipped it.
    #   * eBay freezes item specifics while a Best Offer is pending (or an
    #     auction has a bid, or ends within 12 hours) and refuses any revise
    #     carrying them. So on a listing with a brand and an offer waiting,
    #     every save failed — a price, a title, anything — and the seller was
    #     told an item specific was missing.
    if sending_specifics and listing.brand and not any(
            s.name.strip().lower() == "brand" for s in specifics):
        specifics.insert(0, ItemSpecific(
            name="Brand", value=listing.brand.split(",")[0].strip()[:65]))
    # One entry PER NAME, with every value under it. A multi-select aspect
    # (eBay's item-specifics checkboxes: Features, Style, Season...) holds
    # several values and reaches us as several rows — sending those as
    # separate names is a duplicate-name error that rejects the whole
    # publish, so group them here instead.
    grouped: dict[str, list[str]] = {}
    for s in specifics:
        # Cleaned the way _esc cleans (characters XML can't carry), so two
        # names that would reach eBay as the same name are one name here.
        values = grouped.setdefault(_xml_text(s.name.strip()[:40]), [])
        value = _xml_text(s.value.strip()[:65])
        # eBay caps an aspect at 30 values; exact repeats never earn a slot.
        if value not in values and len(values) < 30:
            values.append(value)
    return list(grouped.items())[:60]


def _item_fields(listing: Listing, image_urls: Optional[list[str]] = None,
                 only: Optional[set[str]] = None) -> list[str]:
    """The <Item> children shared by create and revise: the listing's content.

    `only` restricts the output to the named Listing fields, and is how a
    revise stays minimal. A create passes None and sends everything, because
    it has no remote state to overwrite.

    Every field this omits on a revise is a field eBay keeps as it is. Every
    field it INCLUDES is one eBay overwrites — with a value this app may have
    read weeks ago. That is the difference between "update the price" and
    "replace the listing with my copy of it".
    """
    def wanted(name: str) -> bool:
        return only is None or name in only

    parts: list[str] = []
    if listing.title and wanted("title"):
        parts.append(f"<Title>{_esc(listing.title[:TITLE_MAX_CHARS])}</Title>")
    # The editor has had a Subtitle field all along and this never emitted one,
    # so a seller who typed a subtitle got no subtitle and no explanation. It
    # is a paid eBay listing upgrade (SubtitleFee), which is why it is sent
    # only when the seller actually filled the field in -- and why the editor
    # now says so where they type it.
    #
    # Only when non-empty: an empty <SubTitle/> is not "no subtitle". On a
    # revise it is a request to REMOVE one, which is a different thing to say.
    if listing.subtitle and wanted("subtitle"):
        parts.append(f"<SubTitle>{_esc(listing.subtitle[:SUBTITLE_MAX_CHARS])}"
                     "</SubTitle>")
    if listing.description and wanted("description"):
        parts.append("<Description>"
                     f"{_cdata(_description_html(listing.description))}"
                     "</Description>")
    if listing.category_id and wanted("category_id"):
        parts.append("<PrimaryCategory><CategoryID>"
                     f"{_esc(listing.category_id)}</CategoryID></PrimaryCategory>")
    # The seller's own shelf in their eBay Store, which is a different thing
    # from the site category above: eBay files the listing under it in the
    # store's left-hand nav. Sent only when the listing carries one -- an
    # empty <StoreCategoryID> is not "leave it where it is", and on a revise
    # eBay reads 0 as "move it back to the top level".
    if listing.store_category_id and wanted("store_category_id"):
        parts.append("<Storefront><StoreCategoryID>"
                     f"{_esc(listing.store_category_id)}</StoreCategoryID></Storefront>")
    cond_id = _CONDITION_TO_ID.get((listing.condition or "").upper())
    # The descriptors are the other half of the condition -- eBay checks a
    # grade against the ConditionID in the SAME request -- so an edit to
    # either sends both. A revise carrying a new grade without its condition
    # is a request eBay can refuse, and one carrying a new condition without
    # its descriptors is one it will.
    sending_condition = wanted("condition") or wanted("condition_descriptors")
    if cond_id and sending_condition:
        parts.append(f"<ConditionID>{cond_id}</ConditionID>")
    if listing.condition_descriptors and sending_condition:
        descriptors = _condition_descriptors_xml(listing.condition_descriptors)
        if descriptors:
            parts.append(descriptors)
    if listing.condition_description and wanted("condition_description"):
        parts.append("<ConditionDescription>"
                     f"{_esc(listing.condition_description[:1000])}</ConditionDescription>")
    # Is this request carrying the listing's specifics at all? A create always
    # does; a revise only when the seller edited them (`brand` counts — it is
    # emitted as the Brand aspect, so it lives in the same block).
    groups = aspect_groups(listing, wanted("item_specifics") or wanted("brand"))
    if groups:
        rows = "".join(
            f"<NameValueList><Name>{_esc(name)}</Name>"
            + "".join(f"<Value>{_esc(v)}</Value>" for v in values)
            + "</NameValueList>"
            for name, values in groups)
        parts.append(f"<ItemSpecifics>{rows}</ItemSpecifics>")
    # PictureDetails REPLACES the listing's whole photo set, so sending it on
    # an unrelated edit silently discards anything the seller added on eBay
    # since the last sync.
    if image_urls and (wanted("image_urls") or wanted("images")):
        urls = "".join(f"<PictureURL>{_esc(u)}</PictureURL>" for u in image_urls[:24])
        parts.append(f"<PictureDetails>{urls}</PictureDetails>")
    # The listing's video, by the id eBay minted for it when the bytes were
    # uploaded through the Media API (services/ebay_video.py). There is no
    # <VideoURL>: a video eBay has not already been handed cannot be named
    # here at all, which is why the upload happens long before the publish.
    #
    # Same replace-the-whole-set rule as PictureDetails above, and the same
    # gate on the seller having actually edited it -- eBay reads
    # <VideoDetails> on a revise as the listing's complete video set, so
    # sending it on an unrelated edit is how a video added in Seller Hub
    # would quietly disappear.
    if wanted("videos"):
        ids = video_ids(listing)
        if ids:
            parts.append("<VideoDetails>"
                         + "".join(f"<VideoID>{_esc(v)}</VideoID>" for v in ids)
                         + "</VideoDetails>")
    return parts


def video_ids(listing: Listing) -> list[str]:
    """The eBay video ids this listing may be published with.

    Held apart from the XML so the publish path can ask the same question the
    request answers -- "is there a video to send yet?" -- without building a
    payload. Two rules, both eBay's:

      * only a video eBay has actually accepted has an id, and only the
        statuses in SENDABLE_STATUSES may be sent. A BLOCKED or failed video
        still has an id, and naming it rejects the whole publish rather than
        producing a listing without a video.
      * at most MAX_VIDEOS. The schema repeats <VideoID> and eBay's limit is
        one; past it eBay ignores the extras silently, which is indis-
        tinguishable from the app having dropped them.
    """
    out = []
    for video in (listing.videos or []):
        status = (video.status or "").strip().upper()
        # A video uploaded before this app recorded statuses carries "" and is
        # sent: eBay would not have given it an id otherwise.
        if video.ebay_video_id and (
                not status or status in ebay_video.SENDABLE_STATUSES):
            out.append(video.ebay_video_id)
        if len(out) >= MAX_VIDEOS:
            break
    return out


# eBay's ListingDuration tokens for a Chinese auction. The model stores the
# editor's own spelling (DAYS_10); eBay wants Days_10, and its own spelling is
# the only one it accepts.
_AUCTION_DURATIONS = {
    "DAYS_1": "Days_1", "DAYS_3": "Days_3", "DAYS_5": "Days_5",
    "DAYS_7": "Days_7", "DAYS_10": "Days_10",
}
_DEFAULT_AUCTION_DURATION = "Days_7"


def _auction_duration(listing: Listing) -> str:
    """The duration the seller chose, in eBay's spelling.

    This was hard-coded to Days_7 while the editor offered 1/3/5/7/10 days —
    so a seller who picked ten days got a seven-day auction, and nothing said
    so. An unrecognised value falls back rather than being passed through: a
    stale client or a hand-edited record must not produce a listing eBay
    rejects outright, and seven days is both eBay's default and what this
    always sent.

    Days_10 carries eBay's AuctionLengthFee, which is why the editor now says
    so next to the choice.
    """
    chosen = str(listing.auction_duration or "").strip().upper()
    return _AUCTION_DURATIONS.get(chosen, _DEFAULT_AUCTION_DURATION)


def _whole_inches(value) -> int:
    """A package dimension as eBay wants it: a whole number of inches.

    Rounded UP, not truncated. `int(10.5)` is 10, and a 10.5-inch item does
    not fit in a 10-inch box — on calculated postage that under-declaration
    is money the seller pays out of the sale, on every sale. Rounding up
    costs the buyer pennies and is the side to be wrong on.

    Floored at 0 so a nonsense value cannot reach eBay: the caller only emits
    the dimensions when all three are truthy, so a negative one becomes 0 and
    takes the whole container out of the request rather than being sent.
    """
    return max(0, int(math.ceil(float(value or 0))))


def _package_details(listing: Listing) -> str:
    """ShippingPackageDetails — eBay needs a weight for calculated shipping."""
    # One total in ounces, then split -- the way preflight weighs it.
    # int(package_weight_lb) dropped a fraction of a pound: 1.5 lb went out as
    # 1 lb 0 oz, half a pound under the box, on calculated postage.
    total_oz = round(float(listing.package_weight_lb or 0) * 16
                     + float(listing.package_weight_oz or 0), 1)
    if total_oz <= 0:
        return ""
    lb, oz = divmod(total_oz, 16)
    lb, oz = int(lb), round(oz, 1)
    # Rounded FIRST, then gated on the rounded values. Gating on the raw ones
    # let a nonsense entry through as a zero dimension: -5 is truthy, so the
    # container was emitted and the floor turned it into
    # <PackageLength>0</PackageLength>, which is a claim about the box rather
    # than the absence of one.
    length = _whole_inches(listing.package_length_in)
    width = _whole_inches(listing.package_width_in)
    depth = _whole_inches(listing.package_height_in)
    dims = ""
    if length and width and depth:
        dims = (f"<PackageLength>{length}</PackageLength>"
                f"<PackageWidth>{width}</PackageWidth>"
                f"<PackageDepth>{depth}</PackageDepth>")
    return ("<ShippingPackageDetails>"
            f"<WeightMajor unit=\"lbs\">{lb}</WeightMajor>"
            f"<WeightMinor unit=\"oz\">{oz:g}</WeightMinor>"
            f"{dims}</ShippingPackageDetails>")


def create_listing(token: str, listing: Listing, image_urls: list[str],
                   policies: Optional[dict] = None,
                   postal_code: str = "",
                   idempotency_key: str = "",
                   best_offer: bool = False,
                   best_offer_terms: Optional[dict] = None,
                   international_shipping: bool = False) -> dict:
    """Publish a NEW listing through the Trading API.

    This is what keeps a listing editable everywhere. A listing published via
    the Sell Inventory API becomes "inventory-based", and eBay then refuses to
    edit it anywhere but the tool that created it — Seller Hub says
    "Inventory-based listing management is not currently supported by this
    tool." A Trading-API listing is an ordinary listing the seller can edit in
    Seller Hub, the eBay app, or here.

    `policies` carries the seller's business-policy ids (fulfillment/payment/
    return); with those set eBay takes shipping, payment, and returns from the
    profiles, so they don't have to be spelled out per listing.

    `idempotency_key` makes this call safe to repeat. Creating a listing is the
    one operation here that isn't naturally idempotent — a second call means a
    second live listing, which is both a duplicate on the seller's account and
    an eBay policy problem. The key rides along two ways: as UUID, which eBay
    checks against calls it has already processed (answering error 488 with
    the item id the first attempt produced), and (fixed-price only) as
    Item.SKU alongside InventoryTrackingMethod=SKU, which is what makes the
    listing findable by GetItem afterwards -- so a caller that loses the
    response can still find what it made. A collision raises
    AlreadyListedError instead of duplicating. Pass "" to opt out.

    `best_offer` enables Best Offer on the new listing; `best_offer_terms`
    carries the seller's auto-accept / auto-decline limits, if any — see
    build_add_item. `international_shipping` opts it into eBay International
    Shipping — likewise.
    """
    if not postal_code:
        # eBay's own words for this are "Your item's location was not filled
        # in" — accurate but useless to a seller who never saw a location
        # field. Say what to actually do instead of letting the call fail.
        raise TradingError(
            "eBay needs to know where this ships from. Add your ship-from ZIP "
            "under Settings → Shipping and publish again.")
    call, body = build_add_item(listing, image_urls, policies, postal_code,
                                idempotency_key, best_offer=best_offer,
                                best_offer_terms=best_offer_terms,
                                international_shipping=international_shipping)
    try:
        root = _call(call, token, body)
    except TradingError as exc:
        if idempotency_key and _is_duplicate_rejection(exc):
            # eBay has already processed this exact publish. Surfacing its raw
            # wording ("UUID has already been used") would read as a failure to
            # a seller whose listing is in fact live.
            log.info("trading: %s refused as already-listed (key=%s, code=%s)",
                     call, idempotency_key, exc.code)
            raise AlreadyListedError(
                "This listing was already published to eBay.", code=exc.code,
                item_id=_item_id_in_error(str(exc)),
                detail=getattr(exc, "detail", "")) from exc
        raise
    item_id = _text(root, "ItemID")
    if not item_id:
        # eBay made a listing and didn't say which. Unknown, not refused: a
        # refusal settles the publish attempt as failed and lets the seller
        # publish a second listing; unknown has the ledger look for this one
        # by its SKU before anything is sent again (services/publish_attempts),
        # as the Listing API's create already did.
        log.warning("trading: %s succeeded with no item id (key=%s)",
                    call, idempotency_key or "(none)")
        raise UnknownOutcome(_UNNAMED_MESSAGE, call=call,
                             detail=f"{call} succeeded with no item id.")
    log.info("trading: %s ok item=%s", call, item_id)
    out = {"published": True, "listing_id": item_id,
           "view_url": f"https://www.ebay.com/itm/{item_id}"}
    # eBay retires categories and moves the listing to the current one on its
    # own (CategoryMappingAllowed, which this request always sets). When it
    # says so, follow it: the id in our record is the one every later revise,
    # aspect lookup and condition list is built from, and a stale one sends
    # all of them to a category the listing is no longer in.
    remapped = _text(root, "CategoryID")
    if remapped and remapped != (listing.category_id or "").strip():
        log.warning("trading: eBay remapped category %s -> %s (item %s)",
                    listing.category_id or "?", remapped, item_id)
        out["category_id"] = remapped
    return out


def _best_offer_prices(listing: Listing, terms: Optional[dict]) -> str:
    """The <ListingDetails> children for the seller's Best Offer limits, or "".

    `terms` is listing_sync.offers_terms: percentages of the asking price,
    0 when a limit is not set. eBay wants absolute amounts, so they are
    computed off THIS listing's price at publish and rounded to the cent --
    a later price edit on eBay does not move them, which the Settings copy
    says. eBay refuses a floor at or above the accept price, so an inverted
    pair sends the accept price alone rather than fail the whole publish on
    a pair the prefs route should already have refused.
    """
    accept, decline = best_offer_amounts(listing, terms)
    cur = _esc(listing.currency or config.EBAY_CURRENCY)
    out = ""
    if accept:
        out += (f'<BestOfferAutoAcceptPrice currencyID="{cur}">{accept:.2f}'
                "</BestOfferAutoAcceptPrice>")
    if decline:
        out += (f'<MinimumBestOfferPrice currencyID="{cur}">{decline:.2f}'
                "</MinimumBestOfferPrice>")
    return out


def best_offer_amounts(listing: Listing, terms: Optional[dict]
                       ) -> tuple[float, float]:
    """(auto-accept, auto-decline) as amounts off this listing's price, each
    0.0 when it is not to be sent. The rules are _best_offer_prices', and
    the Listing API's bestOfferTerms (services/ebay_listing_api.py) asks the
    same question, so both read the answer from here.
    """
    t = terms or {}
    try:
        price = float(listing.price or 0)
        accept_pct = float(t.get("auto_accept_pct") or 0)
        decline_pct = float(t.get("auto_decline_pct") or 0)
    except (TypeError, ValueError):
        return 0.0, 0.0
    if price <= 0:
        return 0.0, 0.0
    accept = round(price * accept_pct / 100, 2) if 0 < accept_pct <= 100 else 0.0
    decline = round(price * decline_pct / 100, 2) if 0 < decline_pct <= 100 else 0.0
    if accept and decline and decline >= accept:
        log.warning("best offer: auto-decline %.2f is not below auto-accept "
                    "%.2f; sending the accept price alone", decline, accept)
        decline = 0.0
    # A limit at or above the asking price is not a limit eBay will take.
    return (accept if accept < price else 0.0,
            decline if decline < price else 0.0)


def build_add_item(listing: Listing, image_urls: list[str],
                   policies: Optional[dict] = None,
                   postal_code: str = "",
                   idempotency_key: str = "",
                   best_offer: bool = False,
                   best_offer_terms: Optional[dict] = None,
                   international_shipping: bool = False) -> tuple[str, str]:
    """(call name, <Item> XML) for a NEW listing.

    Exactly the body create_listing sends, built without touching the network
    or validating anything — so the dry-run preview and the real publish can
    never describe two different requests. An empty postal_code simply omits
    the element here; create_listing is what refuses to publish without one.

    `best_offer` turns eBay's Best Offer on for this listing — the seller's
    "Allow offers" account default (see listing_sync.offers_terms). On its
    own it is the whole of the feature: no MinimumBestOfferPrice and no
    BestOfferAutoAcceptPrice go with it, so every offer reaches the seller
    to answer. Those two prices are eBay's auto-decline / auto-accept
    thresholds, and they are sent ONLY when `best_offer_terms` carries the
    percentages the seller typed in Settings (_best_offer_prices turns them
    into amounts off this listing's price). Picking either on the seller's
    behalf would sell an item, or bin a buyer, at a number they never named,
    so an absent or empty terms dict still means no minimum.

    `international_shipping` opts this listing into eBay International
    Shipping — the seller's "Use eBay International Shipping" account switch
    (see listing_sync.international_shipping_enabled). Off sends NOTHING, not
    false: an explicit false would opt the listing OUT, and a seller enrolled
    on eBay whose listings went abroad before this switch existed must not
    lose that because they never touched a toggle.
    """
    fmt = (listing.listing_format or "FIXED_PRICE").upper()
    is_auction = _is_auction_listing(listing)
    parts = _item_fields(listing, image_urls)

    if is_auction:
        start = listing.auction_start_price or listing.price or 0
        parts.append(f"<StartPrice>{float(start):.2f}</StartPrice>")
        if fmt == "AUCTION_BIN" and listing.price:
            parts.append(f"<BuyItNowPrice>{float(listing.price):.2f}</BuyItNowPrice>")
        parts.append("<ListingType>Chinese</ListingType>"
                     f"<ListingDuration>{_auction_duration(listing)}"
                     "</ListingDuration>"
                     "<Quantity>1</Quantity>")
    else:
        parts.append(f"<StartPrice>{float(listing.price or 0):.2f}</StartPrice>")
        parts.append("<ListingType>FixedPriceItem</ListingType>"
                     "<ListingDuration>GTC</ListingDuration>"
                     f"<Quantity>{max(1, int(listing.quantity or 1))}</Quantity>")

    # Best Offer, fixed-price only. eBay does not offer it on auction-format
    # listings (a Chinese auction already has a bidding mechanism), and asking
    # for it there is a rejection of the whole publish rather than a listing
    # without offers — so an auction drafted while "Allow offers" is on still
    # publishes, as an ordinary auction. AUCTION_BIN is an auction too.
    if best_offer and not is_auction:
        parts.append("<BestOfferDetails><BestOfferEnabled>true"
                     "</BestOfferEnabled></BestOfferDetails>")
        limits = _best_offer_prices(listing, best_offer_terms)
        if limits:
            parts.append(f"<ListingDetails>{limits}</ListingDetails>")

    parts.append(f"<Country>{_esc(config.EBAY_MARKETPLACE_ID[-2:] or 'US')}</Country>")
    parts.append(f"<Currency>{_esc(listing.currency or config.EBAY_CURRENCY)}</Currency>")
    if postal_code:
        parts.append(f"<PostalCode>{_esc(postal_code)}</PostalCode>")
    parts.append("<CategoryMappingAllowed>true</CategoryMappingAllowed>")
    parts.append(_package_details(listing))

    if international_shipping:
        # ShippingDetails.GlobalShipping is the Trading API's per-listing
        # opt-in. The name is the Global Shipping Program's; eBay kept the
        # field when eBay International Shipping replaced GSP for US sellers,
        # the same way the Account API kept `globalShipping` on a fulfillment
        # policy (ebay_auth.fulfillment_body sets that one). Only this element
        # goes in the container: the postage services themselves come from
        # the SellerShippingProfile below, and naming them here as well would
        # be a second copy of the policy for eBay to reconcile.
        parts.append("<ShippingDetails><GlobalShipping>true</GlobalShipping>"
                     "</ShippingDetails>")

    p = policies or {}
    profiles = ""
    if p.get("fulfillment_policy_id"):
        profiles += ("<SellerShippingProfile><ShippingProfileID>"
                     f"{_esc(p['fulfillment_policy_id'])}</ShippingProfileID>"
                     "</SellerShippingProfile>")
    if p.get("payment_policy_id"):
        profiles += ("<SellerPaymentProfile><PaymentProfileID>"
                     f"{_esc(p['payment_policy_id'])}</PaymentProfileID>"
                     "</SellerPaymentProfile>")
    if p.get("return_policy_id"):
        profiles += ("<SellerReturnProfile><ReturnProfileID>"
                     f"{_esc(p['return_policy_id'])}</ReturnProfileID>"
                     "</SellerReturnProfile>")
    if profiles:
        parts.append(f"<SellerProfiles>{profiles}</SellerProfiles>")

    if idempotency_key:
        # SKU tracking, which is eBay's documented answer to "the response
        # never arrived — did the listing go up, and what is it?"
        #
        # This used to send <InventoryTrackingNumber>, which is not an element
        # of eBay's ItemType at all: AddFixedPriceItem ignores it, so the
        # "unique among the seller's active listings" second guard the code
        # promised never existed, and the GetItem lookup built on it could
        # never succeed. SKU + InventoryTrackingMethod=SKU is the real
        # pairing, and BOTH must be set on the create — ReviseFixedPriceItem
        # drops InventoryTrackingMethod, so it cannot be retrofitted later.
        # https://developer.ebay.com/support/kb-article?KBid=1462
        #
        # An auction carries the SKU too, as the plain seller label it is in
        # Seller Hub ("Custom label (SKU)"), without the tracking method, which
        # eBay documents for the fixed-price calls only. GetItem cannot look
        # an auction up by it; the seller's active list can, and that is how a
        # lost auction is found (find_recent_by_sku). The store sync reads it
        # off GetItem as well, so a lost auction comes home to its draft there
        # instead of importing as a second card.
        parts.append(f"<SKU>{_esc(idempotency_key[:50])}</SKU>")
        if not is_auction:
            parts.append("<InventoryTrackingMethod>SKU"
                         "</InventoryTrackingMethod>")
        parts.append(f"<UUID>{_esc(_uuid_form(idempotency_key))}</UUID>")

    call = "AddItem" if is_auction else "AddFixedPriceItem"
    return call, f"<Item>{''.join(parts)}</Item>"


# The dry-run twin of each create call. eBay validates the item exactly as it
# would on the real call — account holds, selling limits and listing content
# included — and creates nothing.
_VERIFY_CALL = {"AddItem": "VerifyAddItem",
                "AddFixedPriceItem": "VerifyAddFixedPriceItem"}


def verify_listing(token: str, listing: Listing, image_urls: list[str],
                   policies: Optional[dict] = None,
                   postal_code: str = "",
                   best_offer: bool = False,
                   best_offer_terms: Optional[dict] = None,
                   international_shipping: bool = False) -> None:
    """Ask eBay whether it WOULD accept this listing. Nothing is listed.

    Returns None when eBay says it would take it, and raises TradingError —
    with the same ErrorCode the real call would have produced — when it would
    not. That makes it the one way to settle what eBay's error 240 never says:
    whether a rejection belongs to the ACCOUNT or to this listing's wording.
    Ask twice with different wording and eBay answers by contradiction.

    No idempotency key rides along: this call mints nothing, so there is
    nothing to make repeatable, and a key here would only risk colliding with
    the real publish it is diagnosing.
    """
    call, body = build_add_item(listing, image_urls, policies, postal_code,
                                idempotency_key="", best_offer=best_offer,
                                best_offer_terms=best_offer_terms,
                                international_shipping=international_shipping)
    _call(_VERIFY_CALL[call], token, body)


# eBay's error codes for "you already sent this". Codes are matched first,
# with a text fallback so a code eBay adds later still lands here —
# duplicating a listing is worse than one publish reported as already-live.
#
# 21919188 is NOT one of them: it is "this listing would cause you to exceed
# the amount you can list" — the monthly SELLING LIMIT. Treating it as a
# duplicate submission sent the seller a warning that publishing again "could
# create a duplicate", when nothing had been created and the real fix is to
# ask eBay to raise the limit. (eBay's duplicate-LISTING-policy code is
# 21919067, which is a different thing again and not an idempotency signal.)
# 488 is eBay's actual duplicate-UUID code ("Duplicate UUID used."), and it
# was missing. 21916884/21916885 were in here and are NOT idempotency signals
# — they belong to eBay's item-CONDITION family (21916885 is "Dropped
# condition from Item specifics"; 21916886 is "Item condition definitions
# have changed"). Treating a condition rejection as a duplicate told the
# seller their listing was already live and swallowed the message saying what
# to fix, so it hid a problem they could have fixed in a few seconds.
#
# 21916752 is kept: it has been observed on this path and no evidence
# contradicts it. The text fallback below is the real safety net either way —
# it matches eBay's own duplicate wording whatever code arrives — which is
# also why removing the two condition codes loses no genuine coverage.
_DUPLICATE_CODES = {"488", "21916752"}
_DUPLICATE_TEXT = re.compile(
    r"(uuid|inventory\s*tracking\s*number).{0,60}?"
    r"(already\s+(been\s+)?(used|exists|specified)|not\s+unique|duplicate)"
    r"|duplicate.{0,30}(uuid|inventory\s*tracking)", re.I | re.S)
# eBay names the offending listing inside the message ("...already been used;
# ListedByRequestAppId=1, item ID=110040602158"). Prefer the number eBay
# actually LABELS as the item id: the bare fallback would happily adopt
# ListedByRequestAppId, and pointing the seller's record at another listing is
# worse than not recovering at all.
_ERROR_ITEM_LABELLED_RE = re.compile(r"item\s*ID\s*[=:]\s*(\d{9,})", re.I)
_ERROR_ITEM_RE = re.compile(r"\b(\d{9,})\b")


def _is_duplicate_rejection(exc: TradingError) -> bool:
    return exc.code in _DUPLICATE_CODES or bool(_DUPLICATE_TEXT.search(str(exc)))


def _item_id_in_error(message: str) -> str:
    labelled = _ERROR_ITEM_LABELLED_RE.search(message or "")
    if labelled:
        return labelled.group(1)
    found = _ERROR_ITEM_RE.search(message or "")
    return found.group(1) if found else ""


def _uuid_form(key: str) -> str:
    """`key` as the 32-hex-character UUID eBay's UUID element requires."""
    if re.fullmatch(r"[0-9a-fA-F]{32}", key or ""):
        return (key or "").lower()
    return hashlib.md5(str(key).encode("utf-8")).hexdigest()  # noqa: S324


def _revise_call_name(listing: Listing) -> str:
    """ReviseFixedPriceItem for Buy It Now, ReviseItem for auctions — eBay
    rejects the wrong one for the listing's format."""
    return "ReviseItem" if _is_auction_listing(listing) else "ReviseFixedPriceItem"


# What a revise can actually put in the request. `_item_fields` gates ten
# fields on `wanted()`, and build_revise_item adds three of its own — price,
# quantity and the shipping policy — each on the same dirty check.
#
# Everything else in dirty_fields.TRACKED is marked by an edit, travels
# through the whole revise, and never appears in the XML. Most of it eBay does
# not let a live listing change (format, auction duration and start price,
# currency). One is the everyday case: the PACKAGE. A seller who listed with
# the wrong weight and fixes it here was told the listing was updated while
# eBay went on charging buyers calculated postage off the old number.
#
# This app deliberately does NOT start sending ShippingPackageDetails on a
# revise to fix that. eBay's documented behaviour for shipping fields on a
# revise is that omitting one REMOVES it, `_package_details` emits dimensions
# only when all three are present, and the reference this would need to be
# checked against is not reachable from here. A weight-only revise could
# therefore clear dimensions the seller never touched — a worse failure than
# the one being fixed, and unverifiable. So the app says what it did not do
# instead, which is what it does everywhere else it cannot be sure.
REVISABLE_FIELDS = frozenset({
    "title", "subtitle", "description", "brand", "category_id", "condition",
    "condition_description", "condition_descriptors", "item_specifics",
    "images", "image_urls",
    # eBay takes <VideoDetails> on a revise, so a video added to a listing
    # that is already live actually reaches it. What a revise cannot do is
    # mint the id -- the Media API upload is what does that, and it has
    # already happened by the time anything gets here.
    "videos",
    "price", "quantity", "fulfillment_policy_id",
    # The seller's own Store shelf: _item_fields sends <Storefront> whenever
    # it is marked, and only then. Missing from this set, every move made in
    # the editor (or by the Manage tab's "Move to store category…") reached
    # eBay and was still reported as an edit "that stayed here", and re-marked
    # to be sent again on the next save.
    "store_category_id",
})


def unsendable_revise_fields(listing: Listing) -> list[str]:
    """The seller's edits this revise will not carry, in a stable order.

    Empty for an ordinary edit. Non-empty means the listing on eBay will
    still differ from the copy here after a successful revise, and the seller
    has to be told which part.
    """
    dirty = set(listing.dirty_fields or ())
    return sorted(dirty - REVISABLE_FIELDS)


def build_revise_item(listing: Listing, item_id: str,
                      image_urls: Optional[list[str]] = None,
                      without: frozenset = frozenset()) -> tuple[str, str]:
    """(call name, request body) for revising one listing.

    Split out of revise_listing so the payload can be asserted on without a
    network call — what this request does NOT contain is now a correctness
    rule, not a detail (see tests/test_ebay_quantity_contract.py).

    `without` drops fields the seller DID edit, and exists for one case:
    eBay refusing the whole revise over a field it will not let a live
    listing change right now (see SPECIFICS_LOCKED). Rebuilding without that
    field is what lets the rest of the edit land.
    """
    if not item_id:
        raise TradingError("This listing has no eBay item id to update.")
    if listing.has_variations:
        # eBay's own documentation: ReviseItem does not support revisions of
        # multiple-variation listings, and a variation whose quantity reaches
        # 0 is REMOVED from the listing (error 21916620), with the listing
        # ending once none are left. This used to build an item-level Quantity
        # and StartPrice revise regardless — one "update stock" away from
        # editing a structure it could not see.
        #
        # Refused here rather than at the route, because every path to a
        # revise goes through this builder.
        raise TradingError(
            "This listing has size or colour variations, and Thryft Shop "
            "can't edit those yet — changing it here could remove them. "
            "Edit it on eBay in Seller Hub; everything else about it still "
            "works here.")
    # Only what the seller actually changed. Everything else this app holds is
    # a snapshot of eBay taken at the last sync, and sending a snapshot is not
    # a no-op — it overwrites whatever eBay has now, which may be newer
    # (Seller Hub, the eBay app, a category remap eBay applied itself). A
    # seller who fixed a title on eBay and later changed only the price here
    # had the stale title pushed back over their newer one, and was told the
    # update succeeded.
    dirty = set(listing.dirty_fields) - set(without)
    parts = [f"<ItemID>{_esc(item_id)}</ItemID>"]
    parts.extend(_item_fields(listing, image_urls, only=dirty))
    is_auction = _is_auction_listing(listing)
    if "price" in dirty and listing.price is not None and listing.price > 0:
        # On an auction the editable price is Buy It Now; the start price can't
        # be revised once bids exist, so it's left alone.
        tag = "BuyItNowPrice" if is_auction else "StartPrice"
        parts.append(f"<{tag}>{listing.price:.2f}</{tag}>")
    # Quantity ONLY when the seller actually changed stock.
    #
    # eBay reads the Quantity on a revise as the new AVAILABLE quantity, not
    # as a restatement of the original listing size. The value this app holds
    # is a snapshot from the last import, so re-sending it on an unrelated
    # edit (a title fix, a price change) tells eBay to make that many units
    # available again — including the ones that already sold. A seller who
    # renamed an item found stock they no longer had back on sale.
    #
    # `> 0` was the second half: it dropped zero, so the single edit that
    # takes a listing out of stock was the one that never reached eBay.
    if listing.is_dirty("quantity") and listing.quantity is not None:
        parts.append(f"<Quantity>{max(0, int(listing.quantity))}</Quantity>")
    if "fulfillment_policy_id" in dirty and listing.fulfillment_policy_id:
        # The seller picked a shipping service for THIS listing — send the
        # matching business-policy profile so the revise actually changes it.
        parts.append("<SellerProfiles><SellerShippingProfile><ShippingProfileID>"
                     f"{_esc(listing.fulfillment_policy_id)}</ShippingProfileID>"
                     "</SellerShippingProfile></SellerProfiles>")
    return _revise_call_name(listing), f"<Item>{''.join(parts)}</Item>"


# eBay's "not right now" refusal on a revise, and the fields it locks.
#
# "Item specifics cannot be changed if an auction-style listing has a bid or
# ends within 12 hours, or a fixed price listing has a pending Best Offer."
#
# It is a TEMPORARY restriction on ONE part of the request, and it refuses the
# whole revise. That is how a seller ends up unable to save a live listing at
# all: something marks item_specifics edited — "Fill in details" does it
# outright (see main._enrich_one) — the revise is refused, and marks are
# cleared on ACCEPTANCE, so the mark survives the failure by design. Every
# later save rebuilds the same refused request, and the listing stays
# unsaveable for as long as the offer is pending. The seller's actual edit —
# a price, a title — never reaches eBay either, because it was in the same
# request.
#
# So the field comes out and the rest goes through. Detected by eBay's wording
# rather than its error code: the codes in this family are not documented
# together, and the sentence is what eBay actually returns.
_SPECIFICS_LOCKED = (
    "item specifics cannot be changed",
    "item specifics can not be changed",
)

# The fields whose edits ride in <ItemSpecifics> — `brand` is emitted as the
# Brand aspect, so it is locked by the same refusal (see _item_fields).
SPECIFICS_LOCKED_FIELDS = frozenset({"item_specifics", "brand"})


# eBay refusing a revise because the category now REQUIRES an aspect the
# listing does not carry -- "The item specific Inseam is missing. Add Inseam
# to this listing, enter a valid value, and then try again." A revise that
# touches <ItemSpecifics> replaces the whole set, so eBay re-validates it
# against today's rules, and a jeans listing made before Inseam became
# required is refused however small the edit. The refusal names the aspect.
def missing_required_specific(exc: Exception) -> str:
    """The aspect eBay says this listing must carry before it will take a
    change to its specifics, or "" when that is not what it said.

    Read by ebay_errors.missing_aspect_named, the same reading the seller's
    message is written from. A private regex here missed "Missing required
    item specific: X" and the quoted 'Type' form, so on those wordings the
    rest of the edit was refused with the specifics on every save."""
    return ebay_errors.missing_aspect_named(
        f"{exc}. {getattr(exc, 'detail', '') or ''}. "
        f"{getattr(exc, 'said', '') or ''}")


def specifics_locked(exc: Exception) -> bool:
    """Is this eBay saying the listing's specifics can't be changed yet?"""
    hay = f"{exc} {getattr(exc, 'detail', '') or ''} " \
          f"{getattr(exc, 'said', '') or ''}".lower()
    if any(p in hay for p in _SPECIFICS_LOCKED):
        return True
    # Same restriction, worded from the other end.
    return ("cannot be changed" in hay or "can not be changed" in hay) and (
        "best offer" in hay or "item specific" in hay)


def video_refused(exc: Exception) -> bool:
    """Could this refusal be about the listing's video?

    True when eBay names the video, or says the listing is frozen because of
    an offer or a bid. eBay does not document whether that freeze covers the
    video, or how it words it if so, so this reads broadly on purpose. A
    wrong "yes" costs one more request, which eBay refuses the same way; a
    wrong "no" keeps the seller's price edit off eBay until the video is
    taken off.
    """
    if getattr(exc, "outcome_unknown", False):
        return False                # eBay may have taken it: never send twice
    hay = f"{exc} {getattr(exc, 'detail', '') or ''} " \
          f"{getattr(exc, 'said', '') or ''}".lower()
    if "video" in hay:
        return True
    return bool(re.search(r"\boffers?\b|\bbids?\b|12 hours", hay)
                and re.search(r"can ?not|can.t|not allowed|restricted|locked", hay))


def revise_listing(token: str, item_id: str, listing: Listing,
                   image_urls: Optional[list[str]] = None) -> dict:
    """Push an edit back to a listing this app didn't create.

    Sends only the fields this app actually edits, so nothing set elsewhere on
    the listing gets clobbered by omission. Returns {"ok": True, "listing_id"}
    or raises TradingError with eBay's own reason.

    `deferred` in the result names fields eBay would not take THIS TIME and
    that were dropped so the rest of the edit could land. Unlike `unsent`
    those are not permanently unsendable — they go again on the next revise,
    which is why the caller keeps them marked dirty. `video_held` is the same
    thing for the video, and holds eBay's reason in eBay's words.
    """
    if listing.is_dirty("videos") and video_ids(listing) and (
            set(listing.dirty_fields) & REVISABLE_FIELDS) != {"videos"}:
        # A video eBay will not take now must not hold up the rest of the
        # edit: refused with it, the edit goes once more without it.
        try:
            return _revise(token, item_id, listing, image_urls)
        except TradingError as exc:
            if not video_refused(exc):
                raise
            log.info("trading: eBay won't take the video on %s yet (%s) — "
                     "sending the rest of the edit without it", item_id, exc)
            out = _revise(token, item_id, listing, image_urls,
                          without=frozenset({"videos"}))
            out["video_held"] = str(exc)
            return out
    return _revise(token, item_id, listing, image_urls)


def _revise(token: str, item_id: str, listing: Listing,
            image_urls: Optional[list[str]] = None,
            without: frozenset = frozenset()) -> dict:
    """revise_listing's request, with the item specifics set aside when they
    are what eBay refuses. `without` names fields to leave out from the start."""
    call, body = build_revise_item(listing, item_id, image_urls, without=without)
    deferred: list[str] = []
    deferred_why, deferred_aspect = "", ""
    try:
        root = _call(call, token, body)
    except TradingError as exc:
        held = sorted(set(listing.dirty_fields or ()) & SPECIFICS_LOCKED_FIELDS)
        # Two refusals eBay makes about the specifics alone, and the rest of
        # the edit can go without them either way: a freeze (Best Offer
        # pending, auction bid on), or an aspect the category now requires
        # and this listing has never carried. The second used to fail the
        # whole revise -- and because a refused revise keeps its dirty marks,
        # every LATER revise of that listing (a price drop, a title fix)
        # rebuilt the same <ItemSpecifics> and failed the same way. The
        # seller's price change never landed, for as long as Inseam was
        # blank, and the error feed recorded the same refusal 26 times.
        aspect = missing_required_specific(exc)
        why = "locked" if specifics_locked(exc) else ("missing" if aspect else "")
        if not why or not held:
            raise
        remaining = (set(listing.dirty_fields) - SPECIFICS_LOCKED_FIELDS
                     - without) & REVISABLE_FIELDS
        if not remaining:
            # Specifics were the whole edit, so there is nothing left to send.
            # An <Item> carrying only its own id is not a smaller revise, it
            # is an empty one — and eBay's refusal is the honest answer here.
            log.info("trading: revise of %s was item specifics only, and eBay "
                     "will not take them yet", item_id)
            raise
        call, body = build_revise_item(listing, item_id, image_urls,
                                       without=SPECIFICS_LOCKED_FIELDS | without)
        log.info("trading: eBay won't take item specifics on %s (%s: %s) — "
                 "sending the rest of the edit without them", item_id, why, exc)
        root = _call(call, token, body)
        deferred, deferred_why, deferred_aspect = held, why, aspect
    returned = _text(root, "ItemID") or item_id
    log.info("trading: %s ok item=%s", call, returned)
    out = {"ok": True, "listing_id": returned}
    # eBay returns CategoryID on a revise when the primary category CHANGED —
    # including when eBay itself remapped the one we sent. That remapping
    # happens when CategoryMappingAllowed is true OR OMITTED, and this
    # request omits it, so the revise is precisely where a silent move can
    # occur. create_listing has always read this; the revise threw it away.
    #
    # The stored id is what every later aspect lookup, condition list and
    # revise is built from, so holding one the listing is no longer in sends
    # all of them somewhere else.
    remapped = _text(root, "CategoryID")
    if remapped and remapped != (listing.category_id or "").strip():
        log.warning("trading: eBay remapped category %s -> %s on revise "
                    "(item %s)", listing.category_id or "?", remapped, returned)
        out["category_id"] = remapped
    # Edits the seller made that this request could not carry. Reported from
    # here rather than worked out again upstream, so the one place that knows
    # what went into the XML is the one place that answers for it.
    unsent = sorted(set(unsendable_revise_fields(listing)) - set(deferred))
    if unsent:
        log.info("trading: revise of %s could not carry %s",
                 returned, ", ".join(unsent))
        out["unsent"] = unsent
    if deferred:
        out["deferred"] = deferred
        # WHY they were held, so the seller is told the true reason: a freeze
        # lifts by itself, a missing required aspect does not.
        out["deferred_why"] = deferred_why
        if deferred_aspect:
            out["deferred_aspect"] = deferred_aspect
    return out


def end_listing(token: str, item_id: str, reason: str = "NotAvailable") -> dict:
    """End a listing this app didn't create."""
    if not item_id:
        raise TradingError("This listing has no eBay item id to end.")
    _call("EndItem", token,
          f"<ItemID>{_esc(item_id)}</ItemID>"
          f"<EndingReason>{_esc(reason)}</EndingReason>")
    return {"ended": True, "listing_id": item_id}


def listing_status(token: str, item_id: str) -> tuple[Optional[str], int, int]:
    """(status, sold_quantity, watch_count) for one listing, where status is
    'published' | 'sold' | 'ended' | None (couldn't tell — change nothing).

    The reading of eBay's answer lives in `_state_of`, so the status sweep and
    the store import cannot come to different conclusions about one response.
    """
    try:
        root = _call("GetItem", token,
                     f"<ItemID>{_esc(item_id)}</ItemID><DetailLevel>ReturnAll</DetailLevel>")
    except TradingError as exc:
        log.info("trading: status check failed for %s: %s", item_id, exc)
        return None, 0, 0
    item = _find(root, "Item")
    if item is None:
        return None, 0, 0
    return _state_of(item)


# --- My Messages: eBay's own mail about a sale ------------------------------
#
# eBay sends a seller a message of its own for every sale ("You made the sale
# for ..."), and that message has a read flag the seller clears in eBay's UI.
# The bell's "Sold" alerts are the same event seen from this app, so
# services/notification_sync keeps the two in step, both ways. These are the
# only two calls it needs: headers for the matching, and the read flag.
#
# Trading, not the Message API: GetMyMessages works on the same user token as
# everything else in this module, where commerce.message is limited release
# and off unless eBay approved the keyset (see config.EBAY_MESSAGING_ENABLED).

_MESSAGES_PAGE_SIZE = 100
_MESSAGES_MAX_PAGES = 10
# ReviseMyMessages takes at most ten MessageIDs per call.
_REVISE_MESSAGES_BATCH = 10


def _message_header(msg: ET.Element) -> dict:
    """One <Message> header -> a plain dict. Never raises."""
    return {
        "message_id": _text(msg, "MessageID"),
        "sender": _text(msg, "Sender"),
        "subject": _text(msg, "Subject"),
        "item_id": _text(msg, "ItemID"),
        "read": _text(msg, "Read").lower() == "true",
        # ISO-8601 UTC, the same shape as every other eBay timestamp here.
        "received_at": _text(msg, "ReceiveDate"),
        "folder_id": _text(msg, "Folder/FolderID"),
    }


def my_messages(token: str, start: str, end: str, *, folder_id: str = "0",
                max_pages: int = _MESSAGES_MAX_PAGES) -> tuple[list[dict], bool]:
    """Message headers in one My Messages folder (0 = Inbox) received between
    `start` and `end`, and whether EVERY page was read.

    The second half is what lets a caller treat a message's absence as news.
    "Not in the first 1,000" is not "gone", so a walk cut short by
    `max_pages` says so instead of passing a partial list off as the inbox.

    Completeness is decided from eBay's PaginationResult when the response
    carries one, else from a short page, and a page that adds nothing new
    ends the walk either way, so an API that ignored Pagination and returned
    the same messages each time cannot spin here.
    """
    seen: dict[str, dict] = {}
    for page in range(1, max(1, max_pages) + 1):
        root = _call(
            "GetMyMessages", token,
            "<DetailLevel>ReturnHeaders</DetailLevel>"
            f"<FolderID>{_esc(folder_id)}</FolderID>"
            f"<StartTime>{_esc(start)}</StartTime>"
            f"<EndTime>{_esc(end)}</EndTime>"
            f"<Pagination><EntriesPerPage>{_MESSAGES_PAGE_SIZE}</EntriesPerPage>"
            f"<PageNumber>{page}</PageNumber></Pagination>")
        msgs = _findall(root, "Messages/Message")
        fresh = 0
        for header in (_message_header(m) for m in msgs):
            mid = header["message_id"]
            if mid and mid not in seen:
                seen[mid] = header
                fresh += 1
        total = _text(root, "PaginationResult/TotalNumberOfPages")
        if total.isdigit():
            if page >= max(1, int(total)):
                return list(seen.values()), True
        elif len(msgs) < _MESSAGES_PAGE_SIZE:
            return list(seen.values()), True
        if not fresh:
            return list(seen.values()), True
    return list(seen.values()), False


def _revise_read(token: str, ids: list[str]) -> None:
    _call("ReviseMyMessages", token,
          "<MessageIDs>"
          + "".join(f"<MessageID>{m}</MessageID>" for m in ids)
          + "</MessageIDs><Read>true</Read>")


def _not_about_the_ids(exc: TradingError) -> bool:
    """A failure that retrying the ids one at a time cannot help: eBay never
    saw the call, may have applied it, or is limiting calls -- in the last
    case, ten more calls is the opposite of what it asked for."""
    return exc.outcome_unknown or exc.unreachable or isinstance(exc, RateLimited)


def mark_messages_read(token: str, message_ids) -> int:
    """Mark messages read in the seller's eBay Messages. Returns how many eBay
    accepted; raises TradingError when it could not be asked at all.

    eBay's MessageIDs are numeric, so anything else is dropped here rather
    than put in front of eBay. A batch eBay REFUSES is retried one id at a
    time: one message deleted since it was seen would otherwise sink the
    other nine with it.
    """
    ids = list(dict.fromkeys(
        m for m in (str(i or "").strip() for i in message_ids) if m.isdigit()))
    done = 0
    for i in range(0, len(ids), _REVISE_MESSAGES_BATCH):
        batch = ids[i:i + _REVISE_MESSAGES_BATCH]
        try:
            _revise_read(token, batch)
            done += len(batch)
            continue
        except TradingError as exc:
            if len(batch) == 1 or _not_about_the_ids(exc):
                raise
        for mid in batch:
            try:
                _revise_read(token, [mid])
                done += 1
            except TradingError as exc:
                if _not_about_the_ids(exc):
                    raise
                log.info("trading: eBay wouldn't mark message %s read: %s",
                         mid, exc)
    return done
