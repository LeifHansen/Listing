/* A cold start asks the server each thing once.
 *
 * Measured on the built app, a returning seller's launch made 18 requests
 * where 13 would do: the listings page twice (up to a few MB on a phone), the
 * marketplace roster three times, the token balance twice and the eBay
 * metrics twice -- each metrics read a sweep of the seller's eBay account,
 * against a daily allowance publishing shares. The causes were all in the
 * store: the boot effect and the account effect both asked, and asked again
 * when /api/auth/me set the user; the metrics asked once for an empty live
 * set and again when the listings arrived.
 *
 * The first wave still goes out in parallel (on the web it carries the
 * session cookie, so it is already the seller's), and the answer from
 * /api/auth/me decides whether any of it needs asking again. An explicit
 * sign-in is a new account and still reads everything.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SIGNED_IN = {
  "/api/auth/me": { user: { id: 7, email: "lahey@example.com" } },
  "/api/health": { anthropic_configured: true },
  "/api/ebay/status": { connected: true, username: "mr._lahey" },
  "/api/bg-removal/status": { available: false },
  "/api/listings": {
    authed: true, db: { configured: true },
    listings: [{ id: "l1", title: "A trailer park lamp", status: "published" }],
  },
  "/api/notifications": { notifications: [], unread: 0 },
  "/api/marketplaces": { marketplaces: [{ key: "ebay", connected: true }] },
  "/api/tokens": { enabled: true, total: 250, packs: [], costs: {} },
  "/api/listing-views": { views: [] },
  "/api/ebay/listing-metrics": { metrics: { l1: { views: 3 } }, traffic_ok: true },
};

const SIGNED_OUT = {
  ...SIGNED_IN,
  "/api/auth/me": { user: null },
  "/api/ebay/status": { connected: false },
  "/api/listings": { authed: false, db: { configured: true }, listings: [] },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: true, total: 0, packs: [], costs: {} },
};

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

async function mount() {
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

function asked(path) {
  return fetch.mock.calls
    .map(([u]) => String(u).split("?")[0])
    .filter((u) => u === path).length;
}

beforeEach(() => {
  localStorage.clear();
  // The store mirror's automatic rebuild is its own question (see
  // storeAutoSync.test.js): synced a moment ago, so it stays out of the count.
  localStorage.setItem("thryft-last-store-sync:7", String(Date.now()));
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a cold start", () => {
  it("asks each of a signed-in seller's reads once", async () => {
    table = SIGNED_IN;
    const { get, root } = await mount();
    // The fixture did its job: this is a signed-in seller with a live listing.
    expect(get().user.id).toBe(7);
    expect(get().listingsState.items).toHaveLength(1);
    expect(get().metricsById).toEqual({ l1: { views: 3 } });

    for (const path of [
      "/api/auth/me", "/api/health", "/api/ebay/status", "/api/bg-removal/status",
      "/api/listings", "/api/marketplaces", "/api/tokens", "/api/notifications",
      "/api/listing-views", "/api/ebay/listing-metrics",
    ]) {
      expect(`${path} ×${asked(path)}`).toBe(`${path} ×1`);
    }
    await act(async () => { root.unmount(); });
  });

  it("asks a visitor nothing that only a signed-in seller has", async () => {
    table = SIGNED_OUT;
    const { get, root } = await mount();
    expect(get().user).toBe(null);
    for (const path of [
      "/api/auth/me", "/api/health", "/api/ebay/status", "/api/bg-removal/status",
      "/api/listings", "/api/marketplaces", "/api/tokens",
    ]) {
      expect(`${path} ×${asked(path)}`).toBe(`${path} ×1`);
    }
    for (const path of ["/api/notifications", "/api/listing-views", "/api/ebay/listing-metrics"]) {
      expect(`${path} ×${asked(path)}`).toBe(`${path} ×0`);
    }
    await act(async () => { root.unmount(); });
  });

  it("asks for the listings again when the first page came back signed out", async () => {
    // The two answers raced a sign-in in another tab: /api/auth/me already
    // knows the seller, the listings page was read a moment before.
    let first = true;
    vi.stubGlobal("fetch", vi.fn((url) => {
      if (String(url).startsWith("/api/listings") && first) {
        first = false;
        return Promise.resolve({
          ok: true, status: 200, headers: { get: () => "application/json" },
          json: () => Promise.resolve(SIGNED_OUT["/api/listings"]),
        });
      }
      return respond(String(url));
    }));
    table = SIGNED_IN;
    const { get, root } = await mount();
    expect(get().user.id).toBe(7);
    expect(asked("/api/listings")).toBe(2);
    expect(get().listingsState.items).toHaveLength(1);
    expect(get().listingsState.authed).toBe(true);
    await act(async () => { root.unmount(); });
  });

  it("asks again for what failed the first time", async () => {
    let failTokens = true;
    vi.stubGlobal("fetch", vi.fn((url) => {
      if (String(url).startsWith("/api/tokens") && failTokens) {
        failTokens = false;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return respond(String(url));
    }));
    table = SIGNED_IN;
    const { get, root } = await mount();
    expect(asked("/api/tokens")).toBe(2);
    expect(get().tokens.total).toBe(250);
    expect(asked("/api/listings")).toBe(1);
    await act(async () => { root.unmount(); });
  });
});

describe("an explicit sign-in after a signed-out launch", () => {
  it("still reads the new seller's account", async () => {
    table = SIGNED_OUT;
    const { get, root } = await mount();
    expect(get().user).toBe(null);

    // What the sign-in form does with the server's answer.
    table = SIGNED_IN;
    await act(async () => { get().setUser({ id: 7, email: "lahey@example.com" }); });
    await settle();
    expect(asked("/api/listings")).toBe(2);
    expect(asked("/api/marketplaces")).toBe(2);
    expect(asked("/api/tokens")).toBe(2);
    expect(asked("/api/notifications")).toBe(1);
    expect(get().listingsState.items).toHaveLength(1);
    expect(get().tokens.total).toBe(250);
    await act(async () => { root.unmount(); });
  });
});
