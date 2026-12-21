"""Card-aware crops and checks -- for READING a card, never for the listing.

The listing photo of a card is the seller's own, kept whole: the photo pass
already treats a card as a picture (orient's screen), so a cutout keeps
everything inside its outer edge and nothing is levelled, sharpened or
re-drawn. Nothing in this module writes a file.

What lives here is what the card READ needs and a whole-frame photo cannot
give it: a slab's certification number is a dozen pixels tall in a 1092px
frame, and a card number on the bottom border is smaller still. So for the
read, and only for it:

  * the card's (or slab's) outline is found by the same geometry the art
    path trusts (artwork.outline) and the card is perspective-corrected,
  * the slab LABEL band and the card's NUMBER band are cropped from the
    full-size photo and upscaled, the way tag crops are,
  * blur and glare are measured, so the seller is asked for a better photo
    when the one they gave cannot be read, instead of the read guessing.
"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from ...config import log

# Rough proportions of what is being read, as fractions of the card/slab
# height once it stands upright. A PSA/BGS/SGC/CGC label sits in the top
# fifth to quarter of the slab; a card's number, set line and copyright run
# along its bottom border on the front and anywhere on the back.
_LABEL_BAND = (0.0, 0.30)
_BOTTOM_BAND = (0.78, 1.0)
_UPSCALE_TO = 1400
_BLUR_FLOOR = 60.0        # variance of the edge image under which text smears
_GLARE_SHARE = 0.06       # share of near-white, colourless pixels on the card


def _open(path: Path):
    from PIL import Image, ImageOps
    img = Image.open(path)
    img = ImageOps.exif_transpose(img)
    return img.convert("RGB")


def card_region(rgb):
    """The card or slab, perspective-corrected and upright when its outline
    can be found; the photo as it is when it cannot. Never None."""
    from PIL import Image

    from .. import artwork
    try:
        quads = artwork.outline(rgb)
    except Exception as exc:  # noqa: BLE001 - geometry is best-effort
        log.info("card outline failed: %s", type(exc).__name__)
        quads = None
    if not quads:
        return rgb
    q = quads[0]
    # artwork's corners run clockwise from top-left; PIL's QUAD transform
    # wants upper-left, lower-left, lower-right, upper-right.
    (tlx, tly), (trx, try_), (brx, bry), (blx, bly) = q

    def dist(a, b):
        return ((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5
    width = int(max(dist((tlx, tly), (trx, try_)), dist((blx, bly), (brx, bry))))
    height = int(max(dist((tlx, tly), (blx, bly)), dist((trx, try_), (brx, bry))))
    if width < 40 or height < 40:
        return rgb
    out = rgb.transform((width, height), Image.QUAD,
                        (tlx, tly, blx, bly, brx, bry, trx, try_),
                        resample=Image.BICUBIC)
    # Cards and slabs are portrait. A landscape result is a card lying on
    # its side, which the read handles better upright -- and only the READ
    # sees this copy.
    if out.width > out.height * 1.15:
        out = out.rotate(90, expand=True)
    return out


def _band(img, band: tuple[float, float]):
    top, bottom = band
    box = (0, int(img.height * top), img.width, max(int(img.height * bottom),
                                                    int(img.height * top) + 1))
    crop = img.crop(box)
    if crop.width < _UPSCALE_TO:
        from PIL import Image
        scale = _UPSCALE_TO / max(1, crop.width)
        crop = crop.resize((int(crop.width * scale), max(1, int(crop.height * scale))),
                           Image.LANCZOS)
    return crop


def sharpness(img) -> float:
    """How much fine edge the photo holds -- the variance of its edge image.
    Low means smeared: text there cannot be read whatever reads it."""
    from PIL import ImageFilter, ImageStat
    gray = img.convert("L")
    if max(gray.size) > 1000:
        gray = gray.copy()
        gray.thumbnail((1000, 1000))
    edges = gray.filter(ImageFilter.FIND_EDGES)
    return float(ImageStat.Stat(edges).var[0])


def glare(img) -> float:
    """The share of the card that is blown-out white with no colour in it:
    light bouncing off a sleeve, a top loader or a slab. Measured inside the
    border, so a white-bordered card is not mistaken for glare."""
    from PIL import ImageChops
    w, h = img.size
    inset = (int(w * 0.12), int(h * 0.12), int(w * 0.88), int(h * 0.88))
    small = img.crop(inset) if w > 20 and h > 20 else img.copy()
    small.thumbnail((400, 400))
    _, sat, val = small.convert("HSV").split()
    bright = val.point(lambda x: 255 if x >= 245 else 0)
    grey = sat.point(lambda x: 255 if x <= 25 else 0)
    blown = ImageChops.multiply(bright, grey).histogram()[255]
    return blown / max(1, small.width * small.height)


def inspect(path: Path, role: str = "") -> dict:
    """Crops and checks for one photo, for the card read.

    {"crops": [(label, PIL image)], "issues": ["blur", "glare"]}. A label
    photo, or the front of a slab, gets the LABEL band; every card face gets
    its bottom band, where the number and set line live. Never raises: a
    photo that cannot be opened gives nothing back."""
    try:
        rgb = _open(path)
    except Exception as exc:  # noqa: BLE001
        log.info("card imaging: could not open %s: %s", getattr(path, "name", path),
                 type(exc).__name__)
        return {"crops": [], "issues": []}
    region = card_region(rgb)
    crops = []
    role = (role or "").lower()
    if role in ("", "front", "label"):
        crops.append(("label", _band(region, _LABEL_BAND)))
    if role in ("", "front", "back"):
        crops.append(("number", _band(region, _BOTTOM_BAND)))
    issues = []
    try:
        if sharpness(region) < _BLUR_FLOOR:
            issues.append("blur")
        if glare(region) > _GLARE_SHARE:
            issues.append("glare")
    except Exception as exc:  # noqa: BLE001
        log.info("card imaging: checks failed: %s", type(exc).__name__)
    return {"crops": crops, "issues": issues}


def crops_for(paths: list[Path], roles: Optional[dict] = None,
              limit: int = 4) -> tuple[list, list[str]]:
    """Crops for the card read across a draft's photos, and the photo issues
    found. `roles` maps a photo's file name to front/back/label/detail when
    the scanner knew; without it the first two photos are read as a card's
    front and back."""
    roles = roles or {}
    crops: list = []
    issues: list[str] = []
    for i, path in enumerate(paths[:4]):
        role = roles.get(Path(path).name, "") or ("front" if i == 0 else "back" if i == 1 else "detail")
        if role == "detail":
            continue
        found = inspect(Path(path), role)
        for label, img in found["crops"]:
            if len(crops) < limit:
                crops.append((f"photo {i + 1} {label}", img))
        for issue in found["issues"]:
            if issue not in issues:
                issues.append(issue)
    return crops, issues
