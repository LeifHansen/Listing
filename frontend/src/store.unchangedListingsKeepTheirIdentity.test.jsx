/* A refresh re-renders only the listings that changed.
 *
 * Every write and every return to the app re-reads the listings page, and
 * each read handed every card a brand-new object, so a 300-listing store
 * re-rendered 300 cards to show the one whose price moved -- seconds of a
 * frozen phone on a mid-range CPU (manage-inventory MG-03, steps 4-5). Now a
 * listing whose content is unchanged keeps the object already on screen, and
 * a refresh that changes nothing leaves the state exactly as it was. Content
 * is compared, not `updated_at`: a server write that does not bump it (a
 * status sweep, a sale) must still reach its card.
 *
 * And a phone starts on the dense list (MG-12): one card per screen under
 * the page's chrome made the grid 137,000 px of scrolling for 300 listings.
 * Only the default moves; a seller who chose a layout keeps it.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let page;

const row = (id, extra = {}) => ({
  id, status: "published", updated_at: "2026-12-01T10:00:00Z",
  listing: { title: `Item ${id}`, price: 20 }, ...extra,
});

function respond(path) {
  const table = {
    "/api/auth/me": { user: { id: 7, email: "lahey@example.com" } },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/marketplaces": { marketplaces: [] },
    "/api/notifications": { notifications: [], unread: 0 },
    "/api/listing-views": { views: [] },
  };
  // A fresh parse per answer, the way the network delivers it.
  const body = path === "/api/listings"
    ? { authed: true, db: { configured: true }, listings: JSON.parse(JSON.stringify(page)) }
    : table[Object.keys(table).find((k) => path.startsWith(k))];
  return Promise.resolve({
    ok: !!body, status: body ? 200 : 404,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body || { detail: "Not found" }),
  });
}

// How many times the store has handed its readers a new value.
let renders = 0;
function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

let roots = [];
async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider><Probe onValue={(v) => { app = v; renders += 1; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return () => app;
}

async function refresh(get) {
  await act(async () => { await get().loadListings({ quiet: true }); });
}

const byId = (get, id) => get().listingsState.items.find((i) => i.id === id);

beforeEach(() => {
  renders = 0;
  page = [row("l1"), row("l2"), row("l3")];
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
  localStorage.clear();
});
afterEach(async () => {
  for (const r of roots) await act(async () => { r.unmount(); });
  roots = [];
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("refreshing the listings", () => {
  it("keeps the object of a listing that did not change, and gives a changed one a new object", async () => {
    const get = await mount();
    const [l1, l2, l3] = ["l1", "l2", "l3"].map((id) => byId(get, id));
    page = [row("l1"), row("l2", { updated_at: "2026-12-02T09:00:00Z",
                                   listing: { title: "Item l2", price: 15 } }), row("l3")];
    await refresh(get);
    expect(byId(get, "l1")).toBe(l1);
    expect(byId(get, "l3")).toBe(l3);
    expect(byId(get, "l2")).not.toBe(l2);
    expect(byId(get, "l2").listing.price).toBe(15);
  });

  it("gives a listing a new object when its content changed though its updated_at did not", async () => {
    const get = await mount();
    const l1 = byId(get, "l1");
    // A status sweep found it sold on eBay: nothing bumped updated_at.
    page = [row("l1", { status: "sold" }), row("l2"), row("l3")];
    await refresh(get);
    expect(byId(get, "l1")).not.toBe(l1);
    expect(byId(get, "l1").status).toBe("sold");
  });

  it("leaves the state as it was when nothing changed, so nothing re-renders", async () => {
    const get = await mount();
    const before = get().listingsState;
    const rendersBefore = renders;
    await refresh(get);
    expect(get().listingsState).toBe(before);
    expect(renders).toBe(rendersBefore);
  });

  it("still shows a listing that arrived and drops one that went", async () => {
    const get = await mount();
    const l1 = byId(get, "l1");
    page = [row("l4"), row("l1"), row("l3")];
    await refresh(get);
    expect(get().listingsState.items.map((i) => i.id)).toEqual(["l4", "l1", "l3"]);
    expect(byId(get, "l1")).toBe(l1);
  });
});

describe("the layout a seller starts on", () => {
  const screen = (phone) => vi.stubGlobal("matchMedia", vi.fn((q) => ({
    matches: phone && q.includes("max-width: 639px"), media: q,
    addEventListener() {}, removeEventListener() {},
  })));

  it("is the dense list on a phone when they never chose one", async () => {
    screen(true);
    const get = await mount();
    expect(get().listingsLayout).toBe("list");
  });

  it("is the grid on a wider screen", async () => {
    screen(false);
    const get = await mount();
    expect(get().listingsLayout).toBe("grid");
  });

  it("is whatever they chose, on a phone too", async () => {
    screen(true);
    localStorage.setItem("thryft-listings-layout", "grid");
    const get = await mount();
    expect(get().listingsLayout).toBe("grid");
  });
});
