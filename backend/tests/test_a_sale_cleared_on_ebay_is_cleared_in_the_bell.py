"""A sale the seller has cleared in one place is cleared in the other.

Every sale reaches the seller twice: the bell's "Sold" alert here, and eBay's
own "You made the sale" message in their eBay Messages. They had nothing to do
with each other, so reading about a sale on eBay left an unread badge here for
the same parcel, and clearing the bell left eBay's copy waiting.

services/notification_sync now pairs each alert with eBay's message for the
same sale and keeps their read state in step, both ways. These tests pin the
pairing (the risky part: a wrong pair clears an alert over a message the
seller never read) and both directions, against a real SQLite database and a
stand-in for the Trading API.
"""
from __future__ import annotations

import datetime as _dt
from xml.etree import ElementTree as ET

import pytest

pytest.importorskip("sqlalchemy")

from backend.services import ebay_trading, notification_sync  # noqa: E402

UTC = _dt.timezone.utc
NOW = _dt.datetime.now(UTC).replace(microsecond=0)
ACCOUNT = "ebay-user-1"


def _iso(when: _dt.datetime) -> str:
    return when.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _msg(mid, item, *, subject="You made the sale for Nike Dunk Low",
         sender="eBay", read=False, at=None) -> dict:
    return {"message_id": str(mid), "sender": sender, "subject": subject,
            "item_id": str(item), "read": read, "folder_id": "0",
            "received_at": _iso(at or NOW - _dt.timedelta(minutes=5))}


# --- the Trading API calls ----------------------------------------------------

_NS = "urn:ebay:apis:eBLBaseComponents"


def _messages_xml(headers: list[dict], total_pages=None) -> ET.Element:
    rows = "".join(
        "<Message>"
        f"<Sender>{h['sender']}</Sender><Subject>{h['subject']}</Subject>"
        f"<MessageID>{h['message_id']}</MessageID>"
        f"<Read>{'true' if h['read'] else 'false'}</Read>"
        f"<ReceiveDate>{h['received_at']}</ReceiveDate>"
        f"<ItemID>{h['item_id']}</ItemID>"
        "<Folder><FolderID>0</FolderID></Folder>"
        "</Message>" for h in headers)
    pages = (f"<PaginationResult><TotalNumberOfPages>{total_pages}"
             "</TotalNumberOfPages></PaginationResult>"
             if total_pages is not None else "")
    return ET.fromstring(
        f'<GetMyMessagesResponse xmlns="{_NS}"><Ack>Success</Ack>'
        f"<Messages>{rows}</Messages>{pages}</GetMyMessagesResponse>")


def test_message_headers_are_read_into_plain_dicts(monkeypatch):
    sent = []

    def fake_call(call, token, body):
        sent.append((call, body))
        return _messages_xml([_msg(11, 42, read=True)], total_pages=1)

    monkeypatch.setattr(ebay_trading, "_call", fake_call)
    msgs, complete = ebay_trading.my_messages("tok", "2026-01-01T00:00:00.000Z",
                                              "2026-02-01T00:00:00.000Z")
    assert complete is True
    assert msgs == [{"message_id": "11", "sender": "eBay",
                     "subject": "You made the sale for Nike Dunk Low",
                     "item_id": "42", "read": True,
                     "received_at": msgs[0]["received_at"], "folder_id": "0"}]
    call, body = sent[0]
    assert call == "GetMyMessages"
    assert "<DetailLevel>ReturnHeaders</DetailLevel>" in body
    assert "<FolderID>0</FolderID>" in body


def test_a_walk_cut_short_does_not_claim_to_be_the_whole_inbox(monkeypatch):
    """Absence only means "cleared" when every page was read, so a walk that
    stops at max_pages must say it stopped."""
    page = {"n": 0}

    def fake_call(call, token, body):
        page["n"] += 1
        return _messages_xml([_msg(page["n"], 42)], total_pages=5)

    monkeypatch.setattr(ebay_trading, "_call", fake_call)
    msgs, complete = ebay_trading.my_messages("tok", "a", "b", max_pages=2)
    assert complete is False
    assert [m["message_id"] for m in msgs] == ["1", "2"]


def test_without_a_page_count_a_full_page_is_not_the_last(monkeypatch):
    """If eBay omits PaginationResult, only a short page ends the walk; a
    full one could have more behind it."""
    pages = [[_msg(i, 42) for i in range(100)], [_msg(500, 42)]]

    def fake_call(call, token, body):
        return _messages_xml(pages.pop(0))

    monkeypatch.setattr(ebay_trading, "_call", fake_call)
    msgs, complete = ebay_trading.my_messages("tok", "a", "b")
    assert complete is True and len(msgs) == 101


def test_an_api_repeating_itself_cannot_spin_the_walk(monkeypatch):
    same = [_msg(i, 42) for i in range(100)]
    calls = []

    def fake_call(call, token, body):
        calls.append(body)
        return _messages_xml(same)

    monkeypatch.setattr(ebay_trading, "_call", fake_call)
    msgs, complete = ebay_trading.my_messages("tok", "a", "b")
    assert len(calls) == 2 and len(msgs) == 100 and complete is True


def test_marking_read_goes_in_batches_of_ten_and_only_numeric_ids(monkeypatch):
    bodies = []
    monkeypatch.setattr(ebay_trading, "_call",
                        lambda call, token, body: bodies.append((call, body)))
    ids = [str(i) for i in range(1, 13)] + ["1", "not-an-id", "<x/>", ""]
    assert ebay_trading.mark_messages_read("tok", ids) == 12
    assert [c for c, _ in bodies] == ["ReviseMyMessages"] * 2
    assert bodies[0][1].count("<MessageID>") == 10
    assert bodies[1][1].count("<MessageID>") == 2
    assert all("<Read>true</Read>" in b for _, b in bodies)
    assert "not-an-id" not in "".join(b for _, b in bodies)


def test_one_message_ebay_no_longer_has_does_not_sink_the_batch(monkeypatch):
    """"Mark all read" over a message deleted on eBay since it was paired:
    eBay refuses the batch, and the other ids still go, one at a time."""
    sent = []

    def fake_call(call, token, body):
        sent.append(body)
        if "<MessageID>3</MessageID>" in body:
            raise ebay_trading.TradingError("Invalid message id.", code="20001")

    monkeypatch.setattr(ebay_trading, "_call", fake_call)
    assert ebay_trading.mark_messages_read("tok", ["1", "2", "3"]) == 2
    assert len(sent) == 4     # the batch, then each of the three alone


def test_a_call_limit_is_not_answered_with_more_calls(monkeypatch):
    sent = []

    def fake_call(call, token, body):
        sent.append(body)
        raise ebay_trading.RateLimited("slow down")

    monkeypatch.setattr(ebay_trading, "_call", fake_call)
    with pytest.raises(ebay_trading.RateLimited):
        ebay_trading.mark_messages_read("tok", ["1", "2", "3"])
    assert len(sent) == 1


def test_marking_read_is_a_write():
    """So a lost answer is an unknown outcome, not "couldn't reach eBay"."""
    assert "ReviseMyMessages" in ebay_trading._WRITE_CALLS
    assert "GetMyMessages" not in ebay_trading._WRITE_CALLS


# --- which eBay message is the sale notice -----------------------------------

@pytest.mark.parametrize("subject", [
    "You made the sale for Nike Dunk Low",
    "Your eBay item sold! Nike Dunk Low (42)",
    "Sie haben einen Artikel verkauft",
])
def test_ebays_sale_notices_are_recognised(subject):
    assert notification_sync.is_sale_notice(_msg(1, 42, subject=subject))


@pytest.mark.parametrize("msg", [
    _msg(1, 42, sender="a_buyer_99", subject="Is this still sold out?"),
    _msg(1, 42, sender="ebayfan", subject="You made the sale"),
    _msg(1, 42, subject="Your sale was cancelled: Nike Dunk Low"),
    _msg(1, 42, subject="Return request for an item you sold"),
    _msg(1, 42, subject="Your item is unsold — relist it?"),
    _msg(1, 42, subject="Leave feedback for the buyer of an item you sold"),
    _msg(1, "", subject="You made the sale"),
    _msg(1, 42, subject="Ihr Artikel wurde nicht verkauft"),
])
def test_everything_else_is_not(msg):
    assert not notification_sync.is_sale_notice(msg)


def _alert(aid, item="42", *, created=None, sold_at="", read=False, **data):
    return {"id": aid, "kind": "sold", "read": read,
            "created_at": (created or NOW).isoformat(),
            "data": {"ebay_listing_id": item, "sold_at": sold_at, **data}}


def test_each_unit_of_a_multi_quantity_listing_takes_its_own_message():
    first = _alert("a1", created=NOW - _dt.timedelta(days=3))
    second = _alert("a2", created=NOW - _dt.timedelta(hours=1))
    m1 = _msg(1, 42, at=NOW - _dt.timedelta(days=3, minutes=10))
    m2 = _msg(2, 42, at=NOW - _dt.timedelta(hours=1, minutes=10))
    pairs = notification_sync.pair([first, second], [m1, m2], claimed=set())
    assert pairs["a2"]["message_id"] == "2"
    assert pairs["a1"]["message_id"] == "1"


def test_a_message_after_the_sale_window_is_a_later_sale_not_this_one():
    """The app noticed sale 1; eBay has since announced sale 2, which no sync
    has seen yet. Sale 1's alert must not take sale 2's message, or clearing
    the bell would mark the NEW sale read on eBay."""
    alert = _alert("a1", created=NOW - _dt.timedelta(days=2))
    later = _msg(9, 42, at=NOW - _dt.timedelta(hours=1))
    assert notification_sync.pair([alert], [later], claimed=set()) == {}


def test_ebays_sale_time_narrows_the_window():
    alert = _alert("a1", created=NOW,
                   sold_at=_iso(NOW - _dt.timedelta(days=10)))
    near = _msg(1, 42, at=NOW - _dt.timedelta(days=10, minutes=-3))
    far = _msg(2, 42, at=NOW - _dt.timedelta(days=5))
    pairs = notification_sync.pair([alert], [near, far], claimed=set())
    assert pairs["a1"]["message_id"] == "1"


def test_a_claimed_message_is_not_handed_out_twice():
    alert = _alert("a2")
    assert notification_sync.pair([alert], [_msg(1, 42)], claimed={"1"}) == {}


def test_another_items_message_is_not_this_ones():
    assert notification_sync.pair([_alert("a1", item="42")],
                                  [_msg(1, 43)], claimed=set()) == {}


# --- both directions, against a real database ---------------------------------

@pytest.fixture
def uid(dbmod, monkeypatch):
    from backend import auth
    rec = dbmod.create_user("u-sync", "sync@example.com",
                            auth.hash_password("hunter2hunter2"))
    assert rec not in (None, dbmod.EMAIL_TAKEN)
    # dbmod RELOADS backend.db; the module under test must use that copy.
    monkeypatch.setattr(notification_sync, "db", dbmod)
    monkeypatch.setattr(notification_sync, "_creds", lambda _uid: {
        "access_token": "tok", "ebay_user_id": ACCOUNT, "ebay_username": "s"})
    return rec["id"]


class FakeEbay:
    """The seller's eBay inbox, as the two Trading calls see it."""

    def __init__(self, monkeypatch, messages, complete=True):
        self.messages = messages
        self.complete = complete
        self.reads = 0
        self.marked: list[str] = []
        monkeypatch.setattr(ebay_trading, "my_messages", self.my_messages)
        monkeypatch.setattr(ebay_trading, "mark_messages_read", self.mark)

    def my_messages(self, token, start, end, *, folder_id="0", max_pages=10):
        assert folder_id == "0"
        self.reads += 1
        return [dict(m) for m in self.messages], self.complete

    def mark(self, token, ids):
        ids = list(ids)
        self.marked.extend(ids)
        for m in self.messages:
            if m["message_id"] in ids:
                m["read"] = True
        return len(ids)


def _sold(dbmod, uid, item="42", key="1", **data) -> dict:
    return dbmod.add_notification(
        uid, "sold", "Sold: Nike Dunk Low", listing_id=f"ebay-{item}",
        data={"ebay_listing_id": item, **data}, dedupe_key=f"sold:{item}:{key}")


def _row(dbmod, uid, aid) -> dict:
    return next(n for n in dbmod.list_notifications(uid) if n["id"] == aid)


def test_reading_the_sale_on_ebay_clears_the_bell(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    FakeEbay(monkeypatch, [_msg(77, 42, read=True)])
    assert notification_sync.pull(uid) == 1
    row = _row(dbmod, uid, alert["id"])
    assert row["read"] is True
    assert row["data"]["ebay_message_id"] == "77"
    assert row["data"]["ebay_account"] == ACCOUNT


def test_an_unread_ebay_message_leaves_the_bell_alone_but_remembers_it(
        dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    ebay = FakeEbay(monkeypatch, [_msg(77, 42, read=False)])
    assert notification_sync.pull(uid) == 0
    row = _row(dbmod, uid, alert["id"])
    assert row["read"] is False and row["data"]["ebay_message_id"] == "77"

    # The seller reads it on eBay later; the next pass needs no guessing.
    ebay.messages[0]["read"] = True
    assert notification_sync.pull(uid) == 1
    assert _row(dbmod, uid, alert["id"])["read"] is True


def test_deleting_the_sale_message_on_ebay_clears_the_bell(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    ebay = FakeEbay(monkeypatch, [_msg(77, 42)])
    notification_sync.pull(uid)          # links it
    ebay.messages.clear()                # the seller deletes / archives it
    assert notification_sync.pull(uid) == 1
    assert _row(dbmod, uid, alert["id"])["read"] is True


def test_a_partial_inbox_read_proves_nothing_is_gone(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    ebay = FakeEbay(monkeypatch, [_msg(77, 42)])
    notification_sync.pull(uid)
    ebay.messages.clear()
    ebay.complete = False
    assert notification_sync.pull(uid) == 0
    assert _row(dbmod, uid, alert["id"])["read"] is False


def test_another_ebay_accounts_inbox_proves_nothing_is_gone(dbmod, uid, monkeypatch):
    """The seller switched eBay accounts: the old account's message is not in
    the new one's inbox, and that is not the seller clearing it."""
    alert = _sold(dbmod, uid)
    ebay = FakeEbay(monkeypatch, [_msg(77, 42)])
    notification_sync.pull(uid)
    ebay.messages.clear()
    monkeypatch.setattr(notification_sync, "_creds", lambda _uid: {
        "access_token": "tok2", "ebay_user_id": "someone-else"})
    assert notification_sync.pull(uid) == 0
    assert _row(dbmod, uid, alert["id"])["read"] is False


def test_nothing_unread_costs_ebay_nothing(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    dbmod.mark_notifications_read(uid, [alert["id"]])
    ebay = FakeEbay(monkeypatch, [_msg(77, 42, read=True)])
    assert notification_sync.pull(uid) == 0
    assert ebay.reads == 0


def test_an_ebay_outage_changes_nothing_and_raises_nothing(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)

    def down(*a, **k):
        raise ebay_trading.Unreachable("Couldn't reach eBay: timed out")

    monkeypatch.setattr(ebay_trading, "my_messages", down)
    assert notification_sync.pull(uid) == 0
    assert notification_sync.push(uid, [alert]) == 0
    assert _row(dbmod, uid, alert["id"])["read"] is False


def test_clearing_the_bell_marks_the_ebay_message_read(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    ebay = FakeEbay(monkeypatch, [_msg(77, 42), _msg(78, 99)])
    dbmod.mark_notifications_read(uid, [alert["id"]])
    assert notification_sync.push(uid, [alert]) == 1
    assert ebay.marked == ["77"]
    assert _row(dbmod, uid, alert["id"])["data"]["ebay_message_id"] == "77"


def test_a_linked_alert_goes_straight_to_ebay(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid, ebay_message_id="77", ebay_account=ACCOUNT,
                  ebay_message_at=_iso(NOW))
    ebay = FakeEbay(monkeypatch, [_msg(77, 42)])
    assert notification_sync.push(uid, [alert]) == 1
    assert ebay.reads == 0 and ebay.marked == ["77"]


def test_an_already_read_ebay_message_is_not_sent_again(dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid)
    ebay = FakeEbay(monkeypatch, [_msg(77, 42, read=True)])
    assert notification_sync.push(uid, [alert]) == 0
    assert ebay.marked == []


def test_another_accounts_message_is_not_this_tokens_to_touch(
        dbmod, uid, monkeypatch):
    alert = _sold(dbmod, uid, ebay_message_id="77", ebay_account="old-account",
                  ebay_message_at=_iso(NOW))
    ebay = FakeEbay(monkeypatch, [])
    assert notification_sync.push(uid, [alert]) == 0
    assert ebay.marked == []


def test_an_alert_with_no_ebay_item_is_left_out(dbmod, uid, monkeypatch):
    alert = dbmod.add_notification(uid, "sold", "Sold", data={})
    ebay = FakeEbay(monkeypatch, [_msg(77, 42, read=True)])
    assert notification_sync.push(uid, [alert]) == 0
    assert notification_sync.pull(uid) == 0
    assert ebay.reads == 0 and ebay.marked == []


# --- the routes ---------------------------------------------------------------

@pytest.fixture
def routes(dbmod, uid, monkeypatch):
    from backend.routers import deps, inbox
    monkeypatch.setattr(inbox, "db", dbmod)
    monkeypatch.setattr(deps, "uid", lambda request: uid)
    monkeypatch.setattr(deps, "signed_in_uid", lambda request: uid)
    pushed, pulled = [], []
    monkeypatch.setattr(notification_sync, "schedule_push",
                        lambda u, alerts: pushed.append([a["id"] for a in alerts]))
    monkeypatch.setattr(notification_sync, "schedule_pull",
                        lambda u, listed: pulled.append(len(listed)))
    return inbox, pushed, pulled


def test_mark_read_sends_on_only_what_it_cleared(dbmod, uid, routes):
    inbox, pushed, _ = routes
    a = _sold(dbmod, uid, key="1")
    b = _sold(dbmod, uid, key="2")
    dbmod.mark_notifications_read(uid, [b["id"]])  # already read
    assert inbox.notifications_mark_read(None, {"ids": [a["id"], b["id"]]}) == {
        "marked": 1}
    assert pushed == [[a["id"]]]


def test_mark_all_read_sends_on_every_unread_alert(dbmod, uid, routes):
    inbox, pushed, _ = routes
    a = _sold(dbmod, uid, key="1")
    b = _sold(dbmod, uid, key="2")
    assert inbox.notifications_mark_read(None, {"all": True}) == {"marked": 2}
    assert sorted(pushed[0]) == sorted([a["id"], b["id"]])


def test_marking_nothing_sends_nothing(dbmod, uid, routes):
    inbox, pushed, _ = routes
    assert inbox.notifications_mark_read(None, {"ids": ["nope"]}) == {"marked": 0}
    assert pushed == []


def test_the_poll_answers_from_the_database_and_asks_for_a_pull(dbmod, uid, routes):
    inbox, _, pulled = routes
    _sold(dbmod, uid)
    out = inbox.notifications_list(None)
    assert out["unread"] == 1 and out["checked"] is True
    assert pulled == [1]


# --- pacing -------------------------------------------------------------------

@pytest.fixture
def pacing(monkeypatch):
    ran = []
    monkeypatch.setattr(notification_sync, "_last_pull", {})
    monkeypatch.setattr(notification_sync, "_running", set())
    monkeypatch.setattr(notification_sync.background, "run_in_background",
                        lambda fn, *args, what="": ran.append(args))
    return ran


def test_pulls_are_paced_per_seller(pacing, monkeypatch):
    monkeypatch.setattr(notification_sync, "PULL_EVERY_SECONDS", 300.0)
    listed = [_alert("a1")]
    assert notification_sync.schedule_pull("u1", listed) is True
    notification_sync._running.clear()   # the first pull has finished
    assert notification_sync.schedule_pull("u1", listed) is False
    assert notification_sync.schedule_pull("u2", listed) is True
    assert pacing == [("u1",), ("u2",)]


def test_one_seller_never_has_two_pulls_in_flight(pacing, monkeypatch):
    monkeypatch.setattr(notification_sync, "PULL_EVERY_SECONDS", 0.001)
    listed = [_alert("a1")]
    assert notification_sync.schedule_pull("u1", listed) is True
    assert notification_sync.schedule_pull("u1", listed) is False


def test_a_bell_with_nothing_to_clear_never_asks(pacing):
    assert notification_sync.schedule_pull("u1", [_alert("a1", read=True)]) is False
    assert notification_sync.schedule_pull("u1", [_alert("a1", item="")]) is False
    old = _alert("a1", created=NOW - _dt.timedelta(days=90))
    assert notification_sync.schedule_pull("u1", [old]) is False
    assert pacing == []


def test_it_can_be_switched_off(pacing, monkeypatch):
    monkeypatch.setattr(notification_sync, "PULL_EVERY_SECONDS", 0.0)
    assert notification_sync.schedule_pull("u1", [_alert("a1")]) is False


def test_a_sale_notification_carries_ebays_sale_time(dbmod, uid, monkeypatch):
    from backend.services import notifications
    monkeypatch.setattr(notifications, "db", dbmod)
    notifications.notify_sold(uid, "ebay-42", {
        "title": "Nike Dunk Low", "price": 85.0, "ebay_listing_id": "42",
        "sold_at": "2026-11-20T18:04:11.000Z"}, sold_quantity=1)
    row = dbmod.list_notifications(uid)[0]
    assert row["data"]["sold_at"] == "2026-11-20T18:04:11.000Z"
