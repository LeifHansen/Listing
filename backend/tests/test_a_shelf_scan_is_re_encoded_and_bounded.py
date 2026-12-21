"""A shelf scan sends the AI small, clean pictures, and only pictures
(audit AI-11).

/api/shelf-scan read up to eight frames of up to 60 MB each and handed the
bytes to the AI unopened, labelled as JPEG: whatever the client sent went
out as it was, a phone's location in the EXIF included, and one request
could hold about a gigabyte. Now each frame is capped at
SHELF_SCAN_FRAME_BYTES before it is read, decoded, turned upright, shrunk to
SHELF_SCAN_SIDE pixels on its longer side and re-encoded as a plain JPEG
before it is sent; what does not decode is refused, and nothing is sent.
"""
from __future__ import annotations

import base64
import json
from io import BytesIO
from types import SimpleNamespace

import pytest

pytest.importorskip("fastapi")
PIL = pytest.importorskip("PIL")

from PIL import Image  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend import config, main  # noqa: E402
from backend.services import claude_ai  # noqa: E402

GPS_IFD = 0x8825
MAKE = 0x010F
ORIENTATION = 0x0112


def _photo(width: int, height: int, *, exif: bool = True,
           orientation: int = 1) -> bytes:
    img = Image.new("RGB", (width, height), (200, 120, 40))
    for x in range(0, width, 97):           # something for the encoder to keep
        img.putpixel((x, height // 2), (0, 0, 0))
    meta = Image.Exif()
    if exif:
        meta[MAKE] = "PhoneMaker"
        meta[ORIENTATION] = orientation
        meta.get_ifd(GPS_IFD)[2] = (40.0, 26.0, 46.0)   # GPSLatitude
    buf = BytesIO()
    img.save(buf, "JPEG", quality=95, exif=meta.tobytes())
    return buf.getvalue()


@pytest.fixture()
def sent(monkeypatch):
    """Every picture that reached the stand-in for the AI, decoded."""
    pictures: list[Image.Image] = []
    raw: list[bytes] = []

    def create(**kwargs):
        for part in kwargs["messages"][0]["content"]:
            if part.get("type") == "image":
                data = base64.standard_b64decode(part["source"]["data"])
                raw.append(data)
                pictures.append(Image.open(BytesIO(data)))
        return SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(
            type="text", text=json.dumps({"items": []}))])

    client = SimpleNamespace(messages=SimpleNamespace(create=create))
    monkeypatch.setattr(claude_ai, "_client", lambda: client)
    monkeypatch.setattr(config, "anthropic_ready", lambda: True)
    return SimpleNamespace(pictures=pictures, raw=raw)


def _scan(*frames: bytes):
    files = [("files", (f"f{i}.jpg", data, "image/jpeg"))
             for i, data in enumerate(frames)]
    return TestClient(main.app).post("/api/shelf-scan", files=files)


def test_a_frame_goes_out_small_upright_and_without_its_metadata(sent):
    r = _scan(_photo(3000, 2000, orientation=6))

    assert r.status_code == 200, r.text
    [picture] = sent.pictures
    assert picture.format == "JPEG"
    assert max(picture.size) <= config.SHELF_SCAN_SIDE
    # Orientation 6 is "turn 90 degrees": a wide frame shot that way is tall.
    assert picture.size[1] > picture.size[0]
    exif = picture.getexif()
    assert MAKE not in exif and GPS_IFD not in exif and ORIENTATION not in exif
    assert b"PhoneMaker" not in sent.raw[0]


def test_what_is_not_a_picture_is_refused_and_nothing_is_sent(sent):
    r = _scan(_photo(800, 600), b"\xff\xd8\xff\xe0 this is not a picture")

    assert r.status_code == 400
    assert "frame" in r.json()["detail"].lower()
    assert sent.pictures == []


def test_a_frame_over_the_cap_is_refused_before_anything_is_sent(
        sent, monkeypatch):
    monkeypatch.setattr(config, "SHELF_SCAN_FRAME_BYTES", 256 * 1024)
    big = _photo(1200, 900, exif=False) + b"\0" * (300 * 1024)

    r = _scan(_photo(800, 600), big)

    assert r.status_code == 400
    assert r.json()["detail"] == "A frame was too large."
    assert sent.pictures == []


def test_no_more_than_eight_frames_are_looked_at(sent):
    r = _scan(*[_photo(640, 480, exif=False) for _ in range(12)])

    assert r.status_code == 200, r.text
    assert len(sent.pictures) == 8
