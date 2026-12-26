"""A lost auction is found on eBay without sending anything (audit PB-03).

GetItem looks a SKU up only for a fixed-price listing made with
InventoryTrackingMethod=SKU, which an auction cannot be. So a publish whose
auction create lost its answer could never be settled: "can't tell", for
good, while the seller may already have a live auction.

Now every auction create carries the SKU as a plain label, and the lookup
reads the seller's active list newest first (GetMyeBaySelling, sorted by
StartTimeDescending) back to the moment the create was sent:

  - a listing carrying the SKU is found;
  - "absent" only once the walk has passed every listing that started since
    then (or read the whole list), and only when the list is in order;
  - anything short of that is "can't tell".

eBay is faked at `_call`; nothing leaves the process.
"""
from __future__ import annotations

import datetime as _dt
import re
from xml.etree import ElementTree as ET

import pytest

from backend.models import Listing
from backend.services import ebay_trading

KEY = "qf-" + "a" * 32
NOW = _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0)
_NS = 'xmlns="urn:ebay:apis:eBLBaseComponents"'


def _at(minutes_ago: float) -> str:
    when = NOW - _dt.timedelta(minutes=minutes_ago)
    return when.strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _row(item_id: str, sku: str, minutes_ago: float) -> str:
    return (f"<Item><ItemID>{item_id}</ItemID><SKU>{sku}</SKU>"
            "<ListingType>Chinese</ListingType>"
            f"<ListingDetails><StartTime>{_at(minutes_ago)}</StartTime>"
            "</ListingDetails></Item>")


class _Selling:
    """GetMyeBaySelling's active list, one list of rows per page."""

    def __init__(self, pages: list[list[str]], total: int | None = None):
        self.pages = pages
        self.total = total if total is not None else max(1, len(pages))
        self.bodies: list[str] = []

    def __call__(self, call, token, body, *a, **k):
        assert call == "GetMyeBaySelling", call
        self.bodies.append(body)
        page = int(re.search(r"<PageNumber>(\d+)</PageNumber>", body).group(1))
        rows = "".join(self.pages[page - 1]) if page <= len(self.pages) else ""
        return ET.fromstring(
            f"<GetMyeBaySellingResponse {_NS}><Ack>Success</Ack><ActiveList>"
            f"<ItemArray>{rows}</ItemArray><PaginationResult>"
            f"<TotalNumberOfPages>{self.total}</TotalNumberOfPages>"
            "</PaginationResult></ActiveList></GetMyeBaySellingResponse>")


@pytest.fixture()
def selling(monkeypatch):
    def install(pages, total=None):
        fake = _Selling(pages, total)
        monkeypatch.setattr(ebay_trading, "_call", fake)
        return fake
    return install


def _since(minutes_ago: float) -> _dt.datetime:
    return NOW - _dt.timedelta(minutes=minutes_ago)


def _auction() -> Listing:
    return Listing(title="A lamp", price=25.0, quantity=1,
                   listing_format="AUCTION", auction_start_price=1.0,
                   condition="USED_EXCELLENT", category_id="112581",
                   package_weight_lb=1.0)


def _fixed_price() -> Listing:
    return Listing(title="A lamp", price=25.0, quantity=1,
                   listing_format="FIXED_PRICE", condition="USED_EXCELLENT",
                   category_id="112581", package_weight_lb=1.0)


# ------------------------------------------------------------ the create

def test_an_auction_create_carries_the_sku_as_a_label():
    """The SKU is what the lookup finds it by; the tracking method stays
    off, since eBay documents it for the fixed-price calls only."""
    call, body = ebay_trading.build_add_item(
        _auction(), ["https://example.test/1.jpg"], {}, "97201",
        idempotency_key=KEY)
    assert call == "AddItem"
    assert f"<SKU>{KEY}</SKU>" in body
    assert "<InventoryTrackingMethod>" not in body
    assert "<UUID>" in body


# ------------------------------------------------------------ the lookup

def test_it_reads_the_active_list_newest_first_in_small_pages(selling):
    fake = selling([[_row("110000000001", KEY, 1)]])

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(2)) == (
        "found", "110000000001")
    body = fake.bodies[0]
    assert "<ActiveList>" in body
    assert "<Sort>StartTimeDescending</Sort>" in body
    assert "<EntriesPerPage>25</EntriesPerPage>" in body


def test_it_is_found_on_a_later_page(selling):
    newer = [_row(f"1100000001{i:02d}", f"qf-other-{i}", 1) for i in range(25)]
    fake = selling([newer, [_row("110000000777", KEY, 3)]])

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(5)) == (
        "found", "110000000777")
    assert len(fake.bodies) == 2


def test_absent_once_the_walk_passes_the_moment_the_create_went_out(selling):
    """Everything below the first listing older than the create (less the
    clock slack) started earlier still: no need to read further pages."""
    fake = selling([[_row("110000000001", "qf-other", 2),
                     _row("110000000002", "qf-older", 60)],
                    [_row("110000000003", KEY, 120)]], total=2)

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(10)) == ("absent",)
    assert len(fake.bodies) == 1


def test_the_rest_of_the_page_is_still_read_past_that_moment(selling):
    """A row carrying the key further down the page is eBay's listing for
    it, older or not: found, so nothing is sent to make a second."""
    selling([[_row("110000000001", "qf-other", 2),
              _row("110000000002", "qf-older", 60),
              _row("110000000777", KEY, 61)]])

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(10)) == (
        "found", "110000000777")


def test_a_listing_a_little_older_than_our_clock_is_still_read(selling):
    """eBay's clock and ours differ: a listing five minutes "before" the
    create is inside the slack, so the walk goes on to the next page."""
    fake = selling([[_row("110000000001", "qf-other", 15)],
                    [_row("110000000777", KEY, 16)]], total=2)

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(10)) == (
        "found", "110000000777")
    assert len(fake.bodies) == 2


def test_absent_when_the_whole_active_list_was_read(selling):
    selling([[_row("110000000001", "qf-other", 1)]])

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(30)) == ("absent",)


def test_absent_when_ebay_answers_with_no_active_list(monkeypatch):
    """A seller with no active listings at all: eBay answers, and the
    auction is not among them."""
    monkeypatch.setattr(ebay_trading, "_call", lambda *a, **k: ET.fromstring(
        f"<GetMyeBaySellingResponse {_NS}><Ack>Success</Ack>"
        "</GetMyeBaySellingResponse>"))

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(30)) == ("absent",)


def test_a_list_out_of_order_cannot_say_absent(selling):
    """"Absent" rests on newest first; a list that isn't could hold the
    listing below the row where the walk would stop."""
    selling([[_row("110000000001", "qf-other", 60),
              _row("110000000002", "qf-newer", 1)]])

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(10))[0] == "error"


def test_more_new_listings_than_it_reads_is_cant_tell(selling):
    page = [_row(f"1100000002{i:02d}", f"qf-busy-{i}", 1) for i in range(25)]
    fake = selling([page] * 20, total=20)

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(10))[0] == "error"
    assert len(fake.bodies) == ebay_trading._RECENT_MAX_PAGES


def test_with_no_moment_to_stop_at_it_never_says_absent(selling):
    selling([[_row("110000000001", "qf-other", 1)]])

    assert ebay_trading.find_recent_by_sku("tok", KEY, None)[0] == "error"


def test_ebay_unreachable_is_cant_tell(monkeypatch):
    def _down(*a, **k):
        raise ebay_trading.Unreachable("We couldn't reach eBay.")
    monkeypatch.setattr(ebay_trading, "_call", _down)

    assert ebay_trading.find_recent_by_sku("tok", KEY, _since(10))[0] == "error"


def test_no_key_is_cant_tell():
    assert ebay_trading.find_recent_by_sku("tok", "", _since(10))[0] == "error"


# ----------------------------------------------------- which lookup asks

def test_an_auction_is_looked_for_in_the_active_list(selling):
    fake = selling([[_row("110000000777", KEY, 1)]])

    assert ebay_trading.find_created("tok", _auction(), KEY, _since(5)) == (
        "found", "110000000777")
    assert ebay_trading.item_id_for_created(
        "tok", _auction(), KEY, _since(5)) == "110000000777"
    assert len(fake.bodies) == 2


def test_fixed_price_is_still_looked_up_by_getitem(monkeypatch):
    calls = []

    def _fake(call, token, body, *a, **k):
        calls.append(call)
        return ET.fromstring(f"<GetItemResponse {_NS}><Ack>Success</Ack><Item>"
                             "<ItemID>110000000001</ItemID></Item>"
                             "</GetItemResponse>")
    monkeypatch.setattr(ebay_trading, "_call", _fake)

    assert ebay_trading.find_created("tok", _fixed_price(), KEY, _since(5)) == (
        "found", "110000000001")
    assert calls == ["GetItem"]
