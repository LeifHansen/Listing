/* The next seller on this device finds nothing of the last one's.
 *
 * The store already cleared its caches on sign-out (store.logout.test.jsx).
 * What it left was the DEVICE: the running batch under a device key, the
 * uploader's paused question, the publish targets ticked, all of them read
 * back into whoever signed in next. A phone handed across a stall, or a shop
 * laptop, then showed one seller another's batch and photos.
 *
 * This is the whole round trip: seller A signs in and leaves state in every
 * place the store keeps any -- memory, localStorage, sessionStorage -- then
 * signs out (or their session runs out), and seller B signs in. B must find
 * none of A's, anywhere. Every key left in storage is either B's own or one
 * of the documented device preferences, each listed below with its reason.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { writeLocal } from "@/lib/localPrefs";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const A = {
  "/api/auth/me": { user: { id: 7, email: "a@example.com", display_name: "A" } },
  "/api/health": { anthropic_configured: true },
  "/api/ebay/status": {
    connected: true, username: "seller_a", messaging_enabled: true, foreign_listings: 2,
  },
  "/api/bg-removal/status": { available: true, active: true, used: 9, limit: 50 },
  "/api/listings/a1": { id: "a1", status: "draft", listing: { title: "A's lamp", images: [] } },
  "/api/listings": {
    authed: true, db: { configured: true },
    listings: [{ id: "a1", title: "A's lamp", status: "draft" },
               { id: "a2", title: "A's chair", status: "published" }],
  },
  "/api/notifications": { notifications: [{ id: "an1", read: false, kind: "sold" }], unread: 1 },
  "/api/messages/ebay:c1": { messages: [{ id: "m1", text: "Still available?" }] },
  "/api/messages": {
    conversations: [{ id: "ebay:c1", unread: 1 }], unread: 1, available: true,
    sources: [{ key: "ebay", available: true }],
  },
  "/api/marketplaces": { marketplaces: [{ key: "ebay", connected: true }] },
  "/api/tokens": { enabled: true, total: 250, packs: [], costs: {} },
  "/api/listing-views": { views: [{ id: "v1", name: "A's view", tab: "active", filters: {} }] },
  "/api/ebay/listing-metrics": { metrics: { a2: { views: 40 } }, traffic_ok: true },
  "/api/sale-events": { events: [{ id: "s1", name: "A's sale" }] },
  "/api/auth/logout": { ok: true },
};

// What the server answers with nobody signed in.
const NOBODY = {
  "/api/auth/me": { user: null },
  "/api/health": { anthropic_configured: true },
  "/api/ebay/status": { connected: false },
  "/api/bg-removal/status": { available: true, active: false, used: 0, limit: 0 },
  "/api/listings": { authed: false, db: { configured: true }, listings: [] },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: true, total: 0, packs: [], costs: {} },
  "/api/auth/logout": { ok: true },
};

const B = {
  "/api/auth/me": { user: { id: 8, email: "b@example.com", display_name: "B" } },
  "/api/health": { anthropic_configured: true },
  "/api/ebay/status": { connected: false },
  "/api/bg-removal/status": { available: true, active: false, used: 0, limit: 50 },
  "/api/listings": { authed: true, db: { configured: true }, listings: [] },
  "/api/notifications": { notifications: [], unread: 0 },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: true, total: 5, packs: [], costs: {} },
  "/api/listing-views": { views: [] },
};

// Device-level keys that may outlive a seller, and why. Nothing else may.
const DEVICE_KEYS = new Map([
  ["thryft-theme", "the screen's light or dark"],
  ["thryft-listings-layout", "grid or list, a viewing preference"],
  ["thryft-listings-market", "the marketplace cut, a viewing preference"],
  ["thryft-listings-sort", "the grid's order, a viewing preference"],
  // A timestamp per account and nothing else, kept so signing out and back
  // in does not spend another whole eBay import on a store synced an hour ago.
  ["thryft-last-store-sync:7", "eBay quota throttle"],
  // Owner decision 7: AI-consent logic is not changed in this wave. Listed so
  // this test says out loud that it survives; the next wave scopes it.
  ["thryft-ai-consent", "not this wave (decision 7)"],
]);

let table;

function respond(path) {
  const key = Object.keys(table).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  const body = key ? table[key] : null;
  return Promise.resolve({
    ok: !!body,
    status: body ? 200 : 404,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body || { detail: "Not found" }),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function mountAsA() {
  table = A;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider><Probe onValue={(v) => { app = v; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  await settle();
  return { root, get: () => app };
}

/** Seller A leaves something of theirs everywhere the store keeps anything. */
async function aLeavesStateEverywhere(get) {
  const app = get;
  await act(async () => { app().setView("manage"); });
  await act(async () => { await app().openListing("a1"); });
  await act(async () => { app().openConversation("ebay:c1"); });
  await act(async () => { await app().loadSaleEvents({ force: false }); });
  await act(async () => {
    app().setPoliciesData({ shipping: [{ id: "a-ship" }] });
    app().setStoreCategoriesData([{ id: "a-shelf" }]);
    app().setDraftSelection({ a1: true });
    app().setLiveSelection({ a2: true });
    app().setListingFilters({ brand: "A's brand" });
    app().setListingsTab("inactive");
    app().toggleSkipDraft("a1");
    app().setManageSection("sales");
    app().setMessageSource("ebay");
  });
  await act(async () => { app().startBulk("job-a"); });
  // What other screens keep for the seller under device keys, and what
  // sessionStorage holds for them for the life of the tab.
  writeLocal("ask", JSON.stringify({ sessionId: "a1", jobId: "job-q" }));
  writeLocal("publish-marketplaces", JSON.stringify(["ebay", "etsy"]));
  sessionStorage.setItem("thryft-u:7:draft-scroll", "1200");
  // And the device's own preferences, which must survive.
  writeLocal("theme", "dark");
  writeLocal("listings-layout", "list");
  localStorage.setItem("thryft-ai-consent", "yes");
  await settle();

  // The fixture did its job: A's state is really there to leak.
  expect(app().listingsState.items).toHaveLength(2);
  expect(app().notifications.unread).toBe(1);
  // (Opening the conversation read it, so its unread count is already 0.)
  expect(app().messages.conversations).toHaveLength(1);
  expect(app().threads["ebay:c1"]).toBeTruthy();
  expect(app().saleEvents.items).toHaveLength(1);
  expect(app().savedViews.items).toHaveLength(1);
  expect(app().metricsById).toEqual({ a2: { views: 40 } });
  expect(app().session?.sessionId).toBe("a1");
  expect(app().activeBulk).toEqual({ jobId: "job-a" });
  expect(localStorage.getItem("thryft-u:7:bulk")).toBeTruthy();
}

/** What the sign-in form does with the server's answer (AuthDialog). */
async function bSignsIn(get) {
  table = B;
  await act(async () => {
    get().setUser({ id: 8, email: "b@example.com", display_name: "B" });
    get().loadEbayStatus();
    get().loadBgRemovalStatus();
  });
  await settle();
}

function nothingOfAInMemory(app) {
  expect(app.user.id).toBe(8);
  expect(app.listingsState.items).toEqual([]);
  expect(app.notifications.items).toEqual([]);
  expect(app.messages.conversations).toEqual([]);
  expect(app.threads).toEqual({});
  expect(app.activeConversationId).toBe(null);
  expect(app.messageSource).toBe("");
  expect(app.ebay.username).toBe("");
  expect(app.ebay.foreign_listings).toBe(0);
  expect(app.bgRemoval.used).toBe(0);
  expect(app.marketplaces).toEqual([]);
  expect(app.tokens.total).toBe(5);
  expect(app.savedViews.items).toEqual([]);
  expect(app.saleEvents.items).toEqual([]);
  expect(app.metricsById).toEqual({});
  expect(app.policiesData).toBe(null);
  expect(app.storeCategoriesData).toBe(null);
  expect(app.draftSelection).toEqual({});
  expect(app.liveSelection).toEqual({});
  expect(app.listingFilters.brand).toBe("");
  expect(app.listingsTab).toBe("active");
  expect(app.manageSection).toBe("listings");
  expect(app.skippedDraftIds.size).toBe(0);
  expect(app.session).toBe(null);
  expect(app.activeBulk).toBe(null);
  expect(app.bulkRetry).toBe(null);
  expect(app.view).toBe("dashboard");
}

function nothingOfAOnTheDevice() {
  const left = [];
  for (let i = 0; i < localStorage.length; i += 1) left.push(localStorage.key(i));
  for (const key of left) {
    if (key.startsWith("thryft-u:")) {
      expect(key.startsWith("thryft-u:8:") ? "B's own" : key).toBe("B's own");
    } else if (key === "thryft-account") {
      expect(JSON.parse(localStorage.getItem(key)).id).toBe(8);
    } else {
      expect(DEVICE_KEYS.has(key) ? "device-level" : key).toBe("device-level");
    }
  }
  for (let i = 0; i < sessionStorage.length; i += 1) {
    expect(sessionStorage.key(i)).not.toMatch(/^thryft-u:7:/);
  }
  // The device's preferences are still there.
  expect(localStorage.getItem("thryft-theme")).toBe("dark");
  expect(localStorage.getItem("thryft-listings-layout")).toBe("list");
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
  localStorage.clear();
  sessionStorage.clear();
  // A's automatic store rebuild ran an hour ago; it stays out of this.
  localStorage.setItem("thryft-last-store-sync:7", String(Date.now() - 3600000));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the next seller on this device", () => {
  it("finds nothing of the last one's after they signed out", async () => {
    const { get, root } = await mountAsA();
    await aLeavesStateEverywhere(get);
    table = { ...A, ...NOBODY };
    await act(async () => { await get().logout(); });
    table = NOBODY;
    await settle();
    await bSignsIn(get);

    nothingOfAInMemory(get());
    nothingOfAOnTheDevice();
    await act(async () => { root.unmount(); });
  });

  it("finds nothing of the last one's after their session ran out", async () => {
    // An expiry KEEPS the seller's things on the device, for their own
    // return. The moment somebody else is confirmed, they go.
    const { get, root } = await mountAsA();
    await aLeavesStateEverywhere(get);
    table = NOBODY;
    await act(async () => {
      window.dispatchEvent(new CustomEvent("auth:expired", { detail: "Log in first." }));
    });
    await settle();
    expect(localStorage.getItem("thryft-u:7:bulk")).toBeTruthy();
    await bSignsIn(get);

    nothingOfAInMemory(get());
    nothingOfAOnTheDevice();
    await act(async () => { root.unmount(); });
  });

  it("is not handed the last one's paused question by the uploader", async () => {
    const { get, root } = await mountAsA();
    await aLeavesStateEverywhere(get);
    await act(async () => { await get().logout(); });
    expect(localStorage.getItem("thryft-ask")).toBe(null);
    expect(localStorage.getItem("thryft-publish-marketplaces")).toBe(null);
    await act(async () => { root.unmount(); });
  });
});
