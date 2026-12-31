"""Reconciling a listing that both the seller and eBay may have changed.

Not to be confused with services/listing_merge.py, which consolidates two
DRAFTS in this app. This is about one listing that exists in two places at
once, and about the question a mirror cannot answer.

The old sync refreshed price, quantity, counters and photos from eBay and
kept everything else local unless it was blank. So a title fixed in Seller
Hub never arrived — and worse, the revise then sent that stale local title
straight back over the newer one, reported as a successful update.

The reason it could not do better is that it had only two versions to compare
— what we hold and what eBay holds — and two versions cannot distinguish "the
seller edited this here" from "we are holding an old copy of it". Both look
like a difference.

The shadow is the third version: what eBay last told us, stored alongside the
record. With it, one unanswerable question becomes two answerable ones —

    did the local value change since the shadow?   (the seller edited it)
    did the remote value change since the shadow?  (eBay's copy moved on)

    seller only  -> keep local, and send it on the next revise
    eBay only    -> take remote
    both         -> a conflict: hold local, write nothing, ask the seller
    neither      -> nothing to do

Nothing here silently picks a side on a conflict. Picking local is the bug
this replaces; picking remote throws away what the seller just typed.
"""
from __future__ import annotations

import html
import re
from dataclasses import dataclass, field
from typing import Any, Optional

from ..config import log
from ..models import Listing
from .dirty_fields import TRACKED, comparable_field

# Fields eBay owns outright: live counters and sale facts it reports and we
# never push back. They are taken from the remote copy without ceremony.
REMOTE_OWNED = ("watch_count", "sold_quantity", "view_url", "sold_price",
                "sold_at", "ebay_start_time",
                # Whether the listing carries variations is eBay's fact about
                # its shape, never a local edit — and it has to be able to go
                # back to False when the seller removes them, or the
                # quarantine never lifts.
                "has_variations")


# TRACKED fields this merge deliberately does not reconcile.
#
# `videos` is the only one, and it is here because eBay's answer about a
# listing's video is INCOMPLETE BY DESIGN for up to 48 hours: GetItem reports
# a video only once moderation has passed it. Reconciling against that costs
# something in both directions and gains nothing:
#
#   * Treated as eBay's answer while a video is still in review, an empty
#     remote reads as "the seller removed it" and deletes the record of a
#     video that is on its way up -- the id, the local file, and any chance of
#     the next publish naming it.
#   * When both sides do agree, the merge takes eBay's copy of the field --
#     which is an id and a status, with no `file` and no `size`. The video
#     stays on the listing and the seller's own preview of it disappears.
#
# Nothing is lost by staying out. The local record already carries eBay's id
# and eBay's status (the upload records one, the status poll refreshes the
# other), so the two sides do not need a merge to agree; and a revise carries
# <VideoDetails> only when the seller actually edited it, so eBay's copy is
# never overwritten by staying quiet. See listing_sync._LIVE_FIELDS, which
# leaves it out for the same reason.
NOT_RECONCILED = frozenset({"videos"})

# The description is the one TRACKED field the two sides hold in different
# FORMS. This app keeps it as plain text — the AI drafts it that way and the
# editor is a textarea — while eBay renders <Description> as HTML, so the
# publish wraps it in paragraphs on the way out (ebay_trading
# ._description_html). GetItem then hands back the marked-up form of the same
# words, and comparing that byte for byte against the local copy reports an
# edit on every sync of a listing this app published: the description would
# ride along on every revise, and a genuine Seller Hub edit would arrive as a
# conflict over what is only formatting. So descriptions are compared as the
# words they contain.
_TAG_RE = re.compile(r"<[^>]+>")


def _as_text(value: Any) -> str:
    """A description reduced to its words: markup, entities and trailing
    whitespace removed, paragraph breaks kept (they are the seller's)."""
    text = re.sub(r"(?i)<br\s*/?>", "\n", str(value or ""))
    text = re.sub(r"(?i)</p\s*>", "\n\n", text)
    text = html.unescape(_TAG_RE.sub("", text))
    text = "\n".join(line.strip() for line in text.splitlines())
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _versions(name: str, value: Any) -> Any:
    """One side of a field, in the form the other side can be compared to."""
    return _as_text(value) if name == "description" else comparable_field(name, value)


@dataclass
class Merged:
    """The reconciled listing, plus anything that needs the seller."""

    listing: Listing
    #: field name -> {"local": ..., "remote": ...} for both-sided changes.
    conflicts: dict[str, dict[str, Any]] = field(default_factory=dict)
    #: fields taken from eBay in this pass (for logging / the UI).
    took_remote: list[str] = field(default_factory=list)
    #: fields the seller changed that are still pending a push.
    kept_local: list[str] = field(default_factory=list)


# Fields eBay never reports as empty for a listing that is LIVE. A title, a
# category, a price, a currency, a format, a condition and at least one photo
# are what "live" means — eBay will not let a seller remove any of them and
# keep the listing up.
#
# So an empty value for one of these is a PARSE that found nothing: a response
# shape we did not expect, a namespace, a GetSellerList row that carries less
# than GetItem does. The remote dict always holds every key (`_text` returns
# "" for a node it cannot find), so "eBay did not report this" and "eBay
# cleared this" arrived here as the same value — and the merge read it as the
# second.
#
# What that did: a seller's listing, published successfully, came back from a
# routine sync with its category id wiped. Nothing said so. The next publish
# then failed, the editor could not show which field was wrong because the
# category is what the required-aspect list is READ from, and the listing was
# stuck. Reported as "this listing was already published live, successfully,
# and now I can't get it to publish".
#
# Fields that a seller CAN legitimately empty on eBay — a subtitle, condition
# notes, a shipping policy, the item specifics — are deliberately not here and
# still reconcile normally.
NEVER_EMPTY = ("title", "category_id", "price", "currency", "listing_format",
               "condition", "images", "image_urls")


def _is_blank(value: Any) -> bool:
    """Empty in the way a failed parse is empty, not the way 0 is a number."""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (list, tuple, dict)):
        return not value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value <= 0
    return False


def three_way(local: Listing, shadow: Optional[dict], remote: dict,
              dirty: Optional[set[str]] = None) -> Merged:
    """Reconcile `local` against `remote`, using `shadow` as the base.

    `dirty` names the fields the seller is known to have edited. It comes
    from services/dirty_fields and is an ADDITIONAL signal, not the only one:
    a local value that differs from the shadow is treated as edited even if
    the record predates dirty-tracking, which is what keeps existing drafts
    from being silently overwritten on the first sync after this ships.

    With no shadow, NOTHING is reconciled and the local copy stands. That is
    the conservative answer and it matters most on the day this ships: every
    record already in the database has no shadow, so a rule of "no base means
    take eBay's copy" would overwrite every seller's local work at once, on
    the first sync after deploy. Establishing the base is what that first
    sync is for; reconciliation starts on the second.

    (A genuinely new import is unaffected either way — its local copy IS the
    remote one, so there is nothing to choose between.)
    """
    dirty = set(dirty or local.dirty_fields or ())
    merged = local.model_copy(deep=True)
    out = Merged(listing=merged)

    # eBay's own facts, always.
    for name in REMOTE_OWNED:
        if name in remote:
            setattr(merged, name, remote[name])

    if not shadow:
        return out

    for name in TRACKED:
        if name in NOT_RECONCILED:
            continue
        if name not in remote:
            # eBay did not report this field, so it says nothing about it.
            continue
        # ...and neither does an empty value for a field that cannot be empty
        # on a live listing (see NEVER_EMPTY). Taking it as eBay's answer
        # deletes the local value.
        if (name in NEVER_EMPTY and _is_blank(remote[name])
                and not _is_blank(getattr(local, name, None))):
            log.warning("sync: eBay reported no %s for a live listing — keeping "
                        "the local value rather than clearing it", name)
            continue
        base_v = _versions(name, shadow.get(name))
        local_v = _versions(name, getattr(local, name, None))
        remote_v = _versions(name, remote.get(name))

        local_changed = (local_v != base_v) or (name in dirty)
        remote_changed = remote_v != base_v

        if remote_changed and not local_changed:
            setattr(merged, name, remote[name])
            out.took_remote.append(name)
        elif local_changed and remote_changed:
            if local_v == remote_v:
                # The same edit arrived from both directions. Nothing to ask.
                setattr(merged, name, remote[name])
                continue
            out.conflicts[name] = {"local": getattr(local, name, None),
                                   "remote": remote.get(name)}
        elif local_changed:
            out.kept_local.append(name)

    # A field under conflict must not also be queued for a push: writing it
    # would resolve the conflict in the local copy's favour, silently, which
    # is the behaviour being removed.
    merged.dirty_fields = sorted(dirty - set(out.conflicts))
    return out


def shadow_from(remote: dict) -> dict:
    """The snapshot to store as the new base after eBay confirms a state.

    Only the reconcilable fields: the shadow exists to answer "did this
    change since we last agreed", and carrying live counters in it would make
    every watch-count tick look like an edit. NOT_RECONCILED is left out for
    the matching reason -- a base nothing compares against is noise that the
    next reader has to work out is unused.
    """
    return {name: remote[name] for name in TRACKED
            if name in remote and name not in NOT_RECONCILED}


# Field names as a seller would say them. `package_weight_lb` is a column
# name; putting it in a sentence asks somebody to work out what the app meant.
FIELD_LABELS = {
    "title": "title",
    "subtitle": "subtitle",
    "description": "description",
    "brand": "brand",
    "condition": "condition",
    "condition_description": "condition notes",
    "condition_descriptors": "card grading",
    "category_id": "category",
    "store_category_id": "store category",
    "price": "price",
    "quantity": "quantity",
    "currency": "currency",
    "listing_format": "listing format",
    "auction_start_price": "auction start price",
    "auction_duration": "auction duration",
    "package_weight_lb": "package weight",
    "package_weight_oz": "package weight",
    "package_length_in": "package length",
    "package_width_in": "package width",
    "package_height_in": "package height",
    "fulfillment_policy_id": "shipping policy",
    "item_specifics": "item specifics",
    "images": "photos",
    "image_urls": "photos",
    "videos": "video",
}

# Long enough to recognise a value, short enough for a banner. A description
# conflict is two multi-kilobyte blobs; those belong in the editor.
_PREVIEW = 200


def _preview(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (list, tuple)):
        text = ", ".join(str(v) for v in value)
    elif isinstance(value, dict):
        text = ", ".join(f"{k}: {v}" for k, v in value.items())
    else:
        text = str(value)
    text = " ".join(text.split())
    return text if len(text) <= _PREVIEW else text[:_PREVIEW - 1] + "…"


def describe_conflicts(conflicts: Optional[dict]) -> list[dict]:
    """A conflict map as something that can be shown to a seller.

    The merge is right to send neither value, but refusing to choose is only
    half an answer: nothing said so, and the seller found their edit missing
    from eBay with no reason given. This is the other half — what was held
    back, and what the two sides say.
    """
    out = []
    # `name`, not `field`: dataclasses.field is imported at the top of this
    # module and a loop variable would shadow it.
    for name, pair in sorted((conflicts or {}).items()):
        out.append({
            "field": name,
            "label": FIELD_LABELS.get(name, name.replace("_", " ")),
            "mine": _preview((pair or {}).get("local")),
            "ebay": _preview((pair or {}).get("remote")),
        })
    return out


def resolve(listing, field: str, choice: str) -> None:
    """Settle one conflicted field on `listing`, in place.

    `choice` is "mine" or "ebay". Only a field that is actually in conflict
    can be settled: without that check this is a general "set any field to
    this value" endpoint reached from a stale tab, on a screen the seller
    opened to answer a different question.

    The shadow moves to eBay's value either way, and that is the part worth
    reading twice. The shadow records what eBay LAST TOLD US, not what we
    would like it to say. Keeping the local value does not change what eBay
    currently holds, so leaving the old base behind would make eBay look like
    it had changed the field again on the next sync — re-raising a conflict
    the seller has already answered, every time, forever.
    """
    conflicts = dict(getattr(listing, "conflicts", None) or {})
    pair = conflicts.get(field)
    if not pair:
        raise ValueError(f"{field!r} is not waiting on an answer.")
    if choice not in ("mine", "ebay"):
        raise ValueError("Choose 'mine' or 'ebay'.")

    if choice == "ebay":
        setattr(listing, field, pair.get("remote"))
        listing.clear_dirty(field)
    else:
        setattr(listing, field, pair.get("local"))
        # Queued for the next revise. Without this, "keep mine" would settle
        # the record and still never send the seller's value to eBay, which is
        # the exact silence this whole change is about.
        listing.mark_dirty(field)

    shadow = dict(getattr(listing, "remote_shadow", None) or {})
    if shadow:
        shadow[field] = pair.get("remote")
        listing.remote_shadow = shadow
    conflicts.pop(field, None)
    listing.conflicts = conflicts
