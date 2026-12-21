"""An autosave says what it believes is stored, and a field that moved is kept.

The editor autosaves one field at a time through `PATCH /api/listings/{id}`.
Two devices editing DIFFERENT fields already merge (the patch lays only its
own keys over the row as it is). Two devices editing the SAME field did not:
the later patch simply won, and the earlier device's answer echoed back its
own value, so neither screen could tell anything had been lost.

A patch may now carry `_base`, the value the client believes is stored for
each field it changes (listing-editor.md, section 5.4). The comparison is
made under the row lock, both sides put through the listing model (25 and
25.0 are one price), and a field whose stored value is not what the client
believed is not written: it comes back in `conflicts` with the value that is
stored (`theirs`), beside `applied` for the fields that were written. A
patch without `_base` behaves exactly as it always did. `/api/health` says
`patch_base: true`, which is how a client knows to send it.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, ratelimit, storage  # noqa: E402
from backend.models import Listing  # noqa: E402


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    client = TestClient(main.app, raise_server_exceptions=False)
    assert client.post("/api/auth/signup",
                       json={"email": "seller@example.com",
                             "password": "a-long-passphrase"}).status_code < 400
    uid = dbmod.get_user_by_email("seller@example.com")["id"]
    sid = storage.new_session_id()
    doc = Listing(title="Brass lamp", description="A lamp.", price=12.0,
                  quantity=1, item_specifics=[{"name": "Brand",
                                               "value": "Acme"}]).model_dump()
    assert dbmod.upsert_listing(sid, doc, status="draft", user_id=uid)
    return {"client": client, "uid": uid, "db": dbmod, "sid": sid}


def _patch(shop, body):
    return shop["client"].patch(f"/api/listings/{shop['sid']}", json=body)


def _stored(shop) -> dict:
    return shop["db"].get_listing(shop["sid"])["listing"]


def test_a_field_changed_on_another_device_is_kept_and_reported(shop):
    assert _patch(shop, {"price": 15.0}).status_code == 200   # the phone

    r = _patch(shop, {"price": 13.0, "_base": {"price": 12.0}})  # the laptop

    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True
    assert body["applied"] == []
    assert body["conflicts"] == [{"field": "price", "theirs": 15.0}]
    assert body["listing"]["price"] == 15.0
    assert _stored(shop)["price"] == 15.0


def test_the_fields_that_did_not_move_are_still_written(shop):
    assert _patch(shop, {"price": 15.0}).status_code == 200

    r = _patch(shop, {"title": "Brass desk lamp", "price": 13.0,
                      "_base": {"title": "Brass lamp", "price": 12.0}})

    body = r.json()
    assert body["applied"] == ["title"]
    assert [c["field"] for c in body["conflicts"]] == ["price"]
    doc = _stored(shop)
    assert doc["title"] == "Brass desk lamp"
    assert doc["price"] == 15.0
    # Only what was written is queued for the next revise.
    assert "title" in doc["dirty_fields"]


def test_values_are_compared_as_the_listing_spells_them(shop):
    r = _patch(shop, {"price": 14.0, "item_specifics": [
                          {"name": "Brand", "value": "Acme Co"}],
                      "_base": {"price": 12,
                                "item_specifics": [{"name": "Brand",
                                                    "value": "Acme"}]}})
    body = r.json()
    assert body["conflicts"] == []
    assert sorted(body["applied"]) == ["item_specifics", "price"]
    assert _stored(shop)["price"] == 14.0


def test_a_field_with_no_belief_is_written_as_before(shop):
    assert _patch(shop, {"price": 15.0}).status_code == 200
    r = _patch(shop, {"price": 13.0, "_base": {"title": "Something else"}})
    body = r.json()
    assert body["applied"] == ["price"] and body["conflicts"] == []
    assert _stored(shop)["price"] == 13.0


def test_without_a_base_a_patch_is_what_it_always_was(shop):
    assert _patch(shop, {"price": 15.0}).status_code == 200
    r = _patch(shop, {"price": 13.0})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True and body["listing"]["price"] == 13.0
    assert body["applied"] == ["price"] and body["conflicts"] == []
    assert isinstance(body["rev"], int) and body["updated_at"]


def test_the_comparison_is_made_at_the_write_not_at_the_read(shop, monkeypatch):
    """`_apply` runs once against the copy just read (to refuse a bad value
    with a 400) and again under the lock. A change that lands between the
    two must be judged by the second run."""
    db = shop["db"]
    real = db.mutate_listing_data

    def phone_saves_first(listing_id, *a, **k):
        assert real(listing_id, lambda d: {**d, "price": 15.0},
                    user_id=shop["uid"])
        return real(listing_id, *a, **k)
    monkeypatch.setattr(db, "mutate_listing_data", phone_saves_first)

    r = _patch(shop, {"price": 13.0, "_base": {"price": 12.0}})

    assert r.json()["conflicts"] == [{"field": "price", "theirs": 15.0}]
    monkeypatch.setattr(db, "mutate_listing_data", real)
    assert _stored(shop)["price"] == 15.0


def test_a_base_that_is_not_a_map_is_a_400(shop):
    r = _patch(shop, {"price": 13.0, "_base": ["price", 12]})
    assert r.status_code == 400, r.text
    assert r.json()["code"] == "bad_base"
    assert isinstance(r.json()["detail"], str)
    assert _stored(shop)["price"] == 12.0


def test_a_base_alone_changes_nothing(shop):
    r = _patch(shop, {"_base": {"price": 12.0}})
    assert r.status_code == 400, r.text
    assert _stored(shop)["price"] == 12.0


def test_the_health_check_offers_it(shop):
    assert shop["client"].get("/api/health").json()["patch_base"] is True
