"""A single card is priced from sales of THAT card -- the same player or
character, set, number, printing, language, grader and grade -- and the
price the seller typed is never touched.

A card's general title search is the worst comp search in the app: "Michael
Jordan Fleer PSA" matches the PSA 10 at twenty times the PSA 9, the 1990
reprint, the sticker, and the lot of fifty. Fed to the general pricing,
whose rule is that the market may raise a draft and never lower it, those
set an inflated floor. So the card pass prices a single card itself
(services/cards/pricing and service.price):

  * a title is a comp only when it is the same card at the same grade:
    another grade, grader, number, year, parallel, language, edition,
    autograph, a reprint or a lot is left out, and counted;
  * verified sold prices first, then live asking prices -- never blended --
    then a catalogue estimate, then the AI's, each labelled as what it is,
    with the sample, its dates and links;
  * at least three exact matches, or it is not a market;
  * the account's strategy picks from the measured range;
  * a typed price stands to the cent; Google's figure only fills a blank.
"""
from __future__ import annotations

import pytest

pytest.importorskip("pydantic")

from backend import config  # noqa: E402
from backend.models import CardRecord, Listing  # noqa: E402
from backend.services.cards import pricing  # noqa: E402
from backend.services.cards import service  # noqa: E402

JORDAN = CardRecord(route="psa_slab", kind="graded", category="sports",
                    subject="Michael Jordan", year="1986", manufacturer="Fleer",
                    set="Fleer", card_number="57", rookie=True, grader="PSA",
                    grade="9", cert_number="12345678")
CHARIZARD = CardRecord(route="raw_tcg", kind="raw", category="tcg", subject="Charizard",
                       year="1999", set="Base Set", card_number="4/102",
                       parallel="Holo", raw_condition="Excellent")
LUKA = CardRecord(route="raw_sports", kind="raw", category="sports", subject="Luka Doncic",
                  year="2018", manufacturer="Panini", set="Prizm", card_number="280",
                  rookie=True, raw_condition="Near Mint or Better")


@pytest.mark.parametrize("title", [
    "1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT",
    "1986-87 Fleer #57 Michael Jordan RC PSA 9 Mint",
    "Michael Jordan 1986 Fleer Basketball #57 Rookie Card PSA MINT 9",
])
def test_the_same_card_at_the_same_grade_is_a_comp(title):
    assert pricing.same_card(JORDAN, title) == (True, "")


@pytest.mark.parametrize("title,why", [
    ("1986 Fleer Michael Jordan #57 PSA 10 GEM MINT", "a different grade"),
    ("1986 Fleer Michael Jordan #57 PSA 8 NM-MT", "a different grade"),
    ("1986 Fleer Michael Jordan #57 BGS 9", "a different grading company"),
    ("1986 Fleer Michael Jordan #57 Rookie raw ungraded", "not graded by the same company"),
    ("1986 Fleer Michael Jordan Sticker #8 PSA 9", "a different card number"),
    ("1990 Fleer Michael Jordan #26 PSA 9", "a different card number"),
    ("1986 Fleer Michael Jordan #57 REPRINT PSA 9", "lot, reprint or other non-single"),
    ("Lot of 3 1986 Fleer Michael Jordan #57 PSA 9", "lot, reprint or other non-single"),
    ("1986 Fleer Scottie Pippen #57 PSA 9", "a different player or card"),
    ("1986 Fleer Michael Jordan #57 Autographed PSA 9", "autograph differs"),
])
def test_another_card_or_grade_is_left_out_and_says_why(title, why):
    assert pricing.same_card(JORDAN, title) == (False, why)


@pytest.mark.parametrize("title,ok", [
    ("Charizard 4/102 Base Set Holo Rare Pokemon", True),
    ("Pokemon Charizard Holo 004/102 Base Set Unlimited", True),
    ("Charizard 4/130 Base Set 2 Holo", False),               # another set
    ("Charizard 4/102 Base Set Holo 1st Edition", False),     # another edition
    ("Charizard 4/102 Base Set Holo Japanese", False),        # another language
    ("Charizard 4/102 Base Set Holo PSA 8", False),           # a slab, for a raw card
    ("Charizard 4/102 Base Set Shadowless Reverse Holo", False),
    ("Charizard 4/102 Base Set Holo Proxy", False),
])
def test_a_card_games_printing_is_matched_exactly(title, ok):
    assert pricing.same_card(CHARIZARD, title)[0] is ok, title


def test_a_base_card_from_a_set_named_like_a_parallel_still_has_comps():
    """Every base Panini Prizm card's title says "Prizm"; a Silver Prizm or
    a /10 Gold is the variant, not the set's own name."""
    assert pricing.same_card(LUKA, "2018 Panini Prizm Luka Doncic #280 Rookie RC")[0]
    assert not pricing.same_card(LUKA, "2018 Panini Prizm Luka Doncic #280 Silver Prizm RC")[0]
    assert not pricing.same_card(LUKA, "2018 Prizm Luka Doncic #280 Gold /10 RC")[0]


def _rows(kind: str, *prices, title="1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT"):
    return [{"title": title, "price": p, "url": f"https://www.ebay.com/itm/{i}",
             "date": f"2026-12-{10 + i:02d}", "kind": kind}
            for i, p in enumerate(prices)]


@pytest.fixture()
def market(monkeypatch):
    state = {"sold": [], "active": []}
    monkeypatch.setattr(config, "taxonomy_ready", lambda: True)

    def sold(query, category_id):
        if isinstance(state["sold"], Exception):
            raise state["sold"]
        return list(state["sold"])
    monkeypatch.setattr(pricing, "_rows_sold", sold)
    monkeypatch.setattr(pricing, "_rows_active", lambda q, c: list(state["active"]))
    return state


def test_sold_prices_come_first_with_a_median_a_range_dates_and_links(market):
    market["sold"] = _rows("sold", 1150, 1210, 1095, 1180) + \
        _rows("sold", 24000, title="1986 Fleer Michael Jordan #57 PSA 10 GEM MINT")
    market["active"] = _rows("active", 1500, 1600, 1700)
    got = pricing.comps(JORDAN, "261328")
    assert got.basis == "sold" and got.count == 4
    assert got.sold_count == 4 and got.active_count == 3 and got.excluded == 1
    assert got.low <= got.estimate <= got.high and 1095 <= got.estimate <= 1210
    assert all(c.kind == "sold" for c in got.sample)       # never blended
    assert got.sample[0].date >= got.sample[-1].date
    assert all(c.url.startswith("https://www.ebay.com/itm/") for c in got.sample)
    assert "LH_Sold=1" in got.search_url
    assert got.query == "1986 Fleer Michael Jordan #57 PSA 9"


def test_asking_prices_stand_in_only_when_sales_are_too_few_and_say_so(market):
    market["sold"] = _rows("sold", 1150, 1210)
    market["active"] = _rows("active", 1500, 1600, 1700)
    got = pricing.comps(JORDAN, "261328")
    assert got.basis == "active" and got.count == 3 and got.sold_count == 2
    assert all(c.kind == "active" for c in got.sample)


def test_too_few_exact_matches_is_not_a_market(market):
    market["sold"] = _rows("sold", 1150)
    got = pricing.comps(JORDAN, "261328", catalog_estimate=None, ai_estimate=900.0)
    assert got.basis == "ai" and got.estimate is None
    assert "only 1 exact match" in got.note


def test_a_catalogue_estimate_is_labelled_as_one(market):
    got = pricing.comps(CHARIZARD, "183454", catalog_estimate=310.0,
                        catalog_source="tcgdex")
    assert got.basis == "catalog" and got.catalog_estimate == 310.0
    assert got.catalog_source == "tcgdex"


def test_a_failed_search_is_a_source_that_said_nothing(market):
    market["sold"] = RuntimeError("eBay is down")
    market["active"] = _rows("active", 1500, 1600, 1700)
    got = pricing.comps(JORDAN, "261328")
    assert got.basis == "active"
    assert "sold prices could not be checked" in got.note


def test_without_ebay_credentials_nothing_is_searched(monkeypatch):
    monkeypatch.setattr(config, "taxonomy_ready", lambda: False)
    monkeypatch.setattr(pricing, "_rows_sold", lambda *a: pytest.fail("searched"))
    got = pricing.comps(JORDAN, "261328", ai_estimate=900.0)
    assert got.basis == "ai"
    assert "not configured" in got.note


def test_the_accounts_strategy_picks_from_the_measured_range(market):
    market["sold"] = _rows("sold", 1000, 1100, 1200, 1300, 1400)
    got = pricing.comps(JORDAN, "261328")
    assert pricing.pick(got, "") == got.estimate
    assert pricing.pick(got, "quick_flip") == got.low
    assert pricing.pick(got, "long_sale") == got.high
    assert pricing.pick(pricing.comps(CHARIZARD, "183454", catalog_estimate=300.0)) is None


def test_outliers_past_three_times_the_median_are_left_out(market):
    market["sold"] = _rows("sold", 1100, 1150, 1200, 1250, 1300, 9000, 150)
    got = pricing.comps(JORDAN, "261328")
    assert got.count == 5 and got.excluded == 2
    assert got.high < 2000


# --- the draft's price ----------------------------------------------------------

def _draft(price=None) -> Listing:
    return Listing(title="1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT",
                   price=price, category_id="261328", card=JORDAN.model_copy(deep=True))


def test_a_typed_price_stands_to_the_cent(market):
    market["sold"] = _rows("sold", 1150, 1210, 1095)
    listing = _draft(price=1150.0)
    assert service.price(listing, seller_price=999.99, google_price=25000.0)
    assert listing.price == 999.99
    assert listing.card.comps.basis == "sold"     # the comps are still shown


def test_an_inflated_draft_price_comes_down_to_this_cards_sales(market):
    """Google saw "Michael Jordan Fleer PSA" and answered with the PSA 10.
    Exact sales of the PSA 9 say otherwise, and the note says which."""
    market["sold"] = _rows("sold", 1150, 1210, 1095)
    listing = _draft(price=25000.0)
    assert service.price(listing, google_price=25000.0)
    assert 1000 < listing.price < 1300
    assert any("exact-match sold prices" in m for m in listing.missing_info)


def test_a_draft_price_inside_the_market_is_left_alone(market):
    market["sold"] = _rows("sold", 1150, 1210, 1095)
    listing = _draft(price=1199.0)
    service.price(listing)
    assert listing.price == 1199.0


def test_googles_figure_only_fills_a_blank_and_never_raises(market):
    listing = _draft(price=None)
    service.price(listing, google_price=1200.0)
    assert listing.price and 1100 < listing.price <= 1200
    assert any("AI estimate" in m for m in listing.missing_info)
    listing = _draft(price=800.0)
    service.price(listing, google_price=25000.0)
    assert listing.price == 800.0


def test_anything_but_a_single_card_is_left_to_the_general_pricing(market):
    assert service.price(Listing(title="Levi's 501", price=40.0)) is False
    lot = Listing(title="Lot of 50 Pokemon cards", price=40.0,
                  card=CardRecord(route="sealed_or_lot", kind="lot", subject="Pokemon"))
    assert service.price(lot) is False
    assert lot.price == 40.0
