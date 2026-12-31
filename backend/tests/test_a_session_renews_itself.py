"""A session in use renews itself, up to a hard cap.

Tokens were minted only at sign-up and login, with a fixed 30-day life, so
a seller who used the app every day was signed out at an arbitrary moment
once a month -- in the middle of whatever they were doing.

GET /api/auth/me, which every client calls when it starts, now hands back a
fresh token once the presented one is seven days old: in a new cookie for a
browser, in the JSON (`token`) for a native app, which holds a Bearer
token. The fresh token keeps the session's id and its sign-in time, so a
logout still ends every copy, and no token of a session outlives 180 days
from the sign-in that started it. Only a session the request has already
accepted is renewed: a revoked or disabled one gets nothing.
"""
from __future__ import annotations

import datetime as _dt

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import auth, config, crypto, main, ratelimit

jwt = pytest.importorskip("jwt")

GOOD = "a-long-passphrase"
DAY = 86400


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()


@pytest.fixture()
def uid(client):
    res = client.post("/api/auth/signup", json={"email": "seller@example.com",
                                                "password": GOOD})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    return res.json()["user"]["id"]


def _now() -> int:
    return int(_dt.datetime.now(_dt.timezone.utc).timestamp())


def _token(uid, age_days, signed_in_days_ago=None, sid="session-1",
           legacy=False) -> str:
    """A session token minted `age_days` ago, as make_token would have --
    or, `legacy`, as the code before session ids and the session key did."""
    issued = _now() - int(age_days * DAY)
    claims = {"sub": uid, "iat": issued, "exp": issued + 30 * DAY}
    if legacy:
        return jwt.encode(claims, config.SECRET_KEY, algorithm="HS256")
    started = _now() - int((signed_in_days_ago or age_days) * DAY)
    claims.update(sid=sid, auth_time=started,
                  exp=min(claims["exp"], started + 180 * DAY))
    return jwt.encode(claims, crypto.purpose_key("session"), algorithm="HS256")


def _claims(token):
    """A token this app minted: always under the session key."""
    return jwt.decode(token, crypto.purpose_key("session"), algorithms=["HS256"])


def _by_bearer(client, token):
    client.cookies.clear()
    return client.get("/api/auth/me",
                      headers={"Authorization": f"Bearer {token}"})


def _by_cookie(client, token):
    client.cookies.clear()
    client.cookies.set(auth.COOKIE_NAME, token)
    res = client.get("/api/auth/me")
    return res


def test_a_young_token_is_left_alone(client, uid):
    res = _by_bearer(client, _token(uid, age_days=1))

    assert res.json()["user"]["id"] == uid
    assert "token" not in res.json()
    assert "set-cookie" not in res.headers


def test_a_week_old_bearer_session_gets_a_fresh_token_in_the_answer(
        client, uid):
    res = _by_bearer(client, _token(uid, age_days=8))

    fresh = res.json()["token"]
    assert "set-cookie" not in res.headers
    assert _by_bearer(client, fresh).json()["user"]["id"] == uid
    claims = _claims(fresh)
    assert claims["exp"] - claims["iat"] == 30 * DAY


def test_a_week_old_browser_session_gets_a_fresh_cookie(client, uid):
    old = _token(uid, age_days=8)

    res = _by_cookie(client, old)

    assert "token" not in res.json(), \
        "the web app holds its session in the HttpOnly cookie only"
    fresh = res.cookies.get(auth.COOKIE_NAME)
    assert fresh and fresh != old
    assert "httponly" in res.headers["set-cookie"].lower()


def test_the_fresh_token_is_the_same_session(client, uid):
    """Same id, same sign-in time: one logout still ends every copy."""
    old = _token(uid, age_days=8, signed_in_days_ago=20, sid="abc")

    fresh = _by_bearer(client, old).json()["token"]

    claims = _claims(fresh)
    assert claims["sid"] == "abc"
    assert claims["auth_time"] == _claims(old)["auth_time"]

    client.post("/api/auth/logout",
                headers={"Authorization": f"Bearer {fresh}"})
    assert _by_bearer(client, old).json()["user"] is None
    assert _by_bearer(client, fresh).json()["user"] is None


def test_no_token_outlives_the_cap(client, uid):
    """Renewed near the cap, the token ends AT the cap, not 30 days on."""
    old = _token(uid, age_days=10, signed_in_days_ago=155)

    claims = _claims(_by_bearer(client, old).json()["token"])

    assert claims["exp"] == claims["auth_time"] + auth.SESSION_MAX_DAYS * DAY
    assert claims["exp"] > _claims(old)["exp"]


def test_a_token_already_ending_at_the_cap_gains_nothing(client, uid):
    old = _token(uid, age_days=8, signed_in_days_ago=170)
    assert _claims(old)["exp"] == _claims(old)["auth_time"] + 180 * DAY

    res = _by_bearer(client, old)

    assert res.json()["user"]["id"] == uid
    assert "token" not in res.json()


def test_a_new_sign_in_starts_a_capped_session_of_its_own(client, uid):
    token = client.post("/api/auth/login",
                        json={"email": "seller@example.com",
                              "password": GOOD}).json()["token"]
    claims = _claims(token)

    assert claims["auth_time"] == claims["iat"]
    assert claims["exp"] - claims["iat"] == 30 * DAY
    assert claims["sid"] and claims["sid"] != "session-1"


def test_past_the_cap_there_is_no_renewal(client, uid):
    """Even for a token whose own expiry runs past its session's cap (none
    is minted that way; the cap is the renewal's rule to keep)."""
    issued = _now() - 8 * DAY
    old = jwt.encode({"sub": uid, "iat": issued, "exp": issued + 30 * DAY,
                      "sid": "s", "auth_time": _now() - 181 * DAY},
                     crypto.purpose_key("session"), algorithm="HS256")

    res = _by_bearer(client, old)

    assert res.json()["user"]["id"] == uid, "still valid until it expires"
    assert "token" not in res.json()


def test_a_session_past_its_cap_has_ended(client, uid):
    old = _token(uid, age_days=8, signed_in_days_ago=181)

    assert _by_bearer(client, old).json() == {"user": None}


def test_a_revoked_session_is_not_renewed(client, uid, dbmod):
    old = _token(uid, age_days=8)
    dbmod.revoke_sessions(uid)

    res = _by_bearer(client, old)

    assert res.json() == {"user": None}
    assert "set-cookie" not in res.headers


def test_a_logged_out_session_is_not_renewed(client, uid):
    old = _token(uid, age_days=8)
    client.post("/api/auth/logout", headers={"Authorization": f"Bearer {old}"})

    assert _by_bearer(client, old).json() == {"user": None}


def test_a_disabled_account_is_not_renewed(client, uid, dbmod):
    old = _token(uid, age_days=8)
    dbmod.set_user_disabled(uid, True)

    assert _by_bearer(client, old).json() == {"user": None}


def test_a_token_from_before_sessions_had_ids_renews_into_the_same_session(
        client, uid):
    """It is known by the second it was minted in; the renewal keeps that,
    so logging out with either ends both. It was signed with the key every
    token had then; the renewal moves it to the session key."""
    old = _token(uid, age_days=8, legacy=True)

    fresh = _by_bearer(client, old).json()["token"]

    issued = jwt.decode(old, config.SECRET_KEY, algorithms=["HS256"])["iat"]
    assert _claims(fresh)["sid"] == f"iat:{issued}"
    client.post("/api/auth/logout",
                headers={"Authorization": f"Bearer {fresh}"})
    assert _by_bearer(client, old).json()["user"] is None
