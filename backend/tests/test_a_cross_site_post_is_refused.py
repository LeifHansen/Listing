"""A write carried by the session cookie must come from this app's pages.

The session cookie is SameSite=Lax, so a page on an unrelated site cannot
attach it to a POST. A page on another host under the same registrable
domain is same-site and can: the marketing site lives on thryftshop.com.
Measured: a body-less POST /api/auth/logout-everywhere carrying the cookie
and `Origin: https://evil.example` answered 200. What such a page can reach
is limited to requests that need no JSON body (JSON forces a preflight that
fails) -- a forced sign-out, a wasted connect ticket -- but it is a door.

The rule, applied before any route runs: a request that carries the session
cookie, with a method other than GET, HEAD or OPTIONS, and an Origin header,
must come from this request's own origin, from APP_ORIGINS, or from an app
shell; otherwise 403. Everything else is untouched, and each exemption is
pinned below:

- GET, HEAD and OPTIONS: reads, CORS preflights, and every marketplace OAuth
  callback (a top-level GET navigation);
- requests with no session cookie: Bearer sessions (the app shells), the
  Stripe and eBay webhooks (server to server), anonymous calls;
- requests with no Origin header: non-browser clients. Browsers send Origin
  on every POST, which is what makes the check worth having.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import auth, config, main, ratelimit

GOOD = "a-long-passphrase"
PRODUCTION = ("https://app.thryftshop.com", "https://listing-lfwjrg.fly.dev")
REFUSED = ("This request came from a page that isn't Thryft Shop, so it was "
           "refused. Reload Thryft Shop and try again.")


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "APP_ORIGINS", PRODUCTION)
    ratelimit.reset()
    c = TestClient(main.app)
    res = c.post("/api/auth/signup", json={"email": "seller@example.com",
                                           "password": GOOD})
    assert res.status_code == 200, res.text
    assert c.cookies.get(auth.COOKIE_NAME)
    c.token = res.json()["token"]
    yield c
    ratelimit.reset()


def _still_signed_in(client) -> bool:
    return client.get("/api/auth/me").json()["user"] is not None


@pytest.mark.parametrize("origin", [
    "https://evil.example",
    "https://thryftshop.com",          # same-site: the cookie DOES ride along
    "https://www.thryftshop.com",
    "null",                            # sandboxed frames, file://, some redirects
    "http://app.thryftshop.com",       # the right host on the wrong scheme
])
def test_a_cookie_write_from_another_origin_is_refused(client, origin):
    res = client.post("/api/auth/logout-everywhere", headers={"Origin": origin})

    assert res.status_code == 403
    assert res.json()["detail"] == REFUSED
    assert _still_signed_in(client), "the refused request still ran"


def test_the_refusal_carries_the_security_headers(client):
    res = client.post("/api/auth/logout", headers={"Origin": "https://evil.example"})

    assert res.status_code == 403
    assert "content-security-policy" in res.headers
    assert res.headers.get("cache-control") == "no-store"


@pytest.mark.parametrize("origin", ["http://testserver", *PRODUCTION])
def test_this_apps_own_pages_are_let_through(client, origin):
    """The request's own origin, and both production hostnames
    (fly.toml's APP_ORIGINS): the app is served on each."""
    res = client.post("/api/auth/logout", headers={"Origin": origin})

    assert res.status_code == 200


@pytest.mark.parametrize("origin", ["capacitor://localhost", "https://localhost"])
def test_the_app_shells_are_let_through(client, origin):
    assert client.post("/api/auth/logout",
                       headers={"Origin": origin}).status_code == 200


def test_a_request_with_no_origin_is_let_through(client):
    assert client.post("/api/auth/logout").status_code == 200


def test_a_bearer_session_is_not_touched(client):
    """The shells hold no cookie; their requests are not this check's."""
    token = client.token
    client.cookies.clear()

    res = client.post("/api/auth/logout-everywhere",
                      headers={"Origin": "https://evil.example",
                               "Authorization": f"Bearer {token}"})

    assert res.status_code == 200


def test_a_read_is_not_touched(client):
    res = client.get("/api/auth/me", headers={"Origin": "https://evil.example"})

    assert res.status_code == 200
    assert res.json()["user"]


def test_a_preflight_is_not_touched(client):
    res = client.options("/api/auth/logout", headers={
        "Origin": "capacitor://localhost",
        "Access-Control-Request-Method": "POST"})

    assert res.status_code == 200
    assert res.headers["access-control-allow-origin"] == "capacitor://localhost"


def test_a_marketplace_callback_is_not_touched(client):
    """A GET navigation back from eBay: whatever it answers, it is not this
    rule's refusal."""
    res = client.get("/api/ebay/callback?code=x&state=y",
                     headers={"Origin": "https://auth.ebay.com"},
                     follow_redirects=False)

    assert res.status_code != 403


@pytest.mark.parametrize("path", ["/api/tokens/webhook",
                                  "/api/ebay/account-deletion"])
def test_the_webhooks_are_not_touched(client, path):
    """Server to server: no cookie. Whatever they answer to a bad body, it is
    not this rule's refusal."""
    client.cookies.clear()

    res = client.post(path, content=b"{}",
                      headers={"Origin": "https://evil.example",
                               "Content-Type": "application/json"})

    assert not (res.status_code == 403 and res.json().get("detail") == REFUSED)
