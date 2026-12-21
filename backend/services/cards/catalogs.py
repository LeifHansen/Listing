"""Public card catalogues: which printing a card is, from the people who list
every printing.

  TCGdex    Pokemon, every set and language (api.tcgdex.net, keyless; the
            data is MIT-licensed, the card images are (c) The Pokemon Company
            and are used here only as a comparison thumbnail in the editor)
  Scryfall  Magic: The Gathering (api.scryfall.com, keyless; asks for a
            User-Agent, an Accept header, and no more than ~10 requests a
            second -- this sends one or two per card, spaced)

Catalogue lookup is kept apart from photo recognition on purpose: the photo
says what is PRINTED on the card (a name, a number like 4/102, a set symbol),
and the catalogue says which printing carries exactly that. A catalogue never
invents a printing the card's own text does not support -- candidates are
scored against the number and set read off the card, and one whose number
disagrees is not offered.

Reference images are https links to the catalogue's own picture, for the
seller to COMPARE against in the editor. They never reach a listing: a listing
shows the seller's photos and nothing else.

Every call is cached (a day), timed out (CARD_CATALOG_TIMEOUT_SECONDS) and
best-effort: no answer is an empty list, never an exception.
"""
from __future__ import annotations

import threading
import time
from typing import Optional
from urllib.parse import quote, urlencode

from ... import config
from ...config import log
from ..experts.cards import recognition

TCGDEX = "https://api.tcgdex.net/v2"
SCRYFALL = "https://api.scryfall.com"
# The app's own name, as every other outbound request of this app sends it
# (services/reference_fetch). Scryfall asks every client to send one.
USER_AGENT = "ThryftShop/1.0 (card catalogue lookup)"

_CACHE_TTL = 24 * 3600.0
_CACHE_MAX = 1000
_SCRYFALL_GAP = 0.12

# TCGdex's language codes, keyed by how the card pass names a language.
_TCGDEX_LANGS = {
    "english": "en", "japanese": "ja", "french": "fr", "german": "de",
    "spanish": "es", "italian": "it", "portuguese": "pt", "korean": "ko",
    "chinese": "zh-tw", "traditional chinese": "zh-tw",
    "simplified chinese": "zh-cn", "indonesian": "id", "thai": "th",
}
_SCRYFALL_LANGS = {
    "english": "en", "japanese": "ja", "french": "fr", "german": "de",
    "spanish": "es", "italian": "it", "portuguese": "pt", "korean": "ko",
    "russian": "ru", "chinese": "zhs", "simplified chinese": "zhs",
    "traditional chinese": "zht",
}

_lock = threading.Lock()
_cache: dict[str, tuple[float, object]] = {}
_scryfall_last = 0.0
_last_failure: Optional[dict] = None
_last_success_at: Optional[str] = None


def reset() -> None:
    global _scryfall_last, _last_failure, _last_success_at
    with _lock:
        _cache.clear()
        _scryfall_last = 0.0
        _last_failure, _last_success_at = None, None


def health() -> dict:
    with _lock:
        return {"enabled": config.card_catalogs_ready(),
                "cached": len(_cache),
                "last_failure": dict(_last_failure) if _last_failure else None,
                "last_success_at": _last_success_at}


def _stamp() -> str:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _send(url: str, headers: dict, timeout: float):
    import httpx
    return httpx.get(url, headers=headers, timeout=timeout, follow_redirects=False)


def _get_json(url: str, *, polite: bool = False):
    """GET `url` (always one of the two fixed hosts above) as JSON, cached.
    None on any failure; a 404 is cached as None too -- "no such card" is an
    answer."""
    global _scryfall_last, _last_failure, _last_success_at
    with _lock:
        hit = _cache.get(url)
        if hit and hit[0] > time.monotonic():
            return hit[1]
    if polite:
        with _lock:
            wait = _scryfall_last + _SCRYFALL_GAP - time.monotonic()
            _scryfall_last = max(time.monotonic(), _scryfall_last + _SCRYFALL_GAP)
        if wait > 0:
            time.sleep(min(wait, 1.0))
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    try:
        resp = _send(url, headers, config.CARD_CATALOG_TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001
        log.info("card catalogue unreachable (%s)", type(exc).__name__)
        with _lock:
            _last_failure = {"kind": "unreachable", "status": None, "at": _stamp()}
        return None
    status = getattr(resp, "status_code", 0)
    if status == 404:
        data = None
    elif status != 200:
        with _lock:
            _last_failure = {"kind": "unavailable", "status": status, "at": _stamp()}
        return None
    else:
        try:
            data = resp.json()
        except ValueError:
            data = None
    with _lock:
        _last_success_at = _stamp()
        if len(_cache) >= _CACHE_MAX:
            _cache.clear()
        _cache[url] = (time.monotonic() + _CACHE_TTL, data)
    return data


def _text(value, limit: int = 160) -> str:
    if value is None or isinstance(value, (dict, list, bool)):
        return ""
    return str(value).strip()[:limit]


def _https(value) -> str:
    text = _text(value, 400)
    return text if text.startswith("https://") else ""


def _numerator(number: str) -> str:
    return (recognition.card_number(number) or "").split("/")[0].strip()


# --- Pokemon: TCGdex --------------------------------------------------------------

def _tcgdex_lang(language: str) -> str:
    return _TCGDEX_LANGS.get((language or "english").strip().lower(), "en")


def _tcgdex_candidate(card: dict, wanted_number: str, wanted_set: str) -> Optional[dict]:
    if not isinstance(card, dict):
        return None
    local = _text(card.get("localId"), 24)
    set_info = card.get("set") if isinstance(card.get("set"), dict) else {}
    set_name = _text(set_info.get("name"))
    counts = set_info.get("cardCount") if isinstance(set_info.get("cardCount"), dict) else {}
    official = _text(counts.get("official"), 8)
    number = f"{local}/{official}" if local and official and local.isdigit() else local
    if wanted_number and local and not recognition.same_card_number(wanted_number, number):
        return None
    variants = card.get("variants") if isinstance(card.get("variants"), dict) else {}
    finishes = [name for name, key in (("Holo", "holo"), ("Reverse Holo", "reverse"),
                                       ("1st Edition", "firstEdition"))
                if variants.get(key) is True]
    image = _text(card.get("image"), 300)
    score = 0
    if wanted_number and recognition.same_card_number(wanted_number, number):
        score += 2
    if wanted_set and set_name and recognition.sets_agree(wanted_set, set_name):
        score += 2
    rarity = _text(card.get("rarity"))
    pieces = [_text(card.get("name")), number, set_name]
    return {
        "title": " ".join(p for p in pieces if p)[:200],
        "subject": _text(card.get("name")),
        "year": "",
        "set": set_name,
        "card_number": number,
        "parallel": "",
        "rarity": rarity,
        "source": "tcgdex",
        "confidence": "high" if score >= 4 else "medium" if score >= 2 else "low",
        "distinguishing": "; ".join(x for x in (
            f"rarity {rarity}" if rarity else "",
            ("printed as " + ", ".join(finishes)) if finishes else "",
            f"set of {official}" if official else "") if x),
        "reference_image": f"{image}/low.webp" if image.startswith("https://") else "",
        "reference_id": _text(card.get("id"), 60),
        "_score": score,
        "_price": _tcgdex_price(card),
    }


def _tcgdex_price(card: dict) -> Optional[float]:
    """A market estimate, when TCGdex carries one for this card (its pricing
    block mirrors Cardmarket and TCGplayer). A CATALOGUE estimate, labelled
    as one: never a sale."""
    pricing = card.get("pricing") if isinstance(card.get("pricing"), dict) else {}
    tcgplayer = pricing.get("tcgplayer") if isinstance(pricing.get("tcgplayer"), dict) else {}
    for finish in ("normal", "holofoil", "reverse-holofoil", "reverseHolofoil"):
        block = tcgplayer.get(finish)
        if isinstance(block, dict):
            for key in ("marketPrice", "midPrice"):
                try:
                    value = float(block.get(key))
                except (TypeError, ValueError):
                    continue
                if value > 0:
                    return round(value, 2)
    return None


def pokemon(name: str, number: str = "", set_name: str = "",
            language: str = "") -> list[dict]:
    """Candidate printings of a Pokemon card, best first: the card's name and
    printed number searched in TCGdex, each hit read in full (set, rarity,
    variants) and scored against the number and set the card shows."""
    name = (name or "").strip()
    if not config.card_catalogs_ready() or not name:
        return []
    lang = _tcgdex_lang(language)
    query = {"name": name}
    local = _numerator(number)
    if local:
        query["localId"] = local
    listing = _get_json(f"{TCGDEX}/{lang}/cards?{urlencode(query)}")
    if not isinstance(listing, list):
        return []
    briefs = [c for c in listing if isinstance(c, dict) and c.get("id")]
    if local:
        exact = [c for c in briefs if recognition.same_card_number(
            local, _text(c.get("localId"), 24))]
        briefs = exact or briefs
    out = []
    for brief in briefs[:6]:
        card = _get_json(f"{TCGDEX}/{lang}/cards/{quote(str(brief['id']), safe='')}")
        found = _tcgdex_candidate(card, number, set_name)
        if found:
            out.append(found)
    out.sort(key=lambda c: c["_score"], reverse=True)
    return out[:5]


# --- Magic: Scryfall --------------------------------------------------------------

def _scryfall_candidate(card: dict, wanted_number: str, wanted_set: str,
                        foil: bool) -> Optional[dict]:
    if not isinstance(card, dict):
        return None
    number = _text(card.get("collector_number"), 24)
    if wanted_number and number and not recognition.same_card_number(wanted_number, number):
        return None
    set_name = _text(card.get("set_name"))
    set_code = _text(card.get("set"), 12).upper()
    score = 0
    if wanted_number and number and recognition.same_card_number(wanted_number, number):
        score += 2
    if wanted_set and (recognition.sets_agree(wanted_set, set_name)
                       or wanted_set.strip().upper() == set_code):
        score += 2
    images = card.get("image_uris") if isinstance(card.get("image_uris"), dict) else {}
    if not images and isinstance(card.get("card_faces"), list) and card["card_faces"]:
        face = card["card_faces"][0]
        images = face.get("image_uris") if isinstance(face, dict) and isinstance(
            face.get("image_uris"), dict) else {}
    prices = card.get("prices") if isinstance(card.get("prices"), dict) else {}
    price = None
    for key in (("usd_foil", "usd") if foil else ("usd", "usd_foil")):
        try:
            value = float(prices.get(key))
        except (TypeError, ValueError):
            continue
        if value > 0:
            price = round(value, 2)
            break
    released = _text(card.get("released_at"), 10)
    rarity = _text(card.get("rarity"))
    return {
        "title": " ".join(p for p in (_text(card.get("name")), f"#{number}" if number else "",
                                      set_name, f"({set_code})" if set_code else "") if p)[:200],
        "subject": _text(card.get("name")),
        "year": released[:4],
        "set": set_name,
        "card_number": number,
        "parallel": "",
        "rarity": rarity,
        "source": "scryfall",
        "confidence": "high" if score >= 4 else "medium" if score >= 2 else "low",
        "distinguishing": "; ".join(x for x in (
            f"set code {set_code}" if set_code else "",
            f"rarity {rarity}" if rarity else "",
            f"released {released}" if released else "") if x),
        "reference_image": _https(images.get("small")),
        "reference_id": _text(card.get("id"), 60),
        "_score": score,
        "_price": price,
    }


def magic(name: str, number: str = "", set_name: str = "", language: str = "",
          foil: bool = False) -> list[dict]:
    """Candidate printings of a Magic card from Scryfall, best first."""
    name = (name or "").strip()
    if not config.card_catalogs_ready() or not name:
        return []
    # Scryfall's own search syntax: an exact name, every printing of it.
    q = f'!"{name.replace(chr(34), "")}"'
    lang = _SCRYFALL_LANGS.get((language or "english").strip().lower(), "en")
    if lang != "en":
        q += f" lang:{lang}"
    data = _get_json(f"{SCRYFALL}/cards/search?" + urlencode(
        {"q": q, "unique": "prints", "order": "released"}), polite=True)
    cards = data.get("data") if isinstance(data, dict) else None
    out = []
    for card in (cards or [])[:60]:
        found = _scryfall_candidate(card, number, set_name, foil)
        if found:
            out.append(found)
    out.sort(key=lambda c: c["_score"], reverse=True)
    return out[:5]


def lookup(card: dict) -> list[dict]:
    """Catalogue candidates for a card the photos read, by game. [] for
    anything there is no catalogue for here (sports cards: their printings
    are the recogniser's and the photos' to name)."""
    game = (card.get("game") or "").strip().lower()
    subject = card.get("subject") or ""
    number = card.get("card_number") or ""
    set_name = card.get("set") or ""
    language = card.get("language") or ""
    try:
        if "pok" in game:
            return pokemon(subject, number, set_name, language)
        if "magic" in game or game in ("mtg", "magic: the gathering"):
            parallel = (card.get("parallel") or "").lower()
            return magic(subject, number, set_name, language,
                         foil="foil" in parallel)
    except Exception as exc:  # noqa: BLE001 - a catalogue is a nice-to-have
        log.info("card catalogue lookup failed: %s", type(exc).__name__)
    return []
