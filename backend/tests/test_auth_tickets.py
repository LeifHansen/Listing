"""Connect tickets — the short-lived credential the native shell rides when a
full-page OAuth navigation can't carry the Bearer header or a cookie. The
whole point is that a leaked one is nearly useless: wrong purpose, expired, or
tampered must all fail.

And (OA-09) a connect ticket works once, a ticket dies with the account's
sessions, and tickets, sessions and the OAuth state each have a key of their
own, so none of them can be reshaped into another. A ticket names a real
account now, so these tests make one.
"""
from __future__ import annotations

import hashlib
import hmac
import time

import jwt
import pytest

from backend import auth, config, crypto, db


@pytest.fixture()
def uid(dbmod):
    user = dbmod.create_user("user-1", "seller@example.com",
                             auth.hash_password("a-long-passphrase"))
    assert user and user is not dbmod.EMAIL_TAKEN
    return user["id"]


def test_ticket_roundtrip(uid):
    t = auth.make_ticket(uid, "connect")
    assert auth.verify_ticket(t, "connect") == uid


def test_ticket_purpose_is_load_bearing(uid):
    """A connect ticket must not authenticate anything else."""
    t = auth.make_ticket(uid, "connect")
    assert auth.verify_ticket(t, "delete-account") is None


def test_expired_ticket_rejected(uid):
    t = auth.make_ticket(uid, "connect", ttl_seconds=-5)
    assert auth.verify_ticket(t, "connect") is None


def test_garbage_and_tampering_rejected(uid):
    assert auth.verify_ticket("", "connect") is None
    assert auth.verify_ticket("not.a.jwt", "connect") is None
    t = auth.make_ticket(uid, "connect")
    assert auth.verify_ticket(t[:-4] + "AAAA", "connect") is None


def test_ticket_is_not_a_session_token(uid):
    """The 30-day session JWT and the 60-second ticket must not be
    interchangeable in either direction."""
    session = auth.make_token(uid)
    assert auth.verify_ticket(session, "connect") is None


def _request_with(authz: str):
    """A bare Starlette request carrying one Authorization header -- what a
    native client sends, and what someone holding a leaked ticket would."""
    from starlette.requests import Request
    return Request({"type": "http", "method": "GET", "path": "/", "query_string": b"",
                    "headers": [(b"authorization", authz.encode())]})


def test_a_ticket_is_not_accepted_as_a_session(uid):
    """The other direction. The ticket rides a redirect's query string, so it
    lands in browser history and the access log; current_user used to decode
    it like any session token, which made it a 60-second login that could
    mint its own successor every minute."""
    ticket = auth.make_ticket(uid, "connect")
    assert auth.current_user(_request_with(f"Bearer {ticket}")) is None
    # and the real session token still works through the same door
    session = auth.make_token(uid)
    assert auth.current_user(_request_with(f"Bearer {session}"))["id"] == uid


# --- OA-09: single use ---------------------------------------------------------

def test_a_connect_ticket_works_once(uid):
    """A copy of the URL -- history, a log, someone else's screen -- used to
    start a second connect for the seller for the rest of its minute."""
    t = auth.make_ticket(uid, "connect")

    assert auth.verify_ticket(t, "connect") == uid
    assert auth.verify_ticket(t, "connect") is None


def test_a_ticket_refused_for_its_purpose_is_not_spent(uid):
    t = auth.make_ticket(uid, "connect")

    assert auth.verify_ticket(t, "delete-account") is None
    assert auth.verify_ticket(t, "connect") == uid


def test_two_tickets_are_two_uses(uid):
    assert auth.verify_ticket(auth.make_ticket(uid, "connect"), "connect") == uid
    assert auth.verify_ticket(auth.make_ticket(uid, "connect"), "connect") == uid


def test_a_confirm_link_still_works_twice_in_the_browser_it_was_made_for(uid):
    """Not spent, on purpose: it only works with the page's Strict nonce
    cookie, so the second use is the same browser -- a double-click on
    "Continue", which must not become a dead link."""
    confirm = auth.make_ticket(uid, "connect-confirm:n0nce", ttl_seconds=600)

    assert auth.verify_ticket(confirm, "connect-confirm:n0nce") == uid
    assert auth.verify_ticket(confirm, "connect-confirm:n0nce") == uid


def test_a_spent_ticket_is_forgotten_once_it_has_expired(dbmod, uid):
    past = int(time.time()) - 5
    assert dbmod.spend_ticket("old-ticket", past)
    assert dbmod.spend_ticket("new-ticket", int(time.time()) + 60)

    from sqlalchemy.orm import Session
    with Session(dbmod._get_engine()) as s:
        left = {row.jti for row in s.query(dbmod.SpentTicket).all()}
    assert left == {"new-ticket"}


def test_a_spend_that_cannot_be_recorded_is_an_outage_not_a_pass(uid, monkeypatch):
    t = auth.make_ticket(uid, "connect")
    monkeypatch.setattr(db, "_get_engine", lambda: (_ for _ in ()).throw(OSError("down")))

    with pytest.raises(db.StorageUnavailable):
        auth.verify_ticket(t, "connect")


# --- OA-09: revocable ----------------------------------------------------------

def test_signing_out_everywhere_ends_the_tickets_already_out(dbmod, uid):
    t = auth.make_ticket(uid, "connect")
    confirm = auth.make_ticket(uid, "connect-confirm:n", ttl_seconds=600)

    dbmod.revoke_sessions(uid)

    assert auth.verify_ticket(t, "connect") is None
    assert auth.verify_ticket(confirm, "connect-confirm:n") is None
    # and one minted afterwards works, in the same second or not
    assert auth.verify_ticket(auth.make_ticket(uid, "connect"), "connect") == uid
    # and the next cancellation ends that generation's tickets as well
    again = auth.make_ticket(uid, "connect-confirm:m", ttl_seconds=600)
    dbmod.revoke_sessions(uid)
    assert auth.verify_ticket(again, "connect-confirm:m") is None


def test_a_disabled_or_deleted_account_has_no_tickets(dbmod, uid):
    t = auth.make_ticket(uid, "connect-confirm:n", ttl_seconds=600)
    assert auth.verify_ticket(t, "connect-confirm:n") == uid

    from sqlalchemy.orm import Session
    import datetime as dt
    with Session(dbmod._get_engine()) as s:
        s.get(dbmod.User, uid).disabled_at = dt.datetime.now(dt.timezone.utc)
        s.commit()
    assert auth.verify_ticket(t, "connect-confirm:n") is None

    ghost = auth.make_ticket("no-such-account", "connect")
    assert auth.verify_ticket(ghost, "connect") is None


# --- OA-09: a key per job ------------------------------------------------------

def test_a_ticket_signed_with_the_old_shared_key_is_refused(uid):
    """Signed the way every ticket was before tickets had their own key."""
    now = int(time.time())
    old = jwt.encode({"sub": uid, "purpose": "connect", "iat": now,
                      "exp": now + 60, "jti": "x"},
                     config.SECRET_KEY, algorithm="HS256")
    assert auth.verify_ticket(old, "connect") is None


def test_a_session_key_signature_does_not_make_a_ticket(uid):
    now = int(time.time())
    forged = jwt.encode({"sub": uid, "purpose": "connect", "iat": now,
                         "exp": now + 60, "jti": "y"},
                        crypto.purpose_key("session"), algorithm="HS256")
    assert auth.verify_ticket(forged, "connect") is None


def test_a_ticket_is_not_a_session_whichever_key_signed_it(uid):
    """A ticket from before the keys were split decodes under the session
    fallback; its `purpose` still keeps it from signing anyone in."""
    now = int(time.time())
    old = jwt.encode({"sub": uid, "purpose": "connect", "iat": now,
                      "exp": now + 60}, config.SECRET_KEY, algorithm="HS256")
    assert auth.current_user(_request_with(f"Bearer {old}")) is None


def test_a_new_session_is_signed_with_the_session_key_alone(uid):
    token = auth.make_token(uid)

    assert jwt.decode(token, crypto.purpose_key("session"), algorithms=["HS256"])["sub"] == uid
    with pytest.raises(jwt.InvalidSignatureError):
        jwt.decode(token, config.SECRET_KEY, algorithms=["HS256"])


def test_a_session_from_before_the_keys_were_split_still_signs_in(uid):
    """The deploy must sign nobody out: a token minted by the old code (the
    shared key, no `sid`) is still a session until it expires."""
    now = int(time.time())
    old = jwt.encode({"sub": uid, "iat": now, "exp": now + 3600},
                     config.SECRET_KEY, algorithm="HS256")
    assert auth.current_user(_request_with(f"Bearer {old}"))["id"] == uid


def test_the_shared_key_cannot_sign_a_session_of_the_new_kind(uid):
    now = int(time.time())
    forged = jwt.encode({"sub": uid, "iat": now, "exp": now + 3600,
                         "sid": "made-up", "auth_time": now},
                        config.SECRET_KEY, algorithm="HS256")
    assert auth.current_user(_request_with(f"Bearer {forged}")) is None


# --- OA-09: the OAuth state ----------------------------------------------------

def test_a_state_round_trips():
    assert auth.verify_state(auth.make_state("u1", "nonce-1")) == ("u1", "nonce-1")


def test_a_state_minted_before_the_change_fails_closed():
    """The old form: uid.nonce.HMAC(SECRET_KEY, "uid.nonce"). A seller in the
    middle of a connect at the deploy starts it again."""
    sig = hmac.new(config.SECRET_KEY.encode(), b"u1.nonce-1",
                   hashlib.sha256).hexdigest()[:32]
    assert auth.verify_state(f"u1.nonce-1.{sig}") is None


def test_a_jwt_cannot_be_reshaped_into_a_state():
    """OA-09 check 8: the state MAC and the JWTs shared a key and the `a.b`
    input shape, so a server-issued JWT's parts made a state that verified."""
    token = auth.make_token("u1")
    header, payload, signature = token.split(".")
    assert auth.verify_state(f"{header}.{payload}.{int(time.time())}.{signature[:32]}") is None
    assert auth.verify_state(token) is None


def test_a_state_signed_with_the_shared_key_in_the_new_form_is_refused():
    issued = str(int(time.time()))
    sig = hmac.new(config.SECRET_KEY.encode(),
                   f"oauth-state:u1.nonce-1.{issued}".encode(),
                   hashlib.sha256).hexdigest()[:32]
    assert auth.verify_state(f"u1.nonce-1.{issued}.{sig}") is None


def test_a_state_expires(monkeypatch):
    state = auth.make_state("u1", "nonce-1")
    later = time.time() + auth.STATE_TTL_SECONDS + 5
    monkeypatch.setattr(auth.time, "time", lambda: later)

    assert auth.verify_state(state) is None


def test_a_tampered_state_is_refused():
    state = auth.make_state("u1", "nonce-1")
    uid, nonce, issued, sig = state.split(".")
    assert auth.verify_state(f"u2.{nonce}.{issued}.{sig}") is None
    assert auth.verify_state(f"{uid}.{nonce}.{int(issued) + 1}.{sig}") is None
    assert auth.verify_state("") is None
    assert auth.verify_state("a.b.c.d.e") is None


@pytest.mark.parametrize("state", [
    "u1.nonce-1.1700000000.\u00e9",          # compare_digest raised TypeError
    "u1.nonce-1.\u00b2.0123456789abcdef",    # isdigit() but not int()
    "u1.nonce-1.\u0661\u0662.0123456789abcdef",
])
def test_a_garbled_state_is_refused_not_a_crash(state):
    """It arrives in the callback's query string, so it can hold anything;
    the eBay callback answered such a link with a 500."""
    assert auth.verify_state(state) is None
