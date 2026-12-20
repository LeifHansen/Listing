"""Photos added to a listing are put on it by the server, under the lock.

"Add photos" runs as a job that can take minutes (orientation, cutouts). Its
result carried the new file names and the client put them on the listing
itself, with a save of its whole copy: if the app was closed or suspended
before the job ended, the photos were processed and on the server but on no
listing, and when it did save, the whole copy went over anything changed on
the listing in those minutes.

The job now appends the new names to the listing's `images` itself, under
the row lock, once each (a job run twice does not add a photo twice), and
its result carries the list as stored -- with the listing's new revision --
for the client to adopt instead of saving. Nothing else on the listing is
touched. A client that still saves afterwards writes the same names.
"""
from __future__ import annotations

import io

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from PIL import Image  # noqa: E402

from backend import main, objstore, storage  # noqa: E402
from backend.models import Listing  # noqa: E402

UID = "u-photos"


def _jpeg() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (40, 40), (120, 30, 30)).save(buf, "JPEG")
    return buf.getvalue()


@pytest.fixture()
def shop(dbmod, monkeypatch, tmp_path):
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(main.config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(objstore, "upload_optimized", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *a, **k: None)
    during: list = []

    def optimize_batch(jobs, remove_bg=False, progress=None, **kw):
        for hook in during:
            hook()
        out = []
        for src, dst in jobs:
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(src.read_bytes())
            out.append({"file": dst.name, "bg_error": None})
        return out
    monkeypatch.setattr(main.images, "optimize_batch", optimize_batch)
    return {"db": dbmod, "during": during}


def _listing(sid, db, **over):
    doc = Listing(title="Lamp", price=20.0, images=["img_000.jpg"]).model_dump()
    doc.update(over)
    assert db.upsert_listing(sid, doc, status="draft", user_id=UID)


def _run(sid, indexes=(1, 2)):
    orig = storage.original_dir(sid)
    orig.mkdir(parents=True, exist_ok=True)
    staged = []
    for idx in indexes:
        src = orig / f"add_{idx:03d}.jpg"
        src.write_bytes(_jpeg())
        staged.append((idx, src))
    job_id = storage.new_session_id()
    main._register_bulk_job(job_id, {"id": job_id, "kind": "upload_more",
                                     "done": False, "error": None,
                                     "result": None}, uid=UID)
    main._run_upload_more_job(job_id, sid, staged, False, None, None, uid=UID)
    return main.jobstore.internal(job_id, UID) or {}


def test_the_new_photos_are_on_the_listing_when_the_job_ends(shop):
    db = shop["db"]
    sid = storage.new_session_id()
    _listing(sid, db)

    job = _run(sid)

    assert job.get("done") and not job.get("error"), job
    want = ["img_000.jpg", "img_001.jpg", "img_002.jpg"]
    row = db.get_listing(sid)
    assert row["listing"]["images"] == want
    result = job["result"]
    assert result["added"] == ["img_001.jpg", "img_002.jpg"]
    assert result["images"] == want
    assert result["rev"] == row["rev"]


def test_what_changed_on_the_listing_meanwhile_is_kept(shop):
    db = shop["db"]
    sid = storage.new_session_id()
    _listing(sid, db)
    shop["during"].append(lambda: db.mutate_listing_data(
        sid, lambda d: {**d, "title": "Lamp, retitled meanwhile",
                        "images": ["img_000.jpg"]}, user_id=UID))

    _run(sid)

    doc = db.get_listing(sid)["listing"]
    assert doc["title"] == "Lamp, retitled meanwhile"
    assert doc["images"] == ["img_000.jpg", "img_001.jpg", "img_002.jpg"]


def test_a_job_run_twice_does_not_add_a_photo_twice(shop):
    db = shop["db"]
    sid = storage.new_session_id()
    _listing(sid, db)

    _run(sid)
    _run(sid)

    assert db.get_listing(sid)["listing"]["images"] == [
        "img_000.jpg", "img_001.jpg", "img_002.jpg"]


def test_photos_for_a_listing_with_no_row_yet_are_left_to_the_draft(shop):
    db = shop["db"]
    sid = storage.new_session_id()

    job = _run(sid)

    assert job.get("done") and not job.get("error"), job
    assert job["result"]["added"] == ["img_001.jpg", "img_002.jpg"]
    assert "images" not in job["result"]
    assert db.get_listing(sid) is None
