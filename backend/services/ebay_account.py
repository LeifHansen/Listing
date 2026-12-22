"""Which eBay account is connected, and what follows from that.

Two questions live here, both of which used to be answered inside request
handlers where nothing could test them:

  * On a reconnect, which of the seller's saved settings still apply? Business
    policy ids and location keys are minted by ONE eBay seller account and
    rejected outright on another, so carrying them across a switch publishes
    listings that fail for a reason no field on screen explains.

  * When eBay refuses to list ANYTHING (error 240), is it something the seller
    can see and clear? The code says only "the listing or seller may be in
    violation of eBay policy", which is four causes in a trench coat. Two of
    them the account APIs will name; for the rest, `probe_block_scope` gets
    eBay to say whether it is refusing the account or the listing's words.

Deliberately importable without backend.main — same rule as sync_guard: the CI
`checks` job installs no image/AI stack, so anything that reaches for main
(and through it Pillow and anthropic) is a test that cannot run there.
"""
from __future__ import annotations

import threading
import time
from typing import Any, Callable, NamedTuple, Optional

from .. import config, ebay_auth, ebay_errors
from ..config import log

# The saved eBay settings that belong to one account. Each is an id eBay
# minted for a specific seller; on any other account it is not just wrong but
# rejected.
ACCOUNT_SCOPED = ("fulfillment_policy_id", "payment_policy_id",
                  "return_policy_id", "merchant_location_key")


class Reconciled(NamedTuple):
    """What one pass against eBay learned about the account-scoped settings.

    changes    -- what to store (empty when everything already matches AND when
                  eBay could not be read; `conclusive` is what tells them apart)
    conclusive -- eBay answered for every account-scoped field
    absent     -- fields eBay positively has NONE of. Nothing can be synced into
                  these; only the seller can create them, on eBay.
    valid      -- {kind: {policy ids this account actually has}}, straight from
                  the lookup this pass already paid for. The account-scoped
                  fields above are not the only place a policy id is stored:
                  a DRAFT carries its own shipping choice, and that one is
                  reconciled nowhere. Handing the set back lets the publish
                  path check it without buying the lookup a second time.
    """
    changes: dict
    conclusive: bool
    absent: list
    valid: dict = {}


def reconcile_account_settings(
        access: str, existing: dict, discovered: dict, *,
        policy_ids: Optional[Callable[[str], dict]] = None,
        location_keys: Optional[Callable[[str], Optional[set]]] = None,
        fill_blanks: bool = True) -> "Reconciled":
    """(what to store for this account, did eBay actually answer).

    A saved choice survives only if it still EXISTS on this account; otherwise
    the auto-discovered default for that slot takes over.

    This used to be decided from the account NAME, which kept every saved id
    whenever the name was unreadable — the common case, because a connection
    made before the identity scope was granted 403s on the identity call. A
    seller switching accounts therefore carried the previous store's shipping,
    payment, return and location ids straight into the new one.

    When eBay can't say what exists (a kind that failed to fetch comes back
    absent, not empty), the saved value is left alone: an outage must never
    silently re-pick a seller's shipping.

    `fill_blanks` also fills an EMPTY slot from the discovered default. That is
    right while connecting — a fresh account needs somewhere to start — and
    wrong everywhere else, because "— none —" is a choice the Settings screen
    offers for all three business policies. A seller who deliberately turns
    their return policy off must not have eBay's first one written back over it
    by a later pass.

    The second return value is the one the caller usually gets wrong. Neither
    lookup RAISES on failure — policy_ids_on_account skips a kind it couldn't
    fetch, location_keys_on_account returns None — so a total eBay outage is
    indistinguishable, from the changes alone, from "everything already
    matches": both produce {}. It is False unless every account-scoped field
    got a definite answer, and only a True licenses a caller to record that
    this account has been checked.
    """
    valid_policies = (policy_ids or ebay_auth.policy_ids_on_account)(access)
    valid_locations = (location_keys or ebay_auth.location_keys_on_account)(access)
    out: dict = {}
    absent: list[str] = []
    conclusive = valid_locations is not None
    for field in ACCOUNT_SCOPED:
        saved = (existing.get(field) or "").strip()
        kind = field[: -len("_policy_id")] if field.endswith("_policy_id") else ""
        known = valid_policies.get(kind) if kind else valid_locations
        if known is None:
            conclusive = False
        elif not known:
            # eBay answered, and the answer is "this account has none of these".
            # Distinct from an unreadable lookup: there is nothing to sync from,
            # and no amount of retrying will produce one. Only the seller can,
            # on eBay.
            absent.append(field)
        if saved and known is not None and saved not in known:
            out[field] = discovered.get(field, "")  # gone from this account
        elif (not saved and fill_blanks and discovered.get(field)
                and (known is None or discovered[field] in known)):
            # Fill the gap -- but never with an id this account provably does
            # not have. `discovered` is a separate lookup and can disagree with
            # `known` (it is derived per-kind and a partial failure leaves a
            # stale value in it); writing one in would recreate, from inside
            # the repair itself, exactly the foreign-id state the repair exists
            # to remove. When known is None we have no opinion, which is the
            # long-standing connect-time behaviour.
            out[field] = discovered[field]
    return Reconciled(out, conclusive, absent, valid_policies)


# How long a verified set of account-scoped ids is trusted before the next
# publish re-checks them against eBay. The check costs three account-API calls;
# at this interval that is a rounding error next to what a publish already
# spends, and it bounds how long a stale id can survive.
VERIFY_TTL = config.env_float("EBAY_POLICY_VERIFY_TTL", 600.0)

_verified: dict[str, float] = {}
_verified_lock = threading.Lock()


def note_verified(uid: str, now: Optional[float] = None) -> None:
    now = time.time() if now is None else now
    with _verified_lock:
        _verified[uid] = now


# Accounts with a check in flight right now. A gate that only read the clock
# let every request that built creds at the same moment, once the TTL lapsed,
# run its own check: the dashboard's insights, metrics, inbox poll and orders
# fire together, each check is four sequential eBay calls at a 30s timeout,
# and each held a threadpool slot for the whole of it. One of them checking
# is the same answer for all of them.
_verifying: set[str] = set()


def claim_verify(uid: str, now: Optional[float] = None,
                 ttl: float = VERIFY_TTL) -> bool:
    """Has this user's account gone long enough without a check -- and the
    right to run it: True for ONE caller at a time. Everyone else goes on
    with the stored settings, exactly as they would inside the TTL.

    Deliberately a plain time gate rather than anything cleverer: the cost of
    checking too often is three cheap API calls, and the cost of checking too
    rarely is every publish rejected by eBay for a reason no field on screen
    explains.

    The winner must release_verify() however the check ends -- an
    inconclusive pass does not start the clock (note_verified is only for a
    pass eBay answered), so the next request tries again."""
    now = time.time() if now is None else now
    with _verified_lock:
        if uid in _verifying or (now - _verified.get(uid, 0.0)) < ttl:
            return False
        _verifying.add(uid)
        return True


def release_verify(uid: str) -> None:
    with _verified_lock:
        _verifying.discard(uid)


# The policy ids each account actually has, from the last verify pass. This
# exists because ACCOUNT_SCOPED is not the whole story: a DRAFT stores its own
# `fulfillment_policy_id` (the editor's and the bulk card's Shipping dropdown),
# and the repair pass has never looked at it. A draft created while another
# eBay account was connected therefore carries that account's policy id for
# ever, and publishes it on every attempt — every listing failing identically,
# on an account whose own API checks all come back clean.
_valid_policies: dict[str, tuple[float, dict]] = {}


def remember_valid_policies(uid: str, valid: dict,
                            now: Optional[float] = None) -> None:
    """Keep what the verify pass already learned, for the publish path."""
    if not uid or not valid:
        return
    with _verified_lock:
        _valid_policies[uid] = (time.time() if now is None else now, valid)


def known_policy_ids(uid: str, kind: str,
                     now: Optional[float] = None) -> Optional[set]:
    """The ids of `kind` this account has, or None for "we don't know".

    None is the important half: an unread or expired answer must leave a saved
    id alone. Replacing a policy the seller chose because we could not reach
    eBay is the same class of bug as keeping a foreign one.
    """
    if not uid:
        return None
    now = time.time() if now is None else now
    with _verified_lock:
        at, valid = _valid_policies.get(uid, (0.0, {}))
    if not valid or (now - at) >= VERIFY_TTL:
        return None
    known = valid.get(kind)
    return known if known else None


def usable_policy_id(uid: str, kind: str, wanted: str, fallback: str) -> str:
    """`wanted` if this account really has it, else `fallback`.

    Only ever downgrades to the account default, and only on a definite
    answer: an id we cannot check is passed through untouched.
    """
    wanted = (wanted or "").strip()
    if not wanted:
        return fallback
    known = known_policy_ids(uid, kind)
    if known is None or wanted in known:
        return wanted
    log.warning("ebay: draft carried a %s policy id this account does not "
                "have (%s) — falling back to the account default", kind, wanted)
    return fallback


# Which account-scoped settings eBay says this seller has NONE of, from the
# last conclusive pass. Cached beside the verify clock and for the same reason:
# it is the answer to "why is this slot still empty after a sync", and the
# publish checklist needs it to tell the seller the truth. "Choose one in
# Settings" is a dead end when the dropdown it points at is empty.
_absent: dict[str, list] = {}


def note_absent(uid: str, fields: list) -> None:
    with _verified_lock:
        _absent[uid] = list(fields)


def absent_for(uid: str) -> list:
    """Fields eBay had none of at the last conclusive pass. Empty when we have
    not looked, which reads the same as "nothing missing" on purpose: an
    unknown must never produce a scary message we cannot stand behind."""
    with _verified_lock:
        return list(_absent.get(uid, ()))


def forget_verified(uid: Optional[str] = None) -> None:
    """Drop the "checked recently" memory — on disconnect, so the next connect
    re-verifies immediately instead of trusting the previous account's pass."""
    with _verified_lock:
        if uid is None:
            _verified.clear()
            _absent.clear()
            _block_scope.clear()
            _valid_policies.clear()
            _accepted_policies.clear()
        else:
            _verified.pop(uid, None)
            _absent.pop(uid, None)
            # A hold belongs to the account that was connected, never to the
            # next one: carrying the verdict across a switch would tell a
            # healthy account it is blocked.
            _block_scope.pop(uid, None)
            # Policy ids belong to the account that was connected even more
            # literally: kept across a switch, they would vet the NEW
            # account's drafts against the OLD account's policies — rewriting
            # a valid choice to a foreign default, which is the exact bug the
            # check exists to prevent, inverted.
            _valid_policies.pop(uid, None)
            _accepted_policies.pop(uid, None)


def settings_were_dropped(save_kwargs: dict, existing: dict) -> bool:
    """True when a saved account-scoped id didn't survive the reconnect.

    That is the tell-tale of a different eBay account even when the account
    name is unreadable — ids are per-account, so losing one means the store
    behind the connection changed.
    """
    return any(existing.get(f) and save_kwargs.get(f, existing.get(f)) != existing.get(f)
               for f in ACCOUNT_SCOPED)


def releasable(data: dict, connected,
               include_unowned: bool = False) -> bool:
    """Should release-foreign-listings unlink this record?

    `connected` is the connected account -- the account row or creds, so its
    immutable `ebay_user_id` can decide -- or, as before, a bare username.

    When the record and the connection both carry an immutable account id,
    that settles it, exactly as listing_sync.owns does: the same id is the
    same seller under any name (a renamed handle released the seller's own
    sold archive), and a different id is another seller whatever the name.

    Otherwise a record STAMPED with some other account (the previous-account
    sentinel included) always releases: its item id belongs to another store.
    A record with NO owner recorded is the hard case — it predates ownership
    stamping, so after a switch the app cannot tell it from the connected
    account's own imports. Only the seller knows whether the store behind it
    is still the one connected, so those release only on their explicit
    say-so (`include_unowned`), and only when the record actually carries an
    eBay identity — a plain local draft has nothing to unlink.
    """
    if isinstance(connected, dict):
        connected_id = (connected.get("ebay_user_id") or "").strip()
        connected_name = (connected.get("ebay_username") or "").strip()
    else:
        connected_id, connected_name = "", (connected or "").strip()
    owner_id = (data.get("ebay_account_id") or "").strip()
    if owner_id and connected_id:
        return owner_id != connected_id
    owner = (data.get("ebay_account") or "").strip()
    if owner and owner != connected_name:
        return True
    if owner or not include_unowned:
        return False
    return bool((data.get("ebay_listing_id") or "").strip()
                or (data.get("marketplaces") or {}).get("ebay"))


# The top-level fields that mirror eBay's entry in `marketplaces`. Cleared
# alongside it, because `source` is what routes a later edit down the Trading
# path and `ebay_listing_id` is what it would aim at. `ebay_account_id` goes
# with the name: it is what ownership is decided on (listing_sync.owns), and
# left behind it made a republish on the new account belong to the old one.
_EBAY_PROJECTION = ("ebay_account", "ebay_account_id", "ebay_listing_id",
                    "source", "view_url", "sku")


def unlink_ebay(data: dict) -> dict:
    """Strip this record's eBay identity, leaving every other marketplace
    exactly as it was. Mutates and returns `data`.

    The eBay entry is removed from `marketplaces` by key. Dropping the whole
    map — which is what this used to do — also deleted the seller's Etsy and
    Depop ids, URLs and statuses. Nothing changes on those marketplaces, so
    the listings stay live and the app simply forgets them; the record still
    looks intact, and the loss only surfaces later as a duplicate publish or
    an update that goes nowhere.
    """
    data.update({name: "" for name in _EBAY_PROJECTION})
    data["image_urls"] = data.get("image_urls") or []
    markets = data.get("marketplaces")
    if isinstance(markets, dict):
        # By key, so a marketplace added after this was written survives too.
        data["marketplaces"] = {k: v for k, v in markets.items() if k != "ebay"}
    return data


# eBay's "this account can't list right now" code. It carries no field to fix
# and repeats on every listing, so the only useful follow-up is to ask what
# the hold actually is.
BLOCKED_CODE = "240"


def publish_block_issues(exc: Exception, creds: Optional[dict], *,
                         listing=None,
                         verify: Optional[Callable[[Any], None]] = None,
                         payments: Optional[Callable[[str], dict]] = None,
                         privileges: Optional[Callable[[str], Optional[dict]]] = None,
                         policies: Optional[dict] = None,
                         catalog: Optional[Callable[[str], dict]] = None,
                         ) -> list[dict]:
    """Issues for a failed publish, and for eBay error 240 a look at WHY.

    A 240 carries no field to fix and repeats on every listing. eBay's own
    wording — "the listing or seller may be in violation of eBay policy" — is
    four causes in a trench coat, and the account-level ones are far more
    common than the wording one. So on a 240 only, ask the two APIs that will
    state a cause plainly:

      * the payments program (onboarding not finished);
      * selling privileges (registration not finished, or a selling limit).

    When neither names a cause the seller is still where they started, so a
    third question goes to eBay itself: `probe_block_scope` re-puts the listing
    with plain wording as a dry run, which creates nothing and settles whether
    a 240 belongs to the account or to this listing's words.

    All of it runs on the failure path only, where a round-trip costs nothing
    and a blind seller costs everything. Every check here is silent on failure:
    a lookup that fails must never skip the others, and nothing invented is
    ever reported as a finding.

    A diagnosis never replaces the rejection — but it does lead it. eBay's 240
    issue is a placeholder ("refused, cause unstated"), and the surfaces that
    have room for one line (a bulk card, the publish toast) show the FIRST
    issue: with the placeholder first, everything learned here was rendered
    invisible exactly where it was needed most.
    """
    issues = ebay_errors.from_trading_error(exc)
    if str(getattr(exc, "code", "")) != BLOCKED_CODE or not creds:
        return issues
    token = creds.get("access_token") or ""
    found: list[dict] = []

    status = ""
    try:
        program = (payments or ebay_auth.fetch_payments_program)(token)
        status = str(program.get("status", "")).upper()
    except Exception as exc2:  # noqa: BLE001 - a diagnosis, never a blocker
        # Falls through to the privileges check rather than returning: this
        # used to `return issues` here, so an unreadable payments call meant
        # the seller learned nothing about registration or limits either.
        log.info("ebay: payments-program check after a 240 failed: %s", exc2)

    try:
        priv = (privileges or ebay_auth.fetch_privileges)(token)
    except Exception as exc3:  # noqa: BLE001 - fetch_privileges already
        log.info("ebay: privileges check after a 240 failed: %s", exc3)
        priv = None

    log.warning("ebay: publish blocked by error %s; payments=%s registered=%s "
                "limit=%s", BLOCKED_CODE, status or "unknown",
                (priv or {}).get("registration_complete", "unknown"),
                (priv or {}).get("selling_limit"))

    # `every_listing` marks the findings that are about the ACCOUNT and so
    # decide every other publish the same way. A bulk publish stops at the
    # first one (DraftsStrip.publishRun): the next nineteen drafts would each
    # spend a real AddItem call, this whole diagnosis again, and a refusal
    # card, to learn the same sentence. The unexplained placeholder, and the
    # probe's "account_words" (account OR something the listing carries), are
    # deliberately not marked -- only a verdict that names the account is.
    if status and status != "OPTED_IN":
        found.append({
            "target": "account", "level": "error", "every_listing": True,
            "title": "This eBay account hasn't finished payments setup",
            "fix": ("Finish it on eBay under Seller Hub → Payments, then "
                    "publish again. The listing itself is fine."),
            "why": ("eBay reports the account as “"
                    + status.replace("_", " ").lower() + "” for managed "
                    "payments, and takes no new listings until bank details "
                    "and identity verification are done."),
        })

    if priv is not None and not priv.get("registration_complete"):
        found.append({
            "target": "account", "level": "error", "every_listing": True,
            "title": "eBay hasn't finished setting this account up to sell",
            "fix": ("Finish it in eBay → My eBay → Selling (usually identity "
                    "or bank verification). The listing itself is fine."),
            "why": ("eBay reports this account's seller registration as "
                    "incomplete, and takes no listings until it's done."),
        })

    limit = (priv or {}).get("selling_limit") or {}
    if limit and _limit_is_exhausted(limit):
        found.append({
            "target": "account", "level": "error", "every_listing": True,
            "title": "This account is at its eBay selling limit",
            "fix": ("Ask eBay to raise it in My eBay → Selling → Monthly "
                    "limits, or wait for a listing to end."),
            "why": ("eBay caps what a new account may list — this one is at "
                    + _limit_words(limit) + ". New listings are refused until "
                    "the cap rises or current listings end."),
        })

    if not found:
        # Nothing eBay's account APIs will state plainly. Ask eBay directly
        # what it would accept — the last question left, and the only one that
        # separates a held account from a listing eBay dislikes the words of.
        scope = probe_block_scope(listing, verify,
                                  uid=str(creds.get("_uid") or ""),
                                  policies=policies)
        swap = None
        if scope in _POLICY_SCOPES:
            # "It's the shipping policy" is only half an answer — the seller
            # still has to guess which policy WOULD work. eBay will say: put
            # the same listing to it on each of the seller's other shipping
            # policies, and the first one it takes is the fix, one tap away.
            swap = find_working_policy(
                listing, verify, policies,
                lambda: (catalog or ebay_auth.list_business_policies)(token))
        if swap:
            found.append(_policy_swap_issue(swap))
        elif scope:
            issue = _scope_issue(scope)
            if scope == "codes":
                # By name, so the editor rings the row (see SpecificsCard).
                issue["fields"] = [row.name.strip() for row
                                   in listing.item_specifics if _is_code(row)]
            found.append(issue)

    # A named cause leads; eBay's unexplained placeholder falls in behind it.
    if found and issues and issues[0].get("placeholder"):
        return found + issues
    return issues + found


# --- "is it the account, or is it this listing?" ----------------------------
#
# Error 240 is the one rejection where that question has no answer in the
# response. It does have an answer at eBay: the Verify* calls validate an item
# exactly as the real call would and create nothing, so putting the SAME
# listing twice — once with its own words, once with plain ones — makes eBay
# state, by contradiction, which half it is refusing.

# Wording with nothing in it for a filter to catch: no brand, no claim, no
# contact details, no markup. If eBay refuses even this, the words are not it.
NEUTRAL_TITLE = "Item for sale"
NEUTRAL_DESCRIPTION = "Item for sale."

# How long an "this account is refusing everything" verdict is reused. Bulk
# publishing is the case that matters: seven drafts failing together would
# otherwise pay for the same two probes seven times over, and the answer is a
# property of the account, not of any one listing.
BLOCK_SCOPE_TTL = config.env_float("EBAY_BLOCK_PROBE_TTL", 300.0)

_block_scope: dict[str, tuple[float, str]] = {}


def _remembered_scope(uid: str, now: Optional[float] = None) -> str:
    if not uid:
        return ""
    now = time.time() if now is None else now
    with _verified_lock:
        at, scope = _block_scope.get(uid, (0.0, ""))
    return scope if scope and (now - at) < BLOCK_SCOPE_TTL else ""


# Verdicts that are a property of the ACCOUNT rather than of one draft, and
# so are safe to reuse across a bulk run. "policies" belongs here because the
# ids come from the account, not the listing: every draft in the run is
# carrying the same three, and re-probing per draft would buy nothing.
_ACCOUNT_WIDE_SCOPES = frozenset({"account", "policies"})


def _remember_scope(uid: str, scope: str, now: Optional[float] = None) -> None:
    """Cache an account-wide verdict only. "It's this listing's title" is true
    of one listing and would be a lie about the next one."""
    if not uid or scope not in _ACCOUNT_WIDE_SCOPES:
        return
    with _verified_lock:
        _block_scope[uid] = (time.time() if now is None else now, scope)


# The business-policy sets eBay has actually TAKEN on a live publish, per
# account. This is the one fact that settles what the "policies" probe below
# cannot: dropping all three policies strips the shipping out of the request
# along with the ids, so eBay accepting that variant says "the policies, OR
# this listing combined with them" — and a batch where five listings went
# live on the very same three ids rules out the first half outright. Telling
# that seller to re-pick their policies sends them to change something that
# works on every other listing.
ACCEPTED_POLICIES_TTL = config.env_float("EBAY_ACCEPTED_POLICIES_TTL", 86400.0)

_accepted_policies: dict[str, dict[tuple, float]] = {}

_POLICY_KINDS = ("fulfillment", "payment", "return")


def _policy_key(policies: Optional[dict]) -> tuple:
    p = policies or {}
    return tuple(str(p.get(f"{k}_policy_id") or "").strip() for k in _POLICY_KINDS)


def note_policies_accepted(uid: str, policies: Optional[dict],
                           now: Optional[float] = None) -> None:
    """eBay listed something on these policy ids, so the ids are good.

    Also retires a cached "the policies are the cause" verdict for the
    account: it was a claim about these ids, and eBay just disproved it.
    """
    key = _policy_key(policies)
    if not uid or not any(key):
        return
    with _verified_lock:
        _accepted_policies.setdefault(uid, {})[key] = (
            time.time() if now is None else now)
        if _block_scope.get(uid, (0.0, ""))[1] == "policies":
            _block_scope.pop(uid, None)


def policies_vouched_for(uid: str, policies: Optional[dict],
                         now: Optional[float] = None) -> bool:
    """Is there evidence these exact ids are fine on their own?

    Either eBay took a listing on them recently, or the last verify pass saw
    every one of them on the account — which rules out the deleted-policy and
    foreign-account causes the "policies" verdict sends the seller after.
    False means unknown, never "they are bad".
    """
    key = _policy_key(policies)
    if not uid or not any(key):
        return False
    now = time.time() if now is None else now
    with _verified_lock:
        at = _accepted_policies.get(uid, {}).get(key, 0.0)
    if at and (now - at) < ACCEPTED_POLICIES_TTL:
        return True
    for kind, pid in zip(_POLICY_KINDS, key):
        if not pid:
            continue
        known = known_policy_ids(uid, kind, now)
        if known is None or pid not in known:
            return False
    return True


def probe_block_scope(listing, verify: Optional[Callable[[Any], None]], *,
                      uid: str = "",
                      policies: Optional[dict] = None) -> Optional[str]:
    """What a 240 is actually about: "account", "title", "wording", or None.

    Two dry runs at most, and only after the account APIs have come up empty:

      1. the listing with plain wording. Still refused -> the ACCOUNT is
         blocked, and no amount of editing will help.
      2. otherwise the listing with its own title and plain description.
         Refused -> the TITLE carries it; accepted -> the description (or an
         item specific) does.

    None whenever eBay answered with anything other than a 240 (a validation
    error the real publish never reached, an outage, a rate limit): an
    inconclusive probe must say nothing at all rather than guess.
    """
    if listing is None or verify is None:
        return None
    remembered = _remembered_scope(uid)
    if remembered == "policies" and policies_vouched_for(uid, policies):
        # A verdict about these ids, cached before eBay took them elsewhere.
        remembered = ""
    if remembered:
        return remembered
    blocked = _refused(verify, plain_wording(listing))
    if blocked is None:
        return None
    if blocked:
        # "Not the words" is NOT the same as "the account". The probe has only
        # varied the wording so far, and a publish carries plenty that isn't
        # words: the business policy ids, the photo URLs, the item specifics,
        # the condition. Any one of those can draw a 240, and calling that an
        # account hold sends the seller to argue with eBay Customer Service
        # about a listing eBay would take the moment one field changed. So
        # keep asking, one field at a time, before blaming the account.
        field = _probe_payload(listing, verify)
        if field == "policies" and policies_vouched_for(uid, policies):
            # The ids are good (eBay took them on another listing, or the
            # account lists every one), so what eBay refuses is THIS listing
            # under them. Not an account-wide fact: never cached.
            field = _probe_this_listing(listing, verify)
            log.warning("ebay: 240 probe — eBay refuses this listing under "
                        "policies it accepts elsewhere (%s)", field)
            return field
        if field:
            _remember_scope(uid, field)
            log.warning("ebay: 240 probe — eBay refuses the listing's %s", field)
            return field
        if field is None:
            # The walk stopped early: eBay started answering with something
            # other than a 240, so the rest of the payload went unasked. Say
            # only what was actually established — the wording is not it —
            # rather than the full "we tried everything" verdict.
            log.warning("ebay: 240 probe — wording ruled out; the rest of the "
                        "payload could not be checked")
            return "account_words"
        _remember_scope(uid, "account")
        log.warning("ebay: 240 probe — the account refuses a plain listing "
                    "with no policies, photos, specifics or condition either")
        return "account"
    # eBay would take this listing with plain wording, so the words are the
    # cause. One more probe says whether the title alone carries it.
    titled = _refused(verify, _reworded(listing, listing.title,
                                        NEUTRAL_DESCRIPTION))
    # Before blaming the description, put the listing back whole: if eBay
    # takes that too, nothing in it is being refused any more.
    scope = ("title" if titled else
             "passes_now" if _refused(verify, listing) is False else "wording")
    log.warning("ebay: 240 probe — verdict on the listing itself: %s", scope)
    return scope


def plain_wording(listing):
    """The same listing with nothing in its words for a filter to catch."""
    return _reworded(listing, NEUTRAL_TITLE, NEUTRAL_DESCRIPTION)


# What a publish carries besides its words, in the order worth suspecting.
# Each entry drops exactly ONE thing from an already-plain listing: eBay
# accepting the result names that thing as the cause, because it is the only
# difference between the two requests.
#
# Policies lead because they are the part of the payload that does not come
# from the draft at all — they are ids stored against the account, and an id
# that belongs to a disconnected account, or to a policy since deleted on
# eBay, is attached to every listing alike. That is exactly the shape of
# "every publish fails identically while the listings themselves are fine".
_PAYLOAD_PROBES: tuple[tuple[str, dict], ...] = (
    ("policies", {"with_policies": False}),
    ("photos", {"with_photos": False}),
    ("specifics", {"listing": {"item_specifics": []}}),
    ("condition", {"listing": {"condition_description": ""}}),
)


def _probe_payload(listing, verify: Callable[..., None],
                   probes: tuple = _PAYLOAD_PROBES) -> Optional[str]:
    """The first non-word part of the publish eBay stops refusing without.

    Three answers, and they must stay distinct — conflating the last two is
    how an app ends up telling a seller their account is held when all it
    established was that the title was innocent:

      "policies" / "photos" / ...  eBay accepted the listing without it
      ""                           it refused every variant: the account
      None                         the walk could not finish, so the rest of
                                   the payload is simply unknown

    An inconclusive answer (eBay replying with something other than a 240,
    or a verifier too old to vary the field) leaves that one part unknown and
    the walk goes on to the next.
    """
    plain = plain_wording(listing)
    unanswered = False
    for field, how in probes:
        candidate = plain
        overrides = how.get("listing")
        if overrides:
            overrides = overrides(plain) if callable(overrides) else overrides
            if all(getattr(plain, k, None) == v for k, v in overrides.items()):
                # Nothing there to drop. The same request again would answer
                # nothing, and an acceptance would blame an empty field.
                continue
            try:
                candidate = plain.model_copy(update=dict(overrides))
            except Exception as exc:  # noqa: BLE001 - a diagnosis, never a blocker
                log.info("ebay: 240 probe could not vary %s: %s", field, exc)
                unanswered = True
                continue
        kwargs = {k: v for k, v in how.items() if k != "listing"}
        refused = _refused(verify, candidate, **kwargs)
        if refused is None:
            # One question eBay wouldn't answer. That is a gap in THIS
            # dimension, not a reason to abandon the others: aborting the walk
            # on the first unanswerable probe is how a seller whose photos
            # were the problem got told the cause was unknown, because the
            # policies question ahead of it came back muddled.
            unanswered = True
            continue
        if not refused:
            return field
    return None if unanswered else ""


# Product codes: item specifics eBay looks up in its own catalog.
_CODE_NAMES = frozenset({"upc", "ean", "isbn", "gtin", "mpn"})


def _is_code(row) -> bool:
    name = str(getattr(row, "name", "") or "").strip().lower()
    return name in _CODE_NAMES and bool(str(getattr(row, "value", "") or "").strip())


def _without_codes(listing) -> dict:
    return {"item_specifics": [row for row in listing.item_specifics
                               if not _is_code(row)]}


def _other_weight(listing) -> dict:
    """The same package at an ordinary, different weight. Changed rather than
    removed: with no weight at all eBay asks for one instead of answering."""
    total = (float(getattr(listing, "package_weight_lb", 0) or 0) * 16
             + float(getattr(listing, "package_weight_oz", 0) or 0))
    if total <= 0:
        return {}
    return {"package_weight_lb": 1.0 if total > 24 else 2.0,
            "package_weight_oz": 0.0}


# What is asked once the policies are known to be good: each part of THIS
# listing in turn, with the policies left on. "eBay takes it without the
# policies" used to end the walk, so none of these was ever asked about and
# the seller was told, as fact, that it was the package weight.
#
# Codes go ahead of the specifics as a whole: most categories require some
# specifics, so dropping them all makes eBay ask for those instead of
# answering, while the codes come off cleanly.
_LISTING_PROBES: tuple[tuple[str, dict], ...] = (
    ("international", {"with_international": False}),
    ("codes", {"listing": _without_codes}),
    ("photos", {"with_photos": False}),
    ("specifics", {"listing": {"item_specifics": []}}),
    ("condition", {"listing": {"condition_description": ""}}),
    ("weight", {"listing": _other_weight}),
)


def _probe_this_listing(listing, verify: Callable[..., None]) -> str:
    """Which part of this listing eBay refuses under policies it takes on
    others: "passes_now", one of _LISTING_PROBES, or "policies_listing" when
    none of them on its own makes the difference.
    """
    # The control. Every verdict below reads an acceptance as "the part I
    # changed was the cause", which is only true while eBay still refuses the
    # listing unchanged.
    if _refused(verify, listing) is False:
        return "passes_now"
    return _probe_payload(listing, verify, _LISTING_PROBES) or "policies_listing"


def _reworded(listing, title: str, description: str):
    """The same listing with different words — nothing else touched, so the
    probe differs from the real publish in exactly one dimension."""
    return listing.model_copy(update={"title": title, "description": description})


def _refused(verify: Callable[..., None], candidate, **kwargs) -> Optional[bool]:
    """Did eBay refuse this listing WITH A 240? None = it said something else.

    `kwargs` reach the verifier, which is what attaches the business policies
    and the photo URLs — the two parts of a publish that are not fields on the
    draft and so cannot be varied by editing it.
    """
    try:
        verify(candidate, **kwargs) if kwargs else verify(candidate)
    except TypeError as exc:
        # A verifier that predates the payload probes. Skip the question
        # rather than read its refusal to answer as eBay's verdict.
        log.info("ebay: 240 probe skipped (%s)", exc)
        return None
    except Exception as exc:  # noqa: BLE001 - a diagnosis, never a blocker
        code = str(getattr(exc, "code", "") or "")
        # ANY 240 in the response, not just the first error. Dropping a field
        # to ask about it routinely makes eBay add a SECOND complaint (take
        # the business policies away and it wants a shipping service), and
        # eBay is free to put that one first — at which point reading `code`
        # alone says "not a 240" about a response that plainly contains one.
        codes = getattr(exc, "codes", None)
        if code == BLOCKED_CODE or (codes and BLOCKED_CODE in codes):
            return True
        log.info("ebay: 240 probe inconclusive (code=%s): %s", code or "?", exc)
        return None
    return False


# The verdicts that name the business policies. Each sends the seller to change
# a policy, so each is worth one more question to eBay: WHICH of the seller's
# own shipping policies would it take this listing on? See find_working_policy.
_POLICY_SCOPES = frozenset({"policies", "policies_listing"})

# How many of the seller's other shipping policies get asked about. One dry
# run each, on the failure path only; a seller with a dozen policies needs one
# that works, not a survey of all twelve.
MAX_POLICY_SWAPS = 5


def find_working_policy(listing, verify: Optional[Callable[..., None]],
                        policies: Optional[dict],
                        load_catalog: Callable[[], dict]) -> Optional[dict]:
    """The seller's own shipping policy eBay WOULD take this listing on.

    {"id", "name", "current_name"}, or None when there is no other policy,
    eBay refused every one asked about, or the question could not be put.

    The listing goes to eBay's dry-run call exactly as the real publish sent
    it — its own wording, photos and specifics — with only the shipping policy
    id changed. So a yes here is not a guess: it is eBay saying this listing
    goes live on that policy, which is what lets the app offer it as a single
    "use this and publish" tap instead of a paragraph about package sizes.
    """
    if listing is None or verify is None:
        return None
    current = {k: v for k, v in (policies or {}).items()}
    current_id = str(current.get("fulfillment_policy_id") or "").strip()
    try:
        catalog = load_catalog() or {}
    except Exception as exc:  # noqa: BLE001 - a diagnosis, never a blocker
        log.info("ebay: couldn't list shipping policies to try: %s", exc)
        return None
    shipping = [p for p in (catalog.get("fulfillment") or [])
                if isinstance(p, dict) and str(p.get("id") or "").strip()]
    names = {str(p["id"]).strip(): str(p.get("name") or "").strip()
             for p in shipping}
    # Domestic-only policies first: when the one that failed reaches abroad,
    # the likeliest policy eBay takes is one that doesn't. Stable, so the
    # seller's own order decides among the rest.
    shipping.sort(key=lambda p: bool(p.get("international_shipping")))
    tried = 0
    for p in shipping:
        pid = str(p["id"]).strip()
        if pid == current_id:
            continue
        if tried >= MAX_POLICY_SWAPS:
            break
        tried += 1
        swapped = {**current, "fulfillment_policy_id": pid}
        if _refused(verify, listing, use_policies=swapped) is False:
            log.warning("ebay: 240 — eBay takes this listing on shipping "
                        "policy %s where it refused %s", pid, current_id or "?")
            return {"id": pid, "name": names.get(pid) or "",
                    "current_name": names.get(current_id) or ""}
    if tried:
        log.info("ebay: 240 — none of %d other shipping policies helped", tried)
    return None


def _quoted(name: str, limit: int = 40) -> str:
    """A policy name, short enough for a button, in curly quotes."""
    name = " ".join((name or "").split())
    if len(name) > limit:
        name = name[:limit].rstrip(" ,.-(") + "…"
    return f"“{name}”"


def _policy_swap_issue(swap: dict) -> dict:
    """The finding when eBay named, by accepting it, a policy that works."""
    alt = _quoted(swap.get("name") or "") if swap.get("name") else "another of your shipping policies"
    cur = swap.get("current_name") or ""
    return {
        "target": "shipping", "level": "error",
        "title": (f"eBay won't take this on your {_quoted(cur)} shipping policy"
                  if cur else "eBay won't take this on its shipping policy"),
        "fix": (f"We checked with eBay (nothing was listed): it takes this "
                f"listing on {alt}."),
        "action": {
            "kind": "use_policy",
            "field": "fulfillment_policy_id",
            "value": swap["id"],
            "label": (f"Switch to {alt} and publish" if swap.get("name")
                      else "Switch shipping policy and publish"),
        },
    }


def _scope_issue(scope: str) -> dict:
    """The finding for one probe verdict. The title says what eBay refuses;
    `fix` says, in a sentence or two, how we know and what to change."""
    if scope == "policies":
        return {
            "target": "policies", "level": "error",
            "title": "eBay is refusing this listing's business policies",
            "fix": ("It went through without your business policies. Re-pick them "
                    "in Settings → Shipping and Returns & payment."),
        }
    if scope == "international":
        return {
            "target": "shipping", "level": "error",
            "title": "eBay won't take this listing with International Shipping on",
            "fix": ("eBay won't ship this item abroad. Pick a domestic-only "
                    "shipping policy, or turn off International Shipping in "
                    "Settings."),
        }
    if scope == "policies_listing":
        return {
            "target": "shipping", "level": "error",
            "title": "eBay won't take this listing on its current policies",
            "fix": ("The policies work on your other listings, and we couldn't "
                    "pin it to one part of this one. Ask eBay Customer "
                    "Service about error 240 on it."),
        }
    if scope == "passes_now":
        return {
            "target": "generic", "level": "error",
            "title": "eBay refused this once, but its check passes now",
            "fix": ("We put the same listing to eBay again (nothing was listed) "
                    "and it was accepted. Publish again without changing "
                    "anything."),
        }
    if scope == "codes":
        return {
            "target": "specifics", "level": "error",
            "title": "eBay is refusing this listing's product code",
            "fix": ("It went through without the UPC or part number. Check it "
                    "against the tag, or clear it."),
        }
    if scope == "weight":
        return {
            "target": "shipping", "level": "error",
            "title": "eBay won't take this package weight on its shipping policy",
            "fix": ("It went through at a different weight. Check the weight, or "
                    "pick a shipping policy that covers it."),
        }
    if scope == "photos":
        return {
            "target": "photos", "level": "error",
            "title": "eBay is refusing this listing's photos",
            "fix": ("It went through without the photos. Re-upload them, or drop "
                    "the last one you added."),
        }
    if scope == "specifics":
        return {
            "target": "specifics", "level": "error",
            "title": "eBay is refusing this listing's item specifics",
            "fix": ("It went through without the item specifics. Clear any brand "
                    "names, claims or links in them."),
        }
    if scope == "condition":
        return {
            "target": "condition", "level": "error",
            "title": "eBay is refusing this listing's condition note",
            "fix": ("It went through without the condition note. Remove any "
                    "authenticity, grading or guarantee claims."),
        }
    if scope == "account_words":
        return {
            "target": "account", "level": "error",
            "title": "eBay is refusing this listing, and not over its wording",
            "fix": ("Rewording won't help. Press “Ask eBay why” to check again, or "
                    "ask eBay Customer Service about error 240."),
        }
    if scope == "account":
        return {
            "target": "account", "level": "error", "every_listing": True,
            "title": "eBay is refusing every listing from this account",
            "fix": ("It was refused even with no business policies, photos or "
                    "specifics — an account hold. Clear anything flagged in My eBay "
                    "→ Selling, or ask eBay Customer Service about error 240."),
        }
    if scope == "title":
        return {
            "target": "title", "level": "error",
            "title": "eBay is refusing this listing's title",
            "fix": ("Brand names and claims like “authentic” or “rare” are the "
                    "usual cause. Reword the title."),
        }
    return {
        "target": "description", "level": "error",
        "title": "eBay is refusing this listing's wording",
        "fix": ("Not the title — check the description and item specifics for "
                "brand claims, contact details or links."),
    }


def _as_number(value) -> Optional[float]:
    """eBay sends the limit amount as a STRING ("500.0"). Anything unparseable
    is None, which every caller reads as "no usable number" rather than 0 —
    a limit we cannot read must never be reported as exhausted."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _limit_is_exhausted(limit: dict) -> bool:
    """True only when eBay gave a number and that number is zero.

    Deliberately strict. A missing or unreadable figure is not a cap of
    nothing, and telling a seller they are at a limit they are not at sends
    them to argue with eBay support over a message this app invented.
    """
    quantity = _as_number(limit.get("quantity"))
    amount = _as_number(limit.get("amount"))
    return quantity == 0 or amount == 0


def _limit_words(limit: dict) -> str:
    parts = []
    quantity = _as_number(limit.get("quantity"))
    amount = _as_number(limit.get("amount"))
    if quantity is not None:
        parts.append(f"{int(quantity)} item" + ("" if quantity == 1 else "s"))
    if amount is not None:
        parts.append(f"{amount:g} {limit.get('currency') or ''}".strip())
    return " / ".join(parts) if parts else "its cap"
