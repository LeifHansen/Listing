"""The trading-card pass: what only a card has, looked up where it is kept.

The card EXPERT (services/experts/cards) is pure: rule text for the prompts,
a scorer that says whether an item is a card, and the arithmetic of card
numbers, cert numbers, grades and titles. Everything here is the part that
talks to the outside world or reads pixels, kept apart so the expert stays
importable without the SDKs (test_a_rule_can_be_read_without_the_sdk):

  psa       PSA's certificate API -- one cert number in, PSA's record out
  ximilar   the optional collectibles recogniser, for raw cards
  catalogs  TCGdex (Pokemon) and Scryfall (Magic): what a printing is
  pricing   comps for THIS card -- same player, set, number, grader, grade
  imaging   crops of a slab's label and a card's number band, blur/glare
  build     merges every source into the draft's CardRecord, no network
  service   the pass itself, run from the identify and bulk pipelines

Nothing in this package runs for an item the card scorer does not already
think is a card: a coffee mug never costs a PSA call.
"""
