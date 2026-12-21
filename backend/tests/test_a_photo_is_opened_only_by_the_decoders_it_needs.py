"""A photo is opened only by the decoders a photo needs, and only if it is whole.

Pillow picks a decoder from a file's first bytes, not its name, and it has
44 of them: Targa, PCX, SGI, Photoshop and the rest, each one more parser
fed an anonymous upload. A phone or a camera writes JPEG (MPO for portrait
and burst shots), HEIC, PNG, WebP, AVIF, GIF, BMP or TIFF, so those are the
only ones a photo is opened with now, and anything else is refused with a
sentence the seller can act on instead of becoming a listing photo.

The photo pass also decodes what arrives of a file cut short, because phone
uploads lose their last few bytes surprisingly often. It decoded ANY amount:
a 59-byte PNG claiming 7700x7700 pixels came out as a blank 1600x1600
listing photo, after the whole 59-megapixel decode. A photo missing a sliver
still goes through; one missing a quarter or more is refused.

And an upload's own name decides nothing it should not: its suffix is kept
only if it is one of a photo's, so a NUL or a 300-character suffix cannot
turn into a 500 or a false "out of storage".
"""
from __future__ import annotations

import struct
import zlib
from io import BytesIO

import pytest

pytest.importorskip("PIL")

from PIL import Image, features  # noqa: E402

from backend.services import cutout_api, cutouts, images  # noqa: E402


def _photo(size=(640, 480), mode="RGB") -> Image.Image:
    """A photo with detail everywhere, so no stretch of it is one colour."""
    img = Image.new("RGB", size)
    for x in range(0, size[0], 16):
        for y in range(0, size[1], 16):
            img.paste(((x * 7) % 251, (y * 5) % 241, (x + y) % 239),
                      (x, y, x + 16, y + 16))
    return img.convert(mode) if mode != "RGB" else img


def _chunk(kind: bytes, body: bytes) -> bytes:
    return (struct.pack(">I", len(body)) + kind + body
            + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF))


def _liar_png(w: int = 7700, h: int = 7700) -> bytes:
    """A PNG header claiming `w`x`h` with a few dozen bytes of pixels behind
    it: the shape of the probe that became a blank listing photo."""
    rows = b"".join(b"\x00" + b"\x80" * (w * 3) for _ in range(2))
    deflate = zlib.compressobj(9)
    data = deflate.compress(rows)  # never flushed: the stream just stops
    return (b"\x89PNG\r\n\x1a\n"
            + _chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + _chunk(b"IDAT", data[:40])
            + _chunk(b"IEND", b""))


def _cut(data: bytes, keep: float) -> bytes:
    return data[:int(len(data) * keep)]


def _encoded(fmt: str, img: Image.Image, **kw) -> bytes:
    buf = BytesIO()
    img.save(buf, fmt, **kw)
    return buf.getvalue()


# --- formats nobody photographs with --------------------------------------

STRANGERS = ["PCX", "TGA", "SGI", "PPM", "QOI", "IM", "SPIDER", "DDS"]


@pytest.mark.parametrize("fmt", STRANGERS)
def test_a_file_in_a_format_no_camera_writes_is_refused(tmp_path, fmt):
    src = tmp_path / "photo.jpg"  # the name says JPEG; the bytes do not
    img = _photo(mode="L") if fmt == "SPIDER" else _photo()
    src.write_bytes(_encoded(fmt, img))
    with pytest.raises(ValueError) as caught:
        images._load(src)
    message = str(caught.value)
    assert "JPEG" in message and "HEIC" in message
    assert str(tmp_path) not in message  # a sentence, not a path


def test_the_batch_says_so_and_goes_on(tmp_path):
    src_dir = tmp_path / "src"
    src_dir.mkdir()
    (src_dir / "a.jpg").write_bytes(_encoded("PCX", _photo()))
    _photo().save(src_dir / "b.jpg", quality=90)
    results = images.optimize_all(src_dir, tmp_path / "out")
    assert "JPEG" in results[0]["error"]
    assert not (tmp_path / "out" / "img_000.jpg").exists()
    assert results[1]["output_size"] == (640, 480)


def test_the_ai_thumbnails_refuse_it_too(tmp_path):
    src = tmp_path / "photo.jpg"
    src.write_bytes(_encoded("TGA", _photo()))
    with pytest.raises(ValueError):
        images.thumb_jpeg(src)


def test_the_studio_opens_a_source_the_same_way():
    """The studio's preview decodes bytes the client sends."""
    with pytest.raises(ValueError):
        cutouts.decode(_encoded("PCX", _photo()))
    with pytest.raises(ValueError):
        cutouts.decode(_cut(_encoded("PNG", _photo()), 0.3))
    assert cutouts.decode(_encoded("PNG", _photo())).size == (640, 480)


def test_photoroom_s_answer_is_read_only_as_an_image():
    sent = _photo()
    with pytest.raises(cutout_api.PhotoroomError):
        cutout_api._decode(_encoded("TGA", _photo(mode="RGBA")), sent)
    assert cutout_api._decode(_encoded("PNG", _photo(mode="RGBA")), sent).mode == "RGBA"


# --- every format a phone or camera writes still opens ----------------------

def _heif_ready() -> bool:
    try:
        import pillow_heif  # noqa: F401
    except Exception:  # noqa: BLE001
        return False
    return True


PHONE = {
    "jpeg": lambda: _encoded("JPEG", _photo(), quality=90),
    "progressive jpeg": lambda: _encoded("JPEG", _photo(), progressive=True),
    "mpo": lambda: _encoded("MPO", _photo(), save_all=True,
                            append_images=[_photo().rotate(180)]),
    "png": lambda: _encoded("PNG", _photo()),
    "png with transparency": lambda: _encoded("PNG", _photo(mode="RGBA")),
    "16-bit greyscale png": lambda: _encoded("PNG", _photo(mode="I;16")),
    "palette png": lambda: _encoded("PNG", _photo(mode="P")),
    "webp": lambda: _encoded("WEBP", _photo(), quality=90),
    "gif": lambda: _encoded("GIF", _photo(mode="P")),
    "bmp": lambda: _encoded("BMP", _photo()),
    "tiff": lambda: _encoded("TIFF", _photo()),
    "16-bit tiff": lambda: _encoded("TIFF", _photo(mode="I;16")),
    "compressed tiff": lambda: _encoded("TIFF", _photo(),
                                        compression="tiff_lzw"),
    "heic": lambda: _encoded("HEIF", _photo(), quality=90),
    "avif": lambda: _encoded("AVIF", _photo(), quality=90),
}


@pytest.mark.parametrize("kind", sorted(PHONE))
def test_every_format_a_phone_writes_still_opens(tmp_path, kind):
    if kind == "heic" and not _heif_ready():
        pytest.skip("HEIF support is not installed here")
    if kind == "avif" and not features.check("avif"):
        pytest.skip("AVIF support is not built into this Pillow")
    src = tmp_path / "photo.bin"
    src.write_bytes(PHONE[kind]())
    img, shot = images._load(src)
    assert shot == (640, 480) and img.size == (640, 480)
    assert img.mode == "RGB"
    if kind == "mpo":
        with images.open_image(src) as raw:
            assert raw.format == "MPO"


def test_an_open_photo_says_what_it_is(tmp_path):
    """open_image is the one door: it hands back the opened (not yet
    decoded) photo, so callers can read its size and draft it first."""
    src = tmp_path / "a.png"
    _photo().save(src)
    with images.open_image(src) as img:
        assert img.format == "PNG" and img.size == (640, 480)
    with images.open_image(BytesIO(src.read_bytes())) as img:
        assert img.format == "PNG"


# --- a file cut short -------------------------------------------------------

def test_a_file_that_claims_far_more_than_it_holds_is_refused(tmp_path):
    src = tmp_path / "liar.png"
    src.write_bytes(_liar_png())
    assert len(src.read_bytes()) < 100
    with pytest.raises(ValueError) as caught:
        images._load(src)
    assert "complete" in str(caught.value)


@pytest.mark.parametrize("fmt,suffix", [("JPEG", "jpg"), ("PNG", "png"),
                                        ("BMP", "bmp"), ("TIFF", "tif")])
def test_a_photo_missing_most_of_itself_is_refused(tmp_path, fmt, suffix):
    src = tmp_path / f"cut.{suffix}"
    src.write_bytes(_cut(_encoded(fmt, _photo()), 0.3))
    with pytest.raises(ValueError) as caught:
        images._load(src)
    assert "complete" in str(caught.value)


@pytest.mark.parametrize("fmt,suffix", [("JPEG", "jpg"), ("PNG", "png"),
                                        ("BMP", "bmp")])
def test_a_photo_missing_a_sliver_still_goes_through(tmp_path, fmt, suffix):
    src = tmp_path / f"sliver.{suffix}"
    src.write_bytes(_cut(_encoded(fmt, _photo()), 0.97))
    img, shot = images._load(src)
    assert shot == (640, 480) and img.size == (640, 480)


def test_the_sliver_a_short_file_loses_looks_as_it_always_did(tmp_path):
    """The rows a decoder never reached come out black, as Pillow leaves
    them -- not in whatever marks them as unwritten while they are checked."""
    src = tmp_path / "sliver.png"
    src.write_bytes(_cut(_encoded("PNG", _photo()), 0.97))
    img, _shot = images._load(src)
    assert all(high <= 1 for _low, high in
               img.crop((0, 476, 640, 480)).getextrema())


def test_a_jpeg_missing_only_its_end_marker_goes_through(tmp_path):
    src = tmp_path / "no_eoi.jpg"
    data = _encoded("JPEG", _photo(), quality=90)
    assert data.endswith(b"\xff\xd9")
    src.write_bytes(data[:-2])
    img, _shot = images._load(src)
    assert img.size == (640, 480)


def test_a_cutout_png_missing_a_sliver_still_goes_through(tmp_path):
    """A photo already cut out (an iPhone "lift subject") is mostly fully
    transparent pixels, which decode to the same bytes a decoder that ran out
    of data leaves behind. A sliver missing from one is still a photo."""
    item = _photo((240, 180))
    cut = Image.new("RGBA", (640, 480), (0, 0, 0, 0))
    cut.paste(item, (200, 150))
    src = tmp_path / "lifted.png"
    src.write_bytes(_cut(_encoded("PNG", cut), 0.97))
    img, _shot = images._load(src)
    assert img.size == (640, 480)


def test_a_whole_photo_with_a_plain_white_bottom_goes_through(tmp_path):
    """One colour across the bottom of the frame is a backdrop, not a
    missing part -- only a decoder that ran out of data is suspected."""
    img = _photo()
    img.paste((255, 255, 255), (0, 240, 640, 480))
    src = tmp_path / "sweep.png"
    img.save(src)
    out, _shot = images._load(src)
    assert out.size == (640, 480)


# --- the name an upload arrives with ----------------------------------------

@pytest.mark.parametrize("name,expected", [
    ("IMG_0001.JPG", ".jpg"),
    ("portrait.HEIC", ".heic"),
    ("scan.tiff", ".tiff"),
    ("shot.webp", ".webp"),
    ("x.avif", ".avif"),
    ("photo", ".jpg"),
    ("", ".jpg"),
    (None, ".jpg"),
    ("evil.p\x00ng", ".jpg"),
    ("long." + "x" * 300, ".jpg"),
    ("../../etc/passwd", ".jpg"),
    ("photo.php", ".jpg"),
    ("photo.jpg/", ".jpg"),
])
def test_an_upload_name_only_keeps_a_photo_suffix(name, expected):
    assert images.upload_suffix(name) == expected


def test_a_hostile_suffix_can_be_written(tmp_path):
    """What the upload routes do with the suffix: name the original on the
    volume. A NUL made that a 500, a 300-character suffix a false 507."""
    for name in ("evil.p\x00ng", "long." + "x" * 300):
        dst = tmp_path / f"src_000{images.upload_suffix(name)}"
        dst.write_bytes(b"x")
        assert dst.exists()


def test_the_photo_pass_reads_every_suffix_it_keeps(tmp_path):
    """Whatever upload_suffix keeps, the pass picks up as a photo."""
    for name in ("a.JPG", "b.heic", "c.png", "d.webp", "e.tif", "f.avif",
                 "g.gif", "h.bmp", "i.jpeg"):
        assert images.upload_suffix(name) in images._EXTS
