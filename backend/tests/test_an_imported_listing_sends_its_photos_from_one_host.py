"""An imported listing's photos go to eBay from one host (PB-13).

eBay's newer API refuses a photo set that is partly on eBay's servers and
partly elsewhere: "Either all eBay Picture Services (EPS) or all self-hosted
picture URLs may be used in this array, but not a combination of both". An
imported listing's stored links can be such a mix, because eBay doesn't
always copy a picture onto its servers and the store sync reads back what it
holds. The publish used to send those links as they were whenever the
seller's working copies weren't on the volume: Trading took them, the new
client refused them before sending, and the write stayed on Trading, which
eBay switches off on June 30, 2027.

Now, when an edit or relist sends photos and the stored links mix hosts, the
seller's working copies go instead, all from this app:

  - copies the reclaim pass moved to R2 are pulled back;
  - a listing never opened in the editor has its photos copied in, as an
    adoption would, and keeps them;
  - when any one photo can't be had, the links go as they were, never a
    photo short;
  - links all on one host, and edits that don't send photos, are untouched.

No eBay call is made here: both clients are replaced by fakes.
"""
from __future__ import annotations

from io import BytesIO
from urllib.parse import urlparse

import pytest

pytest.importorskip("PIL")

from PIL import Image  # noqa: E402

from backend import config, objstore, storage  # noqa: E402
from backend.marketplaces import ebay_provider  # noqa: E402
from backend.marketplaces.base import PublishContext  # noqa: E402
from backend.models import Listing  # noqa: E402
from backend.services import ebay_listing_api as api  # noqa: E402
from backend.services import image_import  # noqa: E402
from backend.services import listing_api_route as route  # noqa: E402
from backend.services import listing_shadow as shadow  # noqa: E402
from backend.services import listing_sync  # noqa: E402

SID = "ebay-335500112233"
ITEM = "335500112233"
BASE = "https://app.thryftshop.com"
EPS = "https://i.ebayimg.com/images/g/a1/s-l1600.jpg"
EPS_2 = "https://i.ebayimg.com/images/g/b2/s-l1600.jpg"
# A picture eBay kept on this app's host rather than copying it.
OURS = f"{BASE}/media/published-7/optimized/img_000.jpg"
TOKEN = "v^1.1#i^1#access-token-for-one-host-tests"
CREDS = {"access_token": TOKEN, "ebay_username": "", "_uid": "u1"}
# Before any fixture replaces it.
REAL_PUSH_EDIT = listing_sync.push_edit


def _jpeg(color) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 48), color).save(buf, "JPEG")
    return buf.getvalue()


@pytest.fixture
def seller(monkeypatch, tmp_path):
    """The imported publish route on a scratch volume, with eBay, the
    database and the background replaced. Records what would be sent."""
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(config, "APP_ORIGINS", (BASE,))
    monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES", frozenset())
    monkeypatch.setattr(objstore, "enabled", lambda: False)

    def no_network(url):
        raise AssertionError(f"fetched from eBay: {url}")
    monkeypatch.setattr(image_import, "fetch_ebay_image", no_network)

    sent: dict = {"revise": [], "relist": [], "background": [], "records": []}
    monkeypatch.setattr(ebay_provider, "preflight_issues",
                        lambda uid, listing, mode: [])
    monkeypatch.setattr(
        ebay_provider.listing_sync, "push_edit",
        lambda token, listing, image_urls=None:
            sent["revise"].append(list(image_urls or ())) or {"listing_id": ITEM})
    monkeypatch.setattr(
        ebay_provider.listing_sync, "create_on_ebay",
        lambda token, listing, urls, **k:
            sent["relist"].append(list(urls or ())) or {"listing_id": "335500999999"})

    def record(session_id, dump, status, uid, base=None):
        sent["records"].append(dump)
        return True
    monkeypatch.setattr(ebay_provider, "_record_published", record)
    monkeypatch.setattr(ebay_provider, "_write_changes", lambda *a, **k: True)
    monkeypatch.setattr(ebay_provider.db, "upsert_listing", lambda *a, **k: True)
    monkeypatch.setattr(
        ebay_provider, "run_in_background",
        lambda fn, *a, what="", **k: sent["background"].append(what))
    return sent


def _photos(session_id, *colors) -> list[str]:
    opt = storage.optimized_dir(session_id)
    names = []
    for i, color in enumerate(colors):
        name = f"img_{i:03d}.jpg"
        (opt / name).write_bytes(_jpeg(color))
        names.append(name)
    return names


def _listing(**over) -> Listing:
    fields = dict(title="Royal Stafford teacup", condition="USED_EXCELLENT",
                  category_id="20697", price=25.0, quantity=1,
                  description="Hand painted.", package_weight_lb=1.0,
                  source="ebay", ebay_listing_id=ITEM,
                  image_urls=[EPS, OURS])
    fields.update(over)
    return Listing(**fields)


def _publish(listing: Listing, status="published"):
    ctx = PublishContext(session_id=SID, listing=listing, mode="live",
                         base_url=BASE, uid="u1",
                         prev_record={"status": status})
    return ebay_provider.EbayProvider()._publish_locked(ctx, dict(CREDS))


def _from_here(urls) -> list[str]:
    """The photo names, when every link is this app's own for this listing."""
    out = []
    for url in urls:
        parts = urlparse(url)
        assert f"{parts.scheme}://{parts.netloc}" == BASE, url
        segments = parts.path.split("/")
        assert segments[:4] == ["", "media", SID, "optimized"], url
        assert "sig=" in parts.query, url
        out.append(segments[4])
    return out


def _off_the_volume(monkeypatch, names):
    """The reclaim pass moved these to R2: gone from the disk, restorable."""
    opt = storage.optimized_dir(SID)
    held = {name: (opt / name).read_bytes() for name in names}
    for name in names:
        (opt / name).unlink()
    restored: list[str] = []

    def restore(key, path):
        name = key.rsplit("/", 1)[-1]
        if name not in held:
            return False
        path.write_bytes(held[name])
        restored.append(name)
        return True
    monkeypatch.setattr(objstore, "enabled", lambda: True)
    monkeypatch.setattr(objstore, "restore", restore)
    return restored


# --- what counts as a mix --------------------------------------------------------------

@pytest.mark.parametrize("urls,mixed", [
    ([EPS, OURS], True),
    ([OURS, EPS, EPS_2], True),
    ([EPS, EPS_2], False),
    ([OURS], False),
    ([], False),
    (None, False),
    # Blank entries aren't photos, and eBay takes 24: what is past the 24th
    # isn't sent, so it can't make a mix.
    ([EPS, "", "  "], False),
    ([EPS] * 24 + [OURS], False),
])
def test_a_mix_is_photos_both_on_ebay_and_elsewhere(urls, mixed):
    assert api.mixed_hosts(urls) is mixed


def test_the_new_client_still_refuses_a_mix_it_is_handed():
    with pytest.raises(api.NotSent):
        api.check_photos([EPS, OURS])
    assert api.check_photos([OURS]) == [OURS]


# --- an edit that sends photos -----------------------------------------------------------

def test_copies_moved_to_r2_are_brought_back_and_sent_from_here(seller, monkeypatch):
    names = _photos(SID, "red", "blue")
    image_import.mark_synced(SID, names)
    restored = _off_the_volume(monkeypatch, names)
    # The seller put the blue one first.
    listing = _listing(images=["img_001.jpg", "img_000.jpg"]).mark_dirty("images")

    assert _publish(listing).ok
    [urls] = seller["revise"]
    assert _from_here(urls) == ["img_001.jpg", "img_000.jpg"]
    assert api.check_photos(urls) == urls
    assert sorted(restored) == names
    # eBay took copies from here: the manifest is re-based on them and the
    # links eBay made are read back, as after any photo change.
    assert not image_import.images_changed(SID, ["img_001.jpg", "img_000.jpg"])
    assert "EPS URL refresh" in seller["background"]


def test_copies_on_the_volume_are_sent_even_when_unchanged(seller):
    names = _photos(SID, "red", "blue")
    image_import.mark_synced(SID, names)
    # Dirty without a file changing: what Trading would get is the stored
    # links, which the new API refuses.
    listing = _listing(images=names).mark_dirty("image_urls")

    assert _publish(listing).ok
    [urls] = seller["revise"]
    assert _from_here(urls) == names


def test_an_edit_that_sends_no_photos_gathers_none(seller, monkeypatch):
    names = _photos(SID, "red", "blue")
    image_import.mark_synced(SID, names)
    restored = _off_the_volume(monkeypatch, names)
    listing = _listing(images=names).mark_dirty("price")

    assert _publish(listing).ok
    # Neither API sends photos on this edit (build_revise_item and
    # build_update_input alike), so nothing is fetched for it.
    assert seller["revise"] == [[EPS, OURS]]
    assert restored == []


def test_links_all_on_ebay_are_sent_as_they_are(seller, monkeypatch):
    names = _photos(SID, "red", "blue")
    image_import.mark_synced(SID, names)
    restored = _off_the_volume(monkeypatch, names)
    listing = _listing(images=names, image_urls=[EPS, EPS_2]).mark_dirty("images")

    assert _publish(listing).ok
    assert seller["revise"] == [[EPS, EPS_2]]
    assert restored == []
    assert "EPS URL refresh" not in seller["background"]


def test_a_photo_that_cant_be_had_leaves_the_links_as_they_were(seller, monkeypatch, caplog):
    names = _photos(SID, "red", "blue")
    image_import.mark_synced(SID, names)
    _off_the_volume(monkeypatch, ["img_000.jpg"])
    (storage.optimized_dir(SID) / "img_001.jpg").unlink()   # and not in R2
    listing = _listing(images=names).mark_dirty("images")

    assert _publish(listing).ok
    # Never a photo short: the stored links go, which Trading takes and the
    # new client refuses before sending.
    assert seller["revise"] == [[EPS, OURS]]
    assert "couldn't all be gathered here" in caplog.text
    assert "EPS URL refresh" not in seller["background"]


def test_a_name_that_isnt_a_plain_file_name_is_not_followed(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    monkeypatch.setattr(objstore, "enabled", lambda: False)
    _photos(SID, "red")
    # Another seller's photo, one folder over.
    _photos("published-7", "green")
    other = f"../../{storage.safe_session_name('published-7')}/optimized/img_000.jpg"
    assert (storage.optimized_dir(SID) / other).is_file()
    assert image_import.working_copies(SID, [other], []) == []
    assert image_import.working_copies(SID, ["img_000.jpg", other], []) == []
    assert image_import.working_copies(SID, ["img_000.jpg"], []) == ["img_000.jpg"]


# --- a relist of a listing never opened in the editor -----------------------------------

def test_a_relist_copies_the_photos_in_and_keeps_them(seller, monkeypatch):
    # The picture on this app's host is copied from the volume; the one on
    # eBay's is fetched from eBay's servers, as an adoption does.
    (storage.optimized_dir("published-7") / "img_000.jpg").write_bytes(_jpeg("green"))
    fetched: list[str] = []
    monkeypatch.setattr(image_import, "fetch_ebay_image",
                        lambda url: fetched.append(url) or _jpeg("red"))
    listing = _listing(images=[])

    assert _publish(listing, status="ended").ok
    [urls] = seller["relist"]
    assert _from_here(urls) == ["img_000.jpg", "img_001.jpg"]
    assert fetched == [EPS]
    # The listing keeps the copies, so the next edit has them, and they go
    # to R2 like an adoption's.
    assert seller["records"][-1]["images"] == ["img_000.jpg", "img_001.jpg"]
    assert "one-host photo R2 push" in seller["background"]


def test_a_relist_whose_photo_wont_download_sends_the_links_as_they_were(seller, monkeypatch):
    def gone(url):
        raise ValueError("404")
    monkeypatch.setattr(image_import, "fetch_ebay_image", gone)
    (storage.optimized_dir("published-7") / "img_000.jpg").write_bytes(_jpeg("green"))
    listing = _listing(images=[])

    assert _publish(listing, status="ended").ok
    assert seller["relist"] == [[EPS, OURS]]
    assert all(not r.get("images") for r in seller["records"])
    assert "one-host photo R2 push" not in seller["background"]


# --- end to end: the edit is made on the newer API -----------------------------------------

def test_with_the_edit_switch_on_the_newer_api_makes_the_edit(seller, monkeypatch):
    """The point of all this: before, this edit was refused by the new
    client before sending and went to Trading."""
    shadow.reset()
    route.reset()
    shadow.note_token(TOKEN, [api.LISTING_SCOPE, api.LISTING_READ_SCOPE,
                              "https://api.ebay.com/oauth/api_scope"])
    monkeypatch.setattr(config, "EBAY_LISTING_API_WRITES", frozenset({"edit"}))
    # The real push_edit this time, so the route and the client run.
    monkeypatch.setattr(ebay_provider.listing_sync, "push_edit",
                        REAL_PUSH_EDIT)
    monkeypatch.setattr(listing_sync.taxonomy, "sanitize_specifics",
                        lambda *a, **k: None)
    updates: list[dict] = []

    def update(token, update_input):
        updates.append(update_input)
        return {"listing": {"listingId": ITEM}}
    monkeypatch.setattr(api, "_update", update)

    def trading_revise(*a, **k):
        raise AssertionError("the edit went to Trading")
    monkeypatch.setattr(listing_sync.ebay_trading, "revise_listing", trading_revise)

    names = _photos(SID, "red", "blue")
    image_import.mark_synced(SID, names)
    _off_the_volume(monkeypatch, names)
    try:
        assert _publish(_listing(images=names).mark_dirty("images")).ok
        [sent] = updates
        assert _from_here(sent["product"]["imageUrls"]) == names
        counts = route.health()["counts"]["edit"]
        assert counts["listing_api"] == 1
        assert counts["fallback"] == counts["trading"] == 0
    finally:
        shadow.reset()
        route.reset()
