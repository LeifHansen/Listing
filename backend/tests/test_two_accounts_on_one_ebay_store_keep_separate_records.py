"""Two app logins connected to one eBay store each keep their own records.

Nothing stops one eBay store being connected to two app accounts -- a seller
who signed up once with Apple and once with email gets there without meaning
to. Both imports minted the same record id for an item, `ebay-<item id>`, and
the storage layer declined to hand the row to the second account and then
overwrote it anyway. So every sync by the second account put eBay's copy back
over the first account's edits (title, cost, marks waiting to go to eBay)
while reporting "imported 1" to an account that then saw nothing.

The row is the first account's and is never written by the second. The
second account's copy of the item gets its own record,
`ebay-<item>-<first 8 of its user id>`, which its later syncs find and
update in place. Whether one store may be connected to two logins at all is
the owner's decision (a connect-time refusal is handed to the connect flow);
this holds either way.
"""
from __future__ import annotations

import pytest

pytest.importorskip("sqlalchemy")

from backend.services import listing_sync  # noqa: E402

ITEM = "256123456789"
ALICE = "a1b2c3d4e5f60718"
BOB = "f0e1d2c3b4a59687"
ACCOUNT = {"access_token": "tok", "ebay_user_id": "1234567890",
           "ebay_username": "thryftshop"}

DETAIL = {
    "title": "Vintage lamp",
    "description": "A brass lamp.",
    "price": 30.0,
    "quantity": 1,
    "condition": "USED_GOOD",
    "source": "ebay",
    "ebay_listing_id": ITEM,
    "view_url": f"https://www.ebay.com/itm/{ITEM}",
    "image_urls": ["https://i.ebayimg.com/images/g/abc/s-l1600.jpg"],
}


class OneItemStore:
    """eBay's side: the shared store, one active listing."""

    def active_listing_ids(self, token, limit=0):
        return [ITEM]

    def sold_sales(self, token, limit=0):
        return {}

    def unsold_listing_ids(self, token, limit=0):
        return []

    def get_listing(self, token, item_id):
        return dict(DETAIL)


@pytest.fixture()
def store(dbmod, monkeypatch):
    monkeypatch.setattr(listing_sync, "ebay_trading", OneItemStore())
    return dbmod


def _sync(uid):
    return listing_sync.import_active("token", uid, account=dict(ACCOUNT))


def _ids(db, uid):
    return sorted(r["id"] for r in db.list_listings(user_id=uid))


def test_the_second_login_never_writes_into_the_first_ones_record(store):
    db = store
    assert _sync(ALICE)["imported"] == 1
    rid = listing_sync.record_id(ITEM)
    # Alice works on her copy: a better title, what she paid, and the title
    # marked to go to eBay on the next update.
    assert db.mutate_listing_data(
        rid, lambda d: d | {"title": "Vintage lamp - REWIRED, tested",
                            "purchase_price": 12.5, "dirty_fields": ["title"]},
        user_id=ALICE)
    before = db.get_listing(rid)

    result = _sync(BOB)

    assert result["failed"] == 0
    assert result["imported"] == 1
    after = db.get_listing(rid)
    assert after == before
    assert after["listing"]["title"] == "Vintage lamp - REWIRED, tested"
    assert after["listing"]["purchase_price"] == 12.5
    assert after["listing"]["dirty_fields"] == ["title"]

    bobs = listing_sync.seller_record_id(ITEM, BOB)
    assert bobs == f"ebay-{ITEM}-{BOB[:8]}"
    row = db.get_listing(bobs)
    assert row["user_id"] == BOB
    assert row["status"] == "published"
    assert row["listing"]["title"] == "Vintage lamp"
    assert _ids(db, BOB) == [bobs]
    assert _ids(db, ALICE) == [rid]


def test_the_second_logins_next_sync_updates_its_own_record(store):
    db = store
    _sync(ALICE)
    _sync(BOB)
    again = _sync(BOB)
    assert again["imported"] == 0
    assert again["updated"] == 1
    assert again["failed"] == 0
    assert _ids(db, BOB) == [listing_sync.seller_record_id(ITEM, BOB)]


def test_the_first_login_keeps_syncing_its_own_row(store):
    db = store
    _sync(ALICE)
    _sync(BOB)
    bobs_before = db.get_listing(listing_sync.seller_record_id(ITEM, BOB))
    result = _sync(ALICE)
    assert result["imported"] == 0 and result["updated"] == 1
    assert _ids(db, ALICE) == [listing_sync.record_id(ITEM)]
    assert db.get_listing(listing_sync.seller_record_id(ITEM, BOB)) == bobs_before


def test_a_mirror_id_of_either_shape_names_its_item():
    assert listing_sync.mirror_item_id(listing_sync.record_id(ITEM)) == ITEM
    assert listing_sync.mirror_item_id(
        listing_sync.seller_record_id(ITEM, BOB)) == ITEM
    # Every id it mints is a valid listing id (letters, digits, - and _).
    from backend import storage
    assert storage.safe_session_name(listing_sync.seller_record_id(ITEM, BOB))
    assert storage.is_reserved_id(listing_sync.seller_record_id(ITEM, BOB))
