/* A buyer's offer, waiting on the seller, on the listing's own card.
 *
 * eBay gives a Best Offer 48 hours. Miss it and it lapses — the sale is lost
 * without the seller ever having declined it. The card already carried views
 * and watchers, both of which keep until the next time the grid is opened,
 * and said nothing about the one number attached to a person waiting.
 *
 * The rule the badge is built on: it appears only where eBay actually
 * answered. A count that is ABSENT means the app couldn't ask (see
 * services/metrics) — drawing "no offers" from that would be the app telling
 * a seller nobody is waiting on the strength of having failed to find out.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { ListingsView } from "@/views/ListingsView";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: true },
  "/api/ebay/status": { connected: true },
  "/api/ebay/policies": { policies: [] },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/insights": { recommendations: [] },
};

function json(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

// `listings` and `metrics` are read at call time, so a test can change what
// eBay says between one read and the next — which is the whole subject of the
// last three tests below.
function server(listings, metrics) {
  return (url) => {
    const path = String(url);
    if (path.startsWith("/api/ebay/listing-metrics")) {
      // A copy, for the same reason as the listings below: a real answer is
      // a new object every time, and handing back the one the store already
      // holds would make an unchanged read and a changed one look the same.
      return json({ metrics: structuredClone(metrics), traffic_ok: true,
                    needs_reconnect: false });
    }
    if (path.startsWith("/api/listings")) {
      // A fresh array each time, as a real response is: the app holds the
      // one it was given, and a stub that hands back the same object would
      // hide a store that changed under it.
      return json({ authed: true, db: { configured: true, connected: true },
                    listings: [...listings] });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return key ? json(BASE[key]) : json({});
  };
}

// How many times the app has asked eBay for the numbers.
const reads = () => globalThis.fetch.mock.calls
  .filter(([u]) => String(u).startsWith("/api/ebay/listing-metrics")).length;

// Leaving the app and coming back. `after` is how long the seller was away —
// moved on the clock rather than waited out, since the refresh is gated on
// how stale what we hold is, not on a timer.
async function comeBack({ after = 5 * 60000 } = {}) {
  clock += after;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 0));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

async function mount(listings, metrics, { layout, tab } = {}) {
  vi.stubGlobal("fetch", vi.fn(server(listings, metrics)));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <ListingsView />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  if (tab) await act(async () => { app.setListingsTab(tab); });
  if (layout) await act(async () => { app.setListingsLayout(layout); });
  return { root, host };
}

const live = (id, extra = {}) => ({
  id, status: "published", updated_at: "2026-09-01T00:00:00Z",
  listing: { title: `Item ${id}`, price: 89.99, currency: "USD",
             ebay_listing_id: `1100${id}`, ...extra },
});

// The chip names itself in words, never in colour alone: this finds it by the
// text a screen reader would read out. (The leading space is the gap between
// the icon and the label.)
const chip = (host) => [...host.querySelectorAll("span")]
  .find((el) => /^(Offer \S+|\d+ offers( · \S+)?|1 offer)$/
    .test(el.textContent.trim()));

// Time as the tests move it: a real clock plus whatever a test has skipped.
let clock = 0;
const realNow = Date.now.bind(Date);

describe("the pending-offer badge", () => {
  beforeEach(() => {
    localStorage.clear();
    clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("puts the money a buyer offered on the card", async () => {
    // One offer: the AMOUNT is the fact worth reading. "1 offer" of what?
    const { root, host } = await mount([live("l1")], {
      l1: { views: 12, watchers: 3, offers: 1, top_offer: 45,
            offer_currency: "USD", offer_expires_at: "" } });
    expect(chip(host).textContent).toContain("Offer $45.00");
    await act(async () => { root.unmount(); });
  });

  it("leads with the count when several buyers are waiting, and the best of them", async () => {
    const { root, host } = await mount([live("l1")], {
      l1: { offers: 3, top_offer: 52.5, offer_currency: "USD",
            offer_expires_at: "" } });
    expect(chip(host).textContent).toContain("3 offers");
    expect(chip(host).textContent).toContain("$52.50");
    await act(async () => { root.unmount(); });
  });

  it("says what to do about it, and when it runs out", async () => {
    // The app reads offers; eBay answers them. A tooltip implying a control
    // here that doesn't exist would send the seller looking for one.
    const soon = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
    const { root, host } = await mount([live("l1")], {
      l1: { offers: 1, top_offer: 45, offer_currency: "USD",
            offer_expires_at: soon } });
    const title = chip(host).getAttribute("title");
    expect(title).toContain("A buyer offered $45.00");
    expect(title).toContain("in eBay");
    expect(title).toContain("expires in 3h");
    await act(async () => { root.unmount(); });
  });

  it("falls back to the general rule rather than counting down from a passed deadline", async () => {
    // eBay only reports an offer as pending, so a deadline already behind us
    // is clock skew, not a lapsed offer. The chip stays — "in -4m" would not.
    const gone = new Date(Date.now() - 4 * 60 * 1000).toISOString();
    const { root, host } = await mount([live("l1")], {
      l1: { offers: 1, top_offer: 45, offer_currency: "USD",
            offer_expires_at: gone } });
    const title = chip(host).getAttribute("title");
    expect(title).toContain("offers expire after 48 hours");
    expect(title).not.toContain("in -");
    await act(async () => { root.unmount(); });
  });

  it("keeps the listing's own currency", async () => {
    // A seller on eBay.co.uk is not offered dollars.
    const { root, host } = await mount([live("l1")], {
      l1: { offers: 1, top_offer: 45, offer_currency: "GBP",
            offer_expires_at: "" } });
    expect(chip(host).textContent).toContain("£45.00");
    await act(async () => { root.unmount(); });
  });

  it("stays off a card nobody has offered on", async () => {
    const { root, host } = await mount([live("l1")], {
      l1: { views: 12, watchers: 3, offers: 0 } });
    expect(chip(host)).toBeUndefined();
    expect(host.textContent).toContain("Item l1");
    await act(async () => { root.unmount(); });
  });

  it("stays off a card the app could not ask about", async () => {
    // The load-bearing case. No `offers` key at all — eBay's lookup failed or
    // never ran. Silence, not "no offers".
    const { root, host } = await mount([live("l1")], {
      l1: { views: 12, watchers: 3 } });
    expect(chip(host)).toBeUndefined();
    await act(async () => { root.unmount(); });
  });

  it("stays off anything that is not live, where an offer is settled history", async () => {
    const sold = { id: "s1", status: "sold", updated_at: "2026-09-01T00:00:00Z",
      listing: { title: "Item s1", price: 89.99, sold_price: 76.5,
                 currency: "USD", ebay_listing_id: "1100s1" } };
    const { root, host } = await mount([sold], {
      s1: { offers: 2, top_offer: 45, offer_currency: "USD" } }, { tab: "inactive" });
    // The sold card renders; the chip is not on it.
    expect(host.textContent).toContain("Item s1");
    expect(chip(host)).toBeUndefined();
    await act(async () => { root.unmount(); });
  });

  it("goes away once the seller has answered the offer in eBay", async () => {
    // The badge exists to send the seller to eBay — its own tooltip says so —
    // and answering it there is the one thing that makes it wrong. The numbers
    // were read once per app session and never again, so a declined offer kept
    // its badge on the card for the rest of the session.
    const metrics = { l1: { views: 12, watchers: 3, offers: 1, top_offer: 45,
                            offer_currency: "USD", offer_expires_at: "" } };
    const { root, host } = await mount([live("l1")], metrics);
    expect(chip(host).textContent).toContain("Offer $45.00");

    // Declined in eBay: nobody is waiting on this listing any more.
    metrics.l1 = { views: 12, watchers: 3, offers: 0 };
    await comeBack();

    expect(chip(host)).toBeUndefined();
    expect(host.textContent).toContain("Item l1");
    await act(async () => { root.unmount(); });
  });

  it("comes back to one read, though the browser announces the return twice", async () => {
    // visibilitychange and focus both fire on the way back in. A read is a
    // walk of the seller's whole active list plus a Best Offer lookup for
    // every listing that has ever had one, against an eBay allowance that is
    // per-day and shared with publishing — so a return is worth exactly one.
    const metrics = { l1: { offers: 1, top_offer: 45, offer_currency: "USD",
                            offer_expires_at: "" } };
    const { root } = await mount([live("l1")], metrics);
    const before = reads();
    await comeBack();
    expect(reads()).toBe(before + 1);
    await act(async () => { root.unmount(); });
  });

  it("does not re-ask eBay every time the seller flicks between tabs", async () => {
    // Each read is real eBay calls against a daily allowance shared with
    // publishing, so the refresh is a floor, not a poll: nothing newer can
    // have been learned inside the window the server itself caches for.
    const metrics = { l1: { offers: 1, top_offer: 45, offer_currency: "USD",
                            offer_expires_at: "" } };
    const { root, host } = await mount([live("l1")], metrics);
    const before = reads();
    await comeBack({ after: 5000 });
    expect(reads()).toBe(before);
    expect(chip(host).textContent).toContain("Offer $45.00");
    await act(async () => { root.unmount(); });
  });

  it("re-reads when the live listings change without changing in number", async () => {
    // A sale and a publish in the same afternoon leave the count where it was.
    // Keyed on the count, that store kept the numbers — offers included — that
    // eBay gave for the store it used to be.
    const listings = [live("l1"), live("l2")];
    const metrics = { l1: { offers: 1, top_offer: 45, offer_currency: "USD",
                            offer_expires_at: "" }, l2: { offers: 0 } };
    const { root, host } = await mount(listings, metrics);
    const before = reads();
    // Under the metrics window, so the return itself asks for nothing; over
    // the listings one, so the grid re-reads and finds a different store.
    listings.splice(1, 1, live("l3"));
    await comeBack({ after: 90000 });
    expect(reads()).toBeGreaterThan(before);
    expect(host.textContent).toContain("Item l3");
    await act(async () => { root.unmount(); });
  });

  it("rides along in the compact list layout too", async () => {
    // Two layouts, one fact. The row's badge line carries it beside the
    // status, ahead of origin and traffic.
    const { root, host } = await mount([live("l1")], {
      l1: { offers: 1, top_offer: 45, offer_currency: "USD",
            offer_expires_at: "" } }, { layout: "list" });
    expect(chip(host).textContent).toContain("Offer $45.00");
    await act(async () => { root.unmount(); });
  });
});
