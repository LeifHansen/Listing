"""The deterministic half of reading a card: numbers, grades, names, titles.

Everything a model reads off a card arrives here before it reaches a listing,
because the model is doing OCR on six-point type through a plastic slab and the
digits that matter most are the ones it is most likely to fumble. What can be
checked without a network is checked here:

  * a CERTIFICATION number is digits of a plausible length for its grader, and
    nothing else -- it is never a barcode, a UPC or a card number;
  * a CARD number is kept exactly as printed (letters, prefixes, leading
    zeros, fractions) and only compared leniently, because a PSA record that
    says "4" and a card that says "4/102" agree;
  * a SERIAL number ("12/99") is a print run, never the card number;
  * a GRADE is a number from 1 to 10 (with halves), or "Authentic", plus the
    words the label prints beside it and any qualifier codes.

And what two sources say about one card is compared here (`conflicts`): the
photo against the PSA record, so a mismatch is flagged for the seller instead
of either side silently winning.

Pure standard library, like the rules: these functions are asserted on in the
light CI job and decide what a title says, so they must run with nothing
installed.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Optional

# eBay's title limit. Mirrors models.TITLE_MAX_CHARS, which this module cannot
# import (models pulls in pydantic); a test holds the two together.
TITLE_LIMIT = 80

# --- graders ----------------------------------------------------------------

# The grading companies a label can name, keyed by the abbreviation eBay's own
# grader list puts in parentheses ("Professional Sports Authenticator (PSA)").
# `api` says whether this app can verify a certificate with the company: only
# PSA has a public, authorised API. Every other grade is TRANSCRIBED from the
# label and must be shown as such.
GRADERS: dict[str, dict] = {
    "PSA": {"name": "Professional Sports Authenticator", "aliases": ("psa",),
            "api": True},
    "BGS": {"name": "Beckett Grading Services",
            "aliases": ("bgs", "beckett", "beckett grading"), "api": False},
    "BVG": {"name": "Beckett Vintage Grading", "aliases": ("bvg",),
            "api": False},
    "BCCG": {"name": "Beckett Collectors Club Grading", "aliases": ("bccg",),
             "api": False},
    "CGC": {"name": "Certified Guaranty Company", "aliases": ("cgc", "cgc cards"),
            "api": False},
    "CSG": {"name": "Certified Sports Guaranty", "aliases": ("csg",),
            "api": False},
    "SGC": {"name": "Sportscard Guaranty", "aliases": ("sgc",), "api": False},
    "TAG": {"name": "Technical Authentication & Grading",
            "aliases": ("tag", "tag grading"), "api": False},
    "HGA": {"name": "Hybrid Grading Approach", "aliases": ("hga",),
            "api": False},
    "ISA": {"name": "International Sports Authentication", "aliases": ("isa",),
            "api": False},
    "GMA": {"name": "GMA Grading", "aliases": ("gma",), "api": False},
    "KSA": {"name": "KSA Certification", "aliases": ("ksa",), "api": False},
}


def grader_key(text) -> str:
    """The canonical abbreviation for a grader named any way it is written:
    "psa", "PSA 10", "Professional Sports Authenticator (PSA)", "Beckett".
    "" when the text names none of them."""
    t = fold(text)
    if not t:
        return ""
    paren = re.search(r"\(([a-z]{2,5})\)", t)
    if paren and paren.group(1).upper() in GRADERS:
        return paren.group(1).upper()
    words = set(t.split())
    for key, g in GRADERS.items():
        if key.lower() in words:
            return key
        if fold(g["name"]) in t:
            return key
        for alias in g["aliases"]:
            if (" " in alias and alias in t) or alias in words:
                return key
    return ""


def can_verify(grader: str) -> bool:
    """Whether a certificate from this grader can be checked with its company
    by this app. PSA only: the others have no public, authorised API, so their
    grades are label transcriptions and are never called verified."""
    return bool(GRADERS.get(grader_key(grader), {}).get("api"))


# --- certification numbers -----------------------------------------------------

# Plausible lengths, digits only. Wide on purpose: the check this replaces is
# "is it digits at all", and PSA itself answers "Invalid CertNo" for anything
# malformed. What this must stop is a card number or a price being sent.
_CERT_LENGTHS = {"PSA": (5, 10), "CGC": (7, 12), "CSG": (7, 12),
                 "BGS": (7, 10), "BVG": (7, 10), "BCCG": (7, 10),
                 "SGC": (7, 10)}
_CERT_LABEL = re.compile(
    r"^\s*(?:(?:psa|bgs|cgc|sgc|beckett)\s*)?(?:cert(?:ification)?\.?\s*"
    r"(?:no\.?|number|num\.?|#)?\s*:?\s*|#\s*)", re.I)


def clean_cert(value, grader: str = "") -> str:
    """The certification number in `value` as digits, or "" when it cannot be
    one: letters, a "?" for an unreadable digit, or the wrong length."""
    s = str(value or "").strip()
    if not s or "?" in s:
        return ""
    s = _CERT_LABEL.sub("", s)
    s = re.sub(r"[\s\-]", "", s)
    if not s.isdigit():
        return ""
    lo, hi = _CERT_LENGTHS.get(grader_key(grader), (5, 12))
    return s if lo <= len(s) <= hi else ""


_CERT_IN_TEXT = re.compile(
    r"cert(?:ification)?\.?\s*(?:no\.?|number|num\.?|#)?\s*:?\s*#?\s*"
    r"(\d[\d \-]{3,14}\d)", re.I)


def cert_from_text(text, grader: str = "") -> str:
    """A certification number written into free text ("Cert #12345678",
    "CERTIFICATION NUMBER: 12345678"), or ""."""
    for m in _CERT_IN_TEXT.finditer(str(text or "")):
        got = clean_cert(m.group(1), grader)
        if got:
            return got
    return ""


# The only URL shapes a cert number is read OUT of. Parsed as text, here, and
# never requested: a QR code is whatever somebody printed, and a server that
# fetched the URLs it found in photos would fetch whatever an attacker printed.
_CODE_URLS = (
    ("PSA", re.compile(r"^(?:https?://)?(?:www\.)?psacard\.com/cert/(\d{5,10})"
                       r"(?:[/?#][^\s]*)?$", re.I)),
    ("CGC", re.compile(r"^(?:https?://)?(?:www\.)?cgccards\.com/certlookup/"
                       r"(\d{7,12})(?:[/?#][^\s]*)?$", re.I)),
)


def cert_from_code(payload) -> tuple[str, str]:
    """(grader, cert) from what a slab's barcode or QR code decodes to.

    Bare digits are a cert number of unknown grader. A URL counts only when
    it is one of the grader cert pages above, and even then only its digits
    are kept -- nothing here, or anywhere downstream, ever requests it.
    Anything else is ("", "")."""
    s = str(payload or "").strip()
    if not s or len(s) > 300:
        return "", ""
    if re.fullmatch(r"\d{5,12}", s):
        return "", s
    for grader, rx in _CODE_URLS:
        m = rx.match(s)
        if m:
            return grader, clean_cert(m.group(1), grader)
    return "", ""


# --- grades -------------------------------------------------------------------

# The words PSA prints beside each grade. Used to fill a label the photo did
# not show, never to replace one it did.
PSA_LABELS = {"10": "GEM MT", "9": "MINT", "8": "NM-MT", "7": "NM",
              "6": "EX-MT", "5": "EX", "4": "VG-EX", "3": "VG", "2": "GOOD",
              "1.5": "FR", "1": "PR"}
QUALIFIERS = {"OC": "off-center", "ST": "staining", "PD": "print defect",
              "OF": "out of focus", "MK": "marks", "MC": "miscut"}
_GRADE_NUMBER = re.compile(r"(?<![\d.])(10|[1-9](?:\.5)?)(?![\d.])")
_QUALIFIER_RE = re.compile(r"\b(OC|ST|PD|OF|MK|MC)\b")


def parse_grade(text, grader: str = "") -> dict:
    """{"grade", "label", "qualifiers", "authentic", "altered"} from a grade
    as a label or a title writes it: "GEM MT 10", "MINT 9 (OC)", "NM-MT 8.5",
    "PSA 10", "Authentic Altered", "BGS 9.5 Gem Mint".

    `grade` is "10", "9.5", ... or "Authentic" for an authentic-only slab, ""
    when the text holds no grade. Never invented: a label with no number on
    it has none."""
    raw = str(text or "").strip()
    up = raw.upper()
    out = {"grade": "", "label": "", "qualifiers": [], "authentic": False,
           "altered": False}
    if not raw:
        return out
    out["authentic"] = bool(re.search(r"\bAUTH(?:ENTIC)?\b", up))
    out["altered"] = "ALTERED" in up
    quals = []
    for q in _QUALIFIER_RE.findall(up):
        if q not in quals:
            quals.append(q)
    out["qualifiers"] = quals
    # The grader's own name is not part of the grade ("PSA 10").
    body = re.sub(r"\b(PSA|BGS|BVG|BCCG|CGC|CSG|SGC|TAG|HGA|ISA|GMA|KSA|BECKETT)\b",
                  " ", up)
    m = _GRADE_NUMBER.search(body)
    if m:
        out["grade"] = m.group(1)
    elif out["authentic"]:
        out["grade"] = "Authentic"
    label = _GRADE_NUMBER.sub(" ", body)
    label = _QUALIFIER_RE.sub(" ", label)
    label = re.sub(r"[()]", " ", label)
    label = re.sub(r"\b(GRADE|AUTHENTIC|AUTH|ALTERED)\b", " ", label)
    label = re.sub(r"\s+", " ", label).strip(" -+:,")
    out["label"] = label[:20]
    return out


def grade_value(card: dict) -> str:
    """The card's grade as eBay's grade list names grades ("10", "9.5",
    "Authentic"), or ""."""
    g = str(card.get("grade") or "").strip()
    if not g:
        return ""
    parsed = parse_grade(g)
    return parsed["grade"] or ""


# --- card and serial numbers -------------------------------------------------

_NUMBER_PREFIX = re.compile(r"^\s*(?:card\s*)?(?:no\.?\s*|number\s*|#\s*)", re.I)


def card_number(value) -> str:
    """The card number exactly as printed, minus the "#" or "No." a title or
    a label puts in front of it. Letters, prefixes, leading zeros and the
    fraction all stay: "004/102" is not "4/102" to a collector."""
    s = str(value or "").strip()
    if not s:
        return ""
    s = _NUMBER_PREFIX.sub("", s).strip()
    s = re.sub(r"\s+", " ", s)
    return s[:24]


def _number_key(value) -> str:
    s = card_number(value).upper().replace(" ", "").replace("-", "")
    # Leading zeros are not a difference worth flagging: PSA's record says
    # "4" for a card printed "004/102".
    return re.sub(r"(?<![0-9])0+(?=\d)", "", s)


def same_card_number(a, b) -> bool:
    """Whether two readings of a card number name the same printing number.
    Lenient on the "#", case, spacing, leading zeros and the set-size half of
    a fraction; strict on everything else ("57" is not "57a")."""
    ka, kb = _number_key(a), _number_key(b)
    if not ka or not kb:
        return False
    if ka == kb:
        return True
    head_a, head_b = ka.split("/")[0], kb.split("/")[0]
    return bool(head_a) and head_a == head_b and ("/" in ka) != ("/" in kb)


_SERIAL = re.compile(r"(?:#\s*)?(\d{1,5})\s*/\s*(\d{1,5})")


def serial_number(value) -> str:
    """A stamped print-run number as "12/99", or "". Only for what the card
    pass reported AS a serial number: a Pokemon card's "4/102" is its card
    number, and only the reader knows which one it was looking at."""
    m = _SERIAL.search(str(value or ""))
    if not m:
        return ""
    run, total = m.group(1), m.group(2)
    if int(total) == 0 or int(run) == 0 or int(run) > int(total):
        return ""
    # As stamped: "012/099" stays "012/099" on the record. Comparisons and
    # the title use the numbers (see _serial_key and title).
    return f"{run}/{total}"


def _serial_key(value) -> str:
    s = serial_number(value)
    if not s:
        return ""
    run, total = s.split("/")
    return f"{int(run)}/{int(total)}"


# --- names and years -----------------------------------------------------------

def fold(value) -> str:
    """Lowercase, accents off, punctuation to spaces: for comparing names,
    never for showing them. "Pokémon" and "POKEMON" fold alike."""
    s = unicodedata.normalize("NFKD", str(value or ""))
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    s = re.sub(r"[^a-z0-9()&/]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _edit_distance(a: str, b: str) -> int:
    if len(a) < len(b):
        a, b = b, a
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def same_name(a, b) -> bool:
    """Whether two readings name the same player or character.

    Tolerant of what OCR and records do to names -- case, accents, a missing
    middle name, "Jr.", one misread letter -- and of PSA's habit of writing
    the subject with extra words ("MICHAEL JORDAN" vs "Michael Jordan Rookie").
    Not tolerant of a different name: "Michael Jordan" is not "Michael Jackson".
    """
    fa, fb = fold(a), fold(b)
    if not fa or not fb:
        return False
    if fa == fb:
        return True
    ta = [t for t in fa.split() if t not in ("jr", "sr", "ii", "iii")]
    tb = [t for t in fb.split() if t not in ("jr", "sr", "ii", "iii")]
    short, long_ = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    if short and all(t in long_ for t in short):
        return True
    # One misread letter per token, tokens matched in order.
    if len(ta) == len(tb) and all(
            x == y or (len(x) > 3 and _edit_distance(x, y) <= 1)
            for x, y in zip(ta, tb)):
        return True
    return False


_YEAR = re.compile(r"(?<!\d)(18[6-9]\d|19\d\d|20[0-4]\d)(?!\d)")


def year_of(value) -> str:
    """The first plausible year in `value` ("1986-87" -> "1986"), or ""."""
    m = _YEAR.search(str(value or ""))
    return m.group(1) if m else ""


# --- comparing two sources ------------------------------------------------------

def _set_words(card: dict) -> str:
    return " ".join(str(card.get(k) or "") for k in ("manufacturer", "set",
                                                      "subset"))


def sets_agree(a: str, b: str) -> bool:
    """Brand/set words agree when the shorter side's words are all in the
    longer one: a PSA record's "FLEER" and a card's "1986 Fleer Basketball"."""
    ta = [t for t in fold(a).split() if not _YEAR.fullmatch(t)]
    tb = [t for t in fold(b).split() if not _YEAR.fullmatch(t)]
    if not ta or not tb:
        return True
    short, long_ = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    hits = sum(1 for t in short if t in long_)
    return hits >= max(1, len(short) // 2 + (len(short) % 2))


def conflicts(photo: dict, record: dict) -> list[dict]:
    """Where the card in the photos and a record about it disagree.

    [{field, photo, record, severity}], severity "high" for what changes the
    identity or the grade (a different player, card number, year, grade or
    certification number) and "low" for wording that may only differ in
    style (the brand line). An empty side never conflicts: a record that
    says nothing about the team does not contradict a card that names one.
    """
    out: list[dict] = []

    def add(field: str, a, b, severity: str = "high") -> None:
        out.append({"field": field, "photo": str(a or "")[:80],
                    "record": str(b or "")[:80], "severity": severity})

    pc = clean_cert(photo.get("cert_number"), photo.get("grader", ""))
    rc = clean_cert(record.get("cert_number"), record.get("grader", ""))
    if pc and rc and pc != rc:
        add("cert_number", pc, rc)
    pg, rg = grade_value(photo), grade_value(record)
    if pg and rg and pg != rg:
        add("grade", photo.get("grade"), record.get("grade"))
    ps, rs = photo.get("subject"), record.get("subject")
    if ps and rs and not same_name(ps, rs):
        add("subject", ps, rs)
    py, ry = year_of(photo.get("year")), year_of(record.get("year"))
    if py and ry and py != ry:
        # A season card ("1986-87") filed under its release year is one year
        # off and usually the same card; anything further is not.
        add("year", photo.get("year"), record.get("year"),
            "low" if abs(int(py) - int(ry)) == 1 else "high")
    pn, rn = photo.get("card_number"), record.get("card_number")
    if pn and rn and not same_card_number(pn, rn):
        add("card_number", pn, rn)
    pset, rset = _set_words(photo), _set_words(record)
    if pset.strip() and rset.strip() and not sets_agree(pset, rset):
        add("set", pset.strip(), rset.strip(), "low")
    pp, rp = fold(photo.get("parallel")), fold(record.get("parallel"))
    if pp and rp and pp not in rp and rp not in pp:
        add("parallel", photo.get("parallel"), record.get("parallel"), "low")
    return out


# --- the title ------------------------------------------------------------------

def graded_suffix(card: dict, short: bool = False) -> str:
    """"PSA 9 MINT", "BGS 9.5", "CGC 10 Pristine", "PSA Authentic" -- or ""
    for a raw card, which is never given a grade."""
    grader = grader_key(card.get("grader"))
    grade = grade_value(card)
    if not grader or not grade:
        return ""
    if grade == "Authentic":
        return f"{grader} Authentic"
    out = f"{grader} {grade}"
    label = str(card.get("grade_label") or "").strip()
    if not label and grader == "PSA":
        label = PSA_LABELS.get(grade, "")
    if label and not short:
        out += f" {label}"
    quals = [q for q in card.get("qualifiers") or [] if q in QUALIFIERS]
    if quals and not short:
        out += " (" + ",".join(quals) + ")"
    return out


def _clip_words(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    cut = text[:limit].rsplit(" ", 1)[0]
    return cut.rstrip(" ,-/")


def title(card: dict, limit: int = TITLE_LIMIT) -> str:
    """An eBay title for one card, in the order collectors search.

    Sports and non-sport: YEAR SET PLAYER #NUMBER VARIANT [Rookie] GRADE --
    "1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT".
    Card games: CHARACTER NUMBER SET VARIANT [1st Edition] GRADE --
    "Charizard 4/102 Base Set Holo PSA 8".

    Built from what was READ and confirmed, never from a guess: a field the
    card record does not carry is simply absent. When the title is too long,
    the least searched words go first (team, subset, then the grade's label
    words), never the subject, the number or the grade itself.
    """
    category = str(card.get("category") or "").lower()
    subject = str(card.get("subject") or "").strip()
    if not subject:
        return ""
    year = str(card.get("year") or "").strip()
    set_name = str(card.get("set") or "").strip()
    maker = str(card.get("manufacturer") or "").strip()
    if maker and fold(maker) not in fold(set_name):
        set_name = f"{maker} {set_name}".strip()
    if year and year_of(set_name) == year_of(year):
        year = ""
    number = card_number(card.get("card_number"))
    serial = serial_number(card.get("serial_number"))
    parallel = str(card.get("parallel") or "").strip()
    rookie = bool(card.get("rookie")) and category != "tcg"
    graded = graded_suffix(card)

    # (text, priority): lower priority numbers are dropped LAST.
    parts: list[tuple[str, int]] = []
    if category == "tcg":
        parts += [(subject, 0), (number, 1), (set_name, 2), (parallel, 3)]
        if card.get("first_edition"):
            parts.append(("1st Edition", 2))
        lang = str(card.get("language") or "").strip()
        if lang and fold(lang) not in ("english", "en"):
            parts.append((lang, 3))
        if card.get("promo"):
            parts.append(("Promo", 4))
        parts.append((year, 6))
    else:
        parts += [(year, 1), (set_name, 2), (subject, 0),
                  (f"#{number}" if number else "", 1), (parallel, 3)]
        if serial:
            parts.append((f"/{int(serial.split('/')[1])}", 3))
        if rookie:
            parts.append(("Rookie", 3))
        if card.get("autograph"):
            parts.append(("Auto", 3))
        if card.get("memorabilia"):
            parts.append(("Patch", 4))
        parts.append((str(card.get("team") or "").strip(), 6))
    parts.append((graded, 0))
    parts = [(t, p) for t, p in parts if t]

    def joined(items) -> str:
        return re.sub(r"\s+", " ", " ".join(t for t, _ in items)).strip()

    text = joined(parts)
    # Drop the least searched words until it fits, lowest value first.
    for drop in (6, 5, 4):
        if len(text) <= limit:
            break
        parts = [(t, p) for t, p in parts if p < drop]
        text = joined(parts)
    if len(text) > limit and graded:
        short = graded_suffix(card, short=True)
        parts = [(short if t == graded else t, p) for t, p in parts]
        text = joined(parts)
    if len(text) > limit:
        parts = [("RC" if t == "Rookie" else t, p) for t, p in parts]
        text = joined(parts)
    if len(text) > limit:
        # The set name is the longest free part; shorten it, then anything.
        over = len(text) - limit
        parts = [(_clip_words(t, max(4, len(t) - over)) if t == set_name else t, p)
                 for t, p in parts]
        text = joined(parts)
    return _clip_words(text, limit)


# --- item specifics -----------------------------------------------------------

def _title_case(value: str) -> str:
    v = str(value or "").strip()
    return v[:1].upper() + v[1:] if v else ""


def specifics(card: dict) -> list[tuple[tuple[str, ...], object]]:
    """The item specifics a card record can answer, as (names, value).

    `names` lists the aspect names eBay uses for the same fact in different
    card categories, most common first; services/cards/build keeps
    only the names the resolved category actually offers, and only values its
    SELECTION_ONLY lists allow. A value is a string, or a list for Features.
    Nothing here is a guess: an absent field is not answered.
    """
    category = str(card.get("category") or "").lower()
    out: list[tuple[tuple[str, ...], object]] = []

    def put(names, value) -> None:
        if isinstance(value, list):
            value = [v for v in value if v]
            if value:
                out.append((tuple(names), value))
        elif str(value or "").strip():
            out.append((tuple(names), str(value).strip()[:65]))

    subject = card.get("subject")
    if category == "sports":
        put(("Player/Athlete", "Player", "Athlete"), subject)
        put(("Sport",), _title_case(card.get("sport")))
        put(("Team",), card.get("team"))
        put(("League",), card.get("league"))
        put(("Season",), card.get("year"))
    else:
        put(("Character",), subject)
        put(("Card Name",), subject)
        put(("Game",), card.get("game"))
        put(("Rarity",), card.get("rarity"))
    year = year_of(card.get("year"))
    put(("Year Manufactured",), year)
    put(("Manufacturer",), card.get("manufacturer"))
    set_name = str(card.get("set") or "").strip()
    put(("Set",), set_name)
    put(("Card Number",), card_number(card.get("card_number")))
    put(("Parallel/Variety", "Parallel", "Variety"), card.get("parallel"))
    parallel = fold(card.get("parallel"))
    if "reverse holo" in parallel:
        put(("Finish",), "Reverse Holo")
    elif "holo" in parallel:
        put(("Finish",), "Holo")
    features = []
    if card.get("rookie") and category == "sports":
        features.append("Rookie")
    if serial_number(card.get("serial_number")):
        features.append("Serial Numbered")
    if card.get("insert"):
        features.append("Insert")
    if card.get("first_edition"):
        features.append("1st Edition")
    if card.get("promo"):
        features.append("Promo")
    if card.get("memorabilia"):
        features.append("Patch")
    if "refractor" in parallel:
        features.append("Refractor")
    put(("Features",), features)
    if card.get("autograph"):
        put(("Autographed",), "Yes")
    put(("Language",), _title_case(card.get("language")))
    grader = grader_key(card.get("grader"))
    if grader and grade_value(card):
        put(("Graded",), "Yes")
        put(("Professional Grader",), f"{GRADERS[grader]['name']} ({grader})")
        put(("Grade",), grade_value(card))
        put(("Certification Number",), clean_cert(card.get("cert_number"), grader))
    elif card.get("kind") == "raw":
        put(("Graded",), "No")
    return out


# --- one physical card, or two? ------------------------------------------------

def printing_key(card: dict) -> str:
    """Which PRINTING this is -- the same for every copy of the card: subject,
    year, set, number, parallel, language and, for a slab, grader and grade.
    Two cards with the same key are interchangeable to a buyer."""
    parts = [fold(card.get("subject")), year_of(card.get("year")),
             fold(_set_words(card)), _number_key(card.get("card_number")),
             fold(card.get("parallel")), fold(card.get("language") or "")]
    grader = grader_key(card.get("grader"))
    if grader:
        parts += [grader, grade_value(card)]
    return "|".join(parts)


def physical_key(card: dict) -> str:
    """What makes THIS copy unique when anything does: a slab's cert number,
    or a stamped serial. "" for a raw unnumbered card, whose copies only the
    seller can tell apart."""
    grader = grader_key(card.get("grader"))
    cert = clean_cert(card.get("cert_number"), grader)
    if cert:
        return f"cert:{grader}:{cert}"
    serial = _serial_key(card.get("serial_number"))
    if serial:
        return f"serial:{printing_key(card)}:{serial}"
    return ""


def same_physical_card(a: dict, b: dict) -> bool:
    """Whether two records are the SAME physical card (the same slab shot
    twice). Only a matching cert number or serial number says so; identical
    artwork never does."""
    ka, kb = physical_key(a), physical_key(b)
    return bool(ka) and ka == kb


def can_share_a_listing(a: dict, b: dict) -> bool:
    """Whether two cards may be listed together as a quantity: the same
    printing, and neither one unique. Two slabs never qualify -- each has its
    own certificate, grade and photos -- and neither do two serial-numbered
    copies, however identical the artwork."""
    if physical_key(a) or physical_key(b) or _slabbed(a) or _slabbed(b):
        return False
    return (bool(fold(a.get("subject"))) and printing_key(a) == printing_key(b)
            and fold(a.get("raw_condition")) == fold(b.get("raw_condition")))


def _slabbed(card: dict) -> bool:
    """A graded card is unique whether or not its cert number was read."""
    return card.get("kind") == "graded" or bool(grader_key(card.get("grader")))


def quantity_groups(cards: list[dict]) -> list[list[int]]:
    """Indices of cards that could be one listing with a quantity, as groups
    of two or more. Unique cards (slabs, serial-numbered) are never grouped."""
    groups: dict[str, list[int]] = {}
    for i, card in enumerate(cards):
        if physical_key(card) or _slabbed(card) or not fold(card.get("subject")):
            continue
        # The same printing in the same condition: a Near Mint copy and an
        # Excellent one are two listings, not a quantity of two.
        key = printing_key(card) + "|" + fold(card.get("raw_condition"))
        groups.setdefault(key, []).append(i)
    return [g for g in groups.values() if len(g) > 1]


def missing_for(card: dict) -> list[str]:
    """What the seller should be asked about, from what the record lacks."""
    out = []
    kind = card.get("kind")
    if not card.get("subject"):
        out.append("the player or character name")
    if kind in ("raw", "graded") and not card.get("card_number"):
        out.append("the card number")
    if kind == "graded":
        if not grader_key(card.get("grader")):
            out.append("the grading company")
        if not grade_value(card):
            out.append("the grade on the label")
        if not clean_cert(card.get("cert_number"), card.get("grader", "")):
            out.append("the certification number on the label")
    return out


def none_if_blank(value) -> Optional[str]:
    v = str(value or "").strip()
    return v or None
