"""Every limit keyed on the caller's address counts an IPv6 /64 as one client.

One subscriber is handed a whole /64. Only the auth buckets grouped it; the
crash-report ceiling, the reference refresh, the studio's paid background
removal, the cutout routes and the eBay lookups all keyed on the exact
address, so one subscriber was 2^64 clients to them -- and, before the
limiter kept its buckets apart, 2^64 free keys with which to wipe every
other limit in the app.

Each route is called once from inside one /64, with `ratelimit.check`
standing in so the request stops at its limit: what is pinned is the key it
counted, which must be the block and never the address.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import config, main, ratelimit
from backend.routers import deps

ADDRESS = "2001:db8:77:1::abcd"
BLOCK = "2001:db8:77:1::/64"


@pytest.fixture()
def counted(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "ON_FLY", True)
    keys: list[str] = []

    def _check(key, now=None, max_attempts=None):
        keys.append(key)
        return False

    monkeypatch.setattr(ratelimit, "check", _check)
    monkeypatch.setattr(main, "run_in_background", lambda *a, **k: None)
    return keys


def _client():
    return TestClient(main.app, headers={"Fly-Client-IP": ADDRESS})


def test_the_crash_report_ceiling(counted):
    res = _client().post("/api/client-errors", json={"message": "boom"})
    assert res.status_code == 202
    assert counted[0] == f"clienterr:{BLOCK}"


def test_the_studio(counted):
    res = _client().post("/api/image/remove-bg",
                         data={"session_id": "s1", "name": "a.jpg"})
    assert res.status_code == 429
    assert counted == [f"studio:{BLOCK}"]


def test_the_ebay_lookups(counted):
    res = _client().post("/api/category-suggestions", json={"query": "lamp"})
    assert res.status_code == 429
    assert counted == [f"taxonomy:{BLOCK}"]


@pytest.mark.parametrize("path,bucket", [("/api/cutout/apply", "cutout-apply"),
                                         ("/api/cutout/cloud", "cutout-cloud")])
def test_the_cutouts_for_a_caller_with_no_account(counted, path, bucket):
    res = _client().post(path, data={"session_id": "s1", "name": "a.jpg"},
                         files={"mask": ("m.png", b"x", "image/png")})
    assert res.status_code == 429
    assert counted == [f"{bucket}:{BLOCK}"]


def test_the_reference_refresh(counted, monkeypatch):
    from backend import auth

    uid = main.db.create_user("u-ref", "ref@example.com",
                              auth.hash_password("a-long-passphrase"))["id"]
    record = main.db.expert_knowledge_add(
        "general", "https://example.com/guide", "", scope="account",
        account_id=uid, added_by=uid)
    client = _client()
    client.cookies.set(auth.COOKIE_NAME, auth.make_token(uid))
    res = client.post(f"/api/expert-knowledge/{record}/refresh")
    assert res.status_code == 429
    assert counted == [f"reference:{BLOCK}"]


def test_limit_client_groups_v6_and_keeps_v4_and_mapped_addresses():
    class _Req:
        def __init__(self, ip):
            self.headers = {}
            self.client = type("C", (), {"host": ip})()

    assert deps.limit_client(_Req("2001:db8:77:1::abcd")) == BLOCK
    assert deps.limit_client(_Req("2001:db8:77:1:ffff::1")) == BLOCK
    assert deps.limit_client(_Req("2001:db8:77:2::1")) == "2001:db8:77:2::/64"
    assert deps.limit_client(_Req("203.0.113.9")) == "203.0.113.9"
    assert deps.limit_client(_Req("::ffff:203.0.113.9")) == "::ffff:203.0.113.9"
    assert deps.limit_client(_Req("testclient")) == "testclient"
