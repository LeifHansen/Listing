"""A video added to a listing that is already live has to reach the listing.

A revise carries only the fields marked as edited, and a save works that out
by comparing what the editor sent with what is stored. The video does not
arrive in a save: its own route writes it straight onto the stored record. So
by the time the seller pressed Update, both sides already had the video, the
comparison found no edit, and eBay was sent a revise with no <VideoDetails>.
The file was on eBay, approved, and attached to nothing -- while the card said
"On eBay."

These drive the real routes and the real eBay provider, and read the request
eBay would have been sent. Only the wire (Trading, the Media API) is faked.
"""
from __future__ import annotations

import io
import re

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend.services import ebay_video  # noqa: E402
from backend.tests.test_a_listing_carries_as_many_videos_as_ebay_takes import (  # noqa: E402
    mp4_bytes,
)

SID = "live1"
LIVE = {"title": "Vintage tee", "price": 20.0, "quantity": 1,
        "source": "ebay", "ebay_listing_id": "110011",
        "listing_format": "FIXED_PRICE",
        "image_urls": ["https://i.ebayimg.com/1.jpg"]}


@pytest.fixture
def shop(monkeypatch, tmp_path):
    """The app on one live listing. `state["sent"]` is every Trading request
    body; `state["media"]` decides what the Media API answers."""
    from xml.etree import ElementTree as ET

    from backend import config, db, main
    from backend.marketplaces import ebay_provider
    from backend.services import ebay_trading, listing_sync

    monkeypatch.setattr(config, "SESSIONS_DIR", tmp_path / "sessions")
    state = {"row": {"id": SID, "user_id": "u1", "status": "published",
                     "listing": dict(LIVE)},
             "sent": [], "refuse": None,
             # What eBay will not take right now: a piece of XML -> its refusal.
             "frozen": {},
             "media": lambda: {"video_id": "9001", "status": "PROCESSING",
                               "message": ""}}

    def get_listing(lid):
        row = state["row"]
        return ({**row, "listing": dict(row["listing"])}
                if lid == row["id"] else None)

    def upsert(lid, data, status=None, **_k):
        state["row"].update(listing=dict(data),
                            status=status or state["row"]["status"])
        return True

    def mutate(lid, fn, status=None, **_k):
        state["row"]["listing"] = fn(dict(state["row"]["listing"]))
        return dict(state["row"]["listing"])

    monkeypatch.setattr(db, "enabled", lambda: True)
    monkeypatch.setattr(db, "get_listing", get_listing)
    monkeypatch.setattr(db, "upsert_listing", upsert)
    monkeypatch.setattr(db, "mutate_listing_data", mutate)
    # The publish-attempt ledger (services/publish_attempts) has no table in
    # this fake: no attempt is open and none is written, as with no database.
    # The ledger has tests of its own.
    monkeypatch.setattr(db, "open_publish_attempt", lambda *a, **k: None)
    monkeypatch.setattr(db, "begin_publish_attempt", lambda *a, **k: None)
    monkeypatch.setattr(db, "get_publish_attempt", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "assert_session_owner", lambda *a, **k: None)
    monkeypatch.setattr(main.deps, "uid", lambda *a, **k: "u1")
    # The upload's follow-up runs at once, so a test reads its result.
    monkeypatch.setattr(main.deps, "in_background",
                        lambda fn, *a, what="", **k: fn(*a, **k))

    creds = {"access_token": "tok", "_uid": "u1"}
    monkeypatch.setattr(ebay_provider.EbayProvider, "creds_for",
                        lambda self, uid: creds)
    monkeypatch.setattr(ebay_provider, "fit_condition_to_category",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider, "fit_paired_aspects_to_category",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider, "preflight_issues", lambda *a, **k: [])
    monkeypatch.setattr(listing_sync.taxonomy, "sanitize_specifics",
                        lambda *a, **k: None)

    def _call(name, token, body, *a, **k):
        if state["refuse"]:
            raise state["refuse"]
        for part, refusal in state["frozen"].items():
            if part in body:
                raise refusal
        state["sent"].append(body)
        return ET.fromstring("<R><ItemID>110011</ItemID></R>")

    monkeypatch.setattr(ebay_trading, "_call", _call)
    monkeypatch.setattr(listing_sync.ebay_video, "send_to_ebay",
                        lambda *a, **k: state["media"]())
    return TestClient(main.app), state


def _add_video(client):
    res = client.post(f"/api/listings/{SID}/video",
                      files={"file": ("clip.mp4", io.BytesIO(mp4_bytes()),
                                      "video/mp4")})
    assert res.status_code == 200, res.text
    return res.json()


def _update(client, state, **edits):
    """Press Update, sending what the editor holds: the listing it has."""
    listing = {**state["row"]["listing"], **edits}
    res = client.post("/api/publish", json={"session_id": SID, "mode": "live",
                                            "listing": listing})
    assert res.status_code == 200, res.text
    return res.json()


def _ids(body):
    return re.findall(r"<VideoID>(.*?)</VideoID>", body)


def test_update_attaches_the_video(shop):
    client, state = shop
    _add_video(client)
    assert state["row"]["listing"]["videos"][0]["ebay_video_id"] == "9001"

    out = _update(client, state)

    assert out["published"] is True
    assert _ids(state["sent"][-1]) == ["9001"], (
        "eBay was told the listing was updated and never told about the video")


def test_the_card_says_the_listing_still_needs_an_update(shop):
    """eBay's status is about the file. LIVE is "approved", which read as
    "On eBay." over a listing no buyer saw a video on."""
    client, state = shop
    state["media"] = lambda: {"video_id": "9001", "status": "LIVE", "message": ""}

    added = _add_video(client)["videos"][0]
    read = client.get(f"/api/listings/{SID}/video").json()["videos"][0]
    assert "Press Update Live Listing" in added["note"]
    assert "Press Update Live Listing" in read["note"]

    _update(client, state)
    after = client.get(f"/api/listings/{SID}/video").json()["videos"][0]
    assert after["note"] == "On eBay."


def test_a_later_edit_does_not_carry_the_video_again(shop):
    """<VideoDetails> replaces the listing's whole video set, so it goes once,
    not on every edit that follows."""
    client, state = shop
    _add_video(client)
    _update(client, state)

    _update(client, state, title="Vintage band tee")

    assert "<Title>Vintage band tee</Title>" in state["sent"][-1]
    assert _ids(state["sent"][-1]) == []


def test_a_refused_update_still_owes_the_video(shop):
    from backend.services.ebay_trading import TradingError

    client, state = shop
    _add_video(client)
    state["refuse"] = TradingError("Try again later.")
    assert _update(client, state).get("published") is not True

    state["refuse"] = None
    _update(client, state)
    assert _ids(state["sent"][-1]) == ["9001"]


@pytest.mark.parametrize("why", [
    ebay_video.VideoError("eBay is down"),
    ebay_video.VideoNotSupported("not open yet"),
])
def test_an_update_that_went_without_the_video_says_so_and_sends_it_next(shop, why):
    """The listing is updated either way (a publish never fails over a video),
    but a plain "updated" left the seller to find out from eBay -- and the
    mark was cleared, so no later update carried it either."""
    client, state = shop

    def _fail():
        raise why

    state["media"] = _fail
    _add_video(client)
    out = _update(client, state)
    assert out["published"] is True
    assert "video didn't go over" in out["message"]
    assert _ids(state["sent"][-1]) == []

    state["media"] = lambda: {"video_id": "9002", "status": "PROCESSING",
                              "message": ""}
    out = _update(client, state)
    assert "video" not in out["message"]
    assert _ids(state["sent"][-1]) == ["9002"]


def test_swapping_the_video_sends_the_new_one(shop):
    client, state = shop
    name = _add_video(client)["videos"][0]["file"]
    _update(client, state)

    assert client.delete(f"/api/listings/{SID}/video/{name}").status_code == 200
    state["media"] = lambda: {"video_id": "9002", "status": "PROCESSING",
                              "message": ""}
    _add_video(client)
    _update(client, state)

    assert _ids(state["sent"][-1]) == ["9002"]


def test_a_draft_published_with_its_video_owes_nothing(shop, monkeypatch):
    """A create carries the whole listing. Its video must not go on reading as
    one that still needs an update."""
    from backend.marketplaces import ebay_provider
    from backend.services import listing_sync

    created = []

    def _create(token, listing, urls, **kw):
        created.append([v.ebay_video_id for v in listing.videos])
        listing.source, listing.ebay_listing_id = "ebay", "220022"
        return {"ok": True, "listing_id": "220022"}

    monkeypatch.setattr(listing_sync, "create_on_ebay", _create)
    monkeypatch.setattr(ebay_provider, "auto_promote_settings",
                        lambda uid: (False, None))
    client, state = shop
    state["row"].update(status="draft", listing={
        "title": "Vintage tee", "price": 20.0, "quantity": 1})
    assert "Update Live Listing" not in _add_video(client)["videos"][0]["note"]

    assert _update(client, state)["published"] is True

    assert created == [["9001"]]
    assert "videos" not in state["row"]["listing"]["dirty_fields"]
    note = client.get(f"/api/listings/{SID}/video").json()["videos"][0]["note"]
    assert "Update Live Listing" not in note


# --- a listing eBay has frozen ----------------------------------------------
#
# Sent offers (and bids) make eBay lock parts of a live listing. A video it
# will not take yet must wait on its own, and not hold the price with it.

FROZEN = "This listing can't be changed while an offer is pending."


def test_a_frozen_video_does_not_hold_up_the_price(shop):
    from backend.services.ebay_trading import TradingError

    client, state = shop
    _add_video(client)
    state["frozen"] = {"<VideoDetails>": TradingError(FROZEN)}

    out = _update(client, state, price=15.0)

    assert out["published"] is True
    assert len(state["sent"]) == 1
    assert "<StartPrice>15.00</StartPrice>" in state["sent"][0]
    assert _ids(state["sent"][0]) == []
    assert FROZEN in out["message"], "the seller is not told why it is missing"
    note = client.get(f"/api/listings/{SID}/video").json()["videos"][0]["note"]
    assert "Not on your eBay listing yet" in note


def test_the_video_goes_once_the_offer_has_cleared(shop):
    from backend.services.ebay_trading import TradingError

    client, state = shop
    _add_video(client)
    state["frozen"] = {"<VideoDetails>": TradingError(FROZEN)}
    _update(client, state, price=15.0)

    state["frozen"] = {}
    out = _update(client, state)

    assert _ids(state["sent"][-1]) == ["9001"]
    assert "<StartPrice>" not in state["sent"][-1]
    assert "video" not in out["message"]


def test_a_frozen_video_alone_is_ebays_refusal_and_stays_queued(shop):
    """Nothing else to send, so this is not an update that half worked: an
    <Item> with only its own id would read as one."""
    from backend.services.ebay_trading import TradingError

    client, state = shop
    _add_video(client)
    state["frozen"] = {"<VideoDetails>": TradingError(FROZEN)}

    assert _update(client, state).get("published") is not True
    assert state["sent"] == []

    state["frozen"] = {}
    _update(client, state)
    assert _ids(state["sent"][-1]) == ["9001"]


def test_frozen_specifics_and_a_frozen_video_still_let_the_price_through(shop):
    from backend.services.ebay_trading import TradingError

    client, state = shop
    state["row"]["listing"]["dirty_fields"] = ["item_specifics"]
    state["row"]["listing"]["item_specifics"] = [{"name": "Size", "value": "M"}]
    _add_video(client)
    state["frozen"] = {
        "<ItemSpecifics>": TradingError(
            "Item specifics cannot be changed if an auction-style listing has "
            "a bid or ends within 12 hours, or a fixed price listing has a "
            "pending Best Offer."),
        "<VideoDetails>": TradingError(FROZEN)}

    out = _update(client, state, price=15.0)

    assert out["published"] is True
    assert "<StartPrice>15.00</StartPrice>" in state["sent"][-1]
    assert {"item_specifics", "videos"} <= set(
        state["row"]["listing"]["dirty_fields"])


def test_an_unanswered_update_is_never_sent_again_without_the_video(shop):
    """eBay may have taken the first one."""
    from backend.services.ebay_trading import UnknownOutcome, video_refused

    assert video_refused(UnknownOutcome("No answer about the video.")) is False
