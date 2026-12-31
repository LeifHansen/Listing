/* Home leads with one thing to do, and it is the right one.
 *
 * Home used to open on a greeting card with a "Create a listing" button and
 * then four tiles -- Take Photos, Upload Images, Create Listing, Shop Mode --
 * three of which went to the same uploader as the button above them. Nothing
 * said a draft was stuck until the seller had scrolled past the analytics.
 * On a phone that was six or seven ways to start a listing and none to
 * finish one.
 *
 * Now the first thing under the greeting is ONE next action, picked from
 * the store by lib/dashboardNext: a first listing for an empty store, the
 * drafts eBay would refuse and what they lack, the one draft that is
 * ready, or another listing. These tests mount Home in the phone shell
 * against a mocked server and press what a seller would press.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { Dashboard } from "@/views/Dashboard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The phone shell: Home below 64rem is the one-column page.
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

// A draft eBay would take as it stands, and the same with holes in it.
const complete = (id, title) => ({
  id, status: "draft", created_at: "2026-11-01T10:00:00Z",
  listing: {
    title, images: ["a.jpg"], condition: "USED_EXCELLENT", price: 20,
    category_id: "1234", package_weight_oz: 12,
  },
});
const missing = (id, title, holes) => {
  const d = complete(id, title);
  for (const key of holes) delete d.listing[key];
  return d;
};
const live = (id, title) => ({
  id, status: "published", listing: { title, price: 30, currency: "USD" },
});

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

// Each sign-in is its own object, the way a real /api/auth/me answer is.
const BASE = {
  "/api/auth/me": () => ({ user: { id: 7, email: "seller@example.com" } }),
  "/api/health": () => ({ anthropic_configured: true, ebay_configured: true }),
  "/api/ebay/status": () => ({ connected: false }),
  "/api/notifications": () => ({ notifications: [], unread: 0, checked: true }),
  "/api/marketplaces": () => ({ marketplaces: [] }),
  "/api/tokens": () => ({ enabled: false, total: 0, packs: [], costs: {} }),
  "/api/insights": () => ({ recommendations: [] }),
};

function server(calls, { listings = [], held = null, one = {} } = {}) {
  return (url) => {
    const path = String(url);
    calls.push(path);
    const opened = path.match(/^\/api\/listings\/([^/?]+)$/);
    if (opened && one[opened[1]]) return json(one[opened[1]]);
    if (path.startsWith("/api/listings")) {
      if (held) return held;
      return json({ authed: true, db: { configured: true, connected: true }, listings });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return key ? json(BASE[key]()) : json({ detail: "Not found" }, 404);
  };
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

let root = null;
let host = null;

async function mount(opts) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn(server(calls, opts)));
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
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { calls, app: () => app, text: () => host.textContent || "" };
}

const buttons = () => [...host.querySelectorAll("button")];
const button = (label) => buttons().find((b) => (b.textContent || "").trim() === label);

async function press(el) {
  expect(el).toBeTruthy();
  await act(async () => { el.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

// Every button on Home that starts a new listing, by what it says.
const STARTERS = /^(List your first item|List an item|Create a listing|Create Listing|Take Photos|Upload Images)$/;
const starters = () => buttons().filter((b) => STARTERS.test((b.textContent || "").trim()));

beforeEach(() => {
  localStorage.clear();
  phoneShell();
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  delete window.matchMedia;
});

describe("Home's next action", () => {
  it("gives a new account one way in, named for what it is", async () => {
    const { app } = await mount({ listings: [] });
    expect(starters().map((b) => b.textContent.trim())).toEqual(["List your first item"]);
    // The tiles that went to the same place are gone, Shop Mode's with them:
    // the tab bar is the way to Shop.
    expect(button("Shop Mode")).toBeFalsy();

    await press(button("List your first item"));
    expect(app().view).toBe("new");
    expect(app().session).toBe(null);
  });

  it("counts the drafts eBay would refuse and says what they lack", async () => {
    const { app, text } = await mount({
      listings: [
        missing("d1", "Pyrex bowl", ["price"]),
        missing("d2", "Levi's 501", ["price", "package_weight_oz"]),
        live("l1", "Brass lamp"),
      ],
    });
    expect(button("2 drafts need a detail")).toBeTruthy();
    expect(text()).toContain("Missing: Price, Package weight");
    // No button to start another listing competes with it: the drafts come first.
    expect(starters()).toEqual([]);

    await press(button("2 drafts need a detail"));
    expect(app().view).toBe("new");
    expect(app().listingsTab).toBe("drafts");
  });

  it("names a single stuck draft and opens it", async () => {
    const stuck = missing("d1", "Pyrex bowl", ["price"]);
    const { app, calls, text } = await mount({ listings: [stuck], one: { d1: stuck } });
    expect(text()).toContain("Missing: Price");

    await press(button('Continue "Pyrex bowl"'));
    expect(calls).toContain("/api/listings/d1");
    expect(app().session?.sessionId).toBe("d1");
    expect(app().view).toBe("new");
  });

  it("offers the ready draft before another listing", async () => {
    const { text } = await mount({ listings: [complete("d1", "Teapot"), live("l1", "Lamp")] });
    expect(button('Continue "Teapot"')).toBeTruthy();
    expect(text()).toContain("Ready to list. Check it over and publish.");
    expect(starters()).toEqual([]);
  });

  it("offers another listing when everything is live", async () => {
    await mount({ listings: [live("l1", "Lamp"), live("l2", "Teapot")] });
    expect(starters().map((b) => b.textContent.trim())).toEqual(["List an item"]);
  });

  it("has no answer while the store is still arriving, and no zero either", async () => {
    // The listings never answer in this test: the seller is looking at the
    // first second of a cold start.
    const { text } = await mount({ held: new Promise(() => {}) });
    expect(host.querySelector("[aria-busy='true']")).toBeTruthy();
    expect(text()).toContain("Loading your store");
    expect(starters()).toEqual([]);
    expect(text()).not.toContain("No listings yet");
    // No tile claims a count it does not have.
    expect(text()).not.toMatch(/Active on eBay\s*0/);
  });

  it("puts the next action before everything else on the page", async () => {
    await mount({
      listings: [missing("d1", "Pyrex bowl", ["price"]), missing("d2", "Mug", ["price"]),
                 live("l1", "Lamp")],
    });
    const next = button("2 drafts need a detail");
    const heading = [...host.querySelectorAll("h2")]
      .find((h) => (h.textContent || "").includes("Your store"));
    expect(heading).toBeTruthy();
    // DOCUMENT_POSITION_FOLLOWING: the store's numbers come after it.
    expect(next.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
