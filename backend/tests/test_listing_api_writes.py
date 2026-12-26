"""Ending and editing on the Listing API, behind a switch (PB-13 step 5).

The plan's step 5: "End, then edit." Unlike the reads and the check, these
change a real listing, so they can't run in shadow: when the switch sends a
write to the Listing API, its answer is the one the app uses
(services/listing_api_route). What has to hold:

  - Off unless EBAY_LISTING_API_WRITES names the write ("end", "edit"; no
    "all"), and only for a connection that asked eBay for sell.listing. A
    seller who hasn't reconnected stays on Trading.
  - When the Listing API made nothing happen on eBay (refused, never sent,
    unreachable before sending, asked to wait, refused the token), the
    write goes to Trading exactly as with the switch off, and the seller
    gets Trading's answer.
  - When the answer was lost after sending, or the failure is one the client
    doesn't raise on purpose, nothing is sent again on either API: the
    caller gets UnknownOutcome, as it does from Trading today.
  - An edit that changes a field the Listing API's update doesn't send stays
    on Trading, rather than reaching eBay without it.
  - The counts tell a fallback (Trading made what the Listing API didn't)
    from a write both refused, which is what plan step 8 needs.
  - Logs and diagnostics carry item ids and codes, never listing content.

No eBay call is made here: both clients are replaced by fakes.
"""
from __future__ import annotations

import logging

import pytest

from backend import config
from backend.models import Listing
from backend.services import ebay_listing_api as api
from backend.services import ebay_trading as trading
from backend.services import listing_api_route as route
from backend.services import listing_shadow as shadow
from backend.services import listing_sync
from backend.services.ebay_trading import (RateLimited, TradingError,
                                           UnknownOutcome, Unreachable)

TOKEN = "v^1.1#i^1#access-token-for-write-tests"
OLD_TOKEN = "v^1.1#i^1#a-connection-from-before-sell-listing"
ITEM = "335500112233"
URLS = ["https://i.ebayimg.com/images/g/a/s-l1600.jpg"]
TITLE = "Grandma's Royal Stafford teacup"
DESCRIPTION = "Hand painted, a hairline on the rim."
# What the app asks for once EBAY_LISTING_API_SCOPES is on.
NEW_SCOPES = [api.LISTING_SCOPE, api.LISTING_READ_SCOPE,
              "https://api.ebay.com/oauth/api_scope"]


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    shadow.reset()
    route.reset()
    monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES", frozenset())
    shadow.note_token(TOKEN, NEW_SCOPES)
    shadow.note_token(OLD_TOKEN, None)
    yield
    shadow.reset()
    route.reset()


def _on(monkeypatch, *names):
    monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES", frozenset(names))


def _listing(**kw) -> Listing:
    base = dict(title=TITLE, description=DESCRIPTION, price=25.0, quantity=1,
                category_id="20697", ebay_listing_id=ITEM, image_urls=URLS)
    base.update(kw)
    return Listing(**base)


class Side:
    """One API's end_listing and revise_listing: records each call, then
    answers `answer` or raises `error`."""

    def __init__(self, name, error=None, answer=None):
        self.name = name
        self.error = error
        self.answer = answer
        self.calls: list[tuple] = []

    def _go(self, call, default):
        self.calls.append(call)
        if self.error is not None:
            raise self.error
        return self.answer if self.answer is not None else default

    def end_listing(self, token, item_id, reason="NotAvailable"):
        return self._go(("end", token, item_id),
                        {"ended": True, "listing_id": item_id, "by": self.name})

    def revise_listing(self, token, item_id, listing, image_urls=None):
        return self._go(("edit", token, item_id, listing.title, image_urls),
                        {"ok": True, "listing_id": item_id, "by": self.name})

    def listing_status(self, token, item_id):
        self.calls.append(("status", item_id))
        return ("ended", 0, 0)


def _sides(monkeypatch, new_error=None, old_error=None):
    new = Side("listing_api", new_error)
    old = Side("trading", old_error)
    monkeypatch.setattr(api, "end_listing", new.end_listing)
    monkeypatch.setattr(api, "revise_listing", new.revise_listing)
    # listing_sync calls through its module attribute, as the app's other
    # tests replace it.
    monkeypatch.setattr(listing_sync, "ebay_trading", old)
    return new, old


def _refused(code="LSTNG_LISTING_ON_HOLD"):
    return api.Refused("This listing is on hold.", code=code, codes=[code])


def _counts(op):
    return route.health()["counts"].get(op, {})


# --- the switch ---------------------------------------------------------------------

def test_the_switch_names_writes_and_has_no_all(caplog):
    caplog.set_level(logging.WARNING)
    assert config._listing_api_writes("") == frozenset()
    assert config._listing_api_writes(" End , edit ") == {"end", "edit"}
    assert config._listing_api_writes("end,edit,publish") == {
        "end", "edit", "publish"}
    assert config._listing_api_writes("all") == frozenset()
    assert config._listing_api_writes("end,relist") == {"end"}
    assert "relist" in caplog.text and "all" in caplog.text


def test_with_the_switch_off_every_write_is_trading_and_nothing_is_counted(monkeypatch):
    new, old = _sides(monkeypatch)
    assert listing_sync.end(TOKEN, _listing())["by"] == "trading"
    assert listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))["by"] == "trading"
    assert new.calls == []
    assert [c[0] for c in old.calls] == ["end", "edit"]
    assert route.health()["counts"] == {}


def test_end_on_leaves_edit_on_trading(monkeypatch):
    _on(monkeypatch, "end")
    new, old = _sides(monkeypatch)
    assert listing_sync.end(TOKEN, _listing())["by"] == "listing_api"
    assert listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))["by"] == "trading"
    assert [c[0] for c in new.calls] == ["end"]
    assert [c[0] for c in old.calls] == ["edit"]


def test_a_seller_who_hasnt_reconnected_stays_on_trading(monkeypatch):
    _on(monkeypatch, "end", "edit")
    new, old = _sides(monkeypatch)
    assert listing_sync.end(OLD_TOKEN, _listing())["by"] == "trading"
    assert listing_sync.push_edit(OLD_TOKEN, _listing().mark_dirty("price"))["by"] == "trading"
    assert new.calls == []
    assert _counts("end")["trading"] == 1 and _counts("edit")["trading"] == 1


def test_a_connection_that_can_publish_can_look_up_what_it_published(monkeypatch):
    # A create whose answer is lost is looked for on the Listing API, so a
    # publish moves only for a connection that can make that lookup too.
    # eBay's schema takes sell.listing for both today (tested against it in
    # test_listing_api_client_schema); the router checks both anyway.
    for scope in api.WRITE_SCOPES:
        shadow.note_token("t-" + scope, [scope])
        assert shadow.granted("t-" + scope, api.READ_SCOPES["find"])
    _on(monkeypatch, "publish")
    assert route._moves("publish", TOKEN)
    reader = "v^1.1#i^1#a-connection-that-can-only-read"
    shadow.note_token(reader, [api.LISTING_READ_SCOPE])
    assert not route._moves("publish", reader)


def test_a_token_this_process_was_never_told_about_stays_on_trading(monkeypatch):
    _on(monkeypatch, "end")
    new, _old = _sides(monkeypatch)
    assert listing_sync.end("some-other-token", _listing())["by"] == "trading"
    assert new.calls == []


# --- the Listing API's answer is the one used ------------------------------------------

def test_an_end_is_made_by_the_listing_api_alone(monkeypatch):
    _on(monkeypatch, "end")
    new, old = _sides(monkeypatch)
    got = listing_sync.end(TOKEN, _listing())
    assert got == {"ended": True, "listing_id": ITEM, "by": "listing_api"}
    assert new.calls == [("end", TOKEN, ITEM)]
    assert old.calls == []
    assert _counts("end") == {"listing_api": 1, "fallback": 0, "both_failed": 0,
                              "unknown": 0, "trading": 0}


def test_an_edit_is_made_by_the_listing_api_with_the_same_arguments(monkeypatch):
    _on(monkeypatch, "edit")
    new, old = _sides(monkeypatch)
    own = ["https://app.example.test/media/s1/optimized/a.jpg"]
    assert listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"),
                                  image_urls=own)["by"] == "listing_api"
    # The listing's own eBay photos when the caller names none, as Trading.
    listing_sync.push_edit(TOKEN, _listing().mark_dirty("title"))
    assert new.calls == [("edit", TOKEN, ITEM, TITLE, own),
                         ("edit", TOKEN, ITEM, TITLE, URLS)]
    assert old.calls == []


# --- nothing happened on eBay: Trading is asked ---------------------------------------

NOTHING_HAPPENED = [
    pytest.param(lambda: _refused(), id="refused"),
    pytest.param(lambda: api.NotSent("Photos come from two places."), id="not-sent"),
    pytest.param(lambda: Unreachable("Couldn't reach eBay."), id="unreachable"),
    pytest.param(lambda: RateLimited(trading._RATE_LIMITED_MESSAGE), id="rate-limited"),
    pytest.param(lambda: TradingError("Bad request.", code="BAD_USER_INPUT"),
                 id="request-error"),
    pytest.param(lambda: TradingError("eBay checked the edit but didn't make it.",
                                      code="UpdateListingValidationSuccess"),
                 id="only-checked"),
]


@pytest.mark.parametrize("error", NOTHING_HAPPENED)
def test_an_end_the_listing_api_didnt_make_is_made_on_trading(monkeypatch, error):
    _on(monkeypatch, "end")
    new, old = _sides(monkeypatch, new_error=error())
    assert listing_sync.end(TOKEN, _listing())["by"] == "trading"
    assert len(new.calls) == 1
    assert old.calls == [("end", TOKEN, ITEM)]
    assert _counts("end")["fallback"] == 1
    assert route.health()["last_fallback"]["end"].startswith(f"item {ITEM}: ")


@pytest.mark.parametrize("error", NOTHING_HAPPENED)
def test_an_edit_the_listing_api_didnt_make_is_made_on_trading(monkeypatch, error):
    _on(monkeypatch, "edit")
    new, old = _sides(monkeypatch, new_error=error())
    assert listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))["by"] == "trading"
    assert len(new.calls) == 1
    assert old.calls == [("edit", TOKEN, ITEM, TITLE, URLS)]
    assert _counts("edit")["fallback"] == 1


def test_the_tally_says_what_the_listing_api_said_and_how_trading_answered(monkeypatch):
    _on(monkeypatch, "edit")
    _sides(monkeypatch, new_error=_refused("LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE"))
    listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))
    assert route.health()["fallback_codes"]["edit"] == {
        "Refused LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE -> made on Trading": 1}


def test_a_write_both_refuse_is_trading_s_answer_and_not_a_fallback(monkeypatch):
    # Almost always the seller's mistake, refused whichever API asks: the
    # seller gets Trading's refusal (its messages are written for Trading's
    # codes), and plan step 8's fallback count is not held back by it.
    _on(monkeypatch, "edit")
    theirs = TradingError("The price is too low.", code="21916")
    _new, _old = _sides(monkeypatch, new_error=_refused("LSTNG_PRICE"),
                        old_error=theirs)
    with pytest.raises(TradingError) as caught:
        listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))
    assert caught.value is theirs
    assert _counts("edit")["both_failed"] == 1
    assert _counts("edit")["fallback"] == 0
    assert "edit" not in route.health()["last_fallback"]
    assert route.health()["fallback_codes"]["edit"] == {
        "Refused LSTNG_PRICE -> Trading failed too": 1}


def test_an_end_both_refuse_still_asks_ebay_what_became_of_it(monkeypatch):
    # The case listing_sync.end exists for: the listing already ended on
    # eBay. Both refuse, and eBay's status files it under Inactive.
    _on(monkeypatch, "end")
    _new, old = _sides(monkeypatch, new_error=_refused(),
                       old_error=TradingError("Auction has already been closed.",
                                              code="1047"))
    got = listing_sync.end(TOKEN, _listing())
    assert got["not_live"] is True and got["status"] == "ended"
    assert [c[0] for c in old.calls] == ["end", "status"]


def test_a_lost_answer_on_trading_after_a_refusal_is_tallied_as_lost(monkeypatch):
    _on(monkeypatch, "edit")
    _sides(monkeypatch, new_error=_refused("X"),
           old_error=UnknownOutcome(trading._UNKNOWN_MESSAGE, call="ReviseItem"))
    with pytest.raises(UnknownOutcome):
        listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))
    assert route.health()["fallback_codes"]["edit"] == {"Refused X -> lost on Trading": 1}


def test_a_token_refused_for_scope_is_moved_back_to_trading_for_good(monkeypatch):
    _on(monkeypatch, "end", "edit")
    new, old = _sides(monkeypatch, new_error=TradingError(api._RECONNECT_MESSAGE,
                                                         code="403"))
    assert listing_sync.end(TOKEN, _listing())["by"] == "trading"
    assert listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))["by"] == "trading"
    assert len(new.calls) == 1
    assert _counts("end")["fallback"] == 1
    assert _counts("edit")["trading"] == 1


# --- the answer was lost: nothing is sent again ---------------------------------------

def test_a_lost_end_is_never_sent_to_trading_and_ebay_is_asked_what_happened(monkeypatch):
    _on(monkeypatch, "end")
    new, old = _sides(monkeypatch, new_error=UnknownOutcome(
        trading._UNKNOWN_MESSAGE, call="endListing"))
    got = listing_sync.end(TOKEN, _listing())
    # listing_sync.end's own reconciliation, exactly as after a lost EndItem.
    assert got["not_live"] is True and got["status"] == "ended"
    assert len(new.calls) == 1
    assert old.calls == [("status", ITEM)]
    assert _counts("end")["unknown"] == 1
    assert _counts("end")["fallback"] == 0


def test_a_lost_edit_is_raised_and_never_sent_again(monkeypatch):
    _on(monkeypatch, "edit")
    lost = UnknownOutcome(trading._UNKNOWN_MESSAGE, call="updateListing")
    new, old = _sides(monkeypatch, new_error=lost)
    with pytest.raises(UnknownOutcome) as caught:
        listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))
    assert caught.value is lost
    assert len(new.calls) == 1 and old.calls == []


def test_a_failure_the_client_doesnt_raise_on_purpose_counts_as_lost(monkeypatch):
    # A bug in the client could fire after eBay acted, so it is not taken as
    # "nothing happened".
    _on(monkeypatch, "edit")
    new, old = _sides(monkeypatch, new_error=KeyError("listingId"))
    with pytest.raises(UnknownOutcome):
        listing_sync.push_edit(TOKEN, _listing().mark_dirty("price"))
    assert old.calls == []
    assert _counts("edit")["unknown"] == 1


# --- an edit the Listing API can't carry whole ------------------------------------------

def test_an_edit_of_a_field_the_update_doesnt_send_stays_on_trading(monkeypatch):
    _on(monkeypatch, "edit")
    monkeypatch.setattr(api, "UPDATABLE_FIELDS", api.UPDATABLE_FIELDS - {"videos"})
    new, old = _sides(monkeypatch)
    got = listing_sync.push_edit(TOKEN, _listing().mark_dirty("price", "videos"))
    assert got["by"] == "trading"
    assert new.calls == []
    assert _counts("edit")["trading"] == 1


def test_a_field_neither_api_sends_does_not_hold_the_edit_back(monkeypatch):
    # "format" is outside Trading's revise too: both report it as unsent, so
    # it is no reason to choose one API over the other.
    _on(monkeypatch, "edit")
    new, _old = _sides(monkeypatch)
    listing_sync.push_edit(TOKEN, _listing().mark_dirty("price", "format"))
    assert len(new.calls) == 1


# --- what is kept and logged --------------------------------------------------------------

def test_logs_and_diagnostics_carry_ids_and_codes_never_the_listing(monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    _on(monkeypatch, "end", "edit")
    _sides(monkeypatch, new_error=_refused())
    listing_sync.end(TOKEN, _listing())
    listing_sync.push_edit(TOKEN, _listing().mark_dirty("title", "description"))
    said = caplog.text + repr(route.health())
    assert ITEM in said
    assert TITLE not in said and DESCRIPTION not in said
    assert TOKEN not in said


def test_the_tally_is_bounded(monkeypatch):
    _on(monkeypatch, "end")
    for i in range(route._CODES_KEPT + 10):
        _sides(monkeypatch, new_error=_refused(f"CODE_{i}"))
        listing_sync.end(TOKEN, _listing())
    tally = route.health()["fallback_codes"]["end"]
    assert len(tally) == route._CODES_KEPT + 1
    assert tally["other"] == 10


def test_diagnostics_name_the_writes_that_are_on(monkeypatch):
    _on(monkeypatch, "edit", "end")
    assert route.health()["writes"] == ["edit", "end"]
