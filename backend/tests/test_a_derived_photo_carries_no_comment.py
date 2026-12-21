"""No copy this app makes of a photo carries the comment the original had.

A JPEG can hold a free-text comment segment (COM), written by editing tools
and some cameras; a PNG can hold a `comment` text chunk and a GIF a comment
extension. Any of them can hold a name, an address or a note to self. EXIF,
GPS, XMP and the colour profile were already stripped from every copy, but
Pillow's JPEG writer copies the source's comment into each JPEG it saves
unless it is told not to, so the comment rode along into the listing photo
eBay fetches, the small copies the AI is sent and the one Photoroom is sent.

Every JPEG this app derives from a photo is now written with no comment at
all. And a comment too long for a JPEG segment no longer costs the seller the
photo: it used to fail the save outright.
"""
from __future__ import annotations

import struct
from pathlib import Path

import pytest

pytest.importorskip("PIL")

from PIL import Image, PngImagePlugin  # noqa: E402

from backend.services import cutout_api, images  # noqa: E402

SECRET = "Jane Doe, 12 Elm Street, call 555-0100"
COM = 0xFE


def _markers(data: bytes) -> list[int]:
    """The JPEG marker codes in `data`, from the start of the file to the
    first scan -- where every metadata segment lives."""
    assert data[:2] == b"\xff\xd8", "not a JPEG"
    i, found = 2, []
    while i + 4 <= len(data) and data[i] == 0xFF:
        marker = data[i + 1]
        if marker == 0xFF:  # fill byte
            i += 1
            continue
        found.append(marker)
        if marker == 0xDA:  # start of scan: the pixels follow
            break
        i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    return found


def _assert_no_comment(data: bytes) -> None:
    assert COM not in _markers(data), "a COM segment survived"
    assert SECRET.encode() not in data


def _photo(size=(900, 600)) -> Image.Image:
    img = Image.new("RGB", size, (200, 190, 170))
    img.paste((40, 90, 160), (200, 150, 700, 450))
    return img


def _commented_jpeg(path: Path, text: str = SECRET) -> Path:
    _photo().save(path, "JPEG", quality=90, comment=text.encode())
    assert COM in _markers(path.read_bytes())  # the fixture is what it says
    return path


def _commented_png(path: Path, text: str = SECRET) -> Path:
    info = PngImagePlugin.PngInfo()
    info.add_text("comment", text)
    _photo().save(path, "PNG", pnginfo=info)
    with Image.open(path) as img:
        assert img.info.get("comment") == text
    return path


def _commented_gif(path: Path, text: str = SECRET) -> Path:
    _photo().convert("P").save(path, "GIF", comment=text.encode())
    with Image.open(path) as img:
        assert img.info.get("comment") == text.encode()
    return path


SOURCES = {"jpeg": ("a.jpg", _commented_jpeg),
           "png": ("a.png", _commented_png),
           "gif": ("a.gif", _commented_gif)}


@pytest.fixture(params=sorted(SOURCES))
def commented(request, tmp_path) -> Path:
    name, make = SOURCES[request.param]
    return make(tmp_path / name)


def test_the_listing_photo_has_no_comment(commented, tmp_path):
    out = tmp_path / "optimized" / "img_000.jpg"
    out.parent.mkdir()
    images.optimize(commented, out)
    _assert_no_comment(out.read_bytes())


def test_the_copies_the_ai_is_sent_have_no_comment(commented):
    _assert_no_comment(images.thumb_jpeg(commented))
    turns = images.quarter_turns_jpeg(commented)
    assert sorted(turns) == [0, 90, 180, 270]
    for data in turns.values():
        _assert_no_comment(data)


def test_the_vision_copy_has_no_comment(tmp_path):
    """A working copy written before this change still has its comment; the
    copy made from it for a vision call must not pass it on."""
    opt = tmp_path / "sess" / "optimized"
    opt.mkdir(parents=True)
    photo = _commented_jpeg(opt / "img_000.jpg")
    copy = images.vision_copy(photo, side=300)
    assert copy != photo
    _assert_no_comment(copy.read_bytes())


def test_the_photo_photoroom_is_sent_has_no_comment(commented):
    with Image.open(commented) as img:
        _assert_no_comment(cutout_api.jpeg_payload(img))


def test_an_edited_photo_written_back_has_no_comment(commented, tmp_path):
    """The studio's save and the edit routes write through write_jpeg."""
    dst = tmp_path / "edited.jpg"
    with Image.open(commented) as img:
        images.write_jpeg(img, dst)
    _assert_no_comment(dst.read_bytes())


def test_a_comment_too_long_for_a_jpeg_does_not_cost_the_photo(tmp_path):
    """A JPEG comment segment holds 65,533 bytes; a PNG text chunk holds far
    more. Carried across, the save refused the whole photo."""
    src = _commented_png(tmp_path / "long.png", text="x" * 70_000)
    results = images.optimize_all(src.parent, tmp_path / "out")
    assert "error" not in results[0], results[0]
    data = (tmp_path / "out" / "img_000.jpg").read_bytes()
    assert COM not in _markers(data)
