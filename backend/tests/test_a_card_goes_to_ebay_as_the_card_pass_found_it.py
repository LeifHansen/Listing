"""A card the card pass identified goes to eBay Graded or Ungraded, with
eBay's own descriptor ids for its grader, grade, cert and card condition --
and with nothing eBay did not list.

test_a_trading_card_is_graded_or_ungraded.py pins the descriptors' whole
path once they are on a listing (eBay's answer read whole, sent in the
Trading API's shape, read back, pruned, checked). This file pins how they
GET there from a card record (services/cards/build.apply_condition through
experts/cards/conditions), and what a card listing sends:

  * a PSA 9 slab is ConditionID 2750 with 27501=PSA's value id, 27502=9's
    value id and 27503=the cert number as text;
  * a BGS 9.5 slab gets BGS's and 9.5's ids, and its cert keeps its zeros;
  * a raw card is ConditionID 4000 with its 40001 card condition, never a
    grade -- proposed from the photos, kept to eBay's wording;
  * a grader or grade eBay does not list for the category is LEFT OUT and
    said so, never mapped to the nearest id; the checklist then blocks it;
  * the specifics are kept to the category's own aspect names and values,
    and grading aspects the category does not have are not sent.
"""
from __future__ import annotations

import pytest

pytest.importorskip("pydantic")

from backend.models import CardRecord, Listing  # noqa: E402
from backend.services import ebay_trading, preflight, taxonomy  # noqa: E402
from backend.services.cards import build  # noqa: E402

GRADED = {"conditionId": "2750", "conditionDescription": "Graded",
          "conditionDescriptors": [
              {"conditionDescriptorId": "27501",
               "conditionDescriptorName": "Professional Grader",
               "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY",
                                                 "usage": "REQUIRED"},
               "conditionDescriptorValues": [
                   {"conditionDescriptorValueId": "275010",
                    "conditionDescriptorValueName": "Professional Sports Authenticator (PSA)"},
                   {"conditionDescriptorValueId": "275013",
                    "conditionDescriptorValueName": "Beckett Grading Services (BGS)"},
                   {"conditionDescriptorValueId": "275016",
                    "conditionDescriptorValueName": "Sportscard Guaranty Corporation (SGC)"}]},
              {"conditionDescriptorId": "27502", "conditionDescriptorName": "Grade",
               "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY",
                                                 "usage": "REQUIRED"},
               "conditionDescriptorValues": [
                   {"conditionDescriptorValueId": "275020",
                    "conditionDescriptorValueName": "10"},
                   {"conditionDescriptorValueId": "275021",
                    "conditionDescriptorValueName": "9.5"},
                   {"conditionDescriptorValueId": "275022",
                    "conditionDescriptorValueName": "9"}]},
              {"conditionDescriptorId": "27503",
               "conditionDescriptorName": "Certification Number",
               "conditionDescriptorConstraint": {"mode": "FREE_TEXT", "usage": "OPTIONAL",
                                                 "maxLength": 30}}]}
UNGRADED = {"conditionId": "4000", "conditionDescription": "Ungraded",
            "conditionDescriptors": [
                {"conditionDescriptorId": "40001",
                 "conditionDescriptorName": "Card Condition",
                 "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY",
                                                   "usage": "REQUIRED"},
                 "conditionDescriptorValues": [
                     {"conditionDescriptorValueId": "400010",
                      "conditionDescriptorValueName": "Near Mint or Better"},
                     {"conditionDescriptorValueId": "400011",
                      "conditionDescriptorValueName": "Excellent"},
                     {"conditionDescriptorValueId": "400012",
                      "conditionDescriptorValueName": "Very Good"},
                     {"conditionDescriptorValueId": "400013",
                      "conditionDescriptorValueName": "Poor"}]}]}


def _conditions() -> list[dict]:
    """eBay's list for 261328, in the shape taxonomy.item_conditions returns."""
    return [{"enum": taxonomy.CONDITION_ID_TO_ENUM[c["conditionId"]],
             "id": c["conditionId"], "label": c["conditionDescription"],
             "descriptors": taxonomy.parse_condition_descriptors(c["conditionDescriptors"])}
            for c in (GRADED, UNGRADED)]


ACCOUNT_READY = {"has_fulfillment": True, "has_payment": True,
                 "has_return": True, "has_location": True, "connected": True}


def _card(**fields) -> CardRecord:
    base = {"route": "psa_slab", "kind": "graded", "category": "sports",
            "subject": "Michael Jordan", "year": "1986", "manufacturer": "Fleer",
            "set": "Fleer", "card_number": "57", "grader": "PSA", "grade": "9",
            "grade_label": "MINT", "cert_number": "12345678"}
    base.update(fields)
    return CardRecord(**base)


def _listing(card: CardRecord) -> tuple[Listing, list[str]]:
    listing = Listing(title="card", price=1150.0, quantity=1, category_id="261328",
                      description="As pictured.", package_weight_lb=0.2,
                      images=["img_000.jpg"], card=card)
    notes = build.apply_condition(listing, card, _conditions())
    return listing, notes


def _descriptors(listing: Listing) -> dict:
    return {d.id: (d.values, d.text) for d in listing.condition_descriptors}


def _wire(listing: Listing) -> str:
    return "".join(ebay_trading._item_fields(listing, None))


def test_a_psa_slab_goes_out_graded_with_ebays_ids():
    listing, notes = _listing(_card())
    assert notes == []
    assert listing.condition == "LIKE_NEW"
    assert _descriptors(listing) == {"27501": (["275010"], ""),
                                     "27502": (["275022"], ""),
                                     "27503": ([], "12345678")}
    body = _wire(listing)
    assert "<ConditionID>2750</ConditionID>" in body
    assert ("<ConditionDescriptors>"
            "<ConditionDescriptor><Name>27501</Name><Value>275010</Value></ConditionDescriptor>"
            "<ConditionDescriptor><Name>27502</Name><Value>275022</Value></ConditionDescriptor>"
            "<ConditionDescriptor><Name>27503</Name><AdditionalInfo>12345678</AdditionalInfo>"
            "</ConditionDescriptor></ConditionDescriptors>") in body
    issues = preflight.validate(listing, "live", **ACCOUNT_READY,
                                allowed_conditions=_conditions())
    assert [i for i in issues if i["target"] == "condition"] == []


def test_a_bgs_slab_gets_beckett_and_half_grade_ids_and_keeps_its_zeros():
    listing, notes = _listing(_card(route="graded_slab", grader="BGS", grade="9.5",
                                    grade_label="GEM MINT", cert_number="0012345678"))
    assert _descriptors(listing) == {"27501": (["275013"], ""),
                                     "27502": (["275021"], ""),
                                     "27503": ([], "0012345678")}
    assert "<AdditionalInfo>0012345678</AdditionalInfo>" in _wire(listing)


def test_a_raw_card_goes_out_ungraded_with_its_card_condition_and_no_grade():
    listing, notes = _listing(_card(route="raw_sports", kind="raw", grader="",
                                    grade="", grade_label="", cert_number="",
                                    raw_condition="Excellent"))
    assert listing.condition == "USED_VERY_GOOD"
    assert _descriptors(listing) == {"40001": (["400011"], "")}
    body = _wire(listing)
    assert "<ConditionID>4000</ConditionID>" in body
    assert "<Name>27502</Name>" not in body and "<Name>27501</Name>" not in body


def test_a_raw_card_with_no_proposed_condition_is_left_for_the_seller():
    listing, notes = _listing(_card(route="raw_sports", kind="raw", grader="",
                                    grade="", cert_number="", raw_condition=""))
    assert listing.condition == "USED_VERY_GOOD"
    assert "40001" not in _descriptors(listing)
    assert notes and "Card Condition" in notes[0]
    issues = preflight.validate(listing, "live", **ACCOUNT_READY,
                                allowed_conditions=_conditions())
    assert [i for i in issues if i["target"] == "condition" and i["blocking"]]


@pytest.mark.parametrize("grader,grade,missing", [
    ("TAG", "9", "27501"),         # a grader eBay does not list for 261328
    ("PSA", "8", "27502"),         # a grade eBay does not list here
    ("PSA", "Authentic", "27502"),
])
def test_what_ebay_does_not_list_is_left_out_never_guessed(grader, grade, missing):
    listing, notes = _listing(_card(grader=grader, grade=grade))
    got = _descriptors(listing)
    assert missing not in got
    # Nothing was mapped to a neighbouring id.
    every_id = {v for d in listing.condition_descriptors for v in d.values}
    assert every_id <= {"275010", "275013", "275016", "275020", "275021", "275022"}
    assert notes, "the seller is told what to pick"
    issues = preflight.validate(listing, "live", **ACCOUNT_READY,
                                allowed_conditions=_conditions())
    assert [i for i in issues if i["target"] == "condition" and i["blocking"]]


def test_no_condition_list_means_no_descriptors_rather_than_guessed_ones():
    card = _card()
    listing = Listing(title="card", category_id="261328", card=card)
    assert build.apply_condition(listing, card, []) == []
    assert listing.condition_descriptors == []


ASPECTS = [{"name": "Player/Athlete", "mode": "FREE_TEXT"},
           {"name": "Sport", "mode": "SELECTION_ONLY", "values": ["Basketball", "Baseball"]},
           {"name": "Card Number", "mode": "FREE_TEXT"},
           {"name": "Manufacturer", "mode": "FREE_TEXT"},
           {"name": "Features", "mode": "FREE_TEXT", "cardinality": "MULTI"},
           {"name": "Card Condition", "mode": "SELECTION_ONLY",
            "values": ["Near Mint or Better", "Excellent"]}]


def test_specifics_use_the_categorys_own_names_and_values():
    card = _card(rookie=True, sport="basketball", team="Chicago Bulls")
    listing = Listing(title="card", category_id="261328", card=card)
    build.apply_identity(listing, card, marketplace="EBAY_US")
    build.fit_specifics(listing, card, ASPECTS)
    got = {s.name: s.value for s in listing.item_specifics}
    assert got["Player/Athlete"] == "Michael Jordan"
    assert got["Sport"] == "Basketball"
    assert got["Card Number"] == "57"
    assert "Rookie" in got["Features"]
    # The category has no grading aspects: the descriptors carry the grade.
    for name in ("Graded", "Professional Grader", "Grade", "Certification Number"):
        assert name not in got, name
    # A card game's names are not a sports card's.
    assert "Character" not in got and "Game" not in got
    # A fact this category's list does not name rides as a custom specific,
    # which eBay takes; it is never renamed into an aspect it is not.
    assert got["Team"] == "Chicago Bulls"


TCG_ASPECTS = [{"name": "Character", "mode": "FREE_TEXT"},
               {"name": "Game", "mode": "SELECTION_ONLY",
                "values": ["Pokémon TCG", "Magic: The Gathering"]},
               {"name": "Card Number", "mode": "FREE_TEXT"},
               {"name": "Set", "mode": "FREE_TEXT"},
               {"name": "Finish", "mode": "SELECTION_ONLY",
                "values": ["Regular", "Holofoil", "Reverse Holofoil"]}]


def test_a_card_game_uses_its_own_categorys_names_and_lists():
    card = _card(route="raw_tcg", kind="raw", category="tcg", subject="Charizard",
                 set="Base Set", card_number="4/102", parallel="Holo",
                 game="Pokémon TCG", grader="", grade="", grade_label="",
                 cert_number="", year="1999", manufacturer="Wizards of the Coast")
    listing = Listing(title="card", category_id="183454", card=card)
    build.apply_identity(listing, card, marketplace="EBAY_US")
    dropped = build.fit_specifics(listing, card, TCG_ASPECTS)
    got = {s.name: s.value for s in listing.item_specifics}
    assert got["Character"] == "Charizard"
    assert got["Card Number"] == "4/102"            # the fraction, as printed
    assert got["Game"] == "Pokémon TCG"
    assert "Player/Athlete" not in got and "Sport" not in got
    # "Holo" is not one of this list's values: dropped and named, not sent
    # to be refused and not mapped to the nearest-looking one.
    assert "Finish" not in got and dropped == ["Finish"]


def test_a_seller_typed_specific_is_never_replaced():
    card = _card()
    listing = Listing(title="card", category_id="261328", card=card,
                      # confidence "" is the seller's own (models.ItemSpecific)
                      item_specifics=[{"name": "Player/Athlete",
                                       "value": "Michael Jeffrey Jordan",
                                       "confidence": ""}])
    build.apply_identity(listing, card, marketplace="EBAY_US")
    build.fit_specifics(listing, card, ASPECTS)
    got = [s.value for s in listing.item_specifics if s.name == "Player/Athlete"]
    assert got == ["Michael Jeffrey Jordan"]
