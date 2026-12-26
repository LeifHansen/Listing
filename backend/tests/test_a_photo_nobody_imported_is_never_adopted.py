"""A photo nobody imported is never adopted as an imported listing's photo.

Opening an imported eBay listing for editing copies its eBay photos into the
app ("prepare for editing"). To survive a run that downloaded the files but
failed the database write, it took whatever was already in the listing's
folder before downloading anything. The folder of an imported listing is
named after its public eBay item id, so a stranger could put a photo there
first -- and it became the seller's listing photo, read by the AI, served
from the app, and sent to eBay with the next update.

Now only files the import itself vouched for (its manifest, with each file's
checksum) are reused. Anything else in the folder is removed and the photos
are fetched from eBay again.
"""
from __future__ import annotations

import io

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main, objstore, ratelimit, storage  # noqa: E402
from backend.services import image_import  # noqa: E402

ITEM = "256123456789"
RID = f"ebay-{ITEM}"
URLS = ["https://i.ebayimg.com/images/g/aaa/s-l1600.jpg",
        "https://i.ebayimg.com/images/g/bbb/s-l1600.jpg"]


def _jpeg(color) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (32, 32), color).save(buf, "JPEG")
    return buf.getvalue()


EBAY_PHOTO = _jpeg((20, 120, 220))
PLANTED = _jpeg((250, 0, 0))


def _colour(path) -> tuple:
    from PIL import Image

    with Image.open(path) as img:
        return img.convert("RGB").getpixel((16, 16))


@pytest.fixture()
def seller(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    # A folder of its own: the session folder is named after the listing id,
    # and a leftover from another test would decide this one.
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    ratelimit.reset()
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(objstore, "restore", lambda key, path: False)
    fetched: list[str] = []

    def _fetch(url):
        fetched.append(url)
        return EBAY_PHOTO

    monkeypatch.setattr(image_import, "fetch_ebay_image", _fetch)
    client = TestClient(main.app)
    assert client.post("/api/auth/signup",
                       json={"email": "lamp@example.com",
                             "password": "a-long-passphrase"}).status_code < 400
    uid = dbmod.get_user_by_email("lamp@example.com")["id"]
    # What the store import writes: the seller's mirror, photos still on eBay.
    assert dbmod.upsert_listing(RID, {"title": "Brass lamp", "source": "ebay",
                                      "ebay_listing_id": ITEM,
                                      "image_urls": URLS, "images": []},
                                status="published", user_id=uid)
    return client, dbmod, fetched


def _plant(name="img_000.jpg", data=PLANTED):
    (storage.optimized_dir(RID) / name).write_bytes(data)


def _prepare(client):
    resp = client.post(f"/api/listings/{RID}/prepare-for-editing")
    assert resp.status_code == 200, resp.text
    return resp.json()["images"]


def test_a_file_with_no_manifest_is_not_adopted_and_is_removed(seller):
    client, db, fetched = seller
    _plant("img_000.jpg")
    _plant("img_007.jpg")

    names = _prepare(client)

    assert fetched == URLS, "the photos must come from eBay"
    assert names == ["img_000.jpg", "img_001.jpg"]
    opt = storage.optimized_path(RID)
    assert _colour(opt / "img_000.jpg") != _colour_of(PLANTED)
    assert not (opt / "img_007.jpg").exists()
    assert db.get_listing(RID)["listing"]["images"] == names


def _colour_of(data: bytes) -> tuple:
    from PIL import Image

    with Image.open(io.BytesIO(data)) as img:
        return img.convert("RGB").getpixel((16, 16))


def test_files_the_import_vouched_for_are_reused_without_a_download(seller):
    """The case the shortcut was for: a run imported the files and then
    failed to record them."""
    client, db, fetched = seller
    assert image_import.import_listing_images(RID, URLS) == ["img_000.jpg",
                                                             "img_001.jpg"]
    fetched.clear()

    names = _prepare(client)

    assert fetched == []
    assert names == ["img_000.jpg", "img_001.jpg"]
    assert db.get_listing(RID)["listing"]["images"] == names


def test_a_file_slipped_in_beside_vouched_ones_is_not_adopted(seller):
    client, _db, fetched = seller
    image_import.import_listing_images(RID, URLS)
    fetched.clear()
    _plant("img_002.jpg")
    (storage.original_dir(RID) / "add_002.jpg").write_bytes(PLANTED)

    names = _prepare(client)

    assert fetched == []
    assert names == ["img_000.jpg", "img_001.jpg"]
    assert not (storage.optimized_path(RID) / "img_002.jpg").exists()
    assert not (storage.session_dir(RID) / "original" / "add_002.jpg").exists()
    assert (storage.session_dir(RID) / "original" / "src_000.jpg").exists()


def test_a_vouched_name_whose_file_was_swapped_is_fetched_again(seller):
    client, _db, fetched = seller
    image_import.import_listing_images(RID, URLS)
    fetched.clear()
    _plant("img_000.jpg")             # same name, different file

    names = _prepare(client)

    assert fetched == URLS
    assert names == ["img_000.jpg", "img_001.jpg"]
    assert (_colour(storage.optimized_path(RID) / "img_000.jpg")
            != _colour_of(PLANTED))
