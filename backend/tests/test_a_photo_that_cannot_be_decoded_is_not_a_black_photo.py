"""A HEIC the decoder cannot read is refused, not listed as a black photo.

The HEIF plugin decodes a photo in one call to libheif. When that call
fails -- a file cut short, data libheif cannot decompress -- the plugin
checks Pillow's "load truncated images" switch, which the photo pass turns
on for phone uploads missing a few bytes, and quietly hands back a raster
nobody wrote to: an all-black photo, with no error anywhere. It went on to
the listing like that.

Now a HEIC that does not decode is refused with a sentence the seller can
act on, in the photo pass and in the small copies the AI is sent, and a
HEIC that decodes still goes through as it always did.
"""
from __future__ import annotations

from io import BytesIO

import pytest

pytest.importorskip("PIL")
pytest.importorskip("pillow_heif")

from PIL import Image  # noqa: E402

from backend.services import images  # noqa: E402


def _heic() -> bytes:
    img = Image.new("RGB", (640, 480))
    for x in range(0, 640, 16):
        for y in range(0, 480, 16):
            img.paste(((x * 7) % 251, (y * 5) % 241, 90), (x, y, x + 16, y + 16))
    buf = BytesIO()
    img.save(buf, "HEIF", quality=85)
    return buf.getvalue()


@pytest.fixture()
def broken_heic(tmp_path):
    """A HEIC whose box structure opens but whose picture is cut off: the
    header still says 640x480, so it opens; the decode then fails."""
    data = _heic()
    src = tmp_path / "IMG_0001.heic"
    src.write_bytes(data[:int(len(data) * 0.8)])
    with Image.open(src) as img:  # it opens, which is the trap
        assert img.size == (640, 480)
    return src


def test_a_heic_that_will_not_decode_is_refused(broken_heic):
    with pytest.raises(ValueError) as caught:
        images._load(broken_heic)
    message = str(caught.value)
    assert "decode" in message or "read" in message
    assert str(broken_heic.parent) not in message


def test_the_batch_reports_it_instead_of_listing_a_black_photo(broken_heic, tmp_path):
    out = tmp_path / "out"
    results = images.optimize_all(broken_heic.parent, out)
    assert results[0].get("error"), results[0]
    assert not (out / "img_000.jpg").exists()


def test_the_ai_thumbnails_refuse_it_too(broken_heic):
    with pytest.raises(ValueError):
        images.thumb_jpeg(broken_heic)


def test_a_heic_that_decodes_still_goes_through(tmp_path):
    src = tmp_path / "IMG_0002.heic"
    src.write_bytes(_heic())
    img, shot = images._load(src)
    assert shot == (640, 480) and img.size == (640, 480)
    assert img.getextrema() != ((0, 0), (0, 0), (0, 0))
