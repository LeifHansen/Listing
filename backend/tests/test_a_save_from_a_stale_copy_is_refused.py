"""A save made from an old copy of a listing is refused, not silently kept.

`POST /api/save/{id}` replaces the listing with the copy the client sends,
and every publish starts with one. A copy loaded earlier -- an editor left
open on one device while the seller worked on another, a dashboard card from
the last list load -- put that older copy back over the newer work, and the
seller was told it saved.

Every listing now carries a revision, `rev`, that moves with every write. A
client that sends the revision it loaded (`If-Match: <rev>`, or the weaker
`base_updated_at` it already holds) is answered 409 `listing_changed` with
the listing as it is now when the row has moved, and nothing is written;
publish checks the same before it does anything. A client that sends
neither -- every app build already installed -- is saved exactly as before.

The save also restores what the server owns from the row as it is under the
lock rather than from an earlier read, so a sale recorded between the two no
longer comes back as a live listing.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.marketplaces.base import PublishOutcome  # noqa: E402
from backend.models import Listing  # noqa: E402


def _doc(**over) -> dict:
    doc = Listing(title="Brass lamp", description="A lamp.", price=30.0,
                  quantity=1).model_dump()
    doc.update(over)
    return doc


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    client = TestClient(main.app, raise_server_exceptions=False)
    assert client.post("/api/auth/signup",
                       json={"email": "seller@example.com",
                             "password": "a-long-passphrase"}).status_code < 400
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    sid = storage.new_session_id()
    assert dbmod.upsert_listing(sid, _doc(), status="draft", user_id=uid)
    return {"client": client, "uid": uid, "db": dbmod, "sid": sid}


def _loaded(shop) -> dict:
    """What a device holds after opening the listing."""
    r = shop["client"].get(f"/api/listings/{shop['sid']}")
    assert r.status_code == 200, r.text
    return r.json()


def _save(shop, listing, headers=None):
    return shop["client"].post(f"/api/save/{shop['sid']}", json=listing,
                               headers=headers or {})


# --- the revision -------------------------------------------------------------

def test_every_listing_payload_carries_its_revision(shop):
    one = _loaded(shop)
    assert isinstance(one["rev"], int) and one["rev"] >= 1
    items = shop["client"].get("/api/listings").json()["listings"]
    assert [i["rev"] for i in items if i["id"] == shop["sid"]] == [one["rev"]]


def test_a_save_answers_with_the_revision_it_made(shop):
    one = _loaded(shop)
    r = _save(shop, {**one["listing"], "title": "Brass lamp, working"},
              {"If-Match": str(one["rev"])})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["saved"] is True
    assert body["rev"] == one["rev"] + 1
    assert body["updated_at"]
    assert _loaded(shop)["rev"] == body["rev"]


# --- D1: two devices ----------------------------------------------------------

def test_a_save_from_a_copy_loaded_before_another_save_is_refused(shop):
    laptop = _loaded(shop)
    phone = _loaded(shop)
    r = _save(shop, {**phone["listing"], "price": 25.0, "title": "Lamp (phone)"},
              {"If-Match": str(phone["rev"])})
    assert r.status_code == 200, r.text

    r = _save(shop, {**laptop["listing"], "description": "Typed on the laptop"},
              {"If-Match": str(laptop["rev"])})

    assert r.status_code == 409, r.text
    body = r.json()
    assert body["code"] == "listing_changed"
    assert isinstance(body["detail"], str) and body["detail"]
    assert body["rev"] == laptop["rev"] + 1
    assert body["listing"]["title"] == "Lamp (phone)"
    row = shop["db"].get_listing(shop["sid"])
    assert row["listing"]["price"] == 25.0
    assert row["listing"]["description"] == "A lamp."
    assert row["rev"] == laptop["rev"] + 1


def test_without_a_revision_the_save_is_kept_as_it_always_was(shop):
    """The pin for every app build already installed: no header, no field,
    no refusal -- the copy sent is the copy kept."""
    laptop = _loaded(shop)
    assert _save(shop, {**laptop["listing"], "price": 25.0}).status_code == 200

    r = _save(shop, {**laptop["listing"], "description": "Typed on the laptop"})

    assert r.status_code == 200, r.text
    assert r.json()["saved"] is True
    doc = shop["db"].get_listing(shop["sid"])["listing"]
    assert doc["description"] == "Typed on the laptop"
    assert doc["price"] == 30.0


@pytest.mark.parametrize("spell", ['{}', '"{}"', 'W/"{}"'])
def test_the_revision_may_be_sent_as_an_etag(shop, spell):
    one = _loaded(shop)
    r = _save(shop, {**one["listing"], "title": "x"},
              {"If-Match": spell.format(one["rev"])})
    assert r.status_code == 200, r.text
    stale = _save(shop, {**one["listing"], "title": "y"},
                  {"If-Match": spell.format(one["rev"])})
    assert stale.status_code == 409


def test_a_star_is_no_precondition(shop):
    one = _loaded(shop)
    assert _save(shop, {**one["listing"], "title": "x"}).status_code == 200
    r = _save(shop, {**one["listing"], "title": "y"}, {"If-Match": "*"})
    assert r.status_code == 200, r.text


def test_an_unreadable_revision_is_a_400_a_seller_can_read(shop):
    one = _loaded(shop)
    r = _save(shop, {**one["listing"], "title": "x"}, {"If-Match": "banana"})
    assert r.status_code == 400, r.text
    body = r.json()
    assert body["code"] == "bad_precondition"
    assert isinstance(body["detail"], str) and "If-Match" not in body["detail"]
    assert shop["db"].get_listing(shop["sid"])["listing"]["title"] == "Brass lamp"


def test_the_timestamp_a_client_already_holds_works_too(shop):
    laptop = _loaded(shop)
    ok = _save(shop, {**laptop["listing"], "title": "Lamp, v2",
                      "base_updated_at": laptop["updated_at"]})
    assert ok.status_code == 200, ok.text

    r = _save(shop, {**laptop["listing"], "title": "Lamp, stale",
                     "base_updated_at": laptop["updated_at"]})

    assert r.status_code == 409, r.text
    assert r.json()["listing"]["title"] == "Lamp, v2"


def test_a_listing_deleted_on_another_device_is_not_brought_back(shop):
    one = _loaded(shop)
    assert shop["db"].delete_listing(shop["sid"], user_id=shop["uid"])

    r = _save(shop, one["listing"], {"If-Match": str(one["rev"])})

    assert r.status_code == 409, r.text
    assert r.json()["listing"] is None
    assert shop["db"].get_listing(shop["sid"]) is None


def test_a_new_listing_is_saved_from_revision_zero(shop):
    sid = storage.new_session_id()
    r = shop["client"].post(f"/api/save/{sid}", json=_doc(title="New"),
                            headers={"If-Match": "0"})
    assert r.status_code == 200, r.text
    assert r.json()["rev"] == 1
    assert shop["db"].get_listing(sid)["listing"]["title"] == "New"


# --- S7: a sale between the read and the write ------------------------------

def test_a_sale_recorded_during_a_save_stays_a_sale(shop, monkeypatch):
    db, sid, uid = shop["db"], shop["sid"], shop["uid"]
    live = {**_doc(), "ebay_listing_id": "110000000001", "source": "ebay",
            "marketplaces": {"ebay": {"status": "published",
                                      "listing_id": "110000000001"}}}
    assert db.upsert_listing(sid, live, status="published", user_id=uid)
    real_get, real_mutate = db.get_listing, db.mutate_listing_data
    sold = {"done": False}

    def sell_once():
        if not sold["done"]:
            sold["done"] = True
            assert db.upsert_listing(sid, {**live, "quantity": 0,
                                           "sold_quantity": 1},
                                     status="sold", user_id=uid)

    # The sale lands after the save has read the listing (or, for a save
    # that reads it only under the lock, just before the lock is taken).
    def get_then_sell(listing_id):
        rec = real_get(listing_id)
        if listing_id == sid:
            sell_once()
        return rec

    def sell_then_mutate(listing_id, *a, **k):
        if listing_id == sid:
            sell_once()
        return real_mutate(listing_id, *a, **k)
    monkeypatch.setattr(db, "get_listing", get_then_sell)
    monkeypatch.setattr(db, "mutate_listing_data", sell_then_mutate)

    r = _save(shop, {**live, "purchase_price": 5.0})

    assert r.status_code == 200, r.text
    assert sold["done"]
    row = real_get(sid)
    assert row["status"] == "sold"
    assert row["listing"]["sold_quantity"] == 1
    assert row["listing"]["purchase_price"] == 5.0


# --- publish ------------------------------------------------------------------

class _Provider:
    def __init__(self):
        self.calls: list = []

    def creds_for(self, uid):
        return None

    def publish(self, ctx, creds):
        self.calls.append(ctx.session_id)
        return PublishOutcome(ok=True, raw={"ok": True, "mode": ctx.mode})


@pytest.fixture()
def provider(monkeypatch):
    fake = _Provider()
    monkeypatch.setattr(main.marketplaces, "get", lambda key: fake)
    return fake


def _publish(shop, listing, headers=None, **body):
    return shop["client"].post(
        "/api/publish", headers=headers or {},
        json={"session_id": shop["sid"], "listing": listing, "mode": "draft",
              **body})


def test_a_publish_from_a_stale_copy_publishes_nothing(shop, provider):
    laptop = _loaded(shop)
    assert _save(shop, {**laptop["listing"], "price": 25.0}).status_code == 200

    r = _publish(shop, laptop["listing"], {"If-Match": str(laptop["rev"])})

    assert r.status_code == 409, r.text
    assert r.json()["code"] == "listing_changed"
    assert r.json()["listing"]["price"] == 25.0
    assert provider.calls == []


def test_a_publish_from_the_current_copy_goes_ahead(shop, provider):
    one = _loaded(shop)
    r = _publish(shop, one["listing"], {"If-Match": str(one["rev"])})
    assert r.status_code == 200, r.text
    assert provider.calls == [shop["sid"]]


def test_a_publish_by_timestamp_is_checked_too(shop, provider):
    laptop = _loaded(shop)
    assert _save(shop, {**laptop["listing"], "price": 25.0}).status_code == 200
    r = _publish(shop, laptop["listing"],
                 base_updated_at=laptop["updated_at"])
    assert r.status_code == 409, r.text
    assert provider.calls == []


def test_a_publish_without_a_revision_goes_ahead_as_before(shop, provider):
    laptop = _loaded(shop)
    assert _save(shop, {**laptop["listing"], "price": 25.0}).status_code == 200
    r = _publish(shop, laptop["listing"])
    assert r.status_code == 200, r.text
    assert provider.calls == [shop["sid"]]


# --- negotiation --------------------------------------------------------------

def test_the_server_says_it_takes_a_base_on_patch(shop):
    assert shop["client"].get("/api/health").json()["patch_base"] is True
