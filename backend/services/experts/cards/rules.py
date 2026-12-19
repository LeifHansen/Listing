"""What a pass needs to know about trading cards, as prompt text.

Two kinds of text live here, and the split is the point:

  * the STAGE rules (CARD_IDENTIFY_RULE and its siblings) reach every prompt
    the registry assembles while routing is off -- which is the default, so a
    coffee mug pays for them too. They are kept short on purpose: what a
    first pass must not get wrong about a card (the card number copied
    exactly, a cert number never mistaken for a barcode, no grade on a raw
    card, no rare variant claimed from hope) and nothing else.

  * CARD_READ_PROMPT is the card expert's own pass (claude_ai.read_card,
    called from services/cards/service), run only for items the router
    already believes are cards. It can afford to be thorough because a mug never sees it.

Nothing here imports anything: see experts/base. The light CI job asserts on
these strings without the SDK installed.
"""
from __future__ import annotations

# --- the stage rules ----------------------------------------------------------

CARD_IDENTIFY_RULE = """
- TRADING CARDS (sports, Pokemon and other card games, non-sport) — only when
  the item IS one: a single card, a graded card sealed in a grading company's
  plastic slab, a lot of cards, or sealed product.
  * Say which it is. A LOT of several cards, or SEALED product (pack, box,
    tin, complete set), is never titled as a single card.
  * COPY THE CARD NUMBER EXACTLY as printed — letters, prefixes, leading zeros
    and fractions included ("#57", "4/102", "TG05/TG30", "RC-12", "OP01-001",
    "SV-P 049"). Three other numbers are NOT the card number: a stamped print
    run such as "12/99" is a SERIAL number; the number on a slab's label is
    the grader's CERTIFICATION number; a retail barcode is neither.
  * On a SLAB, copy the label: year, brand/set, player or character, card
    number, variety, the grade as written ("GEM MT 10", "MINT 9", "NM-MT 8",
    "AUTHENTIC") and the certification number digit for digit. Report the
    cert number in "identifiers" as {"type": "other", "source": "cert number
    on the <grader> label"} — it is never a UPC, EAN or ISBN.
  * A RAW card gets no grade. Never write "PSA 10", "Gem Mint" or any number
    grade for a card that is not in a grader's slab; describe the corners,
    edges, surface and centering you can actually see.
  * Never claim rookie, first edition, autograph, patch/memorabilia, serial
    numbering, a parallel/refractor/holo variant, a promo or an error unless
    it is printed or plainly visible. When a common card and a valuable
    lookalike are both possible, say which detail settles it in
    missing_info instead of choosing the valuable one.
  * Title order — sports: year, set, player, card number, variant, grade
    ("1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT"); Pokemon and other
    card games: character, card number, set, variant, grade ("Charizard
    4/102 Base Set Holo PSA 8").
"""

# The box locator. Its kinds are listing_prompt's tag kinds; "label",
# "barcode", "edition" and "signature" already mean what a card needs.
CARD_TAG_SCAN_RULE = """
- TRADING CARDS: on a graded card, box the slab's LABEL (kind "label") and
  its barcode or QR code ("barcode") — the certification number printed there
  is the most valuable digits on the item. On a raw card, box the card number
  and set line ("label"; often at the bottom of the front or on the back), a
  stamped print-run number such as "12/99" ("edition") and an autograph
  ("signature").
"""

CARD_TRANSCRIBE_LINES = (
    "For a TRADING CARD, add one line per marker you can read, exactly as "
    "printed: 'GRADER: <PSA, BGS, CGC, SGC, ...>', 'GRADE: <as written, e.g. "
    "GEM MT 10>', 'CERT: <the certification number, digit by digit>', "
    "'CARD NUMBER: <exactly as printed>', 'SERIAL: <print run, e.g. 12/99>', "
    "'SET: <as printed>'. A marker you looked for and could not read is a "
    "line too ('CERT: glare over the last two digits').\n\n"
)

CARD_TRANSCRIBE_RULES = """
- TRADING CARD LABELS: a grading label's certification number is copied digit
  for digit and is never a barcode, UPC or card number. A card number keeps
  its letters, prefix, leading zeros and fraction exactly as printed.
"""

CARD_ASPECTS_RULE = """
- TRADING CARDS: use only aspect names this category offers. Typical ones:
  Sport, Player/Athlete, Team, League, Season, Year Manufactured,
  Manufacturer, Set, Card Number, Parallel/Variety, Features, Autographed,
  Language, Game, Character, Card Name, Rarity, Finish. Card Number exactly
  as printed. Features only for what is printed or visible (Rookie, Serial
  Numbered, Insert, Short Print, Patch, Refractor, 1st Edition). Never put a
  grade on a raw card, and never a certification number in a barcode field.
"""

# --- cards in a pile ---------------------------------------------------------
#
# A card is shot front then back, and every card back in a set looks alike --
# so the general grouping rule, which joins photos that look like the same
# thing, joins the BACKS of different cards and splits each card from its own
# back. The other mistake is the expensive one: two slabs of the same card are
# two items with two certification numbers, however identical the artwork.
CARD_GROUPING_RULE = """
- TRADING CARDS ARE SHOT FRONT AND BACK, ONE CARD AT A TIME, AND BOTH SHOTS ARE
  ONE ITEM. A card's back usually looks like every other card back in the
  same set, so pair a back with the front shot just before it (or just after
  it), not with the back it most resembles. A close-up of a slab's label
  belongs with that slab.
  * EVERY SLAB IS ITS OWN ITEM. Two graded cards with different certification
    numbers are two items even when the card, the grade and the artwork are
    identical. The same goes for two serial-numbered cards ("12/99" and
    "47/99").
  * Several RAW copies of the same card shot separately are separate items
    here; the seller can list them together later.
  * Several cards photographed together as a LOT, or a sealed pack or box,
    are one item.
"""

# --- the card pass -----------------------------------------------------------

# The dedicated read, for items the router already scored as cards. Whole
# photos first, then zoomed crops of the label and number band (see
# services/experts/cards/imaging), then this text.
CARD_READ_PROMPT = """
You are a trading card specialist reading a seller's own photos of ONE item
being listed for sale. Read exactly what is printed and visible. A wrong
identification is expensive in both directions, so report what you can see,
say how sure you are, and name what would settle any doubt.

1. WHAT IT IS. "kind" is one of:
   "graded" — a single card sealed in a grading company's slab;
   "raw" — a single card, not graded (in a sleeve, top loader or loose);
   "lot" — several distinct cards sold together;
   "sealed" — an unopened pack, box, tin, case or complete factory set;
   "not_card" — anything else (a comic, a coin, a sticker album, a toy).
   "category" is "sports", "tcg" (Pokemon, Magic: The Gathering, Yu-Gi-Oh!,
   One Piece, Lorcana, Dragon Ball and other card games) or "non_sport"
   (entertainment, Marvel/DC, Star Wars, Garbage Pail Kids, vintage
   non-sport).

2. THE SLAB LABEL, when graded. "grader" as the label names it (PSA, BGS,
   CGC, SGC, TAG, HGA, ISA, ...). "grade" is the number or word as written
   ("10", "9.5", "8", "Authentic"); "grade_label" the words beside it
   ("GEM MT", "MINT", "NM-MT"); "qualifiers" any qualifier codes such as
   "OC", "ST", "MK", "MC", "PD", "OF". "cert_number" is the certification
   number, transcribed one digit at a time from the label (it is also under
   the barcode or beside the QR code). If any digit is unreadable, give the
   digits you can read with "?" in place of the rest — never guess a digit.
   Copy every other line of the label into "label_text".

3. THE CARD ITSELF, front and back, for graded and raw alike:
   "subject" — the player, character or card name as printed;
   "year" — the year or season as printed ("1986", "2023-24");
   "manufacturer" (Topps, Panini, Upper Deck, Fleer, Donruss, Bowman, The
   Pokemon Company, Wizards of the Coast, Konami, Bandai, ...), "set" and
   "subset" (an insert set's name);
   "card_number" — EXACTLY as printed with its letters, prefix, leading zeros
   and fraction ("57", "4/102", "TG05/TG30", "RC-12", "OP01-001");
   "serial_number" — a stamped print-run number such as "12/99", only when
   printed or stamped on the card (never the card number);
   "sport", "team", "league", "game", "language" (the language printed on
   the card), "rarity" (the printed rarity symbol or word, for card games);
   "parallel" — the variant or parallel as printed or plainly visible
   (Holo, Reverse Holo, Refractor, Prizm Silver, Gold /50, ...), "" for the
   base card;
   booleans "rookie", "first_edition", "autograph", "memorabilia", "promo",
   "insert" — true ONLY when printed, stamped or plainly visible (an RC logo,
   a 1st Edition stamp, an on-card or sticker autograph, a jersey or patch
   window, a promo stamp). When it might be true but you cannot confirm it,
   leave it false and say what would settle it in "missing".

4. IDENTITY AND LOOKALIKES. "candidates": up to 3 exact printings this
   could be, most likely first, each {"title", "year", "set", "card_number",
   "parallel", "confidence": "high|medium|low", "distinguishing": the detail
   that tells it apart from the next}. When a base card and a parallel,
   an original and a reprint, or two sets with the same artwork are both
   possible, list both and say which detail decides it. Never pick the more
   valuable variant because it is more valuable.

5. CONDITION, for a RAW card only: "condition_notes" — the corners, edges,
   surface and centering you can actually see, front and back. "raw_condition"
   — the conservative bucket the photos support: "Near Mint or Better",
   "Excellent", "Very Good" or "Poor". When the back is not shown, or glare
   hides the surface, choose the lower bucket and say why. Never give a raw
   card a number grade.

6. PHOTOS. "photos" — one entry per photo, in order: {"photo": n, "shows":
   "front|back|label|detail|other"}. "photo_issues" — what stops a confident
   read: "glare", "blur", "cropped", "too_far", "back_missing",
   "label_unreadable". "observations" — a few short lines of what you read.

Return ONLY a JSON object, no markdown fences:
{"kind": "", "category": "", "grader": "", "grade": "", "grade_label": "",
 "qualifiers": [], "cert_number": "", "label_text": "", "subject": "",
 "year": "", "manufacturer": "", "set": "", "subset": "", "card_number": "",
 "serial_number": "", "sport": "", "team": "", "league": "", "game": "",
 "language": "", "rarity": "", "parallel": "", "rookie": false,
 "first_edition": false, "autograph": false, "memorabilia": false,
 "promo": false, "insert": false, "candidates": [], "condition_notes": "",
 "raw_condition": "", "photos": [], "photo_issues": [], "observations": [],
 "missing": [], "confidence": "high|medium|low"}
"""
