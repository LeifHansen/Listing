"""Whether an item is a trading card -- and, when it is, which road it takes.

Two questions, answered from the same words:

  * `matches` is the expert's score, the one the registry routes rules on and
    the one services/cards/service gates the card pass behind. The
    pass spends a vision call and may spend a PSA lookup, so the gate is what
    keeps a coffee mug from ever reaching either.

  * `route` sorts a card into the seven roads the card pass knows:

        A  "psa_slab"       a card in a PSA slab -- the cert lookup applies
        B  "graded_slab"    a card in another grader's slab -- transcribed
        C  "raw_sports"     a single ungraded sports card
        D  "raw_tcg"        a single ungraded Pokemon / Magic / ... card
        E  "raw_other"      any other single collectible card (non-sport)
        F  "sealed_or_lot"  a lot of cards, a sealed pack, box or set
        G  "not_card"       everything else -- no card API is ever called

The hard part is what is NOT a card. Three of the words that mean "graded
trading card" mean something else just as often: CGC grades comic books, PCGS
and NGC grade coins, PSA/DNA authenticates autographs on anything, and a
"slab" is also a piece of stone. So a grader's name only counts with a card
word beside it, and a comic or a coin word takes the item out entirely.

Nothing here imports anything: see experts/base.
"""
from __future__ import annotations

import re

from ..base import CERTAIN, LIKELY, NO_MATCH, WEAK, Subject

name = "cards"

# eBay's single-card leaf categories (EBAY_US). These are the three the
# condition-descriptor tests already pin; a category id from another site
# simply never matches, and the words below carry the decision instead.
SINGLE_CARD_CATEGORIES = {
    "261328": "sports",       # Sports Trading Cards > Trading Card Singles
    "183454": "tcg",          # CCG Individual Cards
    "183050": "non_sport",    # Non-Sport Trading Card Singles
}

# Phrases that settle it on their own.
CERTAIN_WORDS = (
    "trading card", "sports card", "baseball card", "basketball card",
    "football card", "hockey card", "soccer card", "rookie card",
    "pokemon card", "pokémon card", "pokemon tcg", "pokémon tcg",
    "magic the gathering", "magic: the gathering", "yu-gi-oh", "yugioh",
    "one piece card game", "one piece tcg", "disney lorcana", "lorcana",
    "dragon ball super card", "graded card", "card slab",
    "garbage pail kids", "tcg card", "ccg card", "booster pack",
    "booster box", "elite trainer box", "hobby box", "blaster box",
)

# The companies whose name on an item very nearly makes it a card. Not
# certain alone: Panini also makes sticker albums, Topps also makes candy, and
# a Pokemon plush is not a card.
MAKERS = (
    "topps", "panini", "upper deck", "fleer", "donruss", "bowman",
    "o-pee-chee", "skybox", "pokemon", "pokémon", "wizards of the coast",
    "konami", "mtg", "tcg", "ccg", "futera",
)
# Product lines. Ordinary words ("select", "chrome", "score", "leaf") that
# count only beside a card word, a grade or a card number -- a chrome kettle
# is not a Bowman Chrome refractor.
LINES = (
    "prizm", "select", "optic", "mosaic", "chrome", "score", "leaf",
    "pacific", "playoff", "stadium club", "finest", "heritage",
    "allen & ginter", "national treasures", "flawless", "immaculate",
    "contenders", "absolute",
)
FEATURE_WORDS = ("rookie", " rc ", "refractor", "parallel", "holo",
                 "reverse holo", "1st edition", "first edition", "insert",
                 "short print", "serial numbered", "autograph", "auto ",
                 "patch", "jersey card")

# A grader's name with a grade next to it: "PSA 10", "BGS 9.5", "CGC 8.5",
# "SGC 96" (SGC's old 100-point scale), "PSA Authentic".
_GRADE_RE = re.compile(
    r"\b(psa|bgs|beckett|bvg|cgc|csg|sgc|tag|hga|isa|gma|ksa)\s*[- ]?\s*"
    r"(10|[1-9](?:\.5)?|[1-9]\d|authentic|auth|gem mint|gem mt|mint|pristine)"
    # Card grades come in halves. A tenth ("CGC 9.8") is a comic book's
    # scale, and a comic is not a card.
    r"(?![.\d])")
# The bare word, which counts only beside something else. Whole words, so
# "cardigan" and "cardboard" are not cards; the phrases that use it for
# something that is not a card are in _NOT_A_CARD below.
_CARD_WORD = re.compile(r"\bcards?\b")
# A card number as titles and labels write it.
_NUMBER_RE = re.compile(r"(?:#\s?[a-z]{0,4}-?\d{1,4}\b|\b\d{1,3}/\d{2,3}\b)")

# Words that take an item OUT of this vertical even with a grade beside them.
# Whole words only: "coin" must not fire on "coincidence", nor "comic" on a
# card from a comics-themed set that the words below already rescue.
_NOT_A_CARD = re.compile(
    r"\b(comic|comics|graphic novel|magazine|coins?|pcgs|ngc|bullion|"
    r"banknote|ticket stub|video game|funko|action figure|figurine|"
    r"vinyl record|lp record|sticker album|countertop|granite|marble slab|"
    r"card table|greeting card|gift card|playing cards|tarot|sd card|"
    r"memory card|graphics card|business card|credit card|card holder|"
    r"card reader)\b")
# ...unless the words say "card" in a way only a card says it.
_RESCUE = ("trading card", "rookie card", "pokemon card", "pokémon card",
           "sports card", "tcg card", "baseball card", "basketball card",
           "football card", "hockey card")

_SPORT_WORDS = ("baseball", "basketball", "football", "hockey", "soccer",
                "nfl", "nba", "mlb", "nhl", "mls", "ufc", "mma", "boxing",
                "wrestling", "wwe", "aew", "nascar", "formula 1", " f1 ",
                "racing", "golf", "tennis", "olympic", "premier league",
                "fifa")
_TCG_WORDS = ("pokemon", "pokémon", "magic the gathering",
              "magic: the gathering", "mtg", "yu-gi-oh", "yugioh",
              "one piece", "lorcana", "dragon ball", "digimon",
              "flesh and blood", "weiss schwarz", "star wars unlimited",
              "metazoo", "tcg", "ccg")
_NON_SPORT_WORDS = ("marvel", "dc comics", "star wars", "garbage pail kids",
                    "star trek", "disney", "harry potter", "wacky packages",
                    "mars attacks", "non-sport", "non sport",
                    "entertainment", "movie card", "tv card")
# A card maker's name beside one of these is card product even with no card
# word in sight: "1990-91 Fleer Basketball Complete Set" is 198 cards.
_SET_WORDS = ("complete set", "factory set", "team set", "card set",
              "starter deck", "sealed pack", "wax pack", "wax box", "hobby box",
              "blaster box", "retail box", "fat pack", "rack pack", "cello pack",
              "hanger box", "mega box", "jumbo box")
# A lot or sealed product. "sealed" on its own is NOT here: every slab is
# "sealed in a PSA holder".
_LOT_WORDS = ("lot of", " lot ", "card lot", "bundle", "collection of",
              "complete set", "factory set", "team set", "binder of",
              "factory sealed", "sealed pack", "sealed box", "sealed booster",
              "booster pack", "booster box", "hobby box", "blaster box",
              "retail box", "elite trainer box", " etb ", "case of",
              "unopened", "starter deck", "box set")


def _text(listing, observations: str) -> str:
    subject = Subject.of(listing, observations)
    category = (subject.category_suggestion or "").lower()
    return f" {subject.text()} {category} "


def category_is_cards(listing) -> str:
    """The card category the draft is filed in -- "sports", "tcg",
    "non_sport", "other" -- or "" when eBay's own category does not say."""
    cid = str(getattr(listing, "category_id", "") or "").strip()
    if cid in SINGLE_CARD_CATEGORIES:
        return SINGLE_CARD_CATEGORIES[cid]
    path = str(getattr(listing, "category_suggestion", "") or "").lower()
    if "ccg" in path or "collectible card game" in path:
        return "tcg"
    if "non-sport" in path and "card" in path:
        return "non_sport"
    if "sports trading card" in path or ("sports mem" in path and "card" in path):
        return "sports"
    if "trading card" in path:
        return "other"
    return ""


def _not_a_card(text: str) -> bool:
    """A comic, a coin, a countertop: words that outrank a grade."""
    return bool(_NOT_A_CARD.search(text)) and not any(w in text for w in _RESCUE)


def _has(text: str, words) -> bool:
    return any(f" {w} " in text or f" {w}," in text or f" {w}." in text
               for w in words)


def matches(listing, observations: str = "") -> float:
    """How sure the words are that this item is a trading card."""
    subject = Subject.of(listing, observations)
    if "card" in subject.flags:
        return CERTAIN
    if category_is_cards(listing):
        return CERTAIN
    text = _text(listing, observations)
    if _not_a_card(text):
        return NO_MATCH
    if any(w in text for w in CERTAIN_WORDS):
        return CERTAIN
    graded = bool(_GRADE_RE.search(text))
    carded = bool(_CARD_WORD.search(text))
    maker = _has(text, MAKERS)
    line = _has(text, LINES)
    numbered = bool(_NUMBER_RE.search(text))
    feature = any(w in text for w in FEATURE_WORDS)
    if graded and (carded or maker or line):
        return CERTAIN
    if maker and (carded or numbered or line or any(w in text for w in _SET_WORDS)):
        return LIKELY
    if graded:
        # "PSA 9" with nothing else: very likely a card, but autographs and
        # tickets are slabbed too -- the card pass looks and decides.
        return LIKELY
    if carded and (feature or numbered or line):
        return LIKELY
    if maker or (carded and feature):
        return WEAK
    return NO_MATCH


def _grader_in(text: str) -> str:
    m = _GRADE_RE.search(text)
    if not m:
        return ""
    return {"beckett": "BGS", "bvg": "BGS"}.get(m.group(1), m.group(1).upper())


def guess_category(listing, observations: str = "") -> str:
    """"sports", "tcg" or "non_sport" from the words; "" when nothing says."""
    filed = category_is_cards(listing)
    if filed in ("sports", "tcg", "non_sport"):
        return filed
    text = _text(listing, observations)
    if any(w in text for w in _TCG_WORDS):
        return "tcg"
    if any(w in text for w in _SPORT_WORDS):
        return "sports"
    if any(w in text for w in _NON_SPORT_WORDS):
        return "non_sport"
    if _has(text, ("topps", "panini", "upper deck", "fleer", "donruss",
                   "bowman", "o-pee-chee")):
        return "sports"
    return ""


def route(listing, observations: str = "", read: dict | None = None) -> str:
    """Which of the seven roads (see the module docstring) this item takes.

    `read` is the card pass's own answer (services/cards/service),
    which outranks every word here: it looked at the label. Without one, the
    draft's words decide -- conservatively, so an item this cannot place is
    "not_card" and no card API is ever asked about it.
    """
    if read:
        kind = str(read.get("kind") or "").strip().lower()
        category = str(read.get("category") or "").strip().lower()
        if kind == "not_card":
            return "not_card"
        if kind in ("lot", "sealed"):
            return "sealed_or_lot"
        if kind == "graded":
            grader = str(read.get("grader") or "").strip().upper()
            return "psa_slab" if grader == "PSA" else "graded_slab"
        if kind == "raw":
            return {"sports": "raw_sports", "tcg": "raw_tcg"}.get(
                category or guess_category(listing, observations), "raw_other")
    if matches(listing, observations) < LIKELY:
        return "not_card"
    text = _text(listing, observations)
    if any(w in text for w in _LOT_WORDS):
        return "sealed_or_lot"
    grader = _grader_in(text)
    if grader:
        return "psa_slab" if grader == "PSA" else "graded_slab"
    return {"sports": "raw_sports", "tcg": "raw_tcg"}.get(
        guess_category(listing, observations), "raw_other")
