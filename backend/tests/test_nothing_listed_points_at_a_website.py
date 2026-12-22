"""No listing leaves this app pointing at a website, whatever the AI wrote.

test_a_description_never_carries_a_link pins what the model is TOLD. This pins
what happens when it does it anyway.
"""
from __future__ import annotations

import pytest

from backend.models import Listing
from backend.services import ebay_trading, listing_sync, offsite, taxonomy

OWN = "Johnston & Murphy Vintage Slub Polo"
KEEP = "Soft slub knit in indigo."


@pytest.mark.parametrize("bad", [
    "See more at https://www.johnstonmurphy.com/polo?x=1.",
    "Details at www.johnstonmurphy.com.",
    "It retails on johnstonmurphy.com for $79.50.",
    "The brand's website lists it at $79.50.",
    "Currently sold online for $79.50.",
    "Similar shirts are listed on Poshmark.",
    "Visit our store for more.",
    "Google the style number.",
    "Go to mystore dot com.",
    "Write to me@shop.com for photos.",
    "Follow @myshop for more.",
    "Scan the QR code on the tag.",
])
def test_the_sentence_goes_and_the_rest_stays(bad):
    assert offsite.clean_prose(f"{KEEP} {bad} Size 2XL.", OWN) == f"{KEEP} Size 2XL."


@pytest.mark.parametrize("fine", [
    "Style number 74-3988, size 2XL, original retail price $79.50.",
    "Tag still attached.Store it flat. Made in the U.S.A. by St. John.",
    "Measures 9.5 in. by 12.5 in. and weighs 10 oz.",
    "Amazon Kindle Paperwhite with a Google Pixel case.",
    "A Facebook logo hoodie, 2 @ one price. Net weight 3 oz.",
    "In line with the seam, 100% cotton. Visit-ready travel polo.",
    "<p>Plain <b>HTML</b></p>",
])
def test_ordinary_copy_is_untouched(fine):
    assert offsite.clean_prose(fine, OWN) == fine


def test_a_label_line_loses_only_the_clause():
    text = "Key Details:\nMarkings: size 2XL, johnstonmurphy.com, RN 1234\nWebsite: x.com\nSize: 2XL"
    assert offsite.clean_prose(text, OWN) == (
        "Key Details:\nMarkings: size 2XL, RN 1234\nSize: 2XL")


def test_a_name_that_is_a_domain_survives_as_a_name():
    assert offsite.clean_short("Pets.com Sock Puppet") == "Pets Sock Puppet"
    assert offsite.clean_prose("A Pets.com puppet. New.", "Pets Sock Puppet") == (
        "A Pets puppet. New.")


def test_markup_keeps_its_pictures_and_loses_its_links():
    html = ('<p>Nice polo.</p><img src="https://i.ebayimg.com/a.jpg">'
            '<p><a href="https://x.com">Polo</a> photos. Visit our website.</p>')
    assert offsite.clean_prose(html, OWN) == (
        '<p>Nice polo.</p><img src="https://i.ebayimg.com/a.jpg">'
        '<p>Polo photos.</p>')


def _polo(**over):
    return Listing(**{
        "title": "Slub Polo www.x.com", "price": 41.99,
        "description": f"{KEEP} See johnstonmurphy.com.",
        "condition_description": "New. Tag shows www.x.com.",
        "item_specifics": [{"name": "Size", "value": "2XL"},
                           {"name": "Website", "value": "x.com"},
                           {"name": "Model", "value": "https://x.com/1"}],
        **over})


def test_an_old_draft_is_cleaned_on_its_way_to_ebay(monkeypatch):
    sent = {}
    monkeypatch.setattr(taxonomy, "sanitize_specifics", lambda _l: None)

    def create(_token, listing, urls, **kw):
        sent["xml"] = ebay_trading.build_add_item(listing, urls)[1]
        return {"listing_id": "1"}
    monkeypatch.setattr(ebay_trading, "create_listing", create)
    listing_sync.create_on_ebay("t", _polo(), [],
                                creds={"ship_from_postal": "10001"})
    xml = sent["xml"].lower()
    assert ".com" not in xml and "website" not in xml
    assert "2xl" in xml and "soft slub knit" in xml


def test_a_revise_cleans_only_what_it_sends(monkeypatch):
    monkeypatch.setattr(taxonomy, "sanitize_specifics", lambda _l: None)
    monkeypatch.setattr(ebay_trading, "revise_listing", lambda *a, **k: {})
    polo = _polo()
    polo.dirty_fields = ["description"]
    listing_sync.push_edit("t", polo)
    assert polo.description == KEEP
    assert "www.x.com" in polo.title


def test_what_the_ai_writes_is_cleaned_as_it_arrives():
    claude_ai = pytest.importorskip("backend.services.claude_ai")
    draft = claude_ai._to_listing(
        {"title": "Slub Polo", "description": f"{KEEP} See x.com."}, [])
    assert draft.description == KEEP
