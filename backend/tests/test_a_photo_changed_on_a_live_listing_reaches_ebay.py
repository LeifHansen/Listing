"""A photo changed on a listing that is already live has to reach the listing.

A revise carries only the fields marked as edited, and a save works that out
by comparing what the editor sent with what is stored. The photo routes write
straight onto the stored record (a reorder, a delete) or onto the file itself
(a rotate, a crop, a restore, a cutout), so by the time the seller pressed
Update there was nothing left to compare. eBay was sent a revise with no
<PictureDetails>, the seller was told the listing had been updated, and the
checksums were re-baselined as if eBay had taken the new photos.

An edit in place has a second trap behind that one. eBay remembers the URL
each picture came from and does not fetch it again while the URL is the same
(eBay's knowledge base, article 2207), and a rotated img_000.jpg is still
img_000.jpg. So the URL has to change when the bytes do.

And the rule that must survive all of it: <PictureDetails> REPLACES the
listing's whole photo set, so an edit to anything else must not carry it, or
it discards photos the seller added on eBay.

These drive the real routes and the real eBay provider, and read the request
eBay would have been sent. Only the wire is faked (see the video's twin of
this file, whose fixture this builds on).
"""
from __future__ import annotations

import io
import re
import time
from urllib.parse import parse_qs, urlsplit

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from PIL import Image, ImageDraw  # noqa: E402

from backend import storage  # noqa: E402
from backend.services import image_import  # noqa: E402
from backend.services.ebay_trading import TradingError, UnknownOutcome  # noqa: E402
from backend.tests.test_a_listing_carries_as_many_videos_as_ebay_takes import (  # noqa: E402
    mp4_bytes,
)
from backend.tests.test_a_video_added_to_a_live_listing_reaches_ebay import (  # noqa: E402,F401
    SID, _ids, _update, shop,
)

A, B, C = "img_000.jpg", "img_001.jpg", "img_002.jpg"
COLOURS = {A: (200, 40, 40), B: (40, 200, 40), C: (40, 40, 200)}
EPS = [f"https://i.ebayimg.com/{n}.jpg" for n in ("a", "b", "c")]


def _jpeg(colour, size=(640, 480)) -> bytes:
    """A photo that looks different every way up."""
    img = Image.new("RGB", size, (235, 235, 235))
    ImageDraw.Draw(img).rectangle((20, 20, 300, 160), fill=colour)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=95)
    return buf.getvalue()


@pytest.fixture
def gallery(shop, monkeypatch):  # noqa: F811 - the imported fixture
    """`shop`, holding a live listing with three photos eBay already has:
    the app's copies on disk, and the checksums of what eBay last took."""
    from backend.marketplaces import ebay_provider

    client, state = shop
    opt = storage.optimized_dir(SID)
    for name, colour in COLOURS.items():
        (opt / name).write_bytes(_jpeg(colour))
    image_import.mark_synced(SID, [A, B, C])
    state["row"]["listing"].update(images=[A, B, C], image_urls=list(EPS))
    # The refresh asks eBay for the URLs it minted, on a thread of its own.
    state["refreshed"] = []
    monkeypatch.setattr(ebay_provider, "refresh_eps_urls",
                        lambda *a, **k: state["refreshed"].append(a[0]))
    return client, state


def _urls(body: str) -> list[str]:
    return re.findall(r"<PictureURL>(.*?)</PictureURL>", body)


def _names(body: str) -> list[str]:
    """The photos a request carries, as the app's own file names, in order."""
    return [urlsplit(u).path.rsplit("/", 1)[-1] for u in _urls(body)]


def _dirty(state) -> set[str]:
    return set(state["row"]["listing"].get("dirty_fields") or ())


# --- every way a photo changes ----------------------------------------------

def _reorder(client, state):
    res = client.patch(f"/api/listings/{SID}/images/order",
                       json={"images": [C, A, B]})
    assert res.status_code == 200, res.text
    return [C, A, B]


def _delete(client, state):
    res = client.post("/api/delete-image", json={"session_id": SID, "name": B})
    assert res.status_code == 200, res.text
    return [A, C]


def _add(client, state):
    """What the editor does: upload, wait for the job, save the longer list."""
    res = client.post(f"/api/upload-more/{SID}", data={"remove_bg": "false"},
                      files=[("files", ("d.jpg", _jpeg((9, 9, 9)), "image/jpeg"))])
    assert res.status_code == 200, res.text
    job = res.json()["job_id"]
    for _ in range(200):
        status = client.get(f"/api/bulk/status/{job}").json()
        if status.get("done"):
            break
        time.sleep(0.05)
    added = status["result"]["added"]
    assert added == ["img_003.jpg"]
    saved = client.post(f"/api/save/{SID}", json={
        **state["row"]["listing"], "images": [A, B, C, *added]})
    assert saved.status_code == 200, saved.text
    return [A, B, C, *added]


def _edit(client, state):
    res = client.post("/api/edit-image", data={"session_id": SID, "name": B},
                      files={"file": ("e.jpg", _jpeg((1, 2, 3)), "image/jpeg")})
    assert res.status_code == 200, res.text
    return [A, B, C]


def _rotate(client, state):
    res = client.post("/api/rotate-image", json={"session_id": SID, "name": B})
    assert res.status_code == 200, res.text
    return [A, B, C]


def _restore(client, state):
    # The upload behind the second photo, which is not what is on the listing.
    orig = storage.original_dir(SID)
    for i, colour in enumerate([(5, 5, 5), (90, 10, 90), (6, 6, 6)]):
        (orig / f"src_{i:03d}.jpg").write_bytes(_jpeg(colour, (800, 600)))
    res = client.post("/api/image/restore-original",
                      data={"session_id": SID, "name": B})
    assert res.status_code == 200, res.text
    return [A, B, C]


def _cutout(client, state):
    source = client.get(f"/api/image/file/{SID}/{B}?which=source")
    matte = Image.new("L", (640, 480), 0)
    ImageDraw.Draw(matte).rectangle((20, 20, 300, 160), fill=255)
    buf = io.BytesIO()
    matte.save(buf, "PNG")
    res = client.post(
        "/api/cutout/apply",
        data={"session_id": SID, "name": B, "origin": "studio",
              "source_sha": source.headers["x-source-sha256"]},
        files={"mask": ("m.png", buf.getvalue(), "image/png")})
    assert res.status_code == 200, res.text
    return [A, B, C]


IN_PLACE = [_edit, _rotate, _restore, _cutout]
CHANGES = [_reorder, _delete, _add, *IN_PLACE]


@pytest.mark.parametrize("change", CHANGES)
def test_the_next_update_carries_it_and_the_one_after_does_not(gallery, change):
    client, state = gallery
    expected = change(client, state)

    out = _update(client, state)

    assert out["published"] is True
    assert _names(state["sent"][-1]) == expected, (
        "eBay was told the listing was updated and never told about the photos")
    assert "images" not in _dirty(state)

    _update(client, state, price=15.0)

    assert "<StartPrice>15.00</StartPrice>" in state["sent"][-1]
    assert _urls(state["sent"][-1]) == []


@pytest.mark.parametrize("change", CHANGES)
def test_it_waits_for_an_update_ebay_accepts(gallery, change):
    client, state = gallery
    expected = change(client, state)
    state["refuse"] = TradingError("Try again later.")
    assert _update(client, state).get("published") is not True

    state["refuse"] = None
    _update(client, state)

    assert _names(state["sent"][-1]) == expected


@pytest.mark.parametrize("change", [_edit, _rotate])
def test_an_edit_in_place_changes_that_photos_url_and_no_others(gallery, change):
    """eBay does not fetch a URL it has already been given, so the second edit
    of one photo has to arrive under a URL it has not seen -- while the photos
    nobody touched keep theirs, and are not fetched again for nothing."""
    client, state = gallery
    _reorder(client, state)
    client.patch(f"/api/listings/{SID}/images/order", json={"images": [A, B, C]})
    _update(client, state)
    before = _urls(state["sent"][-1])

    change(client, state)
    _update(client, state)
    after = _urls(state["sent"][-1])

    assert before[1] != after[1]
    assert [before[0], before[2]] == [after[0], after[2]]
    # The version is the media route's own `v`, so the picture still answers.
    assert set(parse_qs(urlsplit(after[1]).query)) == {"v"}
    parts = urlsplit(after[1])
    assert client.get(f"{parts.path}?{parts.query}").content == (
        storage.optimized_dir(SID) / B).read_bytes()


# --- an edit to anything else -----------------------------------------------

def test_a_price_change_sends_no_photos(gallery):
    client, state = gallery

    _update(client, state, price=15.0)

    assert "<StartPrice>15.00</StartPrice>" in state["sent"][-1]
    assert "<PictureDetails>" not in state["sent"][-1]


def test_photos_that_were_not_sent_are_not_recorded_as_sent(gallery):
    """The checksums say what eBay last took. A price change that carried no
    photos used to re-baseline them to whatever was on disk."""
    client, state = gallery
    (storage.optimized_dir(SID) / A).write_bytes(_jpeg((7, 7, 7)))
    assert image_import.images_changed(SID, [A, B, C])

    _update(client, state, price=15.0)

    assert _urls(state["sent"][-1]) == []
    assert image_import.images_changed(SID, [A, B, C])
    assert state["refreshed"] == []


def test_a_bulk_price_drop_leaves_the_photos_queued(gallery):
    """"Lower prices" sends the price alone. The photos it was kept from
    sending are still owed to the next update that is about them."""
    from backend import main, marketplaces

    client, state = gallery
    _reorder(client, state)
    rec = {**state["row"], "listing": dict(state["row"]["listing"])}

    out = main._lower_one(rec, 10, "u1", {"access_token": "tok"},
                          "https://app.example", marketplaces.get("ebay"))

    assert out["ok"] is True, out
    assert _urls(state["sent"][-1]) == []
    assert image_import.images_changed(SID, [C, A, B])
    _update(client, state)
    assert _names(state["sent"][-1]) == [C, A, B]


def test_a_photo_turned_on_a_draft_does_not_ride_on_its_first_price_change(
        gallery, monkeypatch):
    """A create carries every photo as it is, so it settles them."""
    from backend.marketplaces import ebay_provider
    from backend.services import listing_sync

    def _create(token, listing, urls, **kw):
        listing.source, listing.ebay_listing_id = "ebay", "220022"
        return {"ok": True, "listing_id": "220022"}

    monkeypatch.setattr(listing_sync, "create_on_ebay", _create)
    monkeypatch.setattr(ebay_provider, "auto_promote_settings",
                        lambda uid: (False, None))
    client, state = gallery
    state["row"].update(status="draft", listing={
        "title": "Vintage tee", "price": 20.0, "quantity": 1,
        "images": [A, B, C]})
    _rotate(client, state)
    _reorder(client, state)
    assert _update(client, state)["published"] is True

    _update(client, state, price=15.0)

    assert "<StartPrice>15.00</StartPrice>" in state["sent"][-1]
    assert _urls(state["sent"][-1]) == []


# --- photos the volume has let go of ----------------------------------------

def test_a_listing_whose_photos_live_in_the_bucket_sends_the_new_order(
        gallery, monkeypatch):
    """A listing older than the offload has no local copies, and the publish
    looked only there: it fell back to eBay's own URLs, in the OLD order."""
    from backend import objstore

    client, state = gallery
    opt = storage.optimized_dir(SID)
    held = {objstore.key_for(SID, n): (opt / n).read_bytes() for n in (A, B, C)}
    for name in (A, B, C):
        (opt / name).unlink()
    monkeypatch.setattr(objstore, "enabled", lambda: True)
    monkeypatch.setattr(objstore, "exists", lambda key: key in held)
    monkeypatch.setattr(objstore, "head", lambda key: (
        {"size": len(held[key]), "modified": 1_700_000_000.0}
        if key in held else None))

    _reorder(client, state)
    _update(client, state)

    assert _names(state["sent"][-1]) == [C, A, B]
    assert "ebayimg.com" not in "".join(_urls(state["sent"][-1]))


def test_a_relist_with_no_photos_left_anywhere_says_so(gallery):
    """Rather than handing eBay URLs that answer nothing."""
    client, state = gallery
    for name in (A, B, C):
        (storage.optimized_dir(SID) / name).unlink()
    state["row"]["status"] = "ended"
    state["row"]["listing"]["image_urls"] = []

    out = _update(client, state)

    assert "no photos left to relist with" in out["message"]
    assert state["sent"] == []


# --- when the change cannot be recorded -------------------------------------

def test_a_turn_that_cannot_be_queued_is_not_made(gallery, monkeypatch):
    """The turn is relative, so "try again" has to start from the photo as it
    was -- as it already does when the bucket refuses the copy."""
    from backend import db

    client, state = gallery
    path = storage.optimized_dir(SID) / B
    before = path.read_bytes()
    monkeypatch.setattr(db, "mutate_listing_data", lambda *a, **k: None)

    res = client.post("/api/rotate-image", json={"session_id": SID, "name": B})

    assert res.status_code == 503
    assert path.read_bytes() == before


def test_an_edit_that_cannot_be_queued_says_so(gallery, monkeypatch):
    from backend import db

    client, state = gallery
    monkeypatch.setattr(db, "mutate_listing_data", lambda *a, **k: None)

    res = client.post("/api/edit-image", data={"session_id": SID, "name": B},
                      files={"file": ("e.jpg", _jpeg((1, 2, 3)), "image/jpeg")})

    assert res.status_code == 503


# --- a listing eBay has frozen ----------------------------------------------
#
# eBay limits what may change on a listing with bids, with an offer waiting,
# or about to end. Photos it will not take must wait on their own.

FROZEN = "This listing can't be changed while an offer is pending."


def _note(out: dict) -> str:
    return out["message"].replace("Your eBay listing has been updated.", "")


@pytest.mark.parametrize("said", [
    FROZEN,
    "You can't remove pictures from a listing that has bids.",
    "The resolution for provided picture(s) does not meet eBay's Picture "
    "Policy requirements.",
])
def test_refused_photos_do_not_hold_up_the_price(gallery, said):
    client, state = gallery
    _reorder(client, state)
    state["frozen"] = {"<PictureDetails>": TradingError(said)}

    out = _update(client, state, price=15.0)

    assert out["published"] is True
    assert len(state["sent"]) == 1
    assert "<StartPrice>15.00</StartPrice>" in state["sent"][0]
    assert _urls(state["sent"][0]) == []
    assert "photos" in _note(out) and said in _note(out), (
        "the seller is not told the photos are missing, or why")
    assert "images" in _dirty(state)
    assert image_import.images_changed(SID, [C, A, B])
    assert state["refreshed"] == []

    state["frozen"] = {}
    out = _update(client, state)
    assert _names(state["sent"][-1]) == [C, A, B]
    assert "<StartPrice>" not in state["sent"][-1]
    assert "photos" not in out["message"]


def test_refused_photos_alone_are_ebays_refusal_and_stay_queued(gallery):
    client, state = gallery
    _reorder(client, state)
    state["frozen"] = {"<PictureDetails>": TradingError(FROZEN)}

    assert _update(client, state).get("published") is not True
    assert state["sent"] == []

    state["frozen"] = {}
    _update(client, state)
    assert _names(state["sent"][-1]) == [C, A, B]


def _add_video(client):
    res = client.post(f"/api/listings/{SID}/video",
                      files={"file": ("clip.mp4", io.BytesIO(mp4_bytes()),
                                      "video/mp4")})
    assert res.status_code == 200, res.text


def test_photos_a_video_and_specifics_all_frozen_still_let_the_price_through(
        gallery):
    client, state = gallery
    state["row"]["listing"].update(
        dirty_fields=["item_specifics"],
        item_specifics=[{"name": "Size", "value": "M"}])
    _reorder(client, state)
    _add_video(client)
    state["frozen"] = {
        "<ItemSpecifics>": TradingError(
            "Item specifics cannot be changed if an auction-style listing has "
            "a bid or ends within 12 hours, or a fixed price listing has a "
            "pending Best Offer."),
        "<VideoDetails>": TradingError(FROZEN),
        "<PictureDetails>": TradingError(FROZEN)}

    out = _update(client, state, price=15.0)

    assert out["published"] is True
    assert "<StartPrice>15.00</StartPrice>" in state["sent"][-1]
    assert {"item_specifics", "videos", "images"} <= _dirty(state)


def test_a_refusal_that_names_the_photos_leaves_the_video_in(gallery):
    client, state = gallery
    _reorder(client, state)
    _add_video(client)
    state["frozen"] = {"<PictureDetails>": TradingError(
        "You can't remove pictures from a listing that has bids.")}

    out = _update(client, state)

    assert out["published"] is True
    assert _ids(state["sent"][-1]) == ["9001"]
    assert "images" in _dirty(state) and "videos" not in _dirty(state)


def test_a_refusal_about_something_else_is_not_retried_without_the_photos(
        gallery):
    client, state = gallery
    _reorder(client, state)
    state["frozen"] = {"<StartPrice>": TradingError("The price is not valid.")}

    out = _update(client, state, price=15.0)

    assert out.get("published") is not True
    assert state["sent"] == []


def test_an_unanswered_update_is_never_sent_again_without_the_photos(
        gallery, monkeypatch):
    """eBay may have taken the first one."""
    from backend.services import ebay_trading

    client, state = gallery
    _reorder(client, state)
    calls = []

    def _call(name, token, body, *a, **k):
        calls.append(body)
        raise UnknownOutcome("No answer about the pictures.")

    monkeypatch.setattr(ebay_trading, "_call", _call)

    assert _update(client, state, price=15.0).get("published") is not True
    assert len(calls) == 1
