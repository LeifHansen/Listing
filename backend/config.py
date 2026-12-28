"""Central configuration loaded from environment variables / .env file."""
from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Optional

from dotenv import load_dotenv

# No dependencies and no import-time work of its own, so importing it here
# cannot cycle back through this module. See redact.py's docstring.
from .redact import RedactingFormatter

load_dotenv()

# --- Logging ---------------------------------------------------------------
# One app-wide logger ("thryft") with a consistent format, independent of
# uvicorn's config so our lines are easy to grep in the Fly logs. Level via
# LOG_LEVEL (default INFO).
#
# The formatter redacts. It sits on the HANDLER, so it also covers lines from
# the sub-loggers (thryft.promotions, thryft.metrics) that propagate up here,
# and it scrubs the interpolated result — which is the only thing that works,
# because in `log.warning("...: %s", exc)` the secret is in the args, not the
# format string. See redact.py for why this is a formatter and not a filter.
log = logging.getLogger("thryft")
if not log.handlers:
    _handler = logging.StreamHandler(sys.stdout)
    _handler.setFormatter(
        RedactingFormatter("%(asctime)s %(levelname)s thryft: %(message)s"))
    log.addHandler(_handler)
    log.setLevel(os.getenv("LOG_LEVEL", "INFO").upper())
    log.propagate = False

# --- Error capture ---------------------------------------------------------
# Whether failures are recorded to the error_events table for the Errors tab
# and the daily triage job. Off turns the capture handler into a no-op and
# leaves stdout logging exactly as it was; the app is otherwise unaffected.
ERROR_CAPTURE_ENABLED = os.getenv(
    "ERROR_CAPTURE_ENABLED", "1").strip().lower() not in ("0", "false", "no", "off")
# How long a recorded error is kept. Rows are aggregated per fingerprint, so
# this bounds the number of DISTINCT failures retained, not the traffic —
# pruning runs from the reclaim daemon that already sweeps the volume.
ERROR_TTL_DAYS = int(os.getenv("ERROR_TTL_DAYS", "30") or 30)
# Browser error reports accepted per client per rate-limit window. Generous
# enough for a genuinely broken page, low enough that the unauthenticated
# ingest route cannot be used to fill the table.
CLIENT_ERROR_MAX_PER_WINDOW = int(
    os.getenv("CLIENT_ERROR_MAX_PER_WINDOW", "20") or 20)
# The daily triage job's own door onto the error report. Deliberately NOT
# ADMIN_TOKEN: that one also opens /api/admin/diagnostics, whose payload names
# the Neon host, the database role and the R2 account in raw exception text.
# A robot that only needs to read which bugs are open should not hold a
# credential to that. Unset means CLOSED, like ADMIN_TOKEN.
ERROR_FEED_TOKEN = os.getenv("ERROR_FEED_TOKEN", "").strip()

# --- Paths -----------------------------------------------------------------
# DATA_DIR can be pointed at a mounted volume (e.g. on Fly.io) so uploaded and
# generated files survive restarts; defaults to ./data for local runs.
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("DATA_DIR", str(ROOT_DIR / "data")))
SESSIONS_DIR = DATA_DIR / "sessions"
EXPORTS_DIR = DATA_DIR / "exports"

for _d in (DATA_DIR, SESSIONS_DIR, EXPORTS_DIR):
    _d.mkdir(parents=True, exist_ok=True)

# --- Where this is running ---------------------------------------------------
# Fly sets FLY_APP_NAME on every machine it runs, and nothing else here does.
# ON_FLY is what lets the code believe what only Fly's edge can say -- the
# Fly-Client-IP header every per-address limit keys on (routers/deps.py
# client_ip); anywhere else that header is whatever the caller typed.
# IS_PRODUCTION turns a missing production setting (a mail provider, say)
# from a development convenience into an honest refusal; APP_ENV=production
# says the same for a production run somewhere other than Fly.
ON_FLY = bool(os.getenv("FLY_APP_NAME", "").strip())
APP_ENV = os.getenv("APP_ENV", "").strip().lower()
IS_PRODUCTION = ON_FLY or APP_ENV == "production"

# --- Database (Neon / any Postgres, optional) ------------------------------
# Neon gives a URL like postgresql://user:pass@host/db?sslmode=require


def _env(*names: str) -> str:
    """First real value among the named env vars, in order.

    Placeholder values like '<your production App ID>' (a recurring
    copy-the-template-literally mistake in this app's Fly secrets) are
    treated as unset so features degrade cleanly instead of sending
    garbage to eBay/Postgres.
    """
    for name in names:
        value = os.getenv(name, "").strip()
        if value and "<" not in value:
            return value
    return ""


# --- "you set something, just not this" ------------------------------------
# Fly secrets are typed by hand, and a name that is NEARLY right is invisible:
# the app reports the canonical name as missing while the operator is looking
# at a dashboard showing a secret they are certain they set.
#
# Production was in exactly that state once. STRIPE_API_SECRET_KEY and
# STRIPE_API_KEY were both deployed while the code read STRIPE_SECRET_KEY, so
# /api/health reported `tokens_missing: ["STRIPE_SECRET_KEY"]` -- accurate,
# and useless, because the answer looked like "add a Stripe key" when the
# real answer was "rename the one already there". STRIPE_SECRET_KEY now
# accepts STRIPE_API_SECRET_KEY as an alias (below, beside the definition);
# the near-miss list here is for the names that are still NOT read.
#
# This deliberately does NOT alias the near-miss name into use. Adopting it
# would take money-handling configuration from a variable whose contents this
# app never agreed on -- a publishable key sitting in a "secret key" slot would
# read as configured and fail at checkout. Naming what it found and leaving the
# rename to a human is the honest half of the fix.
_NAME_FILLER = frozenset({"API"})


def _name_words(name: str) -> frozenset:
    """A variable name reduced to the words that carry meaning, so that names
    differing only by filler or word order compare equal."""
    return frozenset(w for w in name.upper().split("_") if w and w not in _NAME_FILLER)


def near_miss_env(name: str) -> list[str]:
    """Env vars that ARE set and whose names differ from `name` only by filler
    words or word order. Empty when `name` itself has a value -- there is
    nothing to warn about once the canonical name works."""
    if os.getenv(name, "").strip():
        return []
    want = _name_words(name)
    return sorted(other for other, value in os.environ.items()
                  if other != name and value.strip() and _name_words(other) == want)


def _flag_set_but_false(name: str) -> str:
    """The raw value of an on/off env var that is set to something this app
    does not read as on. '' when it is unset (nothing to explain) or genuinely
    on. TOKENS_ENABLED is deployed in production and still reads as off, which
    `tokens_missing()` can only report as "TOKENS_ENABLED" -- indistinguishable
    from never having set it."""
    raw = os.getenv(name, "").strip()
    if not raw or raw.lower() in ("1", "true", "yes", "on"):
        return ""
    return raw


def _clean_db_url(value: str) -> str:
    """Placeholder-proof like _env, plus require a plausible URL scheme."""
    value = (value or "").strip()
    if not value or "<" in value or not value.startswith(("postgres", "sqlite")):
        return ""
    return value


DATABASE_URL = (_clean_db_url(os.getenv("DATABASE_URL", ""))
                or _clean_db_url(os.getenv("NEON_PRODUCTION_DATABASE_URL", "")))

# --- Auth ------------------------------------------------------------------
# Used to sign session JWTs and the eBay OAuth state. A stable value is
# required so cookies and in-flight OAuth flows survive restarts and work
# across multiple machines. Prefer the env var; otherwise persist a generated
# key under DATA_DIR (a Fly volume) so it stays stable across restarts instead
# of logging every user out and breaking the connect→callback round trip.
def _load_secret_key() -> str:
    env = os.getenv("SECRET_KEY", "").strip()
    if env:
        return env
    key_file = DATA_DIR / ".secret_key"
    try:
        if key_file.is_file():
            saved = key_file.read_text().strip()
            if saved:
                return saved
        generated = os.urandom(32).hex()
        key_file.write_text(generated)
        key_file.chmod(0o600)
        log.warning("SECRET_KEY not set; generated and persisted one at %s. "
                    "Set SECRET_KEY in the environment for a stable value.", key_file)
        return generated
    except OSError:
        # DATA_DIR not writable — fall back to an ephemeral key (sessions won't
        # survive a restart, but the app still runs).
        log.warning("SECRET_KEY not set and %s not writable; using an "
                    "ephemeral key (users will be logged out on restart).", key_file)
        return os.urandom(32).hex()


SECRET_KEY = _load_secret_key()

# Encrypts the marketplace refresh tokens held in the database (see
# backend/crypto.py). A Fernet key -- generate one with:
#   python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
# Left unset, a key is derived from SECRET_KEY, so a self-hosted or local
# deployment is protected with no extra configuration. Set it explicitly if
# SECRET_KEY might ever be rotated: rotating the key a token was written under
# makes that token unreadable, and the seller has to reconnect.
TOKEN_ENCRYPTION_KEY = os.getenv("TOKEN_ENCRYPTION_KEY", "").strip()

# --- Object storage (Cloudflare R2 / any S3, optional) ---------------------
# Store optimized images in R2 so they survive restarts and are reliably
# fetchable by eBay. Only the three credentials are required: the bucket
# defaults to the canonical name (auto-created on first use), and without a
# public base URL images are served via short-lived presigned URLs instead.
# Requiring all five keys is exactly how R2 sat dormant in production for a
# week while the volume filled — the operator had added the credentials and
# reasonably expected that to be enough.
R2_ACCOUNT_ID = _env("R2_ACCOUNT_ID")
R2_ACCESS_KEY_ID = _env("R2_ACCESS_KEY_ID")
R2_SECRET_ACCESS_KEY = _env("R2_SECRET_ACCESS_KEY")
R2_BUCKET = _env("R2_BUCKET") or "thryft-images"
# The bucket's public base URL (r2.dev URL or a custom domain), no trailing /.
# Optional: set it to serve photos straight from Cloudflare; unset means the
# app hands out presigned GETs when a local copy is gone.
R2_PUBLIC_BASE_URL = _env("R2_PUBLIC_BASE_URL").rstrip("/")


def r2_missing() -> list[str]:
    """R2 env vars still needed before object storage can run ([] = ready)."""
    required = {
        "R2_ACCOUNT_ID": R2_ACCOUNT_ID,
        "R2_ACCESS_KEY_ID": R2_ACCESS_KEY_ID,
        "R2_SECRET_ACCESS_KEY": R2_SECRET_ACCESS_KEY,
    }
    return [name for name, value in required.items() if not value]


def r2_configured() -> bool:
    return not r2_missing()


def r2_public_urls() -> bool:
    """Serve photos from the bucket's own public URL (vs presigned GETs)."""
    return bool(R2_PUBLIC_BASE_URL)

# --- Native app shell -------------------------------------------------------
# The origin the bundled Capacitor app's pages live on. iOS uses
# capacitor://localhost; Android uses https://localhost (override there).
# Used for CORS and to send OAuth flows back into the app when they finish.
NATIVE_APP_ORIGIN = os.getenv("NATIVE_APP_ORIGIN", "capacitor://localhost").strip().rstrip("/")


# --- The app shell: its way back in, and what it may sell (package oauth) ---
#
# A marketplace sign-in started from the iOS or Android app runs in the
# system browser (SFSafariViewController / a Custom Tab), not in the app's own
# webview, so the eBay or Etsy page never shares a window with the native
# bridge. The flow comes back to the app through a link in the app's own URL
# scheme: <APP_URL_SCHEME>://connect?result=... . The builds register that
# scheme (frontend/scripts/native-prepare.mjs writes it into Info.plist and
# the Android manifest), so the two must name the same one; change it here and
# every installed build's return trip stops working. One scheme serves both
# platforms, which is what NATIVE_APP_ORIGIN could never do (an iOS origin is
# meaningless to Android and the other way round).
_DEFAULT_APP_URL_SCHEME = "com.thryftshop.app"


def _url_scheme(raw: str) -> str:
    """A URL scheme as RFC 3986 spells one, or the default. A typo here would
    otherwise be written into every return link the server hands out."""
    value = (raw or "").strip().lower().rstrip(":/")
    allowed = set("abcdefghijklmnopqrstuvwxyz0123456789+.-")
    if (value and value.isascii() and value[0].isalpha()
            and all(c in allowed for c in value)):
        return value
    if value:
        log.warning("APP_URL_SCHEME=%r is not a URL scheme; using %s",
                    raw, _DEFAULT_APP_URL_SCHEME)
    return _DEFAULT_APP_URL_SCHEME


APP_URL_SCHEME = _url_scheme(os.getenv("APP_URL_SCHEME", ""))

# The origins the bundled app's pages live on, and which store build each one
# is: Capacitor serves iOS from capacitor://localhost and Android from
# https://localhost (http://localhost on builds older than Capacitor 6). The
# same list CORS admits. A configured NATIVE_APP_ORIGIN that is none of these
# is still the app, of a platform nobody can name, and is treated as such.
_APP_SHELL_PLATFORMS = {
    "capacitor://localhost": "ios",
    "https://localhost": "android",
    "http://localhost": "android",
}

# Which store builds may be offered token packs at all. Empty by default, and
# that default is the point: a request from the app shell is answered as if
# billing could not sell -- no packs, no checkout, no invitation to buy --
# whatever TOKENS_ENABLED and STRIPE_SECRET_KEY say. Switching billing on can
# then meter AI in an approved binary, but never put a price in front of an
# App Store or Play reviewer. A build that is meant to sell needs this AND a
# binary built for it (THRYFT_NATIVE_PURCHASES in native-prepare.mjs).
# Comma-separated platforms: "ios", "android". The web is never affected.
NATIVE_TOKEN_SALES = frozenset(
    p.strip().lower() for p in os.getenv("NATIVE_TOKEN_SALES", "").split(",")
    if p.strip().lower() in ("ios", "android"))


def app_shell_platform(origin: str) -> str:
    """"ios" or "android" when `origin` is the bundled app's, "app" for the
    configured app origin of a platform nobody can name, "" for anything else
    (the website, a script, a request that sent no Origin)."""
    origin = (origin or "").strip().rstrip("/").lower()
    if not origin:
        return ""
    if origin in _APP_SHELL_PLATFORMS:
        return _APP_SHELL_PLATFORMS[origin]
    return "app" if origin == NATIVE_APP_ORIGIN.lower() else ""


def app_shell_may_buy(origin: str) -> bool:
    """May a request from `origin` be offered something to buy? Always yes for
    the website; for the app shell only when its platform is in
    NATIVE_TOKEN_SALES. An app origin whose platform cannot be named is never
    sold to: the switch has to say which store it is talking about."""
    platform = app_shell_platform(origin)
    return not platform or platform in NATIVE_TOKEN_SALES


# May one eBay store be connected to more than one Thryft Shop login? The
# owner's decision (CO-02 in the consistency audit): a seller who signs up
# twice, once with Apple and once with email, can connect the same store to
# both without meaning to, and both logins then sync it. Off, the default,
# keeps today's behaviour: the second connect is allowed. On, a connect whose
# eBay account (by eBay's immutable user id) is already connected to another
# login is turned away at the callback with nothing saved
# (/?ebay=error&why=store_taken). A connect whose identity eBay will not tell
# us cannot be compared, and goes ahead as before.
EBAY_ONE_LOGIN_PER_STORE = os.getenv(
    "EBAY_ONE_LOGIN_PER_STORE", "").strip().lower() in ("1", "true", "yes", "on")

# --- end of package oauth's block --------------------------------------------


# --- The hostnames this app answers on -------------------------------------
# The app is reachable on more than one origin (app.thryftshop.com and its
# listing-*.fly.dev host). That is invisible to almost everything -- URLs are
# built from the incoming request -- with one exception: an OAuth flow.
#
# A marketplace sends the seller back to the ONE callback URL registered
# against the credential (eBay resolves a RuName to a single accepted URL;
# Etsy and Depop match redirect_uri exactly). The CSRF nonce cookie set when
# the flow starts is host-only, so a connect begun on one origin and returned
# to another arrives with no cookie and is rejected as "expired" -- on a
# hostname where the seller's session cookie does not exist either, so they
# also look logged out.
#
# OAUTH_ORIGIN names the origin those callback URLs point at. When a connect
# starts anywhere else, it is bounced there first (carrying a 60-second ticket,
# since the session cookie cannot cross) and the seller is returned to the
# origin they started on when the flow ends. Leave it unset and none of that
# happens -- the single-origin behaviour every self-hoster and local dev has.
OAUTH_ORIGIN = os.getenv("OAUTH_ORIGIN", "").strip().rstrip("/")

# Every origin this app is served on. The ONLY values a connect flow will send
# a seller back to, which is what keeps the return trip from becoming an open
# redirect: the Host header is client-controlled (Fly forwards what it is
# given), so neither the origin a connect arrives on nor the one asked for in
# the bounce is trusted unless it is named here.
APP_ORIGINS = tuple(
    o.strip().rstrip("/")
    for o in os.getenv("APP_ORIGINS", "").split(",")
    if o.strip()
)


def oauth_return_ok(origin: str) -> bool:
    """Is `origin` one this app is served on, and safe to return a flow to?"""
    return bool(origin) and origin in APP_ORIGINS


# --- Mail --------------------------------------------------------------------
# The app sends two kinds of mail, both about an account's sign-in: the
# password-reset link and the notice that the password changed (routers/auth.py
# through services/mailer.py). MAIL_PROVIDER picks who delivers them:
# sendgrid, resend or postmark (MAIL_API_KEY), smtp (SMTP_*), or console,
# which prints the message instead of sending it. Off production an unset
# provider means console, so a local run can reset a password with nothing
# configured; in production an unset one means the reset request answers an
# honest 503 and sends nothing (mail_status below says what is missing).
MAIL_PROVIDERS = ("sendgrid", "resend", "postmark", "smtp", "console")
MAIL_PROVIDER = os.getenv("MAIL_PROVIDER", "").strip().lower()
MAIL_FROM = os.getenv("MAIL_FROM", "").strip()
MAIL_API_KEY = os.getenv("MAIL_API_KEY", "").strip()
SMTP_HOST = os.getenv("SMTP_HOST", "").strip()
SMTP_USERNAME = os.getenv("SMTP_USERNAME", "").strip()
SMTP_PASSWORD = os.getenv("SMTP_PASSWORD", "").strip()
# Where a reply to the mail goes, and the address its footer and the "not
# set up yet" answer point to. Must be a mailbox somebody reads.
SUPPORT_EMAIL = os.getenv("SUPPORT_EMAIL", "").strip()


def _mail_int(name: str, default: int, low: int, high: int) -> int:
    """A whole number from the environment, clamped; a typo costs the
    default, never the boot."""
    try:
        value = int(os.getenv(name, "") or default)
    except ValueError:
        return default
    return min(high, max(low, value))


SMTP_PORT = _mail_int("SMTP_PORT", 587, 1, 65535)
# A ceiling on all mail the app sends in one 15-minute window, so a spray of
# reset requests cannot spend the provider's quota (or its reputation).
MAIL_MAX_PER_WINDOW = _mail_int("MAIL_MAX_PER_WINDOW", 200, 1, 100000)
# How long a reset link works. 30 minutes; clamped so a typo can neither make
# links useless nor make them live for a day.
PASSWORD_RESET_TTL_MINUTES = _mail_int("PASSWORD_RESET_TTL_MINUTES", 30, 10, 120)


def public_app_origin() -> str:
    """The origin a mailed link opens: PUBLIC_APP_ORIGIN, else the first of
    APP_ORIGINS (production's is https://app.thryftshop.com), else the Vite
    dev server. Configuration only, never the request: the Host header is
    whatever the caller sent, and a reset link pointing at their host would
    hand them the token."""
    explicit = os.getenv("PUBLIC_APP_ORIGIN", "").strip().rstrip("/")
    if explicit:
        return explicit
    if APP_ORIGINS:
        return APP_ORIGINS[0]
    return "http://localhost:5173"


def mail_status() -> dict:
    """{"configured", "provider", "missing"}: can the app send mail, through
    whom, and which settings stand in the way. Read at call time."""
    provider = MAIL_PROVIDER or ("" if IS_PRODUCTION else "console")
    missing: list[str] = []
    if not provider:
        missing = ["MAIL_PROVIDER", "MAIL_FROM", "MAIL_API_KEY"]
    elif provider not in MAIL_PROVIDERS:
        missing = ["MAIL_PROVIDER"]
    elif provider == "console":
        if IS_PRODUCTION:
            # A printed link reaches the server's log, not the seller.
            missing = ["MAIL_PROVIDER"]
    else:
        if not MAIL_FROM:
            missing.append("MAIL_FROM")
        if provider == "smtp":
            if not SMTP_HOST:
                missing.append("SMTP_HOST")
            if SMTP_USERNAME and not SMTP_PASSWORD:
                missing.append("SMTP_PASSWORD")
        elif not MAIL_API_KEY:
            missing.append("MAIL_API_KEY")
        if IS_PRODUCTION and not public_app_origin().startswith("https://"):
            missing.append("PUBLIC_APP_ORIGIN")
    return {"configured": not missing, "provider": provider,
            "missing": missing}

# --- Anthropic / Claude ----------------------------------------------------
ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY", "").strip()
VISION_MODEL = os.getenv("VISION_MODEL", "claude-opus-4-8").strip()
CONTENT_MODEL = os.getenv("CONTENT_MODEL", "claude-opus-4-8").strip()

# --- Google / Gemini -------------------------------------------------------
# The other vision backend the identifier can run on. The photos go to Gemini
# exactly as they go to Claude; what Gemini adds is GROUNDING — the pricing
# lookup runs against live Google Search results instead of the model's
# memory, which is the half a photo can never supply. Aliased generously
# because Google's own docs and console hand out the same secret under three
# different names.
GOOGLE_API_KEY = _env("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_AI_API_KEY")
# A ROLLING ALIAS by default, not a pinned version. Google retires Gemini
# model ids on its own schedule, and a pinned default is a name that is right
# on the day it is written and a 404 on every draft some months later. The
# alias follows the current build; services/google_ai falls back to whatever
# the key can actually call if even this stops resolving. Pin a specific id
# here when a deployment wants one and will keep it current.
GOOGLE_VISION_MODEL = os.getenv("GOOGLE_VISION_MODEL", "gemini-pro-latest").strip()
# Gemini 2.5 thinks before it answers, and the thinking is billed out of the
# output budget. -1 leaves it to the model (its own dynamic budget); 0 turns
# it off where the model allows that; a positive number caps it in tokens.
GOOGLE_THINKING_BUDGET = os.getenv("GOOGLE_THINKING_BUDGET", "-1").strip()

# Which backend drafts a listing and prices it. "auto" (the default) reads as
# Google when a Google key is set and Anthropic otherwise: a deployment that
# adds the key switches over without a second setting, and one that never
# adds it is untouched. "google" / "anthropic" pin it either way — a pin to a
# backend with no key still falls back rather than taking the app down, and
# says so in config_warnings().
IDENTIFY_PROVIDER = (
    os.getenv("IDENTIFY_PROVIDER", "auto").strip().lower() or "auto")

# --- Monetization: AI tokens + Stripe --------------------------------------
# The app is free; AI features spend tokens. Every account gets
# FREE_TOKENS_PER_MONTH each calendar month (UTC, no rollover); when they run
# out the user buys a pack (Stripe Checkout) — purchased tokens never expire.
# Billing only activates when TOKENS_ENABLED is set AND a database exists
# (balances are per-account); otherwise every AI feature stays free, which is
# the right default for local dev and self-hosters.
TOKENS_ENABLED = os.getenv("TOKENS_ENABLED", "").strip().lower() in ("1", "true", "yes", "on")


def _env_int(name: str, default: int) -> int:
    try:
        return max(0, int(os.getenv(name, "") or default))
    except ValueError:
        return default


def env_float(name: str, default: float) -> float:
    """A float from the environment that can't stop the app from booting.

    Public because services parse their own tunables at module scope. A value
    that isn't a number there ("10m", "600s", a stray quote) raised ValueError
    while the module was still importing, which takes the WHOLE app down at
    boot — not just the one feature the setting belongs to. A typo in a tuning
    knob should cost its default and a log line.
    """
    raw = os.getenv(name, "")
    try:
        return max(0.0, float(raw or default))
    except ValueError:
        log.warning("%s=%r is not a number — using %s", name, raw, default)
        return default


FREE_TOKENS_PER_MONTH = _env_int("FREE_TOKENS_PER_MONTH", 50)

# Stripe (payments). Secret key sk_live_/sk_test_; the webhook signing secret
# (whsec_...) comes from the endpoint you register for checkout.session.completed
# at https://<your-domain>/api/tokens/webhook. Purchases also confirm client-side
# after the Checkout redirect, so the webhook is a safety net, not a requirement.
#
# STRIPE_API_SECRET_KEY is accepted as a second name for the same thing, the
# way DATABASE_URL takes NEON_PRODUCTION_DATABASE_URL and ETSY_CLIENT_ID takes
# ETSY_KEYSTRING. That is the name the production keyset was deployed under,
# and reading it here costs nothing, while renaming a live secret restarts the
# machine -- which, with min_machines_running = 1, means restarting it under
# whatever batch is in flight.
#
# The value is still checked rather than trusted: stripe_live_mode() reads the
# sk_live_/sk_test_ prefix, and config_warnings() says so out loud if what
# turns up under either name is not a secret key at all (a publishable pk_ in
# a secret-key slot would otherwise look configured and fail at checkout).
STRIPE_SECRET_KEY = _env("STRIPE_SECRET_KEY", "STRIPE_API_SECRET_KEY")
STRIPE_WEBHOOK_SECRET = _env("STRIPE_WEBHOOK_SECRET", "STRIPE_API_WEBHOOK_SECRET")


def stripe_ready() -> bool:
    return bool(STRIPE_SECRET_KEY)


def tokens_enabled() -> bool:
    """Billing is on: tokens are enforced on AI features."""
    return TOKENS_ENABLED and bool(DATABASE_URL)


def tokens_missing() -> list[str]:
    """What still stands between the current config and a working paid tier
    ([] = ready to take money). Every other integration reports its gaps in
    /api/health; billing did not, so a half-configured launch — metering on
    with no way to pay, or a webhook with no signing secret — looked exactly
    like a working one until a seller hit the wall or a purchase went missing.
    """
    missing = []
    if not TOKENS_ENABLED:
        missing.append("TOKENS_ENABLED")
    if not DATABASE_URL:
        missing.append("DATABASE_URL")
    if not STRIPE_SECRET_KEY:
        missing.append("STRIPE_SECRET_KEY")
    if not STRIPE_WEBHOOK_SECRET:
        # Not fatal on the web (the post-redirect confirm also credits), but
        # it IS the only delivery path for a native purchase, which completes
        # in the system browser where no redirect ever reaches the app.
        missing.append("STRIPE_WEBHOOK_SECRET")
    return missing


def stripe_live_mode() -> Optional[bool]:
    """True on a live key, False on a test key, None when unset/unrecognized.
    Surfaced so "we're taking real money" is never a guess — and so a test key
    left on a production deploy is visible instead of silently accepting
    nothing."""
    if STRIPE_SECRET_KEY.startswith("sk_live_"):
        return True
    if STRIPE_SECRET_KEY.startswith("sk_test_"):
        return False
    return None


if TOKENS_ENABLED and not DATABASE_URL:
    log.warning("TOKENS_ENABLED is set but DATABASE_URL is not — token billing "
                "needs a database for per-account balances, so AI features "
                "remain free until one is configured.")
if TOKENS_ENABLED and DATABASE_URL and not STRIPE_SECRET_KEY:
    log.warning("Token billing is on without STRIPE_SECRET_KEY — users get the "
                "monthly free allowance but cannot buy more tokens.")

# Reverse image search for the art lookup: SerpApi's Google Lens engine. Off
# without the key -- the lookup then runs on the model's own recognition plus
# web search. See services/imagesearch.py.
SERPAPI_KEY = _env("SERPAPI_KEY")


def serpapi_ready() -> bool:
    return bool(SERPAPI_KEY)


# THE PRIMARY ITEM IDENTIFIER AND PRICE: Google image search in AI Mode,
# through SerpApi's google_ai_mode engine with the item's photo attached. It is
# what a seller gets by pointing the Google app at the thing in their hand —
# Google matches the PHOTO against the web (which no model reading the photo
# alone can do) and its AI answers what the item is and what it sells for.
# The vision models still WRITE the listing; this decides what it is about and
# what it costs. Everything that used to decide those (the photos-only guess,
# the grounded research pass, the eBay keyword comps) runs only when this
# could not answer. See services/google_lookup.py.
#
# auto (the default): on whenever SERPAPI_KEY is set. off: never — every
# draft goes back to the photos-only identifier and the fallbacks. Needs R2
# too, because Google fetches the photo from a URL.
GOOGLE_AI_MODE = os.getenv("GOOGLE_AI_MODE", "auto").strip().lower() or "auto"


def google_ai_mode_ready() -> bool:
    """Configured for the Google image search lookup (the key and the switch;
    whether R2 can hand Google a photo URL is objstore's to say)."""
    return bool(SERPAPI_KEY) and GOOGLE_AI_MODE != "off"


# --- Trading cards -----------------------------------------------------------
# A card is identified by the same AI and Google passes as everything else,
# plus what only a card has: a grading company's certificate, a printed card
# number, a catalogue entry. Each source below is OPTIONAL and each one's
# absence costs only itself -- without any of them a card is still read off
# its photos and labelled as exactly that. See services/cards and docs/CARDS.md.
#
# PSA's public certificate API (services/cards/psa). The token is PSA's
# bearer token for api.psacard.com: read here, sent only in the Authorization
# header of a server-side request to that one host, and never logged,
# returned by a route, or written into a listing. Without it a PSA slab is
# read off its label and the editor says the record could not be checked.
PSA_API_TOKEN = _env("PSA_API_TOKEN")
# PSA's free plan allows about 100 calls a day; paid plans more. The cap is
# PER PROCESS: on several machines, give each its share. 0 means no cap.
PSA_DAILY_LIMIT = _env_int("PSA_DAILY_LIMIT", 100)
PSA_TIMEOUT_SECONDS = env_float("PSA_TIMEOUT_SECONDS", 8.0) or 8.0
PSA_CACHE_HOURS = env_float("PSA_CACHE_HOURS", 24.0)
PSA_MAX_CONCURRENCY = max(1, _env_int("PSA_MAX_CONCURRENCY", 2))


def psa_ready() -> bool:
    return bool(PSA_API_TOKEN)


# Ximilar's collectibles recognition (services/cards/ximilar): an optional
# second opinion on WHICH printing a raw card is, for sports cards and TCGs.
# Paid per call, so it has its own daily cap (0 = none) and never runs on
# anything the card pass did not already decide is a card.
XIMILAR_API_KEY = _env("XIMILAR_API_KEY")
XIMILAR_DAILY_LIMIT = _env_int("XIMILAR_DAILY_LIMIT", 200)
XIMILAR_TIMEOUT_SECONDS = env_float("XIMILAR_TIMEOUT_SECONDS", 25.0) or 25.0
XIMILAR_MAX_CONCURRENCY = max(1, _env_int("XIMILAR_MAX_CONCURRENCY", 2))


def ximilar_ready() -> bool:
    return bool(XIMILAR_API_KEY)


# Public card catalogues (services/cards/catalogs): TCGdex for Pokemon and
# Scryfall for Magic. Keyless; on by default, `off` to never call them.
CARD_CATALOGS = os.getenv("CARD_CATALOGS", "on").strip().lower() not in (
    "0", "false", "no", "off")
CARD_CATALOG_TIMEOUT_SECONDS = env_float("CARD_CATALOG_TIMEOUT_SECONDS", 6.0) or 6.0


def card_catalogs_ready() -> bool:
    return CARD_CATALOGS


# --- Background removal: Photoroom ----------------------------------------
# Photo backgrounds come off through Photoroom's Remove Background API
# (services/cutout_api). The app owns ONE Photoroom account and key: Photoroom
# has no API for creating accounts or keys on a seller's behalf, so instead
# each seller switches the feature on for themselves in Settings, which is
# where they agree to their photos being sent to Photoroom
# (services/bg_removal). Without a key the feature is simply unavailable: the
# uploader hides the toggle and a photo is never cut.
#
# A key that starts with `sandbox_` is Photoroom's free test key. It works,
# but every cutout carries a watermark -- fine on a laptop, never in
# production, so it is warned about below and named in /api/ready.
PHOTOROOM_API_KEY = _env("PHOTOROOM_API_KEY")
PHOTOROOM_SANDBOX = PHOTOROOM_API_KEY.startswith("sandbox_")
# A switch that keeps the key: PHOTOROOM_ENABLED=false stops every Photoroom
# call -- the cloud fallback, the old uploads, the studio -- without anyone
# having to find the key again to turn it back on. On by default.
PHOTOROOM_ENABLED = os.getenv("PHOTOROOM_ENABLED", "true").strip().lower() \
    not in ("0", "false", "no", "off")


def photoroom_ready() -> bool:
    return bool(PHOTOROOM_API_KEY) and PHOTOROOM_ENABLED


# The most photos one seller may have cut out in a calendar month (UTC). The
# token charge is the price; this is the backstop on the app's Photoroom bill,
# and it holds when token billing is off too. 0 means no cap.
BG_REMOVAL_MONTHLY_LIMIT = max(0, _env_int("BG_REMOVAL_MONTHLY_LIMIT", 1000))


def _env_money(name: str, default: Optional[float]) -> Optional[float]:
    """A dollar amount, or `default` when unset or not a number (logged).
    Negative is treated as unset."""
    raw = os.getenv(name, "").strip().lstrip("$")
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        log.warning("%s=%r is not an amount — ignoring it", name, raw)
        return default
    return value if value >= 0 else default


# What one Photoroom cutout costs the app, for the spend the operator reads
# and the budget below. A number Photoroom sets, so it lives here rather than
# in any business logic: the Basic "Remove Background" plan is about $0.02.
PHOTOROOM_COST_PER_IMAGE = _env_money("PHOTOROOM_COST_PER_IMAGE", 0.02) or 0.0
# The most the app will spend on Photoroom in a calendar month (UTC), across
# every seller. Unset means no app-wide cap (each seller is still held to
# BG_REMOVAL_MONTHLY_LIMIT). Reached, cloud background removal pauses until
# the month turns and on-device removal carries on -- it is free.
PHOTOROOM_MONTHLY_BUDGET_USD = _env_money("PHOTOROOM_MONTHLY_BUDGET_USD", None)


def photoroom_budget_photos() -> Optional[int]:
    """The budget as a number of photos this month, or None for no cap."""
    if PHOTOROOM_MONTHLY_BUDGET_USD is None:
        return None
    if PHOTOROOM_COST_PER_IMAGE <= 0:
        return None
    return int(PHOTOROOM_MONTHLY_BUDGET_USD / PHOTOROOM_COST_PER_IMAGE)


# How many Photoroom calls may be in flight at once, app-wide. Its default
# rate limit is 60 images a minute; bulk batches, studio presses and the
# cloud fallback of a device queue all share it, and a 429 storm costs every
# one of them its retries.
PHOTOROOM_MAX_CONCURRENCY = max(1, _env_int("PHOTOROOM_MAX_CONCURRENCY", 4))

# --- background removal ON THE SELLER'S DEVICE ----------------------------
# Which on-device engines the apps may use, comma-separated: "ios" (Apple
# Vision), "android" (ML Kit), "web" (BiRefNet Lite in the browser). Read by
# the app on every start (/api/bg-removal/status), so an engine is switched
# off here -- no app release -- if it misbehaves in the field.
#
# EMPTY BY DEFAULT. "web" in particular must stay off until the model's
# licensing is signed off: BiRefNet's weights are MIT, but one of its
# training datasets (DIS5K) forbids commercial use, and nobody has said
# whether that reaches the weights.
BG_LOCAL_PROVIDERS = tuple(
    p for p in (x.strip().lower() for x in
                os.getenv("BG_LOCAL_PROVIDERS", "").split(","))
    if p in ("ios", "android", "web"))
# How long the device may take over one photo before it gives up and (for a
# seller with cloud removal on) hands that photo to Photoroom, in ms.
BACKGROUND_REMOVAL_TIMEOUT_MS = max(
    5000, _env_int("BACKGROUND_REMOVAL_TIMEOUT_MS", 45000))
# Where the browser engine's model is downloaded from, and the SHA-256 it
# must match before it is used or cached. Only read with "web" switched on.
BG_WEB_MODEL_URL = os.getenv("BG_WEB_MODEL_URL", "").strip()
BG_WEB_MODEL_SHA256 = os.getenv("BG_WEB_MODEL_SHA256", "").strip().lower()
BG_WEB_MODEL_BYTES = _env_int("BG_WEB_MODEL_BYTES", 0)


def bg_web_ready() -> bool:
    """The browser engine is switched on AND has a model to load."""
    return ("web" in BG_LOCAL_PROVIDERS and bool(BG_WEB_MODEL_URL)
            and len(BG_WEB_MODEL_SHA256) == 64)

if PHOTOROOM_SANDBOX:
    log.warning("PHOTOROOM_API_KEY is a sandbox key — every background "
                "removal will carry a Photoroom watermark. Use a live key in "
                "production.")


# --- eBay ------------------------------------------------------------------
EBAY_ENV = os.getenv("EBAY_ENV", "sandbox").strip().lower()
EBAY_OAUTH_TOKEN = _env("EBAY_OAUTH_TOKEN")
# The Fly secrets store the real production keyset under EBAY_APP_CLIENT_ID /
# EBAY_CERT_ID (eBay's "App ID" and "Cert ID" = OAuth client id and secret),
# while EBAY_CLIENT_ID/SECRET were left as placeholder text — hence the
# fallbacks.
EBAY_CLIENT_ID = _env("EBAY_CLIENT_ID", "EBAY_APP_CLIENT_ID")
EBAY_CLIENT_SECRET = _env("EBAY_CLIENT_SECRET", "EBAY_CERT_ID")
EBAY_REFRESH_TOKEN = _env("EBAY_REFRESH_TOKEN")

EBAY_FULFILLMENT_POLICY_ID = os.getenv("EBAY_FULFILLMENT_POLICY_ID", "").strip()
EBAY_PAYMENT_POLICY_ID = os.getenv("EBAY_PAYMENT_POLICY_ID", "").strip()
EBAY_RETURN_POLICY_ID = os.getenv("EBAY_RETURN_POLICY_ID", "").strip()
EBAY_MERCHANT_LOCATION_KEY = os.getenv("EBAY_MERCHANT_LOCATION_KEY", "").strip()
EBAY_MARKETPLACE_ID = os.getenv("EBAY_MARKETPLACE_ID", "EBAY_US").strip()
EBAY_CURRENCY = os.getenv("EBAY_CURRENCY", "USD").strip()

# "Sign in with eBay": the RuName (redirect URL name) from your eBay app's
# OAuth settings. Required for the connect flow.
EBAY_RUNAME = _env("EBAY_RUNAME")

# Marketplace Account Deletion notifications — eBay requires every Production
# keyset to expose a validated endpoint for these. The verification token is a
# value YOU invent (32-80 chars: letters, digits, underscore, hyphen) and must
# match exactly what you paste into the developer portal's Alerts &
# Notifications page alongside the endpoint URL.
EBAY_VERIFICATION_TOKEN = os.getenv("EBAY_VERIFICATION_TOKEN", "").strip()
# eBay's challenge hash is computed over the endpoint URL exactly as
# registered in the portal. It defaults to the request's own URL, which works
# on Fly (uvicorn runs with --proxy-headers); set it explicitly if the app
# sits behind a proxy that rewrites scheme/host.
EBAY_DELETION_ENDPOINT = os.getenv("EBAY_DELETION_ENDPOINT", "").strip()

# Anything that is not exactly "production" means sandbox. That is a quiet
# footgun: EBAY_ENV=prod (or a typo) silently points the whole integration at
# sandbox, where a seller's real eBay sign-in cannot work and the only symptom
# is a connect that fails with no reason. Say so at boot.
if EBAY_ENV not in ("sandbox", "production"):
    log.warning("EBAY_ENV=%r is not 'sandbox' or 'production' — treating it as "
                "SANDBOX. Real eBay accounts cannot connect against sandbox.",
                EBAY_ENV)
_SANDBOX = EBAY_ENV != "production"
EBAY_API_BASE = "https://api.sandbox.ebay.com" if _SANDBOX else "https://api.ebay.com"
EBAY_AUTH_BASE = "https://auth.sandbox.ebay.com" if _SANDBOX else "https://auth.ebay.com"
# The Media API — the one eBay API that does NOT live on api.ebay.com. Videos
# are uploaded through apim.ebay.com/commerce/media/v1_beta, and pointing the
# calls at EBAY_API_BASE above gets a 404 that reads exactly like a bad path.
# It is the same OAuth token and the same sell.inventory scope; only the host
# differs, which is why it is written down here rather than guessed at the
# call site (see services/ebay_video.py).
EBAY_MEDIA_BASE = ("https://apim.sandbox.ebay.com/commerce/media/v1_beta"
                   if _SANDBOX else
                   "https://apim.ebay.com/commerce/media/v1_beta")
# eBay's GraphQL endpoint, where the Listing API lives (services/
# ebay_listing_api.py, PB-13). eBay documents the production host. It does
# not say where its sandbox serves the Listing API, so the sandbox has no
# default: the client refuses, sending nothing, until EBAY_GRAPHQL_URL names
# one. A guessed host would turn "not set up" into a confusing 404.
EBAY_GRAPHQL_URL = (os.getenv("EBAY_GRAPHQL_URL", "").strip()
                    or ("" if _SANDBOX else "https://graphqlapi.ebay.com/graphql"))

# The commit this image was built from, stamped in by the Dockerfile's
# GIT_SHA build arg. Empty for a local run or a build that didn't pass it.
BUILD_SHA = os.getenv("BUILD_SHA", "").strip()

# Gates /api/admin/diagnostics — the deployment detail that used to be served
# anonymously from /api/health (missing env var names, the R2 bucket, free
# disk, Stripe mode, and raw driver exception text carrying the Neon host and
# role or the R2 account id).
#
# Unset means the endpoint is CLOSED, not open. An absent secret has to fail
# closed or a deploy that forgets to set it silently republishes everything
# this was moved to protect.
ADMIN_TOKEN = os.getenv("ADMIN_TOKEN", "").strip()

# Scopes needed to create listings, read/fetch business policies, run Promoted
# Listings, and read the connected seller's identity (so we can show WHICH eBay
# account is linked). sell.marketing was added later: a seller who connected
# before it must reconnect once to grant it (their existing refresh token only
# carries the scopes they originally approved).
EBAY_OAUTH_SCOPES = [
    "https://api.ebay.com/oauth/api_scope",
    "https://api.ebay.com/oauth/api_scope/sell.inventory",
    "https://api.ebay.com/oauth/api_scope/sell.account",
    "https://api.ebay.com/oauth/api_scope/sell.marketing",
    "https://api.ebay.com/oauth/api_scope/sell.analytics.readonly",
    "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
]

# Buyer messages (Message API) is a LIMITED-RELEASE API: eBay approves the
# commerce.message scope per application keyset, and a keyset that hasn't
# been approved fails the WHOLE consent screen, so nobody could connect eBay
# at all and publishing would stop with it. Hence opt-in — set
# EBAY_MESSAGING_ENABLED once eBay has approved the app.
#
# Flipping it on can't disturb sellers who are already connected:
# refresh_access_token() deliberately omits `scope` (see ebay_auth.py), so
# their tokens keep exactly the scopes they originally granted. Only the
# connect/reconnect flow changes, which makes rollback an env change rather
# than a deploy — existing sellers reconnect once to see their messages.
EBAY_MESSAGING_ENABLED = (os.getenv("EBAY_MESSAGING_ENABLED", "").strip().lower()
                          in ("1", "true", "yes", "on"))
if EBAY_MESSAGING_ENABLED:
    EBAY_OAUTH_SCOPES.append("https://api.ebay.com/oauth/api_scope/commerce.message")

# The move off eBay's Trading API (PB-13; the plan is in
# MOBILE_RELEASE_AUDIT.md). The scopes the newer APIs put on the reads and
# writes that replace Trading's: the Listing API (sell.listing,
# sell.listing.read), Best Offers (sell.offer.read), orders (sell.order.read)
# and store shelves (sell.stores, the only scope eBay's Stores API contract
# names).
#
# Off until the owner has added every one of them to the keyset in eBay's
# developer portal: asking for a scope the keyset hasn't been granted fails
# the WHOLE consent screen, so nobody could connect eBay at all. The same
# rule as EBAY_MESSAGING_ENABLED, and the same rollback: an env change. Only
# sellers who connect or reconnect after it is on are asked; the app records
# what each connection asked for (ebay_accounts.granted_scopes), which is
# how the shadow reads below know whose token can make them.
EBAY_LISTING_API_SCOPE_LIST = (
    "https://api.ebay.com/oauth/api_scope/sell.listing",
    "https://api.ebay.com/oauth/api_scope/sell.listing.read",
    "https://api.ebay.com/oauth/api_scope/sell.offer.read",
    "https://api.ebay.com/oauth/api_scope/sell.order.read",
    "https://api.ebay.com/oauth/api_scope/sell.stores",
)
EBAY_LISTING_API_SCOPES = (os.getenv("EBAY_LISTING_API_SCOPES", "").strip().lower()
                           in ("1", "true", "yes", "on"))
if EBAY_LISTING_API_SCOPES:
    EBAY_OAUTH_SCOPES.extend(EBAY_LISTING_API_SCOPE_LIST)

# The day eBay switches the Trading API off: each Trading call's reference
# page says it "will be decommissioned on June 30, 2027". Once the flag above
# is on, a seller whose connection was made without those scopes is asked to
# reconnect by then (/api/ebay/status `reconnect_needed`, the banner and
# Settings). eBay's date, not a setting.
EBAY_TRADING_ENDS = "2027-06-30"

# Which reads also ask the newer APIs, in shadow (services/listing_shadow):
# Trading's answer is still the one the app uses, and the second answer is
# only compared with it, in the background, with the differences logged as
# listing ids and field names. A comma list of find, listing, store_sync,
# offers and shelves, or "all" for every read. Empty (the default) asks
# nothing. Only a seller whose connection asked for the scope a read needs
# is shadowed, so this does nothing until EBAY_LISTING_API_SCOPES is on and
# sellers have reconnected.
EBAY_LISTING_API_SHADOW_READS = ("find", "listing", "store_sync", "offers", "shelves")
# And "check": the pre-publish check (PB-13 step 4), a createListing that
# asks eBay to create nothing. It is a write call, so "all" leaves it out
# and it is turned on by name ("all,check"): an owner who set "all" for
# the reads did not choose it.
EBAY_LISTING_API_SHADOW_NAMES = EBAY_LISTING_API_SHADOW_READS + ("check",)


def _shadow_reads(raw: str) -> frozenset:
    names = {w.strip().lower() for w in (raw or "").split(",") if w.strip()}
    out = set(EBAY_LISTING_API_SHADOW_READS) if "all" in names else set()
    names.discard("all")
    unknown = sorted(names - set(EBAY_LISTING_API_SHADOW_NAMES))
    if unknown:
        log.warning("EBAY_LISTING_API_SHADOW names reads this app doesn't have "
                    "(%s); it knows %s", ", ".join(unknown),
                    ", ".join(EBAY_LISTING_API_SHADOW_NAMES))
    return frozenset(out | (names & set(EBAY_LISTING_API_SHADOW_NAMES)))


EBAY_LISTING_API_SHADOW = _shadow_reads(os.getenv("EBAY_LISTING_API_SHADOW", ""))
# How many shadow calls this process may send to eBay a minute, the reads
# and the check together. A store sync asks for every listing one by one,
# and eBay's call limits for the newer APIs are not known yet (the plan's
# unknown 7): past the cap a comparison is skipped and counted, never queued.
EBAY_LISTING_API_SHADOW_PER_MINUTE = max(0, _env_int("EBAY_LISTING_API_SHADOW_PER_MINUTE", 30))

# Which listing writes the Listing API MAKES, in place of Trading
# (services/listing_api_route, PB-13 step 5). Unlike the shadow above, the
# answer is the one the app uses: a listing can't be ended twice to compare.
# A comma list of "end", "edit" and "publish", turned on in that order;
# there is no "all". Empty (the default) leaves every write on Trading. Only
# a seller whose connection asked for sell.listing is moved; everyone else,
# and any call the Listing API refuses or can't be asked, goes to Trading as
# before. Turn one on only after the "listing" shadow read agrees, which
# shows the Listing API knows the listings by the item ids the app stores;
# "publish" also only after the "find" shadow read agrees.
EBAY_LISTING_API_WRITE_NAMES = ("end", "edit", "publish")


def _listing_api_writes(raw: str) -> frozenset:
    names = {w.strip().lower() for w in (raw or "").split(",") if w.strip()}
    unknown = sorted(names - set(EBAY_LISTING_API_WRITE_NAMES))
    if unknown:
        log.warning("EBAY_LISTING_API_WRITES names writes this app can't move "
                    "(%s); it knows %s", ", ".join(unknown),
                    ", ".join(EBAY_LISTING_API_WRITE_NAMES))
    return frozenset(names & set(EBAY_LISTING_API_WRITE_NAMES))


EBAY_LISTING_API_WRITES = _listing_api_writes(os.getenv("EBAY_LISTING_API_WRITES", ""))


# Whether the pre-publish checklist BLOCKS a revise of an already-live listing,
# or only reports what it would have blocked. A relist is always blocked on —
# it creates a new listing, so it answers to the same contract a first publish
# does. A revise is the risky one: these listings are live and selling, some
# were created outside this app, and a checklist that has never run against
# them will find things eBay accepted years ago. So it ships observing first —
# read the "would block" lines out of the logs, confirm they are real, then set
# EBAY_PREFLIGHT_BLOCKS_REVISE=1. Blocking a seller out of editing a live
# listing is worse than the rejection the check is trying to save them from.
EBAY_PREFLIGHT_BLOCKS_REVISE = (
    os.getenv("EBAY_PREFLIGHT_BLOCKS_REVISE", "").strip().lower()
    in ("1", "true", "yes", "on"))


def ebay_oauth_ready() -> bool:
    """Enough config to run the 'Sign in with eBay' flow."""
    return bool(EBAY_CLIENT_ID and EBAY_CLIENT_SECRET and EBAY_RUNAME)


def anthropic_ready() -> bool:
    return bool(ANTHROPIC_API_KEY)


def google_ai_ready() -> bool:
    """Enough config to send photos to Gemini."""
    return bool(GOOGLE_API_KEY)


def identify_provider() -> str:
    """Which backend identify() and the pricing lookup actually run on.

    Never returns a backend that has no key: a pin to one that is not
    configured falls back to the one that is, because a seller pressing
    Identify should get a draft, not a 400 about a setting they cannot see.
    """
    if IDENTIFY_PROVIDER == "anthropic" and anthropic_ready():
        return "anthropic"
    if google_ai_ready():
        return "google"
    return "anthropic"


def vision_ready() -> bool:
    """Enough config for SOME vision backend to draft a listing.

    The gate on every route that identifies photos. `anthropic_ready()` is
    still the gate on the passes that are Claude's alone (refine, the aspect
    fills, the art lookup) — those have no Gemini implementation to fall
    back to.
    """
    return anthropic_ready() or google_ai_ready()


def ebay_status() -> dict:
    """Detailed breakdown of eBay readiness, for surfacing what's missing."""
    has_token = bool(EBAY_OAUTH_TOKEN) or bool(
        EBAY_CLIENT_ID and EBAY_CLIENT_SECRET and EBAY_REFRESH_TOKEN
    )
    checks = {
        "OAuth token": has_token,
        "fulfillment policy": bool(EBAY_FULFILLMENT_POLICY_ID),
        "payment policy": bool(EBAY_PAYMENT_POLICY_ID),
        "return policy": bool(EBAY_RETURN_POLICY_ID),
        "merchant location": bool(EBAY_MERCHANT_LOCATION_KEY),
    }
    missing = [name for name, ok in checks.items() if not ok]
    return {"ready": not missing, "missing": missing, "env": EBAY_ENV}


def ebay_ready() -> bool:
    """True when we have enough config to actually call eBay (not dry-run)."""
    return ebay_status()["ready"]


def taxonomy_ready() -> bool:
    """The Taxonomy API only needs an application token (client id/secret)."""
    return bool(EBAY_CLIENT_ID and EBAY_CLIENT_SECRET)


# --- Etsy ------------------------------------------------------------------
# Etsy Open API v3. OAuth 2.0 authorization-code with PKCE, so the consent
# handshake itself carries no secret — but every request to Etsy, the token
# exchange included, identifies the APP through the `x-api-key` header, and
# since 2026-02-09 Etsy rejects that header unless it carries the app's shared
# secret beside the keystring (`keystring:secret`; etsy/open-api discussion
# #1529). Both live on the app's page at etsy.com/developers/your-apps. The
# third credential is the exact redirect URI registered on the Etsy app
# (https://<host>/api/etsy/callback).
ETSY_CLIENT_ID = _env("ETSY_CLIENT_ID", "ETSY_KEYSTRING")
ETSY_SHARED_SECRET = _env("ETSY_SHARED_SECRET")
ETSY_REDIRECT_URI = os.getenv("ETSY_REDIRECT_URI", "").strip()
ETSY_SCOPES = "listings_r listings_w listings_d shops_r shops_w"
ETSY_API_BASE = "https://api.etsy.com/v3"
ETSY_AUTH_URL = "https://www.etsy.com/oauth/connect"
ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token"


def etsy_oauth_ready() -> bool:
    """Enough config to run the 'Sign in with Etsy' flow.

    The shared secret is part of "enough": without it the consent screen
    still renders (Etsy checks the keystring and redirect URI there), and the
    token exchange that follows is refused — a Connect button that ends on
    an error page after the seller has said yes. Better to keep the card in
    its "not set up on the server" state, naming the missing variable.
    """
    return bool(ETSY_CLIENT_ID and ETSY_SHARED_SECRET and ETSY_REDIRECT_URI)


def etsy_api_key() -> str:
    """The `x-api-key` header value: `keystring:secret` since 2026-02-09.

    Falls back to the bare keystring only when no secret is configured,
    which etsy_oauth_ready() already refuses to offer to sellers — so the
    fallback serves a developer's dry run, never a live shop.
    """
    if ETSY_CLIENT_ID and ETSY_SHARED_SECRET:
        return f"{ETSY_CLIENT_ID}:{ETSY_SHARED_SECRET}"
    return ETSY_CLIENT_ID


# Etsy app TYPE, which is a separate gate from the credentials above and the
# one that actually stops sellers. Etsy tiers API access in THREE steps, and
# the tier — not the credentials — decides who may authorize this app:
#
#   seller      What Etsy registers by default. Authorizable by the single
#               Etsy account that owns the keystring and nobody else; every
#               other seller is turned away by Etsy itself, on Etsy's page,
#               after leaving this site — "Only the app owner may authorize a
#               seller app". Nothing redirects back, so the app cannot catch
#               it after the fact; the only kind fix is not sending them there.
#   personal    Reviewed and approved by Etsy for a handful of shops (Etsy
#               documents the ceiling as 4). The wall still stands, but the
#               named sellers can now genuinely authorize, so ETSY_OWNER_EMAILS
#               stops being a list of one and becomes a real beta roster.
#   commercial  Unlimited sellers. Granted on an APPROVED personal app, and
#               the end of this gate: nothing left to hold anyone back for.
#
# Unset reads as `seller` — that is what Etsy hands out by default, and it is
# the answer that keeps the gate up. ETSY_COMMERCIAL_ACCESS=true is the older
# way to say `commercial` and still means exactly that.
ETSY_ACCESS_TIERS = ("seller", "personal", "commercial")
# Shops Etsy lets authorize the app, by tier; 0 means no ceiling. Etsy's
# numbers, not ours — ETSY_APP_SEATS overrides them the day Etsy moves them,
# without waiting for a deploy of this file.
_ETSY_TIER_SEATS = {"seller": 1, "personal": 4, "commercial": 0}

ETSY_COMMERCIAL_ACCESS = os.getenv(
    "ETSY_COMMERCIAL_ACCESS", "").strip().lower() in ("1", "true", "yes", "on")
# Kept as typed, and lowered only where it is compared: the warning below has
# to echo the value the operator will be searching their secrets dashboard
# for, not a tidied copy of it.
_ETSY_ACCESS_TIER = os.getenv("ETSY_ACCESS_TIER", "").strip()
_ETSY_APP_SEATS = os.getenv("ETSY_APP_SEATS", "").strip()
ETSY_OWNER_EMAILS = tuple(
    e.strip().lower()
    for e in os.getenv("ETSY_OWNER_EMAILS", "").split(",") if e.strip())


def etsy_access_tier() -> str:
    """Which of Etsy's three access tiers this deployment is on.

    Fails closed twice over: unset and unparseable both read as `seller`, the
    tier that holds back the most, so a typo cannot quietly hand Connect Etsy
    to sellers Etsy is going to refuse. The two are indistinguishable from
    out here, which is why config_warnings() names the typo.
    """
    if ETSY_COMMERCIAL_ACCESS:
        return "commercial"
    if _ETSY_ACCESS_TIER.lower() in ETSY_ACCESS_TIERS:
        return _ETSY_ACCESS_TIER.lower()
    return "seller"


def _etsy_seats_override() -> Optional[int]:
    """ETSY_APP_SEATS as a number, or None when it is unset or unusable.

    try/except rather than a string predicate: `.isdigit()` is true for
    Unicode digits int() then refuses (a superscript "\u00b2" pasted out of a
    rendered doc), and this is read from config_warnings(), which runs at
    module import — so a value that raises here does not cost the seat
    ceiling, it stops the app from booting. env_float above carries the same
    warning about the same trap.

    A negative count is unusable rather than clamped: 0 already means "no
    ceiling" here, so clamping -1 to 0 would turn a typo into the one answer
    that gates nobody.
    """
    try:
        seats = int(_ETSY_APP_SEATS)
    except ValueError:
        return None
    return seats if seats >= 0 else None


def etsy_seat_ceiling() -> int:
    """How many shops may authorize this app at the current tier; 0 = no cap.

    An unreadable ETSY_APP_SEATS falls back to the tier's own number rather
    than to "no cap": the override exists to track Etsy's ceiling, and a typo
    in it must not read as permission to add sellers without one.
    """
    override = _etsy_seats_override()
    return override if override is not None else _ETSY_TIER_SEATS[etsy_access_tier()]


def etsy_gate_active() -> bool:
    """Is the seller-app gate doing anything at all?

    False once Etsy grants Commercial Access (nothing left to gate), and false
    while no owner is named (nothing to gate WITH: there is no way to tell the
    owner from anyone else, and guessing wrong would lock the operator out of
    their own shop). Unconfigured therefore behaves exactly as it did before
    the gate existed — every seller reaches Etsy, and Etsy decides.

    Its own predicate so callers can skip the user lookup behind
    etsy_access_pending(), which is a database round-trip per roster build.
    """
    return bool(ETSY_OWNER_EMAILS) and etsy_access_tier() != "commercial"


def etsy_access_pending(email: Optional[str]) -> bool:
    """Would Etsy's seller-app wall turn THIS user away?"""
    if not etsy_gate_active():
        return False
    return (email or "").strip().lower() not in ETSY_OWNER_EMAILS


def etsy_access_unverified() -> bool:
    """Is Etsy's wall still up with nothing here that knows who gets past it?

    The one state the gate above cannot act on: Etsy has not granted
    Commercial Access, so all but a handful of accounts are refused on Etsy's
    own page — and no roster names which. etsy_gate_active() is therefore
    false, etsy_access_pending() says "not pending" to everyone, and every
    seller is redirected into "Only the app owner may authorize a seller app"
    with nothing redirected back for this app to explain. That is the dead end
    the gate exists to prevent, reached by leaving the gate unconfigured.

    Deliberately NOT a reason to refuse the connect: with no roster there is
    no way to tell the owner from anyone else, and a guess in that direction
    locks the operator out of their own shop — which is exactly why
    etsy_gate_active() stands down here. What this drives instead is a caution
    the seller reads BEFORE leaving the site, so Etsy's page arrives as a named
    outcome with a next step rather than as a wall the app walked them into.

    Config-only, so the roster build can read it without a user lookup; the
    per-user question next to it is etsy_access_pending().
    """
    return etsy_access_tier() != "commercial" and not ETSY_OWNER_EMAILS


# --- Depop -----------------------------------------------------------------
# Depop's official Selling API is partner-gated (partnerapi.depop.com): the
# endpoints below become known once Depop grants partner credentials, so the
# auth/token URLs are env vars — corrections need zero code changes. The
# integration stays invisible in the UI until all four are set.
DEPOP_CLIENT_ID = _env("DEPOP_CLIENT_ID")
DEPOP_CLIENT_SECRET = _env("DEPOP_CLIENT_SECRET")
DEPOP_API_BASE = os.getenv("DEPOP_API_BASE", "https://partnerapi.depop.com").strip()
DEPOP_AUTH_URL = os.getenv("DEPOP_AUTH_URL", "").strip()
DEPOP_TOKEN_URL = os.getenv("DEPOP_TOKEN_URL", "").strip()
DEPOP_REDIRECT_URI = os.getenv("DEPOP_REDIRECT_URI", "").strip()
DEPOP_SCOPES = os.getenv("DEPOP_SCOPES", "products_read products_write").strip()


def depop_oauth_ready() -> bool:
    """Enough config to run the 'Sign in with Depop' flow (partner creds +
    the OAuth endpoints and redirect URI from the partner setup)."""
    return bool(DEPOP_CLIENT_ID and DEPOP_CLIENT_SECRET
                and DEPOP_AUTH_URL and DEPOP_TOKEN_URL and DEPOP_REDIRECT_URI)


# --- Which marketplaces this deployment offers -----------------------------
# The launch switch. eBay ships to the mobile app on its own; Etsy and Depop
# are built and stay in the tree — providers registered, mappings intact,
# tests running — but withheld from every seller-facing surface until we come
# back to them.
#
# Withheld is the DEFAULT, not a deployment setting. An unset variable offers
# eBay alone, so a laptop, a CI run, the Fly app and the mobile build all
# agree without anyone remembering to set anything — which is the property
# that commenting the providers out would have given us, without the dead
# code or the seven test files that exist only for these two marketplaces
# and would have had to come out with them.
# Switching one back on is this one variable, no deploy of un-commented code:
#
#   MARKETPLACES_ENABLED=ebay,etsy      # Etsy back, Depop still held
#   MARKETPLACES_ENABLED=all            # everything registered
#
# eBay is not in this gate's gift. The publish and revise paths reach for it
# by name (marketplaces.get("ebay")), so a list that omitted it would not
# launch a leaner app — it would 500 the publish button. It is therefore
# always enabled, and a list that leaves it out is reported rather than
# obeyed: a typo in one env var must not be able to take the product down.
MARKETPLACE_KEYS = ("ebay", "etsy", "depop")
_ALWAYS_ENABLED = ("ebay",)
_MARKETPLACES_ENABLED = os.getenv("MARKETPLACES_ENABLED", "").strip()
_ENABLE_ALL = ("all", "*")


def _named_marketplaces() -> list[str]:
    """The keys the operator actually typed, deduped, lowercased, in order.
    Unknown ones included — config_warnings() is what names them."""
    return list(dict.fromkeys(
        k.strip().lower() for k in _MARKETPLACES_ENABLED.split(",")
        if k.strip()))


def marketplaces_enabled() -> tuple[str, ...]:
    """The marketplace keys this deployment offers, in MARKETPLACE_KEYS order.

    Blank reads as unset, like every other variable in this file, so a
    secret cleared to "" gets the launch default rather than an empty roster.
    """
    if not _MARKETPLACES_ENABLED:
        return _ALWAYS_ENABLED
    if _MARKETPLACES_ENABLED.lower() in _ENABLE_ALL:
        return MARKETPLACE_KEYS
    named = set(_named_marketplaces()) | set(_ALWAYS_ENABLED)
    return tuple(k for k in MARKETPLACE_KEYS if k in named)


def marketplace_enabled(key: str) -> bool:
    """Whether this deployment offers `key`. The registry asks this before
    handing a provider to anything seller-facing.

    Only the marketplaces this app ships (MARKETPLACE_KEYS) can be withheld.
    A key outside that tuple is one the registry knows about and this file
    does not — a provider added without listing it here — and the honest
    answer for it is "enabled": showing up in the roster with its credentials
    missing is a visible bug, whereas vanishing from every surface is a
    silent one. The registry test fails on that mismatch either way.
    """
    key = (key or "").strip().lower()
    if key not in MARKETPLACE_KEYS:
        return True
    return key in marketplaces_enabled()


def _marketplace_warnings() -> list[str]:
    """Two ways this variable disappoints an operator silently."""
    if not _MARKETPLACES_ENABLED or _MARKETPLACES_ENABLED.lower() in _ENABLE_ALL:
        return []
    warnings = []
    named = _named_marketplaces()
    # A misspelled key is the quiet one: the marketplace the operator meant to
    # switch back on stays hidden, and the roster looks exactly as it does
    # when nobody has touched the variable at all.
    unknown = [k for k in named if k not in MARKETPLACE_KEYS]
    if unknown:
        warnings.append(
            f"MARKETPLACES_ENABLED names {', '.join(repr(k) for k in unknown)}, "
            f"which is not one of {'/'.join(MARKETPLACE_KEYS)} — those entries "
            f"are ignored, so a marketplace you meant to switch on is still "
            f"hidden. Enabled: {', '.join(marketplaces_enabled())}.")
    # The other one reads as obedience. eBay is forced on regardless, so an
    # operator who left it out believes they turned it off and every publish
    # still goes to eBay — better to say so than to let the list lie.
    omitted = [k for k in _ALWAYS_ENABLED if k not in named]
    if omitted:
        warnings.append(
            f"MARKETPLACES_ENABLED does not name {', '.join(omitted)}, which "
            f"is always enabled anyway — core publish routes reach for it by "
            f"name. Remove it from the list only by removing those routes.")
    return warnings


# --- AI guard: who may use AI, how much, and what it may cost --------------
# Package ai-guard (services/ai_guard.py, services/ai_consent.py,
# services/body_limit.py). Everything here holds whether or not
# TOKENS_ENABLED is set: billing is the price, these are the controls.
_OFF_WORDS = ("0", "false", "no", "off")

# The operator's switch. Off answers every AI route with 503 ai_paused and
# stops provider calls already queued; uploads and manual listing go on.
AI_ENABLED = os.getenv("AI_ENABLED", "true").strip().lower() not in _OFF_WORDS
# The seller's recorded agreement (GET/POST /api/ai-consent) is required
# before anything of theirs goes to an AI provider. ON by default, as the
# owner requires. Turning it off during a rollout lets app builds that do not
# yet ask for it keep drafting: login, limits and the budget still hold.
AI_CONSENT_REQUIRED = (os.getenv("AI_CONSENT_REQUIRED", "true").strip().lower()
                       not in _OFF_WORDS)
# A server with no database has no accounts, so nobody can sign in to it and
# AI is refused there. Local development only: on lets AI run there for
# whoever calls. Off by default, and ignored in production.
AI_WITHOUT_ACCOUNTS = (os.getenv("AI_WITHOUT_ACCOUNTS", "false").strip().lower()
                       in ("1", "true", "yes", "on"))
# The most the app spends on AI providers (Anthropic, Gemini, SerpApi) in a
# calendar month (UTC), across every seller. Unset or 0: no cap. Reached, AI
# pauses for everyone (503 ai_paused) until the month turns.
AI_MONTHLY_BUDGET_USD = _env_money("AI_MONTHLY_BUDGET_USD", None) or None
# What the spend above is counted in: dollars per million tokens, and per
# SerpApi search. Estimates from each provider's list price; set them to the
# account's real rates.
AI_COST_ANTHROPIC_INPUT_PER_MTOK = _env_money("AI_COST_ANTHROPIC_INPUT_PER_MTOK", 3.0) or 0.0
AI_COST_ANTHROPIC_OUTPUT_PER_MTOK = _env_money("AI_COST_ANTHROPIC_OUTPUT_PER_MTOK", 15.0) or 0.0
AI_COST_GEMINI_INPUT_PER_MTOK = _env_money("AI_COST_GEMINI_INPUT_PER_MTOK", 1.25) or 0.0
AI_COST_GEMINI_OUTPUT_PER_MTOK = _env_money("AI_COST_GEMINI_OUTPUT_PER_MTOK", 10.0) or 0.0
SERPAPI_COST_PER_SEARCH = _env_money("SERPAPI_COST_PER_SEARCH", 0.015) or 0.0
# Provider calls in flight at once, app-wide. A call that finds them all
# taken waits: a request at most AI_BUSY_WAIT_SECONDS (then 429
# ai_rate_limited with Retry-After), a background job at most
# AI_WORKER_WAIT_SECONDS.
AI_MAX_CONCURRENCY_ANTHROPIC = max(1, _env_int("AI_MAX_CONCURRENCY_ANTHROPIC", 8))
AI_MAX_CONCURRENCY_GEMINI = max(1, _env_int("AI_MAX_CONCURRENCY_GEMINI", 8))
AI_MAX_CONCURRENCY_SERPAPI = max(1, _env_int("AI_MAX_CONCURRENCY_SERPAPI", 4))
AI_BUSY_WAIT_SECONDS = max(0.0, env_float("AI_BUSY_WAIT_SECONDS", 10.0))
AI_WORKER_WAIT_SECONDS = max(1.0, env_float("AI_WORKER_WAIT_SECONDS", 300.0))
# Calls already waiting for one provider beyond which a new AI request is
# answered 429 at once rather than joining the queue.
AI_MAX_WAITING = max(1, _env_int("AI_MAX_WAITING", 32))
# How many signed-in sellers the per-account counters keep at once. Those
# counters never forgive a count to make room (they guard money), so this
# must stay above the number of sellers active in any 15 minutes.
AI_ACCOUNT_ROOM = max(64, _env_int("AI_ACCOUNT_ROOM", 4096))


def _env_limits(name: str, default: tuple[int, int, int]) -> tuple[int, int, int]:
    """Three whole numbers "a,b,c": per account per 15 minutes, per account
    per day (UTC), per address per 15 minutes. 0 means no limit there. A
    value that is not three numbers keeps the default, logged."""
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        a, b, c = (int(x) for x in raw.split(","))
        if min(a, b, c) < 0:
            raise ValueError
        return a, b, c
    except ValueError:
        log.warning("%s=%r is not three numbers 'a,b,c' — using %s", name,
                    raw, ",".join(str(x) for x in default))
        return default


# What each kind of AI work may cost one seller, and one address. One unit:
#   draft  — an item identified and drafted (an upload with the drafting
#            pipeline, identify, a split, each listing of enrich/finish-all,
#            each item of a bulk batch). Sized so a full bulk batch of
#            250 photos always fits in one window.
#   group  — a pile of photos sorted into items (bulk upload, re-split)
#   scan   — a shelf scan
#   text   — a rewrite: refine, item specifics, relist copy, Etsy category,
#            each listing of a cross-post review
#   search — a Google image search (first ask and every re-ask)
#   fetch  — a reference link added or refreshed for an expert
#   photo_pass — a photo of a plain upload shown to the orientation screen
#            (only for a seller who has agreed; past the limit the photos
#            simply stay as shot, the upload is never refused for it)
AI_LIMITS = {
    "draft": _env_limits("AI_LIMIT_DRAFT", (300, 1500, 600)),
    "group": _env_limits("AI_LIMIT_GROUP", (12, 60, 24)),
    "scan": _env_limits("AI_LIMIT_SCAN", (40, 200, 80)),
    "text": _env_limits("AI_LIMIT_TEXT", (240, 1200, 480)),
    "search": _env_limits("AI_LIMIT_SEARCH", (240, 1000, 480)),
    "fetch": _env_limits("AI_LIMIT_FETCH", (20, 60, 40)),
    "photo_pass": _env_limits("AI_LIMIT_PHOTO_PASS", (400, 2000, 800)),
}

# Request intake (services/body_limit.py): the largest body each kind of
# route takes, refused from Content-Length before a byte is read and counted
# again as the body streams. Bytes.
_MIB = 1024 * 1024
REQUEST_MAX_BYTES = max(64 * 1024, _env_int("REQUEST_MAX_BYTES", 4 * _MIB))
# /api/upload, /api/upload-more, /api/bulk/upload: 400 MB of photos (the
# batch cap) plus the multipart framing.
REQUEST_MAX_UPLOAD_BYTES = max(_MIB, _env_int("REQUEST_MAX_UPLOAD_BYTES", 404 * _MIB))
# One photo per part on those routes (the handlers' 60 MB per image).
REQUEST_MAX_PHOTO_BYTES = max(_MIB, _env_int("REQUEST_MAX_PHOTO_BYTES", 60 * _MIB))
# The single-photo studio and cutout routes: a photo plus a mask.
REQUEST_MAX_IMAGE_BYTES = max(_MIB, _env_int("REQUEST_MAX_IMAGE_BYTES", 80 * _MIB))
# A listing video (eBay's own cap is 150 MB).
REQUEST_MAX_VIDEO_BYTES = max(_MIB, _env_int("REQUEST_MAX_VIDEO_BYTES", 151 * _MIB))
# The shelf scan: up to 8 frames, each at most SHELF_SCAN_FRAME_BYTES, and
# each re-encoded to at most SHELF_SCAN_SIDE pixels before it is sent.
SHELF_SCAN_FRAME_BYTES = max(256 * 1024, _env_int("SHELF_SCAN_FRAME_BYTES", 8 * _MIB))
SHELF_SCAN_SIDE = max(256, _env_int("SHELF_SCAN_SIDE", 1024))


def _env_pair(name: str, default: tuple[int, int]) -> tuple[int, int]:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        a, b = (int(x) for x in raw.split(","))
        if min(a, b) < 0:
            raise ValueError
        return a, b
    except ValueError:
        log.warning("%s=%r is not two numbers 'a,b' — using %s", name, raw,
                    ",".join(str(x) for x in default))
        return default


# Upload throttles (/api/upload, /api/upload-more, /api/bulk/upload), per
# signed-in seller and per address, per 15 minutes: requests, and megabytes
# (counted in 8 MB steps, a step rounded up). "account,address"; 0 means no
# limit there.
UPLOAD_LIMIT_REQUESTS = _env_pair("UPLOAD_LIMIT_REQUESTS", (300, 600))
UPLOAD_LIMIT_MB = _env_pair("UPLOAD_LIMIT_MB", (4096, 8192))

# --- Media access: who may fetch a listing's photos and videos -------------
# (package media-access; services/media_access.py holds the rules.)
#
# A draft's photos and every video are the seller's own until they publish,
# and the /media URL that names them is not a secret: it is handed to eBay,
# echoed back by the store sync and written into CSV exports. The switch
# decides what happens to a fetch by someone else:
#
#   off      serve it, as every version before this one did;
#   report   serve it, and log the fetch that `enforce` would refuse -- the
#            default, and the step that shows who really fetches what;
#   enforce  refuse it with the same 404 a missing file gets.
#
# Roll out in that order: deploy (report), ship the app builds that attach a
# media ticket to their <img> and <video> URLs, read the "would refuse" lines
# until only strangers are left in them, then set enforce. An installed app
# without tickets cannot show a draft's photos once this says enforce.
# Anything else in the variable is read as report, and said so at boot.
MEDIA_ACCESS_MODES = ("off", "report", "enforce")
MEDIA_ACCESS_MODE = os.getenv("MEDIA_ACCESS_MODE", "").strip().lower() or "report"
if MEDIA_ACCESS_MODE not in MEDIA_ACCESS_MODES:
    log.warning("MEDIA_ACCESS_MODE=%r is not one of %s -- using report",
                MEDIA_ACCESS_MODE, ", ".join(MEDIA_ACCESS_MODES))
    MEDIA_ACCESS_MODE = "report"
# How long a signed photo link works: the links handed to eBay and Depop at
# publish and written into an export. Rounded up to a whole UTC day, so every
# link minted on one day is the same link and eBay is not made to download an
# unchanged photo again. A published listing's photos stay public after the
# signature runs out, so this only bounds how long a link to a DRAFT works.
# Lowering it retires every link minted under the longer lifetime at once:
# the lever on links that went further than meant, short of a new SECRET_KEY.
MEDIA_LINK_TTL_DAYS = min(90, max(1, _env_int("MEDIA_LINK_TTL_DAYS", 7)))
# How long a media ticket (the native shell's key for its own photos and
# videos) lasts: between this many hours and twice it. Deterministic within
# a period, so an image cache keyed by URL stays warm across app launches.
MEDIA_TICKET_HOURS = min(168, max(1, _env_int("MEDIA_TICKET_HOURS", 12)))


# --- Media pipeline: erasure queue, photo intake, storage --------------------
# (package media-pipeline: services/deletion_queue.py, services/images.py,
# services/workload.py.)
#
# A photo purge or an eBay deletion notice that failed waits before its next
# try: this many minutes after the first failure, doubling, never longer than
# ERASURE_RETRY_MAX_HOURS. A forced pass (main._finish_pending_deletions(
# force=True), meant for boot and the console's "Run the queues now") skips
# the wait.
ERASURE_RETRY_FIRST_MINUTES = max(1, _env_int("ERASURE_RETRY_FIRST_MINUTES", 15))
ERASURE_RETRY_MAX_HOURS = max(1, _env_int("ERASURE_RETRY_MAX_HOURS", 24))
# How long one drain pass may spend on each half of the queue (photos, then
# eBay notices) before it leaves the rest for the next pass.
ERASURE_PASS_SECONDS = max(10, _env_int("ERASURE_PASS_SECONDS", 300))
# This many purges in a row refused by the bucket itself (unreachable, or
# latched off) ends the photo half of a pass: the rest wait, uncharged.
ERASURE_BUCKET_DOWN_AFTER = max(1, _env_int("ERASURE_BUCKET_DOWN_AFTER", 3))
# An erasure still outstanding after this many hours is counted as overdue on
# the console's Compliance tab.
ERASURE_OVERDUE_HOURS = max(1, _env_int("ERASURE_OVERDUE_HOURS", 24))
# Days a carried-out eBay deletion notice is kept (without the eBay id, which
# goes the moment it is carried out) before the drain pass removes it. The
# retention period is the owner's legal choice; 0 keeps them for ever.
DELETION_NOTICE_TTL_DAYS = max(0, _env_int("DELETION_NOTICE_TTL_DAYS", 30))
# How many photos are decoded at once, across the whole process, when the
# decode cannot be done at a reduced scale: a PNG, HEIC, WebP, AVIF, TIFF,
# GIF or BMP, or any photo still over IMAGE_DECODE_HEAVY_PIXELS once drafted.
# A 12MP HEIC takes about 120MB to decode, on a 2GB machine. A JPEG does not
# wait. Keep it above 1: a photo waiting its turn still holds a server
# thread. One that waits longer than IMAGE_DECODE_WAIT_SECONDS is refused as
# "busy" rather than queued for ever.
IMAGE_DECODE_CONCURRENCY = max(1, _env_int("IMAGE_DECODE_CONCURRENCY", 2))
IMAGE_DECODE_WAIT_SECONDS = max(1, _env_int("IMAGE_DECODE_WAIT_SECONDS", 120))
IMAGE_DECODE_HEAVY_PIXELS = max(1_000_000,
                                _env_int("IMAGE_DECODE_HEAVY_PIXELS", 16_000_000))
# How much one account may keep: listings (Shop Mode scans, which the seller
# never sees, are not counted) and the videos its listings hold. Checked by
# services/workload.storage_refusal when an upload would add one. The numbers
# are the owner's to set, per plan if plans differ; 0 means no limit.
ACCOUNT_MAX_LISTINGS = max(0, _env_int("ACCOUNT_MAX_LISTINGS", 10000))
ACCOUNT_MAX_VIDEOS = max(0, _env_int("ACCOUNT_MAX_VIDEOS", 250))

# --- Config warnings -------------------------------------------------------
# The credentials an operator types by hand into `fly secrets`. Each is paired
# with the value this module actually resolved, so a name that has a working
# alias (DATABASE_URL / NEON_PRODUCTION_DATABASE_URL) never warns -- only a
# genuinely-unconfigured feature that has a near-miss name sitting next to it.
def _watched_names() -> list[tuple[str, str]]:
    return [
        ("ANTHROPIC_API_KEY", ANTHROPIC_API_KEY),
        ("GOOGLE_API_KEY", GOOGLE_API_KEY),
        ("DATABASE_URL", DATABASE_URL),
        ("SECRET_KEY", SECRET_KEY),
        ("STRIPE_SECRET_KEY", STRIPE_SECRET_KEY),
        ("STRIPE_WEBHOOK_SECRET", STRIPE_WEBHOOK_SECRET),
        ("SERPAPI_KEY", SERPAPI_KEY),
        ("PHOTOROOM_API_KEY", PHOTOROOM_API_KEY),
        ("EBAY_VERIFICATION_TOKEN", EBAY_VERIFICATION_TOKEN),
        ("R2_ACCOUNT_ID", R2_ACCOUNT_ID),
        ("R2_ACCESS_KEY_ID", R2_ACCESS_KEY_ID),
        ("R2_SECRET_ACCESS_KEY", R2_SECRET_ACCESS_KEY),
        ("ETSY_REDIRECT_URI", ETSY_REDIRECT_URI),
        ("ETSY_SHARED_SECRET", ETSY_SHARED_SECRET),
        # Optional card sources: a near-miss name (PSA_TOKEN) is the same
        # "I set it and it still says off" the rest of this list is for.
        ("PSA_API_TOKEN", PSA_API_TOKEN),
        ("XIMILAR_API_KEY", XIMILAR_API_KEY),
    ]


def config_warnings() -> list[str]:
    """Misconfigurations that look identical to "not configured yet".

    Everything here is a case where the operator DID act and the app still
    reports the feature as missing, so the honest message is not "set this"
    but "you set something adjacent". Reported by /api/health next to the
    `*_missing` lists those cases would otherwise hide behind.
    """
    warnings = []
    for name, resolved in _watched_names():
        for other in near_miss_env(name):
            if not resolved:
                warnings.append(
                    f"{other} is set but this app reads {name} — rename the "
                    f"secret (or add {name}) or the feature stays off.")
    # A pinned identifier backend with no key. It fails OPEN (the other
    # backend drafts the listing), so nothing breaks and nothing says so —
    # the operator believes every draft is coming from Gemini while every
    # draft is still coming from Claude.
    if IDENTIFY_PROVIDER == "google" and not GOOGLE_API_KEY:
        warnings.append(
            "IDENTIFY_PROVIDER=google but GOOGLE_API_KEY is not set, so "
            "listings are still drafted by Claude — set the key or the pin "
            "does nothing.")
    elif IDENTIFY_PROVIDER == "anthropic" and not ANTHROPIC_API_KEY:
        warnings.append(
            "IDENTIFY_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set, "
            "so listings are drafted by whatever backend is configured.")
    elif IDENTIFY_PROVIDER not in ("auto", "google", "anthropic"):
        warnings.append(
            f"IDENTIFY_PROVIDER={IDENTIFY_PROVIDER!r} is not one of "
            f"auto/google/anthropic — it is being read as 'auto'.")
    # The primary identifier is set up and still cannot run: Google fetches
    # the photo from a URL, and without R2 there is none to hand it. Every
    # draft quietly falls back to the photos-only guess — the identifier this
    # setting exists to replace.
    if GOOGLE_AI_MODE not in ("auto", "off"):
        warnings.append(
            f"GOOGLE_AI_MODE={GOOGLE_AI_MODE!r} is not one of auto/off — it "
            f"is being read as 'auto'.")
    if google_ai_mode_ready() and not r2_configured():
        warnings.append(
            "SERPAPI_KEY is set but R2 is not, so the Google image search "
            "identifier cannot hand Google a photo URL and every draft falls "
            "back to the photos-only identifier — configure R2.")
    # Works, and so says nothing: every cutout comes back watermarked and goes
    # onto eBay that way unless somebody looks closely at a listing photo.
    if PHOTOROOM_SANDBOX:
        warnings.append(
            "PHOTOROOM_API_KEY is a sandbox key (it starts with 'sandbox_'), so "
            "every background removal carries a Photoroom watermark — set a "
            "live key from the Photoroom API dashboard.")
    stray = _flag_set_but_false("TOKENS_ENABLED")
    if stray:
        warnings.append(
            f"TOKENS_ENABLED={stray!r} is not one of 1/true/yes/on, so token "
            f"billing is OFF — which reads the same as never setting it.")
    # A keystring without its shared secret is the newest way Etsy looks
    # unconfigured: the credentials that worked before 2026-02-09 now fail
    # every request, and nothing in the OAuth dance says so until the token
    # exchange. Named here because the operator who set two Etsy variables
    # will not think to look for a third.
    if ETSY_CLIENT_ID and not ETSY_SHARED_SECRET:
        warnings.append(
            "ETSY_CLIENT_ID is set but ETSY_SHARED_SECRET is not — since "
            "2026-02-09 Etsy rejects every request whose x-api-key carries "
            "the keystring alone, so Etsy stays off until the shared secret "
            "(from the app's page at etsy.com/developers/your-apps) is set.")
    # Same trap, and it fails closed: an unparsed value reads as "Commercial
    # Access not granted", so the operator thinks they opened Etsy to every
    # seller while the app is still quietly showing them a pending-review card.
    stray = _flag_set_but_false("ETSY_COMMERCIAL_ACCESS")
    if stray:
        warnings.append(
            f"ETSY_COMMERCIAL_ACCESS={stray!r} is not one of 1/true/yes/on, so "
            f"Etsy is still gated to ETSY_OWNER_EMAILS — which reads the same "
            f"as never setting it.")
    # The tier fails closed the same way, and its typo is the quieter one: a
    # misspelled tier reads as `seller`, so the operator believes their
    # approved app is seating a beta while every named seller but one is
    # still being held back by this app.
    if _ETSY_ACCESS_TIER and _ETSY_ACCESS_TIER.lower() not in ETSY_ACCESS_TIERS:
        warnings.append(
            f"ETSY_ACCESS_TIER={_ETSY_ACCESS_TIER!r} is not one of "
            f"{'/'.join(ETSY_ACCESS_TIERS)}, so Etsy is treated as an "
            f"unapproved seller app — which reads the same as never setting "
            f"it.")
    if _ETSY_APP_SEATS and _etsy_seats_override() is None:
        warnings.append(
            f"ETSY_APP_SEATS={_ETSY_APP_SEATS!r} is not a seat count (a whole "
            f"number, 0 for no ceiling), so the ceiling for the "
            f"{etsy_access_tier()} tier is used instead.")
    # The same dead end, reached from the other side: the roster left empty
    # while Etsy's wall is still up. Naming nobody does not open Etsy to
    # everyone, it stands the gate down (there is no way to tell the owner
    # from anyone else, and guessing locks the operator out of their own
    # shop) — so every seller is waved past this app and refused on Etsy's
    # page instead. Worth a line because it is the one Etsy misconfiguration
    # that looks like success from in here: credentials set, card offered,
    # Connect button live, and a wall nobody here can see.
    if etsy_oauth_ready() and etsy_access_unverified():
        tier = etsy_access_tier()
        who = ("the single Etsy account that registered the keystring"
               if tier == "seller" else
               f"the shops Etsy seated on the {tier} tier")
        warnings.append(
            f"ETSY_OWNER_EMAILS is empty while Etsy is on the {tier} tier, so "
            f"the seller-app gate is inert: everyone is sent to Etsy, and all "
            f"but {who} stop on \"Only the app owner may authorize a seller "
            f"app\" with nothing redirected back. Sellers are warned before "
            f"they leave, but the fix is to name the roster — or to set "
            f"ETSY_ACCESS_TIER=commercial once Etsy grants it.")

    # And the one that puts sellers back in front of Etsy's error page. Naming
    # more sellers than Etsy seats does not seat them: it waves the overflow
    # past THIS app's gate, and Etsy refuses them on its own page, off-site,
    # with nothing redirected back — the exact dead end the gate exists to
    # prevent. Nobody finds that out from the roster, because from in here a
    # named seller and a seated one look identical.
    # Keyed on the gate being up, not just on the list being long: at
    # commercial tier the roster gates nobody, so a stale list left behind
    # there is untidy rather than harmful — and warning about it would train
    # the operator to ignore the line that means something.
    seats = etsy_seat_ceiling()
    if etsy_gate_active() and seats and len(ETSY_OWNER_EMAILS) > seats:
        tier, over = etsy_access_tier(), len(ETSY_OWNER_EMAILS) - seats
        detail = ("a seller app is authorizable by the keystring's owner "
                  "alone" if tier == "seller" else
                  f"Etsy's {tier} tier seats {seats}")
        warnings.append(
            f"ETSY_OWNER_EMAILS names {len(ETSY_OWNER_EMAILS)} sellers and "
            f"{detail}, so {over} of them skip this app's pending card and "
            f"are refused on Etsy's own page instead — the dead end the gate "
            f"exists to prevent. Trim the list, or set ETSY_APP_SEATS if Etsy "
            f"has moved the ceiling.")
    # A Stripe key that is present but is not a SECRET key. Worth its own line
    # now that the secret is read from either of two names: a publishable
    # pk_... sitting in the slot satisfies every "is it configured?" check in
    # the app and then fails at the one moment that matters, when a seller
    # tries to buy tokens.
    if STRIPE_SECRET_KEY and stripe_live_mode() is None:
        warnings.append(
            "The Stripe secret key doesn't start with sk_live_ or sk_test_, so "
            "it isn't a secret key — checkout will fail even though every "
            "readiness check passes. (A publishable pk_... key belongs in "
            "STRIPE_PUBLISHABLE_KEY.)")
    warnings += _marketplace_warnings()
    # Production only: off it, an unset mail provider is the console one on
    # purpose, and a short key is the test suite's. Neither line may name
    # the thing being recovered: /api/health is checked for that word.
    if IS_PRODUCTION:
        mail = mail_status()
        if not mail["configured"]:
            warnings.append(
                "Mail is not set up (missing: " + ", ".join(mail["missing"])
                + "), so a seller locked out of their account cannot get a "
                "reset link: the request answers that it is unavailable.")
        if len(SECRET_KEY.encode()) < 32:
            warnings.append(
                "SECRET_KEY is shorter than 32 bytes. The keys that sign "
                "sessions, connect tickets and OAuth states are derived from "
                "it, and so, while TOKEN_ENCRYPTION_KEY is unset, is the key "
                "that encrypts stored marketplace tokens -- so do not just "
                "replace it: that signs everyone out and disconnects every "
                "marketplace account. Follow the key-custody steps instead.")
        token_key = (TOKEN_ENCRYPTION_KEY or "").strip()
        if token_key:
            import base64
            try:
                usable = len(base64.urlsafe_b64decode(token_key.encode())) == 32
            except ValueError:
                usable = False
            if not usable:
                warnings.append(
                    "TOKEN_ENCRYPTION_KEY is not a Fernet key (32 url-safe "
                    "base64-encoded bytes), so it is ignored and stored "
                    "marketplace tokens stay under the key derived from "
                    "SECRET_KEY. Generate one with Fernet.generate_key().")
    return warnings


for _w in config_warnings():
    log.warning(_w)
