"""A PSA record is checked against the card in the photos before anything in
it is believed -- and "verified" means exactly one thing.

A certification number is eight or nine digits read off a label, and a
misread digit is somebody else's card: a real record, with a real grade, that
is not the one in the seller's slab. So the merge (services/cards/build)
holds every record against what the photos (and the seller) say, and these
pin its rules:

  * a record that agrees is taken, and the card is VERIFIED -- the only state
    in which the editor shows "PSA certification record matched";
  * a record that disagrees on who, which number, the grade or the year is
    shown to the seller and fills NOTHING until they say which is right;
  * the seller's own corrections are compared too, so fixing a misread to
    what the record says verifies it, and contradicting the record does not;
  * a grade read off any other company's label is "transcribed", never
    verified, because nothing here can check it;
  * a raw card never carries a grade, whatever the read claimed.
"""
from __future__ import annotations

from backend.services.cards import build, psa, service
from backend.models import Listing
from backend.services.experts.cards import recognition as rec

JORDAN = {"cert_number": "12345678", "spec_id": "1234", "year": "1986",
          "brand": "FLEER", "category": "BASKETBALL CARDS", "card_number": "57",
          "subject": "MICHAEL JORDAN", "variety": "", "grade_description": "MINT 9",
          "card_grade": "MINT 9", "population": "8123", "population_higher": "315"}
CHARIZARD = {"cert_number": "23456789", "year": "1999", "brand": "POKEMON GAME",
             "category": "TCG CARDS", "card_number": "4", "subject": "CHARIZARD-HOLO",
             "variety": "", "card_grade": "NM-MT 8", "grade_description": "NM-MT 8"}

JORDAN_READ = {"kind": "graded", "category": "sports", "grader": "PSA",
               "grade": "MINT 9", "cert_number": "12345678",
               "subject": "Michael Jordan", "year": "1986", "manufacturer": "Fleer",
               "set": "Fleer", "card_number": "57", "sport": "Basketball",
               "team": "Chicago Bulls", "rookie": True, "confidence": "high"}
CHARIZARD_READ = {"kind": "graded", "category": "tcg", "grader": "PSA",
                  "grade": "NM-MT 8", "cert_number": "23456789", "subject": "Charizard",
                  "year": "1999", "set": "Base Set", "card_number": "4/102",
                  "game": "Pokemon", "parallel": "Holo", "confidence": "high"}
PIPPEN_READ = {**JORDAN_READ, "subject": "Scottie Pippen", "card_number": "638"}


def matched(record: dict, cert: str) -> psa.CertLookup:
    return psa._answer(psa.MATCHED, cert, record)


def test_a_psa_sports_card_that_agrees_is_verified():
    card = build.merge(JORDAN_READ, route="psa_slab", psa=matched(JORDAN, "12345678"))
    assert card.verified and card.cert.status == "matched"
    assert card.cert.message == "PSA certification record matched."
    assert (card.subject, card.card_number, card.grade, card.grade_label) == \
        ("Michael Jordan", "57", "9", "MINT")
    assert card.cert.population == 8123 and card.cert.population_higher == 315
    assert card.confidence == "high" and card.provider == "psa"
    assert any(s.kind == "psa" and s.url == "https://www.psacard.com/cert/12345678"
               for s in card.sources)
    assert not card.open_conflicts()


def test_a_psa_pokemon_card_keeps_its_printed_number_and_its_finish():
    card = build.merge(CHARIZARD_READ, route="psa_slab",
                       psa=matched(CHARIZARD, "23456789"))
    assert card.verified
    # PSA's "CHARIZARD-HOLO" and "4" agree with the card's own "Charizard",
    # "Holo" and "4/102"; the card's wording is kept.
    assert (card.subject, card.card_number, card.parallel) == ("Charizard", "4/102", "Holo")
    assert card.set == "Base Set"
    # PSA's brand line ("Pokemon Game") is only a style difference.
    assert all(c.severity == "low" for c in card.conflicts)


def test_a_record_for_another_card_is_flagged_and_fills_nothing():
    card = build.merge(PIPPEN_READ, route="psa_slab", psa=matched(JORDAN, "12345678"))
    assert not card.verified
    assert {c.field for c in card.open_conflicts()} == {"subject", "card_number"}
    # Nothing of the record's identity was written over the photos' reading.
    assert (card.subject, card.card_number) == ("Scottie Pippen", "638")
    assert "does not match the card in the photos" in card.cert.message
    assert card.confidence == "low"
    listing = Listing(card=card)
    titles = [t for t, _fix in service.blocking_problems(listing)]
    assert "The PSA record and your photos disagree" in titles


def test_saying_the_record_is_right_takes_its_values_and_verifies():
    card = build.merge(PIPPEN_READ, route="psa_slab", psa=matched(JORDAN, "12345678"),
                       facts={"resolutions": {"subject": "record", "card_number": "record"}})
    assert card.verified
    assert (card.subject, card.card_number) == ("Michael Jordan", "57")


def test_saying_the_photos_are_right_lists_the_grade_as_read_not_verified():
    card = build.merge(PIPPEN_READ, route="psa_slab", psa=matched(JORDAN, "12345678"),
                       facts={"resolutions": {"subject": "photo", "card_number": "photo"}})
    assert not card.verified
    assert not card.open_conflicts()
    assert "not as verified" in card.cert.message


def test_fixing_a_misread_to_what_the_record_says_verifies_it():
    card = build.merge(PIPPEN_READ, route="psa_slab", psa=matched(JORDAN, "12345678"),
                       facts={"fields": {"subject": "Michael Jordan", "card_number": "57"}})
    assert card.verified
    assert not card.conflicts


def test_contradicting_the_record_on_purpose_is_never_verified():
    card = build.merge(JORDAN_READ, route="psa_slab", psa=matched(JORDAN, "12345678"),
                       facts={"fields": {"grade": "10"}})
    assert not card.verified
    assert card.grade == "10"
    (conflict,) = [c for c in card.conflicts if c.field == "grade"]
    assert conflict.resolved and conflict.resolution == "seller"


def test_a_record_with_no_reading_to_compare_waits_for_the_seller():
    facts = {"cert_number": "12345678", "fields": {"kind": "graded", "grader": "PSA"}}
    card = build.merge(None, route="psa_slab", psa=matched(JORDAN, "12345678"), facts=facts)
    assert not card.verified
    assert [c.field for c in card.open_conflicts()] == ["identity"]
    assert card.subject == ""          # nothing taken from an unchecked record
    confirmed = build.merge(None, route="psa_slab", psa=matched(JORDAN, "12345678"),
                            facts={**facts, "resolutions": {"identity": "record"}})
    assert confirmed.verified and confirmed.subject == "Michael Jordan"


def test_an_unreadable_digit_is_asked_for_not_guessed():
    read = {**JORDAN_READ, "cert_number": "1234?678"}
    card = build.merge(read, route="psa_slab", psa=None)
    assert card.cert_number == ""
    assert card.cert.status == "invalid" and not card.verified
    assert any("could not be read" in m for m in card.missing)


def test_psa_being_unreachable_leaves_the_label_reading_unverified():
    card = build.merge(JORDAN_READ, route="psa_slab",
                       psa=psa._answer(psa.UNAVAILABLE, "12345678"))
    assert not card.verified
    assert card.cert.status == "unavailable"
    assert card.grade == "9"               # as read off the label
    assert "read from the label" in card.cert.message


def test_another_graders_slab_is_transcribed_never_verified():
    read = {"kind": "graded", "category": "sports", "grader": "Beckett", "grade": "9.5",
            "cert_number": "0012345678", "subject": "LeBron James", "year": "2003",
            "set": "Topps Chrome", "card_number": "111", "parallel": "Refractor"}
    card = build.merge(read, route="graded_slab")
    assert card.grader == "BGS" and card.grade == "9.5"
    assert card.cert.status == "transcribed" and not card.verified
    assert "have not been checked" in card.cert.message
    assert card.cert_number == "0012345678"       # leading zeros kept
    assert rec.title(card.model_dump()).endswith("BGS 9.5")


def test_a_raw_card_never_carries_a_grade():
    read = {"kind": "raw", "category": "tcg", "subject": "Pikachu", "grade": "PSA 10",
            "grader": "PSA", "cert_number": "12345678", "set": "Base Set",
            "card_number": "58/102", "raw_condition": "Gem Mint 10"}
    card = build.merge(read, route="raw_tcg")
    assert (card.grade, card.grader, card.cert_number) == ("", "", "")
    assert rec.title(card.model_dump()) == "Pikachu 58/102 Base Set"
    # "Gem Mint 10" is a grade, not a card condition: nothing is proposed.
    assert card.raw_condition == ""


def test_a_raw_cards_condition_is_proposed_conservatively_and_held():
    read = {"kind": "raw", "category": "sports", "subject": "Ken Griffey Jr.",
            "year": "1989", "set": "Upper Deck", "card_number": "1",
            "raw_condition": "near mint"}
    card = build.merge(read, route="raw_sports", issues=["back_missing"])
    # Near Mint is a claim about both faces; without the back it is not made.
    assert card.raw_condition == "Excellent"
    assert not card.condition_confirmed
    titles = [t for t, _fix in service.blocking_problems(Listing(card=card))]
    assert "Confirm the card's condition" in titles
    confirmed = build.merge(read, route="raw_sports", issues=["back_missing"],
                            facts={"raw_condition": "Very Good",
                                   "condition_confirmed": True})
    assert confirmed.raw_condition == "Very Good" and confirmed.condition_confirmed
    assert service.blocking_problems(Listing(card=confirmed)) == []


def test_lookalike_printings_stay_candidates_with_what_tells_them_apart():
    read = {"kind": "raw", "category": "tcg", "subject": "Charizard", "set": "Base Set",
            "card_number": "4/102", "game": "Pokemon", "confidence": "low",
            "candidates": [
                {"title": "Charizard 4/102 Base Set 1st Edition", "subject": "Charizard",
                 "set": "Base Set", "card_number": "4/102", "parallel": "1st Edition",
                 "distinguishing": "1st Edition stamp left of the art box",
                 "confidence": "low"},
                {"title": "Charizard 4/102 Base Set Shadowless", "subject": "Charizard",
                 "set": "Base Set", "card_number": "4/102", "parallel": "Shadowless",
                 "distinguishing": "no drop shadow right of the art box",
                 "confidence": "low"}]}
    card = build.merge(read, route="raw_tcg")
    # The valuable variants are offered, never chosen.
    assert card.parallel == "" and not card.first_edition
    assert [c.parallel for c in card.candidates] == ["1st Edition", "Shadowless"]
    assert all(c.distinguishing for c in card.candidates)
    assert "Confirm which card this is" in [
        t for t, _ in service.blocking_problems(Listing(card=card))]
    # Picking one is the seller's word, and settles it.
    picked = service.candidate_fields(card, 1)
    assert picked == {"subject": "Charizard", "set": "Base Set",
                      "card_number": "4/102", "parallel": "Shadowless"}


def test_a_catalogue_match_fills_the_set_but_never_the_identity():
    read = {"kind": "raw", "category": "tcg", "subject": "Pikachu",
            "card_number": "58/102", "game": "Pokemon"}
    catalog = [{"title": "Pikachu 58/102 Base Set", "subject": "Pikachu",
                "set": "Base Set", "card_number": "58", "rarity": "Common",
                "year": "1999", "source": "tcgdex", "confidence": "high"},
               {"title": "Raichu 14/102 Base Set", "subject": "Raichu",
                "set": "Base Set", "card_number": "14", "source": "tcgdex",
                "confidence": "low"}]
    card = build.merge(read, route="raw_tcg", catalog=catalog)
    assert (card.subject, card.card_number) == ("Pikachu", "58/102")
    assert (card.set, card.rarity, card.year) == ("Base Set", "Common", "1999")
    assert any(s.kind == "tcgdex" for s in card.sources)


def test_a_seller_correction_survives_a_fresh_read():
    facts = {"fields": {"subject": "Ken Griffey Jr.", "card_number": "1"}}
    read = {"kind": "raw", "category": "sports", "subject": "Ken Griffey",
            "card_number": "l", "year": "1989", "set": "Upper Deck"}
    card = build.merge(read, route="raw_sports", facts=facts)
    assert (card.subject, card.card_number) == ("Ken Griffey Jr.", "1")
    assert card.corrections == {"subject": "Ken Griffey Jr.", "card_number": "1"}
    # The record carries them, so a re-run that lost card_facts.json has them.
    again = build.merge(read, route="raw_sports",
                        facts=service.facts_from_record(card))
    assert (again.subject, again.card_number) == ("Ken Griffey Jr.", "1")
