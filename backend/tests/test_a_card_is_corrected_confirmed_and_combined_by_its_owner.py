"""The card routes answer only to the listing's owner, keep the card record
the server's, and leave every decision -- which side of a disagreement is
right, which copies share a quantity -- to the seller.

  GET  /api/cards/{id}     the stored card record, and which sources exist
  POST /api/cards/facts    the seller's corrections, applied and kept
  POST /api/cards/comps    the market looked up again; the price untouched
  POST /api/cards/confirm  the bulk review's "these are right"
  POST /api/cards/review   the bulk review: copies, and slabs drafted twice
  POST /api/cards/combine  copies of one raw card listed as one quantity

Pinned here: another account's listing is "not found" on every route; a
client cannot mint a verified card by sending one (the record is restored
from the server's copy on every write); a disagreement with the PSA record
stays a blocker until the seller settles it; a hand-typed cert is looked up;
the confirm skips what needs its own panel; two slabs are never combined;
the health answer says what is configured and never says the token.
"""
from __future__ import annotations

import json

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from backend import config, main, storage  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import claude_ai, taxonomy  # noqa: E402
from backend.services.cards import catalogs, psa  # noqa: E402
from backend.services.cards import pricing as card_pricing  # noqa: E402
from backend.services.cards import service as card_service  # noqa: E402

TOKEN = "psa-test-token-do-not-print"

RECORDS = {
    "12345678": {"CertNumber": "12345678", "SpecID": 1234, "Year": "1986",
                 "Brand": "FLEER", "Category": "BASKETBALL CARDS", "CardNumber": "57",
                 "Subject": "MICHAEL JORDAN", "Variety": "", "CardGrade": "MINT 9",
                 "GradeDescription": "MINT 9", "TotalPopulation": 8123,
                 "PopulationHigher": 315},
    "87654321": {"CertNumber": "87654321", "SpecID": 1234, "Year": "1986",
                 "Brand": "FLEER", "Category": "BASKETBALL CARDS", "CardNumber": "57",
                 "Subject": "MICHAEL JORDAN", "Variety": "", "CardGrade": "MINT 9",
                 "GradeDescription": "MINT 9", "TotalPopulation": 8123,
                 "PopulationHigher": 315},
}

JORDAN_READ = {"kind": "graded", "category": "sports", "grader": "PSA",
               "grade": "MINT 9", "cert_number": "12345678",
               "subject": "Michael Jordan", "year": "1986", "manufacturer": "Fleer",
               "set": "Fleer", "card_number": "57", "sport": "Basketball",
               "rookie": True, "confidence": "high"}
# The photos say Pippen #61; the cert on the label is the Jordan's.
PIPPEN_READ = dict(JORDAN_READ, subject="Scottie Pippen", card_number="61")
PIKACHU_READ = {"kind": "raw", "category": "tcg", "subject": "Pikachu",
                "year": "1999", "set": "Base Set", "card_number": "58/102",
                "game": "Pokemon", "raw_condition": "Excellent",
                "confidence": "high"}

CONDITIONS = [
    {"enum": "LIKE_NEW", "id": "2750", "label": "Graded", "descriptors":
        taxonomy.parse_condition_descriptors([
            {"conditionDescriptorId": "27501",
             "conditionDescriptorName": "Professional Grader",
             "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY", "usage": "REQUIRED"},
             "conditionDescriptorValues": [
                 {"conditionDescriptorValueId": "275010",
                  "conditionDescriptorValueName": "Professional Sports Authenticator (PSA)"}]},
            {"conditionDescriptorId": "27502", "conditionDescriptorName": "Grade",
             "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY", "usage": "REQUIRED"},
             "conditionDescriptorValues": [
                 {"conditionDescriptorValueId": "275022", "conditionDescriptorValueName": "9"}]},
            {"conditionDescriptorId": "27503",
             "conditionDescriptorName": "Certification Number",
             "conditionDescriptorConstraint": {"mode": "FREE_TEXT", "usage": "OPTIONAL",
                                               "maxLength": 30}}])},
    {"enum": "USED_VERY_GOOD", "id": "4000", "label": "Ungraded", "descriptors":
        taxonomy.parse_condition_descriptors([
            {"conditionDescriptorId": "40001", "conditionDescriptorName": "Card Condition",
             "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY", "usage": "REQUIRED"},
             "conditionDescriptorValues": [
                 {"conditionDescriptorValueId": "400010",
                  "conditionDescriptorValueName": "Near Mint or Better"},
                 {"conditionDescriptorValueId": "400011",
                  "conditionDescriptorValueName": "Excellent"}]}])},
]


class Resp:
    status_code = 200
    headers: dict = {}

    def __init__(self, payload):
        self._payload = payload

    def json(self):
        return self._payload


@pytest.fixture()
def shop(monkeypatch, tmp_path):
    """A disk-only store, a signed-in seller "u1" owning the sessions it
    makes, PSA answering from RECORDS, and a helper that drafts a card the
    way the identify job does."""
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    psa.reset()
    owned: dict[str, str] = {}
    lookups: list[str] = []
    deleted: list[str] = []

    def owner_check(sid, request, *a, **k):
        if owned.get(sid) != "u1":
            raise HTTPException(404, "Not found")
    monkeypatch.setattr(main.deps, "uid", lambda _r: "u1")
    monkeypatch.setattr(main.deps, "assert_session_owner", owner_check)
    monkeypatch.setattr(main.db, "enabled", lambda: False)
    monkeypatch.setattr(main.db, "get_listing_best_effort", lambda sid: None)
    monkeypatch.setattr(main.db, "upsert_listing", lambda *a, **k: True)
    monkeypatch.setattr(main.db, "mutate_listing_data", lambda *a, **k: None)
    monkeypatch.setattr(main.db, "delete_listing",
                        lambda sid, *a, **k: deleted.append(sid) or True)
    monkeypatch.setattr(main, "_purge_session_images", lambda sid: None, raising=False)
    monkeypatch.setattr(main.ratelimit, "check", lambda *a, **k: True)

    monkeypatch.setattr(config, "PSA_API_TOKEN", TOKEN)
    monkeypatch.setattr(psa.time, "sleep", lambda _s: None)

    def send(url, headers, timeout):
        cert = url.rsplit("/", 1)[-1]
        lookups.append(cert)
        if cert not in RECORDS:
            return Resp({"IsValidRequest": True, "ServerMessage": "No data found"})
        return Resp({"PSACert": RECORDS[cert], "IsValidRequest": True,
                     "ServerMessage": "Request successful"})
    monkeypatch.setattr(psa, "_send", send)
    monkeypatch.setattr(catalogs, "lookup", lambda card: [])
    monkeypatch.setattr(config, "taxonomy_ready", lambda: True)
    monkeypatch.setattr(card_service, "_conditions_for", lambda cid: CONDITIONS)
    monkeypatch.setattr(card_service, "_aspects_for", lambda cid: [])
    monkeypatch.setattr(card_pricing, "_rows_sold", lambda q, c: [])
    monkeypatch.setattr(card_pricing, "_rows_active", lambda q, c: [])

    def draft(read: dict, *, owner: str = "u1", price: float = 25.0) -> str:
        sid = storage.new_session_id()
        owned[sid] = owner
        folder = storage.optimized_dir(sid)
        folder.mkdir(parents=True, exist_ok=True)
        names = []
        for i in range(2):
            Image.new("RGB", (240, 336), (90 + i * 40, 80, 70)).save(
                folder / f"img_{i:03d}.jpg", "JPEG")
            names.append(f"img_{i:03d}.jpg")
        monkeypatch.setattr(claude_ai, "read_card", lambda *a, **k: dict(read))
        listing = Listing(title="A trading card", price=price, images=names)
        record = card_service.identify(listing, [folder / n for n in names], names,
                                       session_id=sid,
                                       observations="a trading card")
        assert record is not None
        listing.card = record
        card_service.finish(listing)
        storage.save_listing(sid, listing)
        return sid

    client = TestClient(main.app)
    yield client, draft, lookups, deleted
    psa.reset()


def _stored(sid: str) -> Listing:
    return Listing.model_validate(storage.load_listing(sid))


# --- only the owner ---------------------------------------------------------------------

def test_another_accounts_card_is_not_found_on_every_route(shop):
    client, draft, lookups, deleted = shop
    theirs = draft(JORDAN_READ, owner="u2")
    listing = _stored(theirs).model_dump()
    assert client.get(f"/api/cards/{theirs}").status_code == 404
    assert client.post("/api/cards/facts", json={
        "session_id": theirs, "listing": listing,
        "facts": {"fields": {"subject": "Mine now"}}}).status_code == 404
    assert client.post("/api/cards/comps", json={
        "session_id": theirs, "listing": listing}).status_code == 404
    got = client.post("/api/cards/confirm", json={"session_ids": [theirs]}).json()
    assert got == {"confirmed": [], "skipped": [{"session_id": theirs,
                                                 "reason": "not found"}]}
    got = client.post("/api/cards/review", json={"session_ids": [theirs]}).json()
    assert got["cards"] == [] and got["skipped"][0]["reason"] == "not found"
    assert client.post("/api/cards/combine", json={
        "session_ids": [theirs, theirs + "x"]}).status_code == 404
    assert _stored(theirs).card.subject == "Michael Jordan" and deleted == []


def test_the_owner_reads_the_record_and_which_sources_exist(shop):
    client, draft, *_ = shop
    sid = draft(JORDAN_READ)
    got = client.get(f"/api/cards/{sid}")
    assert got.status_code == 200
    body = got.json()
    assert body["card"]["verified"] is True
    assert body["card"]["cert"]["status"] == "matched"
    assert body["sources"] == {"enabled": True, "psa": True, "ximilar": False,
                               "catalogs": config.card_catalogs_ready()}
    assert TOKEN not in got.text


# --- the record is the server's -----------------------------------------------------------

def test_a_client_cannot_mint_a_verified_card(shop):
    client, draft, *_ = shop
    sid = draft(PIPPEN_READ)
    stored = _stored(sid)
    assert not stored.card.verified and stored.card.open_conflicts()
    forged = stored.model_dump()
    forged["card"]["verified"] = True
    forged["card"]["conflicts"] = []
    forged["card"]["cert"]["status"] = "matched"
    # Through the editor's full save...
    resp = client.post(f"/api/save/{sid}", json=forged)
    assert resp.status_code == 200, resp.text
    assert not _stored(sid).card.verified
    assert _stored(sid).card.open_conflicts()
    # ...the field patch has no door for it at all...
    assert "card" not in main._PATCHABLE + main._EDITOR_PATCHABLE
    # ...and a save that drops the card does not drop it either.
    dropped = stored.model_dump()
    dropped["card"] = None
    assert client.post(f"/api/save/{sid}", json=dropped).status_code == 200
    assert _stored(sid).card is not None
    # ...and through the card route with an unrelated correction.
    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": forged,
        "facts": {"fields": {"team": "Chicago Bulls"}}})
    assert got.status_code == 200, got.text
    assert got.json()["card"]["verified"] is False
    assert not _stored(sid).card.verified


def test_a_disagreement_blocks_publishing_until_the_seller_settles_it(shop):
    client, draft, *_ = shop
    sid = draft(PIPPEN_READ)
    from backend.marketplaces import ebay_provider
    stored = _stored(sid)
    titles = [t for t, _ in card_service.blocking_problems(stored)]
    assert "The PSA record and your photos disagree" in titles
    issues = [i for i in ebay_provider.preflight_issues(None, stored, "live")
              if i["target"] == "card"]
    assert issues and all(i["blocking"] and i["level"] == "error" for i in issues)
    # A draft save stays permissive, like every other check.
    assert not [i for i in ebay_provider.preflight_issues(None, stored, "draft")
                if i["target"] == "card"]

    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": stored.model_dump(),
        "facts": {"resolutions": {"subject": "record", "card_number": "record"}}})
    assert got.status_code == 200, got.text
    card = got.json()["card"]
    assert card["verified"] is True
    assert card["subject"] == "Michael Jordan" and card["card_number"] == "57"
    listing = got.json()["listing"]
    assert listing["title"].startswith("1986 Fleer Michael Jordan #57")
    assert not card_service.blocking_problems(_stored(sid))


def test_keeping_the_photos_side_is_never_verified(shop):
    client, draft, *_ = shop
    sid = draft(PIPPEN_READ)
    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": _stored(sid).model_dump(),
        "facts": {"resolutions": {"subject": "photo", "card_number": "photo"}}})
    card = got.json()["card"]
    assert card["verified"] is False
    assert card["subject"] == "Scottie Pippen"
    assert "PSA certification record matched" not in json.dumps(card)


def test_a_hand_typed_cert_is_looked_up_and_corrections_survive_start_over(shop):
    client, draft, lookups, _ = shop
    sid = draft(dict(JORDAN_READ, cert_number="1234567?"))   # unreadable digit
    stored = _stored(sid)
    assert stored.card.cert.status != "matched" and not stored.card.verified
    before = len(lookups)
    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": stored.model_dump(),
        "facts": {"cert_number": "Cert #12345678", "fields": {"team": "Chicago Bulls"}}})
    assert got.status_code == 200, got.text
    card = got.json()["card"]
    assert lookups[before:] == ["12345678"]
    assert card["verified"] is True and card["team"] == "Chicago Bulls"
    assert card["cert_number"] == "12345678"
    # "Start over" runs the card pass again over the same photos, with the
    # first read's unreadable digit -- and keeps both corrections.
    names = stored.images
    folder = storage.optimized_dir(sid)
    fresh = Listing(title="A trading card", images=names)
    record = card_service.identify(fresh, [folder / n for n in names], names,
                                   session_id=sid, observations="a trading card")
    assert record.verified and record.cert_number == "12345678"
    assert record.team == "Chicago Bulls"


def test_a_raw_card_is_confirmed_one_card_at_a_time(shop):
    client, draft, *_ = shop
    sid = draft(PIKACHU_READ)
    stored = _stored(sid)
    assert stored.card.kind == "raw" and stored.card.grade == ""
    assert "Confirm the card's condition" in \
        [t for t, _ in card_service.blocking_problems(stored)]
    assert stored.condition == "USED_VERY_GOOD"
    assert {d.id: d.values for d in stored.condition_descriptors} == {"40001": ["400011"]}
    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": stored.model_dump(),
        "facts": {"raw_condition": "Near Mint or Better", "condition_confirmed": True}})
    assert got.status_code == 200, got.text
    listing = Listing.model_validate(got.json()["listing"])
    assert {d.id: d.values for d in listing.condition_descriptors} == {"40001": ["400010"]}
    assert listing.card.condition_confirmed
    assert not card_service.blocking_problems(listing)
    # A raw card never carries a grade, whatever is sent.
    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": got.json()["listing"],
        "facts": {"fields": {"grade": "10"}}})
    assert got.json()["card"]["kind"] == "raw"
    assert "PSA 10" not in got.json()["listing"]["title"]


def test_a_card_correction_never_changes_the_price(shop):
    client, draft, *_ = shop
    sid = draft(PIKACHU_READ, price=12.34)
    stored = _stored(sid)
    stored.price = 12.34
    got = client.post("/api/cards/facts", json={
        "session_id": sid, "listing": stored.model_dump(),
        "facts": {"fields": {"set": "Base Set Unlimited"}}})
    assert got.json()["listing"]["price"] == 12.34
    got = client.post("/api/cards/comps", json={
        "session_id": sid, "listing": got.json()["listing"]})
    assert got.status_code == 200, got.text
    assert _stored(sid).price == 12.34


# --- the bulk review --------------------------------------------------------------------

def test_confirm_skips_a_card_that_needs_its_own_panel(shop):
    client, draft, *_ = shop
    good, bad = draft(JORDAN_READ), draft(PIPPEN_READ)
    got = client.post("/api/cards/confirm", json={"session_ids": [good, bad]}).json()
    assert got["confirmed"] == [good]
    assert got["skipped"] == [{"session_id": bad, "reason":
                               "the certificate record and the photos disagree"}]
    assert _stored(good).card.confirmed and not _stored(bad).card.confirmed


def test_the_review_finds_copies_and_one_slab_drafted_twice(shop):
    client, draft, *_ = shop
    a, b = draft(JORDAN_READ), draft(dict(JORDAN_READ, cert_number="87654321"))
    a_again = draft(JORDAN_READ)
    p1, p2 = draft(PIKACHU_READ), draft(PIKACHU_READ)
    got = client.post("/api/cards/review",
                      json={"session_ids": [a, b, a_again, p1, p2]}).json()
    assert got["copies"] == [[p1, p2]]
    assert got["shot_twice"] == [[a, a_again]]
    by_id = {c["session_id"]: c for c in got["cards"]}
    assert by_id[a]["verified"] and by_id[b]["verified"]
    assert by_id[p1]["problems"] == ["Confirm the card's condition"]


def test_two_slabs_are_never_combined_and_raw_copies_are_on_request(shop):
    client, draft, _, deleted = shop
    a, b = draft(JORDAN_READ), draft(dict(JORDAN_READ, cert_number="87654321"))
    refused = client.post("/api/cards/combine", json={"session_ids": [a, b]})
    assert refused.status_code == 400, refused.text
    assert "slab" in refused.json()["detail"].lower() \
        or "graded" in refused.json()["detail"].lower(), refused.text
    assert deleted == []
    p1, p2 = draft(PIKACHU_READ), draft(PIKACHU_READ)
    got = client.post("/api/cards/combine", json={"session_ids": [p1, p2]})
    assert got.status_code == 200, got.text
    assert got.json()["kept"] == p1 and got.json()["quantity"] == 2
    assert deleted == [p2]
    assert _stored(p1).quantity == 2


# --- what the server says about itself ----------------------------------------------------

def test_health_says_what_is_configured_and_never_the_token(shop, monkeypatch):
    client, *_ = shop
    got = client.get("/api/health")
    assert got.status_code == 200
    assert got.json()["card_cert_lookup_configured"] is True
    assert TOKEN not in got.text
    monkeypatch.setattr(config, "PSA_API_TOKEN", "")
    got = client.get("/api/health")
    assert got.json()["card_cert_lookup_configured"] is False
    assert got.json()["card_recognition_configured"] is False


def test_without_a_psa_token_a_slab_is_transcribed_not_verified(shop, monkeypatch):
    client, draft, lookups, _ = shop
    monkeypatch.setattr(config, "PSA_API_TOKEN", "")
    sid = draft(JORDAN_READ)
    card = _stored(sid).card
    assert lookups == []
    assert card.cert.status == "not_configured" and not card.verified
    assert card.grade and card.grader == "PSA"        # as read off the label
    assert _stored(sid).title.endswith("PSA 9 MINT")
