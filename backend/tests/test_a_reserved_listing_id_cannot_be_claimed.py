"""Nobody can create the listing id the store import will use.

An imported eBay listing is stored as `ebay-<item id>`, and item ids are
public on every eBay listing page. The ownership guard let any caller through
for an id with no row (a logged-out draft has none yet), so anyone -- signed
in or not -- could create that row or its photo folder first: a save, a
draft publish, Shop Mode's Buy or an added photo was enough. The real
seller's import then wrote her listing into the squatter's row, where she
never saw it again, or adopted the squatter's photo as hers.

Only the import creates a reserved id, and always for its seller, so a
reserved id with no row -- or with a row nobody owns, which only this hole
could have made -- now answers 404 at every door, and nothing is written.
Ids the app mints for uploads are unaffected, and so is a deployment with no
database, where nothing is owned at all.

The AI doors (identify, refine, autofill) and the photo door also sit behind
the AI gate of another package, which may answer a stranger first with its
own refusal; for those the test holds the part this guard owns: refused,
nothing reached past the guard, nothing written.
"""
from __future__ import annotations

import io

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402

RID = "ebay-256123456789"
LISTING = {"title": "Vintage brass lamp", "price": 30.0, "quantity": 1}


def _jpeg() -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (200, 50, 50)).save(buf, "JPEG")
    return buf.getvalue()


def _signed_in(email: str) -> TestClient:
    client = TestClient(main.app, raise_server_exceptions=False)
    assert client.post("/api/auth/signup",
                       json={"email": email,
                             "password": "a-long-passphrase"}).status_code < 400
    return client


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    # A folder of its own: the session folder is named after the listing id,
    # and a leftover from another test would decide this one.
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(objstore, "restore", lambda key, path: False)
    monkeypatch.setattr(main.config, "vision_ready", lambda: True)
    monkeypatch.setattr(main.config, "anthropic_ready", lambda: True)
    monkeypatch.setattr(main.config, "taxonomy_ready", lambda: True)

    reached: list[str] = []

    def _past_the_guard(what):
        def _stop(*_a, **_k):
            reached.append(what)
            raise HTTPException(418, "past the guard")
        return _stop

    # The first step after the guard on each AI door. Reaching any of them
    # means the guard let the caller through.
    monkeypatch.setattr(main.deps, "charge_ai", _past_the_guard("charge"))
    monkeypatch.setattr(main.claude_ai, "refine", _past_the_guard("refine"))
    monkeypatch.setattr(main.taxonomy, "item_aspects",
                        _past_the_guard("taxonomy"))
    monkeypatch.setattr(main, "_run_upload_more_job",
                        lambda *a, **k: reached.append("upload job"))
    monkeypatch.setattr(main, "_start_identify_job",
                        lambda *a, **k: reached.append("identify job") or "j")

    anon = TestClient(main.app, raise_server_exceptions=False)
    seller = _signed_in("owner@example.com")
    owner_id = dbmod.get_user_by_email("owner@example.com")["id"]
    stranger = _signed_in("stranger@example.com")
    return {"anon": anon, "seller": seller, "stranger": stranger,
            "owner_id": owner_id, "db": dbmod, "reached": reached}


def _save(c, rid):
    return c.post(f"/api/save/{rid}", json=LISTING)


def _publish_draft(c, rid):
    return c.post("/api/publish",
                  json={"session_id": rid, "listing": LISTING, "mode": "draft"})


def _inventory_add(c, rid):
    return c.post("/api/inventory/add",
                  json={"session_id": rid, "listing": LISTING})


def _upload_more(c, rid):
    return c.post(f"/api/upload-more/{rid}",
                  files=[("files", ("a.jpg", _jpeg(), "image/jpeg"))])


def _refine(c, rid):
    return c.post("/api/refine", json={"session_id": rid, "listing": LISTING,
                                        "prompt": "make it shorter"})


def _identify(c, rid):
    return c.post(f"/api/identify/{rid}")


def _identify_async(c, rid):
    return c.post(f"/api/identify-async/{rid}")


def _autofill(c, rid):
    return c.post(f"/api/autofill-specifics/{rid}",
                  json={"session_id": rid, "mode": "draft",
                        "listing": {**LISTING, "category_id": "11450"}})


# Doors whose whole answer is this package's: the refusal is exactly 404.
OWN_DOORS = [_save, _publish_draft, _inventory_add]
# Doors another package also gates (AI and photo intake).
GATED_DOORS = [_upload_more, _refine, _identify, _identify_async, _autofill]
# Doors that only make sense with photos already in the folder: a folder a
# squatter filled before this fix, or one the sweep has not reached yet.
NEEDS_PHOTOS = {_identify, _identify_async}


def _plant_photo(rid):
    d = storage.optimized_dir(rid)
    (d / "img_000.jpg").write_bytes(_jpeg())


@pytest.mark.parametrize("who", ["anon", "seller"])
@pytest.mark.parametrize("door", OWN_DOORS + GATED_DOORS,
                         ids=lambda d: d.__name__.lstrip("_"))
def test_no_door_creates_a_reserved_id(shop, door, who):
    if door in NEEDS_PHOTOS:
        _plant_photo(RID)
    folder_before = storage.session_dir(RID).exists()

    resp = door(shop[who], RID)

    if door in OWN_DOORS and who == "seller":
        assert resp.status_code == 404, resp.text
    else:
        assert resp.status_code in (401, 403, 404), resp.text
    assert resp.status_code != 500
    assert shop["db"].get_listing(RID) is None
    assert shop["reached"] == []
    if not folder_before:
        assert not storage.session_dir(RID).exists()


def test_the_refusal_is_the_same_as_for_any_other_missing_listing(shop):
    """It must not tell a prober which item ids are about to be imported."""
    resp = _save(shop["seller"], RID)
    assert resp.status_code == 404
    assert resp.json() == {"detail": "Listing not found"}


def test_the_seller_reaches_her_listing_once_the_import_made_it(shop):
    db = shop["db"]
    # What the import writes: the mirror row, owned by its seller.
    assert db.upsert_listing(RID, {**LISTING, "ebay_listing_id": "256123456789",
                                   "source": "ebay"},
                             status="published", user_id=shop["owner_id"])

    resp = _save(shop["seller"], RID)
    assert resp.status_code == 200, resp.text
    assert db.get_listing(RID)["user_id"] == shop["owner_id"]

    for who in ("anon", "stranger"):
        assert _save(shop[who], RID).status_code == 404
    assert db.get_listing(RID)["user_id"] == shop["owner_id"]


def test_a_squatted_row_nobody_owns_is_closed_and_the_import_heals_it(shop):
    """A row this hole already made in production has no owner. Nobody can
    write to it any more, and the seller's import claims it."""
    db = shop["db"]
    assert db.upsert_listing(RID, {"title": "squatted"})      # nobody's
    for who in ("anon", "stranger", "seller"):
        assert _save(shop[who], RID).status_code == 404
    assert db.get_listing(RID)["listing"]["title"] == "squatted"

    assert db.upsert_listing(RID, {**LISTING, "source": "ebay"},
                             status="published", user_id=shop["owner_id"])
    assert _save(shop["seller"], RID).status_code == 200
    assert db.get_listing(RID)["user_id"] == shop["owner_id"]


def test_a_minted_id_still_starts_a_logged_out_draft(shop):
    rid = storage.new_session_id()
    resp = _save(shop["anon"], rid)
    assert resp.status_code == 200, resp.text
    rec = shop["db"].get_listing(rid)
    assert rec is not None and rec["user_id"] is None


def test_the_reserved_prefix_is_matched_whatever_its_case(shop):
    assert storage.is_reserved_id("EBAY-256123456789")
    assert storage.is_reserved_id(RID)
    assert not storage.is_reserved_id(storage.new_session_id())
    assert not storage.is_reserved_id("myebay-1")
    assert _save(shop["anon"], "Ebay-256123456789").status_code == 404


def test_without_a_database_the_guard_is_inert(monkeypatch, tmp_path):
    """No database means nothing is owned and nothing is imported; the
    guard must not turn every reserved-looking id into a 404 there."""
    from backend import db

    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(db.config, "DATABASE_URL", "")
    assert not db.enabled()
    client = TestClient(main.app, raise_server_exceptions=False)
    resp = _save(client, "ebay-111222333")
    assert resp.status_code == 200, resp.text
    assert storage.load_listing("ebay-111222333") is not None
