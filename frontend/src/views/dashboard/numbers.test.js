/* Home's amounts say in words what they are.
 *
 * A bare "$45.00" under "Sold" could be what the buyer paid, what the
 * listing asked, or a guess built from asking prices, and Home printed all
 * three the same way. These are the lines Home builds from the store, and
 * each one says which it is: "Sold for", "Listed at ... sale price not in
 * yet", "listed", "at asking price". Only dated sales are "recent", because
 * recent is a claim about when.
 */
import { describe, expect, it } from "vitest";
import { liveSub, recentSales, soldSub, storeNumbers } from "./numbers";

const sold = (id, listing) => ({ id, status: "sold", listing: { currency: "GBP", ...listing } });

describe("recent sales", () => {
  it("says what the buyer paid when eBay reported it", () => {
    const [row] = recentSales([
      sold("s1", { title: "Pyrex bowl", price: 50, sold_price: 45, sold_at: "2026-12-19T10:00:00Z" }),
    ]);
    expect(row.words).toBe("Sold for £45.00");
  });

  it("calls an asking price an asking price until the sale price is in", () => {
    const [row] = recentSales([
      sold("s1", { title: "Pyrex bowl", price: 50, sold_at: "2026-12-19T10:00:00Z" }),
    ]);
    expect(row.words).toBe("Listed at £50.00 — sale price not in yet");
  });

  it("lists the newest first, and leaves out a sale with no date", () => {
    const rows = recentSales([
      sold("old", { title: "Old", price: 5, sold_price: 5, sold_at: "2026-12-01T10:00:00Z" }),
      sold("undated", { title: "Undated", price: 9, sold_price: 9 }),
      sold("new", { title: "New", price: 7, sold_price: 7, sold_at: "2026-12-18T10:00:00Z" }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["new", "old"]);
  });

  it("stops at three", () => {
    const items = [1, 2, 3, 4, 5].map((n) => sold(`s${n}`, {
      title: `Item ${n}`, price: n, sold_price: n, sold_at: `2026-12-1${n}T10:00:00Z`,
    }));
    expect(recentSales(items)).toHaveLength(3);
  });
});

describe("the live tile's line", () => {
  it("names the listed total as listed", () => {
    expect(liveSub({ revenue: 30, liveMoney: { currency: "GBP" }, watcherTotal: 2 }))
      .toBe("£30.00 listed · 2 watchers");
  });

  it("does not sum across currencies into one figure", () => {
    expect(liveSub({ revenue: 75, liveMoney: { currency: null }, watcherTotal: 0 }))
      .toBe("everything currently live");
  });
});

describe("the sold tile's line", () => {
  it("says how many of the sales are counted at their asking price", () => {
    const line = soldSub({ count: 3, approx: 2, profit: null, currency: "GBP",
                           mixedCurrency: false, range: { long: "last 7 days" } }, 0);
    expect(line).toBe("3 sales · 2 at asking price");
  });
});

describe("the store's numbers", () => {
  it("counts a buyer waiting only where an offer or a bid is", () => {
    const items = [
      { id: "a", status: "published", listing: { price: 10 } },
      { id: "b", status: "published", listing: { price: 10 } },
      { id: "c", status: "published", listing: { price: 10 } },
    ];
    const metrics = { a: { offers: 2 }, b: { bids: 1 }, c: { watchers: 9 } };
    const n = storeNumbers(items, metrics, "week");
    expect(n.waiting.map((i) => i.id)).toEqual(["a", "b"]);
    expect(n.offers).toBe(2);
    expect(n.bidListings).toBe(1);
  });
});
