"""The trading-card expert: graded slabs, raw cards, lots and sealed product.

The manifest, as for art and denim: the name, the score, and which text goes
at which stage. What the expert KNOWS is in the modules beside it -- `rules`
(prompt text), `match` (is it a card, and which of the seven roads it takes),
`recognition` (cert numbers, grades, card numbers, titles, conflicts) and
`conditions` (eBay's graded/ungraded descriptors, from eBay's own lists).

The network half -- the PSA certificate lookup, the optional Ximilar
recogniser, the card catalogues, the comps -- lives in services/cards, not
here: this package is imported by the registry that assembles every prompt in
the app, and it stays readable with nothing installed (see
test_a_rule_can_be_read_without_the_sdk.py).

Appended LAST to registry.EXPERTS, so with routing off every prompt keeps the
denim and art text exactly where it was and carries this expert's rules after
them. The additions are listed in
test_the_experts_assemble_the_same_prompt_they_replaced.ADDED.
"""
from __future__ import annotations

from ..base import Stage
from . import match as _match
from .rules import (
    CARD_ASPECTS_RULE,
    CARD_GROUPING_RULE,
    CARD_IDENTIFY_RULE,
    CARD_TAG_SCAN_RULE,
    CARD_TRANSCRIBE_LINES,
    CARD_TRANSCRIBE_RULES,
)

name = "cards"

_BY_STAGE = {
    Stage.IDENTIFY: CARD_IDENTIFY_RULE,
    Stage.TAG_SCAN: CARD_TAG_SCAN_RULE,
    Stage.TRANSCRIBE_LINES: CARD_TRANSCRIBE_LINES,
    Stage.TRANSCRIBE_RULES: CARD_TRANSCRIBE_RULES,
    Stage.ASPECTS: CARD_ASPECTS_RULE,
    # Cards change the COUNT of items in a pile in both directions: a card's
    # back looks like every other back in its set, and two slabs of the same
    # card are two items. Grouping is unroutable, so this rides every call.
    Stage.GROUPING: CARD_GROUPING_RULE,
}


def matches(listing, observations: str = "") -> float:
    return _match.matches(listing, observations)


def rules(stage: Stage) -> str:
    return _BY_STAGE.get(stage, "")
