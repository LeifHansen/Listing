"""Sign-up takes an address that can receive mail and a password worth having.

The whole check was `"@" in email` and `len(password) >= 8`. Measured: `@`,
`a@`, `a b@c d`, an address followed by CR LF and a `Bcc:` line (stored with
the line break), a 300-character address (a 503 on Postgres, whose column is
255 wide), a password of eight spaces and the password `password` all made
an account. Once password reset mails a link, every stored address is a
recipient, and a header break in one is a way to add recipients of your own.

Login keeps accepting whatever is typed, so nobody with an odd address that
already has an account is locked out; only sign-up, reset and change refuse.
No composition rules: length, a short list of the passwords everybody tries
first, one repeated character, and the address itself.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient

from backend import auth, main, ratelimit

GOOD = "a-long-passphrase"


@pytest.fixture()
def client(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()


def _signup(client, email, password=GOOD):
    ratelimit.reset()
    return client.post("/api/auth/signup",
                       json={"email": email, "password": password})


@pytest.mark.parametrize("email", [
    "@",
    "a@",
    "@example.com",
    "a b@c d",
    "someone@example.com\r\nBcc: someone@example.org",
    "someone@example.com\nBcc: someone@example.org",
    ("x" * 290) + "@example.com",
    "two@at@example.com",
    "nodot@localhost",
    "a,b@example.com",
    '"quoted"@example.com',
    "a@-example.com",
    "a@example-.com",
    "a@exa_mple.com",
    "a..b@example.com",
    ".a@example.com",
    "",
    None,
    12345,
    ["a@b.c"],
])
def test_what_is_not_an_address_is_refused_and_makes_nothing(client, email):
    res = _signup(client, email)
    assert res.status_code == 400, res.text
    assert res.json()["detail"] == "Enter a valid email address."
    assert "set-cookie" not in res.headers
    assert main.db.get_user_by_email(str(email).strip().lower()) is None


@pytest.mark.parametrize("email", ["a@b.c", "someone@example.test",
                                   "smoke+123@example.com",
                                   "  Mixed.Case@Example.COM "])
def test_the_shapes_in_use_still_sign_up(client, email):
    res = _signup(client, email)
    assert res.status_code == 200, res.text
    stored = email.strip().lower()
    assert res.json()["user"]["email"] == stored
    assert main.db.get_user_by_email(stored)["email"] == stored


@pytest.mark.parametrize("password", [
    "password", "Password", "PASSWORD1", "password123", "Password123!",
    "passw0rd", "p@ssw0rd!", "12345678", "123456789", "1234567890",
    "87654321", "qwertyuiop", "qwerty123", "1q2w3e4r", "zaq12wsx",
    "abcdefgh", "iloveyou", "letmein1", "welcome2024", "admin123",
    "thryftshop", "Thryft2024!", "aaaaaaaa", "        ", "\t\t\t\t\t\t\t\t",
    "!@#$%^&*",
])
def test_the_passwords_everybody_tries_first_are_refused(client, password):
    res = _signup(client, "someone@example.test", password)
    assert res.status_code == 400, res.text
    assert res.json()["detail"] == \
        "That password is too easy to guess. Try a longer phrase."
    assert main.db.get_user_by_email("someone@example.test") is None


@pytest.mark.parametrize("password", ["", "short", "1234567", None, 12345678,
                                      ["password"]])
def test_a_short_password_keeps_its_old_sentence(client, password):
    res = _signup(client, "someone@example.test", password)
    assert res.status_code == 400
    assert res.json()["detail"] == "Password must be at least 8 characters"


def test_the_address_is_not_its_own_password(client):
    for password in ("jane.doe@example.com", "JANE.DOE@EXAMPLE.COM",
                     "jane.doe", "jane.doe2024!"):
        res = _signup(client, "jane.doe@example.com", password)
        assert res.status_code == 400, password
    assert main.db.get_user_by_email("jane.doe@example.com") is None


@pytest.mark.parametrize("password", [
    "a-long-passphrase", "hunter2hunter2", "the-real-password",
    "smoke-password-123", "correct horse battery staple", "20241225",
    "Tr0ub4dor&3", "a long passphrase, " * 10,
])
def test_a_password_worth_having_is_accepted(client, password):
    assert _signup(client, "someone@example.test", password).status_code == 200


def test_login_still_takes_whatever_is_typed(client):
    """An address stored before the rule (here, one with a space) can still
    sign in: the rule is for new addresses, not existing accounts."""
    main.db.create_user("odd1", "old style@example",
                        auth.hash_password("password"))
    ratelimit.reset()
    res = client.post("/api/auth/login",
                      json={"email": "Old Style@example", "password": "password"})
    assert res.status_code == 200, res.text


def test_normalize_email_is_the_one_rule():
    assert auth.normalize_email("  A@B.C ") == "a@b.c"
    assert auth.normalize_email("first.last+tag@sub.example.co.uk") == \
        "first.last+tag@sub.example.co.uk"
    assert auth.normalize_email("o'brien@example.ie") == "o'brien@example.ie"
    assert auth.normalize_email("a@b.c\r\n") == "a@b.c"
    assert auth.normalize_email("a@b.c\r\nBcc: x@y.z") is None
    assert auth.normalize_email("a" * 64 + "@example.com")
    assert auth.normalize_email("a" * 65 + "@example.com") is None
    assert auth.normalize_email("a@" + ("b" * 63 + ".") * 3 + "com")
    assert auth.normalize_email("a@" + "b" * 64 + ".com") is None


# ------------------------------------------------ AU-15: the smaller items

def test_signup_and_me_show_the_account_and_nothing_else(client):
    res = _signup(client, "shown@example.com")
    assert res.status_code == 200
    expected = {"id", "email", "display_name", "role", "created_at"}
    assert set(res.json()["user"]) == expected
    me = client.get("/api/auth/me")
    assert set(me.json()["user"]) == expected


def test_a_signup_race_is_a_taken_address_not_an_outage(client, monkeypatch):
    """Two sign-ups for one address at once: both pass the existence check,
    the second insert meets the unique index. That was a 503 ("temporarily
    unavailable") for an address that is simply taken."""
    assert _signup(client, "race@example.com").status_code == 200

    real_select = main.db.select
    calls = []

    def _blind_once(*entities):
        # The first check ran before the other request's insert committed;
        # anything after the unique index refused this one sees it.
        calls.append(entities)
        if len(calls) == 1:
            return real_select(*entities).where(main.db.User.email == "\x00")
        return real_select(*entities)

    monkeypatch.setattr(main.db, "select", _blind_once)
    res = _signup(client, "race@example.com")
    assert res.status_code == 409, res.text
