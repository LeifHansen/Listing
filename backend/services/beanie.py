"""How a Ty Beanie Baby is titled: its name, then "Beanie Baby Ty", then the
four facts a collector sorts by.

"Princess Beanie Baby Ty 4300 5th Gen Hang Tag 5th Gen Tush Tag 1997": the
name, the words, the style number, the hang tag's generation, the tush tag's
generation and the release year, always in that order. That is the seller's
house format for the vertical, and it is the one place in the app where a
title deliberately does NOT lead with the brand or fill up with colour and
condition: the name on the swing tag is what a Beanie Baby buyer types first,
and the four facts after it are what tells one Princess from another.

The prompt says so (listing_prompt's title rule, and the shorter
BEANIE_TITLE_EXCEPTION every later pass that writes a title carries). This
module is the half that does not depend on a model reading a paragraph: given a
draft, is it a Beanie Baby, what is its name, which of the facts are known, and
what is its title. It is applied where a title is WRITTEN FOR the seller -- the
first draft, again once the close-ups of the tags have been read, a research
rewrite, End & relist's fresh copy -- and never where the seller wrote it: a
refine is the seller's instruction, and the editor is the seller's hand.

Where the name cannot be found, the title is left exactly as drafted and the
seller is told what the format wants. A guessed name is worse than a long
title: it is the one word in this format a buyer searches on. A FACT that is
not known is simply left out, and the seller is told which: a wrong generation
in a title is a misdescribed item, and a missing one is not.

Standard library only, like every other module that decides what a listing
says (see test_a_rule_can_be_read_without_the_sdk).
"""
from __future__ import annotations

import re
from typing import Optional

#: What follows the name. One copy, read by the prompt's tests and by the
#: guard below, so the two cannot drift apart.
SUFFIX = "Beanie Baby Ty"

#: eBay's ceiling, restated rather than imported from models (which drags in
#: pydantic). test_a_beanie_baby_is_titled_by_its_name pins the two equal.
TITLE_MAX = 80
MAX_NAME = TITLE_MAX - len(SUFFIX) - 1

#: The item specifics the four facts live in, in title order. The seller's own
#: names rather than eBay's: no eBay aspect says which tag a generation is of.
STYLE = "Style Number"
HANG = "Hang Tag Generation"
TUSH = "Tush Tag Generation"
YEAR = "Release Year"
FACTS = (STYLE, HANG, TUSH, YEAR)

_BEANIE_BABY = re.compile(r"\bbeanie\s*bab(?:y|ies)\b", re.I)

# Ty, as a word. "Beanie Baby" alone is not enough: a newborn's knit hat is a
# "beanie" for a "baby", and it is listed in exactly those words.
_TY = re.compile(r"\bty\b", re.I)

# Ty's OTHER lines, and the McDonald's minis. Every one has "Beanie" in its
# name and none of them is a Beanie Baby: a Teenie Beanie titled as a Beanie
# Baby promises a bigger toy than the one in the box.
_ANOTHER_LINE = re.compile(
    r"\bteenie\b|\bbeanie\s*(?:boos?|buddy|buddies|bellies|kids|ballz|boppers)\b",
    re.I)

# More than one toy. A lot has no ONE name to put first, so it keeps the
# general title rule.
_A_LOT = re.compile(
    r"\b(?:lot|lots|bundle|bulk|set\s+of|\d+\s*(?:pc|pcs|piece|pieces))\b", re.I)

# A title already in the house format, possibly with words tacked on after it.
_HOUSE = re.compile(r"^(?P<name>.*?)\s*\bbeanie\s+bab(?:y|ies)\s+ty\b", re.I)

# Words that are never a Beanie Baby's name, wherever they sit around one.
# Not "the": The End is a Beanie Baby.
_NOISE = {
    "ty", "ty's", "tys", "beanie", "baby", "babies", "original",
    "retired", "rare", "vintage", "new", "nwt", "mwmt", "mint", "authentic",
    "genuine", "collectible", "plush", "with", "w/", "tag", "tags", "-", "|",
}

# The species. "Purple Bear" is a description, not a name, so a Character
# specific that ENDS in one of these is not trusted to be the name on the tag.
_SPECIES = {
    "bear", "bears", "dog", "puppy", "cat", "kitten", "bunny",
    "rabbit", "pig", "frog", "duck", "bird", "fish", "lamb", "cow", "horse",
    "pony", "unicorn", "dragon", "lion", "tiger", "elephant", "monkey",
    "mouse", "owl", "penguin", "turtle", "snake", "lobster", "crab",
    "octopus", "dolphin", "whale", "seal", "giraffe", "zebra", "leopard",
    "panda", "koala", "kangaroo", "moose", "deer", "reindeer", "fox", "wolf",
    "raccoon", "skunk", "squirrel", "bat", "butterfly", "ladybug", "spider",
    "bee", "flamingo", "peacock", "rooster", "chicken", "goose", "swan",
    "eagle", "parrot", "toucan", "pelican", "alligator", "crocodile",
    "lizard", "iguana", "dinosaur", "hippo", "rhino", "camel", "goat",
    "sheep", "hedgehog", "otter", "platypus", "animal", "toy", "beanbag",
}

_YEAR = re.compile(r"^(?:19|20)\d{2}$")

# --- the four facts ---------------------------------------------------------

# Other names the same fact arrives under: a model's wording, an older draft, a
# listing written by hand on eBay. Not "Year Manufactured" for the release
# year: the year on the tush tag is a copyright date, and it is often not the
# year Ty released the toy. MPN and Model count for the style number only
# because the value has to look like one (see _style).
_ALIASES = {
    STYLE: ("style number", "style no", "style no.", "style #", "style code",
            "mpn", "model number", "model"),
    HANG: ("hang tag generation", "hang tag gen", "swing tag generation",
           "swing tag gen", "heart tag generation"),
    TUSH: ("tush tag generation", "tush tag gen"),
    YEAR: ("release year", "year released", "year of release"),
}

# Ty's style numbers: 4015, 4300, 40035. Not a year, which is also four digits.
_STYLE = re.compile(r"^(?:style)?\s*(?:number|no\.?)?\s*#?\s*(\d{4,5})$", re.I)

# The barcode on a hang tag: Ty's company number, then the style number padded
# to five digits, then the check digit. The leading zero is the EAN-13 spelling
# of the same code.
_TY_UPC = re.compile(r"^0?008421(\d{5})\d$")

_FIRST_YEAR = 1993      # the first Beanie Babies
_RELEASED = re.compile(r"(?<!\d)((?:19|20)\d{2})(?!\d)")

_GENERATION = re.compile(r"(?<![\d.])(\d{1,2})(?:st|nd|rd|th)?(?![\d.])", re.I)
_LAST_GENERATION = 20
_ORDINAL_WORDS = ("first", "second", "third", "fourth", "fifth", "sixth",
                  "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth",
                  "thirteenth")

# The same facts inside a title that already has them: this format's own words,
# straight after "Beanie Baby Ty".
_GEN_WORDS = r"\d{1,2}(?:st|nd|rd|th)\s+gen(?:eration)?"
_IN_TITLE = {
    STYLE: re.compile(r"^\s*#?(\d{4,5})\b"),
    HANG: re.compile(rf"\b({_GEN_WORDS})\s+(?:hang|swing)\b", re.I),
    TUSH: re.compile(rf"\b({_GEN_WORDS})\s+tush\b", re.I),
}
_FACTS_IN_A_QUERY = re.compile(
    r"(\bbeanie\s+baby\s+ty\b)"
    r"(?:\s+(?!(?:19|20)\d{2}\b)\d{4,5}\b)?"
    rf"(?:\s+{_GEN_WORDS}\s+hang(?:\s+tag)?\b)?"
    rf"(?:\s+{_GEN_WORDS}\s+tush(?:\s+tag)?\b)?"
    r"(?:\s+(?:19|20)\d{2}\b)?", re.I)

# The four, in the shape eBay's own aspect list has (taxonomy.item_aspects), so
# the specifics fill -- the pass that sees the tags zoomed in -- is asked for
# them beside whatever eBay lists for the category.
_ASPECTS = tuple(
    {"name": name, "required": False, "mode": "FREE_TEXT", "values": [],
     "cardinality": "SINGLE", "data_type": "DATE" if name == YEAR else "STRING",
     "format": "YYYY" if name == YEAR else ""}
    for name in FACTS)

NOTE = (f"Check the title — a Beanie Baby is titled with its name from the "
        f"swing tag, then “{SUFFIX}”, the style number, the hang tag and tush "
        f"tag generations and the release year (e.g. “Princess {SUFFIX} 4300 "
        f"5th Gen Hang Tag 5th Gen Tush Tag 1997”).")


def _text(listing) -> str:
    """The fields that say what kind of thing this is: the title, the
    category the draft asked for, and the item specifics' values."""
    specs = " ".join(str(getattr(s, "value", "") or "")
                     for s in (getattr(listing, "item_specifics", None) or ()))
    return " ".join([str(getattr(listing, "title", "") or ""),
                     str(getattr(listing, "category_suggestion", "") or ""),
                     specs])


def is_beanie_baby(listing, title: Optional[str] = None) -> bool:
    """Whether this draft is ONE Ty Beanie Baby -- made by Ty, not a Teenie
    Beanie, a Beanie Boo or Buddy, and not a lot of several."""
    title = getattr(listing, "title", "") if title is None else title
    text = f"{title or ''} {_text(listing)}"
    by_ty = (str(getattr(listing, "brand", "") or "").strip().lower() == "ty"
             or bool(_TY.search(text)))
    return (by_ty and bool(_BEANIE_BABY.search(text))
            and not _ANOTHER_LINE.search(text)
            and not _A_LOT.search(title or ""))


def _bare(word: str) -> str:
    """One word as a dictionary would spell it: no quotes, brackets or
    trademark signs around it, lowercase."""
    return word.strip("\"'“”‘’()[],:;™®©").lower()


def _is_species(word: str) -> bool:
    return _bare(word) in _SPECIES


def _clean(name: str) -> str:
    """A candidate name with everything that is not the name taken off it:
    the trademark signs off the swing tag, Ty and "Beanie Baby" around it,
    and the collector's "the Bear" after it. "" when nothing is left that
    could be a name, or too much is left to be one."""
    name = re.sub(r"[™®©]", "", name or "")
    words = [w.strip("\"'“”‘’()[],:;") for w in name.split()]
    words = [w for w in words if w]
    if len(words) > 2 and words[-2].lower() == "the" and _is_species(words[-1]):
        words = words[:-2]
    while words and words[0].lower() in _NOISE:
        words.pop(0)
    while words and words[-1].lower() in _NOISE:
        words.pop()
    name = " ".join(words)
    if not re.search(r"[A-Za-z]", name) or len(name) > MAX_NAME:
        return ""
    return name


def _from_house_title(title: str) -> str:
    """The name in front of "Beanie Baby Ty", when the title already has the
    format -- with anything tacked on after it dropped."""
    match = _HOUSE.match(title or "")
    return _clean(match.group("name")) if match else ""


def _from_character(listing) -> str:
    """The Character item specific, which the draft is told to fill with the
    same name -- unless it reads as a description ("Purple Bear")."""
    for spec in getattr(listing, "item_specifics", None) or ():
        if str(getattr(spec, "name", "")).strip().lower() != "character":
            continue
        name = _clean(str(getattr(spec, "value", "") or ""))
        if name and not _is_species(name.split()[-1]):
            return name
    return ""


def _from_the_animal(title: str) -> str:
    """The name in "Princess the Bear", the way collectors write it: the one
    or two words right before "the <animal>", stopping at anything that is
    not a name ("Ty Beanie Baby Princess the Bear" -> "Princess")."""
    words = (title or "").split()
    for i, word in enumerate(words):
        if word.lower() != "the" or i == 0 or i + 1 >= len(words) \
                or not _is_species(words[i + 1]):
            continue
        name: list[str] = []
        for prior in reversed(words[max(0, i - 2):i]):
            bare = _bare(prior)
            if not bare or bare in _NOISE or _YEAR.match(bare) \
                    or bare in _SPECIES:
                break
            name.insert(0, prior)
        found = _clean(" ".join(name))
        if found:
            return found
    return ""


def name_of(listing, title: Optional[str] = None) -> str:
    """This Beanie Baby's name, from the best evidence there is, or ""."""
    title = getattr(listing, "title", "") if title is None else title
    return (_from_house_title(title) or _from_character(listing)
            or _from_the_animal(title))


def _rows(listing, fact: str) -> list:
    """The listing's answered item specifics that hold `fact`, the best-named
    one first."""
    rows = [(str(getattr(s, "name", "") or "").strip().lower(), s)
            for s in getattr(listing, "item_specifics", None) or ()
            if str(getattr(s, "value", "") or "").strip()]
    return [s for alias in _ALIASES[fact] for name, s in rows if name == alias]


def _style(value: str) -> str:
    """A Ty style number out of a specific's value, or ""."""
    match = _STYLE.match((value or "").strip())
    return match.group(1) if match and not _YEAR.match(match.group(1)) else ""


def _style_from_barcode(listing) -> str:
    """The style number inside Ty's own barcode. A UPC only reaches the listing
    once its check digit agrees (services/barcodes), so this is the one reading
    of the number that cannot be a misread."""
    for spec in getattr(listing, "item_specifics", None) or ():
        if str(getattr(spec, "name", "")).strip().lower() not in ("upc", "ean",
                                                                  "gtin"):
            continue
        match = _TY_UPC.match(re.sub(r"\D", "", str(getattr(spec, "value", ""))))
        if match:
            return _style(match.group(1).lstrip("0"))
    return ""


def _ordinal(n: int) -> str:
    if 11 <= n % 100 <= 13:
        return f"{n}th"
    return f"{n}{ {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th') }"


def _generation(value: str) -> str:
    """"4th" out of "4th Generation", "Gen 4" or "fourth". "" for anything that
    is not ONE generation: "4th or 5th" is a question, not an answer."""
    text = (value or "").lower()
    found = {int(n) for n in _GENERATION.findall(text)}
    found |= {i for i, word in enumerate(_ORDINAL_WORDS, 1)
              if re.search(rf"\b{word}\b", text)}
    if len(found) != 1:
        return ""
    n = found.pop()
    return _ordinal(n) if 1 <= n <= _LAST_GENERATION else ""


def _released(value: str) -> str:
    years = {y for y in _RELEASED.findall(value or "") if int(y) >= _FIRST_YEAR}
    return years.pop() if len(years) == 1 else ""


_READ = {STYLE: _style, HANG: _generation, TUSH: _generation, YEAR: _released}


def _facts_in_title(title: str) -> dict:
    """The facts a title in the house format already states."""
    match = _HOUSE.match(title or "")
    if not match:
        return {}
    tail = title[match.end():]
    out = {YEAR: _released(tail)}
    for fact, pattern in _IN_TITLE.items():
        hit = pattern.search(tail)
        out[fact] = _READ[fact](hit.group(1)) if hit else ""
    return out


def facts_of(listing, title: Optional[str] = None) -> dict:
    """What is known of the four facts, {name: value}, unknown ones left out.

    The item specifics first, since that is where the seller reads and corrects
    them; then whatever the title already said, so rebuilding a title never
    drops a fact out of it. The barcode outranks a style number the AI wrote
    and yields to one the seller typed (a specific with no confidence on it is
    the seller's -- models.ItemSpecific).
    """
    titles = [t for t in (title, getattr(listing, "title", "")) if t]
    out: dict[str, str] = {}
    for fact in FACTS:
        rows = _rows(listing, fact)
        value = ""
        if fact == STYLE:
            typed = [s for s in rows
                     if not str(getattr(s, "confidence", "x") or "").strip()]
            value = next(filter(None, (_style(s.value) for s in typed)), "") \
                or _style_from_barcode(listing)
        value = value or next(filter(None, (_READ[fact](str(s.value))
                                            for s in rows)), "")
        value = value or next(filter(None, (_facts_in_title(t).get(fact)
                                            for t in titles)), "")
        if value:
            out[fact] = value
    return out


def _compose(name: str, facts: dict) -> str:
    """The house title. A long name costs the word "Tag" first, and only then
    whole facts, from the back: a fact is stated in full or not at all."""
    for tag in (" Tag", ""):
        parts = [f"{name} {SUFFIX}"]
        if facts.get(STYLE):
            parts.append(facts[STYLE])
        if facts.get(HANG):
            parts.append(f"{facts[HANG]} Gen Hang{tag}")
        if facts.get(TUSH):
            parts.append(f"{facts[TUSH]} Gen Tush{tag}")
        if facts.get(YEAR):
            parts.append(facts[YEAR])
        if len(" ".join(parts)) <= TITLE_MAX:
            break
    while len(parts) > 1 and len(" ".join(parts)) > TITLE_MAX:
        parts.pop()
    return " ".join(parts)


def house_title(listing, title: Optional[str] = None) -> Optional[str]:
    """The title this draft carries in the house format, or None when it is
    not a Beanie Baby or its name cannot be found. `title` is a proposed
    title to judge in place of the draft's own (a research suggestion, a
    fresh copy) -- the rest of the draft still says what the item is."""
    if not is_beanie_baby(listing, title):
        return None
    name = name_of(listing, title)
    return _compose(name, facts_of(listing, title)) if name else None


def retitle(listing) -> bool:
    """Put a Beanie Baby draft's title in the house format, in place.

    Returns whether the title changed. A Beanie Baby whose name cannot be
    found keeps its title and gets a note saying what the format wants,
    once; anything that is not a Beanie Baby is not touched at all.
    """
    if not is_beanie_baby(listing):
        return False
    wanted = house_title(listing)
    if wanted is None:
        _note(listing, NOTE)
        return False
    if wanted == (listing.title or ""):
        return False
    listing.title = wanted
    return True


def _note(listing, note: str) -> None:
    missing = list(getattr(listing, "missing_info", None) or [])
    if note not in missing:
        listing.missing_info = [*missing, note]


def finish(listing) -> bool:
    """`retitle`, at the END of drafting: the barcode, the tag close-ups and
    the specifics have all been read by now, so the title takes what they
    found, and a fact still unknown is named for the seller to fill in.

    One note per fact and in the specific's own words, because that is what
    lets main._drop_answered_missing_info take it off again once it is filled.
    """
    changed = retitle(listing)
    if house_title(listing) is None:
        return changed
    known = facts_of(listing)
    # A specific that is there but is no generation ("No hang tag") is an
    # answer, and asking again would be asking the seller to repeat it.
    answered = {str(getattr(s, "name", "") or "").strip().lower()
                for s in getattr(listing, "item_specifics", None) or ()
                if str(getattr(s, "value", "") or "").strip()}
    for fact in FACTS:
        if fact in known or fact.lower() in answered:
            continue
        if any(fact.lower() in str(m).lower()
               for m in getattr(listing, "missing_info", None) or ()):
            continue
        _note(listing, f"{fact} — we couldn't tell from the photos, so it "
                       f"isn't in the title. Add it if you know it.")
    return changed


def with_title_aspects(listing, aspects: list) -> list:
    """eBay's aspects for the category, plus the four this title is finished
    with, when the listing is a Beanie Baby. Any other listing gets the list
    it came with."""
    if not is_beanie_baby(listing):
        return aspects
    have = {str(a.get("name") or "").strip().lower() for a in aspects}
    return [*aspects, *(dict(a) for a in _ASPECTS
                        if a["name"].lower() not in have)]


def search_words(query: str) -> str:
    """A search query with this format's facts taken back out of it.

    The title is also what the app searches eBay with, for comparable prices
    and for a category, and those searches want every word matched: nothing on
    eBay is titled "4300 5th Gen Hang Tag 5th Gen Tush Tag" but this seller's
    own listings. "Princess Beanie Baby Ty" is the question worth asking.
    """
    return _FACTS_IN_A_QUERY.sub(r"\1", query or "")
