"""Keep the bell and eBay's own sale messages in step, both ways.

Every sale reaches the seller twice: as a "Sold" alert in this app's bell
(services/notifications) and as eBay's own message about it ("You made the
sale for ...") in their eBay Messages. Before this module the two had nothing
to do with each other, so a seller who had read about a sale on eBay came back
to an unread badge here for the same parcel, and clearing the bell left eBay's
copy waiting. Now:

- **eBay -> app (pull).** When eBay's message for a sale has been read, or has
  left the inbox (deleted or archived), the matching bell alert is marked
  read. This runs off the bell's own minute poll, in the background and at
  most once per PULL_EVERY_SECONDS per seller, and only while that seller has
  an unread alert it could clear, so a seller with nothing unread costs eBay
  nothing.
- **app -> eBay (push).** Marking an alert read here, one at a time or with
  "Mark all read", marks eBay's message for the same sale read too. "Read",
  never "deleted": the eBay copy holds the buyer's details and the ship-by
  date, and removing it is not this app's call.

**Pairing an alert with eBay's message.** eBay's message carries the item id
but nothing tying it to one sale, so the pairing is by item and time. A
candidate is a message in the INBOX (FolderID 0), sent by eBay, about the
alert's item, whose subject reads as a sale notice and not as a cancellation,
return or other follow-up, and that arrived within the alert's window: around
`sold_at` when the alert carries it, else in the 30 days before the alert was
written (a sync can notice a sale long after it happened). Alerts are paired
newest-first and each takes the newest unclaimed candidate, so on a
multi-quantity listing unit 3's alert does not take unit 1's message. A pair
is stored on the alert (`ebay_message_id`) so the next pass needs no guessing.

eBay's subject wording is not documented, so the sale-notice test is kept
deliberately narrow: an alert that never pairs just stays as it was before
this module existed, while one paired with the wrong message would be cleared
by a message the seller never read about this sale, or mark that message read.

**"Gone" is news only when nothing is missing.** A linked message that no
longer appears in the inbox counts as cleared only when the inbox was read to
its last page, over a window that covers when the message arrived, under the
eBay account the link was made with. A partial read, an older message or a
switched account says nothing about whether the seller cleared it.

Everything here is best-effort and never raises: the alert is the app's own
record of a sale, and an eBay outage must never be why a seller misses one.
"""
from __future__ import annotations

import datetime as _dt
import re
import threading
import time
from typing import Optional

from .. import config, db, errors
from ..config import log
from . import background, ebay_trading

# How often one seller's eBay inbox is read for this, at most. Off at 0. The
# Trading API's daily call allowance is shared with publishing and the store
# sync, so this is paced in minutes, not with the bell's 60-second poll.
PULL_EVERY_SECONDS = config.env_float("NOTIFICATION_EBAY_SYNC_SECONDS", 300.0)

# Only alerts this recent take part. An inbox read reaches back to cover the
# oldest of them, and an alert left unread for months is not worth reading
# months of eBay mail for.
_MAX_AGE = _dt.timedelta(days=60)
# The window an alert's message must have arrived in. With eBay's own sale
# time the message follows within minutes; a day either side absorbs clock
# skew and a sold_at the sync had to stamp with "now".
_AROUND_SALE = _dt.timedelta(days=1)
# Without it, only the alert's own creation time is known, which is when a
# sync NOTICED the sale -- possibly long after it happened.
_BEFORE_ALERT = _dt.timedelta(days=30)
_AFTER_ALERT = _dt.timedelta(hours=2)

_INBOX = "0"
_SENDER = "ebay"
_SALE_SUBJECT = re.compile(
    r"\bsold\b|\bmade (?:the|a) sale\b|\bnew sale\b|\bverkauft\b", re.I)
# Follow-ups that can mention the sale: never a sale notice, whatever else
# they say. The German line mirrors the one German word above.
_NOT_A_SALE = re.compile(
    r"cancel|return|refund|dispute|feedback|unpaid|didn.?t sell|did not sell"
    r"|nicht verkauft|storn|r(?:ü|ue)ckgabe|erstatt|bewertung", re.I)

_lock = threading.Lock()
_last_pull: dict[str, float] = {}
_running: set[str] = set()


# --- small helpers ----------------------------------------------------------

def _now() -> _dt.datetime:
    return _dt.datetime.now(_dt.timezone.utc)


def _parse(ts) -> Optional[_dt.datetime]:
    """An ISO-8601 timestamp (eBay's "...Z" or Python's "+00:00") as an aware
    UTC datetime, or None. A naive value is taken as UTC."""
    raw = str(ts or "").strip()
    if not raw:
        return None
    try:
        when = _dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=_dt.timezone.utc)
    return when.astimezone(_dt.timezone.utc)


def _iso(when: _dt.datetime) -> str:
    """The timestamp shape the Trading API accepts."""
    return when.astimezone(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _data(n: dict) -> dict:
    d = n.get("data")
    return d if isinstance(d, dict) else {}


def _item_id(n: dict) -> str:
    return str(_data(n).get("ebay_listing_id") or "").strip()


def eligible(n: dict) -> bool:
    """Could this alert have a counterpart in the seller's eBay Messages?"""
    created = _parse(n.get("created_at"))
    return (n.get("kind") == "sold" and bool(_item_id(n))
            and created is not None and _now() - created <= _MAX_AGE)


def _window(n: dict) -> Optional[tuple[_dt.datetime, _dt.datetime]]:
    sold = _parse(_data(n).get("sold_at"))
    if sold is not None:
        return sold - _AROUND_SALE, sold + _AROUND_SALE
    created = _parse(n.get("created_at"))
    if created is None:
        return None
    return created - _BEFORE_ALERT, created + _AFTER_ALERT


def is_sale_notice(msg: dict) -> bool:
    """eBay's own message announcing a sale, as opposed to a buyer writing,
    eBay's other mail, or a follow-up about the same item."""
    subject = str(msg.get("subject") or "")
    return (str(msg.get("sender") or "").strip().lower() == _SENDER
            and bool(str(msg.get("item_id") or "").strip())
            and bool(_SALE_SUBJECT.search(subject))
            and not _NOT_A_SALE.search(subject))


def pair(alerts: list[dict], messages: list[dict],
         claimed: set[str]) -> dict[str, dict]:
    """{alert id: eBay message} for the alerts a message can be found for.

    Newest alert first, each taking the newest unclaimed sale notice for its
    item inside its window, so one message never answers for two alerts and
    a later sale of the same item cannot take an earlier one's message.
    """
    pool: dict[str, list[tuple[_dt.datetime, dict]]] = {}
    for m in messages:
        if not is_sale_notice(m) or str(m.get("message_id") or "") in claimed:
            continue
        when = _parse(m.get("received_at"))
        if when is None:
            continue
        pool.setdefault(str(m["item_id"]).strip(), []).append((when, m))
    out: dict[str, dict] = {}
    newest_first = sorted(alerts, key=lambda n: str(n.get("created_at") or ""),
                          reverse=True)
    for n in newest_first:
        window = _window(n)
        found = pool.get(_item_id(n))
        if window is None or not found:
            continue
        lo, hi = window
        inside = [(when, m) for when, m in found if lo <= when <= hi]
        if not inside:
            continue
        best = max(inside, key=lambda wm: wm[0])
        found.remove(best)
        out[n["id"]] = best[1]
    return out


def _creds(uid: str) -> Optional[dict]:
    # Imported here: the provider imports half of services/, and this module
    # is imported by the routes that load before it.
    from ..marketplaces import ebay_provider
    return ebay_provider.creds_for(uid)


def _account(creds: dict) -> str:
    """Which eBay account a link was made under: the immutable id when known,
    else the username (records older than the id)."""
    return str(creds.get("ebay_user_id") or creds.get("ebay_username") or "")


def _recent(uid: str) -> list[dict]:
    """The seller's newest alerts, read or not, or [] when the database
    can't say. Read ones matter too: a message one of them already claimed
    is not free for another."""
    try:
        return db.list_notifications(uid, limit=200)
    except errors.StorageUnavailable:
        return []


def _claimed(recent: list[dict]) -> set[str]:
    return {str(_data(n).get("ebay_message_id"))
            for n in recent if _data(n).get("ebay_message_id")}


def _inbox(token: str, alerts: list[dict]) -> tuple[list[dict], bool, _dt.datetime]:
    """The seller's eBay inbox over a window covering every alert given, its
    completeness, and where the window starts."""
    now = _now()
    starts = []
    for n in alerts:
        window = _window(n)
        if window:
            starts.append(window[0])
        linked_at = _parse(_data(n).get("ebay_message_at"))
        if linked_at:
            starts.append(linked_at - _dt.timedelta(minutes=5))
    start = max(min(starts, default=now - _AROUND_SALE), now - _MAX_AGE)
    msgs, complete = ebay_trading.my_messages(
        token, _iso(start), _iso(now + _dt.timedelta(hours=1)),
        folder_id=_INBOX)
    return msgs, complete, start


def _link(uid: str, alert_id: str, msg: dict, account: str) -> None:
    db.update_notification_data(uid, alert_id, {
        "ebay_message_id": str(msg.get("message_id") or ""),
        "ebay_message_at": str(msg.get("received_at") or ""),
        "ebay_account": account,
    })


# --- eBay -> app ------------------------------------------------------------

def pull(uid: str) -> int:
    """Mark read every unread alert whose eBay message the seller has read
    or cleared out of their inbox. Returns how many. Never raises."""
    try:
        return _pull(uid)
    except ebay_trading.TradingError as exc:
        log.info("notification sync: couldn't read eBay messages for %s: %s",
                 uid, exc)
    except Exception as exc:  # noqa: BLE001 - best-effort, see module doc
        log.warning("notification sync: pull failed for %s: %s", uid, exc)
    return 0


def _pull(uid: str) -> int:
    recent = _recent(uid)
    unread = [n for n in recent if not n.get("read") and eligible(n)]
    if not unread:
        return 0
    creds = _creds(uid)
    if not creds or not creds.get("access_token"):
        return 0
    account = _account(creds)
    msgs, complete, start = _inbox(creds["access_token"], unread)
    by_id = {str(m.get("message_id")): m for m in msgs}

    cleared: list[str] = []
    unlinked: list[dict] = []
    for n in unread:
        d = _data(n)
        link = str(d.get("ebay_message_id") or "")
        if not link:
            unlinked.append(n)
            continue
        msg = by_id.get(link)
        if msg is not None:
            if msg.get("read"):
                cleared.append(n["id"])
            continue
        # Not in the inbox any more: deleted or archived on eBay. Only news
        # when nothing else could explain the absence -- see the module doc.
        linked_at = _parse(d.get("ebay_message_at"))
        if (complete and account and d.get("ebay_account") == account
                and linked_at is not None and linked_at >= start):
            cleared.append(n["id"])

    for alert_id, msg in pair(unlinked, msgs, _claimed(recent)).items():
        _link(uid, alert_id, msg, account)
        if msg.get("read"):
            cleared.append(alert_id)

    if not cleared:
        return 0
    marked = db.mark_notifications_read(uid, cleared)
    log.info("notification sync: %d alert(s) cleared on eBay for %s",
             marked, uid)
    return marked


def schedule_pull(uid: Optional[str], listed: list[dict]) -> bool:
    """Start a pull in the background if one is due. Never raises.

    `listed` is what the bell just read. With no unread alert in it that
    eBay could have cleared, there is nothing to ask eBay about, and the
    poll costs no call at all.
    """
    try:
        if not uid or PULL_EVERY_SECONDS <= 0:
            return False
        if not any(not n.get("read") and eligible(n) for n in listed or []):
            return False
        now = time.monotonic()
        with _lock:
            last = _last_pull.get(uid)
            if uid in _running or (last is not None
                                   and now - last < PULL_EVERY_SECONDS):
                return False
            if len(_last_pull) > 5000:
                _last_pull.clear()
            _last_pull[uid] = now
            _running.add(uid)
        background.run_in_background(_pull_then_release, uid,
                                     what="notification sync (eBay -> bell)")
        return True
    except Exception as exc:  # noqa: BLE001 - a poll must never fail over this
        log.info("notification sync: couldn't schedule a pull: %s", exc)
        with _lock:
            _running.discard(uid or "")
        return False


def _pull_then_release(uid: str) -> None:
    try:
        pull(uid)
    finally:
        with _lock:
            _running.discard(uid)


# --- app -> eBay ------------------------------------------------------------

def push(uid: str, alerts: list[dict]) -> int:
    """Mark eBay's message read for each alert the seller just cleared here.
    Returns how many eBay messages were sent as read. Never raises."""
    try:
        return _push(uid, alerts)
    except ebay_trading.TradingError as exc:
        log.info("notification sync: couldn't mark eBay messages read for "
                 "%s: %s", uid, exc)
    except Exception as exc:  # noqa: BLE001 - best-effort, see module doc
        log.warning("notification sync: push failed for %s: %s", uid, exc)
    return 0


def _push(uid: str, alerts: list[dict]) -> int:
    alerts = [n for n in alerts or [] if eligible(n)]
    if not alerts:
        return 0
    creds = _creds(uid)
    if not creds or not creds.get("access_token"):
        return 0
    token, account = creds["access_token"], _account(creds)

    ids: list[str] = []
    unlinked: list[dict] = []
    for n in alerts:
        d = _data(n)
        link = str(d.get("ebay_message_id") or "")
        if not link:
            unlinked.append(n)
        elif not d.get("ebay_account") or d.get("ebay_account") == account:
            # A link made under another eBay account is not this token's to
            # touch; eBay would refuse it, and the batch with it.
            ids.append(link)

    if unlinked:
        msgs, _complete, _start = _inbox(token, unlinked)
        for alert_id, msg in pair(unlinked, msgs, _claimed(_recent(uid))).items():
            _link(uid, alert_id, msg, account)
            if not msg.get("read"):
                ids.append(str(msg.get("message_id") or ""))

    if not ids:
        return 0
    sent = ebay_trading.mark_messages_read(token, ids)
    log.info("notification sync: marked %d eBay message(s) read for %s",
             sent, uid)
    return sent


def schedule_push(uid: Optional[str], alerts: list[dict]) -> bool:
    """push() in the background, so clearing the bell answers at once.
    Never raises."""
    try:
        if not uid or not any(eligible(n) for n in alerts or []):
            return False
        background.run_in_background(push, uid, list(alerts),
                                     what="notification sync (bell -> eBay)")
        return True
    except Exception as exc:  # noqa: BLE001
        log.info("notification sync: couldn't schedule a push: %s", exc)
        return False
