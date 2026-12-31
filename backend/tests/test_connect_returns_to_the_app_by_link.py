"""A marketplace sign-in started from the app comes back to the app by link.

The app ran the whole connect inside its own webview, with the native bridge
exposed to eBay's and Etsy's pages (OA-01), and on Android the flow had no
way back at all: the page at the end pointed the webview at
NATIVE_APP_ORIGIN, which is capacitor://localhost, and an Android webview
does not live there (OA-02).

A new app opens the connect in the system browser and adds `return=link`.
The marketplace still comes back to the server's own callback -- the RuName
and the registered redirect URIs do not change -- and the callback finishes
the exchange and saves the connection exactly as before. Only then does it
hand the browser to com.thryftshop.app://connect?result=<note>. The note says
how the connect ended; the app redeems it with its own bearer token at
POST /api/auth/connect-result. It is signed, single-use, five minutes long,
made for one account, and holds no username, token or authorization code.

Without `return=link`, the installed builds' flow (native=1) and the
website's flow are what they were.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import re
from html import unescape
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402
from starlette.requests import Request  # noqa: E402

from backend import auth, main, ratelimit  # noqa: E402
from backend.services import connect_result  # noqa: E402

EBAY_CONSENT = "https://auth.ebay.example/oauth2/authorize"
APP_LINK = "com.thryftshop.app://connect"


@pytest.fixture
def world(dbmod, monkeypatch):
    """eBay stubbed at its edges (consent URL, code exchange, account
    lookups), a scratch database, and a way to sign sellers up."""
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.deps, "db", dbmod)
    monkeypatch.setattr(main.config, "ebay_oauth_ready", lambda: True)
    monkeypatch.setattr(main.config, "OAUTH_ORIGIN", "")
    monkeypatch.setattr(main.config, "APP_URL_SCHEME", "com.thryftshop.app")
    monkeypatch.setattr(main.ebay_auth, "authorize_url",
                        lambda state: f"{EBAY_CONSENT}?state={state}")
    exchanged: list[str] = []

    def _exchange(code):
        exchanged.append(code)
        return {"access_token": "the-access-token",
                "refresh_token": "the-refresh-token"}
    monkeypatch.setattr(main.ebay_auth, "exchange_code", _exchange)
    monkeypatch.setattr(main.ebay_auth, "fetch_policies_and_location",
                        lambda _t: {})
    monkeypatch.setattr(main.ebay_auth, "fetch_user_identity",
                        lambda _t: {"userId": "EBAY-1", "username": "alice-store"})
    monkeypatch.setattr(main.ebay_auth, "policy_ids_on_account",
                        lambda _t: {"fulfillment": set(), "payment": set(),
                                    "return": set()})
    monkeypatch.setattr(main.ebay_auth, "location_keys_on_account",
                        lambda _t: set())
    ratelimit.reset()

    def seller(email: str) -> SimpleNamespace:
        app = TestClient(main.app)
        res = app.post("/api/auth/signup",
                       json={"email": email, "password": "a-long-passphrase"})
        assert res.status_code == 200, res.text
        body = res.json()
        # The app talks to the server with its bearer token, and nothing else.
        app.cookies.clear()
        app.headers["Authorization"] = f"Bearer {body['token']}"
        return SimpleNamespace(uid=body["user"]["id"], app=app, email=email)

    return SimpleNamespace(db=dbmod, seller=seller, exchanged=exchanged)


def _browser() -> TestClient:
    """The system browser: no Thryft session, follows nothing by itself."""
    return TestClient(main.app, follow_redirects=False)


def _link(page: str, label: str) -> str:
    (href,) = re.findall(rf'<a href="([^"]+)"[^>]*>{label}</a>', page)
    return unescape(href)


def _note(link: str) -> str:
    return parse_qs(urlsplit(link).query)["result"][0]


def _start(seller, browser, marketplace="ebay", **extra) -> str:
    """The app's half: a ticket, then the system browser at the connect
    route, through the confirmation, to the marketplace. Returns the state
    the marketplace will hand back."""
    ticket = seller.app.post("/api/auth/connect-ticket").json()["ticket"]
    params = {"ticket": ticket, "native": "1", "return": "link", **extra}
    page = browser.get(f"/api/{marketplace}/connect", params=params)
    assert page.status_code == 200, page.text
    onward = browser.get(_link(page.text, r"Continue to [^<]+"))
    assert onward.status_code in (302, 307), onward.text
    return parse_qs(urlsplit(onward.headers["location"]).query)["state"][0]


def _connect(seller, browser=None, **callback) -> str:
    """A whole connect from the app; returns the link it ends on."""
    b = browser or _browser()
    state = _start(seller, b)
    params = {"code": "the-code", "state": state, **callback}
    if "error" in callback:
        params.pop("code")
    page = b.get("/api/ebay/callback", params=params)
    assert page.status_code == 200, page.text
    return _link(page.text, "Return to Thryft Shop")


def _redeem(seller, note):
    return seller.app.post("/api/auth/connect-result", json={"result": note})


# --- the way there ------------------------------------------------------------

def test_the_ticket_says_this_server_can_return_by_link(world):
    """An app that finds this missing is talking to an older server and
    keeps the in-webview flow, which that server still finishes."""
    alice = world.seller("alice@example.com")
    body = alice.app.post("/api/auth/connect-ticket").json()
    assert body["return_by_link"] is True
    assert auth.verify_ticket(body["ticket"], "connect") == alice.uid


def test_the_link_flag_rides_through_the_confirmation(world):
    alice = world.seller("alice@example.com")
    ticket = alice.app.post("/api/auth/connect-ticket").json()["ticket"]

    page = _browser().get("/api/ebay/connect", params={
        "ticket": ticket, "native": "1", "return": "link"}).text

    onward = parse_qs(urlsplit(_link(page, "Continue to eBay")).query)
    assert onward["return"] == ["link"] and onward["native"] == ["1"]
    # Cancel goes back into the app by its own scheme, with no note: nothing
    # happened that the app has to be told about.
    assert _link(page, "Cancel") == APP_LINK


def test_the_flow_remembers_to_go_back_by_link(world):
    alice = world.seller("alice@example.com")
    b = _browser()
    _start(alice, b)
    assert b.cookies.get(main.NATIVE_RETURN_COOKIE) == "link"


# --- the way back -------------------------------------------------------------

def test_a_connect_ends_by_opening_the_app(world):
    alice = world.seller("alice@example.com")
    b = _browser()
    state = _start(alice, b)

    page = b.get("/api/ebay/callback",
                 params={"code": "the-code", "state": state})

    # The exchange and the save happen exactly as they always have...
    assert world.exchanged == ["the-code"]
    assert world.db.get_ebay_account(alice.uid)["refresh_token"] == "the-refresh-token"
    # ...and then the browser is handed to the app.
    assert page.status_code == 200
    assert page.headers["content-type"].startswith("text/html")
    assert page.headers["cache-control"] == "no-store"
    link = _link(page.text, "Return to Thryft Shop")
    assert link.startswith(f"{APP_LINK}?result=")
    (script,) = re.findall(r"<script>(.*?)</script>", page.text, re.S)
    assert json.dumps(link) in script
    digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
    csp = page.headers["content-security-policy"]
    assert f"script-src 'sha256-{digest}'" in csp
    assert "default-src 'none'" in csp
    assert "connected" in page.text and "All done" not in page.text
    # The flow's own cookie goes with it.
    assert main.NATIVE_RETURN_COOKIE not in b.cookies


def test_the_app_learns_how_it_went_with_its_own_token(world):
    alice = world.seller("alice@example.com")
    note = _note(_connect(alice))

    res = _redeem(alice, note)

    assert res.status_code == 200, res.text
    assert res.json() == {"marketplace": "ebay", "status": "connected", "why": ""}


def test_android_comes_back_too(world, monkeypatch):
    """OA-02: the app's origin on Android is https://localhost, and a page
    aimed at it went nowhere. The link is the same on both platforms."""
    monkeypatch.setattr(main.config, "NATIVE_APP_ORIGIN", "https://localhost")
    alice = world.seller("alice@example.com")
    b = _browser()
    state = _start(alice, b)

    page = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert _link(page.text, "Return to Thryft Shop").startswith(f"{APP_LINK}?result=")
    assert "https://localhost" not in page.text


def test_the_note_names_the_outcome_and_nothing_else(world):
    """No eBay user name, no token, no authorization code: a note that
    reaches the wrong app is useless, and tells it nothing."""
    alice = world.seller("alice@example.com")
    note = _note(_connect(alice))

    claims = json.loads(base64.urlsafe_b64decode(
        note.split(".")[1] + "=" * (-len(note.split(".")[1]) % 4)))

    assert set(claims) == {"sub", "purpose", "mkt", "st", "why", "jti", "iat", "exp"}
    assert claims["exp"] - claims["iat"] == connect_result.TTL_SECONDS == 300
    for secret in ("alice-store", "EBAY-1", "the-code", "the-access-token",
                   "the-refresh-token", "alice@example.com"):
        assert secret not in json.dumps(claims)


# --- single use, short life, one account ----------------------------------------

def test_a_note_is_read_once(world):
    alice = world.seller("alice@example.com")
    note = _note(_connect(alice))
    assert _redeem(alice, note).status_code == 200

    again = _redeem(alice, note)

    assert again.status_code == 410
    assert again.json()["code"] == "connect_result_used"
    assert again.json()["detail"]


def test_a_note_does_not_outlive_five_minutes(world):
    alice = world.seller("alice@example.com")
    then = dt.datetime.now(dt.timezone.utc) - dt.timedelta(
        seconds=connect_result.TTL_SECONDS + 1)
    old = connect_result.mint(alice.uid, "ebay", "connected", now=then)

    res = _redeem(alice, old)

    assert res.status_code == 410
    assert res.json()["code"] == "connect_result_expired"


def test_a_note_is_no_use_to_another_account_and_is_not_spent_by_it(world):
    alice = world.seller("alice@example.com")
    mallory = world.seller("mallory@example.com")
    note = _note(_connect(alice))

    stolen = _redeem(mallory, note)

    assert stolen.status_code == 409
    assert stolen.json()["code"] == "connect_result_other_account"
    assert "status" not in stolen.json(), "told the wrong account how it went"
    # Still Alice's to read.
    assert _redeem(alice, note).json()["status"] == "connected"


def test_redeeming_needs_the_apps_own_sign_in(world):
    alice = world.seller("alice@example.com")
    note = _note(_connect(alice))

    res = _browser().post("/api/auth/connect-result", json={"result": note})

    assert res.status_code == 401
    assert res.json()["code"] == "login_required"
    # Refused without being spent.
    assert _redeem(alice, note).status_code == 200


@pytest.mark.parametrize("result", ["", "garbage", "a.b.c", "x" * 5000, 12345])
def test_anything_that_is_not_a_note_is_refused_plainly(world, result):
    alice = world.seller("alice@example.com")
    res = _redeem(alice, result)
    assert res.status_code == 400
    assert res.json()["code"] == "connect_result_invalid"
    assert res.json()["detail"]


@pytest.mark.parametrize("body", [None, [], "a-note", {"note": "x"}])
def test_a_body_that_holds_no_note_is_refused_the_same_way(world, body):
    """Not FastAPI's own 422, which carries no code for the app to branch
    on -- and a caller with no sign-in is told that first."""
    alice = world.seller("alice@example.com")
    send = {} if body is None else {"json": body}

    res = alice.app.post("/api/auth/connect-result", **send)
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "connect_result_invalid"

    anonymous = _browser().post("/api/auth/connect-result", **send)
    assert anonymous.status_code == 401
    assert anonymous.json()["code"] == "login_required"


@pytest.mark.parametrize("raw", [b'{"result": ', b"result=a-note", b"\xff\xfe\xfa",
                                 b"[" * 100_000])
def test_a_body_that_is_not_json_is_refused_the_same_way(world, raw):
    """A body FastAPI cannot parse used to stop before the route ran, with
    the codeless 422 -- for a caller with no sign-in too."""
    alice = world.seller("alice@example.com")
    send = {"content": raw, "headers": {"Content-Type": "application/json"}}

    res = alice.app.post("/api/auth/connect-result", **send)
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "connect_result_invalid"

    anonymous = _browser().post("/api/auth/connect-result", **send)
    assert anonymous.status_code == 401
    assert anonymous.json()["code"] == "login_required"


def test_a_note_is_neither_a_session_nor_a_ticket(world):
    """Signed with a key of its own, so none of the three can stand in for
    another."""
    alice = world.seller("alice@example.com")
    note = connect_result.mint(alice.uid, "ebay", "connected")
    session = alice.app.headers["Authorization"].split(" ", 1)[1]
    ticket = auth.make_ticket(alice.uid, "connect")

    assert auth.verify_ticket(note, "connect") is None
    as_bearer = Request({"type": "http", "method": "GET", "path": "/",
                         "query_string": b"",
                         "headers": [(b"authorization", f"Bearer {note}".encode())]})
    assert auth.current_user(as_bearer) is None
    for impostor in (session, ticket):
        assert _redeem(alice, impostor).json()["code"] == "connect_result_invalid"


def test_a_spend_that_cannot_be_recorded_is_not_a_redemption(world, monkeypatch):
    """Single use only holds if the spend is written down. A database that
    cannot take it gets a 503 the app can retry -- not the outcome."""
    alice = world.seller("alice@example.com")
    note = _note(_connect(alice))

    def _down(*_a, **_k):
        raise world.db.StorageUnavailable("down")
    monkeypatch.setattr(world.db, "spend_connect_result", _down)
    res = _redeem(alice, note)
    monkeypatch.undo()

    assert res.status_code == 503
    assert res.json()["code"] == "connect_result_unavailable"
    assert "status" not in res.json()


# --- how it went, honestly --------------------------------------------------------

def test_a_decline_comes_back_as_a_decline(world):
    """Saying no on eBay's consent screen is the seller's choice. It used to
    read as an expired link; now it reads as what it was, and nothing is
    exchanged or saved."""
    alice = world.seller("alice@example.com")
    b = _browser()
    state = _start(alice, b)

    page = b.get("/api/ebay/callback",
                 params={"error": "access_denied", "state": state})

    assert "didn't allow access" in unescape(page.text)
    assert "All done" not in page.text
    note = _note(_link(page.text, "Return to Thryft Shop"))
    assert _redeem(alice, note).json() == {
        "marketplace": "ebay", "status": "error", "why": "declined"}
    assert world.exchanged == []
    assert not (world.db.get_ebay_account(alice.uid) or {}).get("refresh_token")


def test_a_flow_that_cannot_be_verified_gets_no_note(world):
    """A state that does not verify names nobody, so the app is only told
    to look again -- and the page does not pretend anything worked."""
    alice = world.seller("alice@example.com")
    b = _browser()
    _start(alice, b)

    page = b.get("/api/ebay/callback", params={"code": "c", "state": "forged"})

    assert page.status_code == 200
    assert _link(page.text, "Return to Thryft Shop") == APP_LINK
    assert "nothing was connected" in unescape(page.text)
    assert world.exchanged == []


def test_an_ebay_failure_is_carried_in_the_note(world, monkeypatch):
    alice = world.seller("alice@example.com")

    def _refused(_code):
        raise main.ebay_auth.OAuthError("refused", code="invalid_grant")
    monkeypatch.setattr(main.ebay_auth, "exchange_code", _refused)

    note = _note(_connect(alice))

    assert _redeem(alice, note).json() == {
        "marketplace": "ebay", "status": "error", "why": "expired"}


# --- the other marketplaces -------------------------------------------------------

@pytest.fixture
def depop(world, every_marketplace, monkeypatch):
    from backend.marketplaces.depop_provider import DepopProvider
    monkeypatch.setattr(DepopProvider, "oauth_ready", lambda self: True)
    monkeypatch.setattr(DepopProvider, "authorize_url",
                        lambda self, state: (f"https://depop.example/auth?state={state}", {}))
    monkeypatch.setattr(DepopProvider, "exchange_code",
                        lambda self, code, flow: {"access_token": "a",
                                                  "refresh_token": "r"})
    return DepopProvider


def test_another_marketplace_returns_the_same_way(world, depop):
    alice = world.seller("alice@example.com")
    b = _browser()
    state = _start(alice, b, marketplace="depop")

    page = b.get("/api/depop/callback", params={"code": "c", "state": state})

    note = _note(_link(page.text, "Return to Thryft Shop"))
    assert _redeem(alice, note).json() == {
        "marketplace": "depop", "status": "connected", "why": ""}


def test_another_marketplaces_decline_is_a_decline(world, depop):
    alice = world.seller("alice@example.com")
    b = _browser()
    state = _start(alice, b, marketplace="depop")

    page = b.get("/api/depop/callback",
                 params={"error": "access_denied", "state": state})

    note = _note(_link(page.text, "Return to Thryft Shop"))
    assert _redeem(alice, note).json() == {
        "marketplace": "depop", "status": "error", "why": "declined"}


def test_a_marketplace_not_open_to_the_seller_yet_says_so(world, depop, monkeypatch):
    """Turned back before the flow starts, so there is no flow cookie yet:
    the way home is read from the request itself."""
    monkeypatch.setattr(depop, "access_pending", lambda self, uid: True,
                        raising=False)
    alice = world.seller("alice@example.com")
    ticket = alice.app.post("/api/auth/connect-ticket").json()["ticket"]

    page = _browser().get("/api/depop/connect", params={
        "ticket": ticket, "native": "1", "return": "link"})

    note = _note(_link(page.text, "Return to Thryft Shop"))
    assert _redeem(alice, note).json() == {
        "marketplace": "depop", "status": "pending", "why": ""}


def test_a_server_not_set_up_for_the_marketplace_says_so_and_opens_the_app(
        world, monkeypatch):
    """No marketplace credentials on this server: nothing the seller can fix
    or retry. A page in words, not a JSON body, that names the screen the
    app calls Account settings, with one way out: back into the app."""
    monkeypatch.setattr(main.config, "ebay_oauth_ready", lambda: False)
    alice = world.seller("alice@example.com")
    ticket = alice.app.post("/api/auth/connect-ticket").json()["ticket"]

    page = _browser().get("/api/ebay/connect", params={
        "ticket": ticket, "native": "1", "return": "link"})

    assert page.status_code == 400
    assert page.headers["content-type"].startswith("text/html")
    words = unescape(page.text)
    assert "eBay isn't available right now" in words
    assert "in Account settings" in words and "in Settings" not in words
    assert _link(page.text, "Back to Thryft Shop") == APP_LINK


# --- what did not change ------------------------------------------------------------

def test_installed_builds_still_go_back_into_their_webview(world):
    """B5: a build already on a phone sends native=1 alone and gets the page
    it always got, pointed at the app's own origin -- now saying how it went."""
    alice = world.seller("alice@example.com")
    b = _browser()
    ticket = alice.app.post("/api/auth/connect-ticket").json()["ticket"]
    page = b.get("/api/ebay/connect", params={"ticket": ticket, "native": "1"})
    assert _link(page.text, "Cancel") == f"{main.config.NATIVE_APP_ORIGIN}/"
    onward = b.get(_link(page.text, "Continue to eBay"))
    assert "return" not in parse_qs(urlsplit(_link(page.text, "Continue to eBay")).query)
    state = parse_qs(urlsplit(onward.headers["location"]).query)["state"][0]
    assert b.cookies.get(main.NATIVE_RETURN_COOKIE) == "app"

    end = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert end.status_code == 200
    assert (_link(end.text, "Return to Thryft Shop")
            == f"{main.config.NATIVE_APP_ORIGIN}/?ebay=connected&as=alice-store")
    assert "connected" in end.text


# What each build's own webview says it is.
ANDROID_WEBVIEW = ("Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 "
                   "Chrome/126.0.6478.71 Mobile Safari/537.36")
ANDROID_CHROME = ("Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
IOS_WEBVIEW = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) "
               "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148")


def _installed_build_connect(seller, user_agent: str):
    """An installed build's connect: native=1 alone, the whole flow in the
    app's own webview. Returns (the confirm page's Cancel, the end page's
    Return to Thryft Shop)."""
    b = _browser()
    b.headers["User-Agent"] = user_agent
    ticket = seller.app.post("/api/auth/connect-ticket").json()["ticket"]
    page = b.get("/api/ebay/connect", params={"ticket": ticket, "native": "1"})
    onward = b.get(_link(page.text, "Continue to eBay"))
    state = parse_qs(urlsplit(onward.headers["location"]).query)["state"][0]
    end = b.get("/api/ebay/callback", params={"code": "c", "state": state})
    assert end.status_code == 200, end.text
    return _link(page.text, "Cancel"), _link(end.text, "Return to Thryft Shop")


def test_an_installed_android_build_is_sent_back_to_its_own_origin(world, monkeypatch):
    """OA-02 for the builds already on phones. They run the connect in their
    own webview, and the page sent that webview to NATIVE_APP_ORIGIN --
    iOS's capacitor://localhost, which nothing on Android can open, so the
    seller was stranded on the callback page. An Android webview now goes
    to Android's own origin."""
    monkeypatch.setattr(main.config, "NATIVE_APP_ORIGIN", "capacitor://localhost")
    alice = world.seller("alice@example.com")

    cancel, back = _installed_build_connect(alice, ANDROID_WEBVIEW)

    assert cancel == "https://localhost/"
    assert back == "https://localhost/?ebay=connected&as=alice-store"


def test_an_android_origin_set_on_purpose_is_kept(world, monkeypatch):
    monkeypatch.setattr(main.config, "NATIVE_APP_ORIGIN", "http://localhost")
    alice = world.seller("alice@example.com")
    _cancel, back = _installed_build_connect(alice, ANDROID_WEBVIEW)
    assert back == "http://localhost/?ebay=connected&as=alice-store"


@pytest.mark.parametrize("user_agent", [IOS_WEBVIEW, ANDROID_CHROME, ""])
def test_every_other_installed_build_goes_where_it_always_went(world, monkeypatch,
                                                                user_agent):
    """iOS, and anything that is not Android's webview (a browser cannot
    open the app's origin either way), keep NATIVE_APP_ORIGIN."""
    monkeypatch.setattr(main.config, "NATIVE_APP_ORIGIN", "capacitor://localhost")
    alice = world.seller("alice@example.com")

    cancel, back = _installed_build_connect(alice, user_agent)

    assert cancel == "capacitor://localhost/"
    assert back == "capacitor://localhost/?ebay=connected&as=alice-store"


def test_an_android_webview_asking_for_a_link_still_gets_the_link(world):
    alice = world.seller("alice@example.com")
    b = _browser()
    b.headers["User-Agent"] = ANDROID_WEBVIEW
    assert _connect(alice, b).startswith(f"{APP_LINK}?result=")


def test_an_installed_builds_failed_connect_no_longer_says_all_done(world):
    alice = world.seller("alice@example.com")
    b = _browser()
    ticket = alice.app.post("/api/auth/connect-ticket").json()["ticket"]
    page = b.get("/api/ebay/connect", params={"ticket": ticket, "native": "1"})
    b.get(_link(page.text, "Continue to eBay"))

    end = b.get("/api/ebay/callback", params={"code": "c", "state": "forged"})

    assert "All done" not in end.text
    assert "nothing was connected" in unescape(end.text)
    assert (_link(end.text, "Return to Thryft Shop")
            == f"{main.config.NATIVE_APP_ORIGIN}/?ebay=error&why=expired")


def test_the_website_still_lands_on_its_redirect(world):
    world.seller("alice@example.com")
    b = _browser()
    assert b.post("/api/auth/login", json={
        "email": "alice@example.com", "password": "a-long-passphrase"}).status_code == 200
    onward = b.get("/api/ebay/connect")
    state = parse_qs(urlsplit(onward.headers["location"]).query)["state"][0]
    assert main.NATIVE_RETURN_COOKIE not in b.cookies

    end = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert end.status_code in (302, 307)
    assert end.headers["location"] == "/?ebay=connected&as=alice-store"


def test_a_website_connect_clears_an_app_flow_left_in_the_browser(world):
    """A Custom Tab shares Chrome's cookies. An app connect abandoned at
    eBay must not send the next website connect in that browser to the app."""
    alice = world.seller("alice@example.com")
    b = _browser()
    _start(alice, b)                       # abandoned at eBay
    assert b.cookies.get(main.NATIVE_RETURN_COOKIE) == "link"
    assert b.post("/api/auth/login", json={
        "email": "alice@example.com", "password": "a-long-passphrase"}).status_code == 200

    onward = b.get("/api/ebay/connect")    # the website, same browser
    state = parse_qs(urlsplit(onward.headers["location"]).query)["state"][0]
    end = b.get("/api/ebay/callback", params={"code": "c", "state": state})

    assert end.headers["location"] == "/?ebay=connected&as=alice-store"


def test_the_return_link_is_written_in_a_real_url_scheme(fresh_config, monkeypatch):
    """Every link back into the app is written in APP_URL_SCHEME. A value
    that is not a URL scheme would go into every one of them and no build
    would open it, so it falls back to the scheme the builds register."""
    try:
        for raw, scheme in (("", "com.thryftshop.app"),
                            ("com.example.Seller", "com.example.seller"),
                            (" thryft-dev:// ", "thryft-dev"),
                            ("not a scheme", "com.thryftshop.app"),
                            ("1abc", "com.thryftshop.app"),
                            ("https://x", "com.thryftshop.app"),
                            ("thr\u00fdft", "com.thryftshop.app")):
            assert fresh_config(APP_URL_SCHEME=raw).APP_URL_SCHEME == scheme, raw
            assert connect_result.link() == f"{scheme}://connect", raw
    finally:
        # Unset before fresh_config's closing reload, which does not scrub
        # this variable and would otherwise keep the last value set here.
        monkeypatch.delenv("APP_URL_SCHEME", raising=False)


def test_the_hop_to_the_oauth_origin_keeps_the_link_flag(monkeypatch):
    app_origin, oauth_origin = "https://app.thryftshop.com", "https://listing-lfwjrg.fly.dev"
    monkeypatch.setattr(main.config, "OAUTH_ORIGIN", oauth_origin)
    monkeypatch.setattr(main.config, "APP_ORIGINS", (app_origin, oauth_origin))
    request = Request({"type": "http", "method": "GET", "path": "/api/ebay/connect",
                       "root_path": "", "scheme": "https",
                       "query_string": b"native=1&return=link",
                       "headers": [(b"host", b"app.thryftshop.com")],
                       "server": ("app.thryftshop.com", 443)})

    out = main._offsite_connect(request, "user-1", "/api/ebay/connect", "1")

    onward = parse_qs(urlsplit(out.headers["location"]).query)
    assert onward["return"] == ["link"] and onward["native"] == ["1"]
