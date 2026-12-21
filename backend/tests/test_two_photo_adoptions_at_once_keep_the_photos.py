"""Two adoptions of one imported listing's photos at once keep the photos.

Adopting an imported listing's eBay photos clears whatever in its folder no
import vouched for, then downloads them again. Four paths adopt -- the
editor's prepare-for-editing, a bulk fill, end-and-relist and a crosspost --
and nothing stopped two from running on one listing at once (the seller
opens the editor while a bulk fill reaches the same listing). The second
cleared the files the first had just written, before the first had written
the manifest that vouches for them; when its own download then failed, the
listing was left naming photos that were no longer on disk.

Adoption now runs one at a time per listing, and the second run decides on
the row as it is when its turn comes: the photos the first one adopted are
kept, and nothing is downloaded twice.
"""
from __future__ import annotations

import io
import threading
import time

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from backend import main, objstore, storage  # noqa: E402
from backend.services import image_import  # noqa: E402

ITEM = "256987654321"
RID = f"ebay-{ITEM}"
URLS = ["https://i.ebayimg.com/images/g/aaa/s-l1600.jpg",
        "https://i.ebayimg.com/images/g/bbb/s-l1600.jpg"]


def _jpeg() -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (32, 32), (20, 120, 220)).save(buf, "JPEG")
    return buf.getvalue()


def test_a_second_adoption_never_clears_the_first_ones_photos(
        dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *a, **k: None)
    assert dbmod.upsert_listing(RID, {"title": "Brass lamp", "source": "ebay",
                                      "ebay_listing_id": ITEM,
                                      "image_urls": URLS, "images": []},
                                status="published", user_id="u-lamp")
    rec_a = dbmod.get_listing(RID)
    rec_b = dbmod.get_listing(RID)

    first_wrote = threading.Event()
    second_cleared = threading.Event()
    imports: list[int] = []
    photo = _jpeg()

    def download(record_id, urls):
        """The first download writes its files, then -- before its manifest
        -- gives a second run its chance to clear the folder. A second
        download fails, as eBay does when asked again too soon."""
        imports.append(1)
        if len(imports) > 1:
            return []
        opt = storage.optimized_dir(record_id)
        orig = storage.original_dir(record_id)
        entries = {}
        for i, url in enumerate(urls):
            (orig / f"src_{i:03d}.jpg").write_bytes(photo)
            (opt / f"img_{i:03d}.jpg").write_bytes(photo)
            entries[f"img_{i:03d}.jpg"] = {
                "sha256": image_import.file_sha(opt / f"img_{i:03d}.jpg"),
                "source_url": url}
        first_wrote.set()
        second_cleared.wait(timeout=1.5)
        image_import._save_manifest(record_id, {"imported_at": int(time.time()),
                                                "images": entries})
        return list(entries)

    real_clear = image_import.clear_untrusted
    clears: list[int] = []

    def clear(record_id, keep):
        clears.append(1)
        removed = real_clear(record_id, keep)
        if len(clears) > 1:
            second_cleared.set()
        return removed

    monkeypatch.setattr(image_import, "import_listing_images", download)
    monkeypatch.setattr(image_import, "clear_untrusted", clear)

    answers: dict = {}

    def adopt(key, rec):
        answers[key] = main._adopt_imported_images(RID, rec)

    first = threading.Thread(target=adopt, args=("first", rec_a))
    first.start()
    assert first_wrote.wait(timeout=10)
    second = threading.Thread(target=adopt, args=("second", rec_b))
    second.start()
    first.join(timeout=20)
    second.join(timeout=20)

    want = ["img_000.jpg", "img_001.jpg"]
    assert answers == {"first": want, "second": want}
    assert dbmod.get_listing(RID)["listing"]["images"] == want
    for name in want:
        assert (storage.optimized_dir(RID) / name).is_file(), name
        assert (storage.original_dir(RID)
                / name.replace("img_", "src_")).is_file(), name
    assert imports == [1]
