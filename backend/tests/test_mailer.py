"""The mailer: one `send`, behind whichever provider is configured.

It carries a link that signs into an account, so three things matter more
than anything else here: it says honestly when it cannot send (production
with no provider is not "sent"), nothing it writes anywhere carries the
address or the link, and no provider is asked to rewrite links for click
tracking (a tracked link carries the reset token through the provider's
redirector). Every provider is driven here against a stand-in; nothing in
this file reaches the network.
"""
from __future__ import annotations

import importlib

import pytest

from backend import config, ratelimit
from backend.services import mailer

TO = "seller@example.com"


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    monkeypatch.setattr(config, "IS_PRODUCTION", False)
    for name, value in (("MAIL_PROVIDER", ""), ("MAIL_FROM", ""),
                        ("MAIL_API_KEY", ""), ("SMTP_HOST", ""),
                        ("SMTP_USERNAME", ""), ("SMTP_PASSWORD", ""),
                        ("SUPPORT_EMAIL", ""), ("SMTP_PORT", 587),
                        ("MAIL_MAX_PER_WINDOW", 200)):
        monkeypatch.setattr(config, name, value)
    monkeypatch.delenv("PUBLIC_APP_ORIGIN", raising=False)
    mailer.sent.clear()
    ratelimit.reset()
    yield
    mailer.sent.clear()
    ratelimit.reset()


def _provider(monkeypatch, name, **settings):
    monkeypatch.setattr(config, "MAIL_PROVIDER", name)
    monkeypatch.setattr(config, "MAIL_FROM", "no-reply@example.com")
    monkeypatch.setattr(config, "MAIL_API_KEY", "key-123")
    for key, value in settings.items():
        monkeypatch.setattr(config, key, value)


class _Posted:
    def __init__(self, status=202):
        self.status = status
        self.calls: list[dict] = []

    def __call__(self, url, headers=None, json=None, timeout=None):
        self.calls.append({"url": url, "headers": headers, "json": json,
                           "timeout": timeout})

        class _Res:
            status_code = self.status
        return _Res()


# ------------------------------------------------------------------- status

def test_off_production_an_unset_provider_is_the_console():
    state = mailer.status()
    assert state == {"configured": True, "provider": "console", "missing": []}


def test_in_production_an_unset_provider_is_not_configured(monkeypatch):
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    state = mailer.status()
    assert state["configured"] is False
    assert state["missing"] == ["MAIL_PROVIDER", "MAIL_FROM", "MAIL_API_KEY"]


def test_in_production_the_console_is_not_a_provider(monkeypatch):
    """A printed link reaches the server's log, not the seller."""
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    monkeypatch.setattr(config, "MAIL_PROVIDER", "console")
    assert mailer.status()["configured"] is False


@pytest.mark.parametrize("settings,missing", [
    ({"MAIL_PROVIDER": "sendgrid"}, ["MAIL_FROM", "MAIL_API_KEY"]),
    ({"MAIL_PROVIDER": "resend", "MAIL_FROM": "a@example.com"},
     ["MAIL_API_KEY"]),
    ({"MAIL_PROVIDER": "smtp", "MAIL_FROM": "a@example.com"}, ["SMTP_HOST"]),
    ({"MAIL_PROVIDER": "smtp", "MAIL_FROM": "a@example.com",
      "SMTP_HOST": "smtp.example.com", "SMTP_USERNAME": "u"},
     ["SMTP_PASSWORD"]),
    ({"MAIL_PROVIDER": "carrier-pigeon"}, ["MAIL_PROVIDER"]),
])
def test_what_is_missing_is_named(monkeypatch, settings, missing):
    for key, value in settings.items():
        monkeypatch.setattr(config, key, value)
    state = mailer.status()
    assert state["configured"] is False
    assert state["missing"] == missing


def test_in_production_links_must_open_an_https_origin(monkeypatch):
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    _provider(monkeypatch, "postmark")
    monkeypatch.setenv("PUBLIC_APP_ORIGIN", "http://app.example.com")
    assert mailer.status()["missing"] == ["PUBLIC_APP_ORIGIN"]

    monkeypatch.setenv("PUBLIC_APP_ORIGIN", "https://app.example.com/")
    assert mailer.status()["configured"] is True
    assert config.public_app_origin() == "https://app.example.com"


def test_unconfigured_mail_raises_rather_than_pretending(monkeypatch):
    monkeypatch.setattr(config, "IS_PRODUCTION", True)
    with pytest.raises(mailer.MailUnavailable):
        mailer.send(TO, "Subject", "Body")


# ------------------------------------------------------------------ console

def test_the_console_keeps_and_prints_the_message(capsys):
    mailer.send(TO, "Hello", "A body with a link")

    assert mailer.sent[-1] == {"to": TO, "subject": "Hello",
                               "text": "A body with a link", "html": None}
    assert "A body with a link" in capsys.readouterr().err


# ---------------------------------------------------------------- providers

def test_sendgrid_is_asked_not_to_track_clicks(monkeypatch):
    _provider(monkeypatch, "sendgrid", SUPPORT_EMAIL="help@example.com")
    posted = _Posted(202)
    monkeypatch.setattr(mailer.httpx, "post", posted)

    mailer.send(TO, "Subject", "Body https://app.example.com/#token=abc")

    (call,) = posted.calls
    assert call["url"] == "https://api.sendgrid.com/v3/mail/send"
    assert call["headers"]["Authorization"] == "Bearer key-123"
    body = call["json"]
    assert body["personalizations"] == [{"to": [{"email": TO}]}]
    assert body["from"]["email"] == "no-reply@example.com"
    assert body["reply_to"] == {"email": "help@example.com"}
    assert body["tracking_settings"]["click_tracking"] == \
        {"enable": False, "enable_text": False}
    assert body["tracking_settings"]["open_tracking"] == {"enable": False}
    assert call["timeout"] == mailer.TIMEOUT_SECONDS


def test_resend_sends_one_message(monkeypatch):
    _provider(monkeypatch, "resend")
    posted = _Posted(200)
    monkeypatch.setattr(mailer.httpx, "post", posted)

    mailer.send(TO, "Subject", "Body")

    (call,) = posted.calls
    assert call["url"] == "https://api.resend.com/emails"
    assert call["json"]["to"] == [TO]
    assert call["json"]["from"] == "Thryft Shop <no-reply@example.com>"


def test_postmark_is_asked_not_to_track(monkeypatch):
    _provider(monkeypatch, "postmark")
    posted = _Posted(200)
    monkeypatch.setattr(mailer.httpx, "post", posted)

    mailer.send(TO, "Subject", "Body")

    (call,) = posted.calls
    assert call["headers"]["X-Postmark-Server-Token"] == "key-123"
    assert call["json"]["TrackLinks"] == "None"
    assert call["json"]["TrackOpens"] is False


@pytest.mark.parametrize("provider", ["sendgrid", "resend", "postmark"])
def test_a_refusal_names_the_provider_and_status_only(monkeypatch, provider):
    """services/background.py logs whatever a job raises. The exception
    text is therefore a log line, and must not carry the address."""
    _provider(monkeypatch, provider)
    monkeypatch.setattr(mailer.httpx, "post", _Posted(401))

    with pytest.raises(mailer.MailFailed) as err:
        mailer.send(TO, "Subject", "Body")

    assert str(err.value) == f"{provider}: HTTP 401"


def test_a_connection_failure_names_only_its_class(monkeypatch):
    _provider(monkeypatch, "sendgrid")

    def boom(*a, **k):
        raise ConnectionError(f"could not reach the provider for {TO}")
    monkeypatch.setattr(mailer.httpx, "post", boom)

    with pytest.raises(mailer.MailFailed) as err:
        mailer.send(TO, "Subject", "Body")
    assert str(err.value) == "sendgrid: ConnectionError"
    assert TO not in str(err.value)


class _Smtp:
    instances: list = []

    def __init__(self, host, port, timeout=None, context=None):
        self.host, self.port, self.timeout = host, port, timeout
        self.steps: list = []
        _Smtp.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def starttls(self, context=None):
        self.steps.append("starttls")

    def login(self, user, password):
        self.steps.append(("login", user))

    def send_message(self, msg):
        self.steps.append(("send", msg["To"], msg["Subject"]))


def test_smtp_requires_starttls_before_anything_is_sent(monkeypatch):
    _Smtp.instances = []
    _provider(monkeypatch, "smtp", SMTP_HOST="smtp.example.com",
              SMTP_USERNAME="u", SMTP_PASSWORD="p")
    monkeypatch.setattr(mailer.smtplib, "SMTP", _Smtp)

    mailer.send(TO, "Subject", "Body")

    (server,) = _Smtp.instances
    assert (server.host, server.port) == ("smtp.example.com", 587)
    assert server.steps == ["starttls", ("login", "u"),
                            ("send", TO, "Subject")]


def test_smtp_on_465_is_tls_from_the_start(monkeypatch):
    _Smtp.instances = []
    _provider(monkeypatch, "smtp", SMTP_HOST="smtp.example.com",
              SMTP_PORT=465)
    monkeypatch.setattr(mailer.smtplib, "SMTP_SSL", _Smtp)

    mailer.send(TO, "Subject", "Body")

    (server,) = _Smtp.instances
    assert server.steps == [("send", TO, "Subject")]


# ------------------------------------------------------------- what it sends

@pytest.mark.parametrize("to", [
    "seller@example.com\r\nBcc: someone@example.org",
    "seller@example.com, someone@example.org",
    "Seller <seller@example.com>",
    "no-at-sign",
    "two@@example.com",
    "",
])
def test_one_plain_address_or_nothing(to):
    with pytest.raises(mailer.MailFailed):
        mailer.send(to, "Subject", "Body")
    assert not mailer.sent


def test_a_subject_cannot_carry_a_header(monkeypatch):
    with pytest.raises(mailer.MailFailed):
        mailer.send(TO, "Subject\r\nBcc: someone@example.org", "Body")
    assert not mailer.sent


def test_the_whole_app_has_a_ceiling_per_window(monkeypatch):
    """A spray of reset requests across many real accounts must not spend
    the provider's quota or its reputation."""
    monkeypatch.setattr(config, "MAIL_MAX_PER_WINDOW", 2)
    mailer.send(TO, "1", "Body")
    mailer.send(TO, "2", "Body")

    with pytest.raises(mailer.MailFailed):
        mailer.send(TO, "3", "Body")
    assert [m["subject"] for m in mailer.sent] == ["1", "2"]


# --------------------------------------------------------- the environment

MAIL_ENV = ("MAIL_PROVIDER", "MAIL_FROM", "MAIL_API_KEY", "SMTP_HOST",
            "SMTP_PORT", "SMTP_USERNAME", "SMTP_PASSWORD", "SUPPORT_EMAIL",
            "MAIL_MAX_PER_WINDOW", "PASSWORD_RESET_TTL_MINUTES",
            "PUBLIC_APP_ORIGIN", "FLY_APP_NAME", "APP_ENV")


@pytest.fixture()
def mail_env(fresh_config, monkeypatch):
    """fresh_config, with the mail settings scrubbed on the way out as well:
    its own teardown reload runs before monkeypatch restores the
    environment, and would otherwise bake these into the module."""
    for name in MAIL_ENV:
        monkeypatch.delenv(name, raising=False)
    yield fresh_config
    for name in MAIL_ENV:
        monkeypatch.delenv(name, raising=False)
    importlib.reload(config)


def test_the_settings_are_read_from_the_environment(mail_env):
    cfg = mail_env(MAIL_PROVIDER=" SendGrid ", MAIL_FROM="a@example.com",
                   MAIL_API_KEY="k", SMTP_PORT="not-a-number",
                   PASSWORD_RESET_TTL_MINUTES="100000",
                   MAIL_MAX_PER_WINDOW="0")
    assert cfg.MAIL_PROVIDER == "sendgrid"
    assert cfg.SMTP_PORT == 587, "a typo costs the default, never the boot"
    assert cfg.PASSWORD_RESET_TTL_MINUTES == 120, "a link never lives a day"
    assert cfg.MAIL_MAX_PER_WINDOW == 1
    assert cfg.mail_status()["configured"] is True


def test_production_without_mail_is_a_config_warning_without_the_word(
        mail_env):
    """config_warnings reaches the admin diagnostics; the public surface
    tests forbid one word on the health route, and this text keeps clear of
    it too."""
    cfg = mail_env(FLY_APP_NAME="thryft-test")
    lines = [w for w in cfg.config_warnings() if w.startswith("Mail")]
    assert lines and "MAIL_PROVIDER" in lines[0]
    assert all("password" not in w.lower() for w in cfg.config_warnings())
