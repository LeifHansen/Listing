"""A signed-in seller can change their password.

There was no route for it. A seller who suspected someone had their password
could sign out everywhere, and then sign back in with the very password the
other person had -- the one control that mattered was missing.

The change needs the CURRENT password (a session left open on a shared
computer is not enough to take the account over), refuses the same weak
passwords sign-up does, ends every other session, and keeps this one going
under a fresh token. A wrong current password answers 403: every client
reads 401 as "the session is gone" and would sign the seller out over a
typo.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import auth, config, main, ratelimit
from backend.errors import StorageUnavailable
from backend.routers import deps
from backend.services import mailer

GOOD = "a-long-passphrase"
NEW = "another-long-passphrase"


@pytest.fixture()
def jobs(monkeypatch):
    queued: list = []
    monkeypatch.setattr(deps, "in_background",
                        lambda fn, *args, what="": queued.append((fn, args)))
    return queued


@pytest.fixture()
def client(dbmod, monkeypatch, jobs):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "console")
    monkeypatch.setattr(config, "IS_PRODUCTION", False)
    mailer.sent.clear()
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()
    mailer.sent.clear()


def _signup(client, email="seller@example.com") -> str:
    res = client.post("/api/auth/signup",
                      json={"email": email, "password": GOOD})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    ratelimit.reset()
    return res.json()["token"]


def _login(client, password) -> str | None:
    res = client.post("/api/auth/login",
                      json={"email": "seller@example.com", "password": password})
    client.cookies.clear()
    return res.json()["token"] if res.status_code == 200 else None


def _change(client, token, current=GOOD, new=NEW):
    return client.post(
        "/api/auth/password/change",
        json={"current_password": current, "new_password": new},
        headers={"Authorization": f"Bearer {token}"} if token else {})


def _me(client, token):
    client.cookies.clear()
    return client.get("/api/auth/me",
                      headers={"Authorization": f"Bearer {token}"}).json()["user"]


def test_the_password_changes_with_the_current_one(client):
    token = _signup(client)

    res = _change(client, token)

    assert res.status_code == 200, res.text
    assert res.json()["ok"] is True
    assert _login(client, NEW)
    assert _login(client, GOOD) is None


def test_a_wrong_current_password_is_a_403_and_changes_nothing(client):
    token = _signup(client)

    res = _change(client, token, current="not-my-passphrase")

    assert res.status_code == 403
    assert res.json()["detail"] == "That password doesn't match. Try again."
    assert _me(client, token), "a typo must not end the session"
    assert _login(client, GOOD)


def test_the_other_sessions_end_and_this_one_carries_on(client):
    here = _signup(client)
    elsewhere = _login(client, GOOD)
    assert _me(client, elsewhere)

    res = _change(client, here)

    fresh = res.json()["token"]
    assert _me(client, elsewhere) is None
    assert _me(client, here) is None, "the old token is a revoked generation"
    assert _me(client, fresh)["email"] == "seller@example.com"


def test_a_browser_keeps_its_session_through_the_cookie(client):
    """The web app holds its session in the cookie, not in JSON."""
    res = client.post("/api/auth/signup",
                      json={"email": "seller@example.com", "password": GOOD})
    old_cookie = client.cookies.get(auth.COOKIE_NAME)
    ratelimit.reset()

    changed = client.post("/api/auth/password/change",
                          json={"current_password": GOOD, "new_password": NEW})

    assert res.status_code == changed.status_code == 200
    new_cookie = client.cookies.get(auth.COOKIE_NAME)
    assert new_cookie and new_cookie != old_cookie
    assert client.get("/api/auth/me").json()["user"]["email"] == \
        "seller@example.com"


@pytest.mark.parametrize("new,why", [
    ("short", auth.PASSWORD_TOO_SHORT),
    ("password", auth.PASSWORD_TOO_EASY),
    ("seller@example.com", auth.PASSWORD_TOO_EASY),
    (GOOD, "Choose a password you haven't been using here."),
])
def test_the_new_password_meets_the_same_rules_as_sign_up(client, new, why):
    token = _signup(client)

    res = _change(client, token, new=new)

    assert res.status_code == 400
    assert res.json()["detail"] == why
    assert _me(client, token), "a refused change must not end the session"


def test_an_anonymous_caller_is_told_to_log_in(client):
    assert _change(client, None).status_code == 401


def test_guessing_at_the_current_password_is_limited(client):
    """A session left open is one door; the current password is the second
    one, and it must not be guessable at speed from the first."""
    token = _signup(client)
    codes = [_change(client, token, current=f"guess-number-{i}").status_code
             for i in range(11)]

    assert codes[:10] == [403] * 10
    assert codes[10] == 429


def test_the_address_is_told_its_password_changed(client, jobs):
    token = _signup(client)
    _change(client, token)

    for fn, args in jobs:
        fn(*args)

    (notice,) = mailer.sent
    assert notice["to"] == "seller@example.com"
    assert notice["subject"] == "Your Thryft Shop password was changed"


def test_with_no_mail_set_up_the_change_still_happens(client, jobs,
                                                      monkeypatch):
    token = _signup(client)
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "")

    assert _change(client, token).status_code == 200
    for fn, args in jobs:
        fn(*args)
    assert not mailer.sent


def test_a_change_that_could_not_be_written_says_so(client, dbmod,
                                                     monkeypatch):
    token = _signup(client)

    def down(*a, **k):
        raise StorageUnavailable("Account recovery is temporarily unavailable")
    monkeypatch.setattr(dbmod, "set_password", down)

    res = _change(client, token)
    assert res.status_code == 503
    assert _login(client, GOOD), "the old password must still work"
