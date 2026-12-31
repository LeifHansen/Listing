"""Bi-directional sync between the seller's eBay store and this app.

eBay -> app (import): every ACTIVE listing on the account is pulled in via the
Trading API (see ebay_trading) and stored as a normal listing record, so the
app shows the seller's WHOLE store — not just what it created. Imported records
carry source="ebay" and eBay's item id.

app -> eBay (push): edits to an imported listing go back out through the
Trading API's ReviseItem, because those listings aren't Inventory-API managed.
Listings this app created keep using the Inventory API path in services/ebay.

The record id for an imported listing is "ebay-<itemId>", which is stable
across syncs (so re-importing updates in place instead of duplicating) and can
never collide with a session id.

A listing that finishes WITHOUT selling does not pile up. eBay's ended items
are never mirrored in, and an ended record is removed rather than kept for
ever — but on a clock that depends on whose work it is:

  * A MIRROR (`ebay-<item>`, this sync's own row, no photos the seller added
    here) goes at once. There is nothing in it that is not still on eBay, and
    eBay stops serving its photos a few weeks after the item ends — those are
    the blank cards that piled up.
  * A listing THIS APP created — its photos on the volume, the AI's copy, a
    relist to make from it — is kept for ENDED_GRACE_DAYS and removed after
    that. The grace period is the whole point: nothing the seller made is
    deleted by a background sweep the same day it ends.

See `drop_ended` for what a removal costs and why the ending behind it has to
be definitive. Sold listings are unaffected: a sale is the archive this app
exists to keep.

Every function is best-effort about individual listings: one bad item logs and
is skipped rather than failing the whole sync.
"""
from __future__ import annotations

import copy
import os
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

from .. import db, ebay_auth, objstore, storage
from ..config import log
from ..errors import StorageUnavailable
from ..models import Listing
from .dirty_fields import TRACKED
from . import (ebay_account, ebay_trading, ebay_video, inventory_mirror,
               listing_api_route, listing_shadow, notifications, offsite,
               publish_guard, recommender, sync_merge, taxonomy)
from .ebay_trading import (ITEM_STATE_KEY, AlreadyListedError, TradingError,
                           UnknownOutcome)

# Listing fields the seller owns in THIS app. On a re-sync we refresh the
# live/market facts from eBay but keep everything else the record already has,
# so a local edit isn't silently reverted by a background sync.
_LIVE_FIELDS = ("price", "quantity", "watch_count", "sold_quantity",
                "view_url", "image_urls",
                # eBay's own answer about the listing's SHAPE, and it can
                # change both ways: a seller who adds variations must have
                # the record quarantined, and one who removes them must get
                # it back. Left out of this list it would only ever latch on,
                # so a listing fixed on eBay would stay read-only here for
                # good.
                "has_variations")
# `videos` is deliberately NOT a live field, unlike image_urls beside it.
#
# GetItem reports a video only once eBay's moderation has passed it, and that
# takes up to 48 hours — so for the whole of that window eBay's answer to
# "what videos does this listing have" is "none", and refreshing from it would
# delete the record of a video that is on its way up: the id, the local file,
# and any chance of the next publish naming it. The listing on eBay is never
# harmed either way (a revise carries <VideoDetails> only when the seller
# edited it), so the cost of keeping the local copy is that a video added in
# Seller Hub is not shown here, and the cost of not keeping it is losing one
# the seller just uploaded.
# Detail fetches run a few at a time: each listing is its own GetItem round
# trip, so a 300-item store takes minutes when they run one after another —
# long enough for the browser to give up on the request. Small pool, because
# eBay rate-limits per-account calls.
_FETCH_WORKERS = int(os.getenv("EBAY_SYNC_WORKERS", "6") or "6")


def record_id(item_id: str) -> str:
    return f"ebay-{item_id}"


def seller_record_id(item_id: str, user_id: str) -> str:
    """The mirror id for an item whose plain `ebay-<item>` id another app
    login already holds: the same eBay store connected to two accounts (a
    seller who signed up twice, once with Apple and once with email). The
    storage layer refuses to write one seller's listing into another's row,
    so the second account gets its own record instead of nothing --
    `ebay-<item>-<first 8 of its user id>`, 33 characters at most. It still
    starts with "ebay-", so everything that recognises a mirror still does,
    and later syncs find it by the item id it carries."""
    tag = "".join(c for c in str(user_id or "") if c.isalnum())[:8]
    return f"ebay-{item_id}-{tag}" if tag else record_id(item_id)


def mirror_item_id(rid: str) -> str:
    """The eBay item id inside a mirror id, of either shape above."""
    rest = str(rid or "")
    rest = rest[len("ebay-"):] if rest.startswith("ebay-") else rest
    return rest.split("-", 1)[0]


def is_imported(listing: Listing | dict) -> bool:
    source = (listing.get("source") if isinstance(listing, dict)
              else getattr(listing, "source", ""))
    return (source or "").lower() == "ebay"


# Stamped on a record when the account it belonged to could not be named. A
# connection made before the identity scope was granted 403s on the identity
# call, so a switch away from it is visible (the saved policy ids stop
# existing) while the account behind it never was. It is deliberately not a
# username: no account can ever match it, which is the point for reads — a
# sweep must not re-confirm those listings under whoever is connected now.
#
# It is NOT evidence that the seller is on a different account, only that we
# cannot prove they are on the same one, so nothing that refuses a write the
# seller explicitly asked for may act on it. `named_account_of` is the reader
# for those callers; `account_of` keeps the raw value for scoping.
UNKNOWN_ACCOUNT = "previous account"


def account_of(listing: Listing | dict) -> str:
    """The eBay account a record's item id lives on ("" = not recorded)."""
    value = (listing.get("ebay_account") if isinstance(listing, dict)
             else getattr(listing, "ebay_account", ""))
    return (value or "").strip()


def named_account_of(listing: Listing | dict) -> str:
    """The owning account when it has a real name, "" otherwise.

    Callers that block an action on "this belongs to someone else" need a name
    they can show and compare. UNKNOWN_ACCOUNT is neither: it reads as a
    username in a sentence ("belongs to @previous account") and it can never
    equal the connected one, so treating it as a rival account refuses every
    publish of an imported listing, forever, with no way back.
    """
    owner = account_of(listing)
    return "" if owner == UNKNOWN_ACCOUNT else owner


def account_id_of(listing: Listing | dict) -> str:
    """The IMMUTABLE eBay account id a record is stamped with ("" = none).

    Records written before this field existed have only `ebay_account`, the
    seller's mutable username. See `owns` for how the two are combined.
    """
    value = (listing.get("ebay_account_id") if isinstance(listing, dict)
             else getattr(listing, "ebay_account_id", ""))
    return (value or "").strip()


def _identity(account) -> tuple[str, str]:
    """(immutable id, username) from whatever the caller holds.

    Accepts a creds bundle, an account row, or a bare username string — the
    call sites hold different things and none of them should have to care.
    """
    if isinstance(account, dict):
        return ((account.get("ebay_user_id") or "").strip(),
                (account.get("ebay_username") or "").strip())
    return "", (account or "").strip()


def owns(listing: Listing | dict, account) -> bool:
    """True when this record may be READ on `account`'s behalf.

    Ownership is decided on eBay's immutable userId whenever both sides carry
    one, with no username fallback: a username agreeing does not rescue an id
    that disagrees, because handles get renamed and re-registered.

    A record stamped with an immutable id is never matched by a caller who
    has none. That closes the fail-open that mattered most — a connected
    account whose identity could not be read (the identity scope 403s on
    older connections) used to match EVERY record, and since GetItem answers
    for any seller's item, a status sweep then re-confirmed another account's
    listings as live under this one.

    Records that predate immutable ids fall back to the username, which is
    all they have. Refusing those outright would strand sellers who did
    nothing wrong, so they stay readable.
    """
    owner_id = account_id_of(listing)
    caller_id, caller_name = _identity(account)
    if owner_id:
        return bool(caller_id) and owner_id == caller_id
    owner_name = account_of(listing)
    if owner_name == UNKNOWN_ACCOUNT:
        # "We could not name the account" must never match whoever is
        # connected now — that is the sentinel's entire purpose.
        return False
    return not owner_name or not caller_name or owner_name == caller_name


def matchable(listing: Listing | dict, account) -> bool:
    """True when this record may be MATCHED to an item the connected account's
    own selling lists just returned.

    Wider than `owns`, and only here. `owns` answers "may this record be read
    as this account's?" from the account LABEL, and it refuses whatever it
    cannot prove: a record stamped with an immutable id when the caller has
    none (an eBay connection that could not read its own identity), and the
    UNKNOWN_ACCOUNT sentinel outright. Both of those the app stamps on a
    seller's OWN listings -- so the sync could not see them, imported each one
    again as `ebay-<item>`, and the seller watched a listing they made appear
    a second time as an eBay one. On every sync, with nothing able to clean it
    up, because the cleanup could not see the record either.

    The question here is a different one, and the item id answers it: eBay's
    active, ended and sold lists belong to the CONNECTED account, and an item
    id names exactly one listing on exactly one seller's account. A local
    record carrying that id IS that listing, whatever stale label it holds --
    and the sync stamps the account it actually came back from, so the label
    is repaired rather than trusted.

    What stays refused is a disagreement that can be PROVED: a record stamped
    with one immutable id and a caller holding another are two different
    sellers, and no item id makes them the same one.
    """
    if owns(listing, account):
        return True
    owner_id = account_id_of(listing)
    caller_id, _caller_name = _identity(account)
    return not (owner_id and caller_id and owner_id != caller_id)


def _is_blank(value) -> bool:
    """True for a field the seller has never filled in.

    Deliberately NOT a plain falsiness test: `0`, `0.0` and `False` compare
    equal to each other in Python, so a blanket "falsy means empty" check would
    treat a real zero (a free item, an unchecked flag) as missing and let a
    sync overwrite it."""
    if value is None:
        return True
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return value == 0
    return len(value) == 0 if hasattr(value, "__len__") else False


def _reconcile(prior: Optional[dict], merged: dict, fresh: dict) -> dict:
    """Three-way reconcile `merged` against eBay, and re-baseline the shadow.

    `_merge` above is the legacy field-precedence pass and stays as the
    starting point; this decides the content fields it deliberately leaves
    alone, using the shadow of what eBay last said.

    Best-effort: a record that cannot be reconciled keeps exactly what
    `_merge` produced, which is the behaviour that shipped before. Losing a
    remote edit is bad; failing an entire store import over one odd record is
    worse.
    """
    shadow = (prior or {}).get("remote_shadow") or None
    try:
        local = Listing(**{k: v for k, v in merged.items()
                           if k in Listing.model_fields})
        result = sync_merge.three_way(local, shadow, fresh)
    except Exception as exc:  # noqa: BLE001 - never fail a whole import
        log.info("sync: could not reconcile %s: %s",
                 fresh.get("ebay_listing_id") or "?", exc)
        return merged
    out = result.listing.model_dump()
    # A markdown the seller made in Seller Hub or the eBay app arrives HERE
    # and nowhere else — `price` is one of the fields eBay owns on a re-sync.
    # Unstamped, the dashboard would go on telling a seller who has just cut
    # their prices somewhere else to cut them, which is the same loop the
    # in-app button had. Derived from the price we held before this sync, so
    # nothing eBay says can invent one.
    out["price_lowered_at"] = recommender.price_drop_stamp(
        prior or {}, out.get("price"))
    # The new base: what eBay is telling us right now. Written whether or not
    # anything changed, so the next sync compares against the latest agreement.
    out["remote_shadow"] = sync_merge.shadow_from(fresh)
    out["conflicts"] = result.conflicts
    if result.conflicts:
        log.info("sync: %s has %d field(s) changed on both sides: %s",
                 fresh.get("ebay_listing_id") or "?", len(result.conflicts),
                 ", ".join(sorted(result.conflicts)))
    return out


def _as_stored_now(record: dict) -> dict:
    """`record` as the database holds it NOW, not as this pass first read it.

    A sync reads the store once and then spends minutes asking eBay about one
    listing at a time -- and the app starts one by itself when it opens, so
    the seller is usually editing while it runs. Merging eBay's answer into
    the copy read at the start and writing THAT back put the early copy over
    whatever was saved since: a new title, a cost price, an edit waiting for
    "Update on eBay" (and its dirty marks). Re-reading right before the write
    shrinks that window from minutes to the write itself. Closing it outright
    needs a locked merge that can also keep the row's eBay start time as its
    updated_at, which db.mutate_listing_data does not offer.

    Falls back to `record` -- what this wrote from before -- when the store
    cannot answer, has no such row any more, or cannot read one row at all.
    A failed read is never a reason to skip a sync write.
    """
    read = getattr(db, "get_listing_strict", None)
    rid = str(record.get("id") or "")
    if not callable(read) or not rid:
        return record
    try:
        now = read(rid)
    except Exception as exc:  # noqa: BLE001 - the snapshot is the fallback
        log.info("sync: couldn't re-read %s before writing it: %s", rid, exc)
        return record
    if isinstance(now, dict) and isinstance(now.get("listing"), dict):
        return now
    return record


# How many times a sync write is composed again after somebody wrote the row
# between this pass's read and its write.
_WRITE_TRIES = 3


def _write_guarded(rid: str, record: Optional[dict], compose, *,
                   status, user_id: str, when=None):
    """Write what `compose` makes of `record`, never over a newer revision.

    `compose(record)` returns the document to write, or None to write
    nothing. When `record` carries its revision -- every row the database
    hands back does -- the write lands only on that revision, and when
    somebody wrote the row in between (the seller saving from the editor
    while a sync runs, which is the normal case: the app starts one when it
    opens), `compose` runs again on the row as it is now instead of writing
    the copy it read back over theirs. A record without one (a test's
    stand-in store) is written as before. `status` and `when` may be
    callables of the record and of the composed document.

    Returns (the write's answer or None when `compose` declined, the
    document composed last, the record it was composed from).
    """
    answer, data = None, None
    for _ in range(_WRITE_TRIES):
        data = compose(record)
        if data is None:
            return None, None, record
        kwargs = {}
        stamp = when(data) if callable(when) else when
        if stamp is not None:
            kwargs["when"] = stamp
        rev = (record or {}).get("rev")
        guarded = isinstance(rev, int) and not isinstance(rev, bool)
        if guarded:
            kwargs["expect_rev"] = rev
        answer = db.upsert_listing(
            rid, data,
            status=status(record) if callable(status) else status,
            user_id=user_id, **kwargs)
        conflict = getattr(db, "RevisionConflict", None)
        if not (guarded and conflict is not None
                and isinstance(answer, conflict)):
            return answer, data, record
        if answer.record is None:
            log.info("sync: %s was deleted while this pass worked on it; "
                     "not writing it back", rid)
            return answer, data, record
        log.info("sync: %s changed while this pass worked on it; merging "
                 "again over the row as it is now", rid)
        record = answer.record
    return answer, data, record


def _writes_are_checked() -> bool:
    """Whether a write's answer means anything: with a database it says
    whether the row landed, without one every write answers False. (A test's
    stand-in store that does not say is treated as the latter, which is how
    the import treated every answer before it read them.)"""
    enabled = getattr(db, "enabled", None)
    return bool(enabled()) if callable(enabled) else False


def _held_by_another_seller(rid: str, user_id: str) -> bool:
    """True when `rid` is a row another app login owns."""
    read = getattr(db, "get_listing_strict", None)
    if not callable(read):
        return False
    try:
        rec = read(rid)
    except Exception:  # noqa: BLE001 - unknown is not "someone else's"
        return False
    return (isinstance(rec, dict) and bool(rec.get("user_id"))
            and rec["user_id"] != user_id)


def _merge(existing: Optional[dict], fresh: dict, *, own_source: bool = False) -> dict:
    """Fresh eBay data merged over an existing record.

    A first import takes everything. A re-sync only refreshes the fields eBay
    owns (price, quantity, counters, photos) plus anything still blank locally
    — otherwise a sync would wipe the seller's in-app edits.

    `own_source` keeps the record's own source, for a listing this app
    published rather than imported. Those published through the Inventory API
    carry no source, and stamping "ebay" on them would route later edits to
    Trading's ReviseItem — which eBay refuses for inventory-based listings.
    """
    if not existing:
        return fresh
    merged = dict(existing)
    # Once there is a shadow, the TRACKED live fields (price, quantity,
    # image_urls) are the three-way merge's to decide (see _reconcile).
    # Copied from eBay here, a price saved for the next revise was replaced
    # with eBay's while its dirty mark stayed -- so that revise sent eBay its
    # own old price -- and a price changed on both sides never became a
    # conflict.
    #
    # With no shadow yet -- a listing this app published, until the first
    # sync after it writes one -- there is nothing to merge three ways, but
    # a field the seller marked dirty is still an edit waiting for "Update
    # on eBay", and taking eBay's value for it reverted the edit while the
    # mark stayed. Those stay the seller's; an unmarked one takes eBay's
    # live value as before.
    if existing.get("remote_shadow"):
        reconciled = TRACKED
    else:
        marked = set(existing.get("dirty_fields") or ())
        reconciled = tuple(f for f in TRACKED if f in marked)
    for key in _LIVE_FIELDS:
        if key in fresh and key not in reconciled:
            merged[key] = fresh[key]
    for key, value in fresh.items():
        if key in _LIVE_FIELDS:
            continue
        # An app record's blank source is meaningful (Inventory-API path), so
        # it's the seller's, not a gap for eBay's "ebay" to fill.
        if own_source and key == "source":
            continue
        if _is_blank(merged.get(key)) and not _is_blank(value):
            merged[key] = value
    if not own_source:
        merged["source"] = "ebay"
    merged["ebay_listing_id"] = fresh.get("ebay_listing_id") or merged.get("ebay_listing_id", "")
    return merged


# "https://www.ebay.com/itm/1234567890" — the item id a publish saved on the
# record even in the rare case the id field itself didn't make it.
_ITEM_URL_RE = re.compile(r"/itm/(?:[^/?#]+/)?(\d{9,})")


def _item_id_of(listing: dict) -> str:
    """The eBay item id a record already carries, if any."""
    item = str(listing.get("ebay_listing_id") or "").strip()
    if item:
        return item
    found = _ITEM_URL_RE.search(str(listing.get("view_url") or ""))
    return found.group(1) if found else ""


def _index_by_item(records) -> dict[str, dict]:
    """eBay item id -> the record that already represents it.

    An item can be in the app under two different ids: the "ebay-<item>"
    mirror a sync writes, and the session id of a listing this app published
    (publishing stamps ebay_listing_id onto that record). The app-created one
    wins — it owns the photos on disk and everything the AI wrote — so a sync
    updates it in place instead of importing the same item a second time.
    """
    out: dict[str, dict] = {}
    for rec in records:
        item = _item_id_of(rec.get("listing") or {})
        if not item:
            continue
        current = out.get(item)
        if current is None or (_is_mirror(current) and not _is_mirror(rec)):
            out[item] = rec
    return out


def _is_mirror(record: dict) -> bool:
    """True for a record this sync created (id "ebay-<item>")."""
    return str(record.get("id") or "").startswith("ebay-")


def _index_by_publish_key(records) -> dict[str, dict]:
    """The SKU a publish travelled under -> the record that sent it.

    This is how a listing the app CREATED but never learned the item id for
    finds its way home. Every fixed-price create stamps `Item.SKU` with
    publish_guard's deterministic key and sets InventoryTrackingMethod=SKU, so
    eBay keeps it and hands it back on GetItem -- which the sync already
    reads. Without this, a publish whose response was lost imports as
    `ebay-<item>`, and the seller has their draft AND a copy of the very
    listing it became.

    The keys are built by calling publish_guard.idempotency_key rather than
    by formatting a string here, so the two cannot drift: the day that format
    changes (or its 50-character SKU truncation moves), a hand-rolled copy
    stops matching and this quietly does nothing.

    Two rules keep it from claiming a listing that isn't ours:

      * the plain key is indexed only for a record with NO item id. A record
        that already names a live listing is matched by that id, and letting a
        stale key match too would point one card at two eBay listings and
        abandon the one it was actually publishing.
      * the relist key is indexed for the item the record currently holds,
        because that is the only thing a relist of THIS record could have
        sent. It is specific to that item, so it cannot collide with anything
        else.

    Mirrors are skipped: a record this sync created never published anything.
    """
    out: dict[str, dict] = {}
    for rec in records:
        rid = str(rec.get("id") or "").strip()
        if not rid or _is_mirror(rec):
            continue
        item = _item_id_of(rec.get("listing") or {})
        keys = ([publish_guard.idempotency_key(rid, replacing_item_id=item)]
                if item else [publish_guard.idempotency_key(rid)])
        for key in keys:
            if key:
                out.setdefault(key, rec)
    return out


def _drop_stale_mirrors(known: dict, owned: dict, user_id: str) -> int:
    """Delete mirror rows for items the app already has its own record of.

    Every sync before the id match above left one of these behind, so the
    cleanup covers the whole store rather than only the items this run
    happened to fetch — an ended duplicate never comes back in the active
    list, and would otherwise sit in Inactive forever. Returns how many went.
    """
    dropped = 0
    for rid, rec in list(known.items()):
        if not _is_mirror(rec):
            continue
        item = _item_id_of(rec.get("listing") or {}) or mirror_item_id(rid)
        keeper = owned.get(item)
        if not keeper or keeper["id"] == rid:
            continue
        # A mirror row this pass could not drop stays, and the next sweep
        # finds it again -- the same tolerance every other cleanup here has.
        # `removed_it`, not `dropped`: that name is the running count three
        # lines down, and shadowing it made every successful delete set the
        # total to True and then 2.
        try:
            removed_it = db.delete_listing(rid, user_id=user_id)
        except Exception as exc:  # noqa: BLE001 - one stale row, not the pass
            log.info("sync: couldn't drop stale mirror %s: %s", rid, exc)
            removed_it = False
        if removed_it:
            known.pop(rid, None)
            dropped += 1
            log.info("sync: dropped duplicate %s — item %s already lives on %s",
                     rid, item, keeper["id"])
    return dropped


def _purge_photos(rid: str) -> None:
    """Reclaim one removed listing's photos — local working copies and the
    R2 objects they were offloaded to. Best-effort, both halves.

    Not an erasure: the row is already gone, so what is left is storage to
    reclaim rather than something owed, and the orphan sweep reaches anything
    this misses. (The strict twin, `objstore.delete_prefix_strict`, is for the
    deletion queue, which drops a debt the moment its purge returns.)
    """
    if objstore.enabled():
        objstore.delete_prefix(objstore.session_prefix(rid))
    storage.purge_session(rid)


def drop_ended(rid: str, user_id: str, why: str = "") -> bool:
    """Remove the record of a listing that finished WITHOUT selling.

    An ended listing is not kept anywhere in this app: the seller asked for
    them to go on their own rather than be trashed a card at a time, so
    nothing files one under a status and waits. True when the row was
    actually removed; False when there was none (or it belongs to somebody
    else). RAISES what `db.delete_listing` raises — a write the database
    refused is not a removal, and the two callers that must say so out loud
    (the End button, and the seller's own end-listing route) report it rather
    than reporting a listing gone that is still there.

    This is deliberately the ONLY way an ending removes a record, because it
    is where the cost is written down: the photos go with it. For an imported
    listing that is nothing — its photos were always eBay's, and eBay drops
    them a few weeks after an item ends, which is why an old ended card shows
    a broken tile. For a listing this app created it is the working copies of
    the seller's own photos, and they do not come back. So every caller must
    have a DEFINITIVE ending: eBay's own answer for this item (`ended`), or an
    EndItem this app just made. A probe that could not tell says None and
    changes nothing — see `refresh_statuses`.
    """
    gone = db.delete_listing(rid, user_id=user_id)
    if gone:
        _purge_photos(rid)
        log.info("sync: removed ended listing %s%s", rid,
                 f" ({why})" if why else "")
    return gone


# How long an ended listing THIS APP created is kept before the sweep removes
# it. The seller's own photos and the AI's copy are in it and a relist is a
# real thing to want, so a background pass must not delete one the day it
# ends. A mirror is not on this clock — see `keeps_grace`.
ENDED_GRACE_DAYS = float(os.getenv("EBAY_ENDED_GRACE_DAYS", "30") or 30)


def keeps_grace(record: dict) -> bool:
    """Is this ended record worth keeping for the grace period?

    The line is whose work is in it, not who listed the item:

    * A MIRROR the sync made (`ebay-<item>`) holds nothing that is not still
      on eBay — no local photos, no drafted copy, nothing typed here. Once it
      has ended it is a blank card waiting to happen, because eBay stops
      serving an ended item's photos within weeks. False: remove it now.
    * Unless the seller added PHOTOS to it here. Then it holds the only copy
      of those, and it is theirs like any other listing.
    * Or if it is still FOR SALE on another marketplace (a crosspost). It is
      then the only record of that listing, and removing it leaves the copy
      live with nothing here able to end it or take it down when it sells.
    * Anything else is a listing this app created. True.
    """
    if not _is_mirror(record):
        return True
    return (bool((record.get("listing") or {}).get("images"))
            or _live_elsewhere(record))


def _live_elsewhere(record: dict) -> bool:
    """Is this record's item still listed on a marketplace other than eBay?"""
    markets = (record.get("listing") or {}).get("marketplaces") or {}
    return any(key != "ebay" and (state or {}).get("status") == "published"
               for key, state in markets.items() if isinstance(state, dict))


def _utc_instant(raw) -> Optional[datetime]:
    """An ISO-8601 timestamp as an AWARE datetime, or None if unreadable.

    eBay writes its times as "2026-07-30T18:04:11.000Z", and every time this
    module reads is UTC, so a value that names no zone is taken as UTC rather
    than left naive -- see `_started_at` for what a naive one costs.
    """
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _ended_since(record: dict) -> Optional[datetime]:
    """When this record ended, as an aware datetime, or None if unreadable.

    `ended_at` is stamped when the app files a listing as ended. Records that
    ended before that field existed fall back to `updated_at`, which for an
    ended row is the sweep or the End that settled it — close enough to
    measure a month against, and it stops a store full of old ended records
    from being granted a fresh grace period by the deploy that added this.
    """
    listing = record.get("listing") or {}
    raw = str(listing.get("ended_at") or "").strip()
    if raw:
        parsed = _utc_instant(raw)
        if parsed is not None:
            return parsed
        log.info("sync: %s has an unreadable ended_at (%r)",
                 record.get("id"), raw)
    stamp = record.get("updated_at")
    if isinstance(stamp, datetime):
        return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
    if isinstance(stamp, str):
        return _utc_instant(stamp)
    return None


def grace_expired(record: dict, now: Optional[datetime] = None) -> bool:
    """Has a kept ended listing outlived its grace period?

    A record whose end date cannot be read at all answers False — kept. The
    sweep deletes photos, and "we could not tell how old this is" is not a
    reason to; the seller can still remove it themselves.
    """
    since = _ended_since(record)
    if since is None:
        return False
    now = now or datetime.now(timezone.utc)
    return (now - since).total_seconds() >= ENDED_GRACE_DAYS * 86400


def stamp_ended(data: dict, now: Optional[datetime] = None) -> dict:
    """The listing, with `ended_at` set if it has none yet.

    Not overwritten: the first ending is what the grace period runs from, and
    a later sweep re-filing the same record must not push the clock forward
    and keep it for ever.
    """
    out = dict(data or {})
    if not str(out.get("ended_at") or "").strip():
        out["ended_at"] = (now or datetime.now(timezone.utc)).isoformat()
    return out


def file_ended(rid: str, data: dict, user_id: str,
               record: Optional[dict] = None) -> None:
    """Keep this ended listing, stamped with when it ended.

    The other half of `drop_ended`, for the records that are the seller's own
    work. The status is what puts it in the archive tab, and `ended_at` is
    what the sweep will measure the grace period against.

    RAISES StorageUnavailable when the write did not land, for the same
    reason the removal does: the listing really did come off eBay, and a
    record still saying it is live is a card offering to revise and repromote
    something that is gone. `db.upsert_listing` swallows its own failures, so
    the result is the only place that shows.

    `record`, when given, is the row `data` was taken from: the filing then
    lands only on that revision, and a row written meanwhile gets this
    filing's changes (the status, the end date, whatever else `data` changed)
    applied over it rather than `data` written back whole.
    """
    if not db.enabled():
        return
    base = record if (isinstance(record, dict)
                      and str(record.get("id") or "") == rid) else None
    if base is None:
        landed = db.upsert_listing(rid, stamp_ended(data), status="ended",
                                   user_id=user_id)
    else:
        from .listing_writes import apply_changes

        start = base.get("listing") or {}

        def _compose(current):
            stored = (current or {}).get("listing") or {}
            return stamp_ended(apply_changes(stored, start, data))

        landed, _data, _rec = _write_guarded(rid, base, _compose,
                                             status="ended", user_id=user_id)
    if not landed:
        raise StorageUnavailable(f"couldn't record {rid} as ended")


def settle_ended(rid: str, data: dict, record: dict, user_id: str,
                 why: str = "") -> bool:
    """File or remove ONE listing that has just ended. True if it was removed.

    The single place the two halves of the rule are chosen between, so the
    End button, the status sweep and the marketplace routes cannot drift on
    which listings survive an ending. Raises what either half raises — a
    write nobody could make is reported, never assumed.
    """
    if keeps_grace(record):
        file_ended(rid, data, user_id, record=record)
        return False
    drop_ended(rid, user_id, why=why or "a mirror of an ended eBay listing")
    return True


def sweep_ended_records(records, user_id: str,
                        now: Optional[datetime] = None) -> set[str]:
    """Remove the ended records that have run out of road; return their ids.

    Two kinds go: a mirror of an eBay listing that ended (at once — there is
    nothing in it the seller made), and one of the seller's own that has sat
    past the grace period. Everything else is left exactly where it is.

    This is also the backlog pass. A store that has been syncing for months
    holds a card per listing that ever ended, nearly all of them mirrors of
    eBay's unsold list, long past the ~90 days eBay keeps their photos for.
    Those are what the seller was looking at, and no ending will ever revisit
    them, so a sweep over rows a sync has already read is what clears them.

    One row that will not delete does not sink the pass: the next sweep finds
    it again, the same tolerance `_drop_stale_mirrors` has.
    """
    gone: set[str] = set()
    for rec in records:
        rid = str(rec.get("id") or "").strip()
        if not rid or (rec.get("status") or "") != "ended":
            continue
        if _live_elsewhere(rec):
            # Never on a clock: see keeps_grace.
            continue
        if keeps_grace(rec):
            if not grace_expired(rec, now):
                continue
            why = f"ended over {ENDED_GRACE_DAYS:g} days ago"
        else:
            why = "a mirror of an ended eBay listing"
        try:
            if drop_ended(rid, user_id, why=why):
                gone.add(rid)
        except Exception as exc:  # noqa: BLE001 - one stale row, not the pass
            log.info("sync: couldn't remove ended listing %s: %s", rid, exc)
    return gone


def clear_ended(user_id: str, limit: int = 500) -> int:
    """Sweep the seller's store for ended records that have run out of road.

    Called from the cheap sync that runs whenever the app is open, so the
    backlog clears itself without waiting for a full store import — which a
    seller may never run again. It reads only ended rows (`statuses=` narrows
    it in SQL), so on the ordinary store where there are none it costs one
    empty query and no eBay calls at all.

    Account-blind on purpose, unlike everything else in this module: this is
    about what THIS APP is holding, not about whose eBay store the listing was
    in. A mirror left behind by an account the seller has since disconnected
    is exactly the stale card the sweep is for, and no ending will ever come
    for it.
    """
    try:
        rows = db.list_listings(limit=limit, user_id=user_id,
                                statuses=("ended",))
    except Exception as exc:  # noqa: BLE001 - a sweep, not the seller's request
        log.info("sync: couldn't read ended listings for user=%s: %s",
                 user_id, exc)
        return 0
    return len(sweep_ended_records(rows, user_id))


# How many SOLD listings to mirror alongside the active ones, and how far
# back the finished-item lists are read when reconciling.
#
# This was 100 — one page — while eBay's own PaginationResult said there were
# more, and the walk stopped on the cap without a word. Everything downstream
# is only as complete as this number:
#
#   * a sale past it is never mirrored, so it is missing from Inactive;
#   * an ending past it never makes its record a candidate for the cheap
#     finished-list reconcile, so the listing sits under Active until the
#     random per-item sweep happens to draw it — which on a real store can be
#     many syncs, and a mirror of it is never removed;
#   * and when the sweep DOES draw such a sale, the transaction is not in the
#     map either, so the archive records today's date and the asking price
#     for a sale eBay reported weeks ago at another figure.
#
# So the ceiling that matters is eBay's own paging (_MAX_PAGES * _PAGE_SIZE),
# exactly as it is for ACTIVE_LIMIT above. The walks stop at eBay's
# TotalNumberOfPages, so what this costs is proportional to the seller's real
# backlog and not to the cap: a store with forty finished listings still reads
# one page per list, as it did at 100.
_INACTIVE_LIMIT = int(os.getenv("EBAY_SYNC_INACTIVE_LIMIT", "2500") or "2500")

# How many ACTIVE listings to mirror. This was 300, which silently truncated
# any store bigger than that — a 616-listing account simply never saw half its
# inventory, and it read as "the sync is missing auctions". The ceiling that
# matters is eBay's own paging (_MAX_PAGES * _PAGE_SIZE).
ACTIVE_LIMIT = int(os.getenv("EBAY_SYNC_ACTIVE_LIMIT", "2500") or "2500")

# How many existing records a sync reads before deciding what's new. This is
# NOT a store-size limit — it's the dedupe's field of view, and it has to be
# wider than the store: an active listing, an ended mirror, and a sold record
# can all exist for one item at once, so the row count runs well ahead of the
# active-listing count. Sized to stay ahead of ACTIVE_LIMIT + the inactive
# mirrors + whatever duplicates are still waiting to be cleaned up.
_KNOWN_LIMIT = int(os.getenv("EBAY_SYNC_KNOWN_LIMIT", "10000") or "10000")


def _started_at(data: dict) -> Optional[datetime]:
    """An imported listing's eBay start time, as an aware datetime.

    This is what the row's updated_at becomes, so "most recent first" means
    most recently listed rather than most recently touched by a sync.

    "Aware" was the contract and the Z was the only thing enforcing it. The
    value goes into a DateTime(timezone=True) column, and Postgres reads a
    NAIVE datetime written there as being in the session's timezone -- the
    same silent offset as the sessions_valid_from trap, arriving from the
    value side instead of the column side. eBay's times are UTC; anything
    that reaches here without a zone came through this app's own storage,
    where they are UTC too. duplicates._listed_at and recommender._age_days
    already do exactly this with the same values.
    """
    return _utc_instant(data.get("ebay_start_time"))


def _warn_if_capped(items, what: str, user_id: str) -> None:
    """Say so when a finished-item read came back exactly at the cap.

    Never silently, for the same reason the dedupe read says when it is capped:
    past this line the reconcile is working from part of eBay's answer, and the
    listings it could not see are the ones a seller reports as "Inactive isn't
    what eBay shows me".
    """
    if len(items) < _INACTIVE_LIMIT:
        return
    log.warning("sync: user=%s has at least %d finished (%s) listing(s) in "
                "eBay's window — the read is capped, so some may still be "
                "reported as live here", user_id, _INACTIVE_LIMIT, what)


def recent_sales(token: str) -> dict[str, dict]:
    """{eBay item id: sale} for everything that sold in eBay's recent (~90 day)
    window — see ebay_trading.sold_sales. Best-effort: an unreadable list
    contributes nothing rather than sinking the sync that asked."""
    try:
        sales = ebay_trading.sold_sales(token, limit=_INACTIVE_LIMIT)
        listing_shadow.sold(token, _INACTIVE_LIMIT, sales)
        return sales
    except Exception as exc:  # noqa: BLE001 - sale amounts are additive
        log.info("sync: couldn't read sold transactions: %s", exc)
        return {}


def stamp_sale(data: dict, sale: Optional[dict] = None,
               mark_now: bool = False) -> dict:
    """Record what a SOLD listing actually earned, returning a new dict.

    `sale` is one entry from recent_sales (None when eBay didn't report the
    sale at all — an item that sold outside the 90-day window, or a list that
    couldn't be read). Only fields eBay actually gave us are written, so a
    sale price the seller typed in by hand survives a sync that learns
    nothing new.

    `mark_now` marks a record that is transitioning to sold RIGHT NOW, which
    settles two things nothing else can:

      - Any sale numbers already on the record belong to a PREVIOUS sale (the
        listing sold, was relisted, and sold again), so they're cleared rather
        than left to stand in for this one. Keeping them was the worse half:
        the new sale would carry the old date and sit outside the dashboard's
        window entirely.
      - Failing anything from eBay, sold_at becomes now — the sync just
        watched it happen.

    So pass it ONLY for a real transition: on a first-time import of an old
    sale it would date a historical sale to today and inflate "sold this week".
    """
    out = dict(data)
    if mark_now:
        out.pop("sold_price", None)
        out.pop("sold_at", None)
    if sale:
        price = sale.get("price")
        if price is not None:
            try:
                out["sold_price"] = round(float(price), 2)
            except (TypeError, ValueError):
                pass
        if sale.get("sold_at"):
            out["sold_at"] = str(sale["sold_at"])
        if sale.get("currency"):
            out["currency"] = sale["currency"]
        qty = int(sale.get("quantity") or 0)
        if qty:
            out["sold_quantity"] = max(int(out.get("sold_quantity") or 0), qty)
    if mark_now and not out.get("sold_at"):
        out["sold_at"] = datetime.now(timezone.utc).isoformat()
    return out


def import_active(token: str, user_id: str, limit: int = ACTIVE_LIMIT,
                  on_progress: Optional[Callable[[str, int, int], None]] = None,
                  account: str | dict = "") -> dict:
    """Mirror the seller's eBay store into the app: every ACTIVE listing (up
    to `limit`), plus recently SOLD ones (status 'sold', capped at
    EBAY_SYNC_INACTIVE_LIMIT). Listings that ENDED without selling are not
    mirrored — an item eBay reports as ended is settled instead (see
    settle_ended), and ended records here that have run out of road are removed
    as the run goes. Both count towards `removed`. Returns {"found",
    "imported", "updated", "deduped", "removed", "failed"}.

    Which of eBay's lists an item id arrived in decides only where to LOOK; the
    record's status comes from eBay's own answer for the item, which the detail
    fetch already carries (ebay_trading.ITEM_STATE_KEY).

    `on_progress(phase, done, total)` is called as the run advances — one
    GetItem per listing means a real store takes minutes, and the caller runs
    this as a background job so the seller watches a count instead of a
    request that never answers.

    `account` is the connected eBay account — the whole creds bundle, so that
    eBay's IMMUTABLE user id is available and not just the username. Records
    belonging to a DIFFERENT account are left strictly alone: they're another
    seller's listings, and merging this account's store into them (or matching
    item ids across the two) is how a seller who connected a second account
    ended up with the first one's items.

    A bare username is still accepted, and it is a WEAKER argument than it
    looks. `owns` decides on the immutable id whenever the record carries one,
    with no username fallback — so a caller who passes only a name matches no
    record that has an id, which is every listing this app has published (the
    publish stamps it). This route passed a name, so the dedupe below could not
    see the app's own records at all, and every one of them came back as a
    second "ebay-<item>" card on every sync: the Thryft/eBay duplicate pairs
    sellers were looking at.
    """
    # Both halves, once: `owns` needs the id to match on, `ebay_account` is
    # stamped with the name, and the log lines want something readable.
    account_id, account_name = _identity(account)
    def _tick(phase: str, done: int, total: int) -> None:
        if not on_progress:
            return
        try:
            on_progress(phase, done, total)
        except Exception as exc:  # noqa: BLE001 - progress must never sink a sync
            log.debug("sync: progress callback failed: %s", exc)

    jobs: list[tuple[str, str]] = []  # (item_id, status) — first entry wins
    seen: set[str] = set()

    def _add(item_ids: list[str], status: str) -> None:
        for i in item_ids:
            if i not in seen:
                seen.add(i)
                jobs.append((i, status))

    _tick("listing", 0, 0)
    active = ebay_trading.active_listing_ids(token, limit=limit)
    listing_shadow.active_ids(token, limit, active)
    _add(active, "published")
    # Sold mirrors are additive — a failure there must not sink the main
    # active-store sync. The sold list is read through recent_sales (same one
    # paged call) because it carries the transaction amounts as well as the
    # ids, and the amount is the only place a discounted sale — an accepted
    # offer — is visible at all.
    sales = recent_sales(token)
    _add(list(sales), "sold")
    # eBay's UNSOLD list is not read at all any more. It used to be mirrored
    # in as `ended` records, which is where the stale cards came from: an item
    # that finished without selling, imported so it could be relisted, still
    # on the grid months later with its eBay-hosted photo long expired. A
    # listing that ends is removed now (see drop_ended), and importing one so
    # that a later sweep can delete it is work in a circle.
    #
    # A LIVE record whose listing has since ended is not this pass's job
    # either: `reconcile_recent` reads the same finished lists on every sync
    # and probes each match with GetItem, which is what tells an ending apart
    # from a multi-quantity listing that is still running.

    # Has to cover EVERY record the seller has, not a guess scaled off this
    # run's job count. A record the read misses is a record the dedupe below
    # can't match, and the visible result is the duplicate pair it exists to
    # remove — so the ceiling is deliberately far above any real store rather
    # than a multiple of what eBay happened to return.
    all_known = db.list_listings(limit=_KNOWN_LIMIT, user_id=user_id)
    # The records this run may match an item against. `matchable`, not `owns`:
    # the two differ exactly on a record whose account label cannot be proved,
    # which is the label the app puts on a seller's own listings whenever the
    # connection can't read its own identity — and leaving those out is what
    # imported each of them again as a second card. A record stamped with a
    # different immutable id is still nobody's to touch.
    known = {r["id"]: r for r in all_known
             if matchable(r.get("listing") or {}, account)}
    foreign = len(all_known) - len(known)
    if foreign:
        log.info("sync: user=%s skipping %d record(s) stamped with a different "
                 "eBay account id (connected=%s)", user_id, foreign,
                 account_name or account_id or "?")
    unproven = sum(1 for r in known.values()
                   if not owns(r.get("listing") or {}, account))
    if unproven:
        log.info("sync: user=%s matching %d record(s) this account cannot claim "
                 "by name against eBay's own item ids", user_id, unproven)
    if len(all_known) >= _KNOWN_LIMIT:
        # Never silently: past this the dedupe is working from a partial view.
        log.warning("sync: user=%s has at least %d records — the dedupe read is "
                    "capped, duplicates may survive this run",
                    user_id, _KNOWN_LIMIT)
    # The ended records that have run out of road go now, before the indexes
    # below are built to match this run's items: a record that is about to be
    # removed must not be the one an active listing gets merged into. Swept
    # from `all_known` rather than `known` — a mirror stamped with an account
    # the seller has since disconnected is exactly the stale card this is
    # for, and nothing else will ever come back for it.
    cleared = sweep_ended_records(all_known, user_id)
    for rid in cleared:
        known.pop(rid, None)
    # Match on the eBay item id, not just on the mirror id: a listing this app
    # published is already here under its session id, and keying the sync on
    # "ebay-<item>" alone imported it again as a separate card on every sync —
    # the duplicate pairs (one Thryft, one eBay) sellers were seeing.
    # See `matchable` for why an unclaimable label doesn't keep a record out of
    # this index: the item id came from the connected account's own selling
    # lists, and the write below stamps that account back onto the record.
    owned = _index_by_item(known.values())
    # And by the SKU a publish went out under, so a listing this app created
    # but never got an answer for is reclaimed instead of imported as a
    # second card. See _index_by_publish_key.
    by_key = _index_by_publish_key(known.values())
    # Records already written by an earlier listing in this run. See the
    # first-claim-wins guard in the save loop.
    claimed: set[str] = set()
    # Records this run REMOVED because eBay said their listing had ended — the
    # mirrors among the items it was handed. Counted with the sweep's own
    # removals, since to the seller they are the same event: a card gone
    # because the listing behind it is over.
    settled: set[str] = set()
    imported = updated = failed = 0
    # How many of eBay's listings this run covers, counted BEFORE the archived
    # sales come off the fetch list below — they are covered, just not paid for
    # twice.
    covered = len(jobs)
    # A sale this app has ALREADY archived needs no detail fetch. The listing is
    # finished, so its content cannot change again, and the one thing that still
    # can — what it made, as more units of a multi-quantity listing sell — is in
    # the sold list this run has already read. Nothing in GetItem's answer for it
    # would be new.
    #
    # This is what keeps reading eBay's WHOLE sold window affordable. The
    # Trading API's daily allowance is the app's, not one seller's, and without
    # this a seller with 400 sales in eBay's window would spend 400 calls of it
    # per sync being told again what the sold list already said. The backfill is
    # paid for once, on the sync that first archives each sale.
    # Their figures are brought up to date AFTER the fetch loop below, not
    # here: the loop's first-claim-wins rule is ordered on purpose (eBay's
    # active list is walked before its sold one, so the listing that is LIVE
    # wins the record and the finished one goes to its own mirror), and a claim
    # staked before it ran would reverse that.
    archived_sales: list[tuple[str, dict]] = []   # (record id, eBay's sale)
    fetching: list[tuple[str, str]] = []
    for item_id, status in jobs:
        rec = owned.get(item_id) or known.get(record_id(item_id))
        if (status == "sold" and rec is not None
                and (rec.get("status") or "") == "sold"):
            archived_sales.append((rec["id"], sales.get(item_id) or {}))
        else:
            fetching.append((item_id, status))
    jobs = fetching
    # eBay's call limits are per seller and windowed. Once one is hit, every
    # further call is refused AND keeps the window open, so carrying on makes
    # the wait longer rather than shorter. This is the flag that stops the
    # pass; SKIPPED marks the listings eBay never looked at, so they can be
    # kept out of the failure count.
    SKIPPED = object()
    limit_hit: dict = {}

    def _fetch(job: tuple[str, str]):
        """(item_id, status, detail).

        `None` detail means this listing failed. `SKIPPED` means the pass had
        already stopped -- eBay never saw it, so it is not a failure of any
        kind and must not be counted as one.
        """
        item_id, status = job
        if limit_hit:
            return item_id, status, SKIPPED
        try:
            detail = ebay_trading.get_listing(token, item_id)
            listing_shadow.listing(token, item_id, detail)
            return item_id, status, detail
        except ebay_trading.RateLimited as exc:
            # First one wins: the wait eBay quoted when it started refusing.
            limit_hit.setdefault("retry_after", exc.retry_after)
            log.info("sync: user=%s hit eBay's call limit, stopping this pass "
                     "(retry after %ss)", user_id, exc.retry_after)
            return item_id, status, SKIPPED
        except Exception as exc:  # noqa: BLE001 - skip one bad listing
            log.info("sync: couldn't import eBay item %s: %s", item_id, exc)
            return item_id, status, None

    # Fetch in parallel, but write to the DB from this thread only, in eBay's
    # original order — so the import stays deterministic and needs no locking.
    #
    # ONE pass, not two. Every GetItem used to finish before the first save,
    # and a real store is minutes of that, so a machine that went away at 95%
    # (an OOM, a deploy, a restart) left the seller with nothing: hundreds of
    # eBay calls spent, their answers in a dead process's memory. The two
    # passes were never independent — the save loop reads only state built
    # before the fetching started, plus the `claimed` set it builds itself in
    # eBay's order — so consuming the futures IN ORDER and saving each as it
    # lands is the same sequence of writes, arriving earlier. What it buys is
    # that an interruption keeps everything up to where it happened.
    #
    # In order rather than as_completed, because that order is load-bearing:
    # first claim wins, and eBay's active list comes before its ended one (see
    # the claim guard below). Blocking on one future does not idle the pool —
    # the rest keep fetching ahead.
    def _as_they_land():
        """(item_id, status, detail) in eBay's order, yielded as each lands.

        A generator so the pool stays open across the saves below without the
        whole save loop having to live inside the `with`. Iterating the
        futures in submission order blocks only on the next one; the rest of
        the pool keeps fetching ahead of the consumer.
        """
        with ThreadPoolExecutor(
                max_workers=min(_FETCH_WORKERS, max(1, len(jobs)))) as pool:
            futures = [pool.submit(_fetch, job) for job in jobs]
            for fut in futures:
                yield fut.result()

    _tick("syncing", 0, len(jobs))
    for done_n, (item_id, status, fresh) in enumerate(_as_they_land(), 1):
        _tick("syncing", done_n, len(jobs))
        if fresh is SKIPPED:
            continue
        if fresh is None:
            failed += 1
            continue
        mirror_id = record_id(item_id)
        # eBay's answer about THIS ITEM outranks the list its id arrived in.
        #
        # The lists are a cached view of the store and the walk of them happens
        # once, at the start of a run that then spends MINUTES fetching details
        # — so "it was in the active list" is not the same claim as "eBay says
        # it is live", and filing the record on the former is what sent a
        # listing that had already finished back to Active. Worst of all over a
        # record this app had correctly archived: the seller ended a listing,
        # watched its card move to Inactive, pressed Sync, and watched it climb
        # back out. The same mistake in the other direction files a
        # multi-quantity listing that has sold some units — in eBay's sold list
        # AND still running — as finished.
        #
        # "" means eBay did not say (see ebay_trading.ITEM_STATE_KEY), and then
        # the list its id came from is the best thing we have. Popped rather
        # than read, because nothing below this line should ever store it.
        #
        # The key is imported by name rather than read off the module, which a
        # test may have replaced with a stand-in wholesale: this is a constant
        # of the protocol between the two modules, not a call to make.
        state = str(fresh.pop(ITEM_STATE_KEY, "") or "")
        if state and state != status:
            log.info("sync: eBay's %s list named item %s, but eBay's answer "
                     "for the item is %s — going with the answer",
                     status, item_id, state)
            status = state
        # Item id first: it is eBay's own identity for the listing and the
        # strongest match there is. The publish key only ever answers for a
        # record that has no item id to match on -- which is exactly the
        # record a lost publish leaves behind.
        #
        # The one exception is a MIRROR. `_index_by_item` already prefers the
        # app's own record over a mirror when both carry the id, for the
        # reason in its docstring: the app-created one owns the photos on disk
        # and everything the AI wrote. The same preference applies when only
        # the mirror carries the id -- which is the state a store is left in
        # once it has synced since a lost publish, with the seller's draft
        # stranded beside an `ebay-<item>` copy of the listing it became.
        # Without this, that pair is permanent: the mirror wins the match
        # every time and the draft is never reclaimed.
        #
        # The mirror is not deleted here. _drop_stale_mirrors removes it on
        # the next pass, once the record actually names the item.
        by_item = owned.get(item_id)
        keyed = by_key.get(str(fresh.get("sku") or "").strip())
        prior = (keyed if keyed is not None
                 and (by_item is None or _is_mirror(by_item))
                 else by_item or known.get(mirror_id))
        # One record, one listing per run. A reclaimed relist is matched by
        # TWO eBay items at once -- the new live one (by publish key) and the
        # ended one it replaced, which the record still names (by item id) --
        # and eBay's ended list is walked after the active one, so without
        # this the predecessor is written over the relist: the card goes back
        # to Inactive and the live listing ends up with no row anywhere.
        #
        # Active listings come first, so first-claim-wins keeps the current
        # truth and sends the loser to its own `ebay-<item>` mirror. That is
        # not a special case: it is exactly what a relist whose response DID
        # arrive already produces for its predecessor.
        if prior is not None and prior["id"] in claimed:
            log.info("sync: item %s also matched record %s, already taken by "
                     "another listing this run — importing it separately",
                     item_id, prior["id"])
            prior = None
        if prior is not None:
            # Matched on the snapshot; merged against the row as it is now.
            prior = _as_stored_now(prior)
        if status == "ended":
            # eBay says this listing is over and sold nothing. An ending is
            # never mirrored in (see the module note), so there is nothing here
            # to import: an item we have never seen is simply not imported, and
            # a record we already hold is SETTLED rather than written back as
            # live — a mirror removed with its photos, the seller's own filed
            # as ended and swept once its grace period is up.
            #
            # Which is the same decision refresh_statuses makes on the same
            # evidence (eBay's own answer for the item), through the same
            # function, so the import and the sweep cannot disagree about what
            # an ending costs.
            if prior is None:
                continue
            # Read BEFORE the write: a record filed as ended is a record whose
            # status changed, and asking afterwards asks the copy the write has
            # already moved on.
            was = prior.get("status") or ""
            try:
                if settle_ended(prior["id"], prior.get("listing") or {},
                                prior, user_id, why="ended on eBay"):
                    settled.add(prior["id"])
                    known.pop(prior["id"], None)
                elif was != "ended":
                    updated += 1
            except Exception as exc:  # noqa: BLE001 - one row, not the run
                log.warning("sync: couldn't settle ended listing %s: %s",
                            prior["id"], exc)
                failed += 1
            # Claimed either way: one record, one listing per run, so a second
            # item this run must not write over the record just settled.
            claimed.add(prior["id"])
            continue
        rid = prior["id"] if prior else mirror_id
        own_source = bool(prior) and not _is_mirror(prior)

        def _compose(current, fresh=fresh, status=status, item_id=item_id,
                     own_source=own_source):
            stored = current.get("listing") if current else None
            data = _merge(stored, copy.deepcopy(fresh), own_source=own_source)
            # Reconcile against what eBay last said, so a change made in
            # Seller Hub actually arrives instead of being kept out by a
            # non-blank local copy — and so a field BOTH sides changed
            # becomes a visible conflict rather than one of them silently
            # winning.
            data = _reconcile(stored, data, fresh)
            # Whose store this item is in. Written on every sync, so a record
            # made before the field existed is labelled the first time it's
            # seen again. The item came back from THIS account's own selling
            # lists, so that is a fact about it, not a guess — and the
            # immutable id is stamped for the same reason: it is what every
            # later ownership check reads, and a mirror without one can only
            # ever be matched by a renameable handle.
            data["ebay_account"] = account_name
            if account_id:
                data["ebay_account_id"] = account_id
            if status == "sold":
                # What it went for, not what it was listed at. mark_now only
                # for a record we watched flip — backfilling an old sale must
                # not date it to today.
                data = stamp_sale(
                    data, sales.get(item_id),
                    mark_now=bool(current) and current.get("status") != "sold")
            # Validate through the model so a malformed field can't poison
            # the DB.
            try:
                return Listing(**{k: v for k, v in data.items()
                                  if k in Listing.model_fields}).model_dump()
            except Exception as exc:  # noqa: BLE001
                log.info("sync: eBay item %s didn't validate: %s", item_id, exc)
                return None

        # Merged against the row as it is when the write lands, not as this
        # pass read it (see _write_guarded).
        landed, data, prior = _write_guarded(rid, prior, _compose,
                                             status=status, user_id=user_id,
                                             when=_started_at)
        if data is None:
            failed += 1
            continue
        checked = _writes_are_checked()
        if not landed and prior is None and checked \
                and _held_by_another_seller(rid, user_id):
            # The plain mirror id is another app login's: the same eBay store
            # connected to two accounts. That row is theirs and is never
            # written; this seller's copy of the item gets its own record.
            rid = seller_record_id(item_id, user_id)
            log.info("sync: user=%s item %s is held by another account of "
                     "this store; importing it as %s", user_id, item_id, rid)
            landed = db.upsert_listing(rid, data, status=status,
                                       user_id=user_id, when=_started_at(data))
        if checked and not landed:
            log.warning("sync: user=%s couldn't store eBay item %s", user_id,
                        item_id)
            failed += 1
            continue
        # Claimed only once the write has actually happened. Marking it at the
        # point of MATCHING would let a listing that then failed validation
        # (and wrote nothing) lock a record out for the rest of the run, so a
        # second listing with a real claim on it would be diverted to a mirror
        # while the record kept its stale state.
        claimed.add(rid)
        # A listing we already knew flipping to sold IS the sale event. A
        # first-time import of an old sold listing stays silent — backfilling
        # a store must not fire a notification per historical sale.
        if prior and status == "sold" and prior.get("status") != "sold":
            notifications.notify_sold(user_id, rid, data,
                                      sold_quantity=data.get("sold_quantity") or 0)
            # Same item, same box: if it is live on Etsy too, that copy is
            # still taking orders for stock this seller no longer has.
            inventory_mirror.on_ebay_finished(user_id, rid, data, "sold on eBay")
        if prior:
            updated += 1
        else:
            imported += 1
    # The sales this run did not re-fetch: what they MADE can still change as
    # more units of a multi-quantity listing go, and eBay's sold list — already
    # read, above — is where that arrives. So it costs no call to apply.
    for rid, sale in archived_sales:
        if rid in claimed:
            # A live listing claimed this record in the loop above, which means
            # it is not the archive record this pass took it for.
            continue
        base = _as_stored_now(known[rid]) if rid in known else {}

        # Only what eBay actually reported, and only if it differs — an upsert
        # of an unchanged record is a no-op, but comparing here keeps `updated`
        # honest about what really moved. mark_now is NEVER right on this path:
        # the record is already sold, so today is not when it happened.
        def _figures(current, sale=sale):
            data = (current or {}).get("listing") or {}
            figures = stamp_sale(data, sale)
            return None if figures == data else figures

        claimed.add(rid)
        landed, _data, _rec = _write_guarded(rid, base, _figures,
                                             status="sold", user_id=user_id,
                                             when=_started_at)
        if landed:
            updated += 1
    if settled:
        # The index has to forget the rows the endings above removed, or the
        # dedupe below reads a deleted record as the keeper an item lives on
        # and drops a mirror that is the only row left for it.
        owned = _index_by_item(known.values())
    deduped = _drop_stale_mirrors(known, owned, user_id)
    removed = len(cleared) + len(settled)
    log.info("sync: user=%s found=%d fetched=%d imported=%d updated=%d "
             "deduped=%d ended_removed=%d failed=%d",
             user_id, covered, len(jobs), imported, updated, deduped, removed,
             failed)
    return {"found": covered, "imported": imported, "updated": updated,
            "deduped": deduped, "removed": removed, "failed": failed,
            # So a caller can say "we got through 120 of your 400, eBay asked
            # us to wait" instead of reporting a complete sync -- or, worse,
            # 280 failures for listings eBay never looked at.
            "rate_limited": bool(limit_hit),
            "retry_after": limit_hit.get("retry_after")}


def refresh_statuses(token: str, user_id: str, records: list[dict],
                     sales: Optional[dict] = None, account: str = "") -> int:
    """Re-check imported listings that are still marked live: a sold item is
    archived, one that ended without selling is settled (removed outright if
    it is a mirror, otherwise filed as ended and swept after the grace period
    — see settle_ended), and watch/sold counters are refreshed. Returns how
    many records changed. A None status (API blip) changes nothing.

    `account` is the connected eBay username; records belonging to a different
    one are skipped. GetItem answers for ANY seller's item, so without this a
    freshly connected account went on reporting the previous account's
    listings as live and healthy forever.

    `sales` is recent_sales()'s map, so a record that just sold records what it
    actually went for. Callers that already fetched it pass it in; anything
    else gets it fetched lazily — once, and only if something did sell, so a
    sweep that finds nothing new costs no extra eBay call.

    Status calls run in parallel (each is its own eBay round-trip; serially
    a 60-listing sweep pinned a request thread for a minute); DB writes stay
    on this thread, in order."""
    # Same reason as the import above: once eBay's per-seller window is full,
    # the remaining probes cannot succeed and each one holds the window open.
    # A None status changes nothing either way, so stopping costs the sweep
    # only the listings it was never going to be told about.
    limited: list[int] = []

    def _probe(rec):
        item_id = str((rec.get("listing") or {}).get("ebay_listing_id") or "")
        if not item_id or limited:
            return rec, None
        try:
            answer = ebay_trading.listing_status(token, item_id)
            listing_shadow.status(token, item_id, answer)
            return rec, answer
        except ebay_trading.RateLimited as exc:
            limited.append(1)
            log.info("sync: user=%s hit eBay's call limit mid-sweep, stopping "
                     "(retry after %ss)", user_id, exc.retry_after)
            return rec, None
        except Exception as exc:  # noqa: BLE001 - one blip skips one record
            log.info("sync: status check failed for %s: %s", rec.get("id"), exc)
            return rec, None

    records = [r for r in records
               if owns(r.get("listing") or {}, account)]
    probed = []
    if records:
        with ThreadPoolExecutor(max_workers=min(_FETCH_WORKERS, len(records))) as pool:
            probed = list(pool.map(_probe, records))
    changed = 0
    known_sales = sales

    def _sale_for(item_id: str) -> Optional[dict]:
        nonlocal known_sales
        if known_sales is None:
            known_sales = recent_sales(token)
        return known_sales.get(item_id)

    for rec, result in probed:
        if result is None:
            continue
        status, sold, watch = result
        if status is None:
            continue
        # The probes took a while; write over the row as it is now, so only
        # the fields this sweep owns change (see _as_stored_now).
        rec = _as_stored_now(rec)
        if status == "ended":
            # eBay's own answer about THIS item (GetItem, via listing_status),
            # which is the definitive ending both halves below require — a
            # probe that could not tell answered None and never reached here.
            # A mirror is removed on the spot; a listing this app made is
            # filed with the date it ended, and the sweep takes it once the
            # grace period is up. See settle_ended.
            try:
                settle_ended(rec["id"], rec.get("listing") or {}, rec,
                             user_id, why="ended on eBay")
                changed += 1
            except Exception as exc:  # noqa: BLE001 - one row, not the sweep
                log.warning("sync: couldn't settle ended listing %s: %s",
                            rec["id"], exc)
            continue
        def _updates(current, status=status, sold=sold, watch=watch):
            data = (current or {}).get("listing") or {}
            updates = dict(data)
            updates["sold_quantity"] = sold
            updates["watch_count"] = watch
            if status == "sold":
                updates = stamp_sale(
                    updates, _sale_for(str(data.get("ebay_listing_id") or "")),
                    mark_now=(current or {}).get("status") != "sold")
            if status != (current or {}).get("status") or updates != data:
                return updates
            return None

        # Checked BEFORE the archive below. The purge is right when this
        # write lands -- a sold listing is archived, eBay hosts the photos
        # it went live with, and the working copies are dead weight on a
        # small volume. It is wrong when the write does not: the record
        # still says the listing is LIVE, so the app goes on offering to
        # edit and revise something whose photos are gone.
        landed, updates, rec = _write_guarded(rec["id"], rec, _updates,
                                              status=status, user_id=user_id)
        if updates is not None:
            if db.enabled() and not landed:
                log.warning("sync: couldn't record %s as %s — leaving its "
                            "photos alone", rec["id"], status)
                continue
            if status == "sold":
                if rec.get("status") != "sold":
                    notifications.notify_sold(user_id, rec["id"], updates,
                                              sold_quantity=sold)
                    inventory_mirror.on_ebay_finished(
                        user_id, rec["id"], updates, "sold on eBay")
                # Archived — reclaim the volume space its working copies held,
                # matching what the app-listing sync path already does.
                storage.purge_session(rec["id"])
            changed += 1
    return changed


def reconcile_recent(token: str, user_id: str, records: list[dict],
                     account: str = "") -> tuple[int, set[str]]:
    """Correct still-marked-live records whose items eBay says recently
    finished. Returns (records changed, record ids this pass covered).

    The per-record sweeps above are capped (each check is its own eBay round
    trip), so on a big store a listing that ended ON eBay could stay under
    Active for many syncs before its turn came up. This pass stays cheap at
    any store size: one paged GetMyeBaySelling call per list names every item
    that sold or ended in eBay's ~90-day window, and only the records matching
    those ids get the per-item probe — which is what rules out the false
    positive (a multi-quantity listing appears in the sold list while still
    live) and decides each record: archived as sold with fresh counters, or
    settled as ended without selling.
    A list that can't be fetched contributes nothing rather than failing."""
    def _ids(fetch, what: str) -> set[str]:
        try:
            ids = list(fetch(token, limit=_INACTIVE_LIMIT))
        except Exception as exc:  # noqa: BLE001 - reconcile is best-effort
            log.info("sync: couldn't list %s items: %s", what, exc)
            return set()
        if what == "ended":
            listing_shadow.unsold_ids(token, _INACTIVE_LIMIT, ids)
        _warn_if_capped(ids, what, user_id)
        return set(ids)

    sales = recent_sales(token)
    _warn_if_capped(sales, "sold", user_id)
    finished = set(sales) | _ids(ebay_trading.unsold_listing_ids, "ended")
    candidates = [r for r in records
                  if owns(r.get("listing") or {}, account)
                  and _item_id_of(r.get("listing") or {}) in finished]
    if not candidates:
        return 0, set()
    changed = refresh_statuses(token, user_id, candidates, sales=sales,
                               account=account)
    return changed, {r["id"] for r in candidates}


def publish_policies(listing: Listing, creds: dict) -> dict:
    """The business-policy ids a publish of THIS listing goes out with.

    A per-listing shipping choice (the editor's / bulk card's Shipping service
    dropdown) beats the account default; payment and returns stay account-level.
    Shared with `verifier` below so a dry run is addressed to eBay exactly as
    the real publish was — a probe that differs anywhere is a probe answering
    a different question.
    """
    # The draft's own shipping choice is the ONE policy id the account repair
    # never sees: it lives on the listing, not on the account, so a draft made
    # while another eBay account was connected keeps that account's id for
    # ever and re-sends it on every publish. eBay rejects another seller's
    # profile id outright, which looks — from every screen in this app — like
    # the account being blocked rather than one stale field on one draft.
    # So it is checked here, against what the last verify pass saw, and falls
    # back to the account default when this account provably has no such
    # policy. An id we could not check is passed through untouched.
    chosen = ebay_account.usable_policy_id(
        str(creds.get("_uid") or ""), "fulfillment",
        listing.fulfillment_policy_id or "",
        creds.get("fulfillment_policy_id") or "")
    return {"fulfillment_policy_id": chosen or creds.get("fulfillment_policy_id"),
            "payment_policy_id": creds.get("payment_policy_id"),
            "return_policy_id": creds.get("return_policy_id")}


def offers_terms(uid: Optional[str]) -> dict:
    """The seller's Best Offer defaults for a NEW listing, in one read:
    {enabled, auto_accept_pct, auto_decline_pct}.

    `enabled` is the "Allow offers" switch in Settings: accept Best Offer on
    every new listing. Read at publish time so it covers every listing this
    app creates without touching the drafts themselves.

    OFF unless the seller saved it on, and off again when the preference
    cannot be read -- nobody, an absent preference and an unreadable one are
    all "off, no limits". Neither is timidity about a free feature: offers
    change what the listing IS to a buyer — the price stops being the price,
    and the seller signs up to answer messages about it — and an outage is
    not a decision. Same reasoning as auto_promote
    (marketplaces/ebay_provider.py), which is a fee; the failure here is
    cheaper but it is still the app listing an item on terms the seller did
    not choose.

    Deliberately NOT applied on a revise. The switch says "new listings", and
    flipping it must not go back through a live store silently opening
    hundreds of existing listings to negotiation.

    The limits are percentages of the asking price; 0 means that limit is not
    set, so with both at 0 the listing goes up exactly as "Allow offers"
    always did: every offer reaches the seller. They are read together with
    the switch so a publish cannot see one half of the setting and not the
    other.
    """
    off = {"enabled": False, "auto_accept_pct": 0.0, "auto_decline_pct": 0.0}
    if not uid:
        return off
    try:
        prefs = db.get_prefs(uid)
    except Exception as exc:  # noqa: BLE001 - an outage is not a choice
        log.warning("offers: couldn't read the allow-offers preference for "
                    "%s, treating as off: %s", uid, exc)
        return off

    def _pct(key: str) -> float:
        try:
            value = float(prefs.get(key) or 0)
        except (TypeError, ValueError):
            return 0.0
        return value if 0 < value <= 100 else 0.0

    return {"enabled": bool(prefs.get("allow_offers")),
            "auto_accept_pct": _pct("best_offer_auto_accept_pct"),
            "auto_decline_pct": _pct("best_offer_auto_decline_pct")}


def _switch_on(uid: Optional[str], key: str, what: str) -> bool:
    """A saved on/off preference, read fail-closed.

    Shared by every switch that changes what a NEW listing is. The rule is
    the same for all of them: nobody is a no, an absent preference is a no,
    and an unreadable one is a no with a log line -- db.get_prefs RAISES on a
    read failure, and a database blip must never turn a feature on for every
    listing published during it.
    """
    if not uid:
        return False
    try:
        value = db.get_prefs(uid).get(key)
    except Exception as exc:  # noqa: BLE001 - an outage is not a choice
        log.warning("%s: couldn't read the %s preference for %s, treating as "
                    "off: %s", what, key.replace("_", "-"), uid, exc)
        return False
    return bool(value)


def international_shipping_enabled(uid: Optional[str]) -> bool:
    """Has this seller switched eBay International Shipping on for new
    listings?

    Same contract as the "Allow offers" switch (offers_terms), for the same
    reason: the switch changes who a listing is sold to. With it on, eBay
    shows the listing to buyers abroad and the seller posts the sale to eBay's
    US hub; eBay carries it from there. That is a commitment the seller makes,
    so silence and an unreadable preference are both a no.

    A REVISE never carries it. The switch says "new listings", and flipping
    it must not walk back through a live store opting hundreds of listings in
    (or, worse, sending an explicit opt-OUT for the ones eBay had enrolled on
    its own).
    """
    return _switch_on(uid, "ebay_international_shipping",
                      "international shipping")


def publish_best_offer_terms(creds: Optional[dict]) -> dict:
    """The Best Offer terms a publish made with `creds` carries -- the
    switch and the two limits, from the account's own preferences.

    The companion of publish_policies: it reads the account's own switch off
    the same creds dict, so create_on_ebay and the verifier below cannot
    disagree about what the real publish sends.
    """
    return offers_terms(str((creds or {}).get("_uid") or ""))


def publish_international_shipping(creds: Optional[dict]) -> bool:
    """Whether a publish made with `creds` opts the listing into eBay
    International Shipping. Same shape as publish_best_offer_terms, same
    reason."""
    return international_shipping_enabled(
        str((creds or {}).get("_uid") or ""))


def verifier(token: str, image_urls: list[str],
             creds: Optional[dict] = None,
             subject: str = "") -> Optional[Callable[[Listing], None]]:
    """A "would eBay take this?" callable, or None when we can't ask cleanly.

    Hands `ebay_account.publish_block_issues` a way to re-put a listing to eBay
    without creating anything, so a rejection that names no cause can still be
    pinned to the account or to the listing's own words. None when there is no
    saved ship-from ZIP: create_listing refuses without one, and a probe that
    fails on a missing field would answer the wrong question.

    Trading's Verify call answers. Each answer is then handed, with the same
    arguments, to listing_shadow.check, which asks the Listing API the same
    question in the background when that is switched on (PB-13 step 4).
    `subject` names the listing in that comparison's log: an id, never
    content.
    """
    c = creds or {}
    postal = (c.get("ship_from_postal") or "").strip()
    if not postal:
        return None
    # Read once, here: publish_block_issues re-puts the listing several times
    # to narrow a rejection down, and each probe must describe the same
    # publish — including whether it carries Best Offer, and at what limits.
    best_offer_terms = publish_best_offer_terms(c)
    best_offer = best_offer_terms["enabled"]
    international_shipping = publish_international_shipping(c)

    def verify(candidate: Listing, *, with_policies: bool = True,
               with_photos: bool = True,
               with_international: bool = True,
               use_policies: Optional[dict] = None) -> None:
        """Re-put `candidate` to eBay's validator, optionally without the two
        things that are not part of the listing's own content.

        The business policies and the photo URLs are attached HERE, not on the
        Listing, so a probe that wants to ask "is it the policies?" cannot do
        it by editing the draft — it has to be able to turn them off at the
        point they are added. Everything else the probe varies lives on the
        Listing and is varied there.

        `use_policies` sends a DIFFERENT set of policy ids instead of the ones
        this publish would carry: how the diagnosis asks "would eBay take it
        on the seller's other shipping policy?" — the question whose yes is a
        one-tap fix.
        """
        if not with_policies:
            sent = None
        elif use_policies is not None:
            sent = use_policies
        else:
            sent = publish_policies(candidate, c)
        photos = image_urls if with_photos else []
        asked = {"policies": sent, "postal_code": postal,
                 "best_offer": best_offer, "best_offer_terms": best_offer_terms,
                 "international_shipping": (international_shipping
                                            and with_international)}
        probe = ", ".join(name for name, on in (
            ("without policies", not with_policies),
            ("on other policies", with_policies and use_policies is not None),
            ("without photos", not with_photos),
            ("without international", not with_international)) if on)
        label = (subject or "a listing") + (f" ({probe})" if probe else "")
        try:
            ebay_trading.verify_listing(token, candidate, photos, **asked)
        except Exception as exc:
            listing_shadow.check(token, label, candidate, photos, asked, exc)
            raise
        listing_shadow.check(token, label, candidate, photos, asked, None)
    return verify


def video_file_for(session_id: str, name: str) -> Optional[str]:
    """The local path of a stored listing video, fetched back from R2 if the
    reclaim pass has already freed the local copy. None when it is nowhere.

    A 150MB file on a 1GB volume is exactly what the offload exists for, so
    "the file is not on disk" is the NORMAL state for any video older than a
    few hours — not a missing video.
    """
    path = storage.video_path(session_id) / name
    if path.is_file():
        return str(path)
    if not objstore.enabled():
        return None
    key = objstore.video_key_for(session_id, name)
    target = storage.video_dir(session_id) / name
    # download, not restore: a video is up to 150MB, and restore() holds the
    # whole object in memory before writing it.
    return str(target) if objstore.download(key, target) else None


def push_videos(token: str, session_id: str, listing: Listing) -> bool:
    """Make sure every video on this listing has reached eBay, and record what
    eBay said. Returns whether anything on the listing changed.

    Called from two places, and it has to be safe from both: the job behind
    the upload button (so the video is on its way to moderation the moment
    the seller adds it) and the publish path (so a video added while eBay was
    disconnected, or an upload that failed, still goes up with the listing).
    A video that already carries an id is skipped, which is what makes the
    second call free in the ordinary case.

    NOTHING here raises. A publish must not fail because eBay's Media API
    blinked: the listing goes live without the video, the failure is recorded
    on the video where the editor shows it, and the next publish tries again.
    That is the right way round — a listing with no video sells; a listing
    that would not publish does not.
    """
    changed = False
    for video in (listing.videos or []):
        if video.ebay_video_id or not video.file:
            continue
        path = video_file_for(session_id, video.file)
        if not path:
            log.warning("video: %s is on neither disk nor R2 (session=%s)",
                        video.file, session_id)
            video.status = ebay_video.STATUS_FAILED
            video.message = ("That video file is no longer on the server — "
                             "add it again.")
            changed = True
            continue
        try:
            result = ebay_video.send_to_ebay(
                token, Path(path), title=listing.title or "Listing video")
        except ebay_video.VideoNotSupported as exc:
            # The app's keyset, not the seller's file. Deliberately leaves the
            # status alone so nothing tells the seller their video was
            # rejected, and leaves the file in place so it goes up whenever
            # eBay does enable it. A warning, so it reaches the error feed:
            # it stops every seller's video and only the operator can fix it.
            log.warning("video: eBay's Media API is not open to this app (%s)", exc)
            return changed
        except ebay_video.VideoError as exc:
            log.warning("video: upload failed for session=%s: %s", session_id, exc)
            video.status = ebay_video.STATUS_FAILED
            video.message = str(exc)
            changed = True
            continue
        video.ebay_video_id = result["video_id"]
        video.status = result["status"]
        video.message = result["message"]
        changed = True
        log.info("video: session=%s uploaded to eBay as %s (%s)",
                 session_id, video.ebay_video_id, video.status)
    return changed


def refresh_video_status(token: str, listing: Listing) -> bool:
    """Ask eBay where moderation got to on videos it is still looking at.

    Only the non-terminal ones: a video eBay has already passed or refused is
    never asked about again, which is what keeps the editor's poll from
    turning into a request per open tab per second for the life of a listing.
    """
    changed = False
    for video in (listing.videos or []):
        status = (video.status or "").strip().upper()
        if not video.ebay_video_id or status in ebay_video.TERMINAL_STATUSES:
            continue
        try:
            state = ebay_video.get_video(token, video.ebay_video_id)
        except ebay_video.VideoError as exc:
            log.info("video: status read failed for %s: %s",
                     video.ebay_video_id, exc)
            continue
        if state["status"] and state["status"] != video.status:
            video.status = state["status"]
            video.message = state["message"]
            changed = True
    return changed


def create_on_ebay(token: str, listing: Listing, image_urls: list[str],
                   creds: Optional[dict] = None,
                   idempotency_key: str = "") -> dict:
    """Publish a NEW listing through the Trading API, or the Listing API when
    its switch is on (services/listing_api_route), and mark it as one.

    Listings published via the Sell Inventory API are "inventory-based": eBay
    locks them out of Seller Hub's own editors ("Inventory-based listing
    management is not currently supported by this tool"). Publishing through
    Trading instead gives the seller an ordinary listing they can edit
    anywhere — here, Seller Hub, or the eBay app — and edits from this app
    keep flowing back through revise_listing.

    `idempotency_key` (see services/publish_guard) makes the create safe to
    repeat: eBay rejects a second attempt under the same key rather than
    minting a duplicate listing, and this resolves that rejection back to the
    listing that already exists so the caller can adopt it.
    """
    c = creds or {}
    # Make every specific legal for its aspect before it goes near eBay —
    # canonical names, plain numbers where numbers are demanded, fixed choices
    # matched to eBay's wording. One chatty value ("Fabric Weight: Midweight")
    # otherwise rejects the whole listing.
    taxonomy.sanitize_specifics(listing)
    # Nothing goes up pointing at a website, whoever wrote it and whenever.
    offsite.scrub(listing)
    # eBay rejects a Trading listing that doesn't say where it ships from. Use
    # the saved ZIP, and when there isn't one, read it off the seller's eBay
    # location and remember it so the next publish doesn't pay for the lookup.
    postal = (c.get("ship_from_postal") or "").strip()
    if not postal:
        postal = ebay_auth.ship_from_postal(
            token, c.get("merchant_location_key") or "")
        if postal and c.get("_uid"):
            # Genuinely optional: eBay can be asked for the ZIP again next
            # publish, and losing the cache costs one extra lookup. Nothing
            # is reported to the seller either way, so this is one of the
            # few writes allowed to fail quietly.
            if not db.save_ebay_account_best_effort(c["_uid"],
                                                    ship_from_postal=postal):
                log.info("sync: couldn't cache the resolved ship-from ZIP")
    # One read for the switch and its limits, so the publish cannot carry
    # Best Offer from one answer and the limits from another.
    best_offer_terms = publish_best_offer_terms(c)
    policies = publish_policies(listing, c)
    asked = dict(policies=policies, postal_code=postal,
                 best_offer=best_offer_terms["enabled"],
                 best_offer_terms=best_offer_terms,
                 international_shipping=publish_international_shipping(c))
    try:
        # Trading's create, or the Listing API's when its switch is on and
        # the seller's connection can make it (services/listing_api_route).
        # Either way under this key, and either way the two answers below
        # mean what they always meant.
        res = listing_api_route.create_listing(
            token, listing, image_urls, idempotency_key=idempotency_key,
            on_trading=lambda: ebay_trading.create_listing(
                token, listing, image_urls, idempotency_key=idempotency_key,
                **asked),
            **asked)
    except AlreadyListedError as exc:
        # This publish already produced a listing — a retry, or a second
        # request that raced this one. Adopt what's there instead of creating a
        # twin: eBay names the item in the 488 message most of the time, and a
        # GetItem by SKU finds it the rest of the time. (That lookup used to
        # query a field GetItem does not accept, so this arm never actually
        # recovered anything; see ebay_trading.item_id_for_sku.) An auction
        # is looked for among the seller's newest active listings instead.
        item_id = exc.item_id
        if not item_id:
            # Looked for on both APIs when the seller's connection can ask
            # the Listing API: either may have made it.
            item_id = listing_api_route.item_id_for_created(
                token, listing, idempotency_key, None,
                on_trading=lambda: ebay_trading.item_id_for_created(
                    token, listing, idempotency_key))
        if not item_id:
            # Nothing to adopt and nothing created. Re-raising as an ordinary
            # failure is the honest outcome — but never retry the create here,
            # which is how a duplicate would slip through after all.
            raise TradingError(
                "eBay says this listing was already submitted, but wouldn't say "
                "which listing it became. Check your eBay listings before "
                "publishing again — publishing now could create a duplicate."
            ) from exc
        log.info("trading publish: adopted already-created item %s (key=%s)",
                 item_id, idempotency_key)
        res = {"published": True, "listing_id": item_id, "already_listed": True,
               "view_url": f"https://www.ebay.com/itm/{item_id}"}
    except UnknownOutcome as exc:
        # The request was on the wire and the answer never came back. eBay may
        # be holding a live listing for it, and the app is about to tell the
        # seller their publish failed -- after which nobody retries, the record
        # stays a draft, and the next store sync imports this app's own listing
        # as a SECOND card.
        #
        # So ask. The create travels under a deterministic SKU (see
        # publish_guard.idempotency_key), which is exactly what makes "did that
        # listing actually go up, and what is it?" answerable without guessing
        # from titles -- and is what item_id_for_sku was written for, though
        # until now it was only ever reached from eBay's explicit "you already
        # sent this" rejection, the one case where eBay does answer.
        # (An auction can't be found by GetItem; item_id_for_created looks
        # for it among the newest active listings, back to just now.)
        since = datetime.now(timezone.utc)
        item_id = listing_api_route.item_id_for_created(
            token, listing, idempotency_key, since,
            on_trading=lambda: ebay_trading.item_id_for_created(
                token, listing, idempotency_key, since=since))
        if not item_id:
            # Still unknown, and deliberately not downgraded to a failure:
            # item_id_for_sku answers "" both when eBay has no such listing and
            # when the lookup ITSELF failed, which during the outage that lost
            # the publish is the likely one. The seller keeps the message that
            # tells them to check before retrying.
            log.warning("trading publish: outcome unknown and unresolved "
                        "(key=%s, call=%s)", idempotency_key, exc.call)
            raise
        log.info("trading publish: lost response resolved to item %s (key=%s)",
                 item_id, idempotency_key)
        res = {"published": True, "listing_id": item_id, "already_listed": True,
               "view_url": f"https://www.ebay.com/itm/{item_id}"}
    # eBay took a listing on these ids: the evidence that clears them when a
    # later draft in the same batch is refused (ebay_account.probe_block_scope).
    ebay_account.note_policies_accepted(str(c.get("_uid") or ""), policies)
    # eBay moved the listing to a live category (see create_listing): store
    # what it actually filed, not what we asked for.
    if res.get("category_id"):
        listing.category_id = res["category_id"]
    adopt_created(listing, res["listing_id"], c, view_url=res.get("view_url", ""))
    return res


def adopt_created(listing: Listing, item_id: str, creds: Optional[dict],
                  view_url: str = "") -> None:
    """Mark `listing` as the eBay item `item_id`, made on the connected
    account: what a create that eBay answered writes, and what a publish
    whose lost create was found on eBay afterwards writes in its place."""
    c = creds or {}
    # source="ebay" is what routes later edits down the Trading path, exactly
    # like a listing imported from the seller's store.
    listing.source = "ebay"
    listing.ebay_listing_id = str(item_id)
    listing.view_url = view_url
    # Which account it landed on, so a later account switch can tell this
    # listing apart from one made on the next account. Both halves, and both
    # overwritten: this item was minted on THIS account, so an id the record
    # carried from an earlier one is history -- kept, it made `owns` refuse
    # the account that had just listed it. "" (identity unreadable) means
    # unknown, which `owns` reads by name.
    listing.ebay_account = (c.get("ebay_username") or "").strip()
    listing.ebay_account_id = (c.get("ebay_user_id") or "").strip()


def push_edit(token: str, listing: Listing,
              image_urls: Optional[list[str]] = None) -> dict:
    """Send an edited imported listing back to eBay. Raises TradingError with
    eBay's own reason on failure.

    `image_urls` overrides which photo URLs eBay gets: the caller passes our
    own /media URLs when the local working copies changed (eBay ingests fresh
    EPS derivatives), and the existing ebayimg URLs when nothing changed (no
    re-upload churn). Default: the listing's current eBay-hosted URLs."""
    taxonomy.sanitize_specifics(listing)  # same guard as create_on_ebay
    offsite.scrub(listing, only=set(listing.dirty_fields))
    urls = image_urls or listing.image_urls or None
    # Trading's revise, or the Listing API's when its switch is on and the
    # seller's connection can make it (services/listing_api_route).
    return listing_api_route.revise_listing(
        token, listing.ebay_listing_id, listing, urls,
        on_trading=lambda: ebay_trading.revise_listing(
            token, listing.ebay_listing_id, listing, image_urls=urls))


def end(token: str, listing: Listing) -> dict:
    """End an imported listing on eBay.

    EndItem refuses a listing that already finished — which is exactly the
    state a seller hits when the listing ended (or sold) on eBay first and
    they click End here before a sync catches up. Failing then would strand
    the record under Active with no way to move it. So on a refusal, ask eBay
    what actually became of the listing: a definitive "it already finished"
    comes back as not_live (with how it finished, so the caller can file it
    under Inactive or Sold); anything less definitive re-raises the refusal.
    """
    try:
        # EndItem, or the Listing API's endListing when its switch is on and
        # the seller's connection can make it (services/listing_api_route).
        # Either way a refusal, or an answer lost after sending, lands below,
        # where eBay is asked what became of the listing.
        return listing_api_route.end_listing(
            token, listing.ebay_listing_id,
            on_trading=lambda: ebay_trading.end_listing(
                token, listing.ebay_listing_id))
    except TradingError:
        status = None
        if listing.ebay_listing_id:
            answer = ebay_trading.listing_status(token, listing.ebay_listing_id)
            listing_shadow.status(token, listing.ebay_listing_id, answer)
            status, _sold, _watch = answer
        if status in ("ended", "sold"):
            return {"ended": False, "not_live": True, "status": status,
                    "message": ("This one already sold on eBay — filing it "
                                "under Sold." if status == "sold" else
                                "This listing had already ended on eBay — "
                                "moving it to Inactive.")}
        raise
