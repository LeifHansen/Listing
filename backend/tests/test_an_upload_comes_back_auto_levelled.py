"""An upload through the listing generator comes back auto-levelled, and
Restore original gives back the photo as it was uploaded.

The pass itself -- the curve, its bound, its place before the cutout -- is
test_every_upload_is_auto_levelled.py. This is the wiring: a photo sent to
/api/upload, or added to a listing with "Add photos", is levelled on the way
in, and the one button that promises "the shot the seller uploaded" is not
quietly levelled along with it.
"""
from __future__ import annotations

import time
from io import BytesIO
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402
from PIL import Image  # noqa: E402

from backend import storage  # noqa: E402

UID = "u-levels"


def _dim_jpeg() -> bytes:
    """A grey ramp from 20 to 220: a dim, flat photo."""
    w, h = 800, 200
    row = Image.new("L", (w, 1))
    row.putdata([round(20 + 200 * x / (w - 1)) for x in range(w)])
    buf = BytesIO()
    row.resize((w, h)).convert("RGB").save(buf, "JPEG", quality=95)
    return buf.getvalue()


def _ends(path: Path) -> tuple[int, int]:
    """Luminance either side of the darkest and lightest half percent."""
    with Image.open(path) as img:
        hist = img.convert("L").histogram()
    clip = sum(hist) * 0.005
    acc, lo = 0, 0
    for v in range(256):
        acc += hist[v]
        if acc > clip:
            lo = v
            break
    acc, hi = 0, 255
    for v in range(255, -1, -1):
        acc += hist[v]
        if acc > clip:
            hi = v
            break
    return lo, hi


@pytest.fixture()
def client(dbmod, monkeypatch):
    from backend import main
    monkeypatch.setattr(main.deps, "uid", lambda request: UID)
    monkeypatch.setattr(main.deps, "assert_session_owner", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "in_background", lambda *a, **k: None)
    monkeypatch.setattr(main.objstore, "enabled", lambda: False)
    return TestClient(main.app)


def _upload(client) -> str:
    res = client.post("/api/upload",
                      files=[("files", ("a.jpg", _dim_jpeg(), "image/jpeg"))])
    assert res.status_code == 200, res.text
    return res.json()["session_id"]


def test_an_upload_is_levelled_and_restore_original_undoes_it(client):
    sid = _upload(client)
    path = storage.optimized_dir(sid) / "img_000.jpg"
    lo, hi = _ends(path)
    assert lo <= 3 and hi >= 252, f"the upload was not levelled: {lo}-{hi}"

    res = client.post("/api/image/restore-original",
                      data={"session_id": sid, "name": "img_000.jpg"})
    assert res.status_code == 200, res.text
    lo, hi = _ends(path)
    assert lo >= 17 and hi <= 223, (
        f"Restore original came back levelled: {lo}-{hi}")


def test_add_photos_are_levelled_too(client):
    sid = _upload(client)
    res = client.post(f"/api/upload-more/{sid}",
                      files=[("files", ("b.jpg", _dim_jpeg(), "image/jpeg"))])
    assert res.status_code == 200, res.text
    job = res.json()["job_id"]
    for _ in range(200):
        status = client.get(f"/api/bulk/status/{job}").json()
        if status.get("done"):
            break
        time.sleep(0.05)
    assert status.get("done") and not status.get("error"), status
    lo, hi = _ends(storage.optimized_dir(sid) / "img_001.jpg")
    assert lo <= 3 and hi >= 252, f"the added photo was not levelled: {lo}-{hi}"
