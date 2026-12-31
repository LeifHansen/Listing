/* What is waiting on the seller is on Home, where they open the app.
 *
 * Offers, bids and unread buyer messages were all in the store already, and
 * Home showed none of them: an offer was a chip on one card on the Manage
 * grid, and a message was a number on an icon in the app bar. A seller
 * opening the app in the morning saw a greeting, quick tiles and analytics.
 *
 * "Needs you" sits under the next action. It has a row for each kind of
 * thing waiting -- drafts eBay would refuse, buyers who made an offer or bid,
 * unread messages when buyer messages are switched on, finds saved from
 * Shop Mode -- and only for what is there. Each row is one button that goes
 * to where it can be dealt with.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { Dashboard } from "@/views/Dashboard";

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

const live = (id, title, extra = {}) => ({
  id, status: "published", listing: { title, price: 30, currency: "USD", ...extra },
});

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const STORE = [
  live("l1", "Canon AE-1"),
  live("l2", "Hokusai print", { listing_format: "AUCTION" }),
  live("l3", "Brass lamp"),
  { id: "f1", status: "unlisted", listing: { title: "Thrifted teapot" } },
];

// eBay's numbers for the live listings: two offers on one, bids on another,
// and a third nobody has acted on (watchers are interest, not a buyer).
const METRICS = {
  l1: { views: 40, watchers: 3, offers: 2, bids: 0 },
  l2: { views: 12, watchers: 1, offers: 0, bids: 3, high_bid: 25 },
  l3: { views: 5, watchers: 2, offers: 0, bids: 0 },
};

function server({ messaging = true, unread = 2, metrics = METRICS, available = true } = {}) {
  const routes = {
    "/api/auth/me": () => ({ user: { id: 7, email: "seller@example.com" } }),
    "/api/health": () => ({ anthropic_configured: true, ebay_configured: true }),
    "/api/ebay/status": () => ({ connected: true, messaging_enabled: messaging }),
    "/api/ebay/listing-metrics": () => ({ metrics, traffic_ok: true }),
    "/api/ebay/duplicates": () => ({ groups: [] }),
    "/api/messages": () => ({ conversations: [], unread, sources: ["ebay"], available }),
    "/api/notifications": () => ({ notifications: [], unread: 0, checked: true }),
    "/api/marketplaces": () => ({ marketplaces: [] }),
    "/api/tokens": () => ({ enabled: false, total: 0, packs: [], costs: {} }),
    "/api/insights": () => ({ recommendations: [] }),
    "/api/listings": () => ({
      authed: true, db: { configured: true, connected: true }, listings: STORE,
    }),
  };
  return (url) => {
    const path = String(url);
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    return key ? json(routes[key]()) : json({ detail: "Not found" }, 404);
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
  vi.stubGlobal("fetch", vi.fn(server(opts)));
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
  // The store reads eBay's status, then the metrics and messages it gates.
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  return { app: () => app, text: () => host.textContent || "" };
}

/** The "Needs you" rows, by the first line each one says. */
function rows() {
  const heading = [...host.querySelectorAll("h2")]
    .find((h) => (h.textContent || "").trim() === "Needs you");
  if (!heading) return [];
  const section = heading.closest("section");
  return [...section.querySelectorAll("button")];
}
const row = (start) => rows().find((b) => (b.textContent || "").startsWith(start));

async function press(el) {
  expect(el).toBeTruthy();
  await act(async () => { el.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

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

describe("buyer activity on Home", () => {
  it("says which listings have a buyer waiting, and what they did", async () => {
    await mount();
    const buyers = row("Buyers waiting on 2 listings");
    expect(buyers).toBeTruthy();
    expect(buyers.textContent).toContain("2 offers to answer · bids on 1 auction");
  });

  it("takes the seller to the live listings, where the buyers are", async () => {
    const { app } = await mount();
    await press(row("Buyers waiting on"));
    expect(app().view).toBe("manage");
    expect(app().listingsTab).toBe("active");
  });

  it("counts unread buyer messages and opens the inbox", async () => {
    const { app } = await mount();
    const messages = row("2 unread messages");
    expect(messages).toBeTruthy();
    await press(messages);
    expect(app().view).toBe("messages");
  });

  it("counts the unread messages the app bar's inbox counts, even while eBay is not answering", async () => {
    // The inbox keeps what it last read from eBay; `available: false` means
    // eBay did not answer this time, not that the unread messages went away.
    // The badge on the app bar's inbox still shows them, so Home does too.
    const { app } = await mount({ available: false });
    expect(app().messages.unread).toBe(2);
    expect(row("2 unread messages")).toBeTruthy();
  });

  it("has no messages row when buyer messages are switched off", async () => {
    await mount({ messaging: false });
    expect(row("Buyers waiting on 2 listings")).toBeTruthy();
    expect(rows().some((b) => /unread message/.test(b.textContent || ""))).toBe(false);
  });

  it("points at the finds saved from Shop Mode", async () => {
    const { app } = await mount();
    await press(row("1 find to list"));
    expect(app().listingsTab).toBe("finds");
  });

  it("draws no buyer row for listings nobody has acted on", async () => {
    // Watchers are interest, not a buyer waiting for an answer.
    const quiet = {
      l1: { views: 40, watchers: 3, offers: 0, bids: 0 },
      l2: { views: 12, watchers: 1, offers: 0, bids: 0 },
      l3: { views: 5, watchers: 2, offers: 0, bids: 0 },
    };
    await mount({ unread: 0, metrics: quiet });
    expect(row("Buyers waiting")).toBeFalsy();
    expect(rows().some((b) => /unread message/.test(b.textContent || ""))).toBe(false);
    // What is left is the find, which is the seller's own errand.
    expect(rows().map((b) => b.textContent.trim().split("Saved")[0]))
      .toEqual(["1 find to list"]);
  });
});
