"""A publish writes what IT changed, onto the listing as it is when eBay answers.

A publish holds a copy of the listing for as long as eBay takes to answer --
seconds for a revise, tens of seconds for a create with photos, minutes for
a listing deep in a bulk run. The provider then wrote that whole copy back.
Anything that landed on the row meanwhile went with it:

  S1  another device's price and quantity, and the marks that say they
      still have to go to eBay, reverted by a revise of the title;
  S2  a sale recorded while a revise was in flight, put back to published;
  S3  a photo reorder and a video eBay had just accepted, reverted by the
      first publish.

Now every provider write goes through listing_writes.save_changes against
the record the publish read: the fields the publish changed (the item id,
the source, the seller's edits it carried) land, and everything else stays
as the row has it. Each test injects the other write at the exact moment
the provider is waiting on eBay, through the same db functions the routes
use, on a real database.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main  # noqa: E402
from backend.marketplaces import ebay_provider  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import listing_sync  # noqa: E402

UID = "u-meanwhile"
SID = "b" * 32
ITEM = "110000000001"
CREDS = {"access_token": "tok", "ebay_username": "seller", "_uid": UID,
         "ship_from_postal": "97201"}


def _live(**over) -> dict:
    doc = Listing(title="Vintage Pyrex bowl", description="A bowl.", price=30.0,
                  quantity=3, condition="USED_EXCELLENT", category_id="12345",
                  image_urls=["https://i.ebayimg.com/x.jpg"], source="ebay",
                  ebay_listing_id=ITEM, sku="A-1",
                  package_weight_lb=2.0).model_dump()
    doc.update(over)
    return doc


def _draft(**over) -> dict:
    doc = Listing(title="Lamp", description="d", price=25.0, quantity=1,
                  condition="USED_EXCELLENT", category_id="12345",
                  images=["img_000.jpg", "img_001.jpg", "img_002.jpg"],
                  package_weight_lb=1.0).model_dump()
    doc.update(over)
    return doc


@pytest.fixture()
def app(dbmod, monkeypatch):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.deps, "uid", lambda _r: UID)
    monkeypatch.setattr(main.deps, "assert_session_owner", lambda *a, **k: None)
    monkeypatch.setattr(main.storage, "save_listing", lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.storage, "save_listing", lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.EbayProvider, "creds_for",
                        lambda self, uid: dict(CREDS))
    monkeypatch.setattr(ebay_provider, "preflight_issues", lambda *a, **k: [])
    monkeypatch.setattr(ebay_provider, "fit_condition_to_category",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider, "fit_paired_aspects_to_category",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.image_import, "images_changed",
                        lambda *a, **k: False)
    monkeypatch.setattr(ebay_provider, "run_in_background", lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider, "auto_promote_settings",
                        lambda *_a, **_k: (False, None))
    monkeypatch.setattr(ebay_provider.ebay, "image_urls_for",
                        lambda *a, **k: ["https://app.test/media/img_000.jpg"])
    monkeypatch.setattr(ebay_provider.ebay_auth, "ensure_inventory_location",
                        lambda *a, **k: "")
    monkeypatch.setattr(ebay_provider.listing_sync, "push_videos",
                        lambda *a, **k: None)
    return dbmod, TestClient(main.app)


def _publish(client, listing: dict):
    return client.post("/api/publish", json={
        "session_id": SID, "listing": listing, "mode": "live"})


def test_s1_a_revise_keeps_another_devices_price_and_its_marks(app, monkeypatch):
    db, client = app
    stored = _live()
    assert db.upsert_listing(SID, stored, status="published", user_id=UID)

    def _push_edit(token, listing, image_urls=None):
        # Device 2 changes the price and quantity while eBay is answering
        # device 1's revise of the title.
        def _edit(data):
            data.update(price=19.99, quantity=1,
                        dirty_fields=["price", "quantity"])
            return data
        assert db.mutate_listing_data(SID, _edit, user_id=UID)
        return {"listing_id": ITEM}
    monkeypatch.setattr(listing_sync, "push_edit", _push_edit)

    res = _publish(client, dict(stored, title="Vintage Pyrex bowl (edited)"))

    assert res.status_code == 200 and res.json().get("published") is True
    rec = db.get_listing(SID)
    doc = rec["listing"]
    assert doc["title"] == "Vintage Pyrex bowl (edited)", "the publish's own edit"
    assert doc["price"] == 19.99 and doc["quantity"] == 1, (
        "device 2's price and quantity were reverted by the revise")
    assert sorted(doc["dirty_fields"]) == ["price", "quantity"], (
        "the marks that send device 2's edit to eBay were cleared")
    assert rec["status"] == "published"


def test_s2_a_sale_recorded_during_a_revise_stays_a_sale(app, monkeypatch):
    db, client = app
    stored = _live(quantity=1)
    assert db.upsert_listing(SID, stored, status="published", user_id=UID)

    def _push_edit(token, listing, image_urls=None):
        def _sold(data):
            data.update(quantity=0, sold_quantity=1)
            return data
        assert db.mutate_listing_data(SID, _sold, status="sold", user_id=UID)
        return {"listing_id": ITEM}
    monkeypatch.setattr(listing_sync, "push_edit", _push_edit)

    _publish(client, dict(stored, title="edit"))

    rec = db.get_listing(SID)
    assert rec["status"] == "sold", "a sale was put back to published"
    assert rec["listing"]["sold_quantity"] == 1
    assert rec["listing"]["quantity"] == 0


def test_s3_a_first_publish_keeps_a_reorder_and_a_video(app, monkeypatch):
    db, client = app
    draft = _draft()
    assert db.upsert_listing(SID, draft, status="draft", user_id=UID)

    def _create(token, listing, urls, creds=None, idempotency_key=""):
        def _meanwhile(data):
            data["images"] = ["img_002.jpg", "img_001.jpg", "img_000.jpg"]
            data["videos"] = [{"name": "v_1.mp4", "ebay_video_id": "vid-123",
                               "status": "LIVE"}]
            return data
        assert db.mutate_listing_data(SID, _meanwhile, user_id=UID)
        listing_sync.adopt_created(listing, "110000000777", creds,
                                   view_url="https://www.ebay.com/itm/110000000777")
        return {"published": True, "listing_id": "110000000777"}
    monkeypatch.setattr(listing_sync, "create_on_ebay", _create)

    res = _publish(client, draft)

    assert res.json().get("published") is True
    rec = db.get_listing(SID)
    doc = rec["listing"]
    assert rec["status"] == "published"
    assert doc["ebay_listing_id"] == "110000000777" and doc["source"] == "ebay"
    assert doc["images"] == ["img_002.jpg", "img_001.jpg", "img_000.jpg"], (
        "the photo order set while eBay was answering was reverted")
    assert doc["videos"] and doc["videos"][0]["ebay_video_id"] == "vid-123", (
        "the video stamp written while eBay was answering was dropped")


def test_a_refused_revise_keeps_what_changed_meanwhile_too(app, monkeypatch):
    """The failure writes are the same snapshot: a refusal must not revert a
    price another device set while eBay was saying no."""
    db, client = app
    stored = _live()
    assert db.upsert_listing(SID, stored, status="published", user_id=UID)

    def _push_edit(token, listing, image_urls=None):
        def _edit(data):
            data.update(price=19.99)
            return data
        assert db.mutate_listing_data(SID, _edit, user_id=UID)
        raise ebay_provider.ebay_trading.TradingError("Title too long.", code="70")
    monkeypatch.setattr(listing_sync, "push_edit", _push_edit)
    monkeypatch.setattr(ebay_provider.ebay_account, "publish_block_issues",
                        lambda *a, **k: [{"title": "Title too long",
                                          "target": "title"}])
    monkeypatch.setattr(listing_sync, "verifier", lambda *a, **k: None)
    monkeypatch.setattr(listing_sync, "publish_policies", lambda *a, **k: {})

    _publish(client, dict(stored, title="x" * 90))

    rec = db.get_listing(SID)
    assert rec["listing"]["price"] == 19.99
    assert rec["status"] == "published"


def test_a_publish_that_waited_for_another_does_not_undo_its_marketplaces(
        app, monkeypatch):
    """The second of two publishes read the record before the first one
    finished and waited on the lock. The map of marketplace entries it
    carries is the one from before: written back, it erased what the first
    had recorded (here an Etsy listing)."""
    db, client = app
    stored = _live()
    assert db.upsert_listing(SID, stored, status="published", user_id=UID)
    stale = dict(stored)

    def _push_edit(token, listing, image_urls=None):
        return {"listing_id": ITEM}
    monkeypatch.setattr(listing_sync, "push_edit", _push_edit)

    def _etsy_landed(data):
        data.setdefault("marketplaces", {})["etsy"] = {
            "status": "published", "listing_id": "E-9"}
        return data
    real_get = db.get_listing
    calls = {"n": 0}

    def _get_listing(listing_id, *a, **k):
        # The route's read happens first, then the other publish lands, then
        # the provider re-reads inside the lock.
        calls["n"] += 1
        if calls["n"] == 2:
            assert db.mutate_listing_data(SID, _etsy_landed, user_id=UID)
        return real_get(listing_id, *a, **k)
    monkeypatch.setattr(db, "get_listing", _get_listing)

    _publish(client, dict(stale, title="second press"))

    monkeypatch.setattr(db, "get_listing", real_get)
    states = db.get_listing(SID)["listing"].get("marketplaces") or {}
    assert states.get("etsy", {}).get("listing_id") == "E-9"


def test_a_fan_out_does_not_move_a_listing_that_sold_meanwhile(app, monkeypatch):
    """The several-marketplace fold wrote its stage unconditionally: a sale
    recorded while Etsy was answering went back to published."""
    from backend.marketplaces.base import PublishOutcome
    db, _client = app
    stored = _live(quantity=1)
    assert db.upsert_listing(SID, stored, status="published", user_id=UID)

    class _Etsy:
        key, label = "etsy", "Etsy"

        def creds_for(self, uid):
            return {"token": "t"}

        def publish(self, ctx, creds):
            assert db.mutate_listing_data(SID, lambda d: d, status="sold",
                                          user_id=UID)
            return PublishOutcome(ok=True, status="published", listing_id="E-1")
    monkeypatch.setattr(main.marketplaces, "get", lambda key: _Etsy())

    main._publish_targets(SID, Listing(**stored), "live", ["etsy"], UID,
                          "https://app.test", db.get_listing(SID))

    rec = db.get_listing(SID)
    assert rec["status"] == "sold"
    assert rec["listing"]["marketplaces"]["etsy"]["listing_id"] == "E-1"
