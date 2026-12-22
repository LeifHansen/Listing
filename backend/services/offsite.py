"""Keep listings from pointing a buyer at any website.

The writing prompts ban links (listing_prompt, "NO LINKS"), but a prompt is a
request. This is the enforcement: it runs on everything the AI writes and once
more on what is about to go to eBay, so a draft written before it existed, an
imported description or a pasted one is covered too.

Prose loses the whole sentence, because a sentence with only its URL cut out
still sends the buyer somewhere ("See more at"). A "Label: value" line loses
only the clause at fault. Titles and item specifics are too short to lose a
sentence, so there a bare domain becomes the name in it ("pyrex.com" ->
"pyrex") and a full address goes.
"""
from __future__ import annotations

import re

from ..config import log

_EMAIL = r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"
_URL = r"(?:https?://|www\.)[^\s<>\"']*[^\s<>\"'.,;:!?)]"
# The everyday-word endings count only in lower case: "attached.Store it flat"
# is a missing space, not an address.
_DOMAIN = (r"\b((?:[a-z0-9-]+\.)*[a-z0-9-]+)\."
           r"(?:com|net|org|biz|co\.uk|(?-i:shop|store|info|io|ly))\b(?:/[^\s<>\"',;)]*)?")
_ADDRESS_RE = re.compile(f"{_EMAIL}|{_URL}", re.I)
_DOMAIN_RE = re.compile(_DOMAIN, re.I)

_SITES = (r"(?:etsy|amazon|poshmark|mercari|depop|grailed|worthpoint|google|"
          r"facebook|instagram|pinterest|tiktok|youtube|twitter|shopify|"
          r"whatnot|walmart|stockx)")
# Sending the buyer elsewhere, or citing a website, without an address.
_MENTION_RE = re.compile("|".join((
    r"\bweb[\s-]?(?:sites?|pages?|address(?:es)?|stores?|shops?)\b",
    r"\burls?\b", r"\bqr[\s-]codes?\b",
    r"\(?\bdot\b\)?[\s-]*(?:com|net|org)\b",
    r"(?<![\w@])@[a-z]\w{2,}",
    r"\bonline\s+(?:stores?|shops?|retailers?|listings?|sources?|research|prices?|catalog(?:ue)?s?)\b",
    r"\b(?:available|found|sold|listed|seen|research\w*|retail(?:s|ed|ing)?|"
    r"search|look\w*|priced?|sells?|selling)\b[^.!?]{0,40}\bonline\b",
    rf"\b(?:on|at|via|through)\s+{_SITES}\b",
    r"\bgoogle\s+(?:it|this|the)\b",
    r"\b(?:visit|check\s+out|browse|see)\s+(?:us|(?:our|my)\s+(?:\w+\s+){0,2}"
    r"(?:stores?|shops?|page|site|items|listings))\b",
    r"\b(?:follow|find)\s+(?:us|me)\s+on\b",
)), re.I)

# A sentence ends at .!? before a capital, unless the "." belongs to an
# abbreviation ("St. John").
_SENTENCE_RE = re.compile(
    r"(?<=[.!?])(?<!\bSt\.)(?<!\bMr\.)(?<!\bDr\.)(?<!\bNo\.)(?<!\bCo\.)"
    r"(?<!\bInc\.)(?<!\bMrs\.)(?<!\bvs\.)(\s+)(?=[\"'“(]?[A-Z0-9])")
_LABEL_RE = re.compile(r"^(\s*[-•*]?\s*[A-Z][^:.!?]{0,40}:)\s+(.+)$")
_TAG_RE = re.compile(r"(<(style|script)\b.*?</\2\s*>|<!--.*?-->|<[a-zA-Z/!][^>]*>)",
                     re.I | re.S)
_LINK_TAG_RE = re.compile(r"</?a\b[^>]*>", re.I)


def points_offsite(text: str) -> bool:
    return bool(_ADDRESS_RE.search(text) or _DOMAIN_RE.search(text)
                or _MENTION_RE.search(text))


def _site_name(match: re.Match) -> str:
    return match.group(1).split(".")[-1]


def clean_short(text: str) -> str:
    """A title or an item-specific value, with no address in it."""
    if not text or not (_ADDRESS_RE.search(text) or _DOMAIN_RE.search(text)):
        return text
    out = _DOMAIN_RE.sub(_site_name, _ADDRESS_RE.sub(" ", text))
    return re.sub(r"\s+", " ", out).strip(" -–—|,:;")


def _clean_line(line: str, own: str) -> str:
    # The item's own name can be a domain ("Pets.com sock puppet"): spell it
    # as the name rather than drop every sentence that says what this is.
    line = _DOMAIN_RE.sub(
        lambda m: _site_name(m) if "/" not in m.group(0)
        and re.search(rf"\b{re.escape(_site_name(m))}\b", own, re.I)
        else m.group(0), line)
    if not points_offsite(line):
        return line
    label = _LABEL_RE.match(line)
    if label:
        head, value = label.groups()
        if not points_offsite(head) and not _SENTENCE_RE.search(value):
            kept = [c for c in re.split(r"[,;]\s+", value) if not points_offsite(c)]
            return f"{head} {', '.join(kept)}" if kept else ""
    parts = _SENTENCE_RE.split(line)      # sentence, gap, sentence, ...
    kept = [s for s in parts[::2] if not points_offsite(s)]
    return " ".join(kept)


def _clean_plain(text: str, own: str) -> str:
    out = []
    for line in text.split("\n"):
        cleaned = _clean_line(line, own)
        if cleaned.strip() or not line.strip():
            out.append(cleaned)
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out))


def clean_prose(text: str, own: str = "") -> str:
    """A description or condition note that sends the buyer nowhere.

    `own` is the item's own title and brand. Markup is kept as it is, image
    addresses included; only <a> tags and the words between tags change.
    """
    if not text:
        return text
    if not _TAG_RE.search(text):
        return _clean_plain(text, own).strip() if points_offsite(text) else text
    text = _LINK_TAG_RE.sub("", text)
    out, at = [], 0
    for tag in _TAG_RE.finditer(text):
        out += [_clean_markup_text(text[at:tag.start()], own), tag.group(0)]
        at = tag.end()
    return "".join(out + [_clean_markup_text(text[at:], own)])


def _clean_markup_text(chunk: str, own: str) -> str:
    return _clean_plain(chunk, own) if points_offsite(chunk) else chunk


FIELDS = ("title", "subtitle", "condition_description", "description",
          "item_specifics")


def scrub(listing, only=None) -> list[str]:
    """Clean a listing in place; returns the names of the fields changed.

    `only` limits it to fields that are really being sent: on a revise, an
    untouched field is eBay's to keep, not ours to rewrite.
    """
    wanted = [f for f in FIELDS if only is None or f in only]
    changed = []
    own = f"{clean_short(listing.title or '')} {listing.brand or ''}"
    for name in wanted:
        before = getattr(listing, name)
        if name == "item_specifics":
            after = []
            for row in before:
                value = clean_short(row.value)
                if points_offsite(row.name) or (row.value.strip() and not value):
                    continue
                after.append(row if value == row.value
                             else row.model_copy(update={"value": value}))
        elif name in ("title", "subtitle"):
            after = clean_short(before)
        else:
            after = clean_prose(before, own)
        if after != before:
            setattr(listing, name, after)
            changed.append(name)
    if changed:
        log.info("offsite: removed website references from %s", ", ".join(changed))
    return changed
