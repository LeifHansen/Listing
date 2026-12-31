"""A seller who forgets their password can get back in.

There was no way at all: no reset route, no mailer, nothing on the login
screen. A forgotten password was a lost account and every listing in it,
and the only remedy was a support request nobody could act on, because
nothing proves who owns an address except mail sent to it.

The shape, and the reasons for it:

- POST /api/auth/password/forgot answers the SAME words whether or not the
  address has an account, and does nothing account-dependent before it
  answers -- the lookup, the stored link and the mail all happen in the
  background. Anything else answers "is this address a customer?";
- the link carries a random token in its FRAGMENT (never sent to a server,
  so never in an access log or a Referer), and only its SHA-256 is stored;
- it works once, for 30 minutes, and using it ends every session the
  account has (whoever was in on the old password is out) and starts a
  fresh one here;
- one account is sent at most three links in 15 minutes, counted in the
  database, and one client may ask five times per window;
- in production with no mail provider, the request says so (503,
  `mail_not_configured`) instead of pretending a link is on its way.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import logging
import re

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
DEAD_LINK = ("That reset link has expired or was already used. Request a "
             "new one.")


class _Jobs(list):
    """What the route handed to the background runner, run on demand."""

    def run(self) -> None:
        while self:
            fn, args = self.pop(0)
            fn(*args)


@pytest.fixture()
def jobs(monkeypatch):
    queued = _Jobs()
    monkeypatch.setattr(deps, "in_background",
                        lambda fn, *args, what="": queued.append((fn, args)))
    return queued


@pytest.fixture()
def client(dbmod, monkeypatch, jobs):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "console")
    monkeypatch.setattr(config, "IS_PRODUCTION", False)
    monkeypatch.setenv("PUBLIC_APP_ORIGIN", "https://app.example.test")
    mailer.sent.clear()
    ratelimit.reset()
    yield TestClient(main.app)
    ratelimit.reset()
    mailer.sent.clear()


@pytest.fixture()
def logged():
    """Every line the app's logger writes during the test, formatted."""
    lines: list[str] = []

    class _Keep(logging.Handler):
        def emit(self, record):
            lines.append(record.getMessage())

    logger = logging.getLogger("thryft")
    handler = _Keep(level=logging.DEBUG)
    old = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    yield lines
    logger.removeHandler(handler)
    logger.setLevel(old)


def _signup(client, email="seller@example.com", password=GOOD) -> dict:
    ratelimit.reset()
    res = client.post("/api/auth/signup",
                      json={"email": email, "password": password})
    assert res.status_code == 200, res.text
    client.cookies.clear()
    ratelimit.reset()
    return res.json()


def _forgot(client, email="seller@example.com", **kw):
    return client.post("/api/auth/password/forgot", json={"email": email}, **kw)


def _link_token(message: dict) -> str:
    found = re.search(r"#token=([A-Za-z0-9_-]+)", message["text"])
    assert found, message["text"]
    return found.group(1)


def _mailed_token(client, jobs, email="seller@example.com") -> str:
    assert _forgot(client, email).status_code == 200
    jobs.run()
    resets = [m for m in mailer.sent if m["to"] == email
              and "#token=" in m["text"]]
    assert resets, "no reset link was mailed"
    return _link_token(resets[-1])


def _reset(client, token, password=NEW):
    return client.post("/api/auth/password/reset",
                       json={"token": token, "password": password})


def _login(client, email="seller@example.com", password=NEW):
    res = client.post("/api/auth/login",
                      json={"email": email, "password": password})
    client.cookies.clear()
    return res


def _me(client, token):
    client.cookies.clear()
    return client.get("/api/auth/me",
                      headers={"Authorization": f"Bearer {token}"}).json()


# ------------------------------------------------- the request reveals nothing

def test_an_address_with_an_account_and_one_without_get_the_same_answer(
        client, jobs):
    _signup(client)

    known = _forgot(client, "seller@example.com")
    unknown = _forgot(client, "nobody@example.com")

    assert known.status_code == unknown.status_code == 200
    assert known.json() == unknown.json()
    varies = {"date", "x-request-id"}
    assert {k: v for k, v in known.headers.items() if k not in varies} == \
        {k: v for k, v in unknown.headers.items() if k not in varies}
    assert "If there's a Thryft Shop account for that address" in \
        known.json()["message"]
    assert len(jobs) == 2, "each request should hand its work off exactly once"

    jobs.run()
    assert [m["to"] for m in mailer.sent] == ["seller@example.com"]


def test_the_request_does_no_account_work_before_it_answers(
        client, jobs, dbmod, monkeypatch):
    """Timing, not just words: an answer that took a lookup, an insert and
    an HTTPS call for a customer and none of them for a stranger says which
    one it was. The request thread may touch none of the three."""
    _signup(client)

    def tripwire(*a, **k):
        raise AssertionError("account work ran on the request thread")

    real = (dbmod.get_user_by_email, dbmod.create_password_reset, mailer.send)
    monkeypatch.setattr(dbmod, "get_user_by_email", tripwire)
    monkeypatch.setattr(dbmod, "create_password_reset", tripwire)
    monkeypatch.setattr(mailer, "send", tripwire)

    assert _forgot(client).status_code == 200

    monkeypatch.setattr(dbmod, "get_user_by_email", real[0])
    monkeypatch.setattr(dbmod, "create_password_reset", real[1])
    monkeypatch.setattr(mailer, "send", real[2])
    jobs.run()
    assert len(mailer.sent) == 1


def test_a_malformed_address_is_refused_whoever_asks(client, jobs):
    res = _forgot(client, "not an address")
    assert res.status_code == 400
    assert res.json()["detail"] == "Enter a valid email address."
    assert not jobs


def test_a_disabled_account_is_sent_nothing(client, jobs, dbmod):
    uid = _signup(client)["user"]["id"]
    dbmod.set_user_disabled(uid, True)

    res = _forgot(client)
    jobs.run()

    assert res.status_code == 200
    assert not mailer.sent


# ----------------------------------------------------------------- the link

def test_the_link_opens_the_app_with_the_token_in_the_fragment(client, jobs):
    _signup(client)
    _forgot(client)
    jobs.run()

    (message,) = mailer.sent
    token = _link_token(message)
    assert f"https://app.example.test/?reset=1#token={token}" in message["text"]
    assert len(token) >= 43
    assert message["subject"] == "Reset your Thryft Shop password"
    assert "expires in 30 minutes" in message["text"]
    assert "Your password has not changed" in message["text"]


def test_the_mail_has_a_plain_and_an_html_part_with_the_same_link(
        client, jobs):
    _signup(client)
    _forgot(client)
    jobs.run()

    (message,) = mailer.sent
    token = _link_token(message)
    assert (f'<a href="https://app.example.test/?reset=1#token={token}">'
            in message["html"])


def test_the_link_comes_from_configuration_never_from_the_request(
        client, jobs):
    """The Host header is whatever the caller sent. A link built from it
    would mail the victim a link to the attacker's own server, token
    included."""
    _signup(client)
    _forgot(client, headers={"Host": "attacker.example",
                             "X-Forwarded-Host": "attacker.example"})
    jobs.run()

    (message,) = mailer.sent
    assert "attacker.example" not in message["text"]
    assert "https://app.example.test/?reset=1#token=" in message["text"]


def test_only_a_digest_of_the_token_is_stored(client, jobs, dbmod):
    _signup(client)
    token = _mailed_token(client, jobs)

    from sqlalchemy import select
    from sqlalchemy.orm import Session

    with Session(dbmod._get_engine()) as s:
        rows = s.execute(select(dbmod.PasswordReset)).scalars().all()
    assert [r.token_hash for r in rows] == \
        [hashlib.sha256(token.encode()).hexdigest()]
    assert all(token not in (r.id, r.token_hash) for r in rows)


def test_the_token_never_reaches_the_log(client, jobs, logged):
    _signup(client)
    logged.clear()
    token = _mailed_token(client, jobs)
    assert _reset(client, token).status_code == 200
    jobs.run()

    leaked = [line for line in logged if token in line]
    assert not leaked, leaked
    assert not [line for line in logged if "seller@example.com" in line]


# ---------------------------------------------------------------- the reset

def test_a_link_sets_the_new_password_and_signs_in_here(client, jobs):
    _signup(client)
    token = _mailed_token(client, jobs)

    res = _reset(client, token)

    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ok"] is True
    assert body["user"]["email"] == "seller@example.com"
    assert "password_hash" not in body["user"]
    assert _me(client, body["token"])["user"]["email"] == "seller@example.com"
    assert _login(client, password=NEW).status_code == 200
    assert _login(client, password=GOOD).status_code == 401


def test_a_link_works_once(client, jobs):
    _signup(client)
    token = _mailed_token(client, jobs)
    assert _reset(client, token).status_code == 200

    again = _reset(client, token, password="yet-another-passphrase")

    assert again.status_code == 400
    assert again.json()["detail"] == DEAD_LINK
    assert _login(client, password=NEW).status_code == 200


def test_a_reset_ends_every_session_the_account_had(client, jobs):
    """Whoever was signed in with the old password -- the reason for the
    reset, often -- is out the moment it changes."""
    old_session = _signup(client)["token"]
    assert _me(client, old_session)["user"]

    _reset(client, _mailed_token(client, jobs))

    assert _me(client, old_session)["user"] is None


def test_using_a_link_spends_the_others_the_account_was_sent(client, jobs):
    _signup(client)
    first = _mailed_token(client, jobs)
    second = _mailed_token(client, jobs)

    assert _reset(client, second).status_code == 200
    assert _reset(client, first, password="yet-another-passphrase"
                  ).status_code == 400


def test_an_expired_link_is_refused(client, jobs, dbmod):
    _signup(client)
    token = _mailed_token(client, jobs)

    from sqlalchemy import update
    from sqlalchemy.orm import Session

    with Session(dbmod._get_engine()) as s:
        s.execute(update(dbmod.PasswordReset).values(
            expires_at=_dt.datetime.now(_dt.timezone.utc)
            - _dt.timedelta(seconds=1)))
        s.commit()

    res = _reset(client, token)
    assert res.status_code == 400
    assert res.json()["detail"] == DEAD_LINK
    assert _login(client, password=GOOD).status_code == 200


@pytest.mark.parametrize("token", [
    "x" * 43,                              # the right shape, never issued
    "short",                               # not a token at all
    "a" * 40 + "/../",                     # outside the alphabet
    "",
    None,
    12345,
])
def test_a_link_that_was_never_sent_is_refused_the_same_way(client, token):
    res = client.post("/api/auth/password/reset",
                      json={"token": token, "password": NEW})
    assert res.status_code == 400
    assert res.json()["detail"] == DEAD_LINK


def test_a_weak_new_password_is_refused_and_the_link_still_works(
        client, jobs):
    _signup(client)
    token = _mailed_token(client, jobs)

    weak = _reset(client, token, password="password")
    assert weak.status_code == 400
    assert weak.json()["detail"] == auth.PASSWORD_TOO_EASY

    mine = _reset(client, token, password="seller@example.com")
    assert mine.status_code == 400

    assert _reset(client, token).status_code == 200


def test_a_link_stops_working_when_the_account_is_disabled(
        client, jobs, dbmod):
    uid = _signup(client)["user"]["id"]
    token = _mailed_token(client, jobs)
    dbmod.set_user_disabled(uid, True)

    res = _reset(client, token)
    assert res.status_code == 400
    assert res.json()["detail"] == DEAD_LINK


def test_the_change_is_announced_to_the_address(client, jobs):
    _signup(client)
    token = _mailed_token(client, jobs)
    mailer.sent.clear()

    _reset(client, token)
    jobs.run()

    (notice,) = mailer.sent
    assert notice["to"] == "seller@example.com"
    assert notice["subject"] == "Your Thryft Shop password was changed"
    assert "#token=" not in notice["text"]


def test_a_reset_lifts_the_rest_guessing_put_on_the_account(client, jobs):
    """Someone guessing at the old password can rest the account's login
    for the window. The owner who just proved they read its mail, and chose
    a password the guesser never tried, is not kept out by that."""
    _signup(client)
    for _ in range(ratelimit.ACCOUNT_MAX_FAILURES):
        deps.note_account_failure("login", "seller@example.com")
    assert _login(client, password=GOOD).status_code == 429

    assert _reset(client, _mailed_token(client, jobs)).status_code == 200

    assert _login(client, password=NEW).status_code == 200


def test_a_reset_that_could_not_be_written_says_so(client, jobs, dbmod,
                                                    monkeypatch):
    _signup(client)
    token = _mailed_token(client, jobs)

    def down(*a, **k):
        raise StorageUnavailable("Account recovery is temporarily unavailable")
    monkeypatch.setattr(dbmod, "reset_password", down)

    res = _reset(client, token)
    assert res.status_code == 503
    assert "token" not in res.json()


# ------------------------------------------------------------------ the caps

def test_one_account_is_sent_three_links_per_quarter_hour(client, jobs):
    """Counted per account in the database, so it holds across clients and
    across a restart. The fourth request is answered like the others -- a
    different answer would tell a stranger the address has an account."""
    _signup(client)
    answers = []
    for i in range(4):
        ratelimit.reset()     # four different clients
        answers.append(_forgot(client).json())
    jobs.run()

    assert len({str(a) for a in answers}) == 1
    assert len([m for m in mailer.sent if "#token=" in m["text"]]) == 3


def test_one_client_asking_over_and_over_is_told_to_wait(client, jobs):
    for i in range(5):
        assert _forgot(client, f"n{i}@example.com").status_code == 200

    res = _forgot(client, "n5@example.com")

    assert res.status_code == 429
    assert int(res.headers["Retry-After"]) >= 1


# ---------------------------------------------- no provider, said out loud

def test_production_with_no_mail_provider_answers_an_honest_503(
        client, jobs, monkeypatch):
    _signup(client)
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "")

    res = _forgot(client)

    assert res.status_code == 503
    body = res.json()
    assert body["code"] == "mail_not_configured"
    assert "isn't set up" in body["detail"]
    assert not jobs
    assert not mailer.sent


def test_off_production_the_link_is_printed_rather_than_sent(
        client, jobs, monkeypatch, capsys):
    """Development works with nothing configured: the console provider."""
    monkeypatch.setattr(config, "MAIL_PROVIDER", "")
    _signup(client)

    _forgot(client)
    jobs.run()

    assert "[mail:console] Subject: Reset your Thryft Shop password" in \
        capsys.readouterr().err


# ------------------------------------------------------------- the account

def test_deleting_the_account_deletes_its_links(client, jobs, dbmod):
    uid = _signup(client)["user"]["id"]
    _mailed_token(client, jobs)

    dbmod.delete_user(uid)

    from sqlalchemy import select
    from sqlalchemy.orm import Session

    with Session(dbmod._get_engine()) as s:
        assert s.execute(select(dbmod.PasswordReset)).scalars().all() == []


# ------------------------------------------------------- what the app offers

def test_health_says_whether_a_reset_can_be_mailed(client, monkeypatch):
    """The login screen offers "Forgot password?" only where it works. The
    flag is a capability; which settings are missing stays in the admin
    diagnostics."""
    assert client.get("/api/health").json()["account_recovery"] is True

    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "")
    body = client.get("/api/health").json()

    assert body["account_recovery"] is False
    assert not [k for k in body if "password" in k or "mail" in k]


def test_the_operator_is_told_what_mail_is_missing(client, monkeypatch):
    monkeypatch.setattr(config, "ADMIN_TOKEN", "s3cret")
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "sendgrid")
    monkeypatch.setattr(config, "MAIL_FROM", "")
    monkeypatch.setattr(config, "MAIL_API_KEY", "")

    body = client.get("/api/admin/diagnostics",
                      headers={"x-admin-token": "s3cret"}).json()

    assert body["mail_configured"] is False
    assert body["mail_provider"] == "sendgrid"
    assert body["mail_missing"][:2] == ["MAIL_FROM", "MAIL_API_KEY"]


def test_with_no_mail_the_answer_names_where_to_get_help(client, monkeypatch):
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "")
    monkeypatch.setattr(config, "SUPPORT_EMAIL", "help@example.com")

    detail = _forgot(client).json()["detail"]

    assert "Write to help@example.com" in detail


def test_a_database_known_to_be_down_is_said_out_loud(client, jobs, dbmod,
                                                       monkeypatch):
    monkeypatch.setattr(dbmod, "db_status",
                        lambda refresh=False: {"configured": True,
                                               "connected": False})

    res = _forgot(client)

    assert res.status_code == 503
    assert not jobs


@pytest.mark.parametrize("call", [
    lambda db: db.create_password_reset("u1", "0" * 64, 30),
    lambda db: db.password_reset_account("0" * 64),
    lambda db: db.reset_password("0" * 64, "hash"),
    lambda db: db.set_password("u1", "hash"),
])
def test_every_recovery_read_and_write_raises_when_storage_fails(
        dbmod, monkeypatch, call):
    """A link must never be mailed for a token that was not stored, and
    "password updated" has to be true when it says so: none of these may
    answer for a database it could not reach."""
    def unreachable():
        raise OSError("connection refused")
    monkeypatch.setattr(dbmod, "_get_engine", unreachable)

    with pytest.raises(StorageUnavailable):
        call(dbmod)
