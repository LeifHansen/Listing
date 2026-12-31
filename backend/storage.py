"""Tiny filesystem-backed session store.

Each session gets a directory under data/sessions/<id>/ containing:
  original/   - uploaded source images
  optimized/  - processed images served to the UI
  listing.json - the latest saved listing draft
"""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import time
import uuid
from pathlib import Path
from typing import Optional

from . import config
from .config import log
from .errors import InvalidSessionId
from .models import Listing


def new_session_id() -> str:
    """A fresh session id: a full uuid4 hex, not a 12-character prefix.

    12 hex characters is 48 bits with no uniqueness check against the
    database. Ids are not the security boundary — they travel in public
    /media URLs by design, and the guard is deps.assert_session_owner — but a
    birthday collision would silently merge two sellers' photos into one
    directory, which no error would ever report.
    """
    return uuid.uuid4().hex


# What a session id may contain. Leading character is alphanumeric so an id
# can never start with "-" or "_" and be mistaken for a flag or a hidden file;
# the rest also allows "-" and "_" because imported listings are minted as
# "ebay-<item id>" (services/listing_sync.py) and job mirrors use "_".
# At most 64 characters: the id is the key of listings, media_purges and
# cutout_photos, all VARCHAR(64). The bound was 128, so a 65-128 character id
# passed here and then failed every insert on Postgres (SQLite ignores the
# length, which is why no test saw it). Every id this app mints is far under
# it: a 32-character uuid hex, or "ebay-" plus an item id of at most 19 digits.
_SESSION_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")


def safe_session_name(session_id: str) -> str:
    """The canonical name for a session id — which is the id itself.

    This is THE naming rule for everything keyed by session: the on-disk
    directory and the R2 object key alike. Split naming is how imported
    listings' photos once became invisible to the offload sweep (dir
    "ebay123" vs key ".../ebay-123/..."), so there is exactly one rule.

    It REJECTS rather than rewrites, and that is the security property. The
    old rule deleted every non-alphanumeric character, which made the mapping
    lossy: "abc123" and "abc123-" were different database rows and the same
    directory. The ownership guard asks the database and the file operation
    asks storage, so an id with one character appended missed the row —
    reading as "unowned, allow" — and then landed in the victim's directory.
    Session ids are in every public /media URL, so knowing one is ordinary.

    Accepting or rejecting makes the mapping injective: name(x) == name(y)
    now implies x == y, so an alias cannot be constructed at all. Raises
    ValueError on anything outside the accepted form.
    """
    if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
        # InvalidSessionId is a ValueError, so callers that already catch one
        # are unchanged; the distinct type is what lets the API answer 400
        # instead of letting this escape as a 500.
        raise InvalidSessionId("invalid session id")
    return session_id


def legacy_session_name(session_id: str) -> str:
    """The name this session's files were stored under BEFORE the rule above.

    Used ONLY by the one-shot migration (scripts/migrate_session_ids.py),
    which walks the real session ids in the database and renames each one's
    directory and R2 prefix into the canonical name.

    Deliberately NOT consulted on the request path. A read that fell back to
    this name would reintroduce the whole bug: "3aaeb40637a1-" is a perfectly
    valid id under the rule above, it has no directory of its own, and its
    legacy name is "3aaeb40637a1" — so the fallback would hand the caller the
    victim's photos again, through the front door this time. The migration is
    safe because it is driven by ids that actually exist as rows, not by
    whatever a request asks for.
    """
    return "".join(c for c in (session_id or "") if c.isalnum())


def session_dir(session_id: str) -> Path:
    """The one directory this session's files live in. No fallbacks."""
    return config.SESSIONS_DIR / safe_session_name(session_id)


def image_index(name: str) -> int:
    """The N in "img_NNN.jpg", or -1 for anything else. Used to mint the next
    non-colliding filename when photos are added to an existing session."""
    try:
        return int(name.replace("img_", "").replace(".jpg", ""))
    except ValueError:
        return -1


def ensure_session(session_id: str) -> Path:
    d = session_dir(session_id)
    (d / "original").mkdir(parents=True, exist_ok=True)
    (d / "optimized").mkdir(parents=True, exist_ok=True)
    return d


def original_dir(session_id: str) -> Path:
    return ensure_session(session_id) / "original"


def optimized_dir(session_id: str) -> Path:
    return ensure_session(session_id) / "optimized"


def optimized_path(session_id: str) -> Path:
    """The optimized dir WITHOUT creating anything — for read-only callers
    (the public /media route, studio loads, listings): a GET must never be a
    disk write, and re-creating empty dirs for purged sessions kept undoing
    the orphan sweep."""
    return session_dir(session_id) / "optimized"


# Where a listing's video files live, beside "original" and "optimized". A
# separate directory rather than a name convention inside optimized/, because
# every pass that walks optimized/ -- the image list, the R2 offload, the
# thumbnailer, the AI's own reading of the photos -- would otherwise have to
# learn to skip a 150MB MP4, and the one that forgot would be the one that
# handed it to Pillow.
VIDEO_SUBDIR = "video"

# What a stored video may be called. The name is minted by the upload route,
# never by the client, but it travels in a public /media URL and comes back as
# a path segment -- so it is checked on the way in AND on the way out, with
# the same rule for both. Same reasoning as safe_session_name above: accept or
# reject, never rewrite.
_VIDEO_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.mp4")


def safe_video_name(name: str) -> str:
    """The video filename, or a rejection. Raises ValueError on anything else."""
    if not isinstance(name, str) or not _VIDEO_NAME_RE.fullmatch(name):
        raise ValueError("invalid video name")
    return name


def video_dir(session_id: str) -> Path:
    """The session's video directory, created if absent (for writers)."""
    d = ensure_session(session_id) / VIDEO_SUBDIR
    d.mkdir(parents=True, exist_ok=True)
    return d


def video_path(session_id: str) -> Path:
    """The video directory WITHOUT creating anything -- for readers, exactly
    as optimized_path is to optimized_dir: a GET must never be a disk write,
    and re-creating empty dirs for purged sessions undoes the orphan sweep."""
    return session_dir(session_id) / VIDEO_SUBDIR


# A .mov the seller added, until the MP4 made from it exists. Beside video/ and
# not in it, because everything in there is offloaded to the public bucket as
# the listing's MP4 -- and a phone's .mov says where it was shot.
VIDEO_SOURCE_SUBDIR = "video_source"


def video_source_path(session_id: str, name: str) -> Path:
    """Where the .mov behind the video called `name` waits. Creates nothing."""
    return (session_dir(session_id) / VIDEO_SOURCE_SUBDIR
            / f"{Path(safe_video_name(name)).stem}.mov")


def count_video_try(source: Path) -> int:
    """Count one more attempt at converting `source`, and say how many that
    makes. Kept on disk, a byte an attempt and synced before going on, because
    the attempts worth counting are the ones that took the machine down."""
    with source.with_suffix(".tries").open("ab") as tally:
        tally.write(b".")
        tally.flush()
        os.fsync(tally.fileno())
        return tally.tell()


def drop_video_source(source: Path) -> None:
    """Remove a .mov and everything kept beside it. Never raises.

    The .mov last: it is what the next boot looks for, so whatever could not be
    removed this time is found again."""
    for p in (source.with_suffix(".tries"), source.with_suffix(".part"), source):
        try:
            p.unlink(missing_ok=True)
        except OSError as exc:
            log.warning(f"storage: couldn't remove {p.name}: {exc}")


def history_dir(session_id: str) -> Path:
    d = session_dir(session_id) / "history"
    d.mkdir(parents=True, exist_ok=True)
    return d


def snapshot_image(session_id: str, name: str, keep: int = 10) -> None:
    """Preserve the current working copy of a photo before it's overwritten —
    edits never destroy a version. Snapshots land in history/<name>.<ms>.jpg,
    oldest pruned beyond `keep` per photo. Best-effort: a failed snapshot must
    never block the save itself."""
    try:
        src = optimized_dir(session_id) / name
        if not src.is_file():
            return
        hist = history_dir(session_id)
        shutil.copy2(src, hist / f"{name}.{int(time.time() * 1000)}")
        stem = f"{name}."
        old = sorted((p for p in hist.iterdir() if p.name.startswith(stem)),
                     key=lambda p: p.name)
        for p in old[:-keep]:
            p.unlink(missing_ok=True)
    except Exception as exc:  # noqa: BLE001
        log.warning(f"storage: snapshot failed for {session_id}/{name}: {exc}")


def save_listing(session_id: str, listing: Listing) -> None:
    d = ensure_session(session_id)
    (d / "listing.json").write_text(listing.model_dump_json(indent=2))


NOTES_FILE = "notes.txt"


def save_notes(session_id: str, notes: str) -> None:
    """Remember the seller's own hints for this session's photos.

    They ride the session directory rather than the listing record because
    they are an INPUT to the AI, not part of the draft: nothing publishes
    them, nothing syncs them to a marketplace, and a re-run of the identify
    chain ("Start over") needs them just as much as the first pass did — which
    is the whole reason they are written down instead of being read once off
    the upload request and thrown away.

    Best-effort: a hint that cannot be saved must never fail the upload the
    seller is actually waiting on.
    """
    text = (notes or "").strip()
    try:
        path = ensure_session(session_id) / NOTES_FILE
        if text:
            path.write_text(text)
        else:
            path.unlink(missing_ok=True)
    except (OSError, InvalidSessionId) as exc:
        log.warning(f"storage: could not save notes for {session_id}: {exc}")


def load_notes(session_id: str) -> str:
    """The seller's hints for this session, or "" when there are none."""
    try:
        return (session_dir(session_id) / NOTES_FILE).read_text().strip()
    except (OSError, InvalidSessionId):
        return ""


ITEM_NOTES_FILE = "item_notes.txt"


def save_item_notes(session_id: str, notes: str) -> None:
    """Remember what the seller said about THIS item, at the guidance step.

    A second file rather than more of NOTES_FILE, because the two are
    different claims and the prompt weighs them differently. The notes box on
    the uploader describes a PILE -- several items, some of which these photos
    are not -- and every item of a bulk batch inherits the whole of it. This
    one was typed with these photos on screen, after the batch had already
    split them, so it is about this item and nothing else. Merging them would
    throw that away at exactly the moment it is worth most.

    Written for the same reason the pile's notes are: it is an INPUT to the AI,
    so a re-run of the identify chain months later ("Start over") needs it as
    much as the first pass did.

    Best-effort, like save_notes: guidance that cannot be written must never
    fail the batch the seller is waiting on.
    """
    text = (notes or "").strip()
    try:
        path = ensure_session(session_id) / ITEM_NOTES_FILE
        if text:
            path.write_text(text)
        else:
            path.unlink(missing_ok=True)
    except (OSError, InvalidSessionId) as exc:
        log.warning(f"storage: could not save item notes for {session_id}: {exc}")


def load_item_notes(session_id: str) -> str:
    """What the seller told the AI about this item, or "" when they skipped."""
    try:
        return (session_dir(session_id) / ITEM_NOTES_FILE).read_text().strip()
    except (OSError, InvalidSessionId):
        return ""


ITEM_PRICE_FILE = "item_price.txt"


def save_item_price(session_id: str, price: float | None) -> None:
    """Remember the price the seller typed for THIS item at the review step.

    Beside the item notes and for the same reason: it is an input to the draft
    (the price it goes out at, exactly — see main._price_draft), so a re-run
    of the identify chain after a deploy prices it as the seller said. None
    clears it. Best-effort, like the notes.
    """
    try:
        path = ensure_session(session_id) / ITEM_PRICE_FILE
        if price and price > 0:
            path.write_text(f"{float(price):.2f}")
        else:
            path.unlink(missing_ok=True)
    except (OSError, InvalidSessionId) as exc:
        log.warning(f"storage: could not save item price for {session_id}: {exc}")


def load_item_price(session_id: str) -> float | None:
    """The price the seller typed for this item, or None when they didn't."""
    try:
        value = float((session_dir(session_id) / ITEM_PRICE_FILE).read_text().strip())
    except (OSError, ValueError, InvalidSessionId):
        return None
    return value if value > 0 else None


LOOKUP_FILE = "google_lookup.json"


def save_lookup(session_id: str, found: dict | None) -> None:
    """Remember what Google image search said this item is and sells for.

    Beside the item notes and for the same reason: it is an INPUT to the
    draft — the identification the seller reviewed and approved at the
    guidance step — so a re-run of the identify chain ("Start over", a resume
    after a deploy) drafts from the answer the seller saw rather than asking
    Google again and getting a different one. None clears it.

    Best-effort, like the notes: a lookup that cannot be written must never
    fail the batch the seller is waiting on.
    """
    try:
        path = ensure_session(session_id) / LOOKUP_FILE
        if found:
            path.write_text(json.dumps(found))
        else:
            path.unlink(missing_ok=True)
    except (OSError, TypeError, ValueError, InvalidSessionId) as exc:
        log.warning(f"storage: could not save the Google lookup for {session_id}: {exc}")


def load_lookup(session_id: str) -> dict | None:
    """The saved Google lookup for this session, or None."""
    try:
        data = json.loads((session_dir(session_id) / LOOKUP_FILE).read_text())
    except (OSError, ValueError, InvalidSessionId):
        return None
    return data if isinstance(data, dict) else None


# --- trading cards -------------------------------------------------------------
#
# Three small inputs to the card pass (services/cards), kept beside the notes
# and for the same reason: they are INPUTS, and every re-run of the identify
# chain -- Start over, a resume after a deploy, a retry -- needs them as much
# as the first pass did.
#
#   card_facts.json  what the SELLER said about the card: corrections to its
#                    fields, a certification number typed off the label,
#                    which side of a PSA conflict is right, the raw condition
#                    they confirmed. Wins over every source on every re-run.
#   card_roles.json  which photo is the front, the back, the slab label --
#                    when the card scanner knew, keyed by photo file name.
#   card_codes.json  barcode/QR payloads the seller's device decoded, keyed
#                    by photo file name. Data: a URL in one is parsed for a
#                    certification number and never fetched.
CARD_FACTS_FILE = "card_facts.json"
CARD_ROLES_FILE = "card_roles.json"
CARD_CODES_FILE = "card_codes.json"
CARD_SCAN_FILE = "card_scan.json"


def _save_small_json(session_id: str, name: str, data) -> bool:
    try:
        path = ensure_session(session_id) / name
        if data:
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(data))
            tmp.replace(path)
        else:
            path.unlink(missing_ok=True)
        return True
    except (OSError, InvalidSessionId, TypeError, ValueError) as exc:
        log.warning(f"storage: could not save {name} for {session_id}: {exc}")
        return False


def _load_small_json(session_id: str, name: str):
    try:
        return json.loads((session_dir(session_id) / name).read_text())
    except (OSError, ValueError, InvalidSessionId):
        return None


def save_card_facts(session_id: str, facts: dict | None) -> bool:
    """The seller's own word about this card. Returns whether it landed: the
    route that writes it tells the seller their correction is saved."""
    return _save_small_json(session_id, CARD_FACTS_FILE, facts or None)


def load_card_facts(session_id: str) -> dict:
    data = _load_small_json(session_id, CARD_FACTS_FILE)
    return data if isinstance(data, dict) else {}


def save_card_roles(session_id: str, roles: dict | None) -> None:
    _save_small_json(session_id, CARD_ROLES_FILE, {
        str(k)[:40]: str(v)[:10] for k, v in (roles or {}).items()} or None)


def load_card_roles(session_id: str) -> dict:
    data = _load_small_json(session_id, CARD_ROLES_FILE)
    return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}


def save_card_codes(session_id: str, codes: dict | None) -> None:
    _save_small_json(session_id, CARD_CODES_FILE, {
        str(k)[:40]: [str(c)[:300] for c in (v or [])][:4]
        for k, v in (codes or {}).items() if v} or None)


def load_card_codes(session_id: str) -> dict:
    data = _load_small_json(session_id, CARD_CODES_FILE)
    if not isinstance(data, dict):
        return {}
    return {str(k): [str(c) for c in v][:4] for k, v in data.items() if isinstance(v, list)}


def save_card_scan(session_id: str, scan: dict | None) -> None:
    """The card scanner's own grouping of a pile: which photos are one card,
    in capture order. A bulk batch with one is split by it instead of by the
    AI's grouping pass -- the seller already said which photos go together."""
    _save_small_json(session_id, CARD_SCAN_FILE, scan or None)


def load_card_scan(session_id: str) -> dict:
    data = _load_small_json(session_id, CARD_SCAN_FILE)
    return data if isinstance(data, dict) else {}


def load_listing(session_id: str) -> dict | None:
    """The saved draft as a plain dict, or None when this session has none.

    The mirror of save_listing, and the reason it exists: a database is
    OPTIONAL (README: set DATABASE_URL "to persist every listing"), so the
    routes that read-modify-write a listing cannot treat "no row" as "no
    listing" -- on a machine without a database that is every listing, and
    on one with a database it is any listing whose upsert never landed.

    Never raises: an unreadable or half-written listing.json answers None,
    which leaves the caller where it would have been without a disk copy.
    """
    try:
        raw = (session_dir(session_id) / "listing.json").read_text()
    except (OSError, InvalidSessionId):
        return None
    try:
        data = json.loads(raw)
    except ValueError as exc:
        log.warning(f"storage: listing.json unreadable for {session_id}: {exc}")
        return None
    return data if isinstance(data, dict) else None


def natural_key(name: str) -> list:
    """Sort key that orders embedded numbers numerically, so "img_2" comes
    before "img_10". Plain lexicographic sorting scrambles photo order past
    file 99 ("img_100" < "img_20"), which matters to bulk batches of up to
    250 photos: grouping leans on shooting order to keep one item's shots
    adjacent."""
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", name)]


def list_optimized(session_id: str) -> list[str]:
    d = optimized_path(session_id)  # read-only — never mkdir on a lookup
    if not d.is_dir():
        return []
    return sorted((p.name for p in d.glob("*") if p.is_file()), key=natural_key)


def write_export(session_id: str, name: str, payload: dict) -> Path:
    """Write a dry-run payload under EXPORTS_DIR.

    The session id goes through safe_session_name like every other path keyed
    by session. It is the ONE place that skipped it, and the id here arrives
    straight from the request body: `POST /api/publish` needs no login, and an
    unconnected app falls through to the dry run, so a session_id of
    "../../etc/cron.d/x" wrote an attacker-controlled JSON file anywhere the
    process could reach — as root, since the image sets no USER.

    The containment check below is deliberate belt-and-braces: it costs one
    resolve and it is what makes "this path cannot escape" true by
    construction rather than by trusting the sanitizer above it.
    """
    config.EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    safe_name = "".join(c for c in name if c.isalnum() or c in "-_") or "export"
    path = config.EXPORTS_DIR / f"{safe_session_name(session_id)}_{safe_name}.json"
    root = config.EXPORTS_DIR.resolve()
    if not path.resolve().is_relative_to(root):
        raise ValueError("export path escapes the exports directory")
    path.write_text(json.dumps(payload, indent=2))
    return path


def purge_session(session_id: str) -> None:
    """Delete a session's whole directory (best-effort). Used to drop bulk
    staging once its job is done, so it doesn't accumulate on the volume."""
    try:
        d = session_dir(session_id)
        if d.exists():
            shutil.rmtree(d, ignore_errors=True)
    except Exception as exc:  # noqa: BLE001 - cleanup must never raise
        log.warning(f"storage: purge_session failed for {session_id}: {exc}")


def disk_free_bytes() -> int:
    """Free bytes on the volume holding the session store (0 if unknown)."""
    try:
        config.SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
        st = shutil.disk_usage(config.SESSIONS_DIR)
        return int(st.free)
    except Exception as exc:  # noqa: BLE001 - a stat failure must not break a request
        log.warning(f"storage: disk_usage failed: {exc}")
        return 0


def writable() -> bool:
    """Can the session store actually be written to right now?

    Existence is not the question — a read-only remount or a full volume both
    leave the directory sitting there looking fine, and the first thing to
    notice is a seller's upload failing halfway through a batch. So this
    writes a byte and deletes it.
    """
    try:
        config.SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
        probe = config.SESSIONS_DIR / ".write-probe"
        probe.write_bytes(b"1")
        probe.unlink()
        return True
    except Exception as exc:  # noqa: BLE001 - a probe failure IS the answer
        log.warning(f"storage: not writable: {exc}")
        return False


def as_shot_copy(session_id: str, name: str) -> Optional[Path]:
    """The faithful copy of one photo kept beside the cutout that changed it
    (services/images._keep_as_shot), or None.

    The first thing "Restore original" falls back to once the upload is gone,
    and better than the history snapshot below it: this IS the photo as the
    camera saw it, minus only the optimize pass, whereas a snapshot is
    whatever the working copy happened to be before some earlier edit.

    Deliberately NOT images.as_shot(), which is for the passes that READ a
    photo and so refuses a copy older than the working file — the seller's
    own later edit has to win there. Here the seller is asking to undo edits,
    so an older copy is precisely the point.

    Both this and the uploads are swept by prune_originals on one timer, but
    not in step: a copy is rewritten every time the cutout runs, so it can
    outlive the upload it was made from.
    """
    path = optimized_path(session_id).parent / "as_shot" / name
    return path if path.is_file() else None


def earliest_snapshot(session_id: str, name: str) -> Optional[Path]:
    """The OLDEST surviving history snapshot of one photo, or None.

    What "Restore original" falls back to once the upload itself is gone.
    Originals are reclaimed after ORIGINALS_TTL_HOURS (12 by default, and as
    little as fifteen minutes when the volume is nearly full), while snapshots
    keep for HISTORY_TTL_DAYS (14) -- so for all but the first half-day of a
    listing's life, the only copy of the photo from before an edit is here.

    Oldest, not newest: snapshot_image runs before each edit overwrites the
    working copy, so the earliest one is the furthest back this listing can
    go. The newest is the state immediately before the LAST edit, which on a
    photo the seller has cut out and then straightened is still a cutout --
    and a cutout is precisely what they are trying to undo.

    Names are `<photo>.<ms>`, so the millisecond stamp sorts oldest-first as
    an integer. A stamp that will not parse is skipped rather than sorted as
    text, which would order 9 after 10.

    RAISES on a read failure rather than answering None, which is the one
    thing this must not get wrong. None here reaches the seller as a sentence
    about their photo -- "there's no earlier version saved either, so there's
    nothing to restore it from" -- and a directory we merely failed to read is
    not that. It is the same mistake, one directory over, as the report this
    fallback exists for: being told a photo is unrecoverable while a copy of
    it sits on the server. A raise reaches them as "try again in a moment",
    which is true.
    """
    hist = session_dir(session_id) / "history"
    if not hist.is_dir():
        return None
    # Matched rather than parsed-and-caught: anything else in history/ is not
    # a version of this photo, and that is a fact about the filename, not a
    # storage failure. Keeping the two apart is what lets everything above
    # raise (see test_every_storage_failure_is_classified).
    stamp = re.compile(rf"{re.escape(name)}\.(\d+)$")
    stamped = []
    for p in hist.iterdir():
        m = stamp.fullmatch(p.name)
        if m and p.is_file():
            stamped.append((int(m.group(1)), p))
    return min(stamped)[1] if stamped else None


def _prune_older(directory: Path, cutoff: float):
    """Delete each file directly inside `directory` last modified at or
    before `cutoff`, yielding its size as it goes.

    The walk the three prune_* passes below share. A file that will not stat
    or unlink is skipped and the rest are still pruned; a directory that
    will not list raises, and the caller decides whether that ends its pass.
    """
    if not directory.is_dir():
        return
    for p in directory.iterdir():
        try:
            st = p.stat()
            if stat.S_ISREG(st.st_mode) and st.st_mtime <= cutoff:
                p.unlink(missing_ok=True)
                yield st.st_size
        except Exception:  # noqa: BLE001 - keep pruning the rest
            continue


def prune_originals(max_age_seconds: int) -> int:
    """Delete source uploads (session original/ dirs) and the as-shot copies
    beside them, older than the cutoff.

    Two things read the uploads after the optimize pass, and both are the
    "put it back" path: Restore original (images.source_for) and, failing
    that, the fallbacks below it. Everything else uses the optimized JPEGs —
    they are what the app, the browser and eBay see — but the uploads are the
    BIGGEST thing on the volume: a phone photo is several MB against a few
    hundred KB optimized. A full volume takes the whole app down ("No space
    left on device" on every upload), so old originals are reclaimed on a
    timer. Returns bytes freed. Never raises.

    Pruning one costs the seller the shortest way back to what they shot,
    which is why restore falls through to as_shot/ and then to the oldest
    history snapshot rather than telling them there is nothing to restore.

    as_shot/ is swept on the same timer and for the same reason. It holds one
    JPEG per photo the cutout changed (services/images._keep_as_shot), which
    is a second copy of that photo, and it is a CACHE: the passes that read it
    fall back to the optimized photo when it is gone, exactly as they do for a
    photo that never had a cutout. Reclaiming it costs an old listing a little
    fidelity if it is identified again months later, and keeping it costs
    every seller the volume.

    vision/ is swept with them, and it is even more plainly a cache: one
    right-sized JPEG per photo sent to a vision model (images.vision_copy),
    rebuilt from the photo whenever it is missing or older than it. Nothing
    reclaimed it at all -- not this, not prune_history, not the R2 offload,
    which moves optimized/ only -- so every photo the AI had ever read kept a
    copy on the volume for the life of its listing, offloaded or not.

    mask/ goes with as_shot/, because neither means anything without the
    other: a matte is only useful to put the photo AS SHOT on another colour
    or to hand it over transparent (services/cutouts), and both are caches
    whose loss costs a re-cut that is free on the seller's own device."""
    freed = 0
    try:
        base = config.SESSIONS_DIR
        if not base.exists():
            return 0
        cutoff = time.time() - max_age_seconds
        for d in base.iterdir():
            for sub in ("original", "as_shot", "vision", "mask"):
                try:
                    for size in _prune_older(d / sub, cutoff):
                        freed += size
                except Exception:  # noqa: BLE001 - keep pruning the rest
                    continue
    except Exception as exc:  # noqa: BLE001
        log.warning(f"storage: prune_originals failed: {exc}")
    return freed


def prune_history(max_age_seconds: int) -> int:
    """Delete edit snapshots (session history/) older than the cutoff. Recent
    versions stay; ancient ones aren't worth a full volume. Returns bytes
    freed. Never raises."""
    freed = 0
    try:
        base = config.SESSIONS_DIR
        if not base.exists():
            return 0
        cutoff = time.time() - max_age_seconds
        for d in base.iterdir():
            try:
                for size in _prune_older(d / "history", cutoff):
                    freed += size
            except Exception:  # noqa: BLE001
                continue
    except Exception as exc:  # noqa: BLE001
        log.warning(f"storage: prune_history failed: {exc}")
    return freed


def prune_exports(max_age_seconds: int) -> int:
    """Delete dry-run/export payloads older than the cutoff. These are debug
    artifacts written on every dry-run publish and never read again, but they
    accumulated into the second-largest thing on the volume. Returns bytes
    freed. Never raises."""
    freed = 0
    try:
        base = config.EXPORTS_DIR
        if not base.exists():
            return 0
        for size in _prune_older(base, time.time() - max_age_seconds):
            freed += size
    except Exception as exc:  # noqa: BLE001
        log.warning(f"storage: prune_exports failed: {exc}")
    return freed


def session_touched_at(d: Path) -> float:
    """When anything in this session last changed.

    A session's own mtime is NOT that. A directory's mtime only moves when an
    entry is added or removed from it directly, and photos land one level down
    in original/ and optimized/ — so a session dir's mtime is really "when the
    session was created", and it never moves again no matter how long the batch
    runs. The sweep used that as its idle test, which meant a batch still
    working through its photos looked idle from the moment it passed the age
    cutoff, and could have the staging photos it was mid-way through reading
    deleted out from under it.

    Checking the immediate children fixes it, because adding a photo to
    original/ does move original/'s mtime. One level deep is enough for the
    shape we actually write, and keeps this to a handful of stats per session.
    """
    times = [d.stat().st_mtime]
    try:
        times.extend(child.stat().st_mtime for child in d.iterdir())
    except OSError:  # vanished mid-scan, or unreadable — the dir's own is fine
        pass
    return max(times)


def sweep_orphan_sessions(valid_ids: set[str], max_age_seconds: int) -> list[str]:
    """Delete session dirs that aren't a known listing and haven't been touched
    in `max_age_seconds` — i.e. leftover bulk staging and abandoned uploads that
    were never saved. This reclaims volume space (bulk staging was never cleaned
    up, growing until writes fail with a 500). Returns the removed dir names.
    Never raises. The caller MUST pass a real id set (never on a DB outage), or
    live listings' images would look like orphans.

    Returns names (not just a count) because the same photos may already have
    been mirrored to R2 — an upload reaches the bucket before any listing row
    exists — and the caller has to purge them there too. Nothing else can:
    with no listing row, no id set and no user record ever names them again.
    """
    removed: list[str] = []
    try:
        base = config.SESSIONS_DIR
        if not base.exists():
            return removed
        cutoff = time.time() - max_age_seconds
        for d in base.iterdir():
            try:
                if not d.is_dir() or d.name in valid_ids:
                    continue
                if session_touched_at(d) > cutoff:
                    continue  # too recent — may be an in-flight upload/session
                shutil.rmtree(d, ignore_errors=True)
                removed.append(d.name)
            except Exception:  # noqa: BLE001 - keep sweeping the rest
                continue
    except Exception as exc:  # noqa: BLE001
        log.warning(f"storage: orphan sweep failed: {exc}")
    return removed
