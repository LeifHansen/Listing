"""An edit eBay has taken is settled, and one it was never sent is not.

Every save of a draft marks what it changed. Publishing sends the whole
listing, so all of it is on eBay from then on -- but only the photo and video
marks were cleared. The rest rode along on the seller's first price change:
the revise carried the draft's title too, and put it back over whatever they
had since fixed in Seller Hub.

A relist had the opposite fault. When eBay answers a create with "you already
listed this", the app adopts that listing and nothing is sent, but every
pending edit was cleared and the photos recorded as delivered.

These drive the real routes, provider and request builder, and read what eBay
would have been sent. Only the wire is faked (see the video's test, whose
fixture this builds on).
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from backend.services import image_import  # noqa: E402
from backend.services.ebay_trading import TradingError  # noqa: E402
from backend.tests.test_a_photo_changed_on_a_live_listing_reaches_ebay import (  # noqa: E402,F401
    A, B, C, _dirty, _names, _reorder, _urls, gallery,
)
from backend.tests.test_a_video_added_to_a_live_listing_reaches_ebay import (  # noqa: E402,F401
    SID, _add_video, _ids, _update, shop,
)

ITEM = "110011"                  # what the faked wire answers to a create
ADOPTED = "220022002200"         # what an earlier, lost create had made


@pytest.fixture
def draft(gallery, monkeypatch):  # noqa: F811 - the imported fixture
    """A draft with three photos, one Publish away from being live."""
    from backend.marketplaces import ebay_provider
    from backend.services import listing_sync

    client, state = gallery
    monkeypatch.setattr(listing_sync.ebay_auth, "ship_from_postal",
                        lambda *a, **k: "97201")
    monkeypatch.setattr(listing_sync.db, "save_ebay_account_best_effort",
                        lambda *a, **k: True)
    monkeypatch.setattr(ebay_provider, "auto_promote_settings",
                        lambda uid: (False, None))
    state["row"].update(status="draft", listing={
        "title": "Vintage tee", "description": "A tee.", "price": 20.0,
        "quantity": 1, "category_id": "15687", "images": [A, B, C]})
    return client, state


def _save(client, state, **edits):
    res = client.post(f"/api/save/{SID}",
                      json={**state["row"]["listing"], **edits})
    assert res.status_code == 200, res.text


def _already_listed(state):
    """eBay has processed this create before, and names what it made."""
    state["frozen"]["<UUID>"] = TradingError(
        f"The UUID has already been used; ItemID: {ADOPTED}.", code="488")


def test_the_first_price_change_does_not_send_the_drafts_title_again(draft):
    client, state = draft
    _save(client, state, title="Vintage tee, 1994", description="Faded.",
          package_weight_oz=9.0)
    assert {"title", "description"} <= _dirty(state)

    assert _update(client, state)["published"] is True
    assert "<Title>Vintage tee, 1994</Title>" in state["sent"][-1]
    assert _dirty(state) == set()

    out = _update(client, state, price=15.0)

    assert state["sent"][-1] == (
        f"<Item><ItemID>{ITEM}</ItemID><StartPrice>15.00</StartPrice></Item>")
    # The weight went up with the create, so it did not "stay here" either.
    assert out["message"] == "Your eBay listing has been updated."


def test_an_edit_made_as_it_is_published_is_settled_too(draft):
    client, state = draft
    _update(client, state, title="Named at the last moment")
    assert "<Title>Named at the last moment</Title>" in state["sent"][-1]
    assert _dirty(state) == set()


def test_a_video_that_did_not_go_up_with_the_draft_is_still_waiting(draft):
    from backend.services import listing_sync

    client, state = draft

    def _down():
        raise listing_sync.ebay_video.VideoError("eBay is busy")

    media, state["media"] = state["media"], _down
    _add_video(client)
    _save(client, state, title="Vintage tee, 1994")
    out = _update(client, state)
    assert "video didn't go over" in out["message"]
    assert _dirty(state) == {"videos"}

    state["media"] = media
    _update(client, state)
    assert _ids(state["sent"][-1]) == ["9001"]
    assert "<Title>" not in state["sent"][-1]


def test_a_refused_publish_keeps_every_edit(draft):
    client, state = draft
    _save(client, state, title="Vintage tee, 1994")
    state["refuse"] = TradingError("eBay is having a moment.")
    assert not _update(client, state).get("published")
    assert "title" in _dirty(state)


# --- a create that eBay had already done ------------------------------------

def test_a_publish_that_adopts_a_listing_keeps_its_edits(draft):
    client, state = draft
    _save(client, state, title="Vintage tee, 1994")
    _already_listed(state)

    out = _update(client, state)

    assert out["published"] is True and state["sent"] == []
    assert "title" in _dirty(state)
    assert "already live on eBay" in out["message"]
    assert "Update Live Listing" in out["message"]
    _update(client, state)
    assert "<Title>Vintage tee, 1994</Title>" in state["sent"][-1]


@pytest.fixture
def ended(draft):
    """The same listing after it ran its course on eBay."""
    client, state = draft
    state["row"].update(status="ended", listing={
        **state["row"]["listing"], "source": "ebay",
        "ebay_listing_id": "100001", "listing_format": "FIXED_PRICE"})
    return client, state


def test_a_relist_settles_everything_it_sent(ended):
    client, state = ended
    _reorder(client, state)
    out = _update(client, state, title="Vintage tee, 1994")
    assert out["message"].startswith("Relisted!")
    assert _names(state["sent"][-1]) == [C, A, B]
    assert _dirty(state) == set()
    assert not image_import.images_changed(SID, [C, A, B])


def test_a_relist_that_adopts_a_listing_keeps_its_edits(ended):
    client, state = ended
    _already_listed(state)
    _reorder(client, state)

    out = _update(client, state, title="Vintage tee, 1994")

    assert state["sent"] == [], "the create was refused: nothing went over"
    assert state["row"]["listing"]["ebay_listing_id"] == ADOPTED
    assert {"title", "images"} <= _dirty(state)
    assert image_import.images_changed(SID, [C, A, B]), (
        "photos eBay was never sent were recorded as delivered")
    assert "already live on eBay" in out["message"]
    assert "Update Live Listing" in out["message"]

    _update(client, state)
    assert "<Title>Vintage tee, 1994</Title>" in state["sent"][-1]
    assert _names(state["sent"][-1]) == [C, A, B]
    assert _dirty(state) == set()

    _update(client, state, price=15.0)
    assert _urls(state["sent"][-1]) == []
    assert "<Title>" not in state["sent"][-1]
