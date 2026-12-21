"""A short read-modify-write never puts its early read back over a newer write.

Each writer here reads a listing, changes a field or two, and writes. They
used to write the WHOLE copy they read, with the status they read, so
anything saved between the read and the write -- a sale the store sync
recorded, a publish that finished, a price typed on another device, photos
put in order -- was silently undone. The gap is short (one disk write and a
round trip or two), but a bulk run walks hundreds of listings and the sync
and a second device write the same rows meanwhile.

Each test injects one write by "somebody else" at the moment the writer
under test has taken its copy -- right after its first read of the row, or,
for a writer that no longer reads before its locked write, right before
it -- and checks that both writes survive. A writer that was handed its
record by a caller (a bulk job's list, read minutes earlier) is handed a
stale one.

Everything runs on a real scratch SQLite database. SQLite does not lock rows,
which is exactly why the injection is placed by hand.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.marketplaces.base import PublishOutcome  # noqa: E402
from backend.models import Listing  # noqa: E402

EBAY_ID = "110000000001"


def _doc(**over) -> dict:
    doc = Listing(title="Brass lamp", description="A lamp.", price=30.0,
                  quantity=1, condition="USED_EXCELLENT",
                  category_id="12345").model_dump()
    doc.update(over)
    return doc


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *a, **k: None)
    client = TestClient(main.app, raise_server_exceptions=False)
    assert client.post("/api/auth/signup",
                       json={"email": "seller@example.com",
                             "password": "a-long-passphrase"}).status_code < 400
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    return {"client": client, "uid": uid, "db": dbmod, "mp": monkeypatch}


def _row(shop, doc: dict, status: str = "draft") -> str:
    sid = storage.new_session_id()
    assert shop["db"].upsert_listing(sid, doc, status=status,
                                     user_id=shop["uid"])
    return sid


def _now(shop, sid) -> dict:
    return shop["db"].get_listing(sid)


def _elsewhere(shop, sid, status=None, **fields):
    """Somebody else's write: these fields over the row as it is now."""
    db = shop["db"]
    cur = db.get_listing(sid)
    assert db.upsert_listing(sid, {**cur["listing"], **fields},
                             status=status or cur["status"],
                             user_id=shop["uid"])


def _sold(shop, sid):
    _elsewhere(shop, sid, status="sold", quantity=0, sold_quantity=1,
               sold_at="2026-12-20T10:00:00+00:00")


def _published(shop, sid):
    _elsewhere(shop, sid, status="published", ebay_listing_id=EBAY_ID,
               source="ebay",
               marketplaces={"ebay": {"listing_id": EBAY_ID,
                                      "status": "published"}})


def _between(shop, sid, write):
    """Run `write` once, between the writer's read of `sid` and its write.

    After the first `get_listing(sid)` returns (the copy the writer works
    from), or before the first locked mutation of it, whichever comes
    first."""
    db, mp = shop["db"], shop["mp"]
    real_get, real_mutate = db.get_listing, db.mutate_listing_data
    fired = {"done": False}

    def _fire():
        if not fired["done"]:
            fired["done"] = True
            write()

    def get_listing(lid, *a, **k):
        rec = real_get(lid, *a, **k)
        if lid == sid:
            _fire()
        return rec

    def mutate(lid, *a, **k):
        if lid == sid:
            _fire()
        return real_mutate(lid, *a, **k)

    mp.setattr(db, "get_listing", get_listing)
    mp.setattr(db, "mutate_listing_data", mutate)
    return fired


# --- quick edit (S8) ----------------------------------------------------------

def test_a_quick_edit_on_a_draft_does_not_undo_a_publish_that_landed(shop):
    sid = _row(shop, _doc())
    fired = _between(shop, sid, lambda: _published(shop, sid))

    r = shop["client"].post(f"/api/listings/{sid}/quick-edit",
                            json={"price": 28.0})

    assert fired["done"]
    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "published"
    assert rec["listing"]["ebay_listing_id"] == EBAY_ID
    assert rec["listing"]["source"] == "ebay"
    assert rec["listing"]["price"] == 28.0


def test_a_quick_edit_on_a_live_card_does_not_undo_a_sale(shop):
    """S8: a sale the sync records while the quick edit is saving."""
    sid = _row(shop, _doc(ebay_listing_id=EBAY_ID, source="ebay"),
               status="published")
    ebay = main.marketplaces.get("ebay")
    shop["mp"].setattr(ebay, "creds_for", lambda uid: {"access_token": "t"})
    shop["mp"].setattr(ebay, "publish", lambda ctx, creds: PublishOutcome(
        ok=True, status="published", message="Your eBay listing has been updated."))
    fired = _between(shop, sid, lambda: _sold(shop, sid))

    r = shop["client"].post(f"/api/listings/{sid}/quick-edit",
                            json={"price": 28.0})

    assert fired["done"]
    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "sold"
    assert rec["listing"]["sold_quantity"] == 1
    assert rec["listing"]["sold_at"]


# --- refine -------------------------------------------------------------------

def test_a_refine_does_not_undo_a_sale_recorded_while_it_saved(shop):
    sid = _row(shop, _doc(ebay_listing_id=EBAY_ID, source="ebay"),
               status="published")
    shop["mp"].setattr(main.config, "anthropic_ready", lambda: True)
    shop["mp"].setattr(main.deps, "charge_ai", lambda *a, **k: None)
    shop["mp"].setattr(main.claude_ai, "refine", lambda listing, prompt:
                       listing.model_copy(update={"description": "Refined."}))
    copy = _now(shop, sid)["listing"]
    fired = _between(shop, sid, lambda: _sold(shop, sid))

    r = shop["client"].post("/api/refine", json={
        "session_id": sid, "listing": copy, "prompt": "tighten it"})

    assert fired["done"]
    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "sold"
    assert rec["listing"]["sold_quantity"] == 1
    assert rec["listing"]["description"] == "Refined."


# --- resolve a sync conflict ----------------------------------------------------

def test_answering_a_conflict_keeps_a_price_saved_meanwhile(shop):
    sid = _row(shop, _doc(
        ebay_listing_id=EBAY_ID, source="ebay",
        remote_shadow={"title": "Brass lamp"},
        conflicts={"title": {"local": "Brass lamp",
                             "remote": "Brass lamp, mid-century"}}),
        status="published")
    fired = _between(shop, sid, lambda: _elsewhere(shop, sid, price=19.0))

    r = shop["client"].post(f"/api/listings/{sid}/resolve-conflict",
                            json={"field": "title", "choice": "ebay"})

    assert fired["done"]
    assert r.status_code == 200, r.text
    doc = _now(shop, sid)["listing"]
    assert doc["title"] == "Brass lamp, mid-century"
    assert not doc.get("conflicts")
    assert doc["price"] == 19.0


# --- the price-drop bookkeeping -------------------------------------------------

def test_keeping_edits_marked_keeps_a_price_saved_meanwhile(shop):
    sid = _row(shop, _doc(ebay_listing_id=EBAY_ID, source="ebay"),
               status="published")
    fired = _between(shop, sid, lambda: _elsewhere(
        shop, sid, price=19.0, dirty_fields=["price"]))

    main._keep_marked(sid, ["description"], shop["uid"])

    assert fired["done"]
    doc = _now(shop, sid)["listing"]
    assert doc["price"] == 19.0
    assert set(doc["dirty_fields"]) == {"price", "description"}


def test_putting_a_refused_price_back_does_not_undo_a_sale(shop):
    """The drop read the listing at $30 with an edit pending, eBay refused
    the $27 it tried (which the refused revise wrote, marked), and a sale
    landed before the drop put the record back."""
    sid = _row(shop, _doc(ebay_listing_id=EBAY_ID, source="ebay",
                          dirty_fields=["description"]),
               status="published")
    read = _now(shop, sid)
    _elsewhere(shop, sid, price=27.0, dirty_fields=["price"],
               price_lowered_at="2026-12-20T09:00:00+00:00")
    _sold(shop, sid)
    _elsewhere(shop, sid, title="Brass lamp (typed on the phone)")

    main._restore_record(read, shop["uid"])

    rec = _now(shop, sid)
    assert rec["status"] == "sold"
    assert rec["listing"]["sold_quantity"] == 1
    assert rec["listing"]["title"] == "Brass lamp (typed on the phone)"
    assert rec["listing"]["price"] == 30.0
    assert rec["listing"]["dirty_fields"] == ["description"]
    assert not rec["listing"].get("price_lowered_at")


# --- leftover notes -------------------------------------------------------------

def test_accepting_leftover_notes_keeps_what_changed_since_the_run_read_it(shop):
    sid = _row(shop, _doc(missing_info=["Measure the shade"]),
               status="published")
    read = _now(shop, sid)
    _elsewhere(shop, sid, title="Brass lamp (typed on the phone)",
               price=19.0)

    out = main._accept_remaining_notes(read, shop["uid"])

    assert out.get("ok") is True
    doc = _now(shop, sid)["listing"]
    assert doc["notes_accepted_at"]
    assert doc["title"] == "Brass lamp (typed on the phone)"
    assert doc["price"] == 19.0


# --- merge ---------------------------------------------------------------------

def test_a_merge_keeps_a_price_saved_on_the_target_meanwhile(shop):
    target = _row(shop, _doc(images=[]))
    source = _row(shop, _doc(title="Brass lamp", images=[],
                             brand="Stiffel"))
    fired = _between(shop, target, lambda: _elsewhere(shop, target, price=19.0))

    r = shop["client"].post("/api/listings/merge", json={
        "target_id": target, "source_ids": [source]})

    assert fired["done"]
    assert r.status_code == 200, r.text
    doc = _now(shop, target)["listing"]
    assert doc["price"] == 19.0
    assert doc["brand"] == "Stiffel", "the merge's own fill did not land"


def test_a_merge_does_not_undo_a_publish_of_the_target(shop):
    target = _row(shop, _doc(images=[]))
    source = _row(shop, _doc(images=[]))
    fired = _between(shop, target, lambda: _published(shop, target))

    r = shop["client"].post("/api/listings/merge", json={
        "target_id": target, "source_ids": [source]})

    assert fired["done"]
    assert r.status_code == 200, r.text
    rec = _now(shop, target)
    assert rec["status"] == "published"
    assert rec["listing"]["ebay_listing_id"] == EBAY_ID


# --- Shop Mode "Buy" -------------------------------------------------------------

def test_buying_a_scanned_item_does_not_undo_a_publish_that_landed(shop):
    sid = _row(shop, _doc(), status=shop["db"].SCANNED)
    copy = _now(shop, sid)["listing"]
    fired = _between(shop, sid, lambda: _published(shop, sid))

    r = shop["client"].post("/api/inventory/add", json={
        "session_id": sid, "listing": copy})

    assert fired["done"]
    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "published"
    assert rec["listing"]["ebay_listing_id"] == EBAY_ID


def test_buying_a_scanned_item_still_files_it_as_unlisted(shop):
    sid = _row(shop, _doc(), status=shop["db"].SCANNED)
    copy = _now(shop, sid)["listing"]

    r = shop["client"].post("/api/inventory/add", json={
        "session_id": sid, "listing": {**copy, "title": "Brass lamp, bought"}})

    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "unlisted"
    assert rec["listing"]["title"] == "Brass lamp, bought"


# --- adopting an imported listing's photos -------------------------------------

def test_adopting_imported_photos_keeps_an_edit_made_while_they_downloaded(shop):
    sid = _row(shop, _doc(source="ebay", ebay_listing_id=EBAY_ID, images=[],
                          image_urls=["https://i.ebayimg.com/x.jpg"]),
               status="published")
    read = _now(shop, sid)
    mp = shop["mp"]
    mp.setattr(main.image_import, "trusted_local", lambda lid: [])
    mp.setattr(main.image_import, "clear_untrusted", lambda lid, keep: None)

    def download(lid, urls):
        _elsewhere(shop, sid, title="Brass lamp (typed on the phone)")
        return ["img_000.jpg"]

    mp.setattr(main.image_import, "import_listing_images", download)

    assert main._adopt_imported_images(sid, read) == ["img_000.jpg"]

    rec = _now(shop, sid)
    assert rec["listing"]["images"] == ["img_000.jpg"]
    assert rec["listing"]["title"] == "Brass lamp (typed on the phone)"
    assert rec["status"] == "published"


# --- ending -------------------------------------------------------------------

def test_an_end_that_finds_a_sale_keeps_photos_ordered_meanwhile(shop):
    sid = _row(shop, _doc(ebay_listing_id=EBAY_ID, source="ebay",
                          images=["img_000.jpg", "img_001.jpg"]),
               status="published")
    read = _now(shop, sid)
    mp = shop["mp"]

    def end(token, listing):
        _elsewhere(shop, sid, images=["img_001.jpg", "img_000.jpg"])
        return {"ended": False, "status": "sold"}

    mp.setattr(main.listing_sync, "end", end)
    mp.setattr(main.listing_sync, "recent_sales", lambda token: {})
    mp.setattr(main.notifications, "notify_sold", lambda *a, **k: None)
    mp.setattr(main.inventory_mirror, "on_ebay_finished", lambda *a, **k: None)
    mp.setattr(main, "_purge_session_images_best_effort", lambda sid: None)

    res = main._settle_ending(sid, read, {"access_token": "t"}, shop["uid"])

    assert res["status"] == "sold"
    rec = _now(shop, sid)
    assert rec["status"] == "sold"
    assert rec["listing"]["images"] == ["img_001.jpg", "img_000.jpg"]


def test_an_end_of_a_listing_not_on_ebay_keeps_an_edit_made_meanwhile(shop):
    sid = _row(shop, _doc(), status="published")
    read = _now(shop, sid)
    _elsewhere(shop, sid, title="Brass lamp (typed on the phone)")

    res = main._settle_ending(sid, read, {"access_token": "t"}, shop["uid"])

    assert res["status"] == "draft"
    rec = _now(shop, sid)
    assert rec["status"] == "draft"
    assert rec["listing"]["title"] == "Brass lamp (typed on the phone)"


class _OtherShop:
    """A marketplace that is not eBay, for the generic end route."""
    key = "othershop"
    label = "Other Shop"

    def __init__(self, during):
        self.during = during

    def creds_for(self, uid):
        return {"token": "t"}

    def end(self, ctx, creds):
        self.during()
        return {"ended": True}


def _with_other_shop(shop, during):
    real_get = main.marketplaces.get
    other = _OtherShop(during)
    shop["mp"].setattr(main.marketplaces, "get",
                       lambda key: other if key == "othershop" else real_get(key))
    return other


def test_ending_on_one_marketplace_keeps_an_edit_made_meanwhile(shop):
    sid = _row(shop, _doc(ebay_listing_id=EBAY_ID, source="ebay", marketplaces={
        "ebay": {"listing_id": EBAY_ID, "status": "published"},
        "othershop": {"listing_id": "o-1", "status": "published"}}),
        status="published")
    _with_other_shop(shop, lambda: _elsewhere(
        shop, sid, title="Brass lamp (typed on the phone)"))

    r = shop["client"].post("/api/othershop/end-listing",
                            json={"session_id": sid})

    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "published"
    assert rec["listing"]["title"] == "Brass lamp (typed on the phone)"
    assert rec["listing"]["marketplaces"]["othershop"]["status"] == "ended"
    assert rec["listing"]["marketplaces"]["ebay"]["status"] == "published"


def test_ending_on_the_last_marketplace_records_that_marketplace_ended(shop):
    """Live nowhere else: the listing is filed as ended -- with the ending
    marketplace's own entry saying so, and an edit made meanwhile kept."""
    sid = _row(shop, _doc(marketplaces={
        "othershop": {"listing_id": "o-1", "status": "published"}}),
        status="published")
    _with_other_shop(shop, lambda: _elsewhere(
        shop, sid, title="Brass lamp (typed on the phone)"))

    r = shop["client"].post("/api/othershop/end-listing",
                            json={"session_id": sid})

    assert r.status_code == 200, r.text
    rec = _now(shop, sid)
    assert rec["status"] == "ended"
    assert rec["listing"]["marketplaces"]["othershop"]["status"] == "ended"
    assert rec["listing"]["title"] == "Brass lamp (typed on the phone)"
