"""A fill writes what the AI found, onto the listing as it is when it lands.

The fills read the listing, wait on the AI for seconds to minutes, then wrote
their whole copy back. Anything that happened in between was undone:

* the editor's autofill runs by itself when a fresh draft opens; a publish
  that finished while it waited went back to being a draft, with no eBay id
  and no marketplace record, so the next publish listed the item twice;
* "Fill in details" and "Finish everything" put the title and price the
  seller typed during the AI call back to what they were before.

Each fill now writes only the fields it changed (the specifics, the brand,
the stamp that says it ran, and for the editor's autofill whatever the
editor's own copy changed), onto the row as it is under the lock, and never
moves the listing's stage. With nothing happening in between, what lands is
what landed before.
"""
from __future__ import annotations

import io

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.models import ItemSpecific, Listing  # noqa: E402

EBAY_ID = "110000000888"
ASPECTS = [{"name": "Brand", "required": True, "mode": "FREE_TEXT",
            "values": []}]


def _photo(session_id: str):
    from PIL import Image

    folder = storage.optimized_dir(session_id)
    folder.mkdir(parents=True, exist_ok=True)
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), (40, 40, 200)).save(buf, "JPEG")
    path = folder / "img_000.jpg"
    path.write_bytes(buf.getvalue())
    return path


def _draft(**over) -> dict:
    doc = Listing(title="Old title", description="A mug.", price=12.0,
                  quantity=1, condition="USED_EXCELLENT", category_id="12345",
                  images=["img_000.jpg"], package_weight_lb=1.0).model_dump()
    doc.update(over)
    return doc


def _published(doc: dict) -> dict:
    return {**doc, "ebay_listing_id": EBAY_ID, "source": "ebay",
            "sku": "qf-1",
            "marketplaces": {"ebay": {"status": "published",
                                      "listing_id": EBAY_ID}}}


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(objstore, "restore", lambda key, path: False)
    monkeypatch.setattr(main.config, "anthropic_ready", lambda: True)
    monkeypatch.setattr(main.config, "taxonomy_ready", lambda: True)
    monkeypatch.setattr(main.taxonomy, "item_aspects",
                        lambda cid: {"aspects": ASPECTS})
    monkeypatch.setattr(main, "_tag_text_for", lambda paths, aspects: "")
    monkeypatch.setattr(main, "_cover_remaining_specifics",
                        lambda listing, paths, aspects: 0)
    monkeypatch.setattr(main, "_resolve_category", lambda listing: None)

    client = TestClient(main.app, raise_server_exceptions=False)
    assert client.post("/api/auth/signup",
                       json={"email": "seller@example.com",
                             "password": "a-long-passphrase"}).status_code < 400
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    return {"client": client, "uid": uid, "db": dbmod}


def _autofill(client, sid, listing):
    return client.post(f"/api/autofill-specifics/{sid}",
                       json={"session_id": sid, "listing": listing,
                             "mode": "draft"})


# --- the editor's autofill -------------------------------------------------

def test_a_publish_that_lands_during_the_autofill_stays_published(
        shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    draft = _draft()
    assert db.upsert_listing(sid, draft, status="draft", user_id=uid)

    def fill(paths, listing, aspects, tag_text=""):
        # What the publish records when eBay says yes, while the AI works.
        current = db.get_listing(sid)["listing"]
        assert db.upsert_listing(sid, _published(current), status="published",
                                 user_id=uid)
        return [ItemSpecific(name="Brand", value="Acme")]
    monkeypatch.setattr(main.claude_ai, "fill_aspects", fill)

    r = _autofill(shop["client"], sid, draft)

    assert r.status_code == 200, r.text
    assert r.json()["added"] == 1
    row = db.get_listing(sid)
    assert row["status"] == "published"
    doc = row["listing"]
    assert doc["ebay_listing_id"] == EBAY_ID
    assert doc["source"] == "ebay"
    assert doc["marketplaces"]["ebay"]["listing_id"] == EBAY_ID
    # What the AI found is there, and marked so the next revise sends it.
    assert {"name": "Brand", "value": "Acme"}.items() <= doc["item_specifics"][0].items()
    assert "item_specifics" in doc["dirty_fields"]
    assert doc["enriched_at"]


def test_an_edit_saved_during_the_autofill_is_kept(shop, monkeypatch):
    """The editor's copy is what it sends; a field it did not change keeps
    what another device saved while the AI was working."""
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    draft = _draft()
    assert db.upsert_listing(sid, draft, status="draft", user_id=uid)

    def fill(paths, listing, aspects, tag_text=""):
        assert db.mutate_listing_data(
            sid, lambda d: {**d, "price": 15.0}, user_id=uid)
        return [ItemSpecific(name="Brand", value="Acme")]
    monkeypatch.setattr(main.claude_ai, "fill_aspects", fill)

    r = _autofill(shop["client"], sid, {**draft, "title": "Title in the editor"})

    assert r.status_code == 200, r.text
    doc = db.get_listing(sid)["listing"]
    assert doc["price"] == 15.0
    assert doc["title"] == "Title in the editor"
    assert doc["item_specifics"][0]["value"] == "Acme"


def test_with_nothing_in_between_the_autofill_writes_what_it_always_did(
        shop, monkeypatch):
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    _photo(sid)
    draft = _draft()
    assert db.upsert_listing(sid, draft, status="draft", user_id=uid)
    monkeypatch.setattr(main.claude_ai, "fill_aspects",
                        lambda *a, **k: [ItemSpecific(name="Brand", value="Acme")])

    r = _autofill(shop["client"], sid, {**draft, "title": "Typed in the editor"})

    assert r.status_code == 200, r.text
    row = db.get_listing(sid)
    assert row["status"] == "draft"
    assert row["listing"]["title"] == "Typed in the editor"
    assert row["listing"]["item_specifics"][0]["value"] == "Acme"
    assert row["listing"]["enriched_at"] == r.json()["enriched_at"]
    on_disk = storage.load_listing(sid) or {}
    assert on_disk.get("item_specifics", [{}])[0].get("value") == "Acme"


# --- "Fill in details" / "Finish everything" -------------------------------

def _patch_from_another_device(client, sid):
    r = client.patch(f"/api/listings/{sid}",
                     json={"title": "Title the seller just typed",
                           "price": 15.0})
    assert r.status_code == 200, r.text


def test_the_bulk_fill_keeps_what_the_seller_typed_meanwhile(shop, monkeypatch):
    db, uid, client = shop["db"], shop["uid"], shop["client"]
    sid = storage.new_session_id()
    path = _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)
    monkeypatch.setattr(main, "_photos_for_fill",
                        lambda rid, listing, rec: [path])

    def enrich(listing, paths, tags=None, progress=None):
        _patch_from_another_device(client, sid)
        listing.item_specifics.append(ItemSpecific(name="Brand", value="Acme"))
        listing.enriched_at = "2026-12-20T10:00:00+00:00"
        return 1
    monkeypatch.setattr(main, "_enrich_listing", enrich)

    out = main._enrich_one(db.get_listing(sid), uid, None, "http://test")

    assert out.get("ok") is True, out
    row = db.get_listing(sid)
    assert row["status"] == "draft"
    assert row["listing"]["title"] == "Title the seller just typed"
    assert row["listing"]["price"] == 15.0
    assert row["listing"]["item_specifics"][0]["value"] == "Acme"
    assert row["listing"]["enriched_at"] == "2026-12-20T10:00:00+00:00"


def test_a_fill_that_found_nothing_keeps_what_the_seller_typed_meanwhile(
        shop, monkeypatch):
    db, uid, client = shop["db"], shop["uid"], shop["client"]
    sid = storage.new_session_id()
    path = _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)
    monkeypatch.setattr(main, "_photos_for_fill",
                        lambda rid, listing, rec: [path])

    def enrich(listing, paths, tags=None, progress=None):
        _patch_from_another_device(client, sid)
        listing.enriched_at = "2026-12-20T10:00:00+00:00"
        return 0
    monkeypatch.setattr(main, "_enrich_listing", enrich)

    out = main._enrich_one(db.get_listing(sid), uid, None, "http://test")

    assert "skip" in out, out
    row = db.get_listing(sid)
    assert row["listing"]["title"] == "Title the seller just typed"
    assert row["listing"]["price"] == 15.0
    # The answer that there was nothing to find is still kept.
    assert row["listing"]["enriched_at"] == "2026-12-20T10:00:00+00:00"


def test_the_bulk_fill_does_not_bring_back_a_draft_that_went_live(
        shop, monkeypatch):
    """Published (from another device) while the fill worked on it as a
    draft: the fill's specifics land, the stage and the eBay id stay."""
    db, uid = shop["db"], shop["uid"]
    sid = storage.new_session_id()
    path = _photo(sid)
    assert db.upsert_listing(sid, _draft(), status="draft", user_id=uid)
    monkeypatch.setattr(main, "_photos_for_fill",
                        lambda rid, listing, rec: [path])

    def enrich(listing, paths, tags=None, progress=None):
        current = db.get_listing(sid)["listing"]
        assert db.upsert_listing(sid, _published(current), status="published",
                                 user_id=uid)
        listing.item_specifics.append(ItemSpecific(name="Brand", value="Acme"))
        return 1
    monkeypatch.setattr(main, "_enrich_listing", enrich)

    main._enrich_one(db.get_listing(sid), uid, None, "http://test")

    row = db.get_listing(sid)
    assert row["status"] == "published"
    assert row["listing"]["ebay_listing_id"] == EBAY_ID
    assert row["listing"]["marketplaces"]["ebay"]["listing_id"] == EBAY_ID
    assert row["listing"]["item_specifics"][0]["value"] == "Acme"
