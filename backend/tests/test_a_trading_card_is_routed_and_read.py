"""A trading card is recognised from its words and sorted onto the right road;
everything that is not a card is left exactly where it was.

The card pass spends a vision call and may spend a PSA lookup, so the gate in
front of it (experts/cards/match.matches, through services/cards/service.wanted)
is the line that keeps a coffee mug from reaching either. Pinned here:

  * the seven roads -- PSA slab, other grader's slab, raw sports, raw TCG,
    other collectible card, sealed product or lot, not a card -- from the
    draft's own words, and from the card read when there is one;
  * the near misses that share a card's words (a CGC comic, a PCGS coin, a
    Pokemon plush, a Panini sticker album, a gift card, a chrome kettle) never
    get the card pass;
  * the numbers on a card are kept as printed: a card number keeps its
    letters, prefix, leading zeros and fraction; a serial number is a serial
    number only when the reader said so; a cert number is never a UPC;
  * a slab's QR code is parsed for its certificate number and never fetched,
    whatever URL somebody printed on it.

Pure where it can be: the expert package imports nothing (experts/base), so
most of this runs with the light test dependencies.
"""
from __future__ import annotations

import pytest

from backend.services.experts.base import CERTAIN, LIKELY, NO_MATCH, Subject
from backend.services.experts.cards import match
from backend.services.experts.cards import recognition as rec


class Draft:
    """Just enough of a Listing for the scorer: the fields Subject.of reads."""

    def __init__(self, title: str = "", category_suggestion: str = "",
                 category_id: str = "", item_specifics=()):
        self.title = title
        self.category_suggestion = category_suggestion
        self.category_id = category_id
        self.item_specifics = list(item_specifics)


# --- the gate -----------------------------------------------------------------

@pytest.mark.parametrize("title", [
    "1986 Fleer Michael Jordan #57 Rookie Card PSA 9 MINT",
    "2018 Panini Prizm Luka Doncic #280 Silver Prizm RC",
    "Charizard 4/102 Base Set Holo Pokemon Card",
    "Black Lotus Alpha Magic the Gathering",
    "Blue-Eyes White Dragon LOB-001 1st Edition Yu-Gi-Oh",
    "Monkey D. Luffy OP01-024 One Piece Card Game",
    "Elsa Spirit of Winter Disney Lorcana Enchanted",
    "Garbage Pail Kids Adam Bomb 1A 1985 Topps",
    "2003 Topps Chrome LeBron James #111 Refractor BGS 9.5",
    "Conor McGregor 2014 Topps UFC Champions #50 SGC 96",
])
def test_cards_are_recognised_from_their_words(title):
    assert match.matches(Draft(title)) >= LIKELY


@pytest.mark.parametrize("title", [
    "Levi's 501 Original Fit Jeans 32x30 Blue",
    "Amazing Spider-Man #300 CGC 9.8 White Pages",          # a comic
    "1921 Morgan Silver Dollar PCGS MS64",                  # a coin
    "Pokemon Pikachu Plush Toy 12 inch",                    # a plush
    "Panini FIFA World Cup 2022 Sticker Album Empty",       # a sticker album
    "Hallmark Birthday Greeting Card with Envelope",
    "Starbucks Gift Card $25",
    "Bicycle Standard Playing Cards Red Deck",
    "SanDisk 128GB SD Card Extreme",
    "KitchenAid Chrome Electric Kettle 1.7L",               # "chrome", "select"
    "Vintage Cardigan Sweater Wool",                        # "card" inside a word
    "Marble Slab Cutting Board",
])
def test_things_that_share_a_cards_words_are_not_cards(title):
    assert match.matches(Draft(title)) < LIKELY
    assert match.route(Draft(title)) == "not_card"


def test_ebays_own_card_category_settles_it():
    assert match.matches(Draft("Lot item", category_id="261328")) == CERTAIN
    assert match.matches(Draft("x", category_suggestion=
                               "Toys & Hobbies > Collectible Card Games > CCG Individual Cards")) \
        == CERTAIN


def test_a_photo_flag_settles_it_before_there_is_a_title():
    assert match.matches(Subject.hint(flags={"card"})) == CERTAIN
    assert match.matches(Subject.hint("two jackets")) == NO_MATCH


# --- the seven roads -------------------------------------------------------------

@pytest.mark.parametrize("title,road", [
    ("1986 Fleer Michael Jordan #57 PSA 9 MINT", "psa_slab"),
    ("Charizard 4/102 Base Set Holo Pokemon PSA 8", "psa_slab"),
    ("2003 Topps Chrome LeBron James #111 Refractor BGS 9.5", "graded_slab"),
    ("Pikachu Illustrator Pokemon card CGC 9.5", "graded_slab"),
    ("1952 Topps Mickey Mantle #311 baseball card SGC 3", "graded_slab"),
    ("2018 Panini Prizm Luka Doncic #280 Rookie Card", "raw_sports"),
    ("Charizard 4/102 Base Set Holo Pokemon Card", "raw_tcg"),
    ("Black Lotus Alpha Magic the Gathering card", "raw_tcg"),
    ("1985 Garbage Pail Kids Adam Bomb trading card", "raw_other"),
    ("Lot of 50 Pokemon cards bulk commons", "sealed_or_lot"),
    ("Pokemon Scarlet Violet Booster Box factory sealed", "sealed_or_lot"),
    ("2023 Topps Series 1 Hobby Box", "sealed_or_lot"),
    ("1990 Fleer Basketball Complete Set 1-198", "sealed_or_lot"),
    ("Levi's 501 jeans", "not_card"),
])
def test_each_card_takes_its_own_road(title, road):
    assert match.route(Draft(title)) == road


def test_the_card_read_outranks_the_words():
    """The read looked at the label: a title that says "PSA 9" on a card the
    read found in a BGS slab goes the BGS road, and a "card" the read found
    to be a sealed pack is a sealed pack."""
    draft = Draft("Michael Jordan card PSA 9")
    assert match.route(draft, read={"kind": "graded", "grader": "BGS"}) == "graded_slab"
    assert match.route(draft, read={"kind": "graded", "grader": "PSA"}) == "psa_slab"
    assert match.route(draft, read={"kind": "sealed"}) == "sealed_or_lot"
    assert match.route(draft, read={"kind": "not_card"}) == "not_card"
    assert match.route(Draft("card"), read={"kind": "raw", "category": "tcg"}) == "raw_tcg"
    assert match.route(Draft("Topps card"), read={"kind": "raw"}) == "raw_sports"


@pytest.mark.parametrize("title,category", [
    ("Ken Griffey Jr 1989 Upper Deck baseball card", "sports"),
    ("Tom Brady Bowman football rookie card", "sports"),
    ("Dale Earnhardt racing card", "sports"),
    ("Stone Cold Steve Austin WWE trading card", "sports"),
    ("Charizard pokemon card", "tcg"),
    ("Son Goku Dragon Ball Super Card Game", "tcg"),
    ("Spider-Man 1990 Marvel Universe trading card", "non_sport"),
    ("Darth Vader 1977 Star Wars trading card", "non_sport"),
])
def test_sport_game_and_non_sport_are_told_apart(title, category):
    assert match.guess_category(Draft(title)) == category


# --- the numbers on a card ---------------------------------------------------------

@pytest.mark.parametrize("printed,kept", [
    ("#57", "57"),
    ("No. 057", "057"),                 # leading zeros stay
    ("4/102", "4/102"),                 # the fraction stays
    ("004/102", "004/102"),
    ("TG05/TG30", "TG05/TG30"),         # letters stay
    ("OP01-001", "OP01-001"),           # prefixes stay
    ("SV-P 049", "SV-P 049"),
    ("LOB-EN001", "LOB-EN001"),
    ("RC-12", "RC-12"),
    ("57a", "57a"),
])
def test_a_card_number_is_kept_exactly_as_printed(printed, kept):
    assert rec.card_number(printed) == kept


def test_two_readings_of_one_number_agree_and_different_numbers_do_not():
    assert rec.same_card_number("004/102", "4")          # PSA writes "4"
    assert rec.same_card_number("#57", "57")
    assert not rec.same_card_number("57", "57a")
    assert not rec.same_card_number("TG05/TG30", "TG06/TG30")
    assert not rec.same_card_number("4/102", "4/130")


def test_a_serial_number_is_a_print_run_and_nothing_else():
    assert rec.serial_number("12/99") == "12/99"
    assert rec.serial_number("#012/099") == "012/099"      # as stamped
    assert rec.serial_number("100/99") == ""             # not a print run
    assert rec.serial_number("0/99") == ""
    assert rec.serial_number("Prizm Silver") == ""


def test_one_serial_number_read_two_ways_is_one_physical_card():
    a = {"subject": "Luka Doncic", "year": "2018", "set": "Prizm",
         "card_number": "280", "parallel": "Gold", "serial_number": "05/10"}
    b = dict(a, serial_number="5/10")
    assert rec.same_physical_card(a, b)
    assert not rec.same_physical_card(a, dict(a, serial_number="6/10"))
    assert rec.title(dict(a, category="sports", serial_number="005/010")) \
        .endswith("Gold /10")


@pytest.mark.parametrize("value,grader,cert", [
    ("12345678", "PSA", "12345678"),
    ("Cert #12345678", "PSA", "12345678"),
    ("CERTIFICATION NUMBER: 0012345678", "BGS", "0012345678"),   # zeros stay
    ("1234567?", "PSA", ""),                                     # never guessed
    ("1234", "PSA", ""),                                         # too short
    ("ABC12345", "PSA", ""),
    ("4/102", "PSA", ""),                                        # a card number
])
def test_a_cert_number_is_digits_of_the_right_length_or_nothing(value, grader, cert):
    assert rec.clean_cert(value, grader) == cert


def test_a_cert_number_is_found_in_label_text():
    assert rec.cert_from_text("PSA MINT 9 CERT #12345678", "PSA") == "12345678"
    assert rec.cert_from_text("1986 Fleer #57", "PSA") == ""


# --- a slab's QR code is parsed, never fetched ------------------------------------

@pytest.mark.parametrize("payload,expected", [
    ("https://www.psacard.com/cert/12345678", ("PSA", "12345678")),
    ("psacard.com/cert/12345678/", ("PSA", "12345678")),
    ("https://www.cgccards.com/certlookup/1234567890/", ("CGC", "1234567890")),
    ("12345678", ("", "12345678")),
    # Everything else is ignored -- including look-alike hosts, other paths,
    # internal addresses and anything that is not a grader's cert page.
    ("https://psacard.com.evil.example/cert/12345678", ("", "")),
    ("https://evil.example/?u=https://www.psacard.com/cert/12345678", ("", "")),
    ("http://169.254.169.254/latest/meta-data/", ("", "")),
    ("http://localhost:8080/cert/12345678", ("", "")),
    ("file:///etc/passwd", ("", "")),
    ("javascript:alert(1)", ("", "")),
    ("https://www.psacard.com/cert/12345678 https://evil.example", ("", "")),
    ("9" * 400, ("", "")),
])
def test_a_qr_code_yields_a_cert_number_or_nothing(payload, expected):
    assert rec.cert_from_code(payload) == expected


def test_a_slab_code_is_never_requested(monkeypatch):
    """The decoded codes ride into the card pass as text. Turning one into a
    cert number makes no request of any kind -- not to PSA, not to the URL."""
    pytest.importorskip("pydantic")
    import httpx

    from backend.services.cards import build

    def boom(*a, **k):
        raise AssertionError("a QR payload was requested")
    monkeypatch.setattr(httpx, "get", boom)
    monkeypatch.setattr(httpx, "post", boom)
    monkeypatch.setattr(httpx, "request", boom)
    monkeypatch.setattr(httpx.Client, "send", boom)
    assert build.cert_from_codes(["http://169.254.169.254/", "https://evil.example/x",
                                  "https://www.psacard.com/cert/12345678"]) \
        == ("PSA", "12345678")
    assert build.cert_from_codes(["87654321"], grader="PSA") == ("PSA", "87654321")
    assert build.cert_from_codes(["0012345678"]) == ("", "0012345678")
    # Twelve digits are not a PSA cert, whatever the barcode says.
    assert build.cert_from_codes(["123456789012"], grader="PSA") == ("", "")
    assert build.cert_from_codes(["https://evil.example/cert/12345678"]) == ("", "")


# --- a cert number is never a product code ---------------------------------------

def test_a_cert_number_read_off_a_slab_is_never_a_upc():
    """Eight digits pass EAN-8's check one time in ten. A PSA cert written up
    as a product code would attach somebody else's catalogue page to the
    listing -- so a code from a slab is a plate number, whatever its digits."""
    pytest.importorskip("pydantic")
    from backend.services import barcodes

    # 96385074 is a valid EAN-8: the digits alone would promote it.
    assert barcodes.kind("96385074")
    for source in ("cert number on the PSA label", "PSA slab label barcode",
                   "BGS label", "graded card label", "certification barcode"):
        got = barcodes.from_scan([{"value": "96385074", "type": "other",
                                   "source": source}])
        assert got and not got[0]["verified"], source
    got = barcodes.from_scan([{"value": "96385074", "type": "cert", "source": "label"}])
    assert got and not got[0]["verified"]
    # ...while a real barcode on a booster box is still a product code.
    got = barcodes.from_scan([{"value": "820650850332", "type": "upc",
                               "source": "barcode on the bottom of the box"}])
    assert got and got[0]["verified"] and got[0]["kind"] == "UPC"


# --- grades -------------------------------------------------------------------------

@pytest.mark.parametrize("label,grade,words,quals", [
    ("GEM MT 10", "10", "GEM MT", []),
    ("MINT 9 (OC)", "9", "MINT", ["OC"]),
    ("NM-MT 8.5", "8.5", "NM-MT", []),
    ("BGS 9.5 Gem Mint", "9.5", "GEM MINT", []),
    ("PSA Authentic", "Authentic", "", []),
    ("", "", "", []),
])
def test_a_grade_is_read_off_the_label_and_never_invented(label, grade, words, quals):
    got = rec.parse_grade(label)
    assert got["grade"] == grade
    assert got["label"] == words
    assert got["qualifiers"] == quals


def test_only_psa_is_ever_called_verified():
    assert rec.can_verify("PSA")
    assert rec.can_verify("Professional Sports Authenticator (PSA)")
    for other in ("BGS", "Beckett", "CGC", "SGC", "TAG", "HGA", ""):
        assert not rec.can_verify(other), other


def test_a_raw_card_never_carries_a_grade_in_its_title_or_specifics():
    raw = {"kind": "raw", "category": "tcg", "subject": "Pikachu",
           "card_number": "58/102", "set": "Base Set", "grade": "10",
           "raw_condition": "Near Mint or Better"}
    assert rec.graded_suffix(raw) == ""
    assert rec.title(raw) == "Pikachu 58/102 Base Set"
    names = {n for names, _ in rec.specifics(raw) for n in names}
    assert "Grade" not in names and "Professional Grader" not in names
    assert dict((names[0], v) for names, v in rec.specifics(raw))["Graded"] == "No"


# --- titles ---------------------------------------------------------------------------

def test_a_sports_title_reads_year_set_player_number_variant_grade():
    card = {"category": "sports", "kind": "graded", "subject": "Michael Jordan",
            "year": "1986", "manufacturer": "Fleer", "set": "Fleer",
            "card_number": "57", "rookie": True, "grader": "PSA", "grade": "9"}
    assert rec.title(card) == "1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT"


def test_a_pokemon_title_reads_character_number_set_variant_grade():
    card = {"category": "tcg", "kind": "graded", "subject": "Charizard",
            "year": "1999", "set": "Base Set", "card_number": "4/102",
            "parallel": "Holo", "grader": "PSA", "grade": "8"}
    # The year is the first word to go when space runs short; the grade
    # always ends the title.
    assert rec.title(card) == "Charizard 4/102 Base Set Holo 1999 PSA 8 NM-MT"


def test_a_long_title_drops_the_least_searched_words_never_the_identity():
    card = {"category": "sports", "kind": "graded",
            "subject": "Giannis Antetokounmpo", "year": "2013",
            "manufacturer": "Panini", "set": "Prizm Basketball Silver Prizm Refractor",
            "card_number": "290", "parallel": "Silver Prizm", "rookie": True,
            "autograph": True, "team": "Milwaukee Bucks",
            "grader": "PSA", "grade": "10", "qualifiers": ["OC"]}
    got = rec.title(card)
    assert len(got) <= rec.TITLE_LIMIT
    for must in ("Giannis Antetokounmpo", "#290", "PSA 10"):
        assert must in got, got
    assert "Milwaukee Bucks" not in got


def test_a_foreign_language_or_first_edition_card_says_so():
    card = {"category": "tcg", "kind": "raw", "subject": "Blue-Eyes White Dragon",
            "set": "Legend of Blue Eyes", "card_number": "LOB-001",
            "first_edition": True, "language": "Japanese"}
    got = rec.title(card)
    assert "LOB-001" in got and "1st Edition" in got and "Japanese" in got


# --- the service gate ----------------------------------------------------------------

def test_the_card_pass_is_never_wanted_for_merchandise(monkeypatch):
    pytest.importorskip("pydantic")
    from backend.models import Listing
    from backend.services.cards import service

    monkeypatch.delenv("EXPERT_CARDS", raising=False)
    for title in ("Levi's 501 Jeans", "Pokemon Pikachu Plush Toy",
                  "Amazing Spider-Man #300 CGC 9.8", "Starbucks Gift Card"):
        assert not service.wanted(Listing(title=title)), title
    assert service.wanted(Listing(title="1986 Fleer Michael Jordan #57 PSA 9"))
    # The card scanner's word is enough on its own, title or not.
    assert service.wanted(Listing(title="Collectible"), roles={"img_000.jpg": "front"})


def test_the_kill_switch_turns_the_card_pass_off(monkeypatch):
    pytest.importorskip("pydantic")
    from backend.models import Listing
    from backend.services.cards import service

    monkeypatch.setenv("EXPERT_CARDS", "off")
    assert not service.enabled()
    assert not service.wanted(Listing(title="1986 Fleer Michael Jordan #57 PSA 9"),
                              roles={"img_000.jpg": "front"})
