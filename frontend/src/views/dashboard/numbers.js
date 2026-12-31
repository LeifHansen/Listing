/* Home's numbers, counted once from the store.
 *
 * Every tile and line on Home is a count off the same page of listings, so
 * they are worked out here in one pass the screen reads from — rather than in
 * the middle of the markup, where two blocks counting "live" two ways is how
 * a tile and the line under it come to disagree.
 */
import { formatMoney } from "@/lib/utils";
import { currencyOf, hasSalePrice, salePrice, salesSummary, soldUnits } from "@/lib/sales";
import { buyerWaiting, isDraft, isLive, keptWhenEnded } from "@/lib/listingsView";

export function isToday(iso, now = new Date()) {
  if (!iso) return false;
  const d = new Date(iso);
  return d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
}

export function storeNumbers(items, metricsById = {}, soldRangeId) {
  const all = items || [];
  // Only listings actually made IN the app count as "created today".
  // Imported rows (id "ebay-...") get their created_at at sync time — and
  // eBay auto-relists mint new item ids, so every sync would otherwise
  // claim the seller "created" a pile of listings they never touched.
  const todays = all.filter(
    (i) => isToday(i.created_at) && !String(i.id).startsWith("ebay-"));
  const drafts = all.filter(isDraft);
  const live = all.filter(isLive);
  const inventory = all.filter((i) => i.status === "unlisted");
  // Ended and still here, which after the automatic removal means one of the
  // seller's own inside its grace period — something they can still relist.
  const relistable = all.filter(
    (i) => i.status === "ended" && keptWhenEnded(i)).length;
  // What the buyers actually PAID over the chosen window — an accepted offer
  // settles below the asking price, and totalling `price` would report money
  // that never arrived. See lib/sales.
  const sales = salesSummary(all, soldRangeId);
  const revenue = live.reduce((sum, i) => sum + (Number(i.listing?.price) || 0), 0);
  // The same question for the live listings: one currency, or a sum that
  // cannot be shown as money at all.
  const liveMoney = currencyOf(live);
  const watcherTotal = live.reduce((sum, i) => {
    const m = metricsById?.[i.id];
    const w = m?.watchers ?? i.listing?.watch_count ?? 0;
    return sum + (Number(w) || 0);
  }, 0);
  // Buyers who have ACTED on a live listing: a Best Offer waiting for an
  // answer, or a bid on an auction (lib/listingsView.buyerWaiting — the same
  // question that lifts a card to the top of the Manage grid).
  const waiting = live.filter((i) => buyerWaiting(i, metricsById?.[i.id]));
  const offers = waiting.reduce((s, i) => s + (Number(metricsById[i.id].offers) || 0), 0);
  const bidListings = waiting.filter((i) => Number(metricsById[i.id].bids) > 0).length;
  return {
    todays, drafts, live, inventory, relistable, sales, revenue, liveMoney,
    watcherTotal, waiting, offers, bidListings,
  };
}

/* The sold tile's second line. It has one job per state: what the total is
   made of, or — when nothing sold in the window — what to do instead.

   The relist nudge counts the seller's OWN ended listings and not the store's
   mirrors of eBay's: a mirror is removed as soon as we know it ended, so it
   is never something to relist, and counting one would offer an action on a
   card that is already gone. */
export function soldSub(sales, ended) {
  if (!sales.count) {
    // An undated sale is one the app knew about before it started recording
    // sale dates — a store sync backfills them from eBay's own dates.
    if (sales.undated) {
      return `sync your store to date ${sales.undated} past sale${sales.undated === 1 ? "" : "s"}`;
    }
    return ended
      ? `nothing in the ${sales.range.long} · ${ended} to relist`
      : `nothing in the ${sales.range.long}`;
  }
  // The window itself is named by the picker under the number, so this line
  // spends its width on what the total is made of instead of repeating it.
  const parts = [`${sales.count} sale${sales.count === 1 ? "" : "s"}`];
  // Only when there is one currency to name it in. Profit summed across
  // currencies is a number with no meaning, and printing it with a default
  // dollar sign is how a seller on eBay.co.uk was told their £45 item sold
  // "for $45.00".
  if (sales.profit != null && sales.currency) {
    const sign = sales.profit >= 0 ? "+" : "−";
    parts.push(`${sign}${formatMoney(Math.abs(sales.profit), sales.currency)} profit`);
  }
  if (sales.mixedCurrency) parts.push("more than one currency");
  // Say when the total is leaning on asking prices rather than reported sale
  // amounts, instead of presenting a guess as the takings — and say it in
  // those words: "estimated" left the seller to work out what from.
  if (sales.approx) parts.push(`${sales.approx} at asking price`);
  return parts.join(" · ");
}

/* The live tile's second line: what is listed, in words, and who is watching. */
export function liveSub({ revenue, liveMoney, watcherTotal }) {
  if (revenue > 0 && liveMoney.currency) {
    const watchers = watcherTotal
      ? ` · ${watcherTotal} watcher${watcherTotal === 1 ? "" : "s"}` : "";
    return `${formatMoney(revenue, liveMoney.currency)} listed${watchers}`;
  }
  return "everything currently live";
}

const saleTime = (item) => {
  const at = Date.parse(item?.listing?.sold_at || "");
  return Number.isNaN(at) ? null : at;
};

/* The last few sales, newest first — only ones with a date, because "recent"
   is a claim about when. Each says in words whether its amount is what the
   buyer paid or only what was asked: eBay reports the paid amount on the
   transaction, and until it has, the asking price is all there is. */
export function recentSales(items, limit = 3) {
  return (items || [])
    .filter((i) => i.status === "sold" && saleTime(i) != null)
    .sort((a, b) => saleTime(b) - saleTime(a))
    .slice(0, limit)
    .map((item) => {
      const l = item.listing || {};
      const currency = l.currency || "USD";
      const each = salePrice(l);
      const units = soldUnits(l);
      const paid = hasSalePrice(l);
      // "Sold for £45.00" only when that is what the buyer paid; otherwise
      // the asking price, called that.
      let words = "Sold — no price recorded";
      if (each != null && paid) {
        words = `Sold for ${formatMoney(each * units, currency)}`
          + (units > 1 ? ` (${units} sold)` : "");
      } else if (each != null) {
        words = `Listed at ${formatMoney(each, currency)}${units > 1 ? " each" : ""}`
          + " — sale price not in yet";
      }
      return {
        id: item.id,
        title: l.title || item.title || "Untitled",
        soldAt: l.sold_at,
        words,
      };
    });
}
