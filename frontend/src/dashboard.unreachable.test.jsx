/* A server Home cannot reach is said in those words, not shown as an empty
 * signed-out store.
 *
 * When every request died without an answer -- the server down, a tunnel,
 * hotel wifi -- Home drew what an anonymous visitor with no listings sees:
 * "Good evening", a row of zeros, "No listings yet" and "Log in to keep your
 * listings". A seller with three hundred listings live on eBay was told,
 * in effect, that they had none and were not signed in.
 *
 * What it says now is what happened: Thryft Shop cannot be reached (or the
 * phone is offline, which is a different sentence), with a button that
 * asks again -- and nothing else that claims to know the store. Once the
 * server answers, the same press brings the seller's Home back.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { Dashboard } from "@/views/Dashboard";
import { reportDevice } from "@/lib/connectivity";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function phoneShell() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query) => ({
      matches: false, media: query,
      addEventListener() {}, removeEventListener() {},
    }),
  });
}

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const STORE = [
  { id: "l1", status: "published", listing: { title: "Canon AE-1", price: 30, currency: "USD" } },
];

const ROUTES = {
  "/api/auth/me": () => ({ user: { id: 7, email: "seller@example.com" } }),
  "/api/health": () => ({ anthropic_configured: true, ebay_configured: true }),
  "/api/ebay/status": () => ({ connected: false }),
  "/api/notifications": () => ({ notifications: [], unread: 0, checked: true }),
  "/api/marketplaces": () => ({ marketplaces: [] }),
  "/api/tokens": () => ({ enabled: false, total: 0, packs: [], costs: {} }),
  "/api/insights": () => ({ recommendations: [] }),
  "/api/ebay/duplicates": () => ({ groups: [] }),
  "/api/listings": () => ({
    authed: true, db: { configured: true, connected: true }, listings: STORE,
  }),
};

// `down.now` decides whether the server answers at all.
function server(calls, down) {
  return (url) => {
    const path = String(url);
    calls.push(path);
    if (down.now) return Promise.reject(new TypeError("Failed to fetch"));
    const key = Object.keys(ROUTES).find((k) => path.startsWith(k));
    return key ? json(ROUTES[key]()) : json({ detail: "Not found" }, 404);
  };
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

let root = null;
let host = null;

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function mount(down) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(server(calls, down)));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <Dashboard />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await settle();
  return { calls, app: () => app, text: () => host.textContent || "" };
}

const button = (label) => [...host.querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === label);

async function press(el) {
  expect(el).toBeTruthy();
  await act(async () => { el.click(); });
  await settle();
}

/** Nothing on the page claims to know the store, or the session. */
function claimsNothing(text) {
  expect(text).not.toContain("No listings yet");
  expect(text).not.toContain("Log in");
  expect(text).not.toContain("List your first item");
  expect(text).not.toContain("everything currently live");
  expect(text).not.toMatch(/Active on eBay\s*0/);
}

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  delete window.matchMedia;
  reportDevice(true);
});

describe("Home when the server cannot be reached", () => {
  beforeEach(() => {
    localStorage.clear();
    phoneShell();
  });

  it("says so, and claims nothing about the store or the session", async () => {
    const { text } = await mount({ now: true });
    expect(text()).toContain("Can’t reach Thryft Shop right now");
    expect(button("Try again")).toBeTruthy();
    claimsNothing(text());
  });

  it("says the phone is offline when that is what the phone says", async () => {
    reportDevice(false);
    const { text } = await mount({ now: true });
    expect(text()).toContain("You’re offline");
    expect(text()).not.toContain("Can’t reach Thryft Shop");
    claimsNothing(text());
  });

  it("asks again, for the session and the store, and fills in when it answers", async () => {
    const down = { now: true };
    const { calls, text } = await mount(down);
    down.now = false;
    calls.length = 0;
    await press(button("Try again"));
    expect(calls).toContain("/api/auth/me");
    expect(calls.some((c) => c.startsWith("/api/listings"))).toBe(true);
    expect(text()).not.toContain("Can’t reach Thryft Shop");
    expect(text()).toContain("List an item");
    // The greeting names the seller again. Its first words follow the
    // clock, so every one of them is allowed: a run after midnight is
    // greeted differently, and that is not what this test is about.
    expect(host.querySelector("h1")?.textContent).toMatch(
      /^(Good (morning|afternoon|evening)|Burning the midnight oil), seller$/,
    );
  });
});

describe("the desktop Home when the server cannot be reached", () => {
  beforeEach(() => { localStorage.clear(); });

  it("says so in the greeting panel and dashes the tiles", async () => {
    const { text } = await mount({ now: true });
    expect(text()).toContain("Can’t reach Thryft Shop right now");
    expect(button("Try again")).toBeTruthy();
    expect(text()).toContain("we couldn’t check");
    expect(text()).toContain("Your listings show here as soon as Thryft Shop answers.");
    claimsNothing(text());
  });
});
