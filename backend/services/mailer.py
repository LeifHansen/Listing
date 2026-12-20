"""Sending mail: an account's password-reset link and the notice that its
password changed. Nothing else in the app sends mail.

One function, `send`, behind whichever provider config.MAIL_PROVIDER names:

- sendgrid, resend, postmark: one HTTPS call each (10 seconds, no retry),
  with click and open tracking off where the API lets a message say so -- a
  rewritten link would carry the reset token through the provider's
  redirector;
- smtp: the standard library over STARTTLS (or TLS on port 465), so any
  vendor works without a new dependency;
- console: the development provider. The message is kept in `sent` and
  printed to stderr, NOT logged: the app's logger redacts links and
  addresses (redact.py) and copies warnings into error_events.

What is never written anywhere by this module: the recipient, the subject,
the body, the link. The exceptions it raises name the provider and an HTTP
status or an exception class and nothing else, because services/background.py
logs the text of whatever a background job raises.
"""
from __future__ import annotations

import collections
import smtplib
import ssl
import sys
from email.message import EmailMessage
from email.utils import formataddr
from typing import Callable, Optional

from .. import config, ratelimit

try:
    import httpx
except ImportError:  # pragma: no cover - the light-dependency CI job
    httpx = None


class MailUnavailable(RuntimeError):
    """No provider is configured, so nothing was sent."""


class MailFailed(RuntimeError):
    """The message was refused, here or by the provider. The text names the
    provider and a status only."""


# The console provider's outbox: what a development run (and the tests) would
# have sent. Bounded, so a long-running dev server does not grow it forever.
sent: collections.deque = collections.deque(maxlen=50)

TIMEOUT_SECONDS = 10.0
SENDER_NAME = "Thryft Shop"


def status() -> dict:
    """{"configured", "provider", "missing"} (see config.mail_status)."""
    return config.mail_status()


def _clean_header(value: str, what: str) -> str:
    if not isinstance(value, str) or any(ord(c) < 32 or ord(c) == 127
                                         for c in value):
        raise MailFailed(f"{what} refused")
    return value


def _check_recipient(to: str) -> str:
    """Defence in depth behind sign-up's own address rule: one address, no
    line breaks, nothing a header could split into more recipients."""
    to = _clean_header(to, "recipient")
    if (to.count("@") != 1 or len(to) > 254 or to != to.strip()
            or any(c in to for c in ',;<>"()[]\\ ')):
        raise MailFailed("recipient refused")
    return to


def _post(provider: str, url: str, headers: dict, body: dict,
          ok: tuple[int, ...]) -> None:
    if httpx is None:  # pragma: no cover - the light-dependency CI job
        raise MailFailed(f"{provider}: no HTTP client")
    try:
        res = httpx.post(url, headers=headers, json=body,
                         timeout=TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001 - reported as a class name only
        raise MailFailed(f"{provider}: {type(exc).__name__}") from None
    if res.status_code not in ok:
        raise MailFailed(f"{provider}: HTTP {res.status_code}")


def _sendgrid(to: str, subject: str, text: str, html: Optional[str]) -> None:
    body: dict = {
        "personalizations": [{"to": [{"email": to}]}],
        "from": {"email": config.MAIL_FROM, "name": SENDER_NAME},
        "subject": subject,
        "content": [{"type": "text/plain", "value": text}]
        + ([{"type": "text/html", "value": html}] if html else []),
        "tracking_settings": {
            "click_tracking": {"enable": False, "enable_text": False},
            "open_tracking": {"enable": False},
            "subscription_tracking": {"enable": False},
        },
    }
    if config.SUPPORT_EMAIL:
        body["reply_to"] = {"email": config.SUPPORT_EMAIL}
    _post("sendgrid", "https://api.sendgrid.com/v3/mail/send",
          {"Authorization": f"Bearer {config.MAIL_API_KEY}"}, body, (200, 202))


def _resend(to: str, subject: str, text: str, html: Optional[str]) -> None:
    # Resend's tracking is a per-domain setting, not a per-message one: the
    # owner turns it off on the sending domain (owner actions).
    body: dict = {"from": formataddr((SENDER_NAME, config.MAIL_FROM)),
                  "to": [to], "subject": subject, "text": text}
    if html:
        body["html"] = html
    if config.SUPPORT_EMAIL:
        body["reply_to"] = config.SUPPORT_EMAIL
    _post("resend", "https://api.resend.com/emails",
          {"Authorization": f"Bearer {config.MAIL_API_KEY}"}, body, (200, 201))


def _postmark(to: str, subject: str, text: str, html: Optional[str]) -> None:
    body: dict = {"From": formataddr((SENDER_NAME, config.MAIL_FROM)),
                  "To": to, "Subject": subject, "TextBody": text,
                  "TrackOpens": False, "TrackLinks": "None",
                  "MessageStream": "outbound"}
    if html:
        body["HtmlBody"] = html
    if config.SUPPORT_EMAIL:
        body["ReplyTo"] = config.SUPPORT_EMAIL
    _post("postmark", "https://api.postmarkapp.com/email",
          {"X-Postmark-Server-Token": config.MAIL_API_KEY,
           "Accept": "application/json"}, body, (200,))


def _message(to: str, subject: str, text: str,
             html: Optional[str]) -> EmailMessage:
    msg = EmailMessage()
    msg["From"] = formataddr((SENDER_NAME, config.MAIL_FROM or "no-reply@localhost"))
    msg["To"] = to
    msg["Subject"] = subject
    if config.SUPPORT_EMAIL:
        msg["Reply-To"] = config.SUPPORT_EMAIL
    msg.set_content(text)
    if html:
        msg.add_alternative(html, subtype="html")
    return msg


def _smtp(to: str, subject: str, text: str, html: Optional[str]) -> None:
    msg = _message(to, subject, text, html)
    context = ssl.create_default_context()
    try:
        if config.SMTP_PORT == 465:
            server = smtplib.SMTP_SSL(config.SMTP_HOST, config.SMTP_PORT,
                                      timeout=TIMEOUT_SECONDS, context=context)
        else:
            server = smtplib.SMTP(config.SMTP_HOST, config.SMTP_PORT,
                                  timeout=TIMEOUT_SECONDS)
        with server:
            if config.SMTP_PORT != 465:
                # Required, not opportunistic: the message carries a link
                # that signs into the account.
                server.starttls(context=context)
            if config.SMTP_USERNAME:
                server.login(config.SMTP_USERNAME, config.SMTP_PASSWORD)
            server.send_message(msg)
    except Exception as exc:  # noqa: BLE001 - reported as a class name only
        raise MailFailed(f"smtp: {type(exc).__name__}") from None


def _console(to: str, subject: str, text: str, html: Optional[str]) -> None:
    sent.append({"to": to, "subject": subject, "text": text, "html": html})
    print(f"[mail:console] To: {to}\n[mail:console] Subject: {subject}\n"
          f"{text}\n[mail:console] --- end ---", file=sys.stderr, flush=True)


PROVIDERS: dict[str, Callable[[str, str, str, Optional[str]], None]] = {
    "sendgrid": _sendgrid,
    "resend": _resend,
    "postmark": _postmark,
    "smtp": _smtp,
    "console": _console,
}


def send(to: str, subject: str, text: str, html: Optional[str] = None) -> None:
    """Send one message, or raise. MailUnavailable when no provider is
    configured; MailFailed when the recipient is refused, the app-wide
    ceiling is reached, or the provider says no."""
    state = status()
    if not state["configured"]:
        raise MailUnavailable("mail is not configured")
    _check_recipient(to)
    _clean_header(subject, "subject")
    if not ratelimit.check("mail:_all", max_attempts=config.MAIL_MAX_PER_WINDOW):
        raise MailFailed("mail: the app-wide ceiling for this window is reached")
    PROVIDERS[state["provider"]](to, subject, text, html)
