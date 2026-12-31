"""A publish whose answer never came back is checked before it is sent again.

The seller presses Publish, eBay takes the listing, and the answer is lost on
the way back. Until now the app classified that correctly -- "we can't tell
what eBay did" -- and then forgot it: nothing was written down, the record
looked exactly like a draft nobody had ever sent, and the next Publish sent
AddFixedPriceItem again. The only thing standing between that and a second
live listing was eBay's own duplicate check on the UUID, whose retention
nobody here has measured.

So every create is recorded before it is sent (the publish_attempts table),
and settled by what came back: confirmed, refused, or unknown. While a
listing has an unknown create, the next publish asks eBay first, by the SKU
the create travelled under:

  * found     -> adopt that listing; nothing is sent.
  * absent    -> once the attempt is old enough for eBay's lookup to be
                 believed, the attempt is settled as failed and exactly one
                 new create goes out. Too soon, and it stays unknown.
  * can't tell -> stays unknown; nothing is sent, and the answer says so.

The listing record carries the state too (marketplaces.ebay.attempt_state),
so a reload, another device or a reinstalled app can see "check first"
without having been the one that pressed Publish. A process that died in the
middle of a create leaves a pending attempt behind; once it is older than any
publish can take it reads as unknown, and is checked the same way.
"""
from __future__ import annotations

import datetime as _dt
import xml.etree.ElementTree as ET

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("anthropic")
pytest.importorskip("PIL")

from fastapi.testclient import TestClient  # noqa: E402

from backend import main  # noqa: E402
from backend.marketplaces import ebay_provider  # noqa: E402
from backend.services import (ebay_trading, listing_sync,  # noqa: E402
                              publish_attempts, taxonomy)

UID = "u-lost-answer"
SID = "a" * 32
ITEM = "110000000777"
CREDS = {"access_token": "tok", "ebay_username": "seller", "_uid": UID,
         "ship_from_postal": "97201"}
_NS = 'xmlns="urn:ebay:apis:eBLBaseComponents"'


def _listing(**over) -> dict:
    base = {"title": "Vintage Levi's 501", "description": "Nice.",
            "price": 45.0, "quantity": 1, "condition": "USED_EXCELLENT",
            "category_id": "11483", "images": ["img_000.jpg"],
            "package_weight_lb": 1.0}
    base.update(over)
    return base


class _Ebay:
    """eBay, as far as this file needs it: every Trading call is recorded and
    answered from the two switches below. Nothing leaves the process."""

    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.add = "lost"          # "lost" | "ok" | "refused" | "unnamed"
        self.lookup = "error"      # "error" | "absent" | "found"
        # The seller's active list, newest first, for an auction lookup:
        # (item_id, sku, started) rows; None and eBay can't be reached.
        self.selling: list[tuple[str, str, _dt.datetime]] | None = None

    def __call__(self, call, token, body, *a, **k):
        self.calls.append((call, body))
        if call in ("AddFixedPriceItem", "AddItem"):
            if self.add == "lost":
                raise ebay_trading.UnknownOutcome(
                    ebay_trading._UNKNOWN_MESSAGE, call=call)
            if self.add == "refused":
                raise ebay_trading.TradingError("Add a package weight.",
                                                code="21916564")
            if self.add == "unnamed":
                # Success, and no word of which item it made.
                return ET.fromstring(
                    f"<{call}Response {_NS}><Ack>Success</Ack>"
                    f"</{call}Response>")
            return ET.fromstring(
                f"<{call}Response {_NS}><Ack>Success</Ack>"
                f"<ItemID>{ITEM}</ItemID></{call}Response>")
        if call == "GetItem":
            if self.lookup == "found":
                return ET.fromstring(
                    f"<GetItemResponse {_NS}><Ack>Success</Ack><Item>"
                    f"<ItemID>{ITEM}</ItemID><SellingStatus>"
                    "<ListingStatus>Active</ListingStatus>"
                    "<QuantitySold>0</QuantitySold></SellingStatus>"
                    "</Item></GetItemResponse>")
            if self.lookup == "absent":
                raise ebay_trading.TradingError("Item not found.", code="17")
            raise ebay_trading.Unreachable("We couldn't reach eBay.")
        if call in ("ReviseFixedPriceItem", "ReviseItem"):
            return ET.fromstring(
                f"<{call}Response {_NS}><Ack>Success</Ack>"
                f"<ItemID>{ITEM}</ItemID></{call}Response>")
        if call == "GetMyeBaySelling":
            if self.selling is None:
                raise ebay_trading.Unreachable("We couldn't reach eBay.")
            rows = "".join(
                f"<Item><ItemID>{item}</ItemID><SKU>{sku}</SKU>"
                "<ListingType>Chinese</ListingType><ListingDetails><StartTime>"
                f"{started.strftime('%Y-%m-%dT%H:%M:%S.000Z')}</StartTime>"
                "</ListingDetails></Item>"
                for item, sku, started in self.selling)
            return ET.fromstring(
                f"<GetMyeBaySellingResponse {_NS}><Ack>Success</Ack>"
                f"<ActiveList><ItemArray>{rows}</ItemArray><PaginationResult>"
                "<TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult>"
                "</ActiveList></GetMyeBaySellingResponse>")
        raise AssertionError(f"unexpected Trading call {call}")

    def creates(self) -> int:
        return sum(1 for c, _ in self.calls if c in ("AddFixedPriceItem", "AddItem"))

    def lookups(self) -> int:
        return sum(1 for c, _ in self.calls if c == "GetItem")

    def list_reads(self) -> int:
        return sum(1 for c, _ in self.calls if c == "GetMyeBaySelling")


@pytest.fixture()
def ebay(dbmod, monkeypatch):
    fake = _Ebay()
    monkeypatch.setattr(main, "db", dbmod)
    monkeypatch.setattr(ebay_trading, "_call", fake)
    monkeypatch.setattr(main.deps, "uid", lambda _r: UID)
    monkeypatch.setattr(main.deps, "assert_session_owner", lambda *a, **k: None)
    monkeypatch.setattr(main.storage, "save_listing", lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.storage, "save_listing", lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.EbayProvider, "creds_for",
                        lambda self, uid: dict(CREDS))
    monkeypatch.setattr(ebay_provider, "preflight_issues", lambda *a, **k: [])
    monkeypatch.setattr(ebay_provider, "fit_condition_to_category",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider, "fit_paired_aspects_to_category",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.ebay, "image_urls_for",
                        lambda *a, **k: ["https://app.test/media/img_000.jpg"])
    monkeypatch.setattr(ebay_provider.listing_sync, "push_videos",
                        lambda *a, **k: None)
    monkeypatch.setattr(ebay_provider.ebay_auth, "ensure_inventory_location",
                        lambda *a, **k: "")
    monkeypatch.setattr(ebay_provider, "auto_promote_settings",
                        lambda *_a, **_k: (False, None))
    monkeypatch.setattr(ebay_provider, "refresh_eps_urls", lambda *a, **k: None)
    monkeypatch.setattr(taxonomy, "sanitize_specifics", lambda *a, **k: None)
    monkeypatch.setattr(listing_sync, "publish_policies", lambda *a, **k: {})
    monkeypatch.setattr(listing_sync, "publish_best_offer_terms",
                        lambda *a, **k: {"enabled": False})
    monkeypatch.setattr(listing_sync, "publish_international_shipping",
                        lambda *a, **k: False)
    monkeypatch.setattr(ebay_provider.ebay_account, "note_policies_accepted",
                        lambda *a, **k: None)
    assert dbmod.upsert_listing(SID, _listing(), status="draft", user_id=UID)
    fake.db = dbmod
    fake.client = TestClient(main.app)
    return fake


def _publish(ebay, **body):
    return ebay.client.post("/api/publish", json={
        "session_id": SID, "listing": _listing(), "mode": "live", **body})


def _backdate(db, attempt_id: str, seconds: float) -> None:
    """Make an attempt look `seconds` old: the clock a dead process left."""
    from sqlalchemy import update
    then = _dt.datetime.now(_dt.timezone.utc) - _dt.timedelta(seconds=seconds)
    with db.Session(db._get_engine()) as s:
        s.execute(update(db.PublishAttempt)
                  .where(db.PublishAttempt.id == attempt_id)
                  .values(started_at=then, updated_at=then))
        s.commit()


def _ebay_state(ebay) -> dict:
    rec = ebay.db.get_listing(SID)
    return ((rec["listing"].get("marketplaces") or {}).get("ebay") or {})


# --------------------------------------------- the first, lost, publish

def test_a_lost_create_is_written_down_as_unknown(ebay):
    res = _publish(ebay)

    body = res.json()
    assert body["outcome_unknown"] is True
    assert body["state"] == "unknown"
    # The body the installed apps already read is still all there.
    assert body["error"] is True and body["issues"]
    state = _ebay_state(ebay)
    assert state["attempt_state"] == "unknown"
    assert state["attempt_id"]
    rec = ebay.db.get_listing(SID)
    assert rec["status"] == "draft"
    assert not rec["listing"].get("publish_error"), (
        "an answer that never came back is not a refusal")


def test_the_next_publish_asks_ebay_first_and_sends_nothing_it_cannot_check(ebay):
    _publish(ebay)
    assert ebay.creates() == 1

    res = _publish(ebay)

    assert ebay.creates() == 1, "a create was sent again while eBay could not say"
    assert ebay.lookups() >= 1, "eBay was not asked before deciding"
    body = res.json()
    assert body["outcome_unknown"] is True and body["state"] == "unknown"
    assert "haven't sent it again" in body["message"]
    assert _ebay_state(ebay)["attempt_state"] == "unknown"


def test_a_listing_ebay_did_make_is_adopted_instead_of_listed_twice(ebay):
    _publish(ebay)
    ebay.lookup = "found"

    res = _publish(ebay)

    assert ebay.creates() == 1
    body = res.json()
    assert body.get("published") is True and body["state"] == "confirmed"
    rec = ebay.db.get_listing(SID)
    assert rec["status"] == "published"
    assert rec["listing"]["ebay_listing_id"] == ITEM
    assert rec["listing"]["source"] == "ebay"
    assert not _ebay_state(ebay).get("attempt_state")


def test_an_absence_too_soon_after_the_send_is_not_believed(ebay):
    _publish(ebay)
    ebay.lookup = "absent"

    res = _publish(ebay)

    assert ebay.creates() == 1
    assert res.json()["state"] == "unknown"
    assert _ebay_state(ebay)["attempt_state"] == "unknown"


def test_an_absence_past_the_window_lets_exactly_one_create_go(ebay, monkeypatch):
    _publish(ebay)
    ebay.lookup, ebay.add = "absent", "ok"
    monkeypatch.setattr(publish_attempts, "SETTLE_WINDOW_S", 0)

    res = _publish(ebay)

    assert ebay.creates() == 2
    body = res.json()
    assert body.get("published") is True and body["state"] == "confirmed"
    assert ebay.db.get_listing(SID)["listing"]["ebay_listing_id"] == ITEM
    assert not _ebay_state(ebay).get("attempt_state")

    _publish(ebay)
    assert ebay.creates() == 2, "a published listing is revised, never created"


def test_the_create_that_goes_out_carries_the_same_key(ebay, monkeypatch):
    """The second create is still the same listing to eBay: same UUID, same
    SKU, so eBay's own duplicate check is still the last line."""
    _publish(ebay)
    ebay.lookup, ebay.add = "absent", "ok"
    monkeypatch.setattr(publish_attempts, "SETTLE_WINDOW_S", 0)
    _publish(ebay)

    bodies = [b for c, b in ebay.calls if c == "AddFixedPriceItem"]
    assert len(bodies) == 2

    def _tag(body, name):
        return body[body.find(f"<{name}>") + len(name) + 2: body.find(f"</{name}>")]
    assert _tag(bodies[0], "UUID") == _tag(bodies[1], "UUID")
    assert _tag(bodies[0], "SKU") == _tag(bodies[1], "SKU")


# --------------------------------------------- a process that died mid-create

def test_a_create_a_restart_cut_short_is_checked_like_a_lost_one(ebay):
    """The process died between "sending" and "settled": what is left is a
    pending attempt. Once it is older than any publish takes, it is unknown,
    and the next publish checks before sending."""
    opened = ebay.db.begin_publish_attempt(
        SID, UID, "ebay", operation="create", client_key="srv:died",
        remote_key="qf-" + SID[:47])
    assert opened[0] == "opened"
    _backdate(ebay.db, opened[1]["id"], publish_attempts.STALE_PENDING_S + 5)

    res = _publish(ebay)

    assert ebay.creates() == 0
    assert res.json()["state"] == "unknown"
    assert _ebay_state(ebay)["attempt_state"] == "unknown"


def test_the_boot_sweep_turns_a_dead_create_into_unknown(ebay):
    opened = ebay.db.begin_publish_attempt(
        SID, UID, "ebay", operation="create", client_key="srv:died",
        remote_key="qf-" + SID[:47])
    _backdate(ebay.db, opened[1]["id"], publish_attempts.STALE_PENDING_S + 5)

    swept = publish_attempts.sweep_at_boot()

    assert swept == 1
    assert ebay.db.open_publish_attempt(SID, "ebay")["state"] == "unknown"
    assert _ebay_state(ebay)["attempt_state"] == "unknown"


def test_a_create_still_in_flight_elsewhere_is_not_sent_twice(ebay):
    """A pending attempt younger than any publish takes belongs to a publish
    that may still be running (another process, or one this restart has not
    noticed is gone): the answer is "still sending", never a second create."""
    ebay.db.begin_publish_attempt(
        SID, UID, "ebay", operation="create", client_key="srv:other",
        remote_key="qf-" + SID[:47])

    res = _publish(ebay)

    assert ebay.creates() == 0 and ebay.lookups() == 0
    body = res.json()
    assert body["state"] == "pending" and body["outcome_unknown"] is True


# --------------------------------------------- and with no database at all

def test_without_a_database_a_publish_behaves_as_it_always_did(monkeypatch):
    """No ledger to read or write: the gate stands aside and eBay's own UUID
    check is what it always was."""
    from backend import db
    monkeypatch.setattr(db.config, "DATABASE_URL", "")
    assert publish_attempts.before_create(
        SID, UID, "ebay", operation="create", client_key="",
        remote_key="qf-x", lookup=lambda _a: ("error", "")).action == "send"


def test_a_ledger_that_cannot_be_read_refuses_rather_than_sends(ebay, monkeypatch):
    """The read the decision rests on failed: refusing costs nothing (nothing
    was sent), believing "no attempt" could cost a second listing."""
    def _down(*_a, **_k):
        raise ebay.db.StorageUnavailable("down")
    monkeypatch.setattr(ebay.db, "open_publish_attempt", _down)

    res = _publish(ebay)

    assert res.status_code == 503
    assert ebay.creates() == 0


def test_a_successful_first_publish_leaves_nothing_open(ebay):
    ebay.add = "ok"

    res = _publish(ebay)

    assert res.json()["state"] == "confirmed"
    assert ebay.db.open_publish_attempt(SID, "ebay") is None
    attempt = ebay.db.publish_attempts_for(SID)[0]
    assert attempt["state"] == "confirmed" and attempt["remote_id"] == ITEM
    assert not _ebay_state(ebay).get("attempt_state")


def test_a_refusal_settles_the_attempt_as_failed(ebay):
    ebay.add = "refused"

    res = _publish(ebay)

    assert res.json()["state"] == "failed"
    assert ebay.db.open_publish_attempt(SID, "ebay") is None
    assert ebay.db.publish_attempts_for(SID)[0]["state"] == "failed"
    assert not _ebay_state(ebay).get("attempt_state")


def test_the_attempt_times_are_real_instants(ebay):
    _publish(ebay)
    stamp = _ebay_state(ebay)["attempt_at"]
    parsed = _dt.datetime.fromisoformat(stamp)
    assert parsed.tzinfo is not None


# --------------------------------------------- the client's own key

def test_a_retried_request_gets_the_first_answer_and_sends_nothing(ebay):
    """The phone sent Publish, eBay listed it, and the response was lost on
    the way back to the phone. The phone retries with the same key: it gets
    the first answer, and eBay hears nothing more (not even a revise)."""
    ebay.add = "ok"
    first = _publish(ebay, idempotency_key="press-1")
    calls = len(ebay.calls)

    again = _publish(ebay, idempotency_key="press-1")

    assert again.status_code == 200
    assert again.json() == first.json()
    assert again.headers.get("Idempotent-Replayed") == "true"
    assert len(ebay.calls) == calls, "a replayed key reached eBay"


def test_the_key_may_come_as_a_header(ebay):
    ebay.add = "ok"
    first = ebay.client.post(
        "/api/publish", headers={"Idempotency-Key": "press-2"},
        json={"session_id": SID, "listing": _listing(), "mode": "live"})
    calls = len(ebay.calls)

    again = ebay.client.post(
        "/api/publish", headers={"Idempotency-Key": "press-2"},
        json={"session_id": SID, "listing": _listing(), "mode": "live"})

    assert again.json() == first.json() and len(ebay.calls) == calls


def test_a_replay_is_answered_before_the_revision_check(ebay):
    """The retry carries the revision the FIRST request was made from, which
    that request itself moved on: refusing it as stale would tell the seller
    their copy changed when it was their own publish that changed it."""
    ebay.add = "ok"
    rev = ebay.db.get_listing(SID)["rev"]
    first = ebay.client.post(
        "/api/publish", headers={"If-Match": str(rev)},
        json={"session_id": SID, "listing": _listing(), "mode": "live",
              "idempotency_key": "press-3"})
    assert first.json().get("published") is True

    again = ebay.client.post(
        "/api/publish", headers={"If-Match": str(rev)},
        json={"session_id": SID, "listing": _listing(), "mode": "live",
              "idempotency_key": "press-3"})

    assert again.status_code == 200 and again.json() == first.json()


def test_a_retry_while_the_first_is_still_sending_sends_nothing(ebay):
    ebay.db.begin_publish_attempt(
        SID, UID, "ebay", operation="create", client_key="press-4",
        remote_key="qf-" + SID[:47])

    res = _publish(ebay, idempotency_key="press-4")

    assert ebay.creates() == 0 and ebay.lookups() == 0
    assert res.json()["state"] == "pending"


def test_a_lost_answer_is_not_replayed_as_final(ebay):
    """Unknown is not an answer to keep: the retry under the same key must
    check eBay again, not be told "unknown" for ever."""
    _publish(ebay, idempotency_key="press-5")
    ebay.lookup = "found"

    res = _publish(ebay, idempotency_key="press-5")

    assert res.json()["state"] == "confirmed"
    assert ebay.creates() == 1


def test_a_key_that_cannot_be_one_is_refused_and_nothing_is_sent(ebay):
    res = _publish(ebay, idempotency_key="no spaces allowed here")

    assert res.status_code == 400
    body = res.json()
    assert body["code"] == "bad_idempotency_key"
    assert "publish key" in body["detail"]
    assert ebay.calls == []


def test_a_new_key_after_a_refusal_is_sent_again(ebay):
    """A refusal made nothing on eBay, so the seller's next press -- a new
    key, after fixing what eBay said -- goes out."""
    ebay.add = "refused"
    assert _publish(ebay, idempotency_key="press-6").json()["state"] == "failed"
    ebay.add = "ok"

    res = _publish(ebay, idempotency_key="press-7")

    assert res.json()["state"] == "confirmed"
    assert ebay.creates() == 2


def test_a_refusal_replayed_is_the_same_refusal(ebay):
    ebay.add = "refused"
    first = _publish(ebay, idempotency_key="press-8")
    calls = len(ebay.calls)

    again = _publish(ebay, idempotency_key="press-8")

    assert again.json() == first.json() and len(ebay.calls) == calls


# --------------------------------------------- the several-marketplace body

def test_each_marketplace_says_where_its_attempt_stands():
    from backend.marketplaces.base import PublishOutcome
    body = main._publish_body({
        "ebay": PublishOutcome(ok=False, outcome_unknown=True,
                               attempt_state="unknown", attempt_id="a1",
                               message="We can't tell."),
        "etsy": PublishOutcome(ok=True, status="published", listing_id="9"),
        "depop": PublishOutcome(ok=False, message="Refused."),
    }, "live")

    results = body["results"]
    assert results["ebay"]["state"] == "unknown"
    assert results["ebay"]["outcome_unknown"] is True
    assert results["ebay"]["attempt_id"] == "a1"
    assert results["etsy"]["state"] == "confirmed"
    assert results["depop"]["state"] == "failed"
    assert "attempt_id" not in results["etsy"]


def test_a_draft_save_carries_no_attempt_state():
    from backend.marketplaces.base import PublishOutcome
    body = main._publish_body(
        {"ebay": PublishOutcome(ok=True, status="draft")}, "draft")
    assert "state" not in body["results"]["ebay"]
