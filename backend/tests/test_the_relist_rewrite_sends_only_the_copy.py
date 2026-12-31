"""The relist rewrite shows the AI the listing's copy and nothing else
(audit AI-10).

claude_ai.fresh_copy writes a new title and description for an item being
ended and put back up. It used to send the whole listing minus a short list
of bookkeeping keys, so the seller's eBay username and account id, the eBay
listing id and link, the SKU, what the seller paid and what it sold for all
went to the AI provider with it -- none of which a rewrite of the wording
needs, and any field added to the listing later would have gone too. It now
sends an allow-list: the copy and the facts the copy states.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

pytest.importorskip("pydantic")
# services/claude_ai imports the Anthropic SDK, which the lint job does not
# install; the full suite (smoke) runs this file with it.
pytest.importorskip("anthropic")

from backend.models import ItemSpecific, Listing  # noqa: E402
from backend.services import claude_ai  # noqa: E402

PRIVATE = {
    "ebay_account": "thrifty-handle-77",
    "ebay_account_id": "ACCT-5550199",
    "ebay_listing_id": "305512345678",
    "sku": "BIN-14-SHELF-3",
    "view_url": "https://www.ebay.com/itm/305512345678",
}


def _listing() -> Listing:
    return Listing(
        title="Vintage Pyrex Butterprint Mixing Bowl 401 Turquoise",
        description="A 1.5 pint Pyrex 401 bowl in turquoise Butterprint.",
        brand="Pyrex", condition="USED_GOOD",
        condition_description="Light utensil marks inside.",
        category_suggestion="Home & Garden > Kitchenware > Bowls",
        item_specifics=[ItemSpecific(name="Color", value="Turquoise")],
        price=34.0, purchase_price=2.5, sold_price=41.75,
        images=["a.jpg", "b.jpg"], **PRIVATE)


@pytest.fixture()
def prompts(monkeypatch):
    sent: list[str] = []

    def create(**kwargs):
        sent.append(kwargs["messages"][0]["content"])
        answer = {"title": "Pyrex 401 Butterprint Bowl Turquoise 1.5 Pint",
                  "description": "Turquoise Butterprint, 1.5 pint. " * 60}
        return SimpleNamespace(
            stop_reason="end_turn",
            content=[SimpleNamespace(type="text", text=json.dumps(answer))])

    client = SimpleNamespace(messages=SimpleNamespace(create=create))
    monkeypatch.setattr(claude_ai, "_client", lambda: client)
    return sent


def test_the_rewrite_is_shown_the_copy(prompts):
    out = claude_ai.fresh_copy(_listing())

    assert out["title"] and out["description"]
    [prompt] = prompts
    for fact in ("Vintage Pyrex Butterprint Mixing Bowl 401 Turquoise",
                 "1.5 pint Pyrex 401 bowl", "Light utensil marks inside.",
                 "Kitchenware", "Turquoise", "Pyrex", "USED_GOOD"):
        assert fact in prompt


def test_the_account_and_the_money_stay_on_the_server(prompts):
    claude_ai.fresh_copy(_listing())

    [prompt] = prompts
    for name, value in PRIVATE.items():
        assert value not in prompt, name
    for word in ("purchase_price", "sold_price", "price", "2.5", "41.75",
                 "a.jpg", "images"):
        assert f'"{word}"' not in prompt and f": {word}" not in prompt, word


def test_a_field_added_to_the_listing_later_is_not_sent_by_default(prompts):
    """An allow-list, not a deny-list: what the rewrite is shown is named."""
    claude_ai.fresh_copy(_listing())

    [prompt] = prompts
    shown = json.loads(prompt.split("as JSON:\n\n", 1)[1].split("\n\nRules:")[0])
    assert set(shown) <= set(claude_ai.RELIST_FIELDS)
