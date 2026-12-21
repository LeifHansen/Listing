/**
 * What the "Delete your account?" dialog is entitled to say.
 *
 * Deleting removes Thryft Shop's copy of a listing. It does NOT end the
 * listing on eBay, Etsy or Depop: anything already published stays live under
 * the seller's own marketplace account and keeps selling — and keeps taking
 * orders they can no longer see from here. That is said every time, whatever
 * the counts (views/settings/DeleteAccountCard); what this decides is which
 * NUMBERS may be put beside it. /api/account/summary carries `counted` so the
 * warning can be given even when the numbers cannot be read. Its docstring:
 * "Silently showing '0 live listings' would suppress exactly the warning this
 * endpoint exists to" give.
 *
 * The rule, in one line: only a count that was actually READ may be named,
 * and anything else warns. Three inputs have to be told apart and the view
 * kept collapsing the last two:
 *
 *   null           nothing asked yet — say nothing, claim nothing
 *   {counted:false} the server tried and couldn't — warn without numbers
 *   {}             the request itself failed — the same thing, and it used to
 *                  fall through BOTH branches (`counted === false` is false
 *                  for undefined, and there was no live_listings to be truthy)
 *                  so the seller confirmed an irreversible delete having been
 *                  told only that it "erases your account and everything saved
 *                  to it".
 *
 * Two more things the dialog names, neither of which changes `warning`:
 *
 *   marketplaces   the marketplaces the seller is connected to, by name, so
 *                  the "stays live" sentence can say "eBay and Etsy" rather
 *                  than only eBay. eBay from the summary (its own query, see
 *                  below); the rest from the server's list when the summary
 *                  carries one (`marketplaces_connected`), else from the
 *                  roster the app already loaded (/api/marketplaces).
 *   tokens         null when AI tokens are not in use; otherwise how many
 *                  BOUGHT tokens go with the account — the server's
 *                  `purchased_tokens` when it sends it, else the balance the
 *                  app already holds (/api/tokens).
 *
 * A pure function so those cases can be tested without standing up the
 * Account screen. Same reasoning as lib/listingsView and lib/settingsSections.
 */

const LABELS = { ebay: "eBay", etsy: "Etsy", depop: "Depop" };

function connectedMarketplaces(summary, roster, ebayConnected) {
  const names = ebayConnected ? ["eBay"] : [];
  const fromServer = Array.isArray(summary?.marketplaces_connected)
    ? summary.marketplaces_connected : null;
  const others = fromServer
    ? fromServer.map((m) => (typeof m === "string" ? { key: m, label: LABELS[m] || m } : m))
    : (roster || []).filter((m) => m?.connected);
  for (const m of others) {
    const label = m?.label || LABELS[m?.key] || m?.key;
    if (!label || m?.key === "ebay" || label === "eBay" || names.includes(label)) continue;
    names.push(label);
  }
  return names;
}

function boughtTokens(summary, tokens) {
  const sent = summary?.purchased_tokens;
  if (sent != null && Number.isFinite(Number(sent))) return { purchased: Number(sent) };
  if (!tokens?.enabled) return null;
  return { purchased: Math.max(0, Number(tokens.purchased) || 0) };
}

/** @returns {{known: boolean, listings: number|null, ebayConnected: boolean,
 *             marketplaces: string[], tokens: null | {purchased: number},
 *             warning: null | {kind: "unknown"} | {kind: "live", count: number}}} */
export function deleteAccountNotice(summary, { roster = [], tokens = null } = {}) {
  if (!summary) {
    // Not asked yet. The dialog is still opening; it has nothing to report and
    // must not imply there is nothing to report. The roster and the token
    // balance are the app's own, already loaded, so they can be named now.
    return { known: false, listings: null, ebayConnected: false,
             marketplaces: connectedMarketplaces(null, roster, false),
             tokens: boughtTokens(null, tokens), warning: null };
  }
  // `true` and only `true`. An absent flag is a summary that never arrived,
  // not a successful count.
  const known = summary.counted === true;
  const live = known ? Number(summary.live_listings) || 0 : 0;
  const listings = known ? Number(summary.listings) || 0 : 0;
  // NOT gated on `known`: the eBay flag comes from a different query than
  // the listing counts, so a summary that arrived with counted=false still
  // answered this one accurately. An absent field is already false, which
  // covers the case where nothing arrived at all.
  const ebayConnected = !!summary.ebay_connected;
  return {
    known,
    // A read zero is not worth naming; it also is not a warning.
    listings: known && listings > 0 ? listings : null,
    ebayConnected,
    marketplaces: connectedMarketplaces(summary, roster, ebayConnected),
    tokens: boughtTokens(summary, tokens),
    warning: !known ? { kind: "unknown" }
      : live > 0 ? { kind: "live", count: live }
        : null,
  };
}

/** "eBay", "eBay or Etsy", "eBay, Etsy or Depop" — always starting with eBay:
 *  whatever else is connected, eBay is where this app publishes, and a
 *  listing published under an earlier connection is still there. */
export function marketplaceList(names, joiner = "or") {
  return nameList(["eBay", ...(names || []).filter((n) => n && n !== "eBay")], joiner);
}

/** "eBay", "eBay and Etsy", "eBay, Etsy and Depop": names as a sentence
 *  needs them. */
export function nameList(names, joiner = "and") {
  const all = (names || []).filter(Boolean);
  if (all.length <= 1) return all[0] || "";
  return `${all.slice(0, -1).join(", ")} ${joiner} ${all[all.length - 1]}`;
}
