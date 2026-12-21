""""Check again" settles a doubtful publish by asking eBay, and sends nothing.

A publish whose answer was lost leaves an open attempt in the ledger, and
every later Publish of that listing is answered "we still can't confirm"
until eBay is asked. Until now the only way to ask was to press Publish
again -- the very button the screen tells the seller not to press. POST
/api/listings/{id}/reconcile is the question on its own:

  * found     -> the record names the eBay item, as a publish that found it
                 would have written it, and the mark comes off the card.
  * absent    -> once old enough to believe, the attempt is settled failed
                 and the answer says a publish may go. Too soon: unknown,
                 with when to ask again.
  * can't ask -> unknown, in words that say what the seller can do.
  * pending   -> still sending; nothing is looked up.

Whatever the answer, no create, revise or end reaches eBay from here, and a
stranger's listing cannot be checked.
"""
from __future__ import annotations

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from backend import main, ratelimit  # noqa: E402
from backend.marketplaces import ebay_provider  # noqa: E402
from backend.services import publish_attempts  # noqa: E402

from .test_a_publish_that_may_have_landed_is_checked_before_it_is_sent_again import (  # noqa: E402,E501
    ITEM, SID, UID, _backdate, _ebay_state, _listing, _publish, ebay)

__all__ = ["ebay"]  # the fixture, re-exported for pytest

WRITES = ("AddFixedPriceItem", "AddItem", "ReviseFixedPriceItem",
          "ReviseItem", "EndItem", "EndFixedPriceItem", "RelistItem")


def _check(ebay):
    return ebay.client.post(f"/api/listings/{SID}/reconcile")


def _writes(ebay) -> int:
    return sum(1 for call, _ in ebay.calls if call in WRITES)


@pytest.fixture(autouse=True)
def _fresh_limits():
    ratelimit.reset()
    yield
    ratelimit.reset()


# --------------------------------------------- found on eBay

def test_a_listing_ebay_did_make_is_recorded_and_nothing_is_sent(ebay):
    _publish(ebay)
    assert _ebay_state(ebay)["attempt_state"] == "unknown"
    ebay.lookup = "found"
    writes = _writes(ebay)

    res = _check(ebay)

    assert res.status_code == 200
    body = res.json()
    assert body["state"] == "confirmed" and body["published"] is True
    assert body["adopted"] is True and body["listing_id"] == ITEM
    assert ITEM in body["url"]
    assert _writes(ebay) == writes, "a check sent something to eBay"
    rec = ebay.db.get_listing(SID)
    assert rec["status"] == "published"
    assert rec["listing"]["ebay_listing_id"] == ITEM
    assert rec["listing"]["source"] == "ebay"
    assert not _ebay_state(ebay).get("attempt_state")
    assert ebay.db.open_publish_attempt(SID, "ebay") is None
    # The record rides along at its new revision, for the editor.
    assert body["status"] == "published"
    assert body["rev"] == rec["rev"]
    assert body["listing"]["ebay_listing_id"] == ITEM


def test_after_a_check_found_it_the_next_publish_revises(ebay):
    _publish(ebay)
    ebay.lookup = "found"
    _check(ebay)

    _publish(ebay)

    assert ebay.creates() == 1, "a found listing was created a second time"


def test_a_found_listing_clears_an_old_refusal(ebay):
    def _set(data):
        data["publish_error"] = "Add a package weight."
        return data
    ebay.db.mutate_listing_data(SID, _set, user_id=UID)
    _publish(ebay)
    ebay.lookup = "found"

    _check(ebay)

    assert not ebay.db.get_listing(SID)["listing"].get("publish_error")


def test_a_found_listing_is_promoted_when_the_publish_would_have_been(
        ebay, monkeypatch):
    promoted = []
    monkeypatch.setattr(ebay_provider, "auto_promote_settings",
                        lambda *_a, **_k: (True, 4.0))
    monkeypatch.setattr(
        ebay_provider, "promote",
        lambda sid, listing, creds, **kw: promoted.append(kw) or {"promoted": True})
    _publish(ebay)
    ebay.lookup = "found"

    body = _check(ebay).json()

    assert body["promote_status"] == {"promoted": True}
    assert promoted and promoted[0]["ebay_listing_id"] == ITEM
    assert promoted[0]["rate"] == 4.0


# --------------------------------------------- not on eBay

def test_an_absence_past_the_window_settles_it_and_a_publish_may_go(
        ebay, monkeypatch):
    _publish(ebay)
    ebay.lookup = "absent"
    monkeypatch.setattr(publish_attempts, "SETTLE_WINDOW_S", 0)

    body = _check(ebay).json()

    assert body["state"] == "failed" and body["published"] is False
    assert "publish it again" in body["message"]
    assert ebay.creates() == 1, "the check itself sent a create"
    assert ebay.db.open_publish_attempt(SID, "ebay") is None
    assert not _ebay_state(ebay).get("attempt_state")
    assert ebay.db.get_listing(SID)["status"] == "draft"

    ebay.add = "ok"
    res = _publish(ebay)
    assert res.json().get("published") is True
    assert ebay.creates() == 2


def test_an_absence_too_soon_is_not_believed(ebay):
    _publish(ebay)
    ebay.lookup = "absent"

    body = _check(ebay).json()

    assert body["state"] == "unknown" and body["lookup"] == "early"
    assert 10 <= body["retry_after"] <= 120
    assert "don't publish it again" in body["message"]
    assert _ebay_state(ebay)["attempt_state"] == "unknown"


# --------------------------------------------- can't tell

def test_an_ebay_that_cannot_answer_leaves_it_unknown(ebay):
    _publish(ebay)
    ebay.lookup = "error"
    writes = _writes(ebay)

    body = _check(ebay).json()

    assert body["state"] == "unknown" and body["lookup"] == "error"
    assert body["retry_after"] == 60
    assert body["message"] == ebay_provider.CHECK_FAILED_MESSAGE
    assert _writes(ebay) == writes
    assert _ebay_state(ebay)["attempt_state"] == "unknown"


def test_with_ebay_disconnected_it_says_to_reconnect(ebay, monkeypatch):
    _publish(ebay)
    monkeypatch.setattr(ebay_provider.EbayProvider, "creds_for",
                        lambda self, uid: None)
    lookups = ebay.lookups()

    body = _check(ebay).json()

    assert body["state"] == "unknown"
    assert body["message"] == ebay_provider.CHECK_NOT_CONNECTED_MESSAGE
    assert ebay.lookups() == lookups


def test_an_auction_says_it_cannot_be_looked_up(ebay):
    def _auction(data):
        data["listing_format"] = "AUCTION"
        return data
    _publish(ebay)
    ebay.db.mutate_listing_data(SID, _auction, user_id=UID)

    body = _check(ebay).json()

    assert body["state"] == "unknown"
    assert body["message"] == ebay_provider.CHECK_AUCTION_MESSAGE


def test_a_create_still_on_its_way_is_not_looked_up(ebay):
    ebay.db.begin_publish_attempt(
        SID, UID, "ebay", operation="create", client_key="srv:other",
        remote_key="qf-" + SID[:47])

    body = _check(ebay).json()

    assert body["state"] == "pending" and body["retry_after"] == 30
    assert ebay.lookups() == 0 and _writes(ebay) == 0


def test_a_create_a_restart_cut_short_is_checked(ebay):
    opened = ebay.db.begin_publish_attempt(
        SID, UID, "ebay", operation="create", client_key="srv:died",
        remote_key="qf-" + SID[:47])
    _backdate(ebay.db, opened[1]["id"], publish_attempts.STALE_PENDING_S + 5)
    ebay.lookup = "found"

    body = _check(ebay).json()

    assert body["state"] == "confirmed"
    assert ebay.db.get_listing(SID)["listing"]["ebay_listing_id"] == ITEM
    assert ebay.creates() == 0


# --------------------------------------------- nothing in doubt

def test_nothing_open_on_a_draft_says_so(ebay):
    body = _check(ebay).json()

    assert body["state"] == "none" and body["published"] is False
    assert ebay.calls == []
    assert body["status"] == "draft"


def test_a_listing_already_live_says_it_is_live(ebay):
    ebay.add = "ok"
    _publish(ebay)
    calls = len(ebay.calls)

    body = _check(ebay).json()

    assert body["state"] == "confirmed" and body["listing_id"] == ITEM
    assert "adopted" not in body
    assert len(ebay.calls) == calls


def test_a_settled_absence_is_still_reported_on_the_next_check(
        ebay, monkeypatch):
    _publish(ebay)
    ebay.lookup = "absent"
    monkeypatch.setattr(publish_attempts, "SETTLE_WINDOW_S", 0)
    _check(ebay)
    lookups = ebay.lookups()

    body = _check(ebay).json()

    assert body["state"] == "failed"
    assert ebay.lookups() == lookups, "a settled attempt was asked about again"


def test_a_stale_mark_with_nothing_behind_it_comes_off(ebay):
    def _mark(data):
        data.setdefault("marketplaces", {})["ebay"] = {
            "attempt_state": "unknown", "attempt_id": "gone",
            "attempt_at": "2026-01-01T00:00:00+00:00"}
        return data
    ebay.db.mutate_listing_data(SID, _mark, user_id=UID)

    body = _check(ebay).json()

    assert body["state"] == "none"
    assert not _ebay_state(ebay).get("attempt_state")


# --------------------------------------------- who may ask, and how often

def test_a_strangers_listing_cannot_be_checked(ebay, monkeypatch):
    _publish(ebay)
    monkeypatch.setattr(main.deps, "uid", lambda _r: "someone-else")
    lookups = ebay.lookups()

    res = _check(ebay)

    assert res.status_code == 404
    assert ebay.lookups() == lookups


def test_a_flood_of_checks_is_turned_away(ebay, monkeypatch):
    monkeypatch.setattr(ratelimit, "RECONCILE_MAX_CALLS", 2)
    _publish(ebay)
    assert _check(ebay).status_code == 200
    assert _check(ebay).status_code == 200
    lookups = ebay.lookups()

    res = _check(ebay)

    assert res.status_code == 429
    assert int(res.headers["Retry-After"]) >= 1
    assert ebay.lookups() == lookups


def test_a_ledger_that_cannot_be_read_answers_503_and_asks_nothing(
        ebay, monkeypatch):
    _publish(ebay)

    def _down(*_a, **_k):
        raise ebay.db.StorageUnavailable("down")
    monkeypatch.setattr(ebay.db, "open_publish_attempt", _down)
    lookups = ebay.lookups()

    res = _check(ebay)

    assert res.status_code == 503
    assert ebay.lookups() == lookups


# ------------------------------------------ the key the client keeps

def test_an_edit_under_a_new_key_is_sent_to_ebay_not_replayed(ebay):
    """The app keeps a publish key only for the same request
    (publishShared.publishKeyFor): an edit after a create that landed while
    the phone was offline goes out under a new key. What that relies on
    here: the old key replays the old answer, and a new key is sent -- as a
    revise of the live listing, not answered from the create."""
    ebay.add = "ok"
    first = _publish(ebay, idempotency_key="pk-create")
    assert first.json().get("published") is True
    creates = ebay.creates()

    replayed = _publish(ebay, idempotency_key="pk-create")
    assert replayed.headers.get("Idempotent-Replayed") == "true"
    assert not _revises(ebay)

    edited = ebay.client.post("/api/publish", json={
        "session_id": SID, "listing": _listing(price=52.0), "mode": "live",
        "idempotency_key": "pk-edit"})

    assert edited.status_code == 200, edited.text
    assert edited.headers.get("Idempotent-Replayed") is None
    assert ebay.creates() == creates
    assert len(_revises(ebay)) == 1
    assert "<StartPrice>52.00</StartPrice>" in _revises(ebay)[0]


def _revises(ebay) -> list:
    return [body for call, body in ebay.calls
            if call in ("ReviseFixedPriceItem", "ReviseItem")]
