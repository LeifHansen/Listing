"""A store sync never writes its copy back over a row written since.

The sync reads each record, asks eBay about it, merges, and writes. It
already re-read the row right before merging, but a save that landed between
that re-read and the write was still overwritten by the merge of the older
copy: the seller's new title, or a price marked to go to eBay. Each sync
write now lands only on the revision it merged from; when the row moved,
the merge runs again over the row as it is now.

The seller's save is injected exactly in that gap, after the re-read.
"""
from __future__ import annotations

import pytest

pytest.importorskip("sqlalchemy")

from backend.services import listing_sync  # noqa: E402

ITEM = "256123456789"
UID = "a1b2c3d4e5f60718"
ACCOUNT = {"access_token": "tok", "ebay_user_id": "1234567890",
           "ebay_username": "thryftshop"}
DETAIL = {
    "title": "Vintage lamp", "description": "A brass lamp.", "price": 30.0,
    "quantity": 1, "condition": "USED_GOOD", "source": "ebay",
    "ebay_listing_id": ITEM, "view_url": f"https://www.ebay.com/itm/{ITEM}",
    "image_urls": ["https://i.ebayimg.com/images/g/abc/s-l1600.jpg"],
    "watch_count": 7,
}
SELLERS_TITLE = "Vintage brass lamp - rewired"


class Store:
    def active_listing_ids(self, token, limit=0):
        return [ITEM]

    def sold_sales(self, token, limit=0):
        return {}

    def unsold_listing_ids(self, token, limit=0):
        return []

    def get_listing(self, token, item_id):
        return dict(DETAIL)

    def listing_status(self, token, item_id):
        return "published", 0, 9


@pytest.fixture()
def db(dbmod, monkeypatch):
    monkeypatch.setattr(listing_sync, "ebay_trading", Store())
    return dbmod


def _seller_saves_in_the_gap(monkeypatch, db, rid):
    """The seller's save lands right after the sync re-read the row."""
    real = listing_sync._as_stored_now
    fired = []

    def _reread(record):
        now = real(record)
        if not fired and str(record.get("id")) == rid:
            fired.append(1)
            assert db.mutate_listing_data(
                rid, lambda d: d | {"title": SELLERS_TITLE,
                                    "dirty_fields": ["title"]},
                user_id=UID)
        return now

    monkeypatch.setattr(listing_sync, "_as_stored_now", _reread)
    return fired


def test_an_import_merges_again_over_a_save_made_after_its_reread(db, monkeypatch):
    listing_sync.import_active("token", UID, account=dict(ACCOUNT))
    rid = listing_sync.record_id(ITEM)
    fired = _seller_saves_in_the_gap(monkeypatch, db, rid)

    result = listing_sync.import_active("token", UID, account=dict(ACCOUNT))

    assert fired
    assert result["failed"] == 0 and result["updated"] == 1
    row = db.get_listing(rid)["listing"]
    assert row["title"] == SELLERS_TITLE
    assert "title" in row["dirty_fields"]
    assert row["watch_count"] == 7          # eBay's own facts still arrive


def test_a_status_sweep_merges_again_over_a_save_made_after_its_reread(db, monkeypatch):
    listing_sync.import_active("token", UID, account=dict(ACCOUNT))
    rid = listing_sync.record_id(ITEM)
    fired = _seller_saves_in_the_gap(monkeypatch, db, rid)

    changed = listing_sync.refresh_statuses("token", UID, [db.get_listing(rid)],
                                            account=dict(ACCOUNT))

    assert fired
    assert changed == 1
    row = db.get_listing(rid)["listing"]
    assert row["title"] == SELLERS_TITLE
    assert row["watch_count"] == 9
