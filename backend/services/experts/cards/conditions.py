"""A card's condition, in eBay's two steps, chosen from eBay's own lists.

In the single-card categories eBay takes no "Used": a card is GRADED or
UNGRADED, and each of those needs descriptors (models.ConditionDescriptor). A
graded card names its grading service and its grade, and may carry its
certification number; an ungraded card names its card condition.

Every id written here comes out of the category's own metadata
(taxonomy.item_conditions), matched by NAME: the grader "PSA" is the value
whose name ends "(PSA)", the grade "9" is the value named "9", the condition
"Excellent" is the value whose name says "Excellent". Nothing is a hardcoded
value id, and nothing is guessed -- a grader or grade eBay's list does not
carry is left unanswered, and the preflight asks the seller.

The two condition ids (2750 Graded, 4000 Ungraded) and the four descriptor
ids (27501 grader, 27502 grade, 27503 certification number, 40001 card
condition) are eBay's documented constants; each is still looked up in the
metadata, and found by its name when the id is not there.

Pure standard library: see experts/base.
"""
from __future__ import annotations

from typing import Optional

from .recognition import clean_cert, fold, grade_value, grader_key

GRADED_CONDITION_ID = "2750"
UNGRADED_CONDITION_ID = "4000"
GRADER_DESCRIPTOR_ID = "27501"
GRADE_DESCRIPTOR_ID = "27502"
CERT_DESCRIPTOR_ID = "27503"
CARD_CONDITION_DESCRIPTOR_ID = "40001"

# The buckets the card pass may propose for a raw card, best first. The CCG
# categories word them as play wear ("Lightly Played (Excellent)"), which
# still carries the bucket's word -- so they match by that word.
RAW_BUCKETS = ("Near Mint or Better", "Excellent", "Very Good", "Poor")
_BUCKET_WORDS = {"Near Mint or Better": "near mint", "Excellent": "excellent",
                 "Very Good": "very good", "Poor": "poor"}


def raw_bucket(value) -> str:
    """One of RAW_BUCKETS for whatever words the read used, or ""."""
    v = fold(value)
    if not v:
        return ""
    for bucket, word in _BUCKET_WORDS.items():
        if word in v:
            return bucket
    if v in ("nm", "mint", "nm mt", "near mint"):
        return "Near Mint or Better"
    if v in ("ex", "lp", "lightly played"):
        return "Excellent"
    if v in ("vg", "mp", "moderately played"):
        return "Very Good"
    if v in ("hp", "damaged", "heavily played"):
        return "Poor"
    return ""


def conservative_bucket(proposed: str, photo_issues=()) -> str:
    """The bucket to PROPOSE, never higher than the photos can support.

    Near Mint is a claim about both faces of the card under clear light. With
    the back missing, or glare or blur over the surface, the photos cannot
    support it, so the proposal drops to Excellent. The seller confirms either
    way; this only decides which answer they are shown first."""
    bucket = raw_bucket(proposed)
    if not bucket:
        return ""
    issues = {fold(i) for i in photo_issues or ()}
    if bucket == "Near Mint or Better" and issues & {"back missing", "glare",
                                                     "blur", "too far",
                                                     "cropped"}:
        return "Excellent"
    return bucket


def _condition(conditions, cid: str, word: str) -> Optional[dict]:
    """The category's condition entry for `cid`, or the one labelled `word`."""
    for c in conditions or []:
        if isinstance(c, dict) and str(c.get("id") or "") == cid:
            return c
    for c in conditions or []:
        if isinstance(c, dict) and fold(c.get("label")) == word:
            return c
    return None


def _descriptor(meta, did: str, *names: str) -> Optional[dict]:
    for d in meta or []:
        if isinstance(d, dict) and str(d.get("id") or "") == did:
            return d
    for d in meta or []:
        if isinstance(d, dict) and fold(d.get("name")) in names:
            return d
    return None


def grader_value(descriptor: dict, grader: str) -> Optional[dict]:
    """The value in eBay's grader list for `grader`, matched by the company's
    name or the abbreviation in parentheses. None when eBay's list does not
    name it."""
    key = grader_key(grader)
    if not key:
        return None
    for v in descriptor.get("values") or []:
        if grader_key(v.get("name")) == key:
            return v
    return None


def grade_entry(descriptor: dict, grade: str) -> Optional[dict]:
    """The value in eBay's grade list named exactly `grade` ("10", "9.5"),
    or the Authentic entry for an authentic-only slab. None when absent."""
    if not grade:
        return None
    want = fold(grade)
    for v in descriptor.get("values") or []:
        if fold(v.get("name")) == want:
            return v
    if want == "authentic":
        for v in descriptor.get("values") or []:
            if "authentic" in fold(v.get("name")):
                return v
    return None


def bucket_value(descriptor: dict, bucket: str) -> Optional[dict]:
    word = _BUCKET_WORDS.get(bucket, "")
    if not word:
        return None
    for v in descriptor.get("values") or []:
        if word in fold(v.get("name")):
            return v
    return None


def graded(card: dict, conditions) -> Optional[dict]:
    """{"condition", "descriptors", "unanswered"} for a graded card in a
    category whose conditions are `conditions` (taxonomy.item_conditions), or
    None when the category has no Graded condition.

    `descriptors` holds what could be answered from eBay's own lists;
    `unanswered` names what could not (a grader eBay does not list, a grade
    that is not on its ladder), for the seller to pick."""
    cond = _condition(conditions, GRADED_CONDITION_ID, "graded")
    if not cond or not cond.get("enum"):
        return None
    meta = cond.get("descriptors") or []
    out: list[dict] = []
    unanswered: list[str] = []
    grader = grader_key(card.get("grader"))
    d = _descriptor(meta, GRADER_DESCRIPTOR_ID, "professional grader", "grader")
    if d:
        v = grader_value(d, grader)
        if v:
            out.append({"id": d["id"], "values": [v["id"]], "text": "",
                        "label": d.get("name", ""), "value_labels": [v["name"]]})
        else:
            unanswered.append(d.get("name") or "Professional Grader")
    d = _descriptor(meta, GRADE_DESCRIPTOR_ID, "grade")
    if d:
        v = grade_entry(d, grade_value(card))
        if v:
            out.append({"id": d["id"], "values": [v["id"]], "text": "",
                        "label": d.get("name", ""), "value_labels": [v["name"]]})
        else:
            unanswered.append(d.get("name") or "Grade")
    d = _descriptor(meta, CERT_DESCRIPTOR_ID, "certification number")
    cert = clean_cert(card.get("cert_number"), grader)
    if d and cert:
        limit = d.get("max_length") or 30
        out.append({"id": d["id"], "values": [], "text": cert[:limit],
                    "label": d.get("name", ""), "value_labels": []})
    return {"condition": cond["enum"], "descriptors": out,
            "unanswered": unanswered}


def ungraded(card: dict, conditions) -> Optional[dict]:
    """The same for a raw card: the Ungraded condition and the card
    condition the card pass proposed, when eBay's list has it. The proposal
    is a proposal -- services/cards/build marks it unconfirmed, and the
    preflight holds the listing until the seller confirms it."""
    cond = _condition(conditions, UNGRADED_CONDITION_ID, "ungraded")
    if not cond or not cond.get("enum"):
        return None
    meta = cond.get("descriptors") or []
    out: list[dict] = []
    unanswered: list[str] = []
    d = _descriptor(meta, CARD_CONDITION_DESCRIPTOR_ID, "card condition")
    if d:
        bucket = raw_bucket(card.get("raw_condition"))
        v = bucket_value(d, bucket) if bucket else None
        if v:
            out.append({"id": d["id"], "values": [v["id"]], "text": "",
                        "label": d.get("name", ""), "value_labels": [v["name"]]})
        else:
            unanswered.append(d.get("name") or "Card Condition")
    return {"condition": cond["enum"], "descriptors": out,
            "unanswered": unanswered}
