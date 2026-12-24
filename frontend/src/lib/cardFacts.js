/* What a listing IS, in the short rows a card has room for.
 *
 * The dashboard's "Recent listings" strip stands live cards beside drafts, and
 * a draft carries its category, format and price controls underneath. The live
 * ones were stretched to match and had nothing to put in the space: a title, a
 * heart and a price, with a hand's width of blank card between them. These are
 * the facts that go there: what it is filed as, what shape it is in, what is
 * on its label, how many are left and how long it has been up.
 *
 * Two rules. A fact nobody recorded has no row, because "Size: —" is a line
 * spent saying nothing. And nothing here repeats what the card already shows:
 * the price is at its foot, and an auction names itself, its bids and its
 * clock on one chip.
 */
import { categoryLeaf } from "@/lib/categoryOptions";
import { conditionLabel } from "@/lib/conditions";
import { AUCTION, AUCTION_BIN, formatChipLabel, listingFormat } from "@/lib/listingFormat";
import { shortDate } from "@/lib/listingSort";
import { isArchived, isLive, listedAt } from "@/lib/listingsView";
import { formatMoney } from "@/lib/utils";

/* How many of the item's own specifics a card shows. A listing can carry
   thirty; past this the card is a form. */
const ITEM_FACTS = 5;

/* The specifics a reseller tells two listings apart by, in the order they are
   worth a row, with the short name a card uses. The first four are a Beanie
   Baby's (backend/services/beanie.py writes them) and are on nothing else, so
   they can lead without costing a pair of jeans anything. */
const FIRST = [
  ["style number", "Style no."],
  ["hang tag generation", "Hang tag"],
  ["tush tag generation", "Tush tag"],
  ["release year", "Released"],
  ["brand", "Brand"],
  ["size", "Size"],
  ["us shoe size", "Size"],
  ["color", "Color"],
  ["material", "Material"],
  ["model", "Model"],
];

/* Never worth one of the five: a barcode, a legal line, or a paragraph. */
const SKIP = new Set([
  "upc", "ean", "isbn", "gtin", "mpn", "features", "condition",
  "california prop 65 warning", "unit quantity", "unit type",
  "country of origin", "country/region of manufacture",
  "country/region of origin",
]);

/* What a form holds when the answer is "there isn't one". */
const BLANK = /^(?:n\/?a|none|unknown|not specified|does not apply|[-–—]*)$/i;

/* The specifics by lower-cased name, in listing order. eBay hands a
   multi-value specific back as one row per value, so they are joined. */
function specificsOf(listing) {
  const byKey = new Map();
  for (const s of listing.item_specifics || []) {
    const name = String(s?.name || "").trim();
    const value = String(s?.value || "").trim();
    if (!name || BLANK.test(value)) continue;
    const key = name.toLowerCase();
    const seen = byKey.get(key);
    if (seen) seen.values.push(value);
    else byKey.set(key, { name, values: [value] });
  }
  return byKey;
}

function itemFacts(listing) {
  const specifics = specificsOf(listing);
  // The brand has a field of its own, and a draft made here may hold it only
  // there.
  const brand = String(listing.brand || "").trim();
  if (!specifics.has("brand") && !BLANK.test(brand)) {
    specifics.set("brand", { name: "Brand", values: [brand] });
  }
  const rows = [];
  const add = (key, label) => {
    const found = specifics.get(key);
    if (!found || rows.some((r) => r.label === label)) return;
    rows.push({ label, value: found.values.join(", ") });
  };
  for (const [key, label] of FIRST) add(key, label);
  // Whatever else it has, in the seller's order, so a trading card or a coffee
  // pot fills its card too without this list having to name every category.
  const named = new Set(FIRST.map(([key]) => key));
  for (const [key, { name }] of specifics) {
    if (!named.has(key) && !SKIP.has(key)) add(key, name);
  }
  return rows.slice(0, ITEM_FACTS);
}

/* How it sells, in what the price and the auction chip leave unsaid. */
function sellingFacts(listing) {
  const format = listingFormat(listing);
  if (format === AUCTION) return [];
  if (format === AUCTION_BIN) {
    // The card quotes the Buy It Now (listingFormat.askingPrice).
    const opening = listing.auction_start_price > 0
      ? formatMoney(listing.auction_start_price, listing.currency) : "";
    return [{ label: "Opening bid", value: opening }];
  }
  const left = Number(listing.quantity);
  const sold = Number(listing.sold_quantity) || 0;
  return [
    // Not "Format": on a book that is the binding, and the book's own specific.
    { label: "Sells as", value: formatChipLabel(format) },
    {
      label: "Quantity",
      // A listing with sizes or colors has a count per variation, and the one
      // number eBay reports for the whole is not the stock.
      value: listing.has_variations ? "Several variations"
        : !Number.isFinite(left) || listing.quantity == null ? ""
          : [left > 0 ? `${left} available` : "Out of stock",
             sold > 0 && `${sold} sold`].filter(Boolean).join(" · "),
    },
  ];
}

/* The day it went up, and how long ago that was: the second is the one that
   decides whether to drop the price. Only for a listing that has gone up. */
function listedFact(item) {
  const at = isLive(item) || isArchived(item) ? listedAt(item) : "";
  if (!at) return "";
  const days = Math.floor((Date.now() - Date.parse(at)) / 86400000);
  return shortDate(at) + (days > 0 ? ` · ${days}d ago` : "");
}

/** The rows for one listing record: [{ label, value, title? }], blanks left
 *  out. `title` is the whole of a value the row shows the end of. */
export function cardFacts(item) {
  const l = item?.listing || {};
  const category = String(l.category_suggestion || "").trim();
  return [
    { label: "Category", value: categoryLeaf(category), title: category },
    { label: "Condition", value: conditionLabel(l.condition) },
    ...itemFacts(l),
    ...sellingFacts(l),
    { label: "Listed", value: listedFact(item) },
  ].filter((row) => row.value);
}
