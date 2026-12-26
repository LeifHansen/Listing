"""Marketplace provider contract.

Import-light on purpose: stdlib + pydantic models only, no httpx and no
sqlalchemy, so the registry and the pure per-marketplace mapping modules can
be imported by tests under CI's minimal install (which has neither).

A provider is one marketplace's complete integration behind a uniform
surface: OAuth configuration/connection, a per-user credentials bundle, and
the listing lifecycle (preflight/publish/end). The publish orchestrator in
main.py only ever talks to this surface — everything marketplace-specific
(eBay's Trading-vs-Inventory split, Etsy's PKCE + image uploads, Depop's
partner API) stays inside the provider module that owns it.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Optional, Protocol, runtime_checkable

from ..models import Listing

# How many sellers' access tokens a provider keeps in memory.
TOKEN_CACHE_MAX = 50


def make_room(cache: dict, cap: int = TOKEN_CACHE_MAX) -> None:
    """Trim a {key: (expires_at, token)} cache below `cap` WITHOUT emptying it.

    Emptying it is what the cap used to do, and on a busy instance that threw
    away every other seller's live token the moment one more arrived -- all of
    them then paid a refresh on their next request, together. Expired entries
    go first; past that, whichever expires soonest. (ebay_provider._make_room
    is the same rule for eBay's cache.)
    """
    now = time.time()
    for key in [k for k, (expires, _) in cache.items() if expires <= now]:
        cache.pop(key, None)
    while len(cache) >= cap:
        cache.pop(min(cache, key=lambda k: cache[k][0]), None)


def connection_changed(current: Optional[dict], refreshed_with: str) -> bool:
    """Did the stored connection move while a token refresh was out?

    `current` is the account row read AFTER the refresh came back. Gone or
    cleared is a disconnect; a different refresh token is a reconnect. Either
    way the rotated token this refresh produced belongs to nobody any more.
    """
    return (not current
            or (current.get("refresh_token") or "") != (refreshed_with or ""))


@dataclass
class PublishContext:
    """Everything a provider needs to publish one listing for one user."""
    session_id: str
    listing: Listing
    mode: str                    # "draft" | "live"
    base_url: str                # public origin, for building /media image URLs
    uid: Optional[str]           # logged-in user id, None for anonymous flows
    prev_record: dict            # db.get_listing() snapshot at request time ({} if new)
    # The key this publish is known by in the attempt ledger: the client's
    # Idempotency-Key, "job:<job id>:<listing id>" for a background job, or
    # "" to have one made up (services/publish_attempts.client_key_for).
    attempt_key: str = ""


@dataclass
class PublishOutcome:
    """One marketplace's result for one publish attempt.

    `status` is the marketplace-state this attempt establishes ("published",
    "draft", "ended") — empty when the attempt should not change recorded
    state (errors, imported-draft saves). A failed attempt reports through
    ok=False + message/issues and never rewrites lifecycle state.

    `raw` carries the exact legacy JSON body for single-eBay publishes so the
    orchestrator can return it verbatim — old clients (BulkMode, the iOS
    wrapper) keep seeing byte-identical responses.

    `state` is what the provider wants remembered on the listing's entry for
    its marketplace beyond the lifecycle fields — bookkeeping only it reads
    back, such as Etsy's signature of the photo set it last uploaded. Folded
    in by state.merge_state on a successful attempt and ignored on a failed
    one, so a refusal cannot record a state that was never reached.

    `outcome_unknown` separates the two ways ok=False happens, and they need
    different words: the marketplace REFUSED this listing (a field to fix,
    the seller's move), or the request reached the marketplace and the answer
    never came back (nothing to fix, and the listing may well be live). The
    clients each raise their own UnknownOutcome carrying a flag by that name
    — see services/ebay_trading — and ebay_errors already writes the right
    sentence from it. What was missing is the machine-readable half: without
    it every surface downstream sees an ordinary failure, and the bulk queues
    counted an unanswered publish under "refused" — directly above the one
    action that turns one item into two live listings.
    """
    ok: bool
    listing_id: str = ""
    url: str = ""                # public view URL on the marketplace
    message: str = ""
    dry_run: bool = False
    status: str = ""             # "" | "draft" | "published" | "ended"
    issues: list = field(default_factory=list)   # {target, level, title, fix} dicts
    raw: dict = field(default_factory=dict)
    outcome_unknown: bool = False
    state: dict = field(default_factory=dict)
    # Where the create this publish sent (or found in doubt) stands in the
    # attempt ledger: "confirmed" | "failed" | "unknown" | "pending", and ""
    # when no create was involved (a revise, a draft save, no database).
    # `attempt_id` names the ledger row. See services/publish_attempts.
    attempt_state: str = ""
    attempt_id: str = ""


@runtime_checkable
class MarketplaceProvider(Protocol):
    key: str      # short id used in routes, DB rows, JSON and the UI ("ebay")
    label: str    # display name ("eBay")

    # Optional, read off the provider with getattr defaults: set coming_soon
    # True (plus a one-sentence seller-facing coming_soon_note) while the
    # integration is finished but gated on something outside the deployment —
    # a partner-API application still under review. The roster passes both to
    # the UI, which then says "coming soon" instead of showing the operator's
    # missing-credentials explainer. Ignored once oauth_ready() is true.

    # Also optional, and the mirror image of the above: an access_pending(uid)
    # method (plus an access_pending_note) for when the credentials ARE in
    # place and the marketplace still refuses THIS seller — Etsy's app tiers,
    # which seat a fixed number of shops until Commercial Access is granted.
    # Per-user precisely because some accounts CAN connect while others
    # cannot, and checked before the redirect: the refusal happens on the
    # marketplace's own page, so there is no callback to turn into an error.
    # The note may be a property, since which wait a seller is in can change
    # without the code changing.

    # --- configuration / connection ---
    def oauth_ready(self) -> bool:
        """Operator-side credentials present (the config.py predicate)."""
        ...

    def oauth_missing(self) -> list[str]:
        """Names (never values) of the absent env vars behind oauth_ready."""
        ...

    def authorize_url(self, state: str) -> tuple[str, dict]:
        """(redirect URL, flow secrets to stash in the flow cookie — e.g.
        Etsy's PKCE code_verifier; {} when the flow needs nothing extra)."""
        ...

    def exchange_code(self, code: str, flow: dict) -> dict:
        """Trade the callback code for tokens; returns the account fields to
        persist (refresh_token, external_username, external_id, settings)."""
        ...

    def account_status(self, uid: Optional[str]) -> dict:
        """Connection status for Settings (the /api/{key}/status body)."""
        ...

    def creds_for(self, uid: Optional[str]) -> Optional[dict]:
        """Live per-user credentials bundle, or None when not connected /
        token refresh failed (publishing then falls back to dry-run)."""
        ...

    def disconnect(self, uid: str) -> bool:
        """Clear this user's link to the marketplace. Returns whether it is
        gone — a disconnect reported as done and not done strands the seller
        in a state they cannot leave, since reconnecting is the thing that
        was already failing. Never raises."""
        ...

    def forget_cached_creds(self, uid: str) -> None:
        """Drop any cached access token for this user.

        Called on reconnect: a provider whose cache is keyed by user id (Etsy,
        Depop) would otherwise pair the NEW account's shop id with the OLD
        account's still-unexpired access token. Optional — providers whose
        cache key already changes with the credentials (eBay keys on the
        refresh token) inherit this no-op.
        """

    # --- listing lifecycle ---
    def supports(self) -> dict:
        """Capabilities: {draft, edit, end, auction: bool, max_photos: int}."""
        ...

    def preflight(self, uid: Optional[str], listing: Listing,
                  mode: str) -> list[dict]:
        """Pre-publish checklist; issue dicts in the ebay_errors shape
        {target, level, title, fix} so the editor can jump to fixes."""
        ...

    def publish(self, ctx: PublishContext,
                creds: Optional[dict]) -> PublishOutcome: ...

    def end(self, ctx: PublishContext, creds: dict) -> dict: ...
