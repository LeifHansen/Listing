"""A route that hands a listing back hands back its revision with it.

The editor and the cards keep the revision (`rev`) of the copy they hold
and send it as `If-Match` on their next save or publish, which is refused
409 when the row has moved since. A route that writes the listing and
answers with the new copy but not the new revision leaves the client
holding a number its own last write already moved past: the next save is
refused as if somebody else had changed the listing, and the seller is
sent to reload over an edit they made themselves a moment ago.

Answering an eBay conflict (the editor's banner) and a quick edit from a
card both write the listing and hand it back, so both say which revision
it is now -- and a save made from that answer lands.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.models import Listing  # noqa: E402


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
    return {"client": client, "uid": uid, "db": dbmod}


def _seed(shop, status="draft", **over) -> str:
    sid = storage.new_session_id()
    doc = Listing(title="Brass lamp", description="A lamp.", price=30.0,
                  quantity=1).model_dump()
    doc.update(over)
    assert shop["db"].upsert_listing(sid, doc, status=status,
                                     user_id=shop["uid"])
    return sid


def _save_from(shop, sid, body):
    """The client's next save, made from the answer it was given."""
    listing = {**body["listing"], "description": "Typed after the answer."}
    return shop["client"].post(f"/api/save/{sid}", json=listing,
                               headers={"If-Match": str(body["rev"])})


def test_answering_a_conflict_hands_back_the_new_revision(shop):
    sid = _seed(shop, status="published", ebay_listing_id="110000000002",
                remote_shadow={"title": "Brass lamp"},
                conflicts={"title": {"local": "Brass lamp",
                                     "remote": "Brass lamp, 1960s"}})
    before = shop["db"].get_listing(sid)["rev"]

    r = shop["client"].post(f"/api/listings/{sid}/resolve-conflict",
                            json={"field": "title", "choice": "ebay"})

    assert r.status_code == 200, r.text
    body = r.json()
    row = shop["db"].get_listing(sid)
    assert row["rev"] == before + 1
    assert body["rev"] == row["rev"]
    assert body["updated_at"]
    saved = _save_from(shop, sid, body)
    assert saved.status_code == 200, saved.text


def test_a_quick_edit_hands_back_the_new_revision(shop):
    sid = _seed(shop)
    before = shop["db"].get_listing(sid)["rev"]

    r = shop["client"].post(f"/api/listings/{sid}/quick-edit",
                            json={"price": 24.0})

    assert r.status_code == 200, r.text
    body = r.json()
    row = shop["db"].get_listing(sid)
    assert row["listing"]["price"] == 24.0
    assert row["rev"] == before + 1
    assert body["rev"] == row["rev"]
    saved = _save_from(shop, sid, body)
    assert saved.status_code == 200, saved.text
