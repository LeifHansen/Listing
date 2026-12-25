"""A Ty Beanie Baby is titled with its name, "Beanie Baby Ty", then four facts.

Asked for as: "for beanie baby listings, change the title formatting to Beanie
name + 'Beanie Baby Ty'", and later: "make beanie baby title format as is +
style number, Hang Tag Gen, Tush Tag Gen, release year".

So "Princess Beanie Baby Ty 4300 5th Gen Hang Tag 5th Gen Tush Tag 1997", not
"Ty Beanie Baby Princess the Bear 1997 Retired PE Pellets Purple" -- the general
title rule's answer, which leads with the brand and spends all 80 characters.
The format is the seller's and it outranks that rule, for this one vertical and
nothing else. A fact nobody has read is left out of the title and named in the
draft's notes; it is never guessed.

Two halves, pinned separately. The PROMPT tells every pass that writes a title
(the draft, research, the art lookup, End & relist's fresh copy, a refine); the
GUARD (services/beanie) holds what comes back to the format, because a
paragraph in a long prompt is a request and the seller asked for a rule. The
guard is careful in the other direction too: a newborn's knit "beanie baby
hat", a Teenie Beanie, a Beanie Boo and a lot of twelve are not touched, and a
Beanie Baby whose name cannot be found keeps its title and gets a note rather
than a guessed name.

services/beanie and services/listing_prompt are imported; claude_ai and main
are read as text, because the Anthropic SDK is not installed in CI's light job.
"""
from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.services import beanie, listing_prompt

SERVICES = Path(__file__).resolve().parents[1] / "services"
CLAUDE_AI = SERVICES / "claude_ai.py"
MAIN = Path(__file__).resolve().parents[1] / "main.py"


def _draft(title, brand="Ty", category="", specifics=(), missing=()):
    """Just the fields the guard reads -- a Listing without pydantic. A
    specific is (name, value), or (name, value, confidence)."""
    return SimpleNamespace(
        title=title, brand=brand, category_suggestion=category,
        item_specifics=[SimpleNamespace(name=n, value=v,
                                        confidence=(c or ("high",))[0])
                        for n, v, *c in specifics],
        missing_info=list(missing))


FULL = (("Style Number", "4300"), ("Hang Tag Generation", "5th Generation"),
        ("Tush Tag Generation", "6th Generation"), ("Release Year", "1997"))
FULL_TITLE = "Princess Beanie Baby Ty 4300 5th Gen Hang Tag 6th Gen Tush Tag 1997"


def _flat(text: str) -> str:
    return re.sub(r"\s+", " ", text)


def _title_rule() -> str:
    text = listing_prompt.LISTING_SCHEMA
    start = text.index("- Title must be")
    return _flat(text[start:text.index("\n- Description:", start)])


# --- the format ------------------------------------------------------------

@pytest.mark.parametrize("title, wanted", [
    # The general rule's answer, which is what the drafts used to say.
    ("Ty Beanie Baby Princess the Bear 1997 Retired PE Pellets Purple",
     "Princess Beanie Baby Ty"),
    # The format, with words tacked on after it. The year is one of the
    # format's own facts and stays; "Retired" is not.
    ("Princess Beanie Baby Ty Retired 1997", "Princess Beanie Baby Ty 1997"),
    # The collector's "the Bear" is not part of the name on the tag.
    ("Princess the Bear Beanie Baby Ty", "Princess Beanie Baby Ty"),
    # ...and the trademark sign off the swing tag is not either.
    ("Ty Beanie Baby Spot the Dog™ 1993 Retired", "Spot Beanie Baby Ty"),
    # A name that starts with "The" keeps it.
    ("Ty Beanie Baby The End the Bear 1998", "The End Beanie Baby Ty"),
])
def test_the_title_is_the_name_then_beanie_baby_ty(title, wanted):
    draft = _draft(title)
    beanie.retitle(draft)
    assert draft.title == wanted
    assert not draft.missing_info


def test_a_title_already_in_the_format_is_left_exactly_alone():
    draft = _draft("Peace Beanie Baby Ty")
    assert beanie.retitle(draft) is False
    assert draft.title == "Peace Beanie Baby Ty"


def test_the_character_specific_names_it_when_the_title_does_not():
    """The draft is told to put the same name in Character, so a title that
    lost the name can get it back from there."""
    draft = _draft("Ty Beanie Babies Tie Dye Bear 1993",
                   specifics=[("Character", "Garcia")])
    beanie.retitle(draft)
    assert draft.title == "Garcia Beanie Baby Ty"


def test_a_description_is_never_taken_for_a_name():
    """"Purple Bear" in Character is what the toy looks like, not what Ty
    called it. Leading the title with it would be the one wrong word in a
    format that is only the name."""
    draft = _draft("Ty Beanie Baby Purple Bear 1997",
                   specifics=[("Character", "Purple Bear")])
    assert beanie.retitle(draft) is False
    assert draft.title == "Ty Beanie Baby Purple Bear 1997"


def test_no_name_means_the_title_stands_and_the_seller_is_told_once():
    draft = _draft("Ty Princess Diana Bear Purple 1997",
                   category="Toys & Hobbies > Beanbag Plush > Ty > "
                            "Beanie Babies-Original")
    beanie.retitle(draft)
    beanie.retitle(draft)
    assert draft.title == "Ty Princess Diana Bear Purple 1997"
    assert draft.missing_info == [beanie.NOTE]
    assert beanie.SUFFIX in beanie.NOTE


def test_the_category_alone_is_enough_to_know_it_is_one():
    """Research can hand back a title with no "Beanie Baby" in it; the
    category the draft asked for still says what the item is."""
    draft = _draft("Ty Spot the Dog 1993",
                   category="Toys & Hobbies > Beanbag Plush > Ty > "
                            "Beanie Babies-Original")
    beanie.retitle(draft)
    assert draft.title == "Spot Beanie Baby Ty"


# --- the four facts --------------------------------------------------------

def test_the_four_facts_follow_the_name_in_the_sellers_order():
    draft = _draft("Princess Beanie Baby Ty", specifics=FULL)
    assert beanie.finish(draft) is True
    assert draft.title == FULL_TITLE
    assert not draft.missing_info


def test_a_name_that_starts_with_a_year_keeps_it():
    """"1997 Teddy" is the bear's name. Its year is not the release year, and
    the release year after it is not a repeat to be tidied away."""
    draft = _draft("1997 Teddy Beanie Baby Ty")
    beanie.finish(draft)
    assert draft.title == "1997 Teddy Beanie Baby Ty"
    assert any(beanie.YEAR in note for note in draft.missing_info)
    draft.item_specifics = _draft("", specifics=FULL).item_specifics
    beanie.finish(draft)
    assert draft.title == ("1997 Teddy Beanie Baby Ty 4300 5th Gen Hang Tag "
                           "6th Gen Tush Tag 1997")


@pytest.mark.parametrize("dropped, title", [
    ("Style Number", "Princess Beanie Baby Ty 5th Gen Hang Tag 6th Gen Tush Tag 1997"),
    ("Hang Tag Generation", "Princess Beanie Baby Ty 4300 6th Gen Tush Tag 1997"),
    ("Tush Tag Generation", "Princess Beanie Baby Ty 4300 5th Gen Hang Tag 1997"),
    ("Release Year", "Princess Beanie Baby Ty 4300 5th Gen Hang Tag 6th Gen Tush Tag"),
])
def test_an_unknown_fact_is_left_out_and_asked_for_once(dropped, title):
    draft = _draft("Princess Beanie Baby Ty",
                   specifics=[s for s in FULL if s[0] != dropped])
    beanie.finish(draft)
    beanie.finish(draft)
    assert draft.title == title
    assert len(draft.missing_info) == 1
    assert dropped in draft.missing_info[0]


def test_a_fact_the_ai_already_asked_about_is_not_asked_twice():
    draft = _draft("Princess Beanie Baby Ty", specifics=FULL[:2] + FULL[3:],
                   missing=["confirm the tush tag generation"])
    beanie.finish(draft)
    assert draft.missing_info == ["confirm the tush tag generation"]


def test_no_hang_tag_is_an_answer_not_a_blank():
    draft = _draft("Princess Beanie Baby Ty", specifics=(
        FULL[0], ("Hang Tag Generation", "No hang tag"), *FULL[2:]))
    beanie.finish(draft)
    assert draft.title == "Princess Beanie Baby Ty 4300 6th Gen Tush Tag 1997"
    assert not draft.missing_info


@pytest.mark.parametrize("value, wanted", [
    ("4th Generation", "4th"), ("4th", "4th"), ("Gen 4", "4th"), ("4", "4th"),
    ("fourth", "4th"), ("4th Gen (1996-1997)", "4th"),
    ("1st", "1st"), ("2nd", "2nd"), ("3", "3rd"), ("11", "11th"), ("13", "13th"),
    # Two generations are a question, and none is not a number to print.
    ("4th or 5th", ""), ("4th/5th", ""), ("Unknown", ""), ("0", ""),
    ("1996", ""), ("42", ""), ("", ""),
])
def test_a_generation_is_one_number_or_nothing(value, wanted):
    draft = _draft("Princess Beanie Baby Ty",
                   specifics=[("Hang Tag Generation", value)])
    assert beanie.facts_of(draft).get(beanie.HANG, "") == wanted


def test_a_copyright_year_is_not_a_release_year():
    """The tush tag's (c) year is on the toy and the release year is not, so
    "Year Manufactured" is the easy wrong answer."""
    draft = _draft("Princess Beanie Baby Ty",
                   specifics=[("Year Manufactured", "1996"),
                              ("Release Year", "1992")])
    assert beanie.YEAR not in beanie.facts_of(draft)


def test_the_barcode_settles_the_style_number():
    """0 08421 04300 2: Ty's company number, then the style. Its check digit
    was verified before it got here, so it beats what the AI wrote down and
    yields only to what the seller typed (a specific with no confidence)."""
    upc = ("UPC", "008421043002")
    title = "Princess Beanie Baby Ty"
    for specifics, style in (
            ([upc], "4300"),
            ([("EAN", "0008421043002")], "4300"),
            ([upc, ("Style Number", "4301", "medium")], "4300"),
            ([upc, ("Style Number", "4301", "")], "4301"),
            ([("UPC", "012345678905")], "")):
        got = beanie.facts_of(_draft(title, specifics=specifics))
        assert got.get(beanie.STYLE, "") == style, specifics


def test_a_year_or_a_name_is_not_a_style_number():
    for value in ("1997", "Princess", "430", "430000", "PE pellets"):
        draft = _draft("Princess Beanie Baby Ty", specifics=[("MPN", value)])
        assert beanie.STYLE not in beanie.facts_of(draft), value


def test_a_finished_title_is_left_alone_and_loses_nothing():
    """End & relist and an import both hold a title whose facts may be in no
    item specific. Rebuilding it must not strip them."""
    draft = _draft(FULL_TITLE)
    assert beanie.finish(draft) is False
    assert draft.title == FULL_TITLE
    assert not draft.missing_info
    assert beanie.house_title(draft, "Princess Beanie Baby Ty") == FULL_TITLE


def test_a_corrected_specific_wins_over_the_title():
    draft = _draft(FULL_TITLE, specifics=[("Tush Tag Generation", "4th")])
    beanie.retitle(draft)
    assert "4th Gen Tush Tag" in draft.title
    assert "6th Gen" not in draft.title


@pytest.mark.parametrize("length, tail", [
    (21, " 4300 5th Gen Hang Tag 6th Gen Tush Tag 1997"),
    # "Tag" goes first...
    (22, " 4300 5th Gen Hang 6th Gen Tush 1997"),
    (29, " 4300 5th Gen Hang 6th Gen Tush 1997"),
    # ...then whole facts, from the back.
    (30, " 4300 5th Gen Hang 6th Gen Tush"),
    (50, " 4300"),
])
def test_a_long_name_never_cuts_a_fact_in_half(length, tail):
    name = "N" * length
    title = beanie.house_title(_draft(f"{name} Beanie Baby Ty", specifics=FULL))
    assert title == f"{name} Beanie Baby Ty{tail}"
    assert len(title) <= beanie.TITLE_MAX


def test_the_zoomed_fill_is_asked_for_the_four_facts():
    ebays = [{"name": "Color"}, {"name": "release year", "values": []}]
    asked = beanie.with_title_aspects(_draft("Princess Beanie Baby Ty"), ebays)
    # eBay's own first and unchanged, and one it already has is not asked twice.
    assert asked[:2] == ebays
    assert [a["name"] for a in asked[2:]] == [beanie.STYLE, beanie.HANG,
                                              beanie.TUSH]
    jeans = _draft("Levi's 501 jeans", brand="Levi's")
    assert beanie.with_title_aspects(jeans, ebays) is ebays


def test_a_search_leaves_the_facts_out():
    """Comparable prices and the category are looked up by the title, and
    nobody else's title says "6th Gen Tush Tag"."""
    assert beanie.search_words(FULL_TITLE) == "Princess Beanie Baby Ty"
    assert (beanie.search_words(f"Ty {FULL_TITLE} Toys & Hobbies > Ty")
            == "Ty Princess Beanie Baby Ty Toys & Hobbies > Ty")
    for other in ("Levi's 501 1997 5th Gen Hang Tag", "Princess Beanie Baby Ty",
                  ""):
        assert beanie.search_words(other) == other


# --- what is not a Beanie Baby ---------------------------------------------

@pytest.mark.parametrize("title, brand", [
    # A beanie, for a baby. Listed in exactly these words, and made by
    # anyone but Ty.
    ("Carter's Knit Beanie Baby Hat for the Winter 0-3 Months", "Carter's"),
    # Ty's other lines.
    ("Ty Teenie Beanie Babies Princess the Bear McDonald's 1997", "Ty"),
    ("Ty Beanie Boo Slush the Husky", "Ty"),
    ("Ty Beanie Buddies Peace the Bear", "Ty"),
    # More than one toy has no one name to lead with.
    ("Lot of 12 Ty Beanie Babies Bears Retired", "Ty"),
])
def test_anything_else_is_not_touched(title, brand):
    draft = _draft(title, brand=brand)
    assert beanie.retitle(draft) is False
    assert beanie.finish(draft) is False
    assert draft.title == title
    assert not draft.missing_info


def test_a_proposed_title_is_judged_against_the_draft_it_is_for():
    """Research and the fresh copy hand back a title to put on an existing
    draft; the draft still says what the item is."""
    draft = _draft("Princess Beanie Baby Ty")
    proposed = "Ty Beanie Baby Princess the Bear Retired 1997 Purple"
    assert beanie.house_title(draft, proposed) == "Princess Beanie Baby Ty"
    assert beanie.house_title(_draft("Pyrex 441 mixing bowl", brand="Pyrex"),
                              "Pyrex Cinderella 441 bowl") is None


def test_the_name_has_room_and_the_ceiling_is_ebays():
    pytest.importorskip("pydantic")
    from backend.models import TITLE_MAX_CHARS
    assert beanie.TITLE_MAX == TITLE_MAX_CHARS
    assert len("x" * beanie.MAX_NAME + " " + beanie.SUFFIX) == TITLE_MAX_CHARS
    draft = _draft("y" * (beanie.MAX_NAME + 1) + " Beanie Baby Ty")
    assert beanie.house_title(draft) is None


# --- the prompt -------------------------------------------------------------

EXAMPLE = "Princess Beanie Baby Ty 4300 5th Gen Hang Tag 5th Gen Tush Tag 1997"


def test_the_draft_is_told_the_format_with_an_example():
    rule = _title_rule()
    assert "TY BEANIE BABIES ARE TITLED DIFFERENTLY" in rule
    assert EXAMPLE in rule
    assert "outranks the order and the budget" in rule
    assert "LEFT OUT" in rule
    assert "Character item specific" in rule
    assert "never \"Princess the Bear\"" in rule


def test_the_example_is_a_title_the_guard_would_write():
    """The prompt, the note and the guard have to agree, or the guard rewrites
    every title the model got right."""
    assert beanie.house_title(_draft(EXAMPLE)) == EXAMPLE
    assert EXAMPLE in beanie.NOTE


def test_the_draft_is_told_where_each_fact_is_read():
    rule = _flat(listing_prompt.BEANIE_TAG_RULE)
    for fact in beanie.FACTS:
        assert f"* {fact} — " in rule
    assert "numbered SEPARATELY from the hang tag" in rule
    assert "copyright year on the tush tag" in rule
    assert "leave the specific out" in rule
    assert listing_prompt.LISTING_SCHEMA.count(listing_prompt.BEANIE_TAG_RULE) == 1


def test_the_draft_is_told_what_is_not_the_format():
    rule = _title_rule()
    for other in ("Teenie Beanie Babies", "Beanie Buddies", "Beanie Boos",
                  "a lot of several"):
        assert other in rule, f"the rule no longer excludes {other!r}"


def test_every_later_pass_that_writes_a_title_carries_the_exception():
    """Research, the art lookup and the fresh copy read TITLE_BUDGET_AND_BANS;
    a refine and the fresh copy read REFINE_ORDER_RULE. Each of them is
    otherwise told to spend 70-80 characters, which is the old format."""
    exception = listing_prompt.BEANIE_TITLE_EXCEPTION
    assert EXAMPLE in exception
    assert exception in listing_prompt.TITLE_BUDGET_AND_BANS
    assert exception in listing_prompt.REFINE_ORDER_RULE


# --- the wiring -------------------------------------------------------------

def _block(source: str, start: str) -> str:
    """One top-level function's text."""
    return re.split(r"\n(?=\S)", source[source.index(start):])[0]


def test_every_first_draft_is_held_to_the_format():
    """In BOTH identify backends -- the router is a pure pass-through, and the
    single route, the bulk worker and the shelf scan all come through one of
    the two. Both parse their answer through claude_ai._identify_result, so
    the guard sits there once, beside the subtitle it clears at first draft,
    and each backend must still end in that shared path."""
    shared = _block(CLAUDE_AI.read_text(), "def _identify_result(")
    assert "beanie.retitle(listing)" in shared, (
        "the shared first-draft path no longer holds the Beanie Baby format")
    claude = _block(CLAUDE_AI.read_text(), "def _identify_claude(")
    google = _block((SERVICES / "google_ai.py").read_text(), "def identify(")
    for name, body in (("claude", claude), ("google", google)):
        assert "_identify_result(" in body, (
            f"the {name} draft no longer goes through the shared first-draft path")


def test_the_title_is_finished_once_the_tags_have_been_read():
    """The first draft writes the title before the barcode and the zoomed tag
    crops are read. Without this, a style number the scan DID find never
    reaches it."""
    source = MAIN.read_text()
    last_pass = _block(source, "def _fill_what_is_left(")
    assert "beanie.finish(listing)" in last_pass
    assert (last_pass.index("_enrich_listing(")
            < last_pass.index("beanie.finish(listing)"))
    scan = _block(source, "def identify(session_id")
    assert (scan.index("barcodes.apply_to_listing(")
            < scan.index("beanie.finish(") < scan.index("_price_draft("))


def test_a_tag_generation_is_never_filled_by_inference():
    """The zoomed fill is asked for the four; the coverage pass, whose
    instruction is to prefer an inference to a blank, is not."""
    enrich = _block(MAIN.read_text(), "def _enrich_listing_v2(")
    assert "beanie.with_title_aspects(listing, aspects)" in enrich
    assert "_cover_remaining_specifics(listing, paths, aspects)" in enrich


def test_a_fresh_copy_keeps_the_format():
    fresh = _block(CLAUDE_AI.read_text(), "def fresh_copy(")
    assert "beanie.house_title(" in fresh


def test_a_research_rewrite_keeps_the_format():
    research = _block(MAIN.read_text(), "def _research_draft(")
    assert "beanie.house_title(" in research
    assert "beanie.retitle(listing)" in research


def test_a_refine_is_the_sellers_and_is_not_rewritten():
    """The seller typing "add Retired to the title" is the seller deciding,
    and the editor is their hand: neither goes through the guard."""
    refine = _block(CLAUDE_AI.read_text(), "def refine(")
    assert "beanie." not in refine


def test_the_searches_leave_the_facts_out():
    """At the two places every price and category search goes through."""
    for module in ("pricing.py", "taxonomy.py"):
        suggest = _block((SERVICES / module).read_text(), "def suggest(")
        assert "beanie.search_words(" in suggest, module


def test_only_a_beanie_babys_fill_carries_the_tag_rule():
    pytest.importorskip("anthropic")
    from backend.services import claude_ai
    ebays = [{"name": "Color"}]
    asked = beanie.with_title_aspects(_draft(FULL_TITLE), ebays)
    with_tags = claude_ai._aspects_system_blocks(asked)
    without = claude_ai._aspects_system_blocks(ebays)
    assert listing_prompt.BEANIE_TAG_RULE in with_tags[1]["text"]
    assert '"Tush Tag Generation"' in with_tags[1]["text"]
    assert listing_prompt.BEANIE_TAG_RULE not in without[1]["text"]
    # The first block is what every listing shares a cache entry on.
    assert with_tags[0] == without[0]


def test_the_short_title_still_lands_on_the_beanie_babies_shelf():
    """The store-shelf match reads the draft's words, and the new title has
    far fewer of them than the old one did."""
    pytest.importorskip("pydantic")
    from backend.models import Listing
    from backend.services import store_category
    shelves = [
        {"id": "11", "name": "Clothing", "path": "Clothing", "level": 1},
        {"id": "21", "name": "Beanie Babies", "path": "Toys > Beanie Babies",
         "level": 2},
        {"id": "99", "name": "Other Items", "path": "Other Items", "level": 1},
    ]
    draft = Listing(title="Princess Beanie Baby Ty", brand="Ty",
                    category_suggestion="Toys & Hobbies > Beanbag Plush > Ty",
                    category_id="49019", price=24.99)
    hit = store_category.match(draft, shelves)
    assert hit and hit["name"] == "Beanie Babies"
