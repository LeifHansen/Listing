"""The sources that name a raw card's exact printing are optional, polite,
and only ever offer candidates.

  Ximilar  (XIMILAR_API_KEY)  a recogniser built on a card database: the
           front photo in, candidate printings out. Paid per call, so the
           same photo is never sent twice, the day has a budget, a refused
           key or a 429 pauses it, and it retries once at most.
  TCGdex / Scryfall (CARD_CATALOGS)  the public Pokemon and Magic
           catalogues: the name and printed number in, every printing that
           carries them out, scored against the number and set on the card.

Pinned here: nothing is sent without a key (or with catalogues off); the key
rides the Authorization header and nowhere else -- not the logs, not
health(); a candidate is never a fact (the best match is "medium" at most);
a printing whose number disagrees with the card's is not offered; reference
images and links are https only; a failure is an empty answer, not an error.
"""
from __future__ import annotations

import logging

import pytest

pytest.importorskip("PIL")
pytest.importorskip("pydantic")

from PIL import Image  # noqa: E402

from backend import config  # noqa: E402
from backend.services.cards import catalogs, ximilar  # noqa: E402

KEY = "ximilar-test-key-do-not-print"


class Resp:
    def __init__(self, status=200, payload=None, headers=None):
        self.status_code = status
        self._payload = payload
        self.headers = headers or {}

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


ANSWER = {"records": [{"_objects": [{"_identification": {
    "best_match": {"name": "Luka Doncic", "year": "2018", "set_name": "Panini Prizm",
                   "card_number": "280", "sub_set": "Silver", "team": "Dallas Mavericks",
                   "full_name": "2018 Panini Prizm Luka Doncic #280 Silver",
                   "links": {"ebay": "https://www.ebay.com/sch/i.html?_nkw=luka",
                             "evil": "http://evil.example/"}},
    "alternatives": [
        {"name": "Luka Doncic", "year": "2018", "set_name": "Panini Prizm",
         "card_number": "280", "full_name": "2018 Panini Prizm Luka Doncic #280"},
        {"name": "Luka Doncic", "year": "2018", "set_name": "Panini Prizm",
         "card_number": "280", "full_name": "2018 Panini Prizm Luka Doncic #280"},
        "not a match", {"links": {}}],
}}]}]}


@pytest.fixture()
def photo(tmp_path):
    path = tmp_path / "front.jpg"
    Image.new("RGB", (600, 840), (30, 60, 90)).save(path, "JPEG")
    return path


@pytest.fixture()
def recogniser(monkeypatch):
    ximilar.reset()
    sent: list[dict] = []
    answers: list = []
    monkeypatch.setattr(config, "XIMILAR_API_KEY", KEY)
    monkeypatch.setattr(config, "XIMILAR_DAILY_LIMIT", 0)
    monkeypatch.setattr(ximilar.time, "sleep", lambda _s: None)

    def send(url, headers, body, timeout):
        sent.append({"url": url, "headers": dict(headers), "body": body})
        answer = answers.pop(0) if answers else Resp(200, ANSWER)
        if isinstance(answer, Exception):
            raise answer
        return answer
    monkeypatch.setattr(ximilar, "_send", send)
    yield sent, answers
    ximilar.reset()


def test_without_a_key_nothing_is_sent(monkeypatch, photo, recogniser):
    sent, _ = recogniser
    monkeypatch.setattr(config, "XIMILAR_API_KEY", "")
    assert ximilar.identify(photo, "sport") == []
    assert sent == []
    assert ximilar.health()["configured"] is False


def test_the_front_goes_to_the_right_endpoint_with_the_key_in_the_header(photo, recogniser):
    sent, _ = recogniser
    found = ximilar.identify(photo, "sport")
    assert [s["url"] for s in sent] == ["https://api.ximilar.com/collectibles/v2/sport_id"]
    assert sent[0]["headers"]["Authorization"] == f"Token {KEY}"
    assert set(sent[0]["body"]) == {"records"}
    assert sent[0]["body"]["records"][0]["_base64"]
    assert KEY not in str(sent[0]["body"])
    ximilar.identify(photo, "tcg")
    assert sent[-1]["url"] == "https://api.ximilar.com/collectibles/v2/tcg_id"
    assert len(found) == 2                      # the duplicate alternative is dropped
    assert found[0]["confidence"] == "medium"   # the best match is still a candidate
    assert found[1]["confidence"] == "low"
    assert found[0]["parallel"] == "Silver"
    assert found[0]["links"] == {"ebay": "https://www.ebay.com/sch/i.html?_nkw=luka"}


def test_the_same_photo_is_never_paid_for_twice(photo, recogniser):
    sent, _ = recogniser
    first = ximilar.identify(photo, "sport")
    again = ximilar.identify(photo, "sport")
    assert first == again and len(sent) == 1


def test_a_refused_key_pauses_it_and_says_so_without_the_key(photo, recogniser, caplog):
    sent, answers = recogniser
    answers.append(Resp(401))
    with caplog.at_level(logging.DEBUG):
        assert ximilar.identify(photo, "sport") == []
        assert ximilar.identify(photo, "tcg") == []      # paused: not sent
    assert len(sent) == 1
    health = ximilar.health()
    assert health["paused"] and health["paused_for"] == "unauthorized"
    assert KEY not in caplog.text and KEY not in str(health)


def test_a_rate_limit_pauses_for_as_long_as_ximilar_asks(photo, recogniser, monkeypatch):
    sent, answers = recogniser
    now = [1000.0]
    monkeypatch.setattr(ximilar.time, "monotonic", lambda: now[0])
    answers.append(Resp(429, headers={"Retry-After": "120"}))
    assert ximilar.identify(photo, "sport") == []
    now[0] += 119
    assert ximilar.identify(photo, "sport") == [] and len(sent) == 1
    now[0] += 2
    assert ximilar.identify(photo, "sport") and len(sent) == 2


def test_an_outage_is_retried_once_and_then_given_up(photo, recogniser):
    sent, answers = recogniser
    answers.extend([Resp(503), Resp(503)])
    assert ximilar.identify(photo, "sport") == []
    assert len(sent) == 2
    answers.extend([ConnectionError("down"), ConnectionError("down")])
    assert ximilar.identify(photo, "tcg") == []
    assert len(sent) == 4
    assert ximilar.health()["failing"] is True


def test_the_days_budget_caps_the_calls(photo, recogniser, monkeypatch, tmp_path):
    sent, _ = recogniser
    monkeypatch.setattr(config, "XIMILAR_DAILY_LIMIT", 1)
    other = tmp_path / "other.jpg"
    Image.new("RGB", (600, 840), (90, 60, 30)).save(other, "JPEG")
    assert ximilar.identify(photo, "sport")
    assert ximilar.identify(other, "sport") == []
    assert len(sent) == 1
    assert ximilar.health()["last_failure"]["kind"] == "daily_limit"


def test_a_garbled_answer_is_no_answer(photo, recogniser):
    _, answers = recogniser
    answers.append(Resp(200, ValueError("not json")))
    assert ximilar.identify(photo, "sport") == []
    assert ximilar.parse({"records": "nope"}) == []
    assert ximilar.parse(None) == []


# --- the public catalogues ---------------------------------------------------------

TCGDEX_LIST = [{"id": "base1-4", "localId": "4", "name": "Charizard"},
               {"id": "base4-4", "localId": "4", "name": "Charizard"},
               {"id": "sm115-9", "localId": "9", "name": "Charizard"}]
TCGDEX_CARDS = {
    "base1-4": {"id": "base1-4", "localId": "4", "name": "Charizard", "rarity": "Rare Holo",
                "image": "https://assets.tcgdex.net/en/base/base1/4",
                "set": {"name": "Base Set", "cardCount": {"official": 102}},
                "variants": {"holo": True, "firstEdition": False},
                "pricing": {"tcgplayer": {"holofoil": {"marketPrice": 310.5}}}},
    "base4-4": {"id": "base4-4", "localId": "4", "name": "Charizard", "rarity": "Rare Holo",
                "image": "http://insecure.example/base4/4",
                "set": {"name": "Base Set 2", "cardCount": {"official": 130}},
                "variants": {"holo": True}},
}


@pytest.fixture()
def catalogue(monkeypatch):
    catalogs.reset()
    asked: list[tuple[str, dict]] = []
    monkeypatch.setattr(config, "CARD_CATALOGS", True)
    monkeypatch.setattr(catalogs.time, "sleep", lambda _s: None)

    def send(url, headers, timeout):
        asked.append((url, dict(headers)))
        if url.startswith(catalogs.TCGDEX):
            if "/cards?" in url:
                return Resp(200, TCGDEX_LIST)
            card = TCGDEX_CARDS.get(url.rsplit("/", 1)[-1])
            return Resp(200, card) if card else Resp(404)
        if url.startswith(catalogs.SCRYFALL):
            return Resp(200, {"data": [
                {"id": "a1", "name": "Lightning Bolt", "collector_number": "161",
                 "set_name": "Limited Edition Alpha", "set": "lea", "rarity": "common",
                 "released_at": "1993-08-05", "prices": {"usd": "450.00"},
                 "image_uris": {"small": "https://cards.scryfall.io/small/a1.jpg"}},
                {"id": "m10", "name": "Lightning Bolt", "collector_number": "146",
                 "set_name": "Magic 2010", "set": "m10", "rarity": "common",
                 "released_at": "2009-07-17", "prices": {"usd": "1.50", "usd_foil": "9.00"},
                 "image_uris": {"small": "https://cards.scryfall.io/small/m10.jpg"}}]})
        return Resp(404)
    monkeypatch.setattr(catalogs, "_send", send)
    yield asked
    catalogs.reset()


def test_a_pokemon_card_is_matched_to_the_printing_its_number_names(catalogue):
    found = catalogs.lookup({"game": "Pokemon", "subject": "Charizard",
                             "card_number": "4/102", "set": "Base Set"})
    # Base Set 2's 4/130 is another printing, not offered; 9/... neither.
    assert [c["reference_id"] for c in found] == ["base1-4"]
    best = found[0]
    assert best["card_number"] == "4/102" and best["set"] == "Base Set"
    assert best["confidence"] == "high" and best["source"] == "tcgdex"
    assert "printed as Holo" in best["distinguishing"]
    assert best["reference_image"] == "https://assets.tcgdex.net/en/base/base1/4/low.webp"
    assert best["_price"] == 310.5                    # a catalogue estimate, labelled so
    assert all(url.startswith("https://api.tcgdex.net/v2/en/") for url, _ in catalogue)


def test_a_foreign_language_card_is_looked_up_in_its_own_language(catalogue):
    catalogs.lookup({"game": "Pokemon", "subject": "Charizard", "card_number": "4/102",
                     "language": "Japanese"})
    assert catalogue[0][0].startswith("https://api.tcgdex.net/v2/ja/cards?")


def test_a_magic_card_is_searched_politely_and_scored_by_set(catalogue):
    found = catalogs.lookup({"game": "Magic: The Gathering", "subject": "Lightning Bolt",
                             "set": "LEA", "card_number": ""})
    assert found[0]["reference_id"] == "a1" and found[0]["confidence"] == "medium"
    url, headers = catalogue[0]
    assert url.startswith("https://api.scryfall.com/cards/search?")
    assert headers["User-Agent"].startswith("ThryftShop/") and headers["Accept"]
    foil = catalogs.magic("Lightning Bolt", "146", "Magic 2010", foil=True)
    assert foil[0]["_price"] == 9.0 and foil[0]["confidence"] == "high"


def test_answers_are_cached_and_a_missing_card_is_an_answer(catalogue):
    card = {"game": "Pokemon", "subject": "Charizard", "card_number": "4/102"}
    catalogs.lookup(card)
    n = len(catalogue)
    catalogs.lookup(card)
    assert len(catalogue) == n


def test_sports_cards_and_switched_off_catalogues_ask_nobody(catalogue, monkeypatch):
    assert catalogs.lookup({"game": "", "subject": "Michael Jordan",
                            "card_number": "57"}) == []
    monkeypatch.setattr(config, "CARD_CATALOGS", False)
    assert catalogs.lookup({"game": "Pokemon", "subject": "Charizard"}) == []
    assert catalogue == []


def test_an_unreachable_catalogue_is_an_empty_answer(monkeypatch):
    catalogs.reset()
    monkeypatch.setattr(config, "CARD_CATALOGS", True)

    def down(*a, **k):
        raise ConnectionError("no route")
    monkeypatch.setattr(catalogs, "_send", down)
    assert catalogs.lookup({"game": "Pokemon", "subject": "Pikachu"}) == []
    assert catalogs.health()["last_failure"]["kind"] == "unreachable"
    catalogs.reset()
