/* What a live card says about the listing on it.
 *
 * Reported from the dashboard as "missing a lot of info on these cards": a
 * photo, a title, a heart with a 0 beside it and a price, with most of the
 * card blank in between.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cardFacts } from "./cardFacts.js";

const NOW = Date.parse("2026-06-15T12:00:00Z");
beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

const spec = (name, value) => ({ name, value });
const live = (listing, over = {}) => ({ id: "a1", status: "live", listing, ...over });
/* The rows as { label: value }, which is how a seller reads them. */
const read = (item) => Object.fromEntries(
  cardFacts(item).map((r) => [r.label, r.value]));

describe("the facts on a listing card", () => {
  it("says what a Beanie Baby's tags say", () => {
    const rows = cardFacts(live({
      title: "Princess Beanie Baby Ty 4300 5th Gen Hang Tag 6th Gen Tush Tag 1997",
      brand: "Ty",
      category_suggestion: "Toys & Hobbies:Beanbag Plush:Ty:Beanie Babies-Retired",
      condition: "USED_EXCELLENT", quantity: 1, listing_format: "FIXED_PRICE",
      ebay_start_time: "2026-06-03T12:00:00Z",
      item_specifics: [
        spec("Brand", "Ty"), spec("Character", "Princess"), spec("Color", "Purple"),
        spec("Style Number", "4300"), spec("Hang Tag Generation", "5th Generation"),
        spec("Tush Tag Generation", "6th Generation"), spec("Release Year", "1997"),
      ],
    }));
    expect(rows.map((r) => [r.label, r.value])).toEqual([
      ["Category", "Beanie Babies-Retired"],
      ["Condition", "Used Excellent"],
      ["Style no.", "4300"],
      ["Hang tag", "5th Generation"],
      ["Tush tag", "6th Generation"],
      ["Released", "1997"],
      ["Brand", "Ty"],
      ["Sells as", "Buy It Now"],
      ["Quantity", "1 available"],
      ["Listed", "Jun 3 · 12d ago"],
    ]);
    // The row shows the last step; the whole path is one hover away.
    expect(rows[0].title).toBe("Toys & Hobbies:Beanbag Plush:Ty:Beanie Babies-Retired");
  });

  it("leaves out what nobody recorded", () => {
    const rows = cardFacts(live({
      title: "A jacket",
      item_specifics: [spec("Size", "Does not apply"), spec("Color", ""),
                       spec("Material", "N/A"), spec("", "stray")],
    }));
    expect(rows.map((r) => r.label)).toEqual(["Sells as"]);
    expect(cardFacts({ id: "x", status: "live" }).map((r) => r.label))
      .toEqual(["Sells as"]);
  });

  it("fills a card for a thing it has no list for", () => {
    const rows = read(live({ item_specifics: [
      spec("UPC", "820650850745"), spec("Game", "Pokémon TCG"),
      spec("Set", "Lost Origin"), spec("Rarity", "Rare Holo"),
    ] }));
    expect(rows).toMatchObject(
      { Game: "Pokémon TCG", Set: "Lost Origin", Rarity: "Rare Holo" });
    expect(rows).not.toHaveProperty("UPC");
  });

  it("stops at five of the item's own facts", () => {
    const rows = cardFacts(live({ brand: "Levi's", item_specifics: [
      spec("Waist Size", "32"), spec("Inseam", "30"), spec("Color", "Blue"),
      spec("Color", "White"), spec("Size", "32x30"), spec("Material", "Denim"),
      spec("Fit", "Straight"),
    ] }));
    // The known ones first, then the rest in the seller's order, and a value
    // eBay sent as two rows is one row here.
    expect(rows.slice(0, 5).map((r) => [r.label, r.value])).toEqual([
      ["Brand", "Levi's"], ["Size", "32x30"], ["Color", "Blue, White"],
      ["Material", "Denim"], ["Waist Size", "32"],
    ]);
    expect(rows[5].label).toBe("Sells as");
  });

  it("counts what is left and what has gone", () => {
    expect(read(live({ quantity: 3, sold_quantity: 2 })).Quantity)
      .toBe("3 available · 2 sold");
    // Zero is a real state on eBay, and not the same as not knowing.
    expect(read(live({ quantity: 0 })).Quantity).toBe("Out of stock");
    expect(read(live({ quantity: null }))).not.toHaveProperty("Quantity");
    expect(read(live({ quantity: 1, has_variations: true })).Quantity)
      .toBe("Several variations");
  });

  it("does not say again what the auction chip already says", () => {
    const auction = read(live({ listing_format: "AUCTION", quantity: 1,
                                auction_start_price: 0.99 }));
    expect(auction).not.toHaveProperty("Sells as");
    expect(auction).not.toHaveProperty("Quantity");
    // With a Buy It Now the price shown is that one, so the bid is news.
    expect(read(live({ listing_format: "AUCTION_BIN", price: 30,
                       auction_start_price: 9.99, currency: "USD" })))
      .toEqual({ "Opening bid": "$9.99" });
  });

  it("only gives a listed date to something that was listed", () => {
    const made = { created_at: "2026-06-10T12:00:00Z" };
    expect(read(live({}, made)).Listed).toBe("Jun 10 · 5d ago");
    expect(read(live({}, { created_at: "2026-06-15T09:00:00Z" })).Listed).toBe("Jun 15");
    expect(read({ id: "f1", status: "unlisted", listing: {}, ...made }))
      .not.toHaveProperty("Listed");
    expect(read(live({}))).not.toHaveProperty("Listed");
  });
});
