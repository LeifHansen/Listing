"""The pre-publish check runs in shadow beside Trading's Verify call (PB-13 step 4).

The plan's step 4: "The pre-publish check. VALIDATE creates nothing, so it
is the first write." Trading's VerifyAddItem runs on a refused publish's
diagnosis (ebay_account.publish_block_issues) and behind "Ask eBay why".
Each time, listing_sync.verifier now hands the same question to the Listing
API's createListing with operationMode VALIDATE, in the background, and
compares the verdicts. What has to hold:

  - Off unless "check" is named in EBAY_LISTING_API_SHADOW ("all" means the
    reads and leaves it out), and only for a connection that asked eBay for
    sell.listing, the scope eBay puts on createListing.
  - Trading's verdict is what the caller gets, the same exception object,
    whatever the Listing API says, so the 240 diagnosis reads exactly what
    it read before.
  - The Listing API is asked exactly what Trading was asked, probe by probe.
  - Only verdicts are compared. A side that gave none (couldn't be reached,
    asked to wait, refused before sending) is not counted as disagreeing.
  - The codes are paired ("240 -> LSTNG_X") for the step that moves the
    check: the diagnosis reads Trading's 240 by number.
  - If eBay ever creates a listing for a check, the check shadow stops and
    the listing id is logged so someone can end it.
  - Logs carry the listing id and codes, never its title or description.

No eBay call is made here: both clients are replaced by fakes.
"""
from __future__ import annotations

import logging

import pytest

from backend import config
from backend.models import Listing
from backend.services import ebay_account, listing_sync
from backend.services import ebay_listing_api as api
from backend.services import ebay_trading as trading
from backend.services import listing_shadow as shadow

TOKEN = "v^1.1#i^1#access-token-for-check-tests"
CREDS = {"access_token": TOKEN, "ship_from_postal": "97201", "_uid": "u-check"}
URLS = ["https://app.example.test/media/s1/optimized/a.jpg"]
# Words a log must never carry.
TITLE = "Grandma's Royal Stafford teacup"
DESCRIPTION = "Hand painted, a hairline on the rim."


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    shadow.reset()
    ebay_account.forget_verified()
    monkeypatch.setattr(shadow, "_run_inline", True)
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW", frozenset())
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW_PER_MINUTE", 100)
    monkeypatch.setattr(listing_sync.db, "get_prefs", lambda _uid: {})
    yield
    shadow.reset()
    ebay_account.forget_verified()


def _listing(**kw) -> Listing:
    base = dict(title=TITLE, description=DESCRIPTION, price=25.0, quantity=1,
                category_id="20697")
    base.update(kw)
    return Listing(**base)


class FakeTrading:
    """listing_sync's view of ebay_trading: verify_listing, answering None
    or raising `error` (a callable of the candidate picks per call)."""

    def __init__(self, error=None):
        self.error = error
        self.calls: list[tuple] = []

    def verify_listing(self, token, candidate, urls, **kw):
        self.calls.append((candidate.title, candidate.description, list(urls), kw))
        err = self.error(candidate) if callable(self.error) else self.error
        if err is not None:
            raise err


class FakeCheck:
    """ebay_listing_api.verify_listing."""

    def __init__(self, error=None):
        self.error = error
        self.calls: list[tuple] = []

    def __call__(self, token, candidate, urls, **kw):
        self.calls.append((candidate.title, candidate.description, list(urls), kw))
        if self.error is not None:
            raise self.error


def _wire(monkeypatch, trading_error=None, check_error=None, *, on=True,
          scopes=(api.LISTING_SCOPE,)):
    t, c = FakeTrading(trading_error), FakeCheck(check_error)
    monkeypatch.setattr(listing_sync, "ebay_trading", t)
    monkeypatch.setattr(api, "verify_listing", c)
    if on:
        monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW", frozenset({"check"}))
    shadow.note_token(TOKEN, list(scopes) if scopes is not None else None)
    return t, c


def _verify(subject="s-1"):
    return listing_sync.verifier(TOKEN, URLS, CREDS, subject=subject)


def _e240():
    return trading.TradingError("eBay says no", code="240")


# --- off unless asked for --------------------------------------------------------------

def test_off_by_default_the_check_asks_nothing(monkeypatch):
    t, c = _wire(monkeypatch, on=False)
    _verify()(_listing())
    assert len(t.calls) == 1 and c.calls == []
    assert shadow.health()["counts"] == {}


@pytest.mark.parametrize("raw, want", [
    ("all", frozenset(config.EBAY_LISTING_API_SHADOW_READS)),
    ("all,check", frozenset(config.EBAY_LISTING_API_SHADOW_READS) | {"check"}),
    ("check", frozenset({"check"})),
    ("listing, CHECK", frozenset({"listing", "check"})),
])
def test_all_means_the_reads_and_the_check_is_named_on_its_own(raw, want):
    """An owner who set "all" for the reads in step 3 did not choose a
    createListing call, so deploying step 4 sends none for them."""
    assert config._shadow_reads(raw) == want


@pytest.mark.parametrize("scopes", [
    [api.LISTING_READ_SCOPE],            # a read scope is not enough
    None,                                # a connection from before the scopes
    [],
])
def test_a_connection_without_the_write_scope_is_not_asked(monkeypatch, scopes):
    _t, c = _wire(monkeypatch, scopes=scopes)
    _verify()(_listing())
    assert c.calls == []


def test_a_connection_with_the_write_scope_is_asked(monkeypatch):
    _t, c = _wire(monkeypatch, scopes=[api.LISTING_SCOPE])
    _verify()(_listing())
    assert len(c.calls) == 1


# --- verdicts --------------------------------------------------------------------------

def test_both_accepting_agree(monkeypatch):
    _wire(monkeypatch)
    assert _verify()(_listing()) is None
    health = shadow.health()
    assert health["counts"]["check"] == {"compared": 1, "same": 1, "different": 0,
                                        "failed": 0, "skipped": 0}
    assert health["check_codes"] == {"accepted -> accepted": 1}


def test_both_refusing_agree_and_the_codes_are_paired(monkeypatch):
    refused = _e240()
    _wire(monkeypatch, trading_error=refused, check_error=api.Refused(
        "No.", code="LSTNG_BLOCKED", codes=["LSTNG_BLOCKED", "LSTNG_POLICY"]))
    with pytest.raises(trading.TradingError) as err:
        _verify()(_listing())
    # The caller gets Trading's own exception: the diagnosis reads its 240.
    assert err.value is refused
    health = shadow.health()
    assert health["counts"]["check"]["same"] == 1
    assert health["check_codes"] == {"240 -> LSTNG_BLOCKED+LSTNG_POLICY": 1}


def test_a_different_verdict_is_logged_by_id_and_code_only(monkeypatch, caplog):
    _wire(monkeypatch, trading_error=_e240())
    with caplog.at_level(logging.DEBUG, logger="thryft"):
        with pytest.raises(trading.TradingError):
            _verify("s-1")(_listing())
    health = shadow.health()
    assert health["counts"]["check"]["different"] == 1
    assert health["last_difference"]["check"] == (
        "s-1: Trading refused it (240), the Listing API accepted it")
    assert health["check_codes"] == {"240 -> accepted": 1}
    assert "s-1" in caplog.text
    assert TITLE not in caplog.text and DESCRIPTION not in caplog.text
    assert TITLE not in str(health) and DESCRIPTION not in str(health)


def test_the_listing_api_refusing_what_trading_took_is_a_difference(monkeypatch):
    _wire(monkeypatch, check_error=api.Refused("No.", code="LSTNG_PHOTOS"))
    assert _verify()(_listing()) is None
    assert shadow.health()["last_difference"]["check"] == (
        "s-1: Trading accepted it, the Listing API refused it (LSTNG_PHOTOS)")


@pytest.mark.parametrize("error", [
    trading.Unreachable("Couldn't reach eBay."),
    trading.RateLimited("Wait."),
    trading.UnknownOutcome("Unknown.", call="VerifyAddItem"),
    trading.TradingError("Add a ship-from ZIP first."),   # no eBay code
    RuntimeError("a bug"),
])
def test_a_trading_answer_that_is_no_verdict_is_not_compared(monkeypatch, error):
    _t, c = _wire(monkeypatch, trading_error=error)
    with pytest.raises(type(error)) as err:
        _verify()(_listing())
    assert err.value is error
    assert c.calls == []
    assert shadow.health()["counts"] == {}


@pytest.mark.parametrize("error", [
    trading.Unreachable("Couldn't reach eBay."),
    trading.RateLimited("Wait."),
    api.NotSent("eBay won't take a mix of its own photos and uploaded ones."),
    trading.TradingError(api._RECONNECT_MESSAGE, code="403"),
    trading.TradingError("A malformed request.", code="BAD_USER_INPUT"),
    RuntimeError("a bug"),
])
def test_a_listing_api_without_a_verdict_is_a_failure_not_a_difference(
        monkeypatch, error):
    _wire(monkeypatch, check_error=error)
    assert _verify()(_listing()) is None
    row = shadow.health()["counts"]["check"]
    assert row["failed"] == 1 and row["compared"] == 0 and row["different"] == 0


def test_a_token_refused_for_scope_is_not_asked_again(monkeypatch):
    _t, c = _wire(monkeypatch, check_error=trading.TradingError(
        api._RECONNECT_MESSAGE, code="403"))
    verify = _verify()
    verify(_listing())
    verify(_listing())
    assert len(c.calls) == 1


def test_the_cap_skips_and_counts(monkeypatch):
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW_PER_MINUTE", 1)
    _t, c = _wire(monkeypatch)
    verify = _verify()
    verify(_listing())
    verify(_listing())
    assert len(c.calls) == 1
    assert shadow.health()["counts"]["check"]["skipped"] == 1


# --- the same question -----------------------------------------------------------------

def test_each_probe_asks_the_listing_api_what_trading_was_asked(monkeypatch, caplog):
    """The diagnosis varies the photos and the policies at the verifier;
    the Listing API is put the identical question each time, and the log
    says which probe it was."""
    t, c = _wire(monkeypatch, check_error=api.Refused("No.", code="LSTNG_X"))
    other = {"fulfillment_policy_id": "F9", "payment_policy_id": "P1",
             "return_policy_id": "R1"}
    verify = _verify("s-7")
    with caplog.at_level(logging.WARNING, logger="thryft"):
        verify(_listing())
        verify(_listing(), with_photos=False)
        verify(_listing(), use_policies=other)
        verify(_listing(), with_policies=False, with_international=False)
        verify(ebay_account.plain_wording(_listing()))
    assert c.calls == t.calls
    assert c.calls[1][2] == []
    assert c.calls[2][3]["policies"] == other
    assert c.calls[3][3]["policies"] is None
    assert c.calls[4][0] == ebay_account.NEUTRAL_TITLE
    for label in ("s-7 differs", "s-7 (without photos)", "s-7 (on other policies)",
                  "s-7 (without policies, without international)"):
        assert label in caplog.text


def test_the_check_reads_a_copy_of_the_listing(monkeypatch):
    """A worker may reach the check after the caller has moved on and
    changed its listing (the next probe rewords it)."""
    class Later:
        def __init__(self):
            self.jobs: list = []

        def submit(self, fn, *args):
            self.jobs.append((fn, args))

    later = Later()
    monkeypatch.setattr(shadow, "_run_inline", False)
    monkeypatch.setattr(shadow, "_pool", lambda: later)
    _t, c = _wire(monkeypatch)
    listing = _listing()
    _verify()(listing)
    listing.title = "Changed after the check was asked"
    fn, args = later.jobs[0]
    fn(*args)
    assert c.calls[0][0] == TITLE


def test_without_a_subject_the_log_still_names_no_content(monkeypatch, caplog):
    _wire(monkeypatch, trading_error=_e240())
    with caplog.at_level(logging.DEBUG, logger="thryft"):
        with pytest.raises(trading.TradingError):
            listing_sync.verifier(TOKEN, URLS, CREDS)(_listing())
    assert "a listing" in shadow.health()["last_difference"]["check"]
    assert TITLE not in caplog.text


# --- the diagnosis is untouched --------------------------------------------------------

def _diagnose(monkeypatch, refuse):
    ebay_account.forget_verified()
    t = FakeTrading(refuse)
    monkeypatch.setattr(listing_sync, "ebay_trading", t)
    issues = ebay_account.publish_block_issues(
        _e240(), CREDS, listing=_listing(), verify=_verify(),
        payments=lambda _t: {"status": "OPTED_IN"}, privileges=lambda _t: None)
    return issues, t


@pytest.mark.parametrize("refuse", [
    lambda _c: _e240(),                                          # the account
    lambda c: None if c.title == ebay_account.NEUTRAL_TITLE else _e240(),  # words
])
def test_a_240_diagnosis_says_the_same_with_the_check_on(monkeypatch, refuse):
    """Trading's verdicts drive the diagnosis whatever the Listing API says:
    here it accepts every probe, and the seller is told the same thing."""
    off, _ = _diagnose(monkeypatch, refuse)
    check = FakeCheck()
    monkeypatch.setattr(api, "verify_listing", check)
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW", frozenset({"check"}))
    shadow.note_token(TOKEN, [api.LISTING_SCOPE])
    on, t = _diagnose(monkeypatch, refuse)
    assert on == off
    assert len(t.calls) > 1 and check.calls == t.calls


# --- a check that created a listing ----------------------------------------------------

def test_a_check_ebay_answered_with_a_listing_stops_the_check(monkeypatch, caplog):
    _t, c = _wire(monkeypatch, check_error=api.CheckCreatedListing(
        "eBay created a listing.", item_id="987654321012",
        code="CreateListingSuccess"))
    monkeypatch.setattr(config, "EBAY_LISTING_API_SHADOW",
                        frozenset({"check", "listing"}))
    verify = _verify()
    with caplog.at_level(logging.ERROR, logger="thryft"):
        assert verify(_listing()) is None
    assert "987654321012" in caplog.text
    health = shadow.health()
    assert "987654321012" in health["check_stopped"]
    assert health["counts"]["check"]["failed"] == 1

    verify(_listing())
    assert len(c.calls) == 1

    # Only the check stops: the reads go on.
    asked = []
    monkeypatch.setattr(api, "get_listing",
                        lambda *a, **k: asked.append(a) or {})
    shadow.listing(TOKEN, "111", {})
    assert asked

    # A restart (here, reset) is what clears it.
    shadow.reset()
    shadow.note_token(TOKEN, [api.LISTING_SCOPE])
    verify(_listing())
    assert len(c.calls) == 2


# --- the tally -------------------------------------------------------------------------

def test_the_code_tally_is_bounded(monkeypatch):
    monkeypatch.setattr(shadow, "_CHECK_CODES_KEPT", 2)
    shadow.diff_check(("refused", ("240",)), ("refused", ("A",)))
    shadow.diff_check(("refused", ("240",)), ("refused", ("B",)))
    shadow.diff_check(("refused", ("240",)), ("refused", ("C",)))
    shadow.diff_check(("refused", ("240",)), ("refused", ("A",)))
    assert shadow.health()["check_codes"] == {
        "240 -> A": 2, "240 -> B": 1, "other": 1}


def test_codes_come_in_a_steady_order():
    """eBay orders its codes as it likes; the tally should not split one
    pair into two by order."""
    assert (shadow._side(("refused", ("21919188", "240")))
            == shadow._side(("refused", ("240", "21919188"))))
