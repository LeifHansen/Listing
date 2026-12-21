"""The card pass, as the identify and bulk pipelines run it.

  identify()  before the category is resolved: is this a card, and which?
              The card read, the PSA certificate, the catalogues, the
              optional recogniser; the record merged; the title, brand,
              specifics and category written from it.
  finish()    after the category is resolved: the card's eBay condition
              (Graded or Ungraded) and its required descriptors, from the
              category's own lists, and its specifics under the category's
              own aspect names.
  price()     the card's own comps, instead of the generic title search that
              lets a PSA 10 set the floor under a PSA 8.
  apply_facts()  what the seller corrected, merged and written back -- the
              routes' half, which never re-reads the photos.

Each is best-effort: a card pass that fails leaves the draft exactly as the
general pipeline wrote it, and never fails the draft or the batch. Nothing
here runs for an item the card scorer does not already think is a card,
unless the seller's own card scanner said it is one.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Callable, Optional

from ... import config, storage
from ...config import log
from ...models import CardRecord, Listing
from ..experts import registry
from ..experts.base import LIKELY
from ..experts.cards import match as card_match
from ..experts.cards import recognition as rec
from . import build, catalogs, imaging, psa, ximilar
from . import pricing as card_pricing

CARD_READ_FILE = "card_read.json"


def enabled() -> bool:
    """EXPERT_CARDS=off turns the whole card pass off, rules and all."""
    from ..experts import cards
    return registry._mode(cards) != "off"


def handles(listing: Optional[Listing]) -> bool:
    """Whether the card pass owns this draft's identity and price: a single
    card (graded or raw) it identified. Lots and sealed product are listed
    the general way, and so is anything without a card record."""
    return listing is not None and build.single(listing.card)


def wanted(listing: Listing, observations: str = "", roles: Optional[dict] = None,
           facts: Optional[dict] = None) -> bool:
    """Whether this draft gets the card pass: the card scanner said so, the
    seller has already told it something about the card, or the scorer is at
    least fairly sure it is one. A weak hint ("Pokemon" on a plush toy) is
    not enough to spend a vision call and a PSA lookup on."""
    if not enabled():
        return False
    if roles or facts:
        return True
    from ..experts import cards
    if registry._mode(cards) == "on":
        return True
    return card_match.matches(listing, observations) >= LIKELY


def facts_from_record(card: Optional[CardRecord]) -> dict:
    """The seller's word as the stored record kept it, for a re-run that has
    lost card_facts.json (a new machine, a restored session): corrections,
    conflict resolutions, a confirmed condition. Never more than the seller
    said -- nothing the AI or PSA wrote is turned into a "fact"."""
    if card is None:
        return {}
    fields = {k: v for k, v in (card.corrections or {}).items() if k in build.EDITABLE}
    flags = {k: v == "yes" for k, v in (card.corrections or {}).items() if k in build.FLAGS}
    out: dict = {}
    if fields:
        out["fields"] = fields
    if flags:
        out["flags"] = flags
    resolutions = {c.field: c.resolution for c in card.conflicts
                   if c.resolved and c.resolution in ("record", "photo")}
    if resolutions:
        out["resolutions"] = resolutions
    if card.condition_confirmed and card.raw_condition:
        out["raw_condition"] = card.raw_condition
        out["condition_confirmed"] = True
    if card.confirmed:
        out["confirmed"] = True
        out["confirmed_at"] = card.confirmed_at
    return out


def _codes_for(codes_by_photo: dict, names: list[str]) -> list[str]:
    out = []
    for name in names:
        for code in codes_by_photo.get(name, []):
            if code not in out:
                out.append(code)
    return out[:6]


def _save_read(session_id: str, data: dict) -> None:
    try:
        path = storage.ensure_session(session_id) / CARD_READ_FILE
        import json
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data))
        os.replace(tmp, path)
    except Exception as exc:  # noqa: BLE001 - the draft matters more
        log.info("card pass: could not keep the read for %s: %s", session_id,
                 type(exc).__name__)


def load_read(session_id: str) -> dict:
    try:
        import json
        data = json.loads((storage.session_dir(session_id) / CARD_READ_FILE).read_text())
    except Exception:  # noqa: BLE001
        return {}
    return data if isinstance(data, dict) else {}


def _front(paths: list[Path], names: list[str], roles: dict) -> Optional[Path]:
    for path, name in zip(paths, names):
        if roles.get(name) == "front":
            return path
    return paths[0] if paths else None


def identify(listing: Listing, paths: list[Path], names: list[str], *,
             session_id: str, observations: str = "", identifiers=(),
             previous: Optional[CardRecord] = None,
             progress: Optional[Callable[[str], None]] = None) -> Optional[CardRecord]:
    """The card pass's first half, in place. Returns the record, or None when
    the item is not a card (or the pass could not run). Never raises."""
    try:
        roles = storage.load_card_roles(session_id)
        facts = storage.load_card_facts(session_id) or facts_from_record(previous)
        if not wanted(listing, observations, roles, facts):
            return None
        if progress:
            progress("card")
        codes = _codes_for(storage.load_card_codes(session_id), list(names))
        from .. import claude_ai, images
        shots = [images.as_shot(Path(p)) for p in paths]
        crops, issues = imaging.crops_for(shots, {Path(s).name: roles.get(Path(s).name, "")
                                                  for s in shots} if roles else None)
        read = claude_ai.read_card(list(paths), crops=crops, listing=listing,
                                   observations=observations, roles=roles, codes=codes)
        norm = build.normalize_read(read)
        if norm["kind"] == "not_card" and not roles and not facts:
            log.info("card pass: the read says this is not a card")
            return None
        route = card_match.route(listing, observations,
                                 read=norm if read else None)
        if route == "not_card" and not roles and not facts:
            return None
        grader, cert = build.which_cert(norm, route=route, facts=facts, codes=codes,
                                        identifiers=identifiers)
        graded = (facts.get("fields") or {}).get("kind") == "graded" or norm["kind"] == "graded" \
            or route in ("psa_slab", "graded_slab")
        answer = psa.lookup(cert) if graded and grader == "PSA" and cert else None
        catalog: list = []
        if norm["category"] == "tcg" or "pok" in norm.get("game", "").lower() \
                or "magic" in norm.get("game", "").lower():
            catalog = catalogs.lookup(norm)
        found_x: list = []
        if config.ximilar_ready() and norm["kind"] in ("raw", "graded") and grader != "PSA":
            front = _front(shots, [Path(s).name for s in shots], roles)
            kind = "sport" if norm["category"] == "sports" else (
                "tcg" if norm["category"] == "tcg" else "")
            if front is not None and kind:
                found_x = ximilar.identify(front, kind)
        record = build.merge(read, names=list(names), route=route, psa=answer,
                             catalog=catalog, ximilar=found_x, facts=facts,
                             roles=roles, codes=codes, identifiers=list(identifiers or []),
                             issues=issues, previous=previous,
                             fallback=build.photo_from_listing(listing))
        _save_read(session_id, {
            "read": read or {}, "route": route, "catalog": catalog, "ximilar": found_x,
            "issues": issues, "codes": codes, "names": list(names),
            "identifiers": [i for i in (identifiers or []) if isinstance(i, dict)][:12],
            "fallback": build.photo_from_listing(listing)})
        build.apply_identity(listing, record, marketplace=config.EBAY_MARKETPLACE_ID)
        _note_photos(listing, record)
        log.info("card pass: route=%s kind=%s cert=%s verified=%s", route, record.kind,
                 record.cert.status, record.verified)
        return record
    except Exception as exc:  # noqa: BLE001 - the general draft stands
        log.warning("card pass failed: %s: %s", type(exc).__name__, exc)
        return None


def _note_photos(listing: Listing, card: CardRecord) -> None:
    """Ask for the photo that would settle it, in the draft's own list of
    things to check -- a back, a sharper label -- rather than guessing."""
    asks = {
        "back_missing": "card back — add a photo of the back; buyers and the "
                        "condition both need it",
        "label_unreadable": "slab label — add a sharp, straight-on photo of the "
                            "label so the certification number can be read",
        "glare": "photo glare — reshoot at an angle so light doesn't wash out "
                 "the card or label",
        "blur": "blurry photo — reshoot the card in focus so its text can be read",
    }
    notes = list(listing.missing_info or [])
    for issue in card.photo_issues:
        note = asks.get(issue)
        if note and not any(n.split(" —")[0] == note.split(" —")[0] for n in notes):
            notes.append(note)
    listing.missing_info = notes


def _conditions_for(category_id: str) -> list[dict]:
    from .. import taxonomy
    try:
        return taxonomy.item_conditions(category_id).get("conditions") or []
    except Exception as exc:  # noqa: BLE001
        log.info("card pass: conditions for %s unavailable: %s", category_id,
                 type(exc).__name__)
        return []


def _aspects_for(category_id: str) -> list[dict]:
    from .. import taxonomy
    try:
        return taxonomy.item_aspects(category_id).get("aspects") or []
    except Exception as exc:  # noqa: BLE001
        log.info("card pass: aspects for %s unavailable: %s", category_id,
                 type(exc).__name__)
        return []


def finish(listing: Listing, *, condition: bool = True) -> None:
    """The card pass's second half, after the category is resolved: the
    condition and its descriptors from the category's own lists, and the
    specifics under its aspect names. Never raises.

    `condition=False` leaves the condition and its descriptors as they are:
    a correction that did not touch the grade, the grader, the certificate
    or the raw condition must not reset a grade the seller picked in the
    editor's own condition section."""
    card = listing.card
    if not build.single(card) or not (listing.category_id or "").isdigit():
        return
    try:
        if config.taxonomy_ready():
            notes = (build.apply_condition(listing, card,
                                           _conditions_for(listing.category_id))
                     if condition else [])
            dropped = build.fit_specifics(listing, card, _aspects_for(listing.category_id))
            for name in dropped:
                notes.append(f"{name} — eBay's list for this category has no value "
                             f"matching the card; pick the closest one")
            if card.kind == "raw" and card.raw_condition and not card.condition_confirmed:
                notes.append(f"card condition — confirm it: the photos suggest "
                             f"\"{card.raw_condition}\" (corners, edges, surface, centering)")
            existing = list(listing.missing_info or [])
            for note in notes:
                if note not in existing:
                    existing.append(note)
            listing.missing_info = existing
    except Exception as exc:  # noqa: BLE001
        log.warning("card pass: finishing failed: %s: %s", type(exc).__name__, exc)


def price(listing: Listing, *, session_id: str = "", strategy: str = "",
          seller_price: Optional[float] = None,
          google_price: Optional[float] = None) -> bool:
    """Price a single card from its own comps, in place. True when this
    handled the price (a single card), False to leave it to the general
    pricing. The seller's own typed price is never changed.

    `google_price` is Google's answer for the item, if it gave one. For a
    card it is an AI estimate like the draft's own -- it cannot tell a PSA 8
    from a PSA 10 -- so it only fills a draft that has no price, and never
    raises one (the general pricing's rule, which on a card is how a grade
    the seller does not have sets the floor)."""
    from ...money import charm_price
    card = listing.card
    if not build.single(card):
        return False
    try:
        ai_estimate = listing.price if listing.price and listing.price > 0 else None
        comps = comps_for(card, listing.category_id or "", session_id=session_id,
                          ai_estimate=ai_estimate or google_price)
        catalog_estimate = comps.catalog_estimate
        card.comps = comps
        if seller_price:
            listing.price = round(float(seller_price), 2)
            return True
        picked = card_pricing.pick(comps, strategy)
        notes = list(listing.missing_info or [])
        if picked:
            low, high = comps.low or picked, comps.high or picked
            current = listing.price or 0
            if not current or current < low * 0.8 or current > high * 1.5:
                listing.price = charm_price(picked)
            kind = "sold prices" if comps.basis == "sold" else "live asking prices"
            notes.append(f"price — from {comps.count} exact-match {kind} for this card "
                         f"(median ${comps.estimate:,.2f}, range ${comps.low:,.2f}–"
                         f"${comps.high:,.2f}); check it before listing")
        elif comps.basis == "catalog" and catalog_estimate and not listing.price:
            listing.price = charm_price(catalog_estimate)
            notes.append("price — a catalogue estimate for this printing, not a sale; "
                         "check recent sales before listing")
        else:
            if not listing.price and google_price:
                listing.price = charm_price(google_price)
            notes.append("price — no exact sales or listings were found for this card, "
                         "so the price is an AI estimate; check recent sales")
        listing.missing_info = list(dict.fromkeys(notes))
        return True
    except Exception as exc:  # noqa: BLE001
        log.warning("card pricing failed: %s: %s", type(exc).__name__, exc)
        return False


# --- what the card scanner sends with an upload ------------------------------------

SCAN_ROLES = ("front", "back", "label", "detail")
_SCAN_MAX_CHARS = 64_000
_SCAN_MAX_CARDS = 300
_CODE_MAX_CHARS = 200


def parse_scan(raw: str, count: int) -> Optional[dict]:
    """The card scanner's account of an upload, checked: which photo is which
    face of which card, and what the device decoded off a slab's label.

    Sent (the `card_scan` form field) as

        {"cards": [{"photos": [photo index, ...], "roles": ["front", ...]}, ...],
         "codes": {"photo index": ["decoded text", ...]}}

    where a photo index is the file's place in the upload, and returned as

        {"cards": [[[photo index, role], ...], ...],
         "codes": {photo index: ["decoded text", ...]}}

    It arrives off the wire, so nothing in it is trusted: indices must name a
    photo of this upload and each photo belongs to one card at most (the
    first six entries of a card are looked at); a role is one of SCAN_ROLES
    (else the photo's place decides it: front, back, then detail); a decoded
    code is short text, kept as text. A code is never fetched, here or
    anywhere -- a URL in a slab's QR code is only ever parsed for the
    certificate number in it (recognition.cert_from_code). None when there
    is nothing usable."""
    import json
    if not raw or not isinstance(raw, str) or len(raw) > _SCAN_MAX_CHARS:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    cards: list[list[list]] = []
    used: set[int] = set()
    entries = data.get("cards")
    for entry in (entries if isinstance(entries, list) else [])[:_SCAN_MAX_CARDS]:
        if not isinstance(entry, dict) or not isinstance(entry.get("photos"), list):
            continue
        roles = entry.get("roles") if isinstance(entry.get("roles"), list) else []
        kept: list[list] = []
        for j, idx in enumerate(entry["photos"][:6]):
            if isinstance(idx, bool) or not isinstance(idx, int) \
                    or not 0 <= idx < count or idx in used:
                continue
            role = roles[j] if j < len(roles) and roles[j] in SCAN_ROLES else (
                ("front", "back")[len(kept)] if len(kept) < 2 else "detail")
            used.add(idx)
            kept.append([idx, role])
        if kept:
            cards.append(kept)
    codes: dict[int, list[str]] = {}
    raw_codes = data.get("codes")
    for key, values in (list(raw_codes.items())[:_SCAN_MAX_CARDS * 3]
                        if isinstance(raw_codes, dict) else []):
        try:
            idx = int(key)
        except (TypeError, ValueError):
            continue
        if not 0 <= idx < count:
            continue
        values = [values] if isinstance(values, str) else values
        if not isinstance(values, list):
            continue
        clean = []
        for v in values:
            text = " ".join(str(v).split())[:_CODE_MAX_CHARS] if isinstance(v, str) else ""
            if text and text not in clean:
                clean.append(text)
        if clean:
            codes[idx] = clean[:4]
    if not cards and not codes:
        return None
    return {"cards": cards, "codes": codes}


def _photo_name(idx: int) -> str:
    """The optimized photo an upload's file `idx` becomes (images.optimize_all
    names its output from the file's place in the upload)."""
    return f"img_{int(idx):03d}.jpg"


def save_scan(session_id: str, parsed: Optional[dict], *, pile: bool = False) -> None:
    """Keep what the scanner said with the session it describes: each
    photo's role and decoded codes under the photo's own name, and -- for a
    pile -- the pairing itself, which grouping then uses instead of
    guessing (see main._group_pile). Best-effort."""
    if not parsed:
        return
    roles = {_photo_name(idx): role for card in parsed.get("cards") or []
             for idx, role in card}
    codes = {_photo_name(idx): v for idx, v in (parsed.get("codes") or {}).items()}
    storage.save_card_roles(session_id, roles)
    storage.save_card_codes(session_id, codes)
    if pile:
        storage.save_card_scan(session_id, {"cards": parsed.get("cards") or []})


def scanned_groups(session_id: str, readable: list[str]) -> Optional[list[dict]]:
    """A pile's grouping as the card scanner paired it -- one group per
    physical card, its photos in front/back/label order -- as {"name",
    "indices"} into `readable`. None when the pile was not scanned, or the
    scan does not account for every photo that could be read: those are
    sorted the usual way rather than dropped or guessed into a card."""
    scan = storage.load_card_scan(session_id)
    cards = scan.get("cards") if isinstance(scan, dict) else None
    if not cards:
        return None
    pos = {n: i for i, n in enumerate(readable)}
    covered: set[int] = set()
    groups: list[dict] = []
    for card in cards:
        indices = []
        for entry in card if isinstance(card, list) else []:
            try:
                name = _photo_name(entry[0])
            except (TypeError, ValueError, IndexError):
                continue
            i = pos.get(name)
            if i is not None and i not in covered:
                covered.add(i)
                indices.append(i)
        if indices:
            groups.append({"name": f"Card {len(groups) + 1}", "indices": indices})
    if not groups or len(covered) != len(readable):
        return None
    return groups


def carry_scan(src_session: str, dst_session: str, mapping: dict[str, str]) -> None:
    """A pile item's share of what the scanner said, into the item's own
    session under the item's photo names (see main._bulk_item_session)."""
    roles = storage.load_card_roles(src_session)
    codes = storage.load_card_codes(src_session)
    if not roles and not codes:
        return
    storage.save_card_roles(dst_session, {new: roles[old] for old, new in mapping.items()
                                          if old in roles})
    storage.save_card_codes(dst_session, {new: codes[old] for old, new in mapping.items()
                                          if old in codes})


# --- the seller's corrections ---------------------------------------------------------

_FACT_KEYS = ("fields", "flags", "cert_number", "resolutions", "raw_condition",
              "condition_confirmed", "confirmed", "confirmed_at")


def merge_facts(old: dict, new: dict) -> dict:
    """The seller's new answers over their old ones. A blank field value
    REMOVES that correction (the seller undoing it), it does not store a
    blank."""
    out = {k: v for k, v in (old or {}).items() if k in _FACT_KEYS}
    for key in ("fields", "flags", "resolutions"):
        if isinstance(new.get(key), dict):
            merged = dict(out.get(key) or {})
            for k, v in new[key].items():
                if key == "fields":
                    if k not in build.EDITABLE:
                        continue
                    text = str(v or "").strip()[:160]
                    if text:
                        merged[k] = text
                    else:
                        merged.pop(k, None)
                elif key == "flags":
                    if k in build.FLAGS:
                        merged[k] = bool(v)
                else:
                    if str(v) in ("record", "photo"):
                        merged[str(k)[:30]] = str(v)
                    elif not v:
                        merged.pop(str(k)[:30], None)
            out[key] = merged
    if "cert_number" in new:
        cert = str(new.get("cert_number") or "").strip()[:30]
        if cert:
            out["cert_number"] = cert
        else:
            out.pop("cert_number", None)
    if "raw_condition" in new:
        from ..experts.cards import conditions as cond
        bucket = cond.raw_bucket(new.get("raw_condition"))
        if bucket:
            out["raw_condition"] = bucket
        else:
            out.pop("raw_condition", None)
    if "condition_confirmed" in new:
        out["condition_confirmed"] = bool(new.get("condition_confirmed"))
    if "confirmed" in new:
        out["confirmed"] = bool(new.get("confirmed"))
        out["confirmed_at"] = build.now_iso() if out["confirmed"] else ""
    return out


def apply_facts(listing: Listing, session_id: str, facts: dict, *,
                condition: bool = True) -> CardRecord:
    """Re-merge the card with the seller's facts, without re-reading the
    photos: the read, the catalogues and the recogniser's answer are the ones
    the pass kept; only PSA is asked again, and only when the cert number
    changed (a lookup it has already made is cached). The title is rewritten
    only if the seller has not edited it; the price never is."""
    kept = load_read(session_id)
    previous = listing.card
    read = kept.get("read") or None
    norm = build.normalize_read(read)
    route = kept.get("route") or (previous.route if previous else "")
    codes = kept.get("codes") or []
    identifiers = kept.get("identifiers") or []
    if not read and previous is not None:
        # The read was lost with the session's files; the record itself is
        # the best surviving copy of what the photos said.
        read = {k: getattr(previous, k) for k in (
            "kind", "category", "subject", "year", "manufacturer", "set", "subset",
            "card_number", "serial_number", "sport", "team", "league", "game",
            "language", "rarity", "parallel", "grader", "grade", "grade_label",
            "cert_number", *build.FLAGS)}
        read["raw_condition"] = previous.raw_condition
        norm = build.normalize_read(read)
    grader, cert = build.which_cert(norm, route=route, facts=facts, codes=codes,
                                    identifiers=identifiers)
    kind = (facts.get("fields") or {}).get("kind") or norm.get("kind") or (
        previous.kind if previous else "")
    answer = psa.lookup(cert) if kind == "graded" and grader == "PSA" and cert else None
    record = build.merge(read, names=kept.get("names") or [], route=route, psa=answer,
                         catalog=kept.get("catalog") or [], ximilar=kept.get("ximilar") or [],
                         facts=facts, roles=storage.load_card_roles(session_id),
                         codes=codes, identifiers=identifiers,
                         issues=kept.get("issues") or [], previous=previous,
                         fallback=kept.get("fallback") or {})
    if previous is not None and previous.comps is not None:
        record.comps = previous.comps
    build.apply_identity(listing, record, marketplace=config.EBAY_MARKETPLACE_ID)
    finish(listing, condition=condition)
    # A condition the seller just confirmed is no longer a thing to check.
    if record.condition_confirmed:
        listing.missing_info = [m for m in listing.missing_info
                                if not m.startswith("card condition —")]
    if record.verified or not record.open_conflicts():
        listing.missing_info = [m for m in listing.missing_info
                                if not m.startswith("certification —")]
    return record


def blocking_problems(listing: Listing) -> list[tuple[str, str]]:
    """What must be settled before this card is published, as (title, fix)
    pairs for the preflight: a certificate record that disagrees with the
    photos, and a raw card's condition nobody has confirmed."""
    card = listing.card
    if not build.single(card):
        return []
    out = []
    open_ = card.open_conflicts()
    if open_:
        fields = ", ".join(sorted({c.field.replace("_", " ") for c in open_}))
        out.append(("The PSA record and your photos disagree",
                    f"Check the certification number, or say which is right ({fields}) "
                    "in the card panel."))
    if card.kind == "raw" and not card.condition_confirmed:
        out.append(("Confirm the card's condition",
                    "Check the card condition in the card panel — a raw card is "
                    "never given a grade, and its condition is yours to confirm."))
    if card.confidence == "low" and not card.confirmed and not open_:
        out.append(("Confirm which card this is",
                    "The photos didn't settle it. Check the player or character, "
                    "set and card number in the card panel, pick the right "
                    "candidate or correct them, then confirm."))
    return out


_CONDITION_FIELDS = {"kind", "grader", "grade", "grade_label", "qualifiers", "cert_number"}


def touches_condition(new: dict) -> bool:
    """Whether a correction is about the card's eBay condition -- its grade,
    grader, certificate, raw condition, or which side of a disagreement is
    right -- so the condition and its descriptors are written again from the
    record. Any other correction leaves them as the seller has them."""
    fields = set((new.get("fields") or {}).keys())
    return bool(fields & _CONDITION_FIELDS or new.get("resolutions")
                or any(k in new for k in ("cert_number", "raw_condition",
                                          "condition_confirmed")))


def candidate_fields(card: Optional[CardRecord], index: int) -> Optional[dict]:
    """The identity a candidate stands for, as the fields the seller is
    choosing by picking it. None when there is no such candidate."""
    if card is None or not isinstance(index, int) or not 0 <= index < len(card.candidates):
        return None
    c = card.candidates[index]
    return {k: getattr(c, k) for k in ("subject", "year", "set", "card_number", "parallel")
            if (getattr(c, k) or "").strip()}


def comps_for(card: CardRecord, category_id: str, *, session_id: str = "",
              ai_estimate: Optional[float] = None):
    """The card's comps, looked up again (the panel's refresh). The same
    sources and filters as the draft's own pricing; nothing is changed."""
    catalog_estimate, catalog_source = None, ""
    if card.kind == "raw" and session_id:
        for c in load_read(session_id).get("catalog") or []:
            if isinstance(c, dict) and c.get("_price") and c.get("confidence") == "high":
                catalog_estimate, catalog_source = c["_price"], c.get("source", "")
                break
    return card_pricing.comps(card, category_id, catalog_estimate=catalog_estimate,
                              catalog_source=catalog_source,
                              ai_estimate=ai_estimate if ai_estimate and ai_estimate > 0 else None)


def can_share(a: Listing, b: Listing) -> bool:
    """Whether two drafts may be one listing with a quantity: both single
    raw cards of the same printing in the same condition, neither unique."""
    if not (handles(a) and handles(b)):
        return False
    return rec.can_share_a_listing(a.card.model_dump(), b.card.model_dump())


def sources() -> dict:
    """Which card sources this server has, as booleans for the card panel:
    enough to say "PSA lookups aren't set up here" instead of an empty
    space. Never a credential, never a count."""
    return {"enabled": enabled(), "psa": config.psa_ready(),
            "ximilar": config.ximilar_ready(), "catalogs": config.card_catalogs_ready()}


def health() -> dict:
    """The card sources' state for the operator: configured or not, and
    how their last calls went. No token, no key, no response body."""
    return {"enabled": enabled(), "psa": psa.health(), "ximilar": ximilar.health(),
            "catalogs": catalogs.health()}


def quantity_candidates(cards: list[tuple[str, CardRecord]]) -> list[list[str]]:
    """Drafts of a batch that look like copies of ONE printing and could be
    one listing with a quantity: raw, the same printing and the same
    condition, never slabbed, never serial-numbered. Distinct slabs and
    numbered cards are never grouped, however alike their artwork -- and
    nothing is combined until the seller says so (POST /api/cards/combine)."""
    dicts = [(sid, c.model_dump()) for sid, c in cards if build.single(c)]
    groups = rec.quantity_groups([d for _, d in dicts])
    return [[dicts[i][0] for i in g] for g in groups if len(g) > 1]


def shot_twice(cards: list[tuple[str, CardRecord]]) -> list[list[str]]:
    """Drafts that are the SAME physical card -- one certificate number, or
    one stamped serial number of one printing, drafted twice (a slab shot
    twice in a pile). Only a matching cert or serial says so; identical
    artwork never does. The seller decides which draft to keep."""
    by_key: dict[str, list[str]] = {}
    for sid, card in cards:
        if card is None:
            continue
        key = rec.physical_key(card.model_dump())
        if key:
            by_key.setdefault(key, []).append(sid)
    return [sids for sids in by_key.values() if len(sids) > 1]
