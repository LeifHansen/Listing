/* What a price check found, in words a seller standing in a shop can act on.
 *
 * /api/price-suggestions answers with one or two measurements of the eBay
 * market (backend/services/pricing.suggest): what comparable items SOLD for,
 * when the app has eBay's Marketplace Insights access, and what comparable
 * items are listed for right now. Those are different claims. A sold price
 * is evidence of what a buyer paid; an asking price is what another seller
 * hopes to get, and a shelf of unsold $40 listings is not proof that this
 * one is worth $40. Most installs only have the asking side, and Shop Mode
 * used to say so with a parenthesis at the end of a 12px line, under a
 * screen that promised "what it typically sells for".
 *
 * So every number this module hands out says which kind it is, how many
 * items it was measured over and (for sales) over what period, and how far
 * to trust it, in words:
 *
 *   - A headline ("Suggested list price") only from SALES, and only when
 *     there are at least four. Under four, pricing.py's range is simply the
 *     cheapest to the dearest of a handful, and a single confident number
 *     from two sales is the invented precision the audit (DA-05) asked to
 *     stop. From asking prices there is no headline at all: a charm-priced
 *     median of what other sellers hope to get, in large type above the
 *     range, read as what the item is worth -- which is the mistake the
 *     screen used to invite. The range and its words say what is known.
 *   - The range rounded to whole units from $10 up. "$12.5" is a raw float,
 *     and "$12.47" implies a precision a quartile of a dozen listings does
 *     not have. Under $10 cents still matter, so they stay.
 *   - Asking prices always carry the sentence that says what they are not.
 *
 * Pure: no React, no requests. ShopMode renders what this returns, and the
 * trip list (lib/scanSession) stores the trimmed answer it reads from, so a
 * scan reopened after a reload says exactly what it said the first time. */
import { priceView } from "@/lib/priceLookup";
import { formatMoney } from "@/lib/utils";

// eBay's Marketplace Insights reports sales from the last 90 days. The answer
// does not say so itself yet (a backend hand-off asks for `period_days` on
// the sold source); when it does, that number wins over this one.
export const SOLD_PERIOD_DAYS = 90;
// Fewer comparables than this and pricing.py's range is min..max, not the
// middle half: no headline, and the confidence says "thin".
export const FIRM_COUNT = 4;
// pricing.DEEP_MARKET: where the backend itself starts to trust a market.
export const DEEP_COUNT = 12;
// Shown under the estimate; the rest are one tap away on eBay.
export const SAMPLE_LIMIT = 3;

const formats = new Map();

function formatter(currency, digits) {
  const key = `${currency}:${digits}`;
  let fmt = formats.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat("en-US", {
      style: "currency", currency,
      minimumFractionDigits: digits, maximumFractionDigits: digits,
    });
    formats.set(key, fmt);
  }
  return fmt;
}

function number(n) {
  if (n == null || n === "") return null;
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}

/** An exact amount: whole units when it is whole, otherwise two decimals
 *  ($30, $12.50), never the raw "$12.5" a float prints as. */
export function exactMoney(n, currency = "USD") {
  const v = number(n);
  if (v == null) return null;
  try {
    return formatter(currency, Number.isInteger(v) ? 0 : 2).format(v);
  } catch (e) {
    return formatMoney(v, "USD");
  }
}

/** A measured amount, rounded to what the measurement supports: whole units
 *  from 10 up, cents below. */
export function roughMoney(n, currency = "USD") {
  const v = number(n);
  if (v == null) return null;
  if (Math.abs(v) < 10) return exactMoney(v, currency);
  try {
    return formatter(currency, 0).format(Math.round(v));
  } catch (e) {
    return formatMoney(Math.round(v), "USD");
  }
}

function moneyRange(low, high, currency) {
  const a = roughMoney(low, currency);
  const b = roughMoney(high, currency);
  if (a == null || b == null) return a ?? b;
  return a === b ? a : `${a}–${b}`;
}

function counted(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/* One measurement of the market, whichever shape it came in: a full source
 * from `sources`, or the suggestion alone (an older server, or a trimmed
 * copy that lost its sources). */
function measurement(src, fallback) {
  const from = src || fallback;
  if (!from) return null;
  const count = Math.max(0, Math.trunc(number(from.count) ?? 0));
  if (!count) return null;
  const sold = src ? src.source === "sold_comps" || src.sold_data === true
    : from.sold_data === true;
  const label = String(src?.label || from.basis || "");
  return {
    sold,
    count,
    low: number(from.low),
    high: number(from.high),
    // A barcode match is the same product, not items that read like it, and
    // the seller should know which of the two the number is about.
    exact: /barcode/i.test(label),
    periodDays: sold ? (number(src?.period_days) || SOLD_PERIOD_DAYS) : null,
    sample: Array.isArray(src?.sample) ? src.sample : [],
    searchUrl: typeof src?.search_url === "string" ? src.search_url : "",
  };
}

function rangeWords(m, currency) {
  const span = moneyRange(m.low, m.high, currency);
  if (m.count === 1) {
    return m.sold ? `Sold once, for ${span}` : `One listing, at ${span}`;
  }
  if (m.count < FIRM_COUNT) return m.sold ? `Sold for ${span}` : `Listed at ${span}`;
  // Quartiles from four up: the middle half of the market, which is what
  // "typically" means here.
  return m.sold ? `Typically sold for ${span}` : `Typically listed at ${span}`;
}

function basisWords(m) {
  const what = m.exact ? " of this exact product (barcode match)" : "";
  if (m.sold) {
    return `${counted(m.count, "sale", "sales")}${what} in the last ${m.periodDays} days`;
  }
  return `${counted(m.count, "listing", "listings")}${what} for sale now`;
}

function confidenceOf(m) {
  if (m.sold) {
    if (m.count >= DEEP_COUNT) {
      return { level: "good", words: "Plenty of recent sales to go on." };
    }
    if (m.count >= FIRM_COUNT) {
      return { level: "some",
               words: "A handful of sales: look at them before you rely on it." };
    }
    return { level: "thin",
             words: `Only ${counted(m.count, "sale", "sales")}: a rough guide, not a price.` };
  }
  // Asking prices are never better than "some": however many there are, they
  // measure hope, not a sale.
  if (m.count >= FIRM_COUNT) {
    return { level: "some",
             words: "These are asking prices: what sellers hope to get, not proof of what it sells for." };
  }
  return { level: "thin",
           words: `Only ${counted(m.count, "listing", "listings")} to compare, and asking prices at that: a rough guide, not a price.` };
}

const MESSAGES = {
  unchecked: priceView({ checked: false }).message,
  none: "Nothing comparable is listed or has sold on eBay, so there's no price "
        + "to go on. It may be rare, or the name we read may be off.",
  unavailable: "Price checks aren't available right now, so there's no "
               + "estimate for this one.",
};

const SHORT = {
  none: "No comparable sales",
  unchecked: "Price not checked",
  unavailable: "No price check",
};

/**
 * Describe a price answer.
 *
 * `answer`     the /api/price-suggestions body (or trimAnswer's copy of it),
 *              or null when there is none.
 * `looked`     false when no lookup was made at all (price checks are not
 *              set up on this server).
 * `failed`     true when the lookup itself never answered.
 * `currency`   the listing's currency (Listing.currency, USD by default).
 */
export function describeEstimate({ answer, looked = true, failed = false,
                                   currency = "USD" } = {}) {
  const cur = currency || "USD";
  const base = {
    kind: "none", chip: null, headline: null, headlineValue: null,
    range: null, basis: null, confidence: null, also: null, samples: [],
    link: null, message: null, short: null,
  };
  if (!looked) {
    return { ...base, kind: "unavailable", message: MESSAGES.unavailable,
             short: SHORT.unavailable };
  }
  if (failed || !answer || answer.checked === false) {
    // A lookup that never landed is not a market with nothing in it
    // (lib/priceLookup): the one exception is an answer that got as far as a
    // suggestion before a source failed, which is still a measurement.
    if (!answer?.suggestion) {
      return { ...base, kind: "unchecked", message: MESSAGES.unchecked,
               short: SHORT.unchecked };
    }
  }
  const sources = Array.isArray(answer.sources) ? answer.sources : [];
  const suggestion = answer.suggestion || null;
  const primary = measurement(sources[0], suggestion);
  if (!primary) {
    return { ...base, kind: "none", message: MESSAGES.none, short: SHORT.none };
  }
  const kind = primary.sold ? "sold" : "asking";
  const firm = primary.count >= FIRM_COUNT;
  const headlineValue = firm && primary.sold ? number(suggestion?.price) : null;
  const span = moneyRange(primary.low, primary.high, cur);
  // When there are sales AND live listings, the listings are worth a line of
  // their own: they are the competition the seller would be listing into.
  const active = primary.sold
    ? measurement(sources.find((s) => s && s.source === "active_comps"), null)
    : null;
  return {
    ...base,
    kind,
    chip: primary.sold ? "Sold prices" : "Asking prices, not sold yet",
    headline: headlineValue != null ? exactMoney(headlineValue, cur) : null,
    headlineValue,
    range: rangeWords(primary, cur),
    basis: basisWords(primary),
    exact: primary.exact,
    confidence: confidenceOf(primary),
    also: active
      ? `Listed now at ${moneyRange(active.low, active.high, cur)} (${counted(active.count, "listing", "listings")})`
      : null,
    samples: primary.sample.slice(0, SAMPLE_LIMIT).map((s) => ({
      title: String(s?.title || "").slice(0, 140),
      price: exactMoney(s?.price, cur),
      condition: String(s?.condition || ""),
      url: typeof s?.url === "string" ? s.url : "",
    })),
    link: primary.searchUrl
      ? { url: primary.searchUrl,
          label: primary.sold ? "See these sales on eBay" : "See these listings on eBay" }
      : null,
    short: `${primary.sold ? "Sold" : "Asking"} ${span}`,
  };
}

/**
 * What buying it at `paid` would leave, against the suggested list price.
 * Never a profit: eBay's fees and the postage are not known here, and the
 * repo has no fee model to pretend with, so the sentence says what it leaves
 * out. Null when there is no headline to measure against.
 */
export function profitNote({ listPrice, paid, currency = "USD" } = {}) {
  const lp = number(listPrice);
  const cost = number(paid);
  if (lp == null || cost == null || cost < 0) return null;
  const at = exactMoney(lp, currency);
  if (cost >= lp) {
    return `Listing at ${at} would leave nothing over what you paid, before eBay fees and shipping.`;
  }
  return `Listing at ${at} leaves about ${roughMoney(lp - cost, currency)} over what you paid, before eBay fees and shipping.`;
}

/** The part of a price answer worth keeping on the device with a scan: the
 *  measurements and up to three examples, not the whole response. */
export function trimAnswer(answer) {
  if (!answer || typeof answer !== "object") return null;
  const keep = (s) => s && typeof s === "object" && ({
    source: s.source,
    label: typeof s.label === "string" ? s.label.slice(0, 120) : "",
    sold_data: s.sold_data === true,
    low: number(s.low),
    high: number(s.high),
    estimate: number(s.estimate),
    count: number(s.count),
    period_days: number(s.period_days),
    sample: (Array.isArray(s.sample) ? s.sample : []).slice(0, SAMPLE_LIMIT).map((x) => ({
      title: String(x?.title || "").slice(0, 140),
      price: number(x?.price),
      condition: String(x?.condition || "").slice(0, 40),
      url: typeof x?.url === "string" ? x.url.slice(0, 400) : "",
    })),
    search_url: typeof s.search_url === "string" ? s.search_url.slice(0, 400) : "",
  });
  const s = answer.suggestion;
  return {
    checked: answer.checked !== false,
    gtin: typeof answer.gtin === "string" ? answer.gtin : "",
    suggestion: s && typeof s === "object" ? {
      price: number(s.price), low: number(s.low), high: number(s.high),
      count: number(s.count), sold_data: s.sold_data === true,
      basis: typeof s.basis === "string" ? s.basis.slice(0, 160) : "",
    } : null,
    sources: (Array.isArray(answer.sources) ? answer.sources : []).slice(0, 2)
      .map(keep).filter(Boolean),
  };
}
