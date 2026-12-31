"""Writing a listing back without undoing what changed since it was read.

Most writers in this app read a listing, work for a while (an eBay call, an
AI call, a photo download) and then write. Writing their whole copy back put
the early read over whatever was saved meanwhile: a publish that finished
during an autofill went back to being a draft, a price saved on a phone was
reverted by a bulk fill started on a laptop, a revise put a sold listing
back to "published".

`save_changes` writes only what the writer itself changed, relative to the
record it read, onto the row as it is under the lock:

* a top-level field is taken from the writer's copy only when the writer
  changed it (compared after both copies are put through `Listing`, so a
  default the model fills in is not mistaken for a change); every other
  field keeps what is stored now;
* `marketplaces` the same way, one marketplace at a time;
* `dirty_fields` by set arithmetic: the marks the writer cleared are
  cleared, the ones it added are added, and marks somebody else added
  meanwhile stay;
* the status only when the writer changed it and the row is still at the
  status the writer read (a publish or a sale that landed meanwhile is
  newer than anything the writer knew), and never off `sold`; a sale the
  marketplace reported is the one status that lands regardless.

Two writers changing the SAME field are still last-writer-wins; that is
what the revision (`expect_rev`, the `If-Match` precondition below) is for.

Without a database, or for a row that does not exist yet, it falls through
to `db.upsert_listing` with the arguments the caller would have used before,
so every test stand-in and every deployment without a database sees exactly
the old write.

The other half of this module is the client's precondition: a save or a
publish may say which revision of the listing it was made from (`If-Match:
<rev>`, or the weaker `base_updated_at` in the body), and is refused with
409 `listing_changed` and the current copy when the row has moved since.
Without either, nothing changes for the caller, which is what keeps the
installed app builds working.
"""
from __future__ import annotations

import copy
import datetime as _dt
import logging
from dataclasses import dataclass
from typing import Any, Callable, Optional

from fastapi import Depends, Request
from fastapi.responses import JSONResponse

from .. import db as _db
from .. import storage
from ..models import Listing
from .dirty_fields import comparable_field

log = logging.getLogger(__name__)

# The status a save never moves a row off (see the module note).
SOLD = "sold"

_DIRTY = "dirty_fields"
_MARKETPLACES = "marketplaces"

CHANGED_DETAIL = ("This listing was changed somewhere else after you opened "
                  "it. Here is the latest version; check it and save again.")
GONE_DETAIL = ("This listing was deleted somewhere else after you opened it.")


# ---------------------------------------------------------------------------
# Applying one writer's changes
# ---------------------------------------------------------------------------

def _normal(doc: Optional[dict]) -> dict:
    """`doc` the way `Listing` spells it: every model field present, with
    the model's default where the document had none. Keys the model does not
    know are kept as they are. A document the model refuses is compared raw,
    which can only make more fields look changed, never fewer."""
    doc = dict(doc or {})
    try:
        known = Listing(**{k: v for k, v in doc.items()
                           if k in Listing.model_fields}).model_dump()
    except Exception:  # noqa: BLE001 - a raw comparison is the safe fallback
        return doc
    return {**doc, **known}


def _marks(doc: dict) -> list[str]:
    marks = doc.get(_DIRTY) or []
    return [str(m) for m in marks] if isinstance(marks, (list, tuple)) else []


def merge_marks(stored: list[str], base: list[str], new: list[str]) -> list[str]:
    """`stored` without the marks the writer cleared, plus the ones it added.

    In the stored order, then the writer's additions in its own order, each
    once. A mark somebody else added between the writer's read and this
    write is in `stored` and in neither of the writer's copies, so it stays.
    """
    cleared = set(base) - set(new)
    added = [m for m in new if m not in set(base)]
    out: list[str] = []
    for mark in [*stored, *added]:
        if mark not in cleared and mark not in out:
            out.append(mark)
    return out


def changed_fields(base: Optional[dict], new: Optional[dict]) -> list[str]:
    """The top-level fields `new` changed relative to `base`, both normalised."""
    b, n = _normal(base), _normal(new)
    return [k for k in sorted(set(b) | set(n))
            if k != _DIRTY and b.get(k) != n.get(k)]


def apply_changes(stored: Optional[dict], base: Optional[dict],
                  new: Optional[dict]) -> dict:
    """`stored` with only what `new` changed relative to `base` applied.

    `base` is the document the writer read, `new` the one it would have
    written. Pure: nothing here reads or writes the database.
    """
    out = copy.deepcopy(dict(stored or {}))
    b, n = _normal(base), _normal(new)
    for key in changed_fields(b, n):
        if key == _MARKETPLACES and isinstance(n.get(key), dict):
            bm = b.get(key) if isinstance(b.get(key), dict) else {}
            nm = n[key]
            sm = dict(out.get(key) or {}) if isinstance(out.get(key), dict) else {}
            for mk in set(bm) | set(nm):
                if bm.get(mk) == nm.get(mk):
                    continue
                if mk in nm:
                    sm[mk] = copy.deepcopy(nm[mk])
                else:
                    sm.pop(mk, None)
            out[key] = sm
        elif key in n:
            out[key] = copy.deepcopy(n[key])
        else:
            out.pop(key, None)
    marks = merge_marks(_marks(out), _marks(b), _marks(n))
    if marks or _DIRTY in out or _DIRTY in n:
        out[_DIRTY] = marks
    return out


def _status_after(current: Optional[str], base_status: Optional[str],
                  status: Optional[str]) -> Optional[str]:
    """The status to write: the writer's, only when it changed it, only while
    the row is still at the status the writer read (a publish, a sale or an
    end that landed meanwhile is newer than anything this writer knew), and
    never off `sold` -- a sold listing is an archive record of one sale.

    The one status that lands whatever happened meanwhile is `sold` itself:
    a sale is the marketplace's fact, newer than any stage the writer could
    have missed, and the caller goes on to archive the listing (its photos
    are purged) on the strength of it."""
    if status is None or status == base_status:
        return None
    if current == SOLD:
        return None
    if status == SOLD:
        return SOLD
    if current != base_status:
        return None
    return status


def save_changes(listing_id: str, base: Optional[dict], new: dict, *,
                 status: Optional[str] = None,
                 fallback_status: Optional[str] = None,
                 user_id: Optional[str] = None,
                 when: Optional[_dt.datetime] = None,
                 expect_rev: Optional[int] = None,
                 store: Any = None):
    """Write the changes `new` makes to `base` onto `listing_id` as it is now.

    `base` is the RECORD the writer read (`{"listing": ..., "status": ...}`),
    `new` the document it would have written, `status` the status it would
    have written (None: the stage is not this writer's to touch).
    `fallback_status` is the status the writer passed to `upsert_listing`
    before this helper existed; it is what a plain upsert -- no database, or
    no row yet -- is still given, so those paths write exactly what they
    always did. Returns the persisted document (truthy, with `.rev` and
    `.updated_at` from the database), a falsy `db.RevisionConflict` when
    `expect_rev` no longer matches, or a falsy value when the write did not
    land. `store` is the db module the caller holds (main's, which a test may
    have replaced); the real one by default.
    """
    store = store if store is not None else _db
    base_doc = (base or {}).get("listing") or {}
    base_status = (base or {}).get("status")
    plain_status = fallback_status or status or base_status or "draft"
    locked = getattr(store, "mutate_listing_data", None)
    if not store.enabled() or locked is None:
        # No database -- or a stand-in store that only knows the plain write.
        return store.upsert_listing(listing_id, new, status=plain_status,
                                    user_id=user_id,
                                    **({"when": when} if when else {}))
    extra: dict = {}
    if expect_rev is not None:
        extra["expect_rev"] = expect_rev
    if when is not None:
        extra["when"] = when

    def _apply(stored: dict) -> dict:
        return apply_changes(stored, base_doc, new)

    def _status(current: Optional[str]) -> Optional[str]:
        return _status_after(current, base_status, status)

    # No callable when the writer moves no stage: the row's status is then
    # simply not touched, and a stand-in that only knows plain statuses
    # reads it as the None it is.
    result = locked(
        listing_id, _apply, status=_status if status is not None else None,
        user_id=user_id, **extra)
    if result is not None:
        return result
    # None is "no such row" or "the write failed". Only a row that is not
    # there is created, with the arguments the caller used before this
    # helper existed; a failure stays a failure.
    if _row_is_there(store, listing_id):
        return None
    if expect_rev:
        # The client wrote from a revision of a row that is gone now.
        kind = getattr(store, "RevisionConflict", None)
        return kind(None) if kind is not None else None
    landed = store.upsert_listing(listing_id, new, status=plain_status,
                                  user_id=user_id,
                                  **({"when": when} if when else {}))
    return new if landed else None


def revision_of_record(record: Any) -> dict:
    """`rev` and `updated_at` of a record read back, for the answer; empty
    when it carries no revision."""
    if not isinstance(record, dict) or not isinstance(record.get("rev"), int):
        return {}
    return {"rev": record["rev"], "updated_at": record.get("updated_at")}


def snapshot(record: Any) -> dict:
    """A deep copy of a record, for a writer about to change its own copy in
    place: the base `save_changes` compares against has to be the record as
    it was read, not the same object after the writer's edits."""
    return copy.deepcopy(dict(record or {}))


def mutate_or_fallback(listing_id: str, mutate: Callable[[dict], Any], *,
                       fallback: Callable[[], Any],
                       user_id: Optional[str] = None,
                       status: Any = None, store: Any = None):
    """`mutate` on the row under its lock -- or, where there is no database
    or no row, `fallback()`: the write the caller made before this helper
    existed, so a deployment without a database and every test stand-in see
    exactly that. Returns the persisted document, what `fallback` returned,
    or None when the locked write did not land."""
    store = store if store is not None else _db
    locked = getattr(store, "mutate_listing_data", None)
    if store.enabled() and locked is not None:
        result = locked(listing_id, mutate, status=status, user_id=user_id)
        if result is not None:
            return result
        if _row_is_there(store, listing_id):
            return None
    return fallback()


def _row_is_there(store: Any, listing_id: str) -> bool:
    """After a locked write answered None: is that because the write failed
    (a row is there, or the read could not tell -- either way nothing may be
    written blind over it) rather than because there is no row at all?"""
    strict = getattr(store, "get_listing_strict", None)
    return strict is not None and strict(listing_id) is not None


def as_listing(saved: Any, fallback: Listing) -> Listing:
    """The copy to mirror to disk after a write: the document the database
    persisted when it answered with one (it carries what other writers saved
    meanwhile), the writer's own copy otherwise (no database)."""
    if isinstance(saved, dict) and saved:
        try:
            return Listing(**{k: v for k, v in saved.items()
                              if k in Listing.model_fields})
        except Exception:  # noqa: BLE001 - the writer's copy is still sound
            return fallback
    return fallback


def revision_of(saved: Any) -> dict:
    """`rev` and `updated_at` of a persisted write, for the answer; empty when
    the write has none to give (no database)."""
    rev = getattr(saved, "rev", None)
    if not isinstance(rev, int):
        return {}
    return {"rev": rev, "updated_at": getattr(saved, "updated_at", None)}


FILL_NOT_SAVED = ("The filled-in details couldn't be saved just now. Try "
                  "this listing again in a moment.")


def save_fill(listing_id: str, base: Optional[dict], listing: Listing, *,
              fallback_status: str, user_id: Optional[str] = None,
              store: Any = None) -> bool:
    """A fill's write (bulk "Fill in details", "Finish everything"): the
    fields the fill changed against `base`, the record it read before the AI
    call, onto the row as it is now; then the on-disk copy. False when a
    database is configured and the write did not land."""
    store = store if store is not None else _db
    saved = save_changes(listing_id, base, listing.model_dump(),
                         fallback_status=fallback_status, user_id=user_id,
                         store=store)
    if store.enabled() and not saved:
        return False
    storage.save_listing(listing_id, as_listing(saved, listing))
    return True


def append_images(listing_id: str, names: list[str], *,
                  user_id: Optional[str] = None, store: Any = None):
    """Append `names` to the stored listing's `images`, under the row lock,
    each name once, and mirror the result to disk. Returns the persisted
    document, or None when there is no database or no row yet (a first
    upload's photos are written onto the draft its identify job creates)."""
    store = store if store is not None else _db
    if not names or not store.enabled():
        return None

    def _append(stored: dict) -> dict:
        have = [str(n) for n in (stored.get("images") or [])]
        added = [n for n in dict.fromkeys(names) if n not in have]
        if not added:
            return stored
        stored["images"] = have + added
        # Marked changed, as the client's save of its copy used to mark it:
        # a revise sends the photo set only when `images` is marked, and
        # with the names already stored no later save finds a diff to mark.
        marks = [str(m) for m in stored.get(_DIRTY) or ()]
        if "images" not in marks:
            stored[_DIRTY] = sorted(marks + ["images"])
        return stored

    saved = store.mutate_listing_data(listing_id, _append, status=None,
                                      user_id=user_id)
    if not saved:
        return None
    try:
        storage.save_listing(listing_id, Listing(**{
            k: v for k, v in saved.items() if k in Listing.model_fields}))
    except Exception as exc:  # noqa: BLE001 - the DB row is the truth
        log.warning("photos: disk mirror not updated for %s: %s", listing_id, exc)
    return saved


class StatusMoved:
    """The falsy answer of `write_if_status`: the row is at a stage that
    write may not touch. Carries the record as it is now."""

    __slots__ = ("record",)

    def __init__(self, record: Optional[dict]):
        self.record = record

    def __bool__(self) -> bool:
        return False

    @property
    def status(self) -> Optional[str]:
        return (self.record or {}).get("status")


_WRITE_TRIES = 3


def write_if_status(listing_id: str, document: dict, *,
                    may_write: Callable[[Optional[str]], bool],
                    status: str, user_id: Optional[str] = None,
                    store: Any = None):
    """Write `document` whole onto `listing_id` -- only while the row's status
    still passes `may_write`, or as a new row when there is none.

    For a writer whose result replaces the listing (a redraft from the
    photos) and so must not land on a listing that has since become
    something else -- published, sold, ended -- while it worked. The status
    is judged on a fresh read and the write is made at that read's revision,
    so a row that moves in between is read and judged again rather than
    overwritten.

    Returns the persisted document (truthy), a falsy `StatusMoved` carrying
    the record when the row is at a stage it may not touch, or a falsy value
    when the write did not land. Without a database it is the plain upsert
    the caller made before, with the same arguments.
    """
    store = store if store is not None else _db
    if not store.enabled():
        return store.upsert_listing(listing_id, document, status=status,
                                    user_id=user_id)
    unavailable = getattr(store, "UNAVAILABLE", None)
    for _ in range(_WRITE_TRIES):
        rec = store.get_listing_strict(listing_id)
        if rec is None:
            # Nothing to judge: a first draft. Created with the arguments
            # the writer always used.
            landed = store.upsert_listing(listing_id, document, status=status,
                                          user_id=user_id)
            return document if landed else None
        if rec is unavailable:
            return None
        if not may_write(rec.get("status")):
            return StatusMoved(rec)
        result = store.mutate_listing_data(
            listing_id, lambda _stored: copy.deepcopy(document),
            status=status, user_id=user_id,
            expect_rev=int(rec.get("rev") or 0))
        if is_conflict(result, store):
            continue        # moved since the read: judge it again
        return result
    return None


def is_conflict(result, store: Any = None) -> bool:
    """True when a write was refused because the row moved past the caller's
    revision (see db.RevisionConflict)."""
    store = store if store is not None else _db
    kind = getattr(store, "RevisionConflict", None)
    return kind is not None and isinstance(result, kind)


# ---------------------------------------------------------------------------
# A refusal a seller can read
# ---------------------------------------------------------------------------

def refusal(status_code: int, code: str, detail: str, **extra) -> JSONResponse:
    """A refusal with a top-level `code` and a plain-sentence `detail`.

    Returned by the route rather than raised: an HTTPException answers
    `{"detail": ...}` and nothing else, and an installed app shows `detail`
    as text, so a refusal that needs a `code` beside it is built here and
    keeps `detail` a sentence."""
    return JSONResponse(status_code=status_code,
                        content={"code": code, "detail": detail, **extra})


# ---------------------------------------------------------------------------
# A redraft (Start over, a scan) is for drafts
# ---------------------------------------------------------------------------

NOT_A_DRAFT_DETAIL = (
    "Only a draft can be started over, and this listing isn't a draft any "
    "more. Duplicate it and edit the copy instead.")

_STAGE_WORDS = {"published": "went live", "live": "went live",
                "sold": "sold", "ended": "ended",
                "unlisted": "was moved to your inventory"}


def may_redraft(status: Optional[str]) -> bool:
    """Whether a listing at `status` may be rewritten from its photos: a
    draft, a scan, a dry run, or no row yet. A listing that is live, sold,
    ended or in the inventory is a marketplace's or a sale's record, and a
    redraft would turn it back into a draft with no marketplace id."""
    from ..marketplaces.state import STICKY_STATUSES
    return (status or "") not in STICKY_STATUSES


def not_a_draft(status: Optional[str]) -> JSONResponse:
    """409 not_a_draft: Start over (or a scan) sent at a listing that is not
    a draft."""
    return refusal(409, "not_a_draft", NOT_A_DRAFT_DETAIL, status=status)


def redraft_overtaken(status: Optional[str]) -> str:
    """The sentence a redraft ends with when its listing stopped being a
    draft while the AI worked, and so was left as it is."""
    what = _STAGE_WORDS.get(status or "", "stopped being a draft")
    return (f"This listing {what} while the AI was redrafting it, so the new "
            "draft wasn't saved over it. You weren't charged for the redraft.")


# ---------------------------------------------------------------------------
# The client's precondition: If-Match / base_updated_at
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Precondition:
    """Which copy of the listing the client says it is writing from.

    `invalid` is a precondition that was sent but could not be read: the
    route answers it with `bad_precondition()` once it has checked who is
    asking (a dependency cannot answer for the route)."""

    rev: Optional[int] = None
    updated_at: Optional[str] = None
    invalid: bool = False

    @property
    def given(self) -> bool:
        return self.rev is not None or self.updated_at is not None


NO_PRECONDITION = Precondition()
_UNREADABLE = Precondition(invalid=True)

BAD_PRECONDITION_DETAIL = (
    "The version this change was made from could not be read. Reload the "
    "listing and try again.")


def bad_precondition() -> JSONResponse:
    """400 bad_precondition: an If-Match or base_updated_at that says nothing
    this server can compare."""
    return refusal(400, "bad_precondition", BAD_PRECONDITION_DETAIL)


def parse_if_match(raw: Optional[str]) -> Optional[int]:
    """The revision in an If-Match header: `5`, `"5"` or `W/"5"`. None for no
    header or `*` (any revision). Raises ValueError for anything else."""
    text = (raw or "").strip()
    if not text or text == "*":
        return None
    if text[:2] in ("W/", "w/"):
        text = text[2:].strip()
    text = text.strip('"').strip()
    if not text.isdigit() or len(text) > 12:
        raise ValueError("unreadable If-Match")
    return int(text)


async def precondition(request: Request) -> Precondition:
    """FastAPI dependency: the precondition a save or publish carries.

    `If-Match: <rev>` outranks `base_updated_at`, a top-level field of the
    JSON body that a client already holding only the listing's `updated_at`
    may send. The body is read from the request's own cache, so the route's
    body parsing is untouched. Neither sent: NO_PRECONDITION, and the route
    behaves exactly as it did before this existed."""
    try:
        rev = parse_if_match(request.headers.get("if-match"))
    except ValueError:
        return _UNREADABLE
    if rev is not None:
        return Precondition(rev=rev)
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 - no JSON body means no fallback field
        return NO_PRECONDITION
    stamp = body.get("base_updated_at") if isinstance(body, dict) else None
    if stamp is None or stamp == "":
        return NO_PRECONDITION
    if not isinstance(stamp, str) or _instant(stamp) is None:
        return _UNREADABLE
    return Precondition(updated_at=stamp)


# The route parameter default: `pre: Precondition = PRECONDITION`.
PRECONDITION = Depends(precondition)


def _instant(text: Optional[str]) -> Optional[_dt.datetime]:
    try:
        when = _dt.datetime.fromisoformat(str(text or "").strip()
                                          .replace("Z", "+00:00"))
    except ValueError:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=_dt.timezone.utc)
    return when


class ListingChanged(Exception):
    """The row moved past the copy the client wrote from. Carries the record
    as it is now (None when it is gone) for the 409 to show."""

    def __init__(self, record: Optional[dict]):
        super().__init__("listing changed")
        self.record = record

    def response(self) -> JSONResponse:
        return changed_response(self.record)


def changed_response(record: Optional[dict]) -> JSONResponse:
    """409 listing_changed, with the current copy for the client to rebase on
    (`listing` is null when the listing was deleted)."""
    rec = record or {}
    return refusal(
        409, "listing_changed", CHANGED_DETAIL if record else GONE_DETAIL,
        listing=rec.get("listing") if record else None,
        rev=int(rec.get("rev") or 0),
        status=rec.get("status"),
        updated_at=rec.get("updated_at"))


def expected_rev(pre: Precondition, record: Optional[dict]) -> Optional[int]:
    """The revision a write must land on, from the client's precondition and
    the record as just read; raises ListingChanged when it already cannot.

    None means "no precondition": the write behaves exactly as before."""
    if not pre.given:
        return None
    current = int((record or {}).get("rev") or 0)
    if pre.rev is not None:
        if record is None:
            if pre.rev == 0:
                return None          # a new listing, written from nothing
            raise ListingChanged(None)
        if pre.rev != current:
            raise ListingChanged(record)
        return current
    # base_updated_at: weaker, because it is compared here and not under the
    # lock -- the revision read alongside it is what the write then holds.
    if record is None:
        raise ListingChanged(None)
    if _instant(pre.updated_at) != _instant(record.get("updated_at")):
        raise ListingChanged(record)
    return current


def check(pre: Precondition, record: Optional[dict]) -> None:
    """For a route that only CHECKS the precondition before its own writes
    (publish): raises ListingChanged when the record has moved."""
    expected_rev(pre, record)


# ---------------------------------------------------------------------------
# PATCH's `_base`: what the client believes is stored
# ---------------------------------------------------------------------------

def _through_model(doc: dict, overrides: dict) -> Optional[dict]:
    """`doc` with `overrides` laid over it, as `Listing` spells it; None when
    the model refuses the result."""
    known = {k: v for k, v in {**(doc or {}), **overrides}.items()
             if k in Listing.model_fields}
    try:
        return Listing(**known).model_dump()
    except Exception:  # noqa: BLE001 - the caller falls back to raw values
        return None


def base_conflicts(stored: Optional[dict], base: dict,
                   fields) -> list[dict]:
    """The fields among `fields` whose stored value is not what the client
    believed (`base[field]`), each as `{"field", "theirs"}`.

    Both sides are put through `Listing` over the stored document before
    they are compared, so 25 and 25.0 are one price and a field the row has
    never held is its default; a value the model refuses is compared as
    sent. A field the client sent no belief about is not judged. `theirs` is
    the stored value as `Listing` spells it -- what the answer's `listing`
    carries -- so the client can show it beside its own.
    """
    stored = dict(stored or {})
    judged = [f for f in fields if f in base]
    if not judged:
        return []
    now = _through_model(stored, {}) or stored
    believed = _through_model(stored, {f: base[f] for f in judged})
    out: list[dict] = []
    for name in judged:
        if believed is not None:
            mine = believed.get(name)
        else:
            alone = _through_model(stored, {name: base[name]})
            mine = alone.get(name) if alone is not None else base[name]
        theirs = now.get(name, stored.get(name))
        if comparable_field(name, theirs) != comparable_field(name, mine):
            out.append({"field": name, "theirs": copy.deepcopy(theirs)})
    return out
