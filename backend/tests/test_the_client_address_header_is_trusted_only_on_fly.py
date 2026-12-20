"""Fly-Client-IP names the client only where Fly's edge is the one setting it.

`client_ip` took the header whenever it was present. On Fly the edge writes
it; anywhere else -- a laptop, CI, a self-hosted run, the app reached by any
path that is not Fly's proxy -- nobody writes it but the caller, so every
per-address limit was one header away from meaning nothing: thirty logins,
each naming a different address, were thirty clients with ten guesses each.

So the header counts only when config.ON_FLY says Fly is in front (Fly sets
FLY_APP_NAME on its machines). Whether Fly's edge replaces a value the
client sent is the owner's production check, not something a test here can
see: eleven wrong logins against production, each with a forged header,
must end in a 429.
"""
from __future__ import annotations

import importlib

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import config, main, ratelimit
from backend.routers import deps


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()


def _wrong_login(client, i):
    return client.post("/api/auth/login",
                       json={"email": f"nobody{i}@example.com",
                             "password": "not-the-password"},
                       headers={"Fly-Client-IP": f"10.7.{i}.1"})


def test_off_fly_a_rotating_header_is_still_one_client(client, monkeypatch):
    monkeypatch.setattr(config, "ON_FLY", False)
    for i in range(ratelimit.MAX_ATTEMPTS):
        assert _wrong_login(client, i).status_code == 401
    res = _wrong_login(client, ratelimit.MAX_ATTEMPTS)
    assert res.status_code == 429
    assert int(res.headers["Retry-After"]) > 0


def test_on_fly_the_header_names_the_client(client, monkeypatch):
    monkeypatch.setattr(config, "ON_FLY", True)
    for i in range(ratelimit.MAX_ATTEMPTS + 2):
        assert _wrong_login(client, i).status_code == 401


def test_on_fly_a_request_without_the_header_falls_back_to_the_peer():
    class _Req:
        headers: dict = {}
        client = type("C", (), {"host": "198.51.100.4"})()

    old = config.ON_FLY
    try:
        config.ON_FLY = True
        assert deps.client_ip(_Req()) == "198.51.100.4"
    finally:
        config.ON_FLY = old


@pytest.mark.parametrize("env,on_fly,production", [
    ({}, False, False),
    ({"FLY_APP_NAME": "listing-lfwjrg"}, True, True),
    ({"APP_ENV": "production"}, False, True),
    ({"APP_ENV": "development"}, False, False),
])
def test_where_the_app_runs_is_read_from_the_environment(
        fresh_config, monkeypatch, env, on_fly, production):
    monkeypatch.delenv("FLY_APP_NAME", raising=False)
    monkeypatch.delenv("APP_ENV", raising=False)
    cfg = fresh_config(**env)
    assert cfg.ON_FLY is on_fly
    assert cfg.IS_PRODUCTION is production
    monkeypatch.delenv("FLY_APP_NAME", raising=False)
    monkeypatch.delenv("APP_ENV", raising=False)
    importlib.reload(config)
