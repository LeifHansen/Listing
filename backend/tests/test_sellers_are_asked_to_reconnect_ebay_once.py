"""Sellers connected before the newer eBay APIs' scopes are asked to reconnect.

eBay is retiring the Trading API on June 30, 2027 (PB-13). Its replacement,
the Listing API and the other newer APIs, need OAuth scopes the app didn't
ask for until EBAY_LISTING_API_SCOPES is on, and a token refresh keeps the
scopes a seller first granted. So each seller connected before then has to
reconnect once. /api/ebay/status says who (`reconnect_needed`) and by when
(`reconnect_by`); the app's banner and Settings read it.

What this pins:
  - nobody is asked while the flag is off: a reconnect then asks eBay for
    exactly what the seller already has;
  - with the flag on, a connection missing any of the scopes is asked, and
    one that has them all is not;
  - nobody is asked when a connect can't be started (OAuth not configured),
    or when they aren't connected or signed in;
  - a reconnect made with the flag on records scopes that stop the asking,
    so the prompt goes away once it is done;
  - the admin diagnostics count connected sellers and how many have the
    scopes, and nothing else.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main  # noqa: E402
from backend.routers import admin  # noqa: E402
from backend.services import listing_shadow as shadow  # noqa: E402

from .test_ebay_reconnect_identity import connect  # noqa: E402,F401

NEW = list(config.EBAY_LISTING_API_SCOPE_LIST)
OLD = ["https://api.ebay.com/oauth/api_scope",
       "https://api.ebay.com/oauth/api_scope/sell.inventory",
       "https://api.ebay.com/oauth/api_scope/sell.account"]


@pytest.fixture()
def asking(monkeypatch):
    """The connect flow asks for the newer APIs' scopes, and can be started."""
    monkeypatch.setattr(config, "EBAY_LISTING_API_SCOPES", True)
    monkeypatch.setattr(config, "ebay_oauth_ready", lambda: True)


# --- who is asked -----------------------------------------------------------------

def test_nobody_is_asked_while_the_scopes_are_not_requested(monkeypatch):
    monkeypatch.setattr(config, "EBAY_LISTING_API_SCOPES", False)
    assert not shadow.needs_reconnect(None)
    assert not shadow.needs_reconnect(OLD)


@pytest.mark.parametrize("granted", [None, [], OLD, OLD + NEW[:2], NEW[1:]])
def test_a_connection_missing_any_new_scope_is_asked(asking, granted):
    assert shadow.needs_reconnect(granted)


@pytest.mark.parametrize("granted", [NEW, OLD + NEW, list(reversed(OLD + NEW))])
def test_a_connection_with_every_new_scope_is_not_asked(asking, granted):
    assert not shadow.needs_reconnect(granted)


def test_the_flag_puts_every_new_scope_into_the_connect_request(fresh_config):
    cfg = fresh_config(EBAY_LISTING_API_SCOPES="on")
    assert set(cfg.EBAY_LISTING_API_SCOPE_LIST) <= set(cfg.EBAY_OAUTH_SCOPES)
    cfg = fresh_config(EBAY_LISTING_API_SCOPES="")
    assert not set(cfg.EBAY_LISTING_API_SCOPE_LIST) & set(cfg.EBAY_OAUTH_SCOPES)


# --- what /api/ebay/status says ---------------------------------------------------

@pytest.fixture()
def status(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    client = TestClient(main.app)

    def _get(uid="u1", **account):
        monkeypatch.setattr(main.deps, "uid", lambda _r: uid)
        if account:
            dbmod.save_ebay_account(uid, **account)
        return client.get("/api/ebay/status").json()
    return _get


def test_a_seller_connected_without_the_scopes_is_asked_with_the_date(asking, status):
    body = status(refresh_token="rt", ebay_username="seller", granted_scopes=OLD)
    assert body["connected"] is True
    assert body["reconnect_needed"] is True
    assert body["reconnect_by"] == "2027-06-30"


def test_a_connection_from_before_scopes_were_recorded_is_asked(asking, status):
    body = status(refresh_token="rt", ebay_username="seller")
    assert body["reconnect_needed"] is True


def test_a_seller_who_has_reconnected_is_not_asked(asking, status):
    body = status(refresh_token="rt", ebay_username="seller", granted_scopes=OLD + NEW)
    assert body["reconnect_needed"] is False and body["reconnect_by"] == ""


def test_nobody_is_asked_with_the_flag_off(status, monkeypatch):
    monkeypatch.setattr(config, "EBAY_LISTING_API_SCOPES", False)
    monkeypatch.setattr(config, "ebay_oauth_ready", lambda: True)
    body = status(refresh_token="rt", ebay_username="seller", granted_scopes=OLD)
    assert body["reconnect_needed"] is False and body["reconnect_by"] == ""


def test_nobody_is_asked_when_a_connect_cant_be_started(status, monkeypatch):
    monkeypatch.setattr(config, "EBAY_LISTING_API_SCOPES", True)
    monkeypatch.setattr(config, "ebay_oauth_ready", lambda: False)
    body = status(refresh_token="rt", ebay_username="seller", granted_scopes=OLD)
    assert body["reconnect_needed"] is False


def test_a_seller_who_isnt_connected_is_asked_to_connect_not_reconnect(asking, status):
    body = status(refresh_token="", ebay_username="seller", granted_scopes=OLD)
    assert body["connected"] is False and body["reconnect_needed"] is False


def test_nobody_signed_out_is_asked(asking, status):
    body = status(uid="")
    assert body["reconnect_needed"] is False and body["reconnect_by"] == ""


# --- the prompt goes away once it is done ----------------------------------------

def test_a_reconnect_with_the_scopes_on_stops_the_asking(connect, monkeypatch):  # noqa: F811
    monkeypatch.setattr(config, "EBAY_LISTING_API_SCOPES", True)
    # What the connect request carries with the flag on at startup.
    monkeypatch.setattr(config, "EBAY_OAUTH_SCOPES", OLD + NEW)
    saved = connect(identity_works=True)
    assert not shadow.needs_reconnect(saved["granted_scopes"])


# --- what the owner sees ----------------------------------------------------------

def test_the_diagnostics_count_who_has_reconnected(dbmod, monkeypatch):
    monkeypatch.setattr(admin, "db", dbmod)
    monkeypatch.setattr(config, "EBAY_LISTING_API_SCOPES", True)
    dbmod.save_ebay_account("a", refresh_token="rt", granted_scopes=OLD + NEW)
    dbmod.save_ebay_account("b", refresh_token="rt", granted_scopes=OLD)
    dbmod.save_ebay_account("c", refresh_token="rt")
    dbmod.save_ebay_account("d", refresh_token="rt", granted_scopes=NEW[:3])
    # Disconnected: not a seller to ask, whatever it held.
    dbmod.save_ebay_account("e", refresh_token="rt", granted_scopes=OLD + NEW)
    dbmod.disconnect_ebay_account("e")

    got = admin._reconnect_tally()

    assert got == {"connected": 4, "with_scopes": 1, "asking": True,
                   "by": "2027-06-30"}


def test_the_diagnostics_say_so_when_the_count_cant_be_read(monkeypatch):
    monkeypatch.setattr(admin.db, "ebay_scope_tally", lambda scopes: None)
    assert admin._reconnect_tally() is None
