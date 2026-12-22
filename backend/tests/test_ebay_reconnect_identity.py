"""Reconnecting must not erase the eBay username we already knew.

`fetch_user_identity` is best-effort and documented as such: it 403s on any
connection made before the identity scope was granted, and it fails outright
whenever eBay's identity service is having a bad day. The callback catches
that and carries on with an empty username — correct, because connecting is
too important to block on a nicety.

What was not correct was writing the empty string down. `""` is not a name; it
is "we couldn't find out". Stored, it takes out the two things that depend on
knowing which eBay account a record belongs to:

  - `listing_sync.owns` scopes nothing, so every previous account's
    listings read as the connected seller's again — the exact regression #176
    was written to fix.
  - `db.count_foreign_listings` counts every labelled record as foreign, so a
    seller whose identity call merely timed out is shown a banner offering to
    release their entire store.

`db.save_ebay_account` skips `None` and writes `""`, so `None` is how "leave
what's already there" is spelled.
"""
from __future__ import annotations

import pytest

# Importing backend.main pulls the whole app in. `checks` has neither of these,
# so it skips the file; the smoke job's "API tests" step is where it runs, and
# that step fails on a skip so this can never quietly stop running.
pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import auth, main  # noqa: E402


@pytest.fixture
def connect(monkeypatch):
    """Drive /api/ebay/callback with a valid signed state + nonce cookie.

    Returns the kwargs the handler passed to db.save_ebay_account.
    """
    def _run(*, identity_works: bool, stored_username: str = "alice"):
        saved: dict = {}
        monkeypatch.setattr(main.ebay_auth, "exchange_code",
                            lambda code: {"access_token": "a", "refresh_token": "r"})
        monkeypatch.setattr(main.ebay_auth, "fetch_policies_and_location",
                            lambda _t: {})

        def _identity(_t):
            if not identity_works:
                raise RuntimeError("eBay identity service returned 403")
            return {"userId": "alice", "username": "alice"}
        monkeypatch.setattr(main.ebay_auth, "fetch_user_identity", _identity)
        monkeypatch.setattr(main.ebay_auth, "identity_display",
                            lambda raw: {"username": raw.get("username", ""),
                                         "email": ""})
        monkeypatch.setattr(main.db, "get_ebay_account",
                            lambda uid: {"ebay_username": stored_username})
        # The callback now refuses a state for an account that does not
        # exist (test_a_ticket_outranks_the_browsers_session.py); "u1" is
        # one here.
        monkeypatch.setattr(main.db, "get_user_by_id",
                            lambda uid: {"id": uid, "email": "u1@example.com"})
        monkeypatch.setattr(main.db, "save_ebay_account",
                            lambda uid, **kw: saved.update(kw))
        # Reconciled(changes, conclusive, absent) — the REAL shape. This used
        # to be stubbed as a 2-tuple, which made the handler's positional
        # unpack look correct while production raised ValueError on every
        # connect. Stub the eBay lookups underneath instead, so the real
        # reconcile_account_settings runs and its shape stays load-bearing.
        monkeypatch.setattr(main.ebay_auth, "policy_ids_on_account",
                            lambda _t: {"fulfillment": set(), "payment": set(),
                                        "return": set()})
        monkeypatch.setattr(main.ebay_auth, "location_keys_on_account",
                            lambda _t: set())
        monkeypatch.setattr(main.db, "stamp_ebay_account", lambda uid, name: 0)

        nonce = "test-nonce"
        client = TestClient(main.app)
        client.cookies.set(main.EBAY_NONCE_COOKIE, nonce)
        client.get("/api/ebay/callback",
                   params={"code": "c", "state": auth.make_state("u1", nonce)},
                   follow_redirects=False)
        return saved
    return _run


def test_a_failed_identity_fetch_leaves_the_stored_username_alone(connect):
    """Fails against the old code, which wrote ebay_username="" here."""
    saved = connect(identity_works=False)
    assert saved.get("ebay_username") is None, (
        "an unreadable identity must not overwrite a known account name")


def test_a_successful_identity_fetch_still_records_the_name(connect):
    saved = connect(identity_works=True, stored_username="")
    assert saved["ebay_username"] == "alice"


def test_the_refresh_token_is_always_written(connect):
    """The one thing a reconnect definitely learned."""
    assert connect(identity_works=False)["refresh_token"] == "r"


def test_the_callback_honours_reconcile_s_actual_return_shape(connect):
    """The defect that made every connect fail in production.

    `reconcile_account_settings` returns Reconciled(changes, conclusive,
    absent) — three fields. The callback unpacked it into two names, so every
    connect raised `ValueError: too many values to unpack (expected 2)` inside
    the handler's try, was swallowed by the blanket except, and reached the
    seller as a bare "?ebay=error". No refresh token was ever saved, so nobody
    could connect at all.

    It survived because the fixture above used to stub the function with a
    2-tuple — the test certified the broken unpack instead of catching it.
    That stub is gone; the real function runs, and this asserts the connect
    completes rather than erroring.
    """
    saved = connect(identity_works=True)
    assert saved.get("refresh_token") == "r"


def test_a_conclusive_pass_records_what_ebay_has_none_of(connect):
    """`absent` is the third field the old unpack threw away. The publish
    checklist reads it to say "your account has no return policy" instead of
    pointing at an empty dropdown, so dropping it silently degraded that
    message. Stubs above report eBay has none of everything."""
    from backend.services import ebay_account

    ebay_account.forget_verified("u1")
    connect(identity_works=True)
    assert set(ebay_account.absent_for("u1")) >= {"payment_policy_id",
                                                  "return_policy_id"}


def test_the_landing_page_names_the_account_that_connected(connect, monkeypatch):
    """"eBay connected!" is equally true of the wrong store.

    A seller who has just been handed a different account than the one they
    meant to pick has no other signal until that store's listings start
    importing. The username is a public seller name, not a secret, so it rides
    the redirect and the toast reads "Connected to eBay as @alice".
    """
    seen = {}
    monkeypatch.setattr(main, "_finish_connect",
                        lambda request, path: seen.setdefault("path", path))
    connect(identity_works=True)
    assert seen["path"] == "/?ebay=connected&as=alice"


def test_an_unknown_account_still_lands_cleanly(connect, monkeypatch):
    """The identity call is best-effort and 403s on older connections. No
    name means no `as` — never the string "None" in a seller's URL bar."""
    seen = {}
    monkeypatch.setattr(main, "_finish_connect",
                        lambda request, path: seen.setdefault("path", path))
    connect(identity_works=False, stored_username="")
    assert seen["path"] == "/?ebay=connected"


def test_a_connect_records_the_scopes_it_asked_for(connect):
    """eBay's token answer names no scopes, and grants the list asked for
    whole or not at all, so what the connect asked for is the record of what
    the connection can do (PB-13: services/listing_shadow reads it)."""
    saved = connect(identity_works=True)
    assert saved["granted_scopes"] == list(main.config.EBAY_OAUTH_SCOPES)
