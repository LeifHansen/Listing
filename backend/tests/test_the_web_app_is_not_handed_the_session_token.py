"""A browser gets its session in the HttpOnly cookie, and only there.

Sign-up and login returned the session token in the JSON body to every
caller. The web build never used it (it keeps its session in the cookie;
storing a token is a no-op without an API base), but any script running in
the page during sign-in could read a 30-day credential that the HttpOnly
flag exists to keep from scripts.

The native shells need the token -- their pages live on capacitor:// or
https://localhost and call this API cross-origin, where the cookie never
travels -- and say so with their Origin header. Browsers send Origin on
every POST, so the rule is: the token comes back when there is no Origin
or the Origin is one of the app shells', and not otherwise.

Also here: a cookie that does not decode no longer hides a Bearer token
that does (AU-15c).
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import auth, config, main, ratelimit

GOOD = "a-long-passphrase"
WEB = "https://app.thryftshop.com"
SHELLS = ["capacitor://localhost", "https://localhost", "http://localhost"]


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()


def _signup(client, origin=None):
    headers = {"Origin": origin} if origin else {}
    res = client.post("/api/auth/signup", headers=headers,
                      json={"email": "seller@example.com", "password": GOOD})
    assert res.status_code == 200, res.text
    return res


def _login(client, origin=None):
    client.cookies.clear()
    headers = {"Origin": origin} if origin else {}
    return client.post("/api/auth/login", headers=headers,
                       json={"email": "seller@example.com", "password": GOOD})


def test_a_browser_signing_up_gets_the_cookie_and_no_token(client):
    res = _signup(client, origin=WEB)

    assert "token" not in res.json()
    assert res.json()["user"]["email"] == "seller@example.com"
    assert res.cookies.get(auth.COOKIE_NAME)


def test_a_browser_logging_in_gets_the_cookie_and_no_token(client):
    _signup(client)

    res = _login(client, origin=WEB)

    assert res.status_code == 200
    assert "token" not in res.json()
    assert res.cookies.get(auth.COOKIE_NAME)


@pytest.mark.parametrize("origin", SHELLS + [None])
def test_the_app_shells_and_originless_clients_still_get_a_token(
        client, origin):
    _signup(client)

    res = _login(client, origin=origin)

    assert res.json()["token"]


def test_a_configured_shell_origin_is_one_of_them(client, monkeypatch):
    monkeypatch.setattr(config, "NATIVE_APP_ORIGIN", "ionic://thryft")
    _signup(client)

    assert _login(client, origin="ionic://thryft").json()["token"]


def test_an_unknown_origin_gets_no_token(client):
    _signup(client)

    assert "token" not in _login(client, origin="https://evil.example").json()


def test_a_password_change_in_a_browser_keeps_the_token_out_too(
        client, monkeypatch):
    monkeypatch.setattr(config, "APP_ORIGINS", (WEB,))
    _signup(client, origin=WEB)
    ratelimit.reset()

    res = client.post("/api/auth/password/change",
                      headers={"Origin": WEB},
                      json={"current_password": GOOD,
                            "new_password": "another-long-passphrase"})

    assert res.status_code == 200, res.text
    assert "token" not in res.json()
    assert res.cookies.get(auth.COOKIE_NAME)


def test_a_cookie_that_does_not_decode_does_not_hide_a_bearer_token(client):
    token = _signup(client).json()["token"]
    client.cookies.clear()
    client.cookies.set(auth.COOKIE_NAME, "not-a-token")

    me = client.get("/api/auth/me",
                    headers={"Authorization": f"Bearer {token}"}).json()

    assert me["user"]["email"] == "seller@example.com"
