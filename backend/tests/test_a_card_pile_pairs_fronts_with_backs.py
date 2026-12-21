"""A pile of cards shot with the card scanner becomes one draft per physical
card -- front with its own back -- and two cards are never one listing just
because they look alike.

The scanner says, with the upload, which photos are which face of which card
(services/cards/service.parse_scan). That pairing is checked as the
untrusted input it is, kept with the pile, used instead of the grouping
model's guess, and carried into each item's own session. Pinned here:

  * the scan's shape is enforced: photo indices that belong to the upload,
    each photo in one card at most, roles from a fixed list, short codes kept
    as text and never fetched -- anything else is dropped, not trusted;
  * a scanned pile is grouped as scanned, one group per card in front, back,
    label order, without asking the grouping model; a scan that does not
    account for every readable photo is not half-used;
  * two slabs are two listings whatever the artwork -- different cert
    numbers are different cards -- and so are two serial-numbered copies;
    raw copies of one printing in one condition may share a quantity, and
    only when the seller asks;
  * one slab drafted twice (the same cert number) is flagged, never merged.
"""
from __future__ import annotations

import json

import pytest

pytest.importorskip("pydantic")

from backend import config, storage  # noqa: E402
from backend.models import CardRecord, Listing  # noqa: E402
from backend.services.cards import service  # noqa: E402
from backend.services.experts.cards import recognition as rec  # noqa: E402


@pytest.fixture()
def data_dir(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    return tmp_path


def scan(cards, codes=None) -> str:
    return json.dumps({"cards": cards, "codes": codes or {}})


# --- the scan is checked, not trusted --------------------------------------------

def test_a_scan_pairs_each_front_with_its_back():
    got = service.parse_scan(scan([
        {"photos": [0, 1], "roles": ["front", "back"]},
        {"photos": [2, 3, 4], "roles": ["front", "back", "label"]},
    ], {"4": ["https://www.psacard.com/cert/12345678"]}), 5)
    assert got == {"cards": [[[0, "front"], [1, "back"]],
                             [[2, "front"], [3, "back"], [4, "label"]]],
                   "codes": {4: ["https://www.psacard.com/cert/12345678"]}}


def test_a_photo_with_no_role_takes_the_role_of_its_place():
    got = service.parse_scan(scan([{"photos": [0, 1, 2]},
                                   {"photos": [3], "roles": ["sideways"]}]), 4)
    assert got["cards"] == [[[0, "front"], [1, "back"], [2, "detail"]],
                            [[3, "front"]]]


@pytest.mark.parametrize("raw", [
    "", "not json", "[]", "null", json.dumps("cards"),
    json.dumps({"cards": "all of them"}),
    json.dumps({"cards": [], "codes": {}}),
    "x" * 70_000,
])
def test_a_scan_that_says_nothing_usable_is_no_scan(raw):
    assert service.parse_scan(raw, 4) is None


def test_indices_that_are_not_this_uploads_photos_are_dropped():
    got = service.parse_scan(scan([
        {"photos": [0, 9, -1, True, "1", 1]},     # only 0 and 1 are photos
        {"photos": [1.0, None, 1, 2]},            # 1 is already the first card's
    ]), 3)
    assert got["cards"] == [[[0, "front"], [1, "back"]], [[2, "front"]]]


def test_a_card_has_at_most_six_photos():
    got = service.parse_scan(scan([{"photos": list(range(10))}]), 10)
    assert [i for i, _ in got["cards"][0]] == [0, 1, 2, 3, 4, 5]


def test_decoded_codes_are_short_text_and_nothing_else():
    long = "9" * 500
    got = service.parse_scan(scan([], {
        "0": ["  12345678 ", "12345678", "a\nb", 42, {"url": "x"}, "c", "d", "e"],
        "1": "87654321",
        "7": ["out of range"], "x": ["not an index"], "-1": ["negative"],
        "2": [long],
    }), 3)
    assert got["codes"][0] == ["12345678", "a b", "c", "d"]     # four at most
    assert got["codes"][1] == ["87654321"]
    assert got["codes"][2] == ["9" * 200]
    assert set(got["codes"]) == {0, 1, 2}


def test_a_url_in_a_scan_is_kept_as_text_and_never_requested(monkeypatch, data_dir):
    import httpx

    def boom(*a, **k):
        raise AssertionError("a decoded code was requested")
    for name in ("get", "post", "request", "stream"):
        monkeypatch.setattr(httpx, name, boom)
    monkeypatch.setattr(httpx.Client, "send", boom)
    evil = "http://169.254.169.254/latest/meta-data/iam"
    parsed = service.parse_scan(scan([{"photos": [0]}], {"0": [evil]}), 1)
    service.save_scan("sess-url", parsed)
    assert storage.load_card_codes("sess-url") == {"img_000.jpg": [evil]}


# --- a scanned pile is grouped as scanned -----------------------------------------

def _names(n: int) -> list[str]:
    return [f"img_{i:03d}.jpg" for i in range(n)]


def test_a_scanned_pile_is_one_group_per_card_in_scan_order(data_dir):
    parsed = service.parse_scan(scan([
        {"photos": [1, 0], "roles": ["back", "front"]},
        {"photos": [2, 3]},
        {"photos": [5, 4, 6], "roles": ["front", "back", "label"]},
    ]), 7)
    service.save_scan("pile", parsed, pile=True)
    groups = service.scanned_groups("pile", _names(7))
    assert groups == [{"name": "Card 1", "indices": [1, 0]},
                      {"name": "Card 2", "indices": [2, 3]},
                      {"name": "Card 3", "indices": [5, 4, 6]}]
    assert storage.load_card_roles("pile")["img_005.jpg"] == "front"
    assert storage.load_card_roles("pile")["img_006.jpg"] == "label"


def test_an_unreadable_photo_does_not_sink_the_pairing(data_dir):
    service.save_scan("pile", service.parse_scan(scan([
        {"photos": [0, 1]}, {"photos": [2, 3]}]), 4), pile=True)
    readable = ["img_000.jpg", "img_001.jpg", "img_003.jpg"]     # 2 failed to load
    assert service.scanned_groups("pile", readable) == [
        {"name": "Card 1", "indices": [0, 1]},
        {"name": "Card 2", "indices": [2]}]


def test_a_scan_that_misses_a_photo_is_not_half_used(data_dir):
    service.save_scan("pile", service.parse_scan(scan([{"photos": [0, 1]}]), 3),
                      pile=True)
    assert service.scanned_groups("pile", _names(3)) is None
    assert service.scanned_groups("never-scanned", _names(3)) is None


def test_a_single_upload_keeps_roles_but_no_pairing(data_dir):
    service.save_scan("one", service.parse_scan(scan([{"photos": [0, 1]}]), 2))
    assert storage.load_card_roles("one") == {"img_000.jpg": "front",
                                              "img_001.jpg": "back"}
    assert service.scanned_groups("one", _names(2)) is None


def test_each_item_carries_its_own_share_of_the_scan(data_dir):
    service.save_scan("pile", service.parse_scan(scan(
        [{"photos": [0, 1]}, {"photos": [2, 3, 4], "roles": ["front", "back", "label"]}],
        {"4": ["12345678"]}), 5), pile=True)
    # The second card's photos become the item's img_000..img_002.
    service.carry_scan("pile", "item-2", {"img_002.jpg": "img_000.jpg",
                                          "img_003.jpg": "img_001.jpg",
                                          "img_004.jpg": "img_002.jpg"})
    assert storage.load_card_roles("item-2") == {
        "img_000.jpg": "front", "img_001.jpg": "back", "img_002.jpg": "label"}
    assert storage.load_card_codes("item-2") == {"img_002.jpg": ["12345678"]}
    service.carry_scan("never-scanned", "item-9", {"img_000.jpg": "img_000.jpg"})
    assert storage.load_card_roles("item-9") == {}


def test_a_scanned_pile_never_asks_the_grouping_model(monkeypatch, data_dir):
    pytest.importorskip("fastapi")
    pytest.importorskip("anthropic")
    PIL = pytest.importorskip("PIL.Image")
    from backend import main

    session = "pile-main"
    folder = storage.optimized_dir(session)
    folder.mkdir(parents=True, exist_ok=True)
    for name in _names(4):
        PIL.new("RGB", (60, 84), (120, 90, 60)).save(folder / name, "JPEG")
    service.save_scan(session, service.parse_scan(scan(
        [{"photos": [0, 1]}, {"photos": [2, 3]}]), 4), pile=True)

    def guess(*a, **k):
        raise AssertionError("the grouping model was asked about a scanned pile")
    monkeypatch.setattr(main.claude_ai, "group_photos", guess)
    readable, groups = main._group_pile("job", folder, _names(4), "")
    assert readable == _names(4)
    assert [g["indices"] for g in groups] == [[0, 1], [2, 3]]


# --- two cards are never one listing because they look alike ---------------------------

JORDAN = {"kind": "graded", "category": "sports", "subject": "Michael Jordan",
          "year": "1986", "manufacturer": "Fleer", "set": "Fleer",
          "card_number": "57", "grader": "PSA", "grade": "9"}
PIKACHU = {"kind": "raw", "category": "tcg", "subject": "Pikachu", "year": "1999",
           "set": "Base Set", "card_number": "58/102", "raw_condition": "Excellent"}


def test_two_slabs_with_different_certs_are_two_listings():
    a = dict(JORDAN, cert_number="12345678")
    b = dict(JORDAN, cert_number="87654321")
    assert rec.printing_key(a) == rec.printing_key(b)       # identical printing
    assert not rec.same_physical_card(a, b)
    assert not rec.can_share_a_listing(a, b)
    assert rec.quantity_groups([a, b]) == []


def test_two_slabs_whose_certs_were_not_read_are_still_two_listings():
    assert not rec.can_share_a_listing(dict(JORDAN), dict(JORDAN))
    assert rec.quantity_groups([dict(JORDAN), dict(JORDAN)]) == []


def test_two_serial_numbered_copies_are_two_listings():
    a = {"kind": "raw", "category": "sports", "subject": "Luka Doncic",
         "year": "2018", "set": "Prizm", "card_number": "280",
         "parallel": "Gold", "serial_number": "3/10", "raw_condition": "Near Mint"}
    b = dict(a, serial_number="7/10")
    assert not rec.can_share_a_listing(a, b)
    assert rec.quantity_groups([a, b]) == []


def test_raw_copies_of_one_printing_in_one_condition_may_share_a_quantity():
    copies = [dict(PIKACHU), dict(PIKACHU), dict(PIKACHU, raw_condition="Near Mint"),
              dict(PIKACHU, parallel="Red Cheeks"), dict(PIKACHU, language="Japanese")]
    assert rec.can_share_a_listing(copies[0], copies[1])
    assert not rec.can_share_a_listing(copies[0], copies[2])    # another condition
    assert not rec.can_share_a_listing(copies[0], copies[3])    # another variant
    assert not rec.can_share_a_listing(copies[0], copies[4])    # another language
    assert rec.quantity_groups(copies) == [[0, 1]]


def _record(**fields) -> CardRecord:
    return CardRecord(route="psa_slab" if fields.get("kind") == "graded" else "raw_tcg",
                      **fields)


def test_the_batch_review_finds_copies_and_slabs_shot_twice():
    drafts = [
        ("a", _record(**dict(JORDAN, cert_number="12345678"))),
        ("b", _record(**dict(JORDAN, cert_number="87654321"))),
        ("c", _record(**dict(JORDAN, cert_number="12345678"))),   # "a" again
        ("d", _record(**PIKACHU)),
        ("e", _record(**PIKACHU)),
        ("f", _record(**dict(PIKACHU, raw_condition="Near Mint"))),
    ]
    assert service.quantity_candidates(drafts) == [["d", "e"]]
    assert service.shot_twice(drafts) == [["a", "c"]]


def test_a_draft_pair_may_share_only_as_single_raw_cards():
    raw = Listing(card=_record(**PIKACHU))
    assert service.can_share(raw, Listing(card=_record(**PIKACHU)))
    slab = Listing(card=_record(**dict(JORDAN, cert_number="12345678")))
    assert not service.can_share(slab, Listing(card=_record(**dict(JORDAN,
                                                                cert_number="87654321"))))
    lot = Listing(card=CardRecord(route="sealed_or_lot", kind="lot", subject="Pikachu"))
    assert not service.can_share(raw, lot)
    assert not service.can_share(raw, Listing())
