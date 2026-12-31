"""Pull eBay-hosted listing photos into the app's own storage.

The app is the source of truth for every editable image; eBay is only a
publishing destination. EPS images (ebayimg.com) can't be edited in place and
can't be safely loaded into the browser editor (CORS taints the canvas), so an
imported listing's photos are downloaded HERE — server-side, from an
allowlisted host — re-encoded (which strips EXIF), stored in the listing's
session directory like any uploaded photo, and edited as local copies from
then on. The live EPS URLs stay on the listing as sync references only.

A manifest (ebay_images.json in the session dir) records each imported file's
checksum, so publishing can tell "unchanged since import" (reuse the existing
EPS URL — no re-upload churn) from "edited locally" (send our /media URL so
eBay ingests the new version).

This is deliberately NOT a general image proxy: HTTPS only, eBay's image CDN
only, bounded size, bounded redirects, image-decode validation.
"""
from __future__ import annotations

import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

from .. import config, objstore, storage
from ..config import log

# Only eBay's image CDN. Suffix-matched against the URL host, so i.ebayimg.com
# and thumbs*.ebayimg.com pass but lookalikes (evil-ebayimg.com) don't.
_ALLOWED_HOST_SUFFIXES = (".ebayimg.com",)
_ALLOWED_HOSTS = ("ebayimg.com",)
_MAX_BYTES = 15 * 1024 * 1024
_MAX_REDIRECTS = 3
_TIMEOUT = 15.0
_FETCH_WORKERS = 4
# Working copies match the app's own optimized photos: JPEG, longest side
# capped. No square crop or enhancement — an imported photo must look exactly
# like the live listing until the seller edits it.
_MAX_SIDE = 1600
_MANIFEST = "ebay_images.json"


def _host_allowed(host: str) -> bool:
    host = (host or "").lower().rstrip(".")
    return host in _ALLOWED_HOSTS or host.endswith(_ALLOWED_HOST_SUFFIXES)


def own_media_ref(url: str) -> Optional[tuple[str, str]]:
    """(session id, file name) when `url` is one of this app's own
    /media/<session>/optimized/<name> URLs, on an origin it is served from;
    else None.

    eBay does not always copy a picture onto its CDN: a listing this app
    published carries the /media URL it was given, and a store sync reads
    that URL straight back into the mirror's `image_urls`. Adopting the
    mirror then asked the CDN allowlist to fetch app.thryftshop.com and was
    refused -- "host not allowed", twelve times in a day, for photos that
    were on this very disk. Recognising the shape is what lets those be
    copied from where they are instead of fetched over the network.

    Only the origins in APP_ORIGINS (or localhost, for a developer) count, so
    a hostile URL cannot name a path into another seller's session by
    looking like ours; the session id is validated by storage on use.
    """
    parts = urlparse(url or "")
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    origin = f"{parts.scheme}://{parts.netloc}".lower()
    local_dev = parts.hostname in ("localhost", "127.0.0.1")
    if not (origin in {o.lower() for o in config.APP_ORIGINS} or local_dev):
        return None
    segments = [seg for seg in parts.path.split("/") if seg]
    if (len(segments) != 4 or segments[0] != "media"
            or segments[2] != "optimized"):
        return None
    session_id, name = segments[1], segments[3]
    if not name or "/" in name or name.startswith("."):
        return None
    return session_id, name


def read_own_media(session_id: str, name: str) -> bytes:
    """The bytes behind one of this app's own photos: the file on the volume,
    or the R2 object the offload sweep moved it to. Raises ValueError when
    neither holds it -- the same contract as fetch_ebay_image.

    Public because the Etsy publish reads photos as BYTES (Etsy uploads,
    where eBay fetches a URL), and it used to read the volume alone: once
    the reclaim pass had freed a listing's local copies the publish found
    nothing, uploaded nothing, and the activate call was then refused for
    the listing having no image."""
    path = storage.optimized_path(session_id) / name  # validates the id
    if path.is_file():
        return path.read_bytes()
    if objstore.enabled():
        try:
            return objstore.get_bytes(objstore.key_for(session_id, name))
        except Exception as exc:  # noqa: BLE001 - reported as one missing photo
            raise ValueError(f"own photo {session_id}/{name} not in object "
                             f"storage: {type(exc).__name__}") from exc
    raise ValueError(f"own photo {session_id}/{name} is no longer on the server")


def fetch_ebay_image(url: str) -> bytes:
    """Download one image from eBay's CDN with the full guard rail: HTTPS
    only, allowlisted host (re-checked on every redirect hop), bounded
    redirects, bounded size, and the bytes must decode as an image.
    Raises ValueError with the reason on any violation or failure."""
    import httpx

    for _hop in range(_MAX_REDIRECTS + 1):
        parts = urlparse(url)
        if parts.scheme != "https":
            raise ValueError(f"not https: {url[:120]}")
        if not _host_allowed(parts.hostname or ""):
            raise ValueError(f"host not allowed: {parts.hostname}")
        resp = httpx.get(url, timeout=_TIMEOUT, follow_redirects=False)
        if resp.status_code in (301, 302, 303, 307, 308):
            url = resp.headers.get("location", "")
            if not url:
                raise ValueError("redirect with no location")
            continue
        if resp.status_code != 200:
            raise ValueError(f"HTTP {resp.status_code}")
        data = resp.content
        break
    else:
        raise ValueError("too many redirects")
    if len(data) > _MAX_BYTES:
        raise ValueError(f"image too large ({len(data)} bytes)")
    ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
    if ctype and not ctype.startswith("image/"):
        raise ValueError(f"not an image: {ctype}")
    return data


def _manifest_path(record_id: str) -> Path:
    return storage.session_dir(record_id) / _MANIFEST


def _load_manifest(record_id: str) -> dict:
    try:
        p = _manifest_path(record_id)
        if p.is_file():
            return json.loads(p.read_text())
    except Exception as exc:  # noqa: BLE001 - a bad manifest just means "changed"
        log.info("image import: unreadable manifest for %s: %s", record_id, exc)
    return {}


def _save_manifest(record_id: str, manifest: dict) -> None:
    storage.ensure_session(record_id)
    _manifest_path(record_id).write_text(json.dumps(manifest, indent=2))


def file_sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def import_listing_images(record_id: str, urls: list[str]) -> list[str]:
    """Download an imported listing's photos into its session storage and
    return the local working-copy names, in eBay's order. The raw download is
    kept as the immutable original; the working copy is a clean re-encoded
    JPEG (EXIF gone) capped to the app's standard size, visually identical to
    what's live. Photos that fail to download are skipped (logged) so one dead
    URL doesn't block the rest. Returns [] when nothing could be imported."""
    from io import BytesIO
    from PIL import Image, ImageOps

    from . import images

    urls = [u for u in urls if u][:24]
    if not urls:
        return []
    orig = storage.original_dir(record_id)
    opt = storage.optimized_dir(record_id)

    def _one(job: tuple[int, str]) -> Optional[tuple[int, str, str, str]]:
        i, url = job
        try:
            own = own_media_ref(url)
            data = read_own_media(*own) if own else fetch_ebay_image(url)
            img = Image.open(BytesIO(data))
            images.check_pixels(img)  # from the header, before decoding
            img.load()
            # images.flatten, not a bare convert("RGB"): that paints a
            # transparent pixel black.
            img = images.flatten(ImageOps.exif_transpose(img))
            if max(img.size) > _MAX_SIDE:
                img.thumbnail((_MAX_SIDE, _MAX_SIDE), Image.LANCZOS)
            # Three digits, the shape optimize_all writes and the ONLY shape
            # images.source_for reads back. These were img_NN, so "Restore
            # original" on an imported photo always answered "nothing to
            # restore" for an original that was sitting right here.
            (orig / f"src_{i:03d}.jpg").write_bytes(data)
            name = f"img_{i:03d}.jpg"
            # Atomically: eBay may be fetching this /media URL right now.
            images.write_jpeg(img, opt / name, quality=88)
            return i, name, file_sha(opt / name), url
        except Exception as exc:  # noqa: BLE001 - skip one bad photo
            log.warning("image import: photo %d of %s failed: %s", i, record_id, exc)
            return None

    with ThreadPoolExecutor(max_workers=min(_FETCH_WORKERS, len(urls))) as pool:
        results = [r for r in pool.map(_one, list(enumerate(urls))) if r]
    results.sort()
    if not results:
        return []
    manifest = {
        "imported_at": int(time.time()),
        "images": {name: {"sha256": sha, "source_url": url}
                   for _i, name, sha, url in results},
    }
    _save_manifest(record_id, manifest)
    log.info("image import: %s — %d/%d photos copied into app storage",
             record_id, len(results), len(urls))
    return [name for _i, name, _sha, _url in results]


def trusted_local(record_id: str) -> list[str]:
    """The working copies on disk that THIS import put there, in its order.

    A name counts only when the import manifest lists it and the file on
    disk is still the one the manifest recorded. Anything else in the folder
    -- a photo planted in a predictable `ebay-<item>` folder before its
    seller's import, or a leftover nobody can account for -- is not this
    listing's photo, and adopting it would make it the seller's listing
    photo, read by the AI and eventually sent to eBay. Only asked for a
    record with no photos of its own yet: once the seller has edited one,
    the record's `images` list is the authority and this is never reached.

    All or nothing: when any file the manifest lists is missing or changed,
    the set is no longer the import's, and the answer is [] so the photos
    are fetched from eBay again rather than adopted a photo short.
    """
    recorded = _load_manifest(record_id).get("images") or {}
    if not isinstance(recorded, dict) or not recorded:
        return []
    opt = storage.optimized_path(record_id)
    out = []
    for name, entry in recorded.items():
        path = opt / str(name)
        try:
            if not (path.is_file() and isinstance(entry, dict)
                    and file_sha(path) == entry.get("sha256")):
                return []
        except OSError:
            return []
        out.append(str(name))
    return out


def clear_untrusted(record_id: str, keep: list[str]) -> int:
    """Remove every working copy and original in the folder that is not one
    of `keep` (names trusted_local vouched for) or the original it was made
    from. Returns how many files went. Only for a record that has no photos
    of its own yet (see trusted_local)."""
    keep = set(keep)
    originals = {"src_" + n[len("img_"):] for n in keep if n.startswith("img_")}
    removed = 0
    base = storage.session_dir(record_id)
    for sub, allowed in (("optimized", keep), ("original", originals)):
        d = base / sub
        if not d.is_dir():
            continue
        for path in d.iterdir():
            if path.is_file() and path.name not in allowed:
                try:
                    path.unlink()
                    removed += 1
                except OSError as exc:
                    log.warning("image import: couldn't remove %s/%s of %s: %s",
                                sub, path.name, record_id, exc)
    if removed:
        log.warning("image import: removed %d file(s) from %s that no import "
                    "of this listing put there", removed, record_id)
    return removed


def working_copies(record_id: str, names: list[str],
                   stored_urls: list[str]) -> list[str]:
    """Every photo of a listing as a working copy on this volume, in the
    listing's order: the names to send from this app. [] when any one can't
    be had, so a publish never goes out a photo short.

    For an imported listing whose stored links mix eBay's servers and this
    app's, which eBay's newer API refuses whole (ebay_listing_api.mixed_hosts).
    `names` are the listing's own photos when it has them: a copy the reclaim
    pass moved to R2 is pulled back. A listing never opened in the editor has
    none, and its `stored_urls` are copied in, as adopting it would (the
    caller puts the names on the listing). Nothing is fetched for a listing
    whose copies are all here.
    """
    if names:
        opt = storage.optimized_dir(record_id)
        out = []
        for name in names:
            name = str(name or "")
            # Plain file names only: these go into a path, and from there to
            # eBay. Listing's validator already keeps them so.
            if not name or Path(name).name != name or name.startswith("."):
                return []
            path = opt / name
            if not path.is_file() and not (
                    objstore.enabled()
                    and objstore.restore(objstore.key_for(record_id, name), path)):
                log.warning("image import: %s/%s is on neither the volume nor "
                            "R2; its photos stay as they are", record_id, name)
                return []
            out.append(name)
        return out
    urls = [str(u) for u in (stored_urls or []) if u][:24]
    got = import_listing_images(record_id, urls) if urls else []
    if len(got) != len(urls):
        # Some photo would be missing from the listing eBay gets.
        return []
    return got


def images_changed(record_id: str, names: list[str]) -> bool:
    """True when the listing's local photos differ from what eBay last got —
    an edit, a re-order (the gallery photo is the first one), an added or
    removed photo, or no baseline at all. Drives publish sync:
    changed → send our /media URLs so eBay ingests fresh copies; unchanged →
    reuse the existing EPS URLs and skip the churn."""
    recorded = (_load_manifest(record_id).get("images") or {})
    if not recorded:
        return True
    # Order matters: a reorder alone must republish (the first photo is the
    # gallery image), and adds/removes obviously do. Manifest dicts keep
    # insertion order, which mark_synced writes in listing order.
    if list(names) != list(recorded.keys()):
        return True
    opt = storage.optimized_dir(record_id)
    for name in names:
        p = opt / name
        if not p.is_file() or file_sha(p) != recorded[name].get("sha256"):
            return True
    return False


def mark_synced(record_id: str, names: list[str]) -> None:
    """Re-baseline the manifest to the current files after eBay successfully
    ingested them, so the next unedited publish reuses EPS URLs again."""
    manifest = _load_manifest(record_id)
    old = manifest.get("images") or {}
    opt = storage.optimized_dir(record_id)
    manifest["images"] = {
        name: {"sha256": file_sha(opt / name),
               "source_url": old.get(name, {}).get("source_url", "")}
        for name in names if (opt / name).is_file()
    }
    manifest["synced_at"] = int(time.time())
    _save_manifest(record_id, manifest)
