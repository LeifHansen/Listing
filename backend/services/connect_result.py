"""The note a marketplace sign-in leaves for the app, and its redemption.

A connect the app starts now runs in the system browser (SFSafariViewController
on iOS, a Custom Tab on Android) instead of the app's own webview, so eBay's
and Etsy's pages never share a window with the native bridge. The marketplace
still returns to the server's own callback -- the RuName and the registered
redirect URIs do not change -- and the callback still finishes the exchange
and saves the connection before anything else happens. The trip back to the
app only has to tell the app how it went.

It does that with a link in the app's own URL scheme:

    <config.APP_URL_SCHEME>://connect?result=<a signed note>

The note holds the account it was made for, the marketplace, the outcome
("connected", "error" or "pending") and, for an error, the reason bucket the
web landing already uses (outcome_of reads it from that landing, so the app
and the website are told the same thing). Nothing else: no marketplace user
name, no token, no authorization code. The app redeems it at
POST /api/auth/connect-result with its own bearer token, and the server answers
only if the note is genuine, unexpired, unspent and made for that same account.
That is what makes a URL scheme safe to use here, although any other app on the
phone could register the same one: a note that reaches the wrong app is
useless without the signed-in app's token, and it tells the right app nothing
it could not read from /api/ebay/status.

Signed with a key derived from SECRET_KEY for this purpose alone, so a note can
never be mistaken for a session or a connect ticket (both signed with the bare
key), and neither of them for a note.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import hmac
import secrets
from typing import Optional
from urllib.parse import parse_qsl, urlencode, urlsplit

import jwt

from .. import config, db

# Long enough for a seller who has to tap "Return to Thryft Shop" themselves,
# or whose phone reclaimed the app while the browser was up and has to start
# it again; short enough that an old link in the browser's history is dead.
TTL_SECONDS = 300

PURPOSE = "connect-result"
STATUSES = ("connected", "error", "pending")

# The longest note this server mints is about 330 characters; anything much
# longer did not come from here and is refused before it is parsed.
MAX_LENGTH = 1024


class Refused(Exception):
    """Why a note cannot be redeemed: an HTTP status, a stable code the app
    branches on, and a sentence a seller can act on."""

    def __init__(self, status: int, code: str, detail: str):
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail


def _key() -> bytes:
    return hmac.new(config.SECRET_KEY.encode(), b"thryft-shop connect-result v1",
                    hashlib.sha256).digest()


def mint(user_id: str, marketplace: str, status: str, why: str = "",
         now: Optional[_dt.datetime] = None) -> str:
    """A signed note saying how `user_id`'s connect of `marketplace` ended."""
    if status not in STATUSES:
        raise ValueError(f"unknown connect status {status!r}")
    now = now or _dt.datetime.now(_dt.timezone.utc)
    payload = {
        "sub": user_id, "purpose": PURPOSE,
        "mkt": marketplace, "st": status, "why": why or "",
        # The id the redemption is recorded under: what makes the note
        # single-use, across a restart as well as within one process.
        "jti": secrets.token_urlsafe(16),
        "iat": now, "exp": now + _dt.timedelta(seconds=TTL_SECONDS),
    }
    return jwt.encode(payload, _key(), algorithm="HS256")


def read(result: str) -> dict:
    """The note's claims, or Refused. Checks the signature, the purpose and
    the clock; does not check who is asking or whether it was spent."""
    result = (result or "").strip()
    if not result or len(result) > MAX_LENGTH:
        raise Refused(400, "connect_result_invalid",
                      "That sign-in link isn't one this app can read. "
                      "Check your connection in Account settings.")
    try:
        claims = jwt.decode(result, _key(), algorithms=["HS256"],
                            options={"require": ["exp", "iat", "sub", "jti"]})
    except jwt.ExpiredSignatureError as exc:
        # PyJWT checks the signature before the clock, so this note is one
        # this server made: it is only old.
        raise Refused(410, "connect_result_expired",
                      "That sign-in finished a while ago. Check your "
                      "connection in Account settings.") from exc
    except jwt.InvalidTokenError as exc:
        raise Refused(400, "connect_result_invalid",
                      "That sign-in link isn't one this app can read. "
                      "Check your connection in Account settings.") from exc
    if (claims.get("purpose") != PURPOSE or claims.get("st") not in STATUSES
            or not claims.get("mkt")):
        raise Refused(400, "connect_result_invalid",
                      "That sign-in link isn't one this app can read. "
                      "Check your connection in Account settings.")
    return claims


def redeem(result: str, user_id: str) -> dict:
    """Spend a note for the signed-in account `user_id`.

    Returns {"marketplace", "status", "why"}. Raises Refused for a note that
    is garbled, forged, expired, made for another account or already spent,
    and db.StorageUnavailable when the spend could not be recorded -- a note
    that cannot be marked spent is not redeemed, so single use holds even
    while the database is away.

    A note made for another account is refused WITHOUT being spent and
    without saying how that connect went: the account it belongs to can
    still redeem it, and the account asking learns nothing about it.
    """
    claims = read(result)
    if claims["sub"] != user_id:
        raise Refused(409, "connect_result_other_account",
                      "That sign-in was started from a different Thryft Shop "
                      "account than the one signed in here, so nothing was "
                      "connected to this one.")
    expires = _dt.datetime.fromtimestamp(int(claims["exp"]), _dt.timezone.utc)
    if not db.spend_connect_result(str(claims["jti"]), expires):
        raise Refused(410, "connect_result_used",
                      "That sign-in was already read. Check your connection "
                      "in Account settings.")
    return {"marketplace": claims["mkt"], "status": claims["st"],
            "why": claims.get("why") or ""}


def link(result: Optional[str] = None) -> str:
    """The link back into the app: with a note when there is one, bare when
    the flow ended before anyone could be named (the app then just looks
    again at what is connected)."""
    base = f"{config.APP_URL_SCHEME}://connect"
    return f"{base}?{urlencode({'result': result})}" if result else base


def outcome_of(landing: str) -> tuple[str, str, str]:
    """(marketplace, status, why) from the web landing a connect ended on.

    The callbacks already spell every ending as the path the website lands
    on -- /?ebay=connected, /?ebay=error&why=expired, /?connected=etsy,
    /?connect_error=etsy&why=declined, /?connect_pending=etsy -- and the
    website's toasts are built from exactly those. Reading the app's note
    from the same path keeps one spelling of each outcome instead of two
    that could drift. ("", "", "") for a path that names no connect.
    """
    query = dict(parse_qsl(urlsplit(landing or "").query))
    ebay = query.get("ebay", "")
    if ebay == "connected":
        return "ebay", "connected", ""
    if ebay == "error":
        return "ebay", "error", query.get("why") or "unknown"
    if query.get("connected"):
        return query["connected"], "connected", ""
    if query.get("connect_pending"):
        return query["connect_pending"], "pending", ""
    if query.get("connect_error"):
        return query["connect_error"], "error", query.get("why") or "unknown"
    return "", "", ""


def error_landing(marketplace: str, why: str) -> str:
    """The web landing for a connect of `marketplace` that failed for `why`,
    in the spelling outcome_of reads back."""
    if marketplace == "ebay":
        return f"/?{urlencode({'ebay': 'error', 'why': why})}"
    return f"/?{urlencode({'connect_error': marketplace, 'why': why})}"
