"""The account a connect link names is the account the store joins.

A connect from the app carries a ticket naming the app's account. The browser
it opens in may be signed in to the website as somebody else: on Android a
Custom Tab shares Chrome's cookies, and a seller can be signed in to the two
hostnames as two people. That session used to win silently -- the ticket was
ignored, no confirmation was shown, and the store joined whichever account
the browser happened to hold, which was then told "Connected to eBay"
(OA-06).

Now a valid ticket decides the account, and a session only skips the confirm
page when it names that same account. A ticket that fails to verify is
refused, not quietly replaced by the session. A ticket or a signed state for
an account that was deleted or disabled attaches nothing. And a browser that
is signed in as somebody else is told the store joined another account, not
that it connected.
"""
from __future__ import annotations

import re
from html import unescape
from urllib.parse import parse_qs, urlsplit

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import auth, main, ratelimit  # noqa: E402

EBAY_CONSENT = "https://auth.ebay.example/oauth2/authorize"


@pytest.fixture
def shop(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.deps, "db", dbmod)
    monkeypatch.setattr(main.config, "ebay_oauth_ready", lambda: True)
    monkeypatch.setattr(main.config, "OAUTH_ORIGIN", "")
    monkeypatch.setattr(main.ebay_auth, "authorize_url",
                        lambda state: f"{EBAY_CONSENT}?state={state}")
    exchanged: list[str] = []

    def _exchange(code):
        exchanged.append(code)
        return {"access_token": "a", "refresh_token": "r"}
    monkeypatch.setattr(main.ebay_auth, "exchange_code", _exchange)
    monkeypatch.setattr(main.ebay_auth, "fetch_policies_and_location",
                        lambda _t: {})
    monkeypatch.setattr(main.ebay_auth, "fetch_user_identity",
                        lambda _t: {"userId": "EBAY-1", "username": "the-store"})
    monkeypatch.setattr(main.ebay_auth, "policy_ids_on_account",
                        lambda _t: {"fulfillment": set(), "payment": set(),
                                    "return": set()})
    monkeypatch.setattr(main.ebay_auth, "location_keys_on_account",
                        lambda _t: set())
    ratelimit.reset()
    uids = {}
    for name in ("alice", "bob"):
        signup = TestClient(main.app)
        res = signup.post("/api/auth/signup", json={
            "email": f"{name}@example.com", "password": "a-long-passphrase"})
        assert res.status_code == 200, res.text
        uids[name] = res.json()["user"]["id"]
    return dbmod, uids, exchanged


def browser(signed_in_as: str = "") -> TestClient:
    b = TestClient(main.app, follow_redirects=False)
    if signed_in_as:
        assert b.post("/api/auth/login", json={
            "email": f"{signed_in_as}@example.com",
            "password": "a-long-passphrase"}).status_code == 200
    return b


def _continue_link(page: str) -> str:
    (href,) = re.findall(r'<a href="([^"]+)"[^>]*>Continue to', page)
    return unescape(href)


def _state(resp) -> str:
    return parse_qs(urlsplit(resp.headers["location"]).query)["state"][0]


def _through_the_confirm_page(b, uid, marketplace="ebay") -> str:
    page = b.get(f"/api/{marketplace}/connect",
                 params={"ticket": auth.make_ticket(uid, "connect")})
    assert page.status_code == 200, page.text
    return _state(b.get(_continue_link(page.text)))


# --- which account ------------------------------------------------------------

def test_a_ticket_for_another_account_stops_at_the_confirm_page(shop):
    _db, uids, _ex = shop
    b = browser("bob")

    res = b.get("/api/ebay/connect",
                params={"ticket": auth.make_ticket(uids["alice"], "connect")})

    assert res.status_code == 200, "went to eBay for the browser's account"
    assert not res.headers.get("location")
    page = unescape(res.text)
    assert "al•••@example.com" in page            # the account it will join
    assert "b•••@example.com" in page             # the one this browser holds
    assert "not that one" in page


def test_continuing_connects_the_tickets_account_not_the_browsers(shop):
    _db, uids, _ex = shop
    b = browser("bob")

    state = _through_the_confirm_page(b, uids["alice"])

    assert auth.verify_state(state)[0] == uids["alice"]


def test_a_ticket_for_the_browsers_own_account_goes_straight_on(shop):
    """Nothing to ask: the browser and the app are the same seller."""
    _db, uids, _ex = shop
    b = browser("alice")

    res = b.get("/api/ebay/connect",
                params={"ticket": auth.make_ticket(uids["alice"], "connect")})

    assert res.status_code in (302, 307)
    assert auth.verify_state(_state(res))[0] == uids["alice"]


def test_a_session_alone_still_goes_straight_on(shop):
    _db, uids, _ex = shop
    res = browser("bob").get("/api/ebay/connect")
    assert res.status_code in (302, 307)
    assert auth.verify_state(_state(res))[0] == uids["bob"]


@pytest.mark.parametrize("stale", ["expired", "garbled"])
def test_a_ticket_that_does_not_verify_is_not_replaced_by_the_session(shop, stale):
    """It named somebody. Connecting whoever this browser is signed in as
    instead is the silent swap this file is about."""
    _db, uids, _ex = shop
    ticket = (auth.make_ticket(uids["alice"], "connect", ttl_seconds=-5)
              if stale == "expired" else "not-a-ticket")

    res = browser("bob").get("/api/ebay/connect", params={"ticket": ticket})

    assert res.status_code == 401
    assert not res.headers.get("location")
    assert res.headers["content-type"].startswith("text/html")
    assert "expired" in res.text and "Back to Thryft Shop" in res.text


# --- an account that is no longer there ------------------------------------------

@pytest.mark.parametrize("gone", ["deleted", "disabled"])
def test_a_ticket_for_an_account_that_is_gone_attaches_nothing(shop, gone):
    db, uids, _ex = shop
    # Minted while the account was there, as the app would have.
    ticket = auth.make_ticket(uids["alice"], "connect")
    if gone == "deleted":
        db.delete_user(uids["alice"])
    else:
        db.set_user_disabled(uids["alice"], True)

    res = browser().get("/api/ebay/connect", params={"ticket": ticket})

    # auth.verify_ticket refuses a ticket whose account is gone or disabled,
    # as it refuses an expired one: the route never learns whom it named.
    assert res.status_code == 401
    assert "Continue to eBay" not in res.text
    assert main.CONNECT_CONFIRM_COOKIE not in res.headers.get("set-cookie", "")


@pytest.mark.parametrize("gone", ["deleted", "disabled"])
def test_a_callback_for_an_account_that_is_gone_saves_nothing(shop, gone):
    """The state was signed while the account existed; the seller was at
    eBay while it was deleted or disabled."""
    db, uids, exchanged = shop
    b = browser()
    state = _through_the_confirm_page(b, uids["alice"])
    if gone == "deleted":
        db.delete_user(uids["alice"])
    else:
        db.set_user_disabled(uids["alice"], True)

    res = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert res.headers["location"] == "/?ebay=error&why=expired"
    assert exchanged == []
    assert not (db.get_ebay_account(uids["alice"]) or {}).get("refresh_token")


def test_an_outage_while_checking_the_account_is_a_page_not_a_crash(shop, monkeypatch):
    db, uids, _ex = shop

    # Minted first: making a ticket reads the account too (its session
    # generation goes in it), and the outage is the connect's, not the app's.
    ticket = auth.make_ticket(uids["alice"], "connect")

    def _down(_uid):
        raise db.StorageUnavailable("down")
    monkeypatch.setattr(db, "get_user_by_id", _down)

    res = browser().get("/api/ebay/connect", params={"ticket": ticket})

    assert res.status_code == 503
    assert res.headers["content-type"].startswith("text/html")
    assert "Back to Thryft Shop" in res.text


# --- what the browser is told --------------------------------------------------------

def test_a_browser_signed_in_as_someone_else_is_not_told_it_connected(shop):
    """The store joined Alice, as the page Bob's browser confirmed said it
    would. Bob's screen used to read "Connected to eBay as @the-store"."""
    db, uids, exchanged = shop
    b = browser("bob")
    state = _through_the_confirm_page(b, uids["alice"])

    res = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert res.headers["location"] == "/?ebay=error&why=other_account"
    assert exchanged == ["c"]
    assert db.get_ebay_account(uids["alice"])["refresh_token"] == "r"
    assert not (db.get_ebay_account(uids["bob"]) or {}).get("refresh_token")


def test_the_accounts_own_browser_is_still_told_it_connected(shop):
    db, uids, _ex = shop
    b = browser("alice")
    state = _state(b.get("/api/ebay/connect"))

    res = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert res.headers["location"] == "/?ebay=connected&as=the-store"


def test_the_other_marketplaces_say_so_too(shop, every_marketplace, monkeypatch):
    from backend.marketplaces.depop_provider import DepopProvider
    monkeypatch.setattr(DepopProvider, "oauth_ready", lambda self: True)
    monkeypatch.setattr(DepopProvider, "authorize_url",
                        lambda self, state: (f"https://depop.example/auth?state={state}", {}))
    monkeypatch.setattr(DepopProvider, "exchange_code",
                        lambda self, code, flow: {"access_token": "a",
                                                  "refresh_token": "r"})
    _db, uids, _ex = shop
    b = browser("bob")
    state = _through_the_confirm_page(b, uids["alice"], marketplace="depop")

    res = b.get("/api/depop/callback", params={"code": "c", "state": state})

    assert res.headers["location"] == "/?connect_error=depop&why=other_account"


# --- a flow that has ended cannot be run again (OA-09) ------------------------
#
# The nonce cookie binds a flow to the browser that started it, for ten
# minutes. It used to be cleared only when the flow succeeded or came back
# with no code, so after eBay refused a code, the network failed or the save
# did not commit, the same signed state still worked in that browser with
# any other code for the rest of those ten minutes.

def _ends(res, cookie: str) -> bool:
    return any(h.startswith(f"{cookie}=") and "max-age=0" in h.lower()
               for h in res.headers.get_list("set-cookie"))


@pytest.mark.parametrize("how", ["refused", "network", "storage", "declined"])
def test_a_flow_that_failed_cannot_be_finished_later(shop, monkeypatch, how):
    import httpx

    db, uids, exchanged = shop
    record = main.ebay_auth.exchange_code

    def _first_fails(code):
        if code == "first" and how == "refused":
            raise main.ebay_auth.OAuthError("refused", code="invalid_grant")
        if code == "first" and how == "network":
            raise httpx.ConnectError("unreachable")
        return record(code)
    monkeypatch.setattr(main.ebay_auth, "exchange_code", _first_fails)
    if how == "storage":
        real_save = db.save_ebay_account

        def _save_once_fails(uid, **kw):
            if not exchanged[1:]:
                raise db.StorageUnavailable("down")
            return real_save(uid, **kw)
        monkeypatch.setattr(db, "save_ebay_account", _save_once_fails)
    b = browser("alice")
    state = _state(b.get("/api/ebay/connect"))

    first = b.get("/api/ebay/callback", params=(
        {"error": "access_denied", "state": state} if how == "declined"
        else {"code": "first", "state": state}))
    assert "ebay=error" in first.headers["location"]
    assert _ends(first, main.EBAY_NONCE_COOKIE)

    again = b.get("/api/ebay/callback", params={"code": "second", "state": state})

    assert again.headers["location"] == "/?ebay=error&why=expired"
    assert "second" not in exchanged
    assert not (db.get_ebay_account(uids["alice"]) or {}).get("refresh_token")


def test_a_flow_for_an_account_that_went_away_is_ended_too(shop):
    db, uids, _ex = shop
    b = browser("alice")
    state = _state(b.get("/api/ebay/connect"))
    db.set_user_disabled(uids["alice"], True)

    res = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert res.headers["location"] == "/?ebay=error&why=expired"
    assert _ends(res, main.EBAY_NONCE_COOKIE)


def test_a_finished_flow_cannot_be_finished_twice(shop):
    db, uids, exchanged = shop
    b = browser("alice")
    state = _state(b.get("/api/ebay/connect"))
    assert b.get("/api/ebay/callback", params={"code": "c", "state": state}
                 ).headers["location"] == "/?ebay=connected&as=the-store"

    again = b.get("/api/ebay/callback", params={"code": "c2", "state": state})

    assert again.headers["location"] == "/?ebay=error&why=expired"
    assert exchanged == ["c"]


def test_a_callback_that_is_not_this_browsers_flow_leaves_its_flow_alone(shop):
    """A stray or forged callback (a state this browser did not start) is
    refused, and does not cancel the flow this browser does have running:
    two connects started in two tabs still let the later one finish."""
    _db, uids, exchanged = shop
    b = browser("alice")
    state = _state(b.get("/api/ebay/connect"))

    stray = b.get("/api/ebay/callback", params={
        "code": "x", "state": auth.make_state(uids["alice"], "another-flow")})
    assert stray.headers["location"] == "/?ebay=error&why=expired"
    assert not _ends(stray, main.EBAY_NONCE_COOKIE)

    res = b.get("/api/ebay/callback", params={"code": "c", "state": state})
    assert res.headers["location"] == "/?ebay=connected&as=the-store"
    assert exchanged == ["c"]


def test_another_marketplaces_failed_flow_is_ended_too(shop, every_marketplace,
                                                       monkeypatch):
    from backend.marketplaces.depop_provider import DepopProvider
    codes: list[str] = []

    def _exchange(self, code, flow):
        codes.append(code)
        if code == "first":
            raise RuntimeError("Depop refused the code")
        return {"access_token": "a", "refresh_token": "r"}
    monkeypatch.setattr(DepopProvider, "oauth_ready", lambda self: True)
    monkeypatch.setattr(DepopProvider, "authorize_url",
                        lambda self, state: (f"https://depop.example/auth?state={state}", {}))
    monkeypatch.setattr(DepopProvider, "exchange_code", _exchange)
    _db, _uids, _ex = shop
    b = browser("alice")
    state = _state(b.get("/api/depop/connect"))
    flow = main._flow_cookie("depop")

    first = b.get("/api/depop/callback", params={"code": "first", "state": state})
    assert first.headers["location"] == "/?connect_error=depop"
    assert _ends(first, flow)

    again = b.get("/api/depop/callback", params={"code": "second", "state": state})
    assert again.headers["location"] == "/?connect_error=depop"
    assert codes == ["first"]


# --- one eBay store, one Thryft Shop login, if the owner chooses (CO-02) -------
#
# Whether one eBay store may be connected to two Thryft Shop logins is the
# owner's decision (a seller who signs up twice, once with Apple and once
# with email, gets there without meaning to). EBAY_ONE_LOGIN_PER_STORE is
# that decision. Off, the default, keeps today's behaviour exactly.

def _connect_the_store(b) -> str:
    state = _state(b.get("/api/ebay/connect"))
    return b.get("/api/ebay/callback",
                 params={"code": "c", "state": state}).headers["location"]


def test_by_default_a_second_login_may_connect_the_same_store(shop):
    db, uids, _ex = shop
    assert main.config.EBAY_ONE_LOGIN_PER_STORE is False
    assert _connect_the_store(browser("alice")) == "/?ebay=connected&as=the-store"

    assert _connect_the_store(browser("bob")) == "/?ebay=connected&as=the-store"
    assert db.get_ebay_account(uids["bob"])["refresh_token"] == "r"


def test_with_the_switch_on_a_second_login_is_turned_away(shop, monkeypatch):
    db, uids, _ex = shop
    monkeypatch.setattr(main.config, "EBAY_ONE_LOGIN_PER_STORE", True)
    assert _connect_the_store(browser("alice")) == "/?ebay=connected&as=the-store"

    assert _connect_the_store(browser("bob")) == "/?ebay=error&why=store_taken"

    assert not (db.get_ebay_account(uids["bob"]) or {}).get("refresh_token")
    alice = db.get_ebay_account(uids["alice"])
    assert alice["refresh_token"] == "r" and alice["ebay_user_id"] == "EBAY-1"


def test_with_the_switch_on_a_login_that_disconnected_lets_the_store_go(
        shop, monkeypatch):
    """Disconnecting ends the link but keeps the eBay user id on the row, so
    that reconnecting the same store restores its saved preferences. A login
    that has let the store go must not keep every other login away from it
    for ever, telling them it is "already connected" when it is not. The
    store is held by whichever login's link is live."""
    db, uids, _ex = shop
    monkeypatch.setattr(main.config, "EBAY_ONE_LOGIN_PER_STORE", True)
    alice = browser("alice")
    assert _connect_the_store(alice) == "/?ebay=connected&as=the-store"
    assert alice.post("/api/ebay/disconnect").status_code == 200
    assert db.get_ebay_account(uids["alice"])["ebay_user_id"] == "EBAY-1"

    assert _connect_the_store(browser("bob")) == "/?ebay=connected&as=the-store"
    assert db.get_ebay_account(uids["bob"])["refresh_token"] == "r"

    # Now bob holds it, so alice coming back is the second login.
    assert _connect_the_store(alice) == "/?ebay=error&why=store_taken"
    assert not db.get_ebay_account(uids["alice"])["refresh_token"]


def test_with_the_switch_on_an_unreadable_holder_saves_nothing(shop, monkeypatch):
    """Whether the other login's link is live is part of the question. If it
    cannot be read, the connect stops as it does when the lookup fails."""
    db, uids, _ex = shop
    monkeypatch.setattr(main.config, "EBAY_ONE_LOGIN_PER_STORE", True)
    assert _connect_the_store(browser("alice")) == "/?ebay=connected&as=the-store"
    real = db.get_ebay_account

    def _alice_unreadable(uid):
        if uid == uids["alice"]:
            raise db.StorageUnavailable("down")
        return real(uid)
    monkeypatch.setattr(db, "get_ebay_account", _alice_unreadable)

    assert _connect_the_store(browser("bob")) == "/?ebay=error&why=storage"
    assert not (real(uids["bob"]) or {}).get("refresh_token")


def test_with_the_switch_on_the_same_login_can_still_reconnect(shop, monkeypatch):
    monkeypatch.setattr(main.config, "EBAY_ONE_LOGIN_PER_STORE", True)
    b = browser("alice")
    assert _connect_the_store(b) == "/?ebay=connected&as=the-store"
    assert _connect_the_store(b) == "/?ebay=connected&as=the-store"


def test_with_the_switch_on_an_unanswered_lookup_saves_nothing(shop, monkeypatch):
    db, uids, _ex = shop
    monkeypatch.setattr(main.config, "EBAY_ONE_LOGIN_PER_STORE", True)
    monkeypatch.setattr(db, "find_users_by_ebay_user_id",
                        lambda _id: db.UNAVAILABLE)

    assert _connect_the_store(browser("alice")) == "/?ebay=error&why=storage"
    assert not (db.get_ebay_account(uids["alice"]) or {}).get("refresh_token")


def test_with_the_switch_on_an_unreadable_identity_still_connects(shop, monkeypatch):
    """Nothing to compare: eBay's identity call is best-effort. The connect
    goes ahead as it always has, and the storage layer keeps two logins'
    records apart (package consistency, CO-02 steps 1-2)."""
    db, uids, _ex = shop
    monkeypatch.setattr(main.config, "EBAY_ONE_LOGIN_PER_STORE", True)

    def _unreadable(_token):
        raise RuntimeError("identity scope not granted")
    monkeypatch.setattr(main.ebay_auth, "fetch_user_identity", _unreadable)

    assert _connect_the_store(browser("alice")) == "/?ebay=connected"
    assert db.get_ebay_account(uids["alice"])["refresh_token"] == "r"


def test_the_app_is_told_why_in_words(shop):
    title, sentence = main._connect_ending("/?ebay=error&why=store_taken")
    assert title == "Not connected"
    assert "already connected to another Thryft Shop login" in sentence
    assert "eBay" in sentence


def test_the_switch_reads_like_every_other(fresh_config, monkeypatch):
    try:
        for raw, on in (("", False), ("0", False), ("no", False), ("1", True),
                        ("true", True), (" ON ", True)):
            assert fresh_config(EBAY_ONE_LOGIN_PER_STORE=raw).EBAY_ONE_LOGIN_PER_STORE is on, raw
    finally:
        # fresh_config reloads the settings on its way out, BEFORE monkeypatch
        # puts the environment back, and this variable is not one it scrubs:
        # left set, the reload would keep the switch on for every later test
        # in this process. Unset, the reload restores the default.
        monkeypatch.delenv("EBAY_ONE_LOGIN_PER_STORE", raising=False)
