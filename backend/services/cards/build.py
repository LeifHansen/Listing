"""Every card source merged into the draft's CardRecord, and the draft written
from it.

No network here and no pixels: what PSA, the catalogues, the recogniser and
the photo read said arrives as arguments, so the whole of the merge -- which
source wins, what counts as a conflict, what the title says, which eBay
condition and descriptors a card gets -- is plain functions over plain data.

THE ORDER OF AUTHORITY, highest first:
  1. what the SELLER corrected or confirmed (card_facts.json, carried across
     every re-draft, retry and refine);
  2. PSA's certificate record -- for the grade and the card it describes --
     but only while it agrees with the photos on who and what the card is. A
     record for a different card (a misread digit, a swapped slab) is shown
     beside the photo's reading as a conflict for the seller to settle, and
     neither is quietly picked;
  3. what is PRINTED on the card and its label, as the card read transcribed
     it (the photos are the seller's own card; nothing outranks them but the
     seller and a matching certificate record);
  4. a catalogue entry whose number and set agree with the printed ones;
  5. the recogniser's and the AI's candidates -- offered, never written.
Generic web results (Google's lookup, the first pass's guesses) never
overrule any of the above; they only fill what nothing else answered.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from ...models import (CardCandidate, CardCert, CardConflict, CardRecord,
                       CardSource, ConditionDescriptor, ItemSpecific, Listing)
from ..experts.cards import conditions as cond
from ..experts.cards import recognition as rec
from . import psa as psa_api

KINDS = ("graded", "raw", "lot", "sealed")
CATEGORIES = ("sports", "tcg", "non_sport")

# The single-card leaf categories on eBay US, with the path the editor shows.
# Used only on EBAY_US: other sites number their categories differently, and
# there the taxonomy search (fed the card's own title) decides.
SINGLE_CARD_LEAVES = {
    "sports": ("261328", "Sports Mem, Cards & Fan Shop > Sports Trading Cards > "
                         "Sports Trading Card Singles"),
    "tcg": ("183454", "Toys & Hobbies > Collectible Card Games > CCG Individual Cards"),
    "non_sport": ("183050", "Collectibles > Non-Sport Trading Cards > "
                            "Non-Sport Trading Card Singles"),
}

# The fields a seller may correct, and what each is called in the editor.
EDITABLE = ("subject", "year", "manufacturer", "set", "subset", "card_number",
            "serial_number", "sport", "team", "league", "game", "language",
            "rarity", "parallel", "grader", "grade", "grade_label",
            "cert_number", "category", "kind")
FLAGS = ("rookie", "first_edition", "autograph", "memorabilia", "promo", "insert")
# What a certificate record is held against the card for (recognition.conflicts
# compares these), and so what a seller's correction changes on the photo side.
_COMPARED = ("subject", "year", "set", "card_number", "parallel", "grade")

_TEXT_FIELDS = EDITABLE
_PSA_CATEGORY_SPORT = {
    "baseball": "Baseball", "basketball": "Basketball", "football": "Football",
    "hockey": "Hockey", "soccer": "Soccer", "golf": "Golf", "boxing": "Boxing",
    "racing": "Racing", "wrestling": "Wrestling", "mma": "MMA", "ufc": "MMA",
    "tennis": "Tennis",
}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _s(value, limit: int = 160) -> str:
    if value is None or isinstance(value, (bool, dict, list)):
        return ""
    return str(value).strip()[:limit]


def _title_case(value: str) -> str:
    """PSA writes its records in capitals ("MICHAEL JORDAN"). A listing
    doesn't shout; the card's own casing is better still, when the photo
    read gave one."""
    value = _s(value)
    if not value or not value.isupper():
        return value
    small = {"of", "the", "and", "a", "an", "in", "on", "de", "la", "le"}
    words = []
    for i, word in enumerate(value.lower().split()):
        if i and word in small:
            words.append(word)
        elif any(ch.isdigit() for ch in word) or word in ("ii", "iii", "iv"):
            words.append(word.upper())
        else:
            words.append("-".join(w[:1].upper() + w[1:] for w in word.split("-")))
    return " ".join(words)


# --- reading the sources ------------------------------------------------------------

def normalize_read(read: Optional[dict]) -> dict:
    """The card read's JSON with every field cleaned: kinds and categories
    from their lists, booleans true only when the read said true, a card
    number kept exactly as printed, a cert number only when every digit was
    read (an unreadable digit is noted, never guessed), and no grade at all
    on a card that is not in a slab."""
    read = read if isinstance(read, dict) else {}
    out: dict = {}
    kind = _s(read.get("kind"), 20).lower()
    out["kind"] = kind if kind in KINDS + ("not_card",) else ""
    category = _s(read.get("category"), 20).lower().replace("-", "_").replace(" ", "_")
    out["category"] = category if category in CATEGORIES else ""
    for name in ("subject", "year", "manufacturer", "set", "subset", "sport",
                 "team", "league", "game", "language", "rarity", "parallel",
                 "grade_label", "label_text", "condition_notes"):
        out[name] = _s(read.get(name), 600 if name in ("label_text", "condition_notes") else 160)
    out["card_number"] = rec.card_number(read.get("card_number"))
    out["serial_number"] = rec.serial_number(read.get("serial_number"))
    for flag in FLAGS:
        out[flag] = read.get(flag) is True
    out["grader"] = rec.grader_key(read.get("grader"))
    raw_cert = _s(read.get("cert_number"), 40)
    out["cert_partial"] = raw_cert if "?" in raw_cert else ""
    out["cert_number"] = rec.clean_cert(raw_cert, out["grader"])
    grade = rec.parse_grade(" ".join(x for x in (_s(read.get("grade_label")),
                                                  _s(read.get("grade"))) if x),
                            out["grader"])
    out["grade"] = grade["grade"]
    if grade["label"] and not out["grade_label"]:
        out["grade_label"] = grade["label"]
    qualifiers = read.get("qualifiers") if isinstance(read.get("qualifiers"), list) else []
    out["qualifiers"] = [q for q in (_s(x, 4).upper() for x in qualifiers)
                         if q in rec.QUALIFIERS] or grade["qualifiers"]
    if out["kind"] != "graded":
        # A raw card never carries a grade, whatever the read put there.
        out["grade"] = out["grade_label"] = ""
        out["qualifiers"] = []
        if out["kind"] == "raw":
            out["grader"] = out["cert_number"] = out["cert_partial"] = ""
    out["raw_condition"] = cond.raw_bucket(read.get("raw_condition")) if out["kind"] == "raw" else ""
    out["candidates"] = [c for c in (read.get("candidates") or []) if isinstance(c, dict)][:3]
    out["photos"] = [p for p in (read.get("photos") or []) if isinstance(p, dict)][:12]
    out["photo_issues"] = [i for i in (_s(x, 30).lower() for x in (read.get("photo_issues") or []))
                           if i][:8]
    out["observations"] = [o for o in (_s(x, 200) for x in (read.get("observations") or []))
                           if o][:12] if isinstance(read.get("observations"), list) else []
    out["missing"] = [m for m in (_s(x, 200) for x in (read.get("missing") or []))
                      if m][:12] if isinstance(read.get("missing"), list) else []
    confidence = _s(read.get("confidence"), 10).lower()
    out["confidence"] = confidence if confidence in ("low", "medium", "high") else ""
    return out


def from_psa(record: dict) -> dict:
    """A PSA certificate record in the card read's shape, so the two can be
    compared field by field (recognition.conflicts)."""
    record = record or {}
    grade = rec.parse_grade(record.get("card_grade") or record.get("grade_description"), "PSA")
    category_text = _s(record.get("category")).lower()
    brand = _s(record.get("brand"))
    sport = next((v for k, v in _PSA_CATEGORY_SPORT.items() if k in category_text), "")
    tcg = any(w in (category_text + " " + brand.lower())
              for w in ("pokemon", "pokémon", "magic", "yu-gi-oh", "yugioh", "tcg",
                        "one piece", "lorcana", "dragon ball"))
    category = "sports" if sport else "tcg" if tcg else "non_sport" if category_text else ""
    game = ""
    if tcg:
        lowered = (category_text + " " + brand.lower())
        game = ("Pokemon" if "pok" in lowered else "Magic: The Gathering" if "magic" in lowered
                else "Yu-Gi-Oh!" if "yu" in lowered else "One Piece" if "one piece" in lowered
                else "Disney Lorcana" if "lorcana" in lowered else "")
    subject = _s(record.get("subject"))
    # PSA appends the finish to a TCG subject ("CHARIZARD-HOLO"); the card's
    # name is the part before it.
    variety = _s(record.get("variety"))
    if tcg and "-" in subject:
        head, _, tail = subject.rpartition("-")
        if tail.strip().lower() in ("holo", "reverse holo", "rev.holo", "rev. holo", "foil"):
            subject = head
            variety = variety or tail
    return {
        "grader": "PSA",
        "cert_number": rec.clean_cert(record.get("cert_number"), "PSA"),
        "subject": _title_case(subject),
        "year": _s(record.get("year"), 20),
        "set": _title_case(brand),
        "manufacturer": "",
        "card_number": rec.card_number(record.get("card_number")),
        "parallel": _title_case(variety),
        "grade": grade["grade"],
        "grade_label": grade["label"],
        "qualifiers": grade["qualifiers"],
        "category": category,
        "sport": sport,
        "game": game,
        "autograph": "auto" in (variety + " " + _s(record.get("grade_description"))).lower(),
    }


def cert_from_codes(codes, grader: str = "") -> tuple[str, str]:
    """The first cert number a decoded barcode or QR payload carries, as
    (grader, cert). A PSA/CGC cert URL is PARSED for its number and nothing
    else -- never requested -- and any other URL is ignored outright. A bare
    run of digits off a slab's barcode is a cert number for the grader the
    label names."""
    for code in codes or []:
        text = _s(code, 300)
        if not text:
            continue
        found_grader, cert = rec.cert_from_code(text)
        if cert and found_grader:
            return found_grader, cert
        if cert and grader:
            # Bare digits off a slab whose label names the grader: that
            # grader's cert, if the digits are the right length for it.
            cleaned = rec.clean_cert(cert, grader)
            if cleaned:
                return grader, cleaned
            continue
        if cert:
            return "", cert
    return "", ""


def photo_from_listing(listing: Optional[Listing]) -> dict:
    """What the first pass wrote down about a card, in the card read's shape
    -- the specifics it filled, and the grade its title gives after the
    grader's name. The stand-in a certificate record is compared with when
    the card read itself did not run; {} when there is nothing to compare."""
    if listing is None:
        return {}
    by_name = {s.name.strip().lower(): s.value.strip()
               for s in listing.item_specifics if s.value.strip()}

    def first(*names: str) -> str:
        return next((by_name[n] for n in names if by_name.get(n)), "")

    title = listing.title or ""
    grader = rec.grader_key(first("professional grader", "grading company")) or \
        rec.grader_key(title)
    grade = rec.grade_value({"grade": first("grade")})
    if not grade and grader:
        at = rec.fold(title).find(grader.lower())
        if at >= 0:
            grade = rec.parse_grade(rec.fold(title)[at + len(grader):], grader)["grade"]
    return {k: v for k, v in {
        "subject": first("player/athlete", "player", "athlete", "character", "card name"),
        "card_number": rec.card_number(first("card number")),
        "year": first("year manufactured", "season"),
        "grader": grader,
        "grade": grade,
    }.items() if v}


def cert_from_identifiers(identifiers) -> str:
    """A certification number the first pass reported in its identifiers
    (CARD_IDENTIFY_RULE asks it to, as type "other")."""
    for ident in identifiers or []:
        if not isinstance(ident, dict):
            continue
        source = _s(ident.get("source")).lower()
        kind = _s(ident.get("kind") or ident.get("type")).lower()
        if kind.startswith("cert") or "cert" in source or (
                "label" in source and any(g.lower() in source for g in rec.GRADERS)):
            value = rec.clean_cert(ident.get("value"), rec.grader_key(source))
            if value:
                return value
    return ""


# --- the merge -------------------------------------------------------------------

def _candidate(c: dict, source: str) -> Optional[CardCandidate]:
    if not isinstance(c, dict):
        return None
    candidate = CardCandidate(
        title=c.get("title"), subject=c.get("subject"), year=c.get("year"),
        set=c.get("set"), card_number=rec.card_number(c.get("card_number")),
        parallel=c.get("parallel"), source=c.get("source") or source,
        confidence=c.get("confidence"), distinguishing=c.get("distinguishing"),
        reference_image=c.get("reference_image"), reference_id=c.get("reference_id"))
    if not (candidate.title or candidate.subject):
        return None
    if not candidate.title:
        candidate.title = " ".join(x for x in (candidate.year, candidate.set, candidate.subject,
                                                f"#{candidate.card_number}" if candidate.card_number
                                                else "", candidate.parallel) if x)
    return candidate


def _agrees(card: dict, c: dict) -> bool:
    """A candidate the card's printed text supports: the same subject, and
    the same number wherever both have one."""
    if not c:
        return False
    if card.get("subject") and c.get("subject") and not rec.same_name(card["subject"], c["subject"]):
        return False
    if card.get("card_number") and c.get("card_number"):
        return rec.same_card_number(card["card_number"], c["card_number"])
    return bool(card.get("set") and c.get("set") and rec.sets_agree(card["set"], c["set"]))


def _fill(card: dict, source: dict, fields) -> list[str]:
    """Copy `fields` from `source` into the blanks of `card`; the names
    filled."""
    filled = []
    for name in fields:
        if not _s(card.get(name)) and _s(source.get(name)):
            card[name] = source[name]
            filled.append(name)
    return filled


def _roles_from_read(read: dict, names: list[str]) -> dict:
    roles = {}
    for p in read.get("photos") or []:
        try:
            idx = int(p.get("photo")) - 1
        except (TypeError, ValueError):
            continue
        shows = _s(p.get("shows"), 10).lower()
        if 0 <= idx < len(names) and shows in ("front", "back", "label", "detail", "other"):
            roles[names[idx]] = shows
    return roles


def which_cert(card: dict, *, route: str = "", facts: Optional[dict] = None,
               codes: list = (), identifiers: list = ()) -> tuple[str, str]:
    """(grader, cert number) for a normalised card read, by the same order
    the merge uses: what the seller typed, then the slab's decoded code, then
    the label as read, then the first pass's identifiers. A raw card has
    neither. Shared with the service, which looks the number up before the
    merge runs."""
    facts = facts or {}
    fields = facts.get("fields") or {}
    kind = _s(fields.get("kind"), 10) or card.get("kind", "")
    if kind == "raw":
        return "", ""
    grader = rec.grader_key(fields.get("grader")) or card.get("grader") or (
        "PSA" if route == "psa_slab" else "")
    code_grader, code_cert = cert_from_codes(codes, grader)
    if code_grader and not grader:
        grader = code_grader
    typed = rec.clean_cert(fields.get("cert_number") or facts.get("cert_number"), grader)
    if typed:
        return grader, typed
    if code_cert and (not code_grader or code_grader == grader):
        return grader, code_cert
    return grader, (card.get("cert_number") or cert_from_identifiers(identifiers))


def merge(read: Optional[dict], *, names: list[str] = (), route: str = "",
          psa: Optional[psa_api.CertLookup] = None,
          catalog: list = (), ximilar: list = (),
          facts: Optional[dict] = None, roles: Optional[dict] = None,
          codes: list = (), identifiers: list = (),
          issues: list = (), previous: Optional[CardRecord] = None,
          fallback: Optional[dict] = None) -> CardRecord:
    """The CardRecord for one card, from everything that was said about it.

    `facts` is what the seller said (card_facts.json): field corrections,
    an entered cert number, which side of a conflict is right, the raw
    condition they confirmed. It is applied LAST and wins over every source.
    `previous` is the record this draft had before, for the bookkeeping
    that must survive a re-run (title_applied). `fallback` is what the first
    pass wrote about the card (photo_from_listing), compared with a
    certificate record when the card read itself did not run."""
    facts = facts or {}
    seller = {k: _s(v, 160) for k, v in (facts.get("fields") or {}).items()
              if k in EDITABLE and _s(v, 160)}
    seller_flags = {k: bool(v) for k, v in (facts.get("flags") or {}).items() if k in FLAGS}
    card = normalize_read(read)

    # What the photos said, as the record is compared with: the read itself,
    # or -- when the read did not run -- what the first pass wrote down.
    if card.get("kind") in ("", "not_card") and route in ("psa_slab", "graded_slab"):
        card["kind"] = "graded"
    if seller.get("kind") in KINDS:
        card["kind"] = seller["kind"]
    grader, cert = which_cert(card, route=route, facts=facts, codes=codes,
                              identifiers=identifiers)
    _, code_cert = cert_from_codes(codes, grader)
    card["grader"] = grader if card.get("kind") != "raw" else ""
    card["cert_number"] = cert if card.get("kind") != "raw" else ""
    photo = dict(card if read else (fallback or {}))
    # The number the lookup was made with is the photo's number from here on:
    # a seller who typed the right one has settled that question already.
    photo["cert_number"] = card["cert_number"]
    # So is anything else they corrected: the seller is describing the card in
    # their hand, and it is THAT card the record is held against. A misread
    # they fixed to match the record agrees with it; a correction that
    # contradicts the record is a disagreement they made on purpose.
    for name in _COMPARED:
        if seller.get(name):
            if name == "card_number":
                photo[name] = rec.card_number(seller[name])
            elif name == "grade":
                photo[name] = rec.parse_grade(seller[name], grader)["grade"] or seller[name]
            else:
                photo[name] = seller[name]
    compared = any(_s(photo.get(k)) for k in ("subject", "card_number", "grade"))

    sources: list[CardSource] = []
    if read:
        sources.append(CardSource(kind="ai", label="Read from your photos", at=now_iso()))
    if code_cert:
        sources.append(CardSource(kind="label", label="Certification number from the slab's code",
                                  at=now_iso()))

    # --- the certificate ---------------------------------------------------------
    cert_state = CardCert()
    record_card: dict = {}
    conflicts: list[dict] = []
    if card.get("kind") == "graded" and grader:
        if grader == "PSA" and psa is not None:
            cert_state = CardCert(status=psa.status, provider="psa",
                                  checked_at=psa.checked_at, message=psa.message,
                                  population=psa.population(),
                                  population_higher=psa.population_higher(),
                                  spec_id=psa.record.get("spec_id", ""),
                                  label_type=psa.record.get("label_type", ""),
                                  record=psa.record)
            if psa.matched:
                record_card = from_psa(psa.record)
                conflicts = rec.conflicts(photo, record_card)
                sources.append(CardSource(
                    kind="psa", label="PSA certification record",
                    url=f"https://www.psacard.com/cert/{record_card['cert_number'] or cert}",
                    at=psa.checked_at))
        elif grader != "PSA" and cert:
            cert_state = CardCert(
                status="transcribed", provider=grader.lower(), checked_at=now_iso(),
                message=(f"{rec.GRADERS.get(grader, {}).get('name', grader)}'s grade and "
                         f"certification number were read from the label. They have not "
                         f"been checked against {grader}'s records -- there is no "
                         f"verification service connected for {grader}."))
        elif grader != "PSA":
            cert_state = CardCert(
                status="transcribed", provider=grader.lower(), checked_at=now_iso(),
                message="The grade was read from the label and has not been checked "
                        "against the grading company's records.")
        else:
            cert_state = CardCert(
                status="invalid" if card.get("cert_partial") else "not_checked",
                provider="psa", checked_at=now_iso(),
                message=("Part of the certification number could not be read. Type "
                         "it in from the label to check it against PSA's record."
                         if card.get("cert_partial") else
                         "No certification number was read. Type it in from the label "
                         "to check it against PSA's record."))

    # --- conflicts, and what the seller said about them ------------------------------
    resolutions = {k: _s(v, 10) for k, v in (facts.get("resolutions") or {}).items()}
    if record_card and not compared:
        # Nothing from the photos to hold the record against -- the card read
        # did not run and the first pass named no player, number or grade. A
        # matching NUMBER is not a matching CARD, so the seller compares it:
        # until they say the record is their card, nothing is taken from it.
        conflicts.append({"field": "identity", "photo": "",
                          "record": " ".join(x for x in (
                              record_card.get("year"), record_card.get("set"),
                              record_card.get("subject"),
                              f"#{record_card['card_number']}" if record_card.get("card_number")
                              else "", f"PSA {record_card.get('grade')}"
                              if record_card.get("grade") else "") if x)[:80],
                          "severity": "high"})
        compared = resolutions.get("identity") == "record"
    conflict_models: list[CardConflict] = []
    for c in conflicts:
        how = resolutions.get(c["field"], "")
        if not how and c["field"] in seller:
            # The seller typed this field themselves: settled, in their
            # favour -- which also means the record is not their card's.
            how = "seller"
        conflict_models.append(CardConflict(
            field=c["field"], photo=c["photo"], record=c["record"],
            severity=c["severity"], resolved=how in ("record", "photo", "seller"),
            resolution=how))
    high = [c for c in conflict_models if c.severity == "high"]
    trust_record = bool(record_card) and all(c.resolved and c.resolution == "record"
                                             for c in high)

    if record_card and trust_record:
        # The record describes this card: it settles the grade and fills what
        # the photos could not read. The photo's own wording is kept where it
        # agrees (its casing, its "4/102" over PSA's "4").
        for name in ("grade", "grade_label"):
            if record_card.get(name):
                card[name] = record_card[name]
        if record_card.get("qualifiers"):
            card["qualifiers"] = record_card["qualifiers"]
        _fill(card, record_card, ("subject", "year", "set", "card_number", "parallel",
                                  "category", "sport", "game"))
        card["cert_number"] = record_card.get("cert_number") or card["cert_number"]
    if record_card:
        # Where the seller said the record is right, its value replaces the
        # misread one. A record that does not describe the card in the photos
        # fills nothing else: it may be somebody else's card.
        for c in conflict_models:
            if c.resolved and c.resolution == "record" and record_card.get(c.field):
                card[c.field] = record_card[c.field]

    verified = (bool(record_card) and cert_state.status == "matched" and trust_record
                and compared)
    open_fields = sorted({c.field.replace("_", " ") for c in high if not c.resolved})
    if record_card and open_fields == ["identity"]:
        cert_state.message = ("PSA certification record matched, but the card could not "
                              "be read from the photos to compare with it. Check that the "
                              "record below is the card in your slab.")
    elif record_card and open_fields:
        cert_state.message = (
            "PSA certification record found, but it does not match the card in the "
            f"photos ({', '.join(open_fields)}). Check the certification number on "
            "the label, or say which is right.")
    elif record_card and not trust_record:
        cert_state.message = ("PSA certification record found, but it disagrees with "
                              "the card as you described it, and you kept your version "
                              "-- the grade is listed as read from the label, not as "
                              "verified.")

    # --- printings: catalogue, recogniser, the read's own candidates ----------------
    candidates: list[CardCandidate] = []
    for c in catalog or []:
        found = _candidate(c, c.get("source") or "catalog")
        if found:
            candidates.append(found)
    for c in ximilar or []:
        found = _candidate(c, "ximilar")
        if found:
            candidates.append(found)
    for c in card.get("candidates") or []:
        found = _candidate(c, "ai")
        if found:
            candidates.append(found)
    seen, unique = set(), []
    for c in candidates:
        key = (rec.fold(c.subject), rec.fold(c.set), rec._number_key(c.card_number),
               rec.fold(c.parallel), c.source)
        if key not in seen:
            seen.add(key)
            unique.append(c)
    candidates = unique[:8]

    # A catalogue printing that matches the card's own number and set names
    # the set the way the catalogue does and fills its rarity.
    best_catalog = next((c for c in catalog or [] if c.get("confidence") == "high"
                         and _agrees(card, c)), None)
    if best_catalog:
        _fill(card, best_catalog, ("set", "rarity", "year"))
        sources.append(CardSource(kind=best_catalog.get("source", "catalog"),
                                  label={"tcgdex": "TCGdex card catalogue",
                                         "scryfall": "Scryfall card catalogue"}.get(
                                      best_catalog.get("source", ""), "Card catalogue"),
                                  at=now_iso()))
    best_x = next((c for c in ximilar or [] if _agrees(card, c)), None)
    if best_x:
        _fill(card, best_x, ("year", "set", "team"))
        sources.append(CardSource(kind="ximilar", label="Ximilar card recognition",
                                  at=now_iso()))

    # --- the seller, last ---------------------------------------------------------------
    for name, value in seller.items():
        if name == "card_number":
            card[name] = rec.card_number(value)
        elif name == "serial_number":
            card[name] = rec.serial_number(value) or value
        elif name == "grader":
            card[name] = rec.grader_key(value)
        elif name == "cert_number":
            card[name] = rec.clean_cert(value, card.get("grader", ""))
        elif name == "grade":
            parsed = rec.parse_grade(value, card.get("grader", ""))
            card["grade"] = parsed["grade"] or value
            if parsed["label"] and "grade_label" not in seller:
                card["grade_label"] = parsed["label"]
        else:
            card[name] = value
    for name, value in seller_flags.items():
        card[name] = value
    if card.get("kind") != "graded":
        card["grade"] = card["grade_label"] = ""
        card["qualifiers"] = []
        if card.get("kind") == "raw":
            card["grader"] = card["cert_number"] = ""
    if seller:
        sources.append(CardSource(kind="seller", label="Corrected by you", at=now_iso()))
    # A correction to the grade or the number means what is listed is no
    # longer the record's verified grade, however the comparison went.
    if verified and record_card and (
            ("grade" in seller and rec.grade_value({"grade": seller["grade"]})
             != rec.grade_value(record_card))
            or ("cert_number" in seller and rec.clean_cert(seller["cert_number"], "PSA")
                != record_card.get("cert_number"))):
        verified = False

    # --- condition (raw) ------------------------------------------------------------
    photo_issues = list(dict.fromkeys(list(card.get("photo_issues") or []) + list(issues or [])))
    raw_condition = ""
    condition_confirmed = False
    if card.get("kind") == "raw":
        raw_condition = cond.conservative_bucket(card.get("raw_condition", ""), photo_issues)
        if cond.raw_bucket(facts.get("raw_condition")):
            raw_condition = cond.raw_bucket(facts.get("raw_condition"))
        condition_confirmed = bool(facts.get("condition_confirmed")) and bool(raw_condition)

    # --- what is missing ---------------------------------------------------------------
    missing = list(card.get("missing") or [])
    for note in rec.missing_for(card):
        if note not in missing:
            missing.append(note)
    if card.get("cert_partial") and not card.get("cert_number"):
        missing.append("the certification number -- part of it could not be read "
                       f"({card['cert_partial']})")
    if "back_missing" in photo_issues and card.get("kind") == "raw":
        missing.append("a photo of the card's back -- its condition counts too")

    confidence = card.get("confidence") or "medium"
    if verified:
        confidence = "high"
    elif any(not c.resolved for c in high):
        confidence = "low"

    photo_roles = dict(_roles_from_read(card, list(names)))
    photo_roles.update({k: v for k, v in (roles or {}).items()
                        if v in ("front", "back", "label", "detail", "other")})

    record = CardRecord(
        route=route, kind=card.get("kind", ""), category=card.get("category", ""),
        subject=card.get("subject"), year=card.get("year"),
        manufacturer=card.get("manufacturer"), set=card.get("set"),
        subset=card.get("subset"), card_number=card.get("card_number"),
        serial_number=card.get("serial_number"), sport=card.get("sport"),
        team=card.get("team"), league=card.get("league"), game=card.get("game"),
        language=card.get("language"), rarity=card.get("rarity"),
        parallel=card.get("parallel"),
        **{flag: bool(card.get(flag)) for flag in FLAGS},
        grader=card.get("grader", ""), grade=card.get("grade", ""),
        grade_label=card.get("grade_label", ""), qualifiers=card.get("qualifiers") or [],
        cert_number=card.get("cert_number", ""), cert=cert_state, verified=verified,
        provider=("psa" if verified else
                  (best_catalog or {}).get("source") or ("ximilar" if best_x else "ai")),
        confidence=confidence, candidates=candidates, sources=sources,
        observations=card.get("observations") or [], missing=missing[:12],
        conflicts=conflict_models, photo_issues=photo_issues, photo_roles=photo_roles,
        raw_condition=raw_condition, condition_notes=card.get("condition_notes", ""),
        condition_confirmed=condition_confirmed,
        corrections={**seller, **{k: ("yes" if v else "no") for k, v in seller_flags.items()}},
        confirmed=bool(facts.get("confirmed")), confirmed_at=_s(facts.get("confirmed_at"), 40),
        title_applied=(previous.title_applied if previous else ""),
        updated_at=now_iso())
    return record


def as_dict(card: CardRecord) -> dict:
    """The record as the plain dict recognition's helpers read."""
    return card.model_dump()


def single(card: Optional[CardRecord]) -> bool:
    """A single card -- graded or raw -- as opposed to a lot or sealed
    product, which is listed the general way and never priced or titled as
    one card."""
    return bool(card) and card.kind in ("graded", "raw")


# --- writing the draft from the record -----------------------------------------------

def _set_specific(listing: Listing, names: tuple, value: str, confidence: str) -> None:
    """One card specific onto the draft: replaces an AI-filled value under any
    of the aspect's names, never one the seller typed (confidence "")."""
    lowered = {n.lower() for n in names}
    rows = [s for s in listing.item_specifics if s.name.strip().lower() in lowered]
    if any(not s.confidence and s.value.strip() for s in rows):
        return  # the seller's own answer stands
    kept = [s for s in listing.item_specifics if s.name.strip().lower() not in lowered]
    name = rows[0].name if rows else names[0]
    listing.item_specifics = kept + [ItemSpecific(name=name, value=value[:65],
                                                  confidence=confidence)]


def _set_multi(listing: Listing, name: str, values: list[str], confidence: str) -> None:
    lowered = name.lower()
    if any(s.name.strip().lower() == lowered and not s.confidence and s.value.strip()
           for s in listing.item_specifics):
        return
    kept = [s for s in listing.item_specifics if s.name.strip().lower() != lowered]
    listing.item_specifics = kept + [ItemSpecific(name=name, value=v[:65], confidence=confidence)
                                     for v in values]


# What a first pass may have put on an UNGRADED card that only a slab has.
_RAW_DROPS = {"grade", "professional grader", "certification number",
              "grading company", "card grade"}


def apply_identity(listing: Listing, card: CardRecord, *,
                   marketplace: str = "EBAY_US") -> None:
    """Write what the card record establishes onto the draft, in place.

    Runs before the category is resolved, so the resolver reads the card's
    own title. Never touches a field the seller typed: a title the seller
    has edited since the card pass last wrote one stays theirs."""
    listing.card = card
    data = as_dict(card)
    if not single(card):
        return
    # The title: the card's own fields in the order buyers search them. Only
    # over the AI's draft title or the card pass's own previous one.
    new_title = rec.title(data)
    if new_title and card.subject and (card.card_number or card.set or card.year):
        current = (listing.title or "").strip()
        if not current or not card.title_applied or current == card.title_applied:
            listing.title = new_title
            card.title_applied = new_title
    if not (listing.brand or "").strip() and card.manufacturer:
        listing.brand = card.manufacturer[:65]
    confidence = "high" if card.verified or card.confidence == "high" else "medium"
    for names, value in rec.specifics(data):
        if isinstance(value, list):
            _set_multi(listing, names[0], value, confidence)
        else:
            _set_specific(listing, names, value, confidence)
    if card.kind == "raw":
        # A grade the first pass put on an ungraded card goes: a raw card
        # never carries one, and "Graded: No" is already set above.
        listing.item_specifics = [s for s in listing.item_specifics
                                  if not (s.name.strip().lower() in _RAW_DROPS
                                          and s.confidence)]
    # A cert number is never a product code: a UPC/EAN/ISBN whose digits are
    # the cert's came from the slab's label, not a retail barcode.
    if card.cert_number:
        listing.item_specifics = [
            s for s in listing.item_specifics
            if not (s.name.strip().upper() in ("UPC", "EAN", "ISBN", "GTIN", "MPN")
                    and s.value.strip().replace(" ", "") == card.cert_number)]
    # The single-card leaf, on eBay US, when nothing has been picked yet.
    leaf = SINGLE_CARD_LEAVES.get(card.category)
    if leaf and marketplace == "EBAY_US" and not (listing.category_id or "").strip():
        listing.category_id, listing.category_suggestion = leaf
    elif leaf and not (listing.category_suggestion or "").strip():
        listing.category_suggestion = leaf[1]


def _aspect_names(aspects: list[dict]) -> dict:
    return {str(a.get("name") or "").strip().lower(): a for a in aspects or []
            if isinstance(a, dict) and a.get("name")}


def _allowed_value(aspect: dict, value: str) -> Optional[str]:
    """`value` as the aspect will take it: itself for free text, eBay's own
    spelling of it for a fixed list, None when the list has nothing like it."""
    if (aspect.get("mode") or "FREE_TEXT") != "SELECTION_ONLY":
        return value
    values = [str(v) for v in (aspect.get("values") or [])]
    folded = rec.fold(value)
    for v in values:
        if rec.fold(v) == folded:
            return v
    return None


# The grading facts eBay once took as item specifics. The single-card
# categories now take them as condition descriptors instead (27501-27503);
# where the category's aspect list no longer offers one of these, the row is
# a duplicate of the descriptor at best and a refused name at worst.
_GRADING_ASPECTS = {"graded", "professional grader", "grade", "certification number"}


def fit_specifics(listing: Listing, card: CardRecord, aspects: list[dict]) -> list[str]:
    """Rename the card's specifics to the names this category actually uses
    and keep a fixed-list aspect's value to one eBay offers. A value with no
    home in a fixed list is dropped rather than sent to be refused; its name
    is returned so the caller can say so."""
    if not aspects or not single(card):
        return []
    by_name = _aspect_names(aspects)
    # Grading rows this category does not list go: the descriptors carry the
    # grade. Never one the seller typed.
    listing.item_specifics = [
        s for s in listing.item_specifics
        if not (s.name.strip().lower() in _GRADING_ASPECTS
                and s.name.strip().lower() not in by_name and s.confidence)]
    dropped: list[str] = []
    for names, value in rec.specifics(as_dict(card)):
        target = next((by_name[n.lower()] for n in names if n.lower() in by_name), None)
        if target is None:
            continue
        aspect_name = str(target["name"])
        lowered = {n.lower() for n in names}
        rows = [s for s in listing.item_specifics if s.name.strip().lower() in lowered]
        for row in rows:
            if row.name != aspect_name:
                row.name = aspect_name
            if row.confidence == "" and row.value.strip():
                continue  # the seller's own
            fitted = _allowed_value(target, row.value)
            if fitted is None:
                dropped.append(aspect_name)
                row.value = ""
            else:
                row.value = fitted
        listing.item_specifics = [s for s in listing.item_specifics
                                  if s.value.strip() or s.name.strip().lower() not in lowered]
    return dropped


def apply_condition(listing: Listing, card: CardRecord, conditions: list[dict]) -> list[str]:
    """Graded or Ungraded, with the descriptors eBay requires, from the card
    record and this category's own condition list. Returns the notes for
    what could not be answered.

    Nothing here invents an id: the grader's and grade's value ids are the
    ones eBay listed for this category (conditions.graded), and where eBay
    lists no value for this grade or grader the descriptor is left for the
    seller and said so. A raw card gets Ungraded and a CARD CONDITION --
    proposed conservatively from the photos and held for the seller to
    confirm -- and never a grade."""
    if not single(card) or not conditions:
        return []
    data = as_dict(card)
    if card.kind == "graded":
        answer = cond.graded(data, conditions)
    else:
        answer = cond.ungraded(data, conditions)
    if not answer:
        return []
    listing.condition = answer["condition"]
    listing.condition_descriptors = [ConditionDescriptor(**d) for d in answer["descriptors"]]
    notes = []
    for what in answer.get("unanswered") or []:
        notes.append(f"{what} — pick it under Condition; eBay requires it for a "
                     f"{'graded' if card.kind == 'graded' else 'raw'} card")
    return notes
