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
* the status only when the writer changed it, and never off `sold`.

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
from dataclasses import dataclass
from typing import Any, Optional

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

from .. import db as _db
from ..models import Listing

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
    """The status to write: the writer's, only when it changed it, and never
    off `sold` -- a sold listing is an archive record of one sale."""
    if status is None or status == base_status:
        return None
    if current == SOLD and status != SOLD:
        return None
    return status


def save_changes(listing_id: str, base: Optional[dict], new: dict, *,
                 status: Optional[str] = None,
                 user_id: Optional[str] = None,
                 when: Optional[_dt.datetime] = None,
                 expect_rev: Optional[int] = None,
                 store: Any = None):
    """Write the changes `new` makes to `base` onto `listing_id` as it is now.

    `base` is the RECORD the writer read (`{"listing": ..., "status": ...}`),
    `new` the document it would have written, `status` the status it would
    have written. Returns the persisted document (truthy, with `.rev` and
    `.updated_at` from the database), a falsy `db.RevisionConflict` when
    `expect_rev` no longer matches, or a falsy value when the write did not
    land. `store` is the db module the caller holds (main's, which a test may
    have replaced); the real one by default.
    """
    store = store if store is not None else _db
    base_doc = (base or {}).get("listing") or {}
    base_status = (base or {}).get("status")
    if not store.enabled():
        return store.upsert_listing(listing_id, new,
                                    status=status or base_status or "draft",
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

    result = store.mutate_listing_data(listing_id, _apply, status=_status,
                                       user_id=user_id, **extra)
    if result is not None:
        return result
    # None is "no such row" or "the write failed". Only a row that is not
    # there is created, with the arguments the caller used before this
    # helper existed; a failure stays a failure.
    if store.get_listing_strict(listing_id) is not None:
        return None
    if expect_rev:
        # The client wrote from a revision of a row that is gone now.
        kind = getattr(store, "RevisionConflict", None)
        return kind(None) if kind is not None else None
    landed = store.upsert_listing(listing_id, new,
                                  status=status or base_status or "draft",
                                  user_id=user_id,
                                  **({"when": when} if when else {}))
    return new if landed else None


def is_conflict(result, store: Any = None) -> bool:
    """True when a write was refused because the row moved past the caller's
    revision (see db.RevisionConflict)."""
    store = store if store is not None else _db
    kind = getattr(store, "RevisionConflict", None)
    return kind is not None and isinstance(result, kind)


# ---------------------------------------------------------------------------
# The client's precondition: If-Match / base_updated_at
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Precondition:
    """Which copy of the listing the client says it is writing from."""

    rev: Optional[int] = None
    updated_at: Optional[str] = None

    @property
    def given(self) -> bool:
        return self.rev is not None or self.updated_at is not None


NO_PRECONDITION = Precondition()


def _refuse_precondition() -> HTTPException:
    return HTTPException(400, {
        "code": "bad_precondition",
        "detail": "The version this change was made from could not be read. "
                  "Reload the listing and try again."})


def parse_if_match(raw: Optional[str]) -> Optional[int]:
    """The revision in an If-Match header: `5`, `"5"` or `W/"5"`. None for no
    header or `*` (any revision). Anything else is a client mistake: 400."""
    text = (raw or "").strip()
    if not text or text == "*":
        return None
    if text[:2] in ("W/", "w/"):
        text = text[2:].strip()
    text = text.strip('"').strip()
    if not text.isdigit() or len(text) > 12:
        raise _refuse_precondition()
    return int(text)


async def precondition(request: Request) -> Precondition:
    """FastAPI dependency: the precondition a save or publish carries.

    `If-Match: <rev>` outranks `base_updated_at`, a top-level field of the
    JSON body that a client already holding only the listing's `updated_at`
    may send. The body is read from the request's own cache, so the route's
    body parsing is untouched."""
    rev = parse_if_match(request.headers.get("if-match"))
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
        raise _refuse_precondition()
    return Precondition(updated_at=stamp)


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
    """409 listing_changed, with the current copy for the client to rebase on."""
    rec = record or {}
    return JSONResponse(status_code=409, content={
        "code": "listing_changed",
        "detail": CHANGED_DETAIL if record else GONE_DETAIL,
        "listing": rec.get("listing") if record else None,
        "rev": int(rec.get("rev") or 0),
        "status": rec.get("status"),
        "updated_at": rec.get("updated_at"),
    })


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
