import { charmPrice } from "@/lib/charmPrice";

/* The review step's prices: the one number a line goes out at unless the
 * seller types another, and what counts as a typed price. Split out of
 * AiNotesStep.jsx with the line's price box (PriceBox.jsx); AiNotesStep still
 * exports googlePrice and parseTypedPrice for its callers and tests. */

// A price the way a seller says it: "$54.99", "$1,200", "" for none.
export function dollars(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  return Number.isInteger(n)
    ? `$${n.toLocaleString("en-US")}`
    : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// The highest of these figures in Google's answer, or 0.
function topOf(entry, keys) {
  return keys
    .map((k) => Number(entry[k]))
    .filter((n) => Number.isFinite(n) && n > 0)
    .reduce((a, b) => Math.max(a, b), 0);
}

// The one price an item is held up to, as { price, ifNew }, on a .99. Not a
// range and not a new/used pair — the seller approves a number, and the draft
// never goes out under it: the server holds the price up to the same number
// (google_lookup.top_price, main._price_from_google), and only the market can
// take it higher.
//
// The card is shown before the draft is graded, so it cannot know the
// condition; it shows what a USED item is held to — the top of the used range
// — because that is what most of these items are, and a new one is held to
// no less (the top of everything Google said). When Google gave only a new
// price, that is the number, marked `ifNew`: a used item is never priced off
// what it costs in a shop, so used, the eBay comps have the say. null when
// Google gave no price at all.
export function googlePrice(entry) {
  if (entry?.status !== "done") return null;
  const used = topOf(entry, ["used_low", "used_high"]);
  if (used > 0) return { price: charmPrice(used), ifNew: false };
  const fresh = topOf(entry, ["new_low", "new_high"]);
  return fresh > 0 ? { price: charmPrice(fresh), ifNew: true } : null;
}

export const NO_PRICE = "No price found — priced from similar eBay listings.";
export const IF_NEW = "Only a new price was found. If it's used, it's priced from "
  + "similar eBay listings.";

// The most a price typed on a line may be: mirrors main._SELLER_PRICE_MAX, a
// guard against a slip of the keyboard rather than a view of what anything is
// worth.
const MAX_TYPED_PRICE = 1_000_000;

// What the seller typed in a line's price box, as a number. undefined when the
// line is left to its automatic price (never touched, or emptied back to it);
// NaN when what is there is not a price, which holds up Approve and Continue
// rather than quietly dropping a number the seller meant.
export function parseTypedPrice(text) {
  const t = String(text ?? "").replace(/[$,\s]/g, "");
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_TYPED_PRICE) return NaN;
  return Math.round(n * 100) / 100;
}
