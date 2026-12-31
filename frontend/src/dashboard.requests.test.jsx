/* Home asks the server for what it needs once, and only what it may have.
 *
 * Two of the requests a cold start made were Home's own. A signed-out
 * visitor's Home asked for the account's possible duplicate listings, got a
 * 401, and logged a console error on every launch. And every visit to Home
 * asked for the suggestions again -- tab to Manage and back, and the same
 * /api/insights answer was fetched a second time, on phone connections
 * where each request is a round trip worth noticing.
 *
 * Now the duplicates check is only made for a signed-in seller, and a
 * suggestions answer is reused for a minute for the same store: a store
 * that changed, or a minute gone by, asks again.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { Dashboard } from "@/views/Dashboard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const live = (id, title) => ({
  id, status: "published", listing: { title, price: 30, currency: "USD" },
});

function server(calls, state) {
  return (url) => {
    const path = String(url);
    calls.push(path);
    if (path.startsWith("/api/auth/me")) {
      return json({ user: state.signedIn ? { id: 7, email: "seller@example.com" } : null });
    }
    if (path.startsWith("/api/ebay/duplicates")) {
      return state.signedIn ? json({ groups: [] }) : json({ detail: "Not signed in" }, 401);
    }
    if (path.startsWith("/api/insights")) return json({ recommendations: [] });
    if (path.startsWith("/api/listings")) {
      return json({ authed: state.signedIn, db: { configured: true, connected: true },
                    listings: state.signedIn ? state.listings : [] });
    }
    const routes = {
      "/api/health": { anthropic_configured: true, ebay_configured: true },
      "/api/ebay/status": { connected: true },
      "/api/ebay/listing-metrics": { metrics: {}, traffic_ok: true },
      "/api/notifications": { notifications: [], unread: 0, checked: true },
      "/api/marketplaces": { marketplaces: [] },
      "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    };
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    return key ? json(routes[key]) : json({ detail: "Not found" }, 404);
  };
}

// The app's switch, cut down to Home and one other screen.
function Shell({ onApp }) {
  const app = useApp();
  useEffect(() => { onApp(app); });
  return app.view === "dashboard" ? <Dashboard /> : <p>Somewhere else</p>;
}

let root = null;
let host = null;

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function mount(state) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(server(calls, state)));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider><Shell onApp={(v) => { app = v; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  await settle();
  return { calls, app: () => app };
}

const count = (calls, prefix) => calls.filter((c) => c.startsWith(prefix)).length;

async function visit(app, view) {
  await act(async () => { app().setView(view); });
  await settle();
}

beforeEach(() => { localStorage.clear(); });

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("what Home asks the server", () => {
  it("asks a signed-out visitor's server nothing it would refuse", async () => {
    const { calls } = await mount({ signedIn: false, listings: [] });
    expect(count(calls, "/api/ebay/duplicates")).toBe(0);
    expect(count(calls, "/api/insights")).toBe(0);
  });

  it("asks for a signed-in seller's possible duplicates", async () => {
    const { calls } = await mount({ signedIn: true, listings: [live("l1", "Lamp")] });
    expect(count(calls, "/api/ebay/duplicates")).toBe(1);
  });

  it("asks for the suggestions once on a cold start", async () => {
    const { calls } = await mount({ signedIn: true, listings: [live("l1", "Lamp")] });
    expect(count(calls, "/api/insights")).toBe(1);
  });

  it("does not ask again on the way back to Home within a minute", async () => {
    const { calls, app } = await mount({ signedIn: true, listings: [live("l1", "Lamp")] });
    await visit(app, "manage");
    await visit(app, "dashboard");
    await visit(app, "manage");
    await visit(app, "dashboard");
    expect(count(calls, "/api/insights")).toBe(1);
  });

  it("asks again when the store changed while the seller was away", async () => {
    const state = { signedIn: true, listings: [live("l1", "Lamp")] };
    const { calls, app } = await mount(state);
    await visit(app, "manage");
    state.listings = [live("l1", "Lamp"), live("l2", "Teapot")];
    await act(async () => { await app().loadListings({ quiet: true }); });
    await visit(app, "dashboard");
    expect(count(calls, "/api/insights")).toBe(2);
  });

  it("asks again once the answer is more than a minute old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T09:00:00Z"));
    const { calls, app } = await mount({ signedIn: true, listings: [live("l1", "Lamp")] });
    await visit(app, "manage");
    vi.setSystemTime(new Date("2026-12-20T09:01:01Z"));
    await visit(app, "dashboard");
    expect(count(calls, "/api/insights")).toBe(2);
  });
});
