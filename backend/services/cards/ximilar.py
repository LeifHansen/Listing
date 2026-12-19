"""Ximilar's collectibles recognition: an optional second opinion on WHICH
printing a raw card is.

The AI read of the photos names the player and the set; what it is weakest at
is the exact printing -- base or parallel, which year's design, which
insert -- because that is a matter of comparing the card against every
printing there is, and a recogniser built on a card database does exactly
that. Two endpoints: sport_id (baseball, basketball, football, hockey, soccer,
MMA, racing) and tcg_id (Pokemon, Magic, Yu-Gi-Oh!, One Piece, Lorcana...).

Entirely optional: without XIMILAR_API_KEY nothing here runs and the card pass
works from the photos, the catalogues and PSA alone. What it returns are
CANDIDATES -- each one a printing the card might be -- never a fact written to
the listing on its own say-so.

Credits are money, so:
  * the same photo is never sent twice (a digest-keyed cache, 7 days);
  * at most XIMILAR_MAX_CONCURRENCY requests are in flight;
  * XIMILAR_DAILY_LIMIT caps the day's calls (0 = no cap), per process;
  * a 401/403 pauses it for 10 minutes and a 429 until Retry-After
    (15 minutes without one, an hour at most);
  * one retry, on a timeout or a 5xx, and no more.
The key rides the Authorization header only, and health() reports how the
service is doing without the key or any response body.
"""
from __future__ import annotations

import base64
import hashlib
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from ... import config
from ...config import log

BASE_URL = "https://api.ximilar.com/collectibles/v2"
ENDPOINTS = {"sport": f"{BASE_URL}/sport_id", "tcg": f"{BASE_URL}/tcg_id"}

_CACHE_TTL = 7 * 24 * 3600.0
_CACHE_MAX = 500
_PAUSE_UNAUTHORIZED = 600.0
_PAUSE_RATE = 900.0
_MAX_RETRY_AFTER = 3600.0
_RETRIES = 1
_MAX_EDGE = 1024

_lock = threading.Lock()
_cache: dict[str, tuple[float, list]] = {}
_day = ""
_calls_today = 0
_paused_until = 0.0
_paused_for = ""
_last_success_at: Optional[str] = None
_last_failure: Optional[dict] = None
_failures_since_success = 0
_slots: Optional[threading.BoundedSemaphore] = None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def reset() -> None:
    global _day, _calls_today, _paused_until, _paused_for, _slots
    global _last_success_at, _last_failure, _failures_since_success
    with _lock:
        _cache.clear()
        _day, _calls_today = "", 0
        _paused_until, _paused_for = 0.0, ""
        _last_success_at, _last_failure, _failures_since_success = None, None, 0
        _slots = None


def health() -> dict:
    with _lock:
        paused = _paused_until > time.monotonic()
        return {
            "configured": config.ximilar_ready(),
            "calls_today": _calls_today if _day == datetime.now(
                timezone.utc).strftime("%Y-%m-%d") else 0,
            "daily_limit": config.XIMILAR_DAILY_LIMIT,
            "paused": paused,
            "paused_for": _paused_for if paused else "",
            "failing": _failures_since_success > 0,
            "failures_since_success": _failures_since_success,
            "last_failure": dict(_last_failure) if _last_failure else None,
            "last_success_at": _last_success_at,
        }


def _semaphore() -> threading.BoundedSemaphore:
    global _slots
    with _lock:
        if _slots is None:
            _slots = threading.BoundedSemaphore(config.XIMILAR_MAX_CONCURRENCY)
        return _slots


def _spend() -> bool:
    global _day, _calls_today
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with _lock:
        if _day != today:
            _day, _calls_today = today, 0
        limit = config.XIMILAR_DAILY_LIMIT
        if limit and _calls_today >= limit:
            return False
        _calls_today += 1
        return True


def _pause(seconds: float, why: str) -> None:
    global _paused_until, _paused_for
    with _lock:
        _paused_until = max(_paused_until, time.monotonic() + seconds)
        _paused_for = why


def _paused() -> bool:
    with _lock:
        return bool(_paused_until and _paused_until > time.monotonic())


def _succeeded() -> None:
    global _last_success_at, _failures_since_success
    with _lock:
        _last_success_at = _now_iso()
        _failures_since_success = 0


def _failed(kind: str, status: Optional[int] = None) -> None:
    global _last_failure, _failures_since_success
    with _lock:
        _last_failure = {"kind": kind, "status": status, "at": _now_iso()}
        _failures_since_success += 1


def _encode(path: Path) -> Optional[bytes]:
    """The photo as a JPEG no bigger than the recogniser needs. The seller's
    file is read, never written."""
    try:
        from io import BytesIO

        from PIL import Image, ImageOps
        with Image.open(path) as img:
            img = ImageOps.exif_transpose(img).convert("RGB")
            img.thumbnail((_MAX_EDGE, _MAX_EDGE))
            buf = BytesIO()
            img.save(buf, "JPEG", quality=88)
            return buf.getvalue()
    except Exception as exc:  # noqa: BLE001 - a photo we cannot read is skipped
        log.info("ximilar: could not prepare %s: %s", getattr(path, "name", path),
                 type(exc).__name__)
        return None


def _retry_after(resp) -> float:
    """How long Ximilar asked us to wait, within reason; 15 minutes when it
    did not say."""
    try:
        value = float(resp.headers.get("Retry-After", ""))
    except (TypeError, ValueError, AttributeError):
        return _PAUSE_RATE
    return min(max(value, 1.0), _MAX_RETRY_AFTER)


def _send(url: str, headers: dict, body: dict, timeout: float):
    import httpx
    return httpx.post(url, headers=headers, json=body, timeout=timeout,
                      follow_redirects=False)


def _text(value, limit: int = 120) -> str:
    if value is None or isinstance(value, (dict, list, bool)):
        return ""
    return str(value).strip()[:limit]


def _first(match: dict, *names: str) -> str:
    for name in names:
        value = _text(match.get(name))
        if value:
            return value
    return ""


def candidate(match: dict, rank: int = 0) -> Optional[dict]:
    """One of Ximilar's matches as a candidate printing. The first is the
    recogniser's best match and is still a candidate: nothing it says is
    written to the listing until it agrees with the card's own text or the
    seller picks it."""
    if not isinstance(match, dict):
        return None
    subject = _first(match, "name", "player", "full_name")
    year = _first(match, "year")
    set_name = _first(match, "set_name", "set", "series")
    number = _first(match, "card_number", "number")
    parallel = _first(match, "sub_set", "subset", "parallel", "variation")
    if not (subject or set_name or number):
        return None
    title = _first(match, "full_name") or " ".join(
        part for part in (year, set_name, subject, f"#{number}" if number else "")
        if part)
    links = match.get("links") if isinstance(match.get("links"), dict) else {}
    return {
        "title": title[:200],
        "subject": subject,
        "year": year,
        "set": set_name,
        "card_number": number,
        "parallel": parallel,
        "team": _first(match, "team"),
        "game": _first(match, "subcategory", "game"),
        "rarity": _first(match, "rarity"),
        "source": "ximilar",
        "confidence": "medium" if rank == 0 else "low",
        "distinguishing": "",
        "reference_image": "",
        "reference_id": _first(match, "id", "_id"),
        "links": {k: _text(v, 300) for k, v in links.items()
                  if _text(v, 300).startswith("https://")},
    }


def parse(payload) -> list[dict]:
    """The candidates a recognition answer holds, best first. Tolerant of
    the record/object nesting: records[]._objects[]._identification with a
    best_match and its alternatives."""
    out: list[dict] = []
    records = payload.get("records") if isinstance(payload, dict) else None
    for record in records or []:
        if not isinstance(record, dict):
            continue
        for obj in record.get("_objects") or []:
            ident = obj.get("_identification") if isinstance(obj, dict) else None
            if not isinstance(ident, dict):
                continue
            matches = [ident.get("best_match")] + list(ident.get("alternatives") or [])
            for match in matches:
                found = candidate(match, rank=len(out))
                if found and not any(found["title"] == c["title"] for c in out):
                    out.append(found)
    return out[:6]


def identify(photo: Path, kind: str) -> list[dict]:
    """Candidate printings for the card in `photo` (its front, as shot).
    `kind` is "sport" or "tcg". [] when unconfigured, paused, over budget,
    or the service did not answer -- never raises."""
    url = ENDPOINTS.get(kind)
    if not url or not config.ximilar_ready() or _paused():
        return []
    data = _encode(Path(photo))
    if not data:
        return []
    key = hashlib.sha256(kind.encode() + b":" + data).hexdigest()
    with _lock:
        hit = _cache.get(key)
        if hit and hit[0] > time.monotonic():
            return list(hit[1])
    headers = {"Authorization": f"Token {config.XIMILAR_API_KEY}",
               "Content-Type": "application/json"}
    body = {"records": [{"_base64": base64.b64encode(data).decode("ascii")}]}
    for attempt in range(_RETRIES + 1):
        if not _spend():
            _failed("daily_limit")
            return []
        try:
            with _semaphore():
                resp = _send(url, headers, body, config.XIMILAR_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001
            log.info("ximilar: request failed (%s)", type(exc).__name__)
            if attempt < _RETRIES:
                time.sleep(0.5 * (2 ** attempt))
                continue
            _failed("unreachable")
            return []
        status = getattr(resp, "status_code", 0)
        if status in (401, 403):
            log.warning("ximilar: the key was refused (HTTP %s); paused", status)
            _pause(_PAUSE_UNAUTHORIZED, "unauthorized")
            _failed("unauthorized", status)
            return []
        if status == 429:
            _pause(_retry_after(resp), "rate_limited")
            _failed("rate_limited", status)
            return []
        if status >= 500 and attempt < _RETRIES:
            time.sleep(0.5 * (2 ** attempt))
            continue
        if status != 200:
            _failed("unavailable", status)
            return []
        try:
            found = parse(resp.json())
        except ValueError:
            _failed("bad_response", status)
            return []
        _succeeded()
        with _lock:
            if len(_cache) >= _CACHE_MAX:
                _cache.clear()
            _cache[key] = (time.monotonic() + _CACHE_TTL, found)
        log.info("ximilar: %s -> %d candidates", kind, len(found))
        return list(found)
    return []
