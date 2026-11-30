"""Every photo an upload brings in is auto-levelled -- the studio's button,
pressed for the seller on the way in, held to a bounded stretch.

What is pinned here:

  * the batch pass, which every upload goes through, stretches a dim photo's
    luminance across the range -- by one curve on all three channels, so a
    grey stays grey and a colour keeps its hue;
  * a photo that already spans the range is left exactly as it is;
  * neither end moves more than AUTO_LEVELS_MAX_SHIFT: a white shirt on a
    white sheet keeps its folds grey, and a close-up of grey knit is not
    stretched into a black-and-white pattern;
  * it runs BEFORE the cutout: the white field stays white, and the as-shot
    copy beside a cut photo carries the same tones as the cut;
  * a photo of a PICTURE (the screen's `art` verdict) is never levelled --
    on a painting or a print the tones are what is for sale;
  * a direct optimize() -- Restore original's -- does not level, and
    AUTO_LEVELS=off turns the pass's levelling off.

The route-level half (an upload through /api/upload, and Restore original
through its route) is test_an_upload_comes_back_auto_levelled.py. This file
is Pillow only, so the photo gate in CI proves it on its own.
"""
from __future__ import annotations

import pytest

pytest.importorskip("PIL")

from pathlib import Path  # noqa: E402

from PIL import Image, ImageDraw  # noqa: E402

from backend.services import cutout_api, images  # noqa: E402


def _gradient(lo: int, hi: int, size=(1600, 400)) -> Image.Image:
    """A grey ramp from `lo` on the left to `hi` on the right."""
    w, h = size
    row = Image.new("L", (w, 1))
    row.putdata([round(lo + (hi - lo) * x / (w - 1)) for x in range(w)])
    return row.resize((w, h)).convert("RGB")


def _save(img: Image.Image, path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "JPEG", quality=95)
    return path


def _ends(path: Path) -> tuple[int, int]:
    """The luminance either side of the darkest and lightest half percent:
    where auto levels measures a photo's range."""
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


def _batch(src: Path, dst: Path, **kw) -> dict:
    dst.parent.mkdir(parents=True, exist_ok=True)
    [result] = images.optimize_batch([(src, dst)], **kw)
    assert "error" not in result, result
    return result


# --- what an upload gets -------------------------------------------------------

def test_a_dim_flat_upload_is_stretched_across_the_range(tmp_path):
    src = _save(_gradient(20, 220), tmp_path / "original" / "src_000.jpg")
    assert _ends(src)[0] >= 18 and _ends(src)[1] <= 222
    _batch(src, tmp_path / "optimized" / "img_000.jpg")
    lo, hi = _ends(tmp_path / "optimized" / "img_000.jpg")
    assert lo <= 3, f"the shadows were not brought down: {lo}"
    assert hi >= 252, f"the highlights were not brought up: {hi}"


def test_one_curve_on_every_channel_so_a_grey_stays_grey():
    """The curve is measured on luminance and applied to R, G and B alike.
    A channel-by-channel stretch would turn a warm photo neutral and a grey
    one pink; this cannot: a grey of 90 and the green of (60, 90, 150) come
    out as the same number, and so on for each channel."""
    img = _gradient(30, 200, size=(400, 100))
    draw = ImageDraw.Draw(img)
    draw.rectangle((0, 0, 19, 99), fill=(60, 60, 60))
    draw.rectangle((20, 0, 39, 99), fill=(90, 90, 90))
    draw.rectangle((40, 0, 59, 99), fill=(150, 150, 150))
    draw.rectangle((60, 0, 79, 99), fill=(60, 90, 150))
    out = images.auto_levels(img)
    assert out is not img
    g60, g90, g150 = (out.getpixel((x, 50)) for x in (10, 30, 50))
    colour = out.getpixel((70, 50))
    for grey in (g60, g90, g150):
        assert grey[0] == grey[1] == grey[2], f"a grey took a cast: {grey}"
    assert colour == (g60[0], g90[0], g150[0]), (colour, g60, g90, g150)
    assert colour != (60, 90, 150), "nothing was levelled"


def test_a_photo_that_already_spans_the_range_is_left_alone():
    img = _gradient(0, 255, size=(512, 64))
    assert images.auto_levels(img) is img


# --- bounded, because nobody is looking ---------------------------------------

def test_a_white_shirt_on_a_white_sheet_keeps_its_folds_grey():
    """No blacks anywhere in the frame. Unbounded, the darkest fold (150)
    would be pulled to black and every soft shadow with it."""
    img = Image.new("RGB", (400, 400), (250, 250, 250))
    draw = ImageDraw.Draw(img)
    draw.rectangle((100, 100, 300, 300), fill=(240, 240, 240))
    draw.rectangle((150, 150, 250, 180), fill=(170, 170, 170))
    draw.rectangle((150, 200, 250, 230), fill=(150, 150, 150))
    out = images.auto_levels(img)
    fold, darkest = out.getpixel((200, 165))[0], out.getpixel((200, 215))[0]
    assert darkest > 100, f"the darkest fold went to {darkest}: crushed"
    assert fold > 130, f"a soft fold went to {fold}"
    # Still levelled, only by less: the folds are deeper than they were.
    assert fold < 170 and darkest < 150


def test_a_close_up_of_grey_knit_is_not_stretched_into_a_pattern():
    """Forty levels of texture fill the frame. Unbounded they would become
    0 and 255 -- the stitches of a grey sweater in black and white."""
    img = Image.new("RGB", (400, 400), (120, 120, 120))
    draw = ImageDraw.Draw(img)
    for x in range(0, 400, 8):
        draw.rectangle((x, 0, x + 1, 399), fill=(100, 100, 100))
        draw.rectangle((x + 4, 0, x + 5, 399), fill=(140, 140, 140))
    out = images.auto_levels(img)
    dark, light = out.getpixel((0, 10))[0], out.getpixel((4, 10))[0]
    spread = light - dark
    assert spread > 40, "nothing was levelled"
    assert spread <= 40 * 255 / (255 - 2 * 48) + 2, (
        f"the texture was stretched {spread / 40:.1f}x")
    assert dark > 60 and light < 190, (dark, light)


def test_the_bound_is_the_setting(monkeypatch):
    img = Image.new("RGB", (400, 400), (120, 120, 120))
    ImageDraw.Draw(img).rectangle((0, 0, 199, 399), fill=(100, 100, 100))
    ImageDraw.Draw(img).rectangle((200, 0, 399, 399), fill=(140, 140, 140))
    monkeypatch.setenv("AUTO_LEVELS_MAX_SHIFT", "0")
    assert images.auto_levels(img) is img
    monkeypatch.setenv("AUTO_LEVELS_MAX_SHIFT", "127")
    out = images.auto_levels(img)
    assert out.getpixel((0, 0))[0] == 0 and out.getpixel((399, 0))[0] == 255


# --- before the cutout ----------------------------------------------------------

@pytest.fixture()
def photoroom(monkeypatch):
    """Stand in for Photoroom: the dark item is subject, the rest is not."""
    def _cut(rgb):
        cut = rgb.convert("RGBA")
        cut.putalpha(rgb.convert("L").point(lambda v: 255 if v < 100 else 0))
        return cut

    monkeypatch.setattr(cutout_api, "photoroom_cutout", _cut)


def test_the_levels_go_on_before_the_cutout(tmp_path, photoroom):
    """Measured on the photo, not on a composite whose white field would
    read as its highlights; and ahead of the as-shot copy, so a cut photo
    put on another colour later has the tones this one shipped with."""
    shot = Image.new("RGB", (1200, 900), (150, 148, 145))
    ImageDraw.Draw(shot).rectangle((400, 300, 800, 600), fill=(30, 35, 45))
    src = _save(shot, tmp_path / "original" / "src_000.jpg")
    dst = tmp_path / "optimized" / "img_000.jpg"
    result = _batch(src, dst, remove_bg=True)
    assert result["background_removed"] is True
    with Image.open(dst) as cut:
        assert cut.convert("RGB").getpixel((4, 4)) == (255, 255, 255)
        item = cut.convert("RGB").getpixel((600, 450))
    kept = tmp_path / "as_shot" / "img_000.jpg"
    assert images.as_shot(dst) == kept
    with Image.open(kept) as faithful:
        backdrop = faithful.convert("RGB").getpixel((50, 50))
        item_kept = faithful.convert("RGB").getpixel((600, 450))
    assert backdrop[0] > 158, f"the as-shot copy was not levelled: {backdrop}"
    assert all(abs(a - b) <= 3 for a, b in zip(item, item_kept)), (
        f"the cut ({item}) and the as-shot copy ({item_kept}) differ in tone")
    assert max(item) < 30, f"the item was not levelled with its photo: {item}"


# --- what does not level ---------------------------------------------------------

def test_a_photo_of_a_picture_keeps_its_tones(tmp_path, monkeypatch):
    """A dark, low-key painting is dark. Levelled, it would ship brighter
    than the canvas the buyer receives. The screen's verdict reaches the
    pass the way it does in production, through _screen_for."""
    painting = _save(_gradient(20, 220), tmp_path / "original" / "src_000.jpg")
    shirt = _save(_gradient(20, 220), tmp_path / "original" / "src_001.jpg")
    monkeypatch.setattr(images, "_screen_for", lambda sources, should_stop=None: (
        {}, frozenset(), frozenset({"src_000.jpg"})))
    opt = tmp_path / "optimized"
    opt.mkdir()
    art, plain = images.optimize_batch(
        [(painting, opt / "img_000.jpg"), (shirt, opt / "img_001.jpg")])
    assert art.get("art") is True and "art" not in plain
    lo, hi = _ends(opt / "img_000.jpg")
    assert lo >= 17 and hi <= 223, f"the picture was levelled: {lo}-{hi}"
    lo, hi = _ends(opt / "img_001.jpg")
    assert lo <= 3 and hi >= 252, f"the photo beside it was not: {lo}-{hi}"


def test_a_picture_is_spared_even_when_levels_are_asked_for(tmp_path):
    """The exemption lives in optimize itself, so no caller -- a new upload
    path, a resume -- can level a picture by passing levels=True."""
    src = _save(_gradient(20, 220), tmp_path / "original" / "src_000.jpg")
    (tmp_path / "optimized").mkdir()
    images.optimize(src, tmp_path / "optimized" / "img_000.jpg",
                    levels=True, art=True)
    lo, hi = _ends(tmp_path / "optimized" / "img_000.jpg")
    assert lo >= 17 and hi <= 223, (lo, hi)


def test_a_direct_optimize_like_restore_originals_does_not_level(tmp_path):
    src = _save(_gradient(20, 220), tmp_path / "original" / "src_000.jpg")
    (tmp_path / "optimized").mkdir()
    images.optimize(src, tmp_path / "optimized" / "img_000.jpg")
    lo, hi = _ends(tmp_path / "optimized" / "img_000.jpg")
    assert lo >= 17 and hi <= 223, (lo, hi)


def test_the_switch_turns_it_off(tmp_path, monkeypatch):
    monkeypatch.setenv("AUTO_LEVELS", "off")
    src = _save(_gradient(20, 220), tmp_path / "original" / "src_000.jpg")
    _batch(src, tmp_path / "optimized" / "img_000.jpg")
    lo, hi = _ends(tmp_path / "optimized" / "img_000.jpg")
    assert lo >= 17 and hi <= 223, (lo, hi)
