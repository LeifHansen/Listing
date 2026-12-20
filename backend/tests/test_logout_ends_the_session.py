"""Log out ends the session on the server, not just in this browser.

POST /api/auth/logout deleted the cookie and that was all: the token itself
stayed good for the rest of its 30 days. Replayed as a Bearer header after
the logout, it still answered as the seller. On a phone the copy that
matters is the stored one, and a copy taken before the logout -- a shared
device, a backup, a log -- kept the account open.

Each session now carries an id (`sid`) that every token of that session
shares, renewals included. Logging out writes the id, with the latest
moment any token of the session could still be valid, onto the account's
row (`revoked_sids`), which every authenticated request already reads: no
extra query. Past 50 such entries the account's whole generation moves on
instead (every session ends), so the list cannot grow without bound.
"""
from __future__ import annotations

import datetime as _dt

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import auth, config, main, ratelimit
from backend.errors import StorageUnavailable

jwt = pytest.importorskip("jwt")

GOOD = "a-long-passphrase"


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()


def _signup(client, email="seller@example.com") -> dict:
    res = client.post("/api/auth/signup", json={"email": email, "password": GOOD})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    return res.json()


def _login(client, email="seller@example.com") -> str:
    res = client.post("/api/auth/login", json={"email": email, "password": GOOD})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    return res.json()["token"]


def _me(client, token):
    client.cookies.clear()
    return client.get("/api/auth/me",
                      headers={"Authorization": f"Bearer {token}"}).json()["user"]


def _logout(client, token):
    client.cookies.clear()
    return client.post("/api/auth/logout",
                       headers={"Authorization": f"Bearer {token}"})


def test_a_logged_out_token_is_refused_when_replayed(client):
    """The finding, measured: this answered as the seller."""
    token = _signup(client)["token"]
    assert _me(client, token)

    assert _logout(client, token).status_code == 200

    assert _me(client, token) is None


def test_a_browser_logout_ends_the_token_its_cookie_carried(client):
    client.post("/api/auth/signup", json={"email": "seller@example.com",
                                          "password": GOOD})
    cookie = client.cookies.get(auth.COOKIE_NAME)
    assert cookie

    res = client.post("/api/auth/logout")

    assert res.status_code == 200
    assert not client.cookies.get(auth.COOKIE_NAME)
    assert _me(client, cookie) is None


def test_the_same_accounts_other_devices_stay_signed_in(client):
    here = _signup(client)["token"]
    phone = _login(client)

    _logout(client, here)

    assert _me(client, here) is None
    assert _me(client, phone)["email"] == "seller@example.com"


def test_signing_in_again_after_a_logout_works(client):
    token = _signup(client)["token"]
    _logout(client, token)

    again = _login(client)

    assert _me(client, again)["email"] == "seller@example.com"


def test_logging_out_with_no_session_still_answers(client):
    assert client.post("/api/auth/logout").json() == {"ok": True}
    garbage = client.post("/api/auth/logout",
                          headers={"Authorization": "Bearer not-a-token"})
    assert garbage.json() == {"ok": True}


def test_a_token_from_before_sessions_had_ids_can_log_out(client, dbmod):
    """Tokens issued before this change carry no `sid`. They are known by
    the second they were minted in, which is what one sign-in shared."""
    uid = _signup(client)["user"]["id"]
    now = _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0)
    older = now - _dt.timedelta(minutes=5)

    def legacy(at):
        return jwt.encode({"sub": uid, "iat": at,
                           "exp": at + _dt.timedelta(days=30)},
                          config.SECRET_KEY, algorithm="HS256")
    mine, other_device = legacy(now), legacy(older)
    assert _me(client, mine) and _me(client, other_device)

    assert _logout(client, mine).status_code == 200

    assert _me(client, mine) is None
    assert _me(client, other_device)["id"] == uid


def test_a_logout_that_cannot_be_recorded_still_signs_this_device_out(
        client, dbmod, monkeypatch):
    """Sign out everywhere is the strict control. An ordinary logout during
    a database blip clears the device and says so; it never answers an
    error to someone trying to leave."""
    client.post("/api/auth/signup", json={"email": "seller@example.com",
                                          "password": GOOD})

    def down(*a, **k):
        raise StorageUnavailable("unavailable")
    monkeypatch.setattr(dbmod, "revoke_session", down)

    res = client.post("/api/auth/logout")

    assert res.status_code == 200
    assert not client.cookies.get(auth.COOKIE_NAME)


def test_a_logout_is_remembered_only_while_a_token_could_outlive_it(
        client, dbmod):
    """The record rides on the account's row, and past fifty live ones every
    session ends. It was kept to the session's 180-day cap, so fifty
    sign-outs on a shared computer over half a year signed the seller out
    of their phone as well. No token outlives its 30 days and none is minted
    after the logout, so a record that lasts that long (and a day for a
    renewal racing it) is enough."""
    uid = _signup(client)["user"]["id"]
    before = int(_dt.datetime.now(_dt.timezone.utc).timestamp())

    assert _logout(client, _login(client)).status_code == 200

    after = int(_dt.datetime.now(_dt.timezone.utc).timestamp())
    [[_sid, until]] = dbmod.get_user_by_id(uid)["revoked_sids"]
    day = 86400
    assert before + auth.TOKEN_TTL_DAYS * day <= until
    assert until <= after + (auth.TOKEN_TTL_DAYS + 1) * day


def test_a_logout_record_never_outlasts_the_sessions_cap(client, dbmod):
    """A session near its 180-day cap has no token past the cap."""
    uid = _signup(client)["user"]["id"]
    now = int(_dt.datetime.now(_dt.timezone.utc).timestamp())
    started = now - (auth.SESSION_MAX_DAYS - 2) * 86400
    token = auth.make_token(uid, sid="old-session", auth_time=started,
                            expires=started + auth.SESSION_MAX_DAYS * 86400)

    assert _logout(client, token).status_code == 200

    assert dbmod.get_user_by_id(uid)["revoked_sids"] == [
        ["old-session", started + auth.SESSION_MAX_DAYS * 86400]]
    assert _me(client, token) is None


def test_the_list_never_reaches_the_client(client):
    token = _signup(client)["token"]
    _logout(client, _login(client))

    me = client.get("/api/auth/me",
                    headers={"Authorization": f"Bearer {token}"}).json()

    assert set(me["user"]) == {"id", "email", "display_name", "role",
                               "created_at"}


# ------------------------------------------------------------- the store

@pytest.fixture()
def store(dbmod):
    dbmod.create_user("u1", "a@example.com", "hash")
    return dbmod


def _epoch(days=0):
    return int((_dt.datetime.now(_dt.timezone.utc)
                + _dt.timedelta(days=days)).timestamp())


def test_entries_past_their_expiry_are_dropped(store):
    store.revoke_session("u1", "gone", _epoch(-1))
    store.revoke_session("u1", "kept", _epoch(10))

    assert [e[0] for e in store.get_user_by_id("u1")["revoked_sids"]] == ["kept"]


def test_the_same_session_is_recorded_once_with_its_latest_end(store):
    store.revoke_session("u1", "s", _epoch(5))
    store.revoke_session("u1", "s", _epoch(9))
    store.revoke_session("u1", "s", _epoch(1))

    assert store.get_user_by_id("u1")["revoked_sids"] == [["s", _epoch(9)]]


def test_past_fifty_entries_every_session_ends_instead(store):
    """Fail closed. The list rides on a row read by every request, so it
    must stay small; when it would not, the generation moves on, which ends
    every session -- the ones on the list included."""
    for i in range(store.REVOKED_SESSIONS_KEPT):
        store.revoke_session("u1", f"s{i}", _epoch(30))
    assert store.get_user_by_id("u1").get("sessions_valid_from") is None

    store.revoke_session("u1", "one-too-many", _epoch(30))

    row = store.get_user_by_id("u1")
    assert row["revoked_sids"] == []
    assert row["sessions_valid_from"] is not None


@pytest.mark.parametrize("move", [
    lambda db: db.revoke_sessions("u1"),
    lambda db: db.set_password("u1", "new-hash"),
])
def test_a_new_generation_empties_the_list(store, move):
    """Every token older than the generation is dead already."""
    store.revoke_session("u1", "s", _epoch(30))

    move(store)

    assert store.get_user_by_id("u1")["revoked_sids"] == []


def test_recording_an_end_raises_when_storage_fails(store, monkeypatch):
    def unreachable():
        raise OSError("connection refused")
    monkeypatch.setattr(store, "_get_engine", unreachable)

    with pytest.raises(StorageUnavailable):
        store.revoke_session("u1", "s", _epoch(30))
