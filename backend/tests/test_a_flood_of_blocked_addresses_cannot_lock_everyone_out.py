"""A flood of blocked addresses cannot lock every other seller out of login.

The limiter keeps a bounded number of keys per bucket, and it used to turn a
newcomer away whenever every key in a bucket was at its limit, so that no
blocked client was ever forgiven. Filling the login bucket with blocked keys
turned out to be cheap: ten logins from each of 2,048 addresses, all naming
an address that is resting, are each answered 429 before any password is
checked. From then on every seller who had not tried to sign in within the
window got a 429 as well, for as long as the flood was renewed -- and a
single IPv6 /48 holds 65,536 /64s.

Pinned here, with a smaller room so the test is quick:

- after such a flood, a seller signing in from an address the limiter has
  not seen gets in;
- the flood buys nothing with it: the address it named is still resting,
  and the flood's newest client is still refused on its own count.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import config, main, ratelimit

EMAIL = "seller@example.com"
PASSWORD = "the-real-passphrase"
DECOY = "nobody@example.com"
ROOM = 32


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    # The addresses below arrive as Fly-Client-IP, which names the client
    # only on Fly (test_the_client_address_header_is_trusted_only_on_fly).
    monkeypatch.setattr(config, "ON_FLY", True)
    ratelimit.reset()
    c = TestClient(main.app)
    assert c.post("/api/auth/signup",
                  json={"email": EMAIL, "password": PASSWORD}).status_code < 400
    c.cookies.clear()
    ratelimit.reset()
    ratelimit.configure("login", cap=ROOM)
    try:
        yield c
    finally:
        ratelimit.configure("login", cap=None)
        ratelimit.reset()


def _login(client, email, password, ip):
    return client.post("/api/auth/login",
                       json={"email": email, "password": password},
                       headers={"Fly-Client-IP": ip})


def _flooder(i: int) -> str:
    return f"2001:db8:{i:x}::1"      # one /64 each


def test_a_login_bucket_full_of_blocked_addresses_still_lets_a_seller_in(
        client):
    # Rest an address. Its twenty failures are the only passwords checked.
    for i in range(ratelimit.ACCOUNT_MAX_FAILURES):
        assert _login(client, DECOY, "guess", f"10.0.{i}.1").status_code == 401

    # Every flooder uses up its allowance on 429s that cost nothing.
    flooders = ROOM + 8
    for i in range(flooders):
        for _ in range(ratelimit.MAX_ATTEMPTS):
            assert _login(client, DECOY, "guess",
                          _flooder(i)).status_code == 429

    r = _login(client, EMAIL, PASSWORD, "10.200.0.1")
    assert r.status_code == 200, (r.status_code, r.text)

    # And the flood got nothing for it.
    assert _login(client, DECOY, "guess", "10.200.0.2").status_code == 429
    assert _login(client, "someone-else@example.com", "guess",
                  _flooder(flooders - 1)).status_code == 429
