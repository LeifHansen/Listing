/* What Shop Mode says a find is worth.
 *
 * The seller reads this standing in a shop and then spends their own money,
 * so the words matter as much as the number. Before this module the screen
 * showed "≈ $24.99" over "typical $12.5–$42 · 37 comps · Live asking prices
 * on eBay (asking, not sold)": a confident headline from whatever data there
 * was, a raw float, jargon, and the one fact that changes the decision (these
 * are asking prices, not sales) in a parenthesis at the end. These tests hold
 * the rules that replaced it: every price says whether it is a sale or an
 * asking price, how many and over what period; no headline from thin data;
 * no precision the measurement does not have; and a lookup that failed is
 * never shown as a market with nothing in it. */
import { describe, expect, it } from "vitest";
import {
  describeEstimate, exactMoney, profitNote, roughMoney, trimAnswer,
} from "@/lib/shopEstimate";

const sold = (over = {}) => ({
  source: "sold_comps", label: "What comparable items actually sold for",
  sold_data: true, estimate: 25, low: 12.5, high: 41.6, count: 37,
  sample: [
    { title: "Pyrex bowl 403", price: 30, condition: "Used", url: "https://www.ebay.com/itm/1" },
    { title: "Pyrex bowl 404", price: 22.5, condition: "Used", url: "https://www.ebay.com/itm/2" },
    { title: "Pyrex bowl 401", price: 18, condition: "Used", url: "https://www.ebay.com/itm/3" },
    { title: "Pyrex bowl 402", price: 41, condition: "Used", url: "https://www.ebay.com/itm/4" },
  ],
  search_url: "https://www.ebay.com/sch/i.html?_nkw=pyrex&LH_Sold=1&LH_Complete=1",
  ...over,
});

const asking = (over = {}) => ({
  source: "active_comps", label: "Live asking prices on eBay",
  sold_data: false, estimate: 30, low: 15, high: 50, count: 20,
  sample: [{ title: "Pyrex bowl", price: 35, condition: "Used", url: "https://www.ebay.com/itm/9" }],
  search_url: "https://www.ebay.com/sch/i.html?_nkw=pyrex&LH_BIN=1",
  ...over,
});

const answerFrom = (sources, price = 24.99) => ({
  checked: true, gtin: "", sources,
  suggestion: {
    price, low: sources[0].low, high: sources[0].high, count: sources[0].count,
    sold_data: sources[0].sold_data, basis: sources[0].label,
  },
});

describe("sold prices", () => {
  it("say they are sales, how many, and over what period", () => {
    const e = describeEstimate({ answer: answerFrom([sold()]) });
    expect(e.kind).toBe("sold");
    expect(e.chip).toBe("Sold prices");
    expect(e.range).toBe("Typically sold for $13–$42");
    expect(e.basis).toBe("37 sales in the last 90 days");
    expect(e.confidence.level).toBe("good");
    expect(e.headline).toBe("$24.99");
  });

  it("take the period from the answer when the server sends one", () => {
    const e = describeEstimate({ answer: answerFrom([sold({ period_days: 30 })]) });
    expect(e.basis).toBe("37 sales in the last 30 days");
  });

  it("name a barcode match as this exact product", () => {
    const e = describeEstimate({ answer: answerFrom([sold({
      label: "What this exact product actually sold for (barcode match)" })]) });
    expect(e.basis).toBe("37 sales of this exact product (barcode match) in the last 90 days");
  });

  it("put the live listings beside the sales when both were measured", () => {
    const e = describeEstimate({ answer: answerFrom([sold(), asking()]) });
    expect(e.also).toBe("Listed now at $15–$50 (20 listings)");
  });

  it("offer three of the sales and the search that finds the rest", () => {
    const e = describeEstimate({ answer: answerFrom([sold()]) });
    expect(e.samples).toHaveLength(3);
    expect(e.samples[1]).toMatchObject({ title: "Pyrex bowl 404", price: "$22.50" });
    expect(e.link).toEqual({ url: sold().search_url, label: "See these sales on eBay" });
  });
});

describe("asking prices", () => {
  it("say plainly that nothing here has sold", () => {
    const e = describeEstimate({ answer: answerFrom([asking()]) });
    expect(e.kind).toBe("asking");
    expect(e.chip).toBe("Asking prices, not sold yet");
    expect(e.range).toBe("Typically listed at $15–$50");
    expect(e.basis).toBe("20 listings for sale now");
    expect(e.confidence.words).toContain("not proof of what it sells for");
    expect(e.link.label).toBe("See these listings on eBay");
    expect(e.short).toBe("Asking $15–$50");
  });

  it("get no headline number, however many there are", () => {
    // A suggested price in large type above "Typically listed at" read as
    // what the item is worth; from asking prices it is not.
    const e = describeEstimate({ answer: answerFrom([asking({ count: 200 })], 29.99) });
    expect(e.headline).toBeNull();
    expect(e.headlineValue).toBeNull();
  });

  it("are never rated better than some evidence, however many there are", () => {
    const e = describeEstimate({ answer: answerFrom([asking({ count: 200 })]) });
    expect(e.confidence.level).toBe("some");
  });
});

describe("thin data", () => {
  it("gets no headline number and says how little there is", () => {
    const e = describeEstimate({ answer: answerFrom([sold({ count: 2, low: 10, high: 45 })]) });
    expect(e.headline).toBeNull();
    expect(e.headlineValue).toBeNull();
    expect(e.range).toBe("Sold for $10–$45");
    expect(e.basis).toBe("2 sales in the last 90 days");
    expect(e.confidence).toEqual({ level: "thin", words: "Only 2 sales: a rough guide, not a price." });
  });

  it("reads a single sale as one sale, not a range", () => {
    const e = describeEstimate({ answer: answerFrom([sold({ count: 1, low: 30, high: 30 })]) });
    expect(e.range).toBe("Sold once, for $30");
    expect(e.basis).toBe("1 sale in the last 90 days");
  });

  it("a handful of asking prices is a rough guide twice over", () => {
    const e = describeEstimate({ answer: answerFrom([asking({ count: 3, low: 8.5, high: 12 })]) });
    expect(e.range).toBe("Listed at $8.50–$12");
    expect(e.confidence.words).toBe(
      "Only 3 listings to compare, and asking prices at that: a rough guide, not a price.");
  });
});

describe("no estimate", () => {
  it("a lookup that never answered is not an empty market", () => {
    for (const e of [describeEstimate({ answer: null, failed: true }),
                     describeEstimate({ answer: { checked: false, suggestion: null, sources: [] } })]) {
      expect(e.kind).toBe("unchecked");
      expect(e.message).toContain("this doesn’t mean there’s nothing comparable");
      expect(e.headline).toBeNull();
    }
  });

  it("a market that answered with nothing says so, and says it may be the name", () => {
    const e = describeEstimate({ answer: { checked: true, suggestion: null, sources: [] } });
    expect(e.kind).toBe("none");
    expect(e.message).toContain("Nothing comparable is listed or has sold on eBay");
  });

  it("a server with no price checks says it did not look", () => {
    const e = describeEstimate({ answer: null, looked: false });
    expect(e.kind).toBe("unavailable");
    expect(e.message).toContain("Price checks aren't available right now");
  });

  it("an answer that only carries the suggestion is still read", () => {
    const e = describeEstimate({ answer: { checked: true, suggestion: {
      price: 42, low: 30, high: 55, count: 12, basis: "sold comps", sold_data: true } } });
    expect(e.kind).toBe("sold");
    expect(e.range).toBe("Typically sold for $30–$55");
    expect(e.headline).toBe("$42");
  });
});

describe("money", () => {
  it("is rounded to whole units from ten up, and keeps cents below", () => {
    expect(roughMoney(12.5)).toBe("$13");
    expect(roughMoney(41.6)).toBe("$42");
    expect(roughMoney(4.5)).toBe("$4.50");
    expect(roughMoney(4)).toBe("$4");
    expect(exactMoney(24.99)).toBe("$24.99");
    expect(exactMoney(12.5)).toBe("$12.50");
  });

  it("is written in the listing's own currency", () => {
    const e = describeEstimate({ answer: answerFrom([sold()], 19.99), currency: "GBP" });
    expect(e.range).toBe("Typically sold for £13–£42");
    expect(e.headline).toBe("£19.99");
  });
});

describe("what buying it would leave", () => {
  it("is never called a profit, and says what it leaves out", () => {
    expect(profitNote({ listPrice: 24.99, paid: 8 })).toBe(
      "Listing at $24.99 leaves about $17 over what you paid, before eBay fees and shipping.");
    expect(profitNote({ listPrice: 24.99, paid: 30 })).toContain("would leave nothing");
  });

  it("is not worked out without a headline or a price paid", () => {
    expect(profitNote({ listPrice: null, paid: 8 })).toBeNull();
    expect(profitNote({ listPrice: 24.99, paid: null })).toBeNull();
    expect(profitNote({ listPrice: 24.99, paid: "" })).toBeNull();
  });
});

describe("the copy kept on the device", () => {
  it("holds the measurements and three examples, and reads back the same", () => {
    const answer = answerFrom([sold(), asking()]);
    const kept = trimAnswer(answer);
    expect(kept.sources).toHaveLength(2);
    expect(kept.sources[0].sample).toHaveLength(3);
    expect(describeEstimate({ answer: kept })).toEqual(describeEstimate({ answer }));
  });
});
