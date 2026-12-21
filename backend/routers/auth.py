"""Signing up, in and out, and getting back in: the session doors
(/api/auth).

The session itself — the token, the cookie, the password hash — is
backend/auth.py; these are the routes onto it. /api/auth/connect-ticket is
not here: it starts a marketplace connect flow, and stays in main.py with
the rest of that flow.
"""
from __future__ import annotations

import hashlib
import html
import re
import secrets
import time

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from .. import auth, config, db
from ..config import log
from ..services import mailer
from . import deps

router = APIRouter()


BAD_EMAIL = "Enter a valid email address."


def _signed_in(request: Request, response: Response, user: dict) -> dict:
    """Start a session for `user`: ONE token, in the cookie, and in the
    answer for a client that authenticates with it (auth.may_hold_token:
    an app shell, or a client with no Origin -- never a web page)."""
    token = auth.start_session(user)
    auth.set_session_cookie(response, user["id"],
                            secure=request.url.scheme == "https", token=token)
    body = {"user": auth.public_user(user)}
    if auth.may_hold_token(request):
        body["token"] = token
    return body


@router.post("/api/auth/signup")
def auth_signup(request: Request, response: Response, payload: dict) -> dict:
    """Make an account and sign it in.

    The address must be one mail can reach and the password one that does
    not fall to the first guesses (auth.normalize_email, password_problem).
    A taken address answers 409: sign-up confirms which addresses have
    accounts, accepted for launch (AU-08) and bounded by the limiter --
    closing it means sign-up by emailed link."""
    deps.rate_limit_auth(request, "signup")
    email = auth.normalize_email(payload.get("email"))
    if not email:
        raise HTTPException(400, BAD_EMAIL)
    password = payload.get("password")
    problem = auth.password_problem(password, email)
    if problem:
        raise HTTPException(400, problem)
    if not db.enabled():
        raise HTTPException(400, "Accounts require a database (set DATABASE_URL).")
    user = auth.signup(email, password)
    if user is db.EMAIL_TAKEN:
        raise HTTPException(409, "An account with that email already exists")
    if not user:
        raise HTTPException(
            503, "Account service is temporarily unavailable (database error). "
                 "Please try again shortly.")
    return _signed_in(request, response, user)


@router.post("/api/auth/login")
def auth_login(request: Request, response: Response, payload: dict) -> dict:
    deps.rate_limit_auth(request, "login")
    email = str(payload.get("email", "")).strip().lower()
    password = str(payload.get("password", ""))
    if not db.enabled():
        raise HTTPException(400, "Accounts require a database (set DATABASE_URL).")
    # A database that cannot be reached raises StorageUnavailable out of
    # auth.login, and the central handler answers 503. That used to be read
    # off the status CACHE here instead, which is refreshed every ten
    # seconds: for the gap after an outage began a right password was
    # "wrong", and for the gap after it ended a wrong one was "the database
    # is down". None from auth.login now means exactly refused.
    #
    # The per-client limit above is no ceiling for an attacker with a pool of
    # addresses, so the address typed gets its own, counting failures only.
    deps.refuse_if_account_resting("login", email)
    user = auth.login(email, password)
    if not user:
        deps.note_account_failure("login", email)
        raise HTTPException(401, "Invalid email or password")
    return _signed_in(request, response, user)


@router.post("/api/auth/logout")
def auth_logout(request: Request, response: Response) -> dict:
    """Sign out THIS session: on the server, not only in this browser.

    The token this request carries (cookie or Bearer) names its session, and
    the session is recorded as ended on the account's row
    (db.revoke_session), so the token -- and every renewed copy of it -- is
    refused from now on, wherever a copy of it is. Other devices stay
    signed in; /api/auth/logout-everywhere ends those too.

    Always answers {"ok": true} and clears the cookie. A record that could
    not be written is logged and the device is still signed out: nobody
    trying to leave is answered with an error. "Sign out everywhere" is the
    strict control."""
    claims = auth.presented_session(request)
    if claims and claims.get("sub"):
        try:
            db.revoke_session(str(claims["sub"]), auth.session_id(claims),
                              auth.logged_out_until(claims))
        except Exception as exc:  # noqa: BLE001 - the device still signs out
            log.warning("logout: the session's end was not recorded: %s",
                        _why(exc))
    auth.clear_session_cookie(response)
    return {"ok": True}


@router.post("/api/auth/logout-everywhere")
def auth_logout_everywhere(request: Request, response: Response) -> dict:
    """Cancel every session token this account has, including this one.

    Clearing the cookie ends nothing for anyone else holding a copy of the
    token: it is self-contained and good for 30 days. A shared or borrowed
    device, a browser profile left signed in, a token out of a backup or a
    log — all of them kept working, and the seller had no way to end it. This
    is that way.

    It raises rather than reporting a failure as success (db.revoke_sessions
    is strict). Telling someone their other sessions are gone when the write
    never landed is the worst outcome available: they stop looking, and
    whoever holds the token keeps it.
    """
    user = deps.signed_in_user(request)
    db.revoke_sessions(user["id"])
    # This browser too. Anything else would leave the seller looking at a
    # screen that says everything is signed out while it demonstrably is not.
    auth.clear_session_cookie(response)
    log.info("sessions revoked: user=%s", user["id"])
    return {"ok": True,
            "message": "Signed out everywhere. Sign in again to keep using "
                       "Thryft Shop on this device."}


@router.get("/api/auth/me")
def auth_me(request: Request, response: Response) -> dict:
    """Who is signed in, and a fresh token for a session in use.

    Every client asks this when it starts. When the token it presented is a
    week old (auth.renewed_token), the answer renews the session: a new
    cookie for a browser, `token` in the JSON for an app holding a Bearer
    token, which it stores in place of the old one. Same session, same
    sign-in time, capped at 180 days from the sign-in."""
    user = auth.current_user(request)
    if not user:
        return {"user": None}
    body = {"user": auth.public_user(user)}
    renewed = auth.renewed_token(request)
    if renewed:
        token, expires = renewed
        if getattr(request.state, "auth_via", "") == "cookie":
            auth.set_session_cookie(
                response, user["id"], secure=request.url.scheme == "https",
                token=token, max_age=max(1, expires - int(time.time())))
        else:
            body["token"] = token
    return body


# --- getting back in ----------------------------------------------------------
#
# Forgot: an address in, the same answer out whether or not it has an
# account, and everything that depends on the account (the lookup, the
# stored link, the mail) done after the answer, in the background. Reset: the
# link's token and a new password; the account's sessions all end and one
# starts here. Change: a signed-in seller, their current password and a new
# one.

# How many times one client may ask for a link per limiter window. The
# account's own cap is counted in the database (db.RESET_LINKS_PER_15_MINUTES).
FORGOT_PER_CLIENT = 5

MAIL_NOT_CONFIGURED = "Password reset by email isn't set up on this server yet."
DEAD_LINK = ("That reset link has expired or was already used. Request a "
             "new one.")
RECOVERY_DOWN = ("Account recovery is temporarily unavailable. Try again in "
                 "a few minutes.")
WRONG_CURRENT = "That password doesn't match. Try again."
SAME_AS_BEFORE = "Choose a password you haven't been using here."

# token_urlsafe(32) is 43 characters; anything far outside that, or outside
# its alphabet, was never issued and costs no database read.
_TOKEN_SHAPE = re.compile(r"[A-Za-z0-9_-]{32,128}")


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _why(exc: Exception) -> str:
    """What a failed background mail job may log: the mailer's and the
    database's own texts (a provider and a status; a generic sentence),
    else only the exception's class -- never an address or a link."""
    if isinstance(exc, (mailer.MailFailed, mailer.MailUnavailable,
                        db.StorageUnavailable)):
        return str(exc)
    return type(exc).__name__


def _help_line() -> str:
    if config.SUPPORT_EMAIL:
        return f"Need help? Write to {config.SUPPORT_EMAIL}."
    return "Need help? Reply to this email."


def _send_reset_link(email: str) -> None:
    """The account half of a forgot request, after the answer has gone.

    Nothing for an address with no account or a disabled one; nothing past
    the account's cap (create_password_reset says no). Otherwise a stored
    digest and one mail carrying the token."""
    try:
        user = db.get_user_by_email(email)
        if not user or user.get("disabled_at"):
            return
        token = secrets.token_urlsafe(32)
        minutes = config.PASSWORD_RESET_TTL_MINUTES
        if not db.create_password_reset(user["id"], _digest(token), minutes):
            log.info("password reset: no link sent for user=%s (the "
                     "account's cap for now is reached)", user["id"])
            return
        link = f"{config.public_app_origin()}/?reset=1#token={token}"
        address = user["email"]
        once = f"This link works once and expires in {minutes} minutes."
        ignore = ("If you didn't ask for this, ignore this email. Your "
                  "password has not changed.")
        mailer.send(
            address, "Reset your Thryft Shop password",
            "Someone asked to reset the password for the Thryft Shop "
            f"account {address}.\n\n"
            f"To choose a new password, open this link:\n{link}\n\n"
            f"{once}\n\n{ignore}\n\n{_help_line()}\n",
            "<p>Someone asked to reset the password for the Thryft Shop "
            f"account {html.escape(address)}.</p>"
            f'<p><a href="{html.escape(link, quote=True)}">Choose a new '
            "password</a></p>"
            f"<p>{once}</p><p>{html.escape(ignore)}</p>"
            f"<p>{html.escape(_help_line())}</p>")
        log.info("password reset: link sent for user=%s", user["id"])
    except Exception as exc:  # noqa: BLE001 - the answer has already gone
        log.warning("password reset: link not sent: %s", _why(exc))


def _send_changed_notice(email: str) -> None:
    """Tell the address its password changed: the one way an owner hears
    about a change they did not make. Skipped when mail is not set up."""
    if not mailer.status()["configured"]:
        return
    try:
        mailer.send(
            email, "Your Thryft Shop password was changed",
            "The password for your Thryft Shop account "
            f"{email} was just changed, and every other device signed in "
            "to it was signed out.\n\n"
            "If this was you, there's nothing more to do.\n\n"
            "If it wasn't you, reset your password now from the Log in "
            f"screen at {config.public_app_origin()} (choose \"Forgot "
            "password?\"), then let us know. " + _help_line() + "\n")
    except Exception as exc:  # noqa: BLE001 - the change itself is done
        log.warning("password changed notice not sent: %s", _why(exc))


@router.post("/api/auth/password/forgot")
def auth_password_forgot(request: Request, payload: dict) -> dict:
    """Ask for a reset link. Answers the same words, after the same work,
    whether or not the address has an account (see _send_reset_link)."""
    deps.rate_limit_auth(request, "password-forgot",
                         max_attempts=FORGOT_PER_CLIENT)
    email = auth.normalize_email(payload.get("email"))
    if not email:
        raise HTTPException(400, BAD_EMAIL)
    if not db.enabled():
        raise HTTPException(400, "Accounts require a database (set DATABASE_URL).")
    # A database known to be down is said out loud, from the status the app
    # already keeps (refreshed in the background, and the same for every
    # address), rather than by looking this address up here: the lookup is
    # the account's half and runs after the answer.
    if not db.db_status().get("connected"):
        raise HTTPException(503, RECOVERY_DOWN)
    if not mailer.status()["configured"]:
        # Said out loud rather than "we've emailed a link" over a link that
        # will never come. Depends on the server, never on the address.
        where = (f"Write to {config.SUPPORT_EMAIL}" if config.SUPPORT_EMAIL
                 else "Contact support")
        return JSONResponse(status_code=503, content={
            "code": "mail_not_configured",
            "detail": f"{MAIL_NOT_CONFIGURED} {where} and we'll help you get "
                      "back in."})
    deps.in_background(_send_reset_link, email, what="password reset link")
    minutes = config.PASSWORD_RESET_TTL_MINUTES
    return {"ok": True,
            "message": "If there's a Thryft Shop account for that address, "
                       "we've emailed a link to reset the password. It works "
                       f"once and expires in {minutes} minutes."}


@router.post("/api/auth/password/reset")
def auth_password_reset(request: Request, response: Response,
                        payload: dict) -> dict:
    """Use a link: set the new password, end every session the account had,
    and start one here.

    A link that was never sent, was used, has expired, or belongs to an
    account since disabled gets one answer. A new password that fails the
    sign-up rules is refused before anything is spent, so the link still
    works for a better one."""
    deps.rate_limit_auth(request, "password-reset")
    if not db.enabled():
        raise HTTPException(400, "Accounts require a database (set DATABASE_URL).")
    token = payload.get("token")
    if not isinstance(token, str) or not _TOKEN_SHAPE.fullmatch(token):
        raise HTTPException(400, DEAD_LINK)
    digest = _digest(token)
    account = db.password_reset_account(digest)
    if not account:
        raise HTTPException(400, DEAD_LINK)
    password = payload.get("password")
    problem = auth.password_problem(password, account["email"])
    if problem:
        raise HTTPException(400, problem)
    user = db.reset_password(digest, auth.hash_password(password))
    if not user:
        # Spent or expired between the two reads (a second tab, a double
        # tap): the guarded write decides, and nothing was changed.
        raise HTTPException(400, DEAD_LINK)
    # Whoever was guessing at the old password may have rested the login;
    # the owner just proved who they are, with a password the guesser
    # never tried.
    deps.forgive_account("login", user["email"])
    deps.in_background(_send_changed_notice, user["email"],
                       what="password changed notice")
    log.info("password reset: user=%s", user["id"])
    return {"ok": True,
            "message": "Password updated. You're signed in, and every other "
                       "device has been signed out.",
            **_signed_in(request, response, user)}


@router.post("/api/auth/password/change")
def auth_password_change(request: Request, response: Response,
                         payload: dict) -> dict:
    """A signed-in seller's new password, given the current one.

    A wrong current password is a 403, not a 401: a 401 means "the session
    is gone" to every client, and signing the seller out over a typo would
    close the form they are in. The account's other sessions end; this one
    continues under a fresh token (cookie, and `token` for a native app)."""
    user = deps.signed_in_user(request)
    deps.rate_limit_auth(request, "password-change")
    deps.refuse_if_account_resting("password-change", user["id"])
    current = payload.get("current_password")
    new = payload.get("new_password")
    stored = db.get_password_hash(user["id"])
    if not stored:
        raise HTTPException(503, "Couldn't check your password just now. Try "
                                 "again in a moment.")
    if not isinstance(current, str) or not auth.verify_password(current, stored):
        deps.note_account_failure("password-change", user["id"])
        raise HTTPException(403, WRONG_CURRENT)
    problem = auth.password_problem(new, user["email"])
    if problem:
        raise HTTPException(400, problem)
    if new == current:
        raise HTTPException(400, SAME_AS_BEFORE)
    stamp = db.set_password(user["id"], auth.hash_password(new))
    deps.in_background(_send_changed_notice, user["email"],
                       what="password changed notice")
    log.info("password changed: user=%s", user["id"])
    return {"ok": True,
            "message": "Password changed. Your other devices have been "
                       "signed out.",
            **_signed_in(request, response,
                         {**user, "sessions_valid_from": stamp})}
