"""Google's resale range holds a draft's price UP; it never pulls it down.

When Google image search (AI Mode) became the primary price, its range
replaced the draft's own number in either direction, and the eBay comps and
the research pass stood down whenever it answered. Prices across the board
went out about $100 under what the items sell for: Google's "used" range is
wide and pulled low by worn, incomplete and lesser versions, and Quick Flip
lands on its very bottom.

Every other step that touches a draft's price only ever raises it. This pins
Google to the same rule, and pins the comps to running after it:

  * a draft already above Google's point keeps its price;
  * a draft under it (or with none) is raised to it;
  * the eBay comps still run after Google, and still overrule a draft far
    under the market, which is what catches a low Google range;
  * the retail-tag floor is capped by the HIGHER of the two markets, not
    pulled down to Google's;
  * the identify prompt treats Google's range as a floor, not a box.
"""
from __future__ import annotations

import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from backend import main  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services.listing_prompt import google_block  # noqa: E402


def _google(low=40.0, high=60.0, **extra) -> dict:
    return {"status": "done", "identified": "Pyrex Butterprint 403",
            "summary": "A bowl.", "used_low": low, "used_high": high,
            "at": time.time(), **extra}


def _bowl(**fields) -> Listing:
    base = {"title": "Pyrex Butterprint 403 Mixing Bowl", "price": 12.0,
            "condition": "USED_EXCELLENT", "images": ["img_000.jpg"]}
    base.update(fields)
    return Listing(**base)


@pytest.fixture
def comps(monkeypatch):
    """The eBay comps, answering whatever `answer` holds."""
    answer: dict = {}
    calls: list[str] = []
    monkeypatch.setattr(main, "DRAFT_PRICE_COMPS", True)
    monkeypatch.setattr(main.config, "taxonomy_ready", lambda: True)
    monkeypatch.setattr(main, "_load_prefs", lambda uid: {})

    def suggest(query, **kwargs):
        calls.append(query)
        return {"suggestion": dict(answer) if answer else None}

    monkeypatch.setattr(main.pricing, "suggest", suggest)
    return answer, calls


# --- Google alone -----------------------------------------------------------

def test_a_draft_above_googles_point_keeps_its_price():
    listing = _bowl(price=159.99)
    got = main._price_from_google(listing, _google(), "")
    assert listing.price == 159.99
    # Still reported, so the retail floor can be capped by it.
    assert got == {"price": 49.99, "low": 40.0, "high": 60.0}


def test_a_draft_under_googles_point_is_raised_to_it():
    listing = _bowl(price=12.0)
    main._price_from_google(listing, _google(), "")
    assert listing.price == 49.99


def test_a_draft_with_no_price_takes_googles_point():
    listing = _bowl(price=None)
    main._price_from_google(listing, _google(), "long_sale")
    assert listing.price == 59.99


def test_quick_flip_is_a_low_floor_not_a_low_price():
    """Quick Flip lands on the bottom of Google's range, which is the case
    that went out cheapest. It may raise a draft to $40; it may not take a
    $90 draft down to it."""
    listing = _bowl(price=89.99)
    main._price_from_google(listing, _google(), "quick_flip")
    assert listing.price == 89.99


# --- the whole chain --------------------------------------------------------

def test_the_comps_still_run_after_google_and_catch_a_low_range(comps):
    answer, calls = comps
    # Google says $8-$12 used; the market asks $150-$250 for the same bowl.
    answer.update({"price": 199.99, "low": 150.0, "high": 250.0, "count": 20,
                   "basis": "Live asking prices on eBay"})
    listing = _bowl(price=None)

    main._price_draft(listing, _google(8.0, 12.0), uid=None)

    assert calls, "the comps never ran because Google had answered"
    assert listing.price == 199.99


def test_the_comps_leave_a_fair_draft_alone(comps):
    answer, _ = comps
    answer.update({"price": 54.99, "low": 45.0, "high": 65.0, "count": 20})
    listing = _bowl(price=159.99)

    main._price_draft(listing, _google(), uid=None)

    assert listing.price == 159.99


def test_without_comps_googles_floor_still_applies(comps):
    listing = _bowl(price=12.0)
    main._price_draft(listing, _google(), uid=None)
    assert listing.price == 49.99


def test_the_tag_floor_is_capped_by_the_higher_market(comps):
    """A new item's tag floor is capped by what it actually sells for. A low
    Google range must not drag that cap below what the comps found."""
    answer, _ = comps
    answer.update({"price": 89.99, "low": 80.0, "high": 120.0, "count": 20})
    listing = _bowl(condition="NEW", price=None, retail_price=300.0)
    found = _google(new_low=20.0, new_high=30.0)

    main._price_draft(listing, found, uid=None)

    # 45% of $300 is $135, capped at the comps' $120 high -- not Google's $30.
    assert listing.price == main.charm_price(120.0)


# --- the prompt -------------------------------------------------------------

def test_the_prompt_makes_googles_range_a_floor_not_a_box():
    block = google_block(_google())
    assert "never price below it" in block
    assert "inside the range" not in block
    assert "go above its range" in block
