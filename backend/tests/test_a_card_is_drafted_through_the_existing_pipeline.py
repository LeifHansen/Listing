"""A trading card is drafted by the same identify and bulk jobs as anything
else -- with the card pass inside them -- and anything else is drafted
exactly as before.

The card pass (services/cards/service) runs inside main's own chains: after
the first vision pass and the barcodes, before the category; its second half
after the category; its pricing in place of the title-search comps. What is
pinned here, end to end through main._run_identify_job and the bulk worker:

  * a PSA slab comes out titled from its record, VERIFIED, in eBay's single
    card category, Graded with the grader/grade/cert descriptors taken from
    eBay's own lists, and priced from comps for THIS card and grade -- not
    raised to Google's figure or the general comps;
  * a price the seller typed is kept to the cent, card or not;
  * two slabs of the same card are two drafts with two certificates, and
    are never offered as a quantity;
  * a card whose lookups fail is still a draft, and the batch goes on;
  * a pair of jeans never sees the card read, PSA or the card pricing, and
    still gets the general research pass it always got.
"""
from __future__ import annotations

import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from PIL import Image  # noqa: E402

from backend import config, main, storage  # noqa: E402
from backend.models import IdentifyResult, Listing  # noqa: E402
from backend.services import claude_ai, jobstore, taxonomy  # noqa: E402
from backend.services.cards import catalogs, psa  # noqa: E402
from backend.services.cards import pricing as card_pricing  # noqa: E402
from backend.services.cards import service as card_service  # noqa: E402

GOOGLE = {"status": "done", "identified": "Michael Jordan Fleer rookie",
          "summary": "1986 Fleer #57", "used_low": 900.0, "used_high": 25000.0,
          "at": time.time()}

PSA_RECORD = {"PSACert": {
    "CertNumber": "12345678", "SpecID": 1234, "Year": "1986", "Brand": "FLEER",
    "Category": "BASKETBALL CARDS", "CardNumber": "57", "Subject": "MICHAEL JORDAN",
    "Variety": "", "GradeDescription": "MINT 9", "CardGrade": "MINT 9",
    "TotalPopulation": 8123, "PopulationHigher": 315},
    "IsValidRequest": True, "ServerMessage": "Request successful"}

JORDAN_READ = {"kind": "graded", "category": "sports", "grader": "PSA",
               "grade": "MINT 9", "cert_number": "12345678",
               "subject": "Michael Jordan", "year": "1986", "manufacturer": "Fleer",
               "set": "Fleer", "card_number": "57", "sport": "Basketball",
               "team": "Chicago Bulls", "rookie": True, "confidence": "high",
               "photos": [{"photo": 1, "shows": "front"}, {"photo": 2, "shows": "back"}]}

# eBay's condition list for Sports Trading Card Singles, as
# taxonomy.item_conditions answers it (ids are eBay's real ones).
CONDITIONS = [
    {"enum": "LIKE_NEW", "id": "2750", "label": "Graded", "descriptors":
        taxonomy.parse_condition_descriptors([
            {"conditionDescriptorId": "27501",
             "conditionDescriptorName": "Professional Grader",
             "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY", "usage": "REQUIRED"},
             "conditionDescriptorValues": [
                 {"conditionDescriptorValueId": "275010",
                  "conditionDescriptorValueName": "Professional Sports Authenticator (PSA)"},
                 {"conditionDescriptorValueId": "275013",
                  "conditionDescriptorValueName": "Beckett Grading Services (BGS)"}]},
            {"conditionDescriptorId": "27502", "conditionDescriptorName": "Grade",
             "conditionDescriptorConstraint": {"mode": "SELECTION_ONLY", "usage": "REQUIRED"},
             "conditionDescriptorValues": [
                 {"conditionDescriptorValueId": "275020", "conditionDescriptorValueName": "10"},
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
ASPECTS = [{"name": "Player/Athlete", "mode": "FREE_TEXT"},
           {"name": "Sport", "mode": "SELECTION_ONLY", "values": ["Basketball", "Baseball"]},
           {"name": "Card Number", "mode": "FREE_TEXT"},
           {"name": "Manufacturer", "mode": "FREE_TEXT"},
           {"name": "Features", "mode": "FREE_TEXT", "cardinality": "MULTI"}]

SOLD = [{"title": t, "price": p, "url": "https://www.ebay.com/itm/1", "date": d,
         "kind": "sold"} for t, p, d in [
    ("1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT", 1150.0, "2026-12-01"),
    ("1986 Fleer Michael Jordan RC #57 PSA 9", 1210.0, "2026-11-28"),
    ("1986-87 Fleer #57 Michael Jordan Rookie PSA 9 Mint", 1095.0, "2026-11-20"),
    ("1986 Fleer Michael Jordan #57 PSA 10 GEM MINT", 24000.0, "2026-12-02"),
    ("1986 Fleer Michael Jordan #57 REPRINT PSA 9", 40.0, "2026-12-03"),
    ("1986 Fleer Michael Jordan Sticker #8 PSA 9", 900.0, "2026-12-04")]]


class Resp:
    status_code = 200
    headers: dict = {}

    def __init__(self, payload):
        self._payload = payload

    def json(self):
        return self._payload


@pytest.fixture()
def world(monkeypatch, tmp_path):
    """The chain with every pass around the card pass silenced, the first
    pass answering with `first`, the card read with `reads` in turn, and a
    log of what ran."""
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    jobstore.reset()
    psa.reset()
    ran: dict = {"read_card": 0, "psa": 0, "research": 0, "general_comps": 0,
                 "catalogs": 0}
    state = {"first": Listing(title="Michael Jordan Fleer basketball card PSA 9",
                              price=150.0),
             "reads": [JORDAN_READ], "certs": {},
             "identifiers": [{"value": "12345678", "kind": "other",
                              "source": "cert number on the PSA label"}],
             "observations": "a graded basketball card in a PSA slab"}
    for name in ("_resolve_category", "_assign_store_category", "_enrich_listing",
                 "_drop_answered_missing_info", "_resolve_category_after_research",
                 "_fill_what_is_left", "_price_against_retail"):
        monkeypatch.setattr(main, name, lambda *a, **k: None)
    monkeypatch.setattr(main, "_load_prefs", lambda uid: {})
    monkeypatch.setattr(main, "_auto_promote_enabled", lambda uid: False)
    monkeypatch.setattr(main.objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(main.db, "upsert_listing", lambda *a, **k: True)
    monkeypatch.setattr(main.claude_ai, "warm_identify_cache", lambda: True)
    monkeypatch.setattr(main, "_google_for_draft", lambda *a, **k: GOOGLE)
    monkeypatch.setattr(main, "_lookup_artwork", lambda *a, **k: None)

    def research(*a, **k):
        ran["research"] += 1
    monkeypatch.setattr(main, "_research_draft", research)

    def general_comps(*a, **k):
        ran["general_comps"] += 1
    monkeypatch.setattr(main, "_price_against_comps", general_comps)

    def identify(paths, names, strategy="", **kw):
        return IdentifyResult(
            listing=state["first"].model_copy(update={"images": list(names)}, deep=True),
            identifiers=[dict(i) for i in state["identifiers"]],
            raw_observations=state["observations"])
    monkeypatch.setattr(claude_ai, "identify", identify)

    def read_card(paths, **kw):
        ran["read_card"] += 1
        answer = state["reads"].pop(0) if len(state["reads"]) > 1 else state["reads"][0]
        if isinstance(answer, Exception):
            raise answer
        return dict(answer)
    monkeypatch.setattr(claude_ai, "read_card", read_card)

    monkeypatch.setattr(config, "PSA_API_TOKEN", "test-token")
    monkeypatch.setattr(psa.time, "sleep", lambda _s: None)

    def send(url, headers, timeout):
        ran["psa"] += 1
        cert = url.rsplit("/", 1)[-1]
        record = state["certs"].get(cert, PSA_RECORD)
        if isinstance(record, Exception):
            raise record
        body = {**record, "PSACert": {**record["PSACert"], "CertNumber": cert}}
        return Resp(body)
    monkeypatch.setattr(psa, "_send", send)

    def no_catalogs(card):
        ran["catalogs"] += 1
        return []
    monkeypatch.setattr(catalogs, "lookup", no_catalogs)
    monkeypatch.setattr(config, "taxonomy_ready", lambda: True)
    monkeypatch.setattr(card_service, "_conditions_for", lambda cid: CONDITIONS)
    monkeypatch.setattr(card_service, "_aspects_for", lambda cid: ASPECTS)
    monkeypatch.setattr(card_pricing, "_rows_sold", lambda q, c: list(SOLD))
    monkeypatch.setattr(card_pricing, "_rows_active", lambda q, c: [])
    yield ran, state
    for job_id in list(jobstore._JOBS):
        jobstore.update(job_id, done=True)
    jobstore.reset()
    psa.reset()


def _shoot(session: str, n: int) -> list[str]:
    folder = storage.optimized_dir(session)
    folder.mkdir(parents=True, exist_ok=True)
    for i in range(n):
        Image.new("RGB", (240, 336), (200 - i * 30, 180, 160)).save(
            folder / f"img_{i:03d}.jpg", "JPEG")
    return [f"img_{i:03d}.jpg" for i in range(n)]


def _draft(session: str) -> Listing:
    job_id = storage.new_session_id()
    main._register_bulk_job(job_id, {"id": job_id, "kind": "identify",
                                     "done": False, "error": None})
    main._run_identify_job(job_id, session, None)
    snap = jobstore.snapshot(job_id)
    assert not snap.get("error"), snap.get("error")
    return Listing.model_validate(storage.load_listing(session))


def _specific(listing: Listing, name: str) -> list[str]:
    return [s.value for s in listing.item_specifics if s.name == name]


def test_a_psa_slab_is_drafted_verified_graded_and_priced_from_its_own_comps(world):
    ran, _ = world
    session = storage.new_session_id()
    _shoot(session, 2)
    listing = _draft(session)

    card = listing.card
    assert card is not None and card.verified
    assert card.cert.status == "matched"
    assert listing.title == "1986 Fleer Michael Jordan #57 Rookie Chicago Bulls PSA 9 MINT"
    assert listing.category_id == "261328"
    # Graded, with eBay's own value ids for PSA and 9, and the cert as text.
    assert listing.condition == "LIKE_NEW"
    got = {d.id: (d.values, d.text) for d in listing.condition_descriptors}
    assert got == {"27501": (["275010"], ""), "27502": (["275022"], ""),
                   "27503": ([], "12345678")}
    assert _specific(listing, "Player/Athlete") == ["Michael Jordan"]
    assert _specific(listing, "Card Number") == ["57"]
    assert _specific(listing, "Sport") == ["Basketball"]
    assert not _specific(listing, "UPC") and not _specific(listing, "EAN")
    # Priced from the three sales of THIS card at THIS grade: not the PSA 10,
    # the reprint or the sticker, and not Google's $25,000 or the title comps.
    assert card.comps.basis == "sold" and card.comps.count == 3
    assert card.comps.excluded == 3
    assert 1000 <= listing.price <= 1300
    assert ran["general_comps"] == 0 and ran["research"] == 0
    assert ran["read_card"] == 1 and ran["psa"] == 1 and ran["catalogs"] == 0
    # The read is kept for corrections, which never re-read the photos.
    assert card_service.load_read(session)["route"] == "psa_slab"
    assert card.photo_roles == {"img_000.jpg": "front", "img_001.jpg": "back"}


def test_a_price_the_seller_typed_is_kept_to_the_cent(world):
    session = storage.new_session_id()
    _shoot(session, 2)
    storage.save_item_price(session, 999.5)
    listing = _draft(session)
    assert listing.price == 999.5
    assert listing.card.comps is not None and listing.card.comps.basis == "sold"


def test_two_slabs_of_one_card_are_two_drafts_never_a_quantity(world, monkeypatch):
    ran, state = world
    monkeypatch.setattr(main.tokens, "enabled", lambda: False)
    second = {**JORDAN_READ, "cert_number": "87654321"}
    state["reads"] = [dict(JORDAN_READ), second]
    staging = storage.new_session_id()
    names = _shoot(staging, 4)
    jobstore.register("job-slabs", {"phase": "identifying", "done": False,
                                    "items": []}, uid="owner")
    main._run_bulk_job("job-slabs", staging, False, "owner", resumed=True,
                       resume_from={"names": names,
                                    "groups": [{"name": "Card 1", "indices": [0, 1]},
                                               {"name": "Card 2", "indices": [2, 3]}],
                                    "done": [], "precharged": {}, "remaining": [0, 1]})
    snap = jobstore.snapshot("job-slabs", "owner")
    assert snap.get("error") is None, snap.get("error")
    drafts = [Listing.model_validate(storage.load_listing(item["session_id"]))
              for item in snap["items"]]
    assert sorted(d.card.cert_number for d in drafts) == ["12345678", "87654321"]
    assert all(d.card.verified for d in drafts)
    pairs = [(str(i), d.card) for i, d in enumerate(drafts)]
    assert card_service.quantity_candidates(pairs) == []
    assert card_service.shot_twice(pairs) == []


def test_a_card_whose_lookups_fail_is_still_drafted_and_the_batch_goes_on(world, monkeypatch):
    ran, state = world
    monkeypatch.setattr(main.tokens, "enabled", lambda: False)
    state["reads"] = [RuntimeError("the card read fell over"), dict(JORDAN_READ)]
    state["certs"] = {"12345678": ConnectionError("PSA is down")}
    staging = storage.new_session_id()
    names = _shoot(staging, 4)
    jobstore.register("job-fail", {"phase": "identifying", "done": False,
                                   "items": []}, uid="owner")
    main._run_bulk_job("job-fail", staging, False, "owner", resumed=True,
                       resume_from={"names": names,
                                    "groups": [{"name": "Card 1", "indices": [0, 1]},
                                               {"name": "Card 2", "indices": [2, 3]}],
                                    "done": [], "precharged": {}, "remaining": [0, 1]})
    snap = jobstore.snapshot("job-fail", "owner")
    assert snap.get("error") is None
    assert [item["status"] for item in snap["items"]] == ["draft", "draft"]
    drafts = [Listing.model_validate(storage.load_listing(item["session_id"]))
              for item in snap["items"]]
    # The first card's read failed: the general draft stands, no card record.
    # The second read fine but PSA was down: unverified, and saying so.
    by_card = sorted(drafts, key=lambda d: d.card is not None)
    assert by_card[0].card is None and by_card[0].title
    assert by_card[1].card.cert.status == "unavailable"
    assert not by_card[1].card.verified


def test_jeans_never_see_the_card_pass_and_keep_their_research(world):
    ran, state = world
    state["first"] = Listing(title="Levi's 501 Original Fit Jeans 32x30 Blue",
                             brand="Levi's", price=40.0)
    state["identifiers"] = [{"value": "501", "kind": "style",
                             "source": "leather patch"}]
    state["observations"] = "blue denim jeans, Levi's leather patch, red tab"
    session = storage.new_session_id()
    _shoot(session, 2)
    listing = _draft(session)
    assert listing.card is None
    assert listing.title == "Levi's 501 Original Fit Jeans 32x30 Blue"
    assert ran["read_card"] == 0 and ran["psa"] == 0 and ran["catalogs"] == 0
    assert ran["research"] == 1 and ran["general_comps"] == 1
    assert card_service.load_read(session) == {}


def test_the_card_scanner_says_it_is_a_card_even_when_the_title_does_not(world):
    ran, state = world
    state["first"] = Listing(title="Collectible item", price=5.0)
    state["identifiers"] = []
    state["observations"] = "a small printed item"
    session = storage.new_session_id()
    _shoot(session, 2)
    storage.save_card_roles(session, {"img_000.jpg": "front", "img_001.jpg": "back"})
    listing = _draft(session)
    assert ran["read_card"] == 1
    assert listing.card is not None and listing.card.verified


def test_start_over_keeps_what_the_seller_corrected(world):
    ran, state = world
    session = storage.new_session_id()
    _shoot(session, 2)
    storage.save_card_facts(session, {"fields": {"team": "Chicago Bulls (NBA)"},
                                      "confirmed": True})
    listing = _draft(session)
    assert listing.card.team == "Chicago Bulls (NBA)"
    assert listing.card.confirmed
    again = _draft(session)              # "Start over": the same chain again
    assert again.card.team == "Chicago Bulls (NBA)" and again.card.confirmed
