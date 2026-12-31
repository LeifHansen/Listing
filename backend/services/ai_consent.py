"""A seller's recorded agreement to have their photos and notes processed by AI.

Nothing of a seller's goes to an AI provider until their account has agreed
to the current list of who receives it. The agreement used to live only in
the browser (one localStorage key, per device, unversioned, never revocable,
never checked by the server). It lives here now:

  * the RECIPIENTS are the AI providers this deployment is actually set up to
    send to, derived from which keys are configured, so the list a seller is
    shown is a superset of what can happen;
  * the VERSION is the policy revision plus a digest of that list, so adding
    a recipient asks everyone again, while removing one asks nobody (an
    agreement covers a list when every current recipient is on it);
  * every answer is an EVENT (grant or revoke), appended to
    db.ai_consent_events with the version, the recipients shown, the
    platform and build that asked, and when; the latest event is the
    account's state, the rest is the record;
  * `check` is what the AI gate (routers/deps.ai_gate) calls on every
    processor route. Reading the record FAILS CLOSED: a database blip is a
    503, never a pass.

Photoroom keeps its own switch and consent (services/bg_removal); it is named
here as optional so the disclosure is complete. Hosting and storage
processors belong in the privacy policy, not in this agreement. The
marketplaces receive a listing only when the seller publishes there, which
is its own explicit act; they are listed for completeness and are not part
of the version, so enabling one does not re-ask anybody.

No FastAPI imports: the router (routers/ai_consent.py) and the gate turn the
exceptions below into responses.
"""
from __future__ import annotations

import hashlib
from typing import Optional

from .. import config, db
from ..errors import StorageUnavailable

# Bump by hand when what the seller is told changes: the wording of the
# disclosure, or the kinds of data a recipient receives. Doing so asks every
# seller again, which is the point.
POLICY_REV = "2026-12"

# Every AI provider this app can send a seller's content to: key, the name a
# seller is shown, what it receives, and the config function that says
# whether this deployment is set up to use it (looked up by name each time,
# so a reloaded or patched config is the one asked). The facts the dialog and
# the privacy policy must state (owner_actions in the ai-guard report).
_PROVIDERS = (
    ("anthropic", "Anthropic (Claude)",
     "Reduced copies of your photos, your notes about the item and the "
     "listing text, to identify the item and write and improve the draft.",
     "anthropic_ready"),
    ("google_gemini", "Google (Gemini)",
     "Reduced copies of your photos and your notes, to identify and price "
     "the item.",
     "google_ai_ready"),
    ("serpapi_google", "Google Search, through SerpApi",
     "A temporary link to one photo of each item, which Google downloads, "
     "and your note about it, to find what the item is and what it sells "
     "for.",
     "serpapi_ready"),
)

_OPTIONAL = (
    {"key": "photoroom", "name": "Photoroom",
     "receives": "Your photo, to remove its background — only if you turn "
                 "on cloud background removal, which asks separately."},
)

_MARKETPLACE_NAMES = {"ebay": "eBay", "etsy": "Etsy", "depop": "Depop"}

# The sentence an app that predates this agreement shows the seller: its
# only field is `detail`.
CONSENT_DETAIL = ("Open Thryft Shop's Account settings to allow AI drafting, "
                  "or update the app.")


class ConsentRequired(Exception):
    """The account has no current agreement. Carries what to show."""

    def __init__(self, disclosure: dict):
        super().__init__(CONSENT_DETAIL)
        self.disclosure = disclosure


class VersionChanged(Exception):
    """The seller agreed to a list that is no longer the current one."""

    def __init__(self, disclosure: dict):
        super().__init__("The list of AI services changed while you were "
                         "reading it. Please review it again.")
        self.disclosure = disclosure


def keys() -> list[str]:
    """The recipients this deployment can send to, sorted."""
    return sorted(key for key, _name, _what, ready in _PROVIDERS
                  if getattr(config, ready)())


def version() -> str:
    """POLICY_REV plus a digest of the current recipients."""
    digest = hashlib.sha256("|".join(keys()).encode()).hexdigest()[:12]
    return f"{POLICY_REV}.{digest}"


def disclosure() -> dict:
    """Everything the consent dialog shows, and the version it is for."""
    current = set(keys())
    return {
        "version": version(),
        "policy_rev": POLICY_REV,
        "recipients": [{"key": key, "name": name, "receives": what}
                       for key, name, what, _ready in _PROVIDERS
                       if key in current],
        "optional": [dict(o) for o in _OPTIONAL],
        "marketplaces": [
            {"key": m, "name": _MARKETPLACE_NAMES.get(m, m),
             "receives": "Your listing and its photos, when you publish "
                         "there."}
            for m in config.marketplaces_enabled()],
    }


def accounts() -> bool:
    """Whether this deployment has accounts at all. Without a database there
    is nobody to sign in and nothing to record (local development and
    self-hosting): the gate then has no one to ask."""
    return db.enabled()


def required() -> bool:
    """Whether an agreement is enforced: accounts exist and the rollout
    switch (AI_CONSENT_REQUIRED) is on."""
    return accounts() and config.AI_CONSENT_REQUIRED


def covers(record: Optional[dict]) -> bool:
    """Whether a recorded event is a current agreement: a grant, under this
    policy revision, naming every recipient there is now."""
    if not record or record.get("action") != "grant":
        return False
    if record.get("policy_rev") != POLICY_REV:
        return False
    return set(keys()) <= set(record.get("recipients") or ())


# Tests that exercise AI routes with a database presume every account has
# agreed, so each of them need not record it (tests/conftest.py,
# `_ai_consent_on_file`). An account's own events, a revoke included, always
# win over the presumption. Never set outside the test suite.
_PRESUME_CONSENT = False


def _latest(user_id: str):
    record = db.ai_consent_latest(user_id)
    if record is db.UNAVAILABLE:
        raise StorageUnavailable(
            "Can't check your AI settings right now — please try again in a "
            "moment.")
    if record is None and _PRESUME_CONSENT:
        return {"action": "grant", "version": version(),
                "policy_rev": POLICY_REV, "recipients": keys(),
                "platform": "test", "build": "", "created_at": ""}
    return record


def status(user_id: Optional[str]) -> dict:
    """What GET /api/ai-consent answers: the disclosure, plus this account's
    standing. Anonymous: needs_login, never granted."""
    out = {**disclosure(), "required": required(), "granted": False,
           "stale": False, "needs_login": not user_id and accounts(),
           "granted_at": None, "granted_version": None,
           "revoked_at": None}
    if not user_id:
        return out
    record = _latest(user_id)
    if record and record.get("action") == "grant":
        out["granted_at"] = record.get("created_at") or None
        out["granted_version"] = record.get("version")
        out["granted"] = covers(record)
        out["stale"] = not out["granted"]
    elif record and record.get("action") == "revoke":
        out["revoked_at"] = record.get("created_at") or None
    return out


def grant(user_id: str, shown_version: str, platform: str = "",
          build: str = "") -> dict:
    """Record the account's agreement to the list the seller was shown.

    `shown_version` is the version the dialog displayed. If the list changed
    since (a provider was added), nothing is recorded and VersionChanged
    carries the new list, so the seller agrees to what will actually
    happen. Idempotent."""
    current = version()
    if (shown_version or "").strip() != current:
        raise VersionChanged(disclosure())
    db.ai_consent_add(user_id, "grant", current, POLICY_REV, keys(),
                      platform=_platform(platform), build=build)
    return status(user_id)


def revoke(user_id: str, platform: str = "", build: str = "") -> dict:
    """Record the account's withdrawal. Idempotent. Every gated request
    after this is refused until the seller agrees again; running jobs see it
    at their next provider call (services/orient checks before each pass)."""
    db.ai_consent_add(user_id, "revoke", version(), POLICY_REV, keys(),
                      platform=_platform(platform), build=build)
    return status(user_id)


def allowed(user_id: Optional[str]) -> bool:
    """Whether this account may have content sent now, as far as consent
    goes. For checks that must not raise (a background pass deciding
    whether to ask at all): a read failure answers False."""
    if not required():
        return True
    if not user_id:
        return False
    try:
        return covers(_latest(user_id))
    except StorageUnavailable:
        return False


def check(user_id: Optional[str]) -> None:
    """Raise ConsentRequired unless the account has a current agreement.
    Raises StorageUnavailable when the record cannot be read (fail closed).
    A no-op while not required()."""
    if not required():
        return
    if not user_id or not covers(_latest(user_id)):
        raise ConsentRequired(disclosure())


def _platform(raw: str) -> str:
    p = (raw or "").strip().lower()
    return p if p in ("ios", "android", "web") else ("other" if p else "")
