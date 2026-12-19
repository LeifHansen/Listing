"""What THIS card sells for: comps for the same card, and nothing else.

A keyword search for "1986 Fleer Michael Jordan #57 PSA 9" comes back full
of PSA 10s, PSA 8s, raw copies, the sticker, reprints, lots and break spots --
and the median of that is the price of none of them. A generic comp check
that only RAISES a draft's price makes it worse: one mismatched PSA 10 in the
results lifts the floor of a PSA 8. So a card's comps are FILTERED to the
card before anything is measured:

  * the same player or character, and the same card number wherever both
    have one -- a different "#" is a different card;
  * the same grader and the same grade for a slab; no slab at all for a raw
    card (a raw card is never priced off graded sales, or the reverse);
  * the same printing: a base card is not priced off refractors, holos,
    1st editions, autographs, serial-numbered parallels or other languages,
    and a parallel is not priced off the base card;
  * never a lot, a reprint, a custom, a proxy, a digital card or a break.

What survives is kept apart by KIND of evidence -- what sold (eBay's
Marketplace Insights, when this app is approved for it), what is asking
(live listings), what a catalogue estimates and what the AI estimated -- and
the seller sees which one a price came from, with the sample size, the dates
and the listings themselves. PSA supplies no sale data, and nothing here says
it does.
"""
from __future__ import annotations

import re
import statistics
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import quote_plus

from ... import config
from ...config import log
from ...models import CardComp, CardComps, CardRecord
from ..experts.cards import recognition as rec

MIN_COMPS = 3          # fewer than this is an anecdote, not a market
SAMPLE = 8

_EXCLUDE = re.compile(
    r"\b(lots?|reprints?|rp|custom|proxy|replica|facsimile|digital|fan\s?art|"
    r"u\s?pick|you\s?pick|pick\s+your|choose|complete\s+set|team\s+set|"
    r"break|case\s+break|spot|packs?|box(?:es)?|booster|sealed|"
    r"read\s+description|see\s+description)\b", re.I)
_GRADER_WORDS = re.compile(r"\b(psa|bgs|bvg|bccg|cgc|csg|sgc|tag|hga|isa|gma|ksa|beckett)\b", re.I)
_GRADE_AFTER = r"\b{grader}\s*(?:[a-z\-]+\s+){{0,3}}?(10|[1-9](?:\.5)?)\b"
_PARALLEL_WORDS = ("refractor", "prizm", "holo", "foil", "parallel", "gold", "silver",
                   "/10", "/25", "/49", "/50", "/75", "/99", "/150", "/199", "/250")
_LANGUAGES = ("japanese", "korean", "chinese", "german", "french", "italian",
              "spanish", "portuguese")


def _fold(text) -> str:
    return rec.fold(text)


def _t(text) -> str:
    """A listing title for matching: lower case, accents off, and the
    punctuation a card's identity lives in KEPT -- "#57", "9.5", "/99",
    "4/102" -- which rec.fold, built for comparing names, drops."""
    import unicodedata
    s = unicodedata.normalize("NFKD", str(text or ""))
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    s = re.sub(r"[^a-z0-9#./&\- ]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def query_for(card: CardRecord) -> str:
    """The eBay search for this card -- the words a buyer types, in the
    order the title rule writes them."""
    data = card.model_dump()
    number = rec.card_number(card.card_number)
    if card.category == "sports" or card.category == "non_sport":
        parts = [rec.year_of(card.year) or card.year, card.set or card.manufacturer,
                 card.subject, f"#{number}" if number else "", card.parallel]
    else:
        parts = [card.subject, number, card.set, card.parallel,
                 "1st Edition" if card.first_edition else ""]
    if card.kind == "graded" and card.grader and rec.grade_value(data):
        parts += [card.grader, rec.grade_value(data)]
    return " ".join(p for p in parts if p).strip()[:120]


def _number_forms(number: str) -> list[str]:
    key = rec._number_key(number)
    if not key:
        return []
    head = key.split("/")[0]
    return list(dict.fromkeys([key, head]))


def same_card(card: CardRecord, title: str) -> tuple[bool, str]:
    """Whether a listing title is a comp for this card, and if not, why."""
    t = _t(title)
    if not t:
        return False, "no title"
    if _EXCLUDE.search(t):
        return False, "lot, reprint or other non-single"
    subject = _fold(card.subject)
    if subject:
        words = [w for w in subject.split() if len(w) > 1 and w not in ("jr", "sr", "ii", "iii")]
        # The surname for a player; every word for a character or card name.
        need = words[-1:] if card.category == "sports" and len(words) > 1 else words
        if not all(w in _fold(title).split() for w in need):
            return False, "a different player or card"
    number = rec.card_number(card.card_number)
    if number:
        forms = _number_forms(number)
        numbers_in_title = re.findall(r"#\s*([a-z0-9\-]+)", t)
        if numbers_in_title and not any(rec._number_key(n) in forms or
                                        rec._number_key(n).split("/")[0] in forms
                                        for n in numbers_in_title):
            return False, "a different card number"
        if "/" in rec._number_key(number):
            # A card game's number is a fraction of its set ("4/102"), and a
            # different set size is a different set: Base Set 2's 4/130.
            fractions = re.findall(r"(?<![\d/])(\d{1,3})\s*/\s*(\d{2,3})(?![\d/])", t)
            if fractions and not any(rec.same_card_number(f"{a}/{b}", number)
                                     for a, b in fractions):
                return False, "a different card number"
    year = rec.year_of(card.year)
    years = re.findall(r"(?<!\d)(19\d\d|20[0-4]\d)(?!\d)", t)
    if year and years and not any(abs(int(y) - int(year)) <= 1 for y in years):
        return False, "a different year"
    graders = {g.upper() for g in _GRADER_WORDS.findall(t)}
    if card.kind == "graded":
        grader = card.grader.upper()
        if graders and grader not in graders and not (grader == "BGS" and "BECKETT" in graders):
            return False, "a different grading company"
        if grader not in graders and not (grader == "BGS" and "BECKETT" in graders):
            return False, "not graded by the same company"
        grade = rec.grade_value(card.model_dump())
        found = re.findall(_GRADE_AFTER.format(grader=re.escape(grader.lower())), t)
        if grade and grade != "Authentic":
            if not found or grade not in found:
                return False, "a different grade"
    elif card.kind == "raw":
        if graders and re.search(r"\b(psa|bgs|sgc|cgc|beckett|csg|tag)\s*(?:[a-z\-]+\s+){0,3}?\d", t):
            return False, "a graded card"
    parallel = _fold(card.parallel)
    if parallel:
        key = next((w for w in parallel.split() if len(w) > 2), "")
        if key and key not in t:
            return False, "not the same parallel"
    else:
        # A word in the card's own set or maker name is not a variant: every
        # base Panini Prizm card's title says "Prizm".
        own = _t(" ".join([card.set, card.subset, card.manufacturer]))
        for word in _PARALLEL_WORDS:
            if not word.startswith("/") and re.search(r"\b" + word + r"\b", own):
                continue
            if word.startswith("/"):
                if re.search(r"(?<![\d/])" + re.escape(word) + r"\b", t) and not (
                        number and word in number):
                    return False, "a numbered parallel"
            elif re.search(r"\b" + word + r"\b", t):
                return False, "a parallel or variant"
    if "reverse" in t and "reverse" not in parallel:
        return False, "a reverse holo"
    first = "1st edition" in t or "first edition" in t
    if first != bool(card.first_edition):
        return False, "1st edition differs"
    auto = bool(re.search(r"\b(auto|autograph|autographed|signed)\b", t))
    if auto != bool(card.autograph):
        return False, "autograph differs"
    language = _fold(card.language)
    if language and language != "english":
        if language not in t:
            return False, "a different language"
    elif any(lang in t for lang in _LANGUAGES):
        return False, "a different language"
    return True, ""


def _rows_active(query: str, category_id: str) -> list[dict]:
    import httpx

    from .. import pricing
    resp = httpx.get(
        f"{config.EBAY_API_BASE}/buy/browse/v1/item_summary/search",
        params=pricing._search_params(query, category_id or None, None, None,
                                      "FIXED_PRICE", 100),
        headers=pricing._buy_api_headers(), timeout=20)
    resp.raise_for_status()
    rows = []
    for it in resp.json().get("itemSummaries", []) or []:
        try:
            price = float((it.get("price") or {}).get("value"))
        except (TypeError, ValueError):
            continue
        rows.append({"title": str(it.get("title") or "")[:160], "price": price,
                     "url": str(it.get("itemWebUrl") or ""),
                     "date": str(it.get("itemCreationDate") or "")[:10], "kind": "active"})
    return rows


def _rows_sold(query: str, category_id: str) -> list[dict]:
    import httpx

    from .. import pricing
    from ..taxonomy import _app_token
    if not pricing.insights_enabled():
        return []
    try:
        token = _app_token(pricing.INSIGHTS_SCOPE)
    except httpx.HTTPStatusError as exc:
        status = getattr(exc.response, "status_code", None)
        if status in (400, 401, 403):
            pricing._deny_insights(status)
            return []
        raise
    resp = httpx.get(
        f"{config.EBAY_API_BASE}/buy/marketplace_insights/v1_beta/item_sales/search",
        params=pricing._search_params(query, category_id or None, None, None,
                                      "FIXED_PRICE|AUCTION", 100),
        headers=pricing._buy_api_headers(token), timeout=20)
    if resp.status_code in (401, 403):
        pricing._deny_insights(resp.status_code)
        return []
    resp.raise_for_status()
    rows = []
    for it in (resp.json() or {}).get("itemSales") or []:
        if not isinstance(it, dict):
            continue
        try:
            price = float((it.get("lastSoldPrice") or {}).get("value"))
        except (TypeError, ValueError):
            continue
        rows.append({"title": str(it.get("title") or "")[:160], "price": price,
                     "url": str(it.get("itemWebUrl") or ""),
                     "date": str(it.get("lastSoldDate") or "")[:10], "kind": "sold"})
    return rows


def measure(card: CardRecord, rows: list[dict]) -> tuple[list[dict], int]:
    """The rows that are this card, with outliers past 3x either side of
    their median dropped; and how many were left out as another card."""
    kept, excluded = [], 0
    for row in rows:
        if not row.get("price") or row["price"] <= 0:
            continue
        ok, _ = same_card(card, row.get("title", ""))
        if ok:
            kept.append(row)
        else:
            excluded += 1
    if len(kept) >= 5:
        mid = statistics.median(r["price"] for r in kept)
        trimmed = [r for r in kept if mid / 3 <= r["price"] <= mid * 3]
        excluded += len(kept) - len(trimmed)
        kept = trimmed
    return kept, excluded


def _spread(prices: list[float]) -> tuple[float, float, float]:
    prices = sorted(prices)
    if len(prices) >= 4:
        q1, _, q3 = statistics.quantiles(prices, n=4)
    else:
        q1, q3 = prices[0], prices[-1]
    return round(statistics.median(prices), 2), round(q1, 2), round(q3, 2)


def search_url(query: str, sold: bool) -> str:
    return ("https://www.ebay.com/sch/i.html?_nkw=" + quote_plus(query)
            + ("&LH_Sold=1&LH_Complete=1" if sold else "&LH_BIN=1"))


def comps(card: CardRecord, category_id: str = "", *,
          catalog_estimate: Optional[float] = None, catalog_source: str = "",
          ai_estimate: Optional[float] = None) -> CardComps:
    """This card's market, by kind of evidence. Never raises: a source that
    fails is a source that said nothing, and `note` says which."""
    query = query_for(card)
    out = CardComps(query=query, catalog_estimate=catalog_estimate,
                    catalog_source=catalog_source, ai_estimate=ai_estimate,
                    checked_at=datetime.now(timezone.utc).isoformat(timespec="seconds"))
    if not query or not card.subject:
        out.note = "Not enough is known about this card to look for comparable sales."
        return out
    notes = []
    sold, active = [], []
    if config.taxonomy_ready():
        try:
            sold = _rows_sold(query, category_id)
        except Exception as exc:  # noqa: BLE001
            log.info("card comps: sold search failed: %s", type(exc).__name__)
            notes.append("sold prices could not be checked")
        try:
            active = _rows_active(query, category_id)
        except Exception as exc:  # noqa: BLE001
            log.info("card comps: active search failed: %s", type(exc).__name__)
            notes.append("live listings could not be checked")
    else:
        notes.append("eBay market data is not configured on this server")
    sold_kept, sold_out = measure(card, sold)
    active_kept, active_out = measure(card, active)
    out.sold_count, out.active_count = len(sold_kept), len(active_kept)
    out.excluded = sold_out + active_out
    chosen, basis = [], ""
    if len(sold_kept) >= MIN_COMPS:
        chosen, basis = sold_kept, "sold"
    elif len(active_kept) >= MIN_COMPS:
        chosen, basis = active_kept, "active"
    if chosen:
        out.estimate, out.low, out.high = _spread([r["price"] for r in chosen])
        out.count = len(chosen)
        out.basis = basis
        recent = sorted(chosen, key=lambda r: r.get("date") or "", reverse=True)
        out.sample = [CardComp(title=r["title"], price=round(r["price"], 2),
                               date=r.get("date", ""), url=r.get("url", ""),
                               kind=r["kind"]) for r in recent[:SAMPLE]]
        out.search_url = search_url(query, basis == "sold")
    elif catalog_estimate:
        out.basis = "catalog"
        out.search_url = search_url(query, False)
    elif ai_estimate:
        out.basis = "ai"
        out.search_url = search_url(query, False)
    if not chosen:
        found = len(sold_kept) + len(active_kept)
        notes.append(f"only {found} exact match{'es' if found != 1 else ''} on eBay"
                     if found else "no exact matches on eBay")
    out.note = "; ".join(notes)[:400]
    return out


def pick(comps_: CardComps, strategy: str = "") -> Optional[float]:
    """The list price the account's strategy takes from measured comps:
    the low end for a quick flip, the high end for a long sale, the median
    otherwise. None when there are no measured comps."""
    if comps_.basis not in ("sold", "active") or comps_.estimate is None:
        return None
    if strategy == "quick_flip" and comps_.low:
        return comps_.low
    if strategy == "long_sale" and comps_.high:
        return comps_.high
    return comps_.estimate
