/* On a phone, the analytics and the suggestions are folded until asked for,
 * and the answer is remembered for that seller only.
 *
 * The traffic strip, two more tiles and every suggestion group were always
 * drawn, so on a phone the seller scrolled past three screens of numbers to
 * reach the list of their own listings. They are worth having and not
 * worth scrolling past every morning, so on the phone shell each is one row
 * that says what is in it ("Suggestions, 3: Finish details") and opens on a
 * tap. Opening one is the seller saying they want it there, so it stays
 * open next time -- under their account's key, so the next person to use
 * the phone does not get the last seller's choices. The desktop has the
 * room, and keeps everything open the way it always was.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/store";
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

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const RECS = [
  { listing_id: "l1", listing_title: "Canon AE-1", type: "specifics",
    label: "Fill in details", reason: "Some fields buyers filter by are still blank.",
    action: "open", priority: 45, rate: null },
  { listing_id: "l2", listing_title: "Hokusai print", type: "specifics",
    label: "Fill in details", reason: "Some fields buyers filter by are still blank.",
    action: "open", priority: 45, rate: null },
];

const STORE = [
  { id: "l1", status: "published", listing: { title: "Canon AE-1", price: 30, currency: "USD" } },
  { id: "l2", status: "published", listing: { title: "Hokusai print", price: 45, currency: "USD" } },
];

function server(userId) {
  const routes = {
    "/api/auth/me": () => ({ user: { id: userId, email: `seller${userId}@example.com` } }),
    "/api/health": () => ({ anthropic_configured: true, ebay_configured: true }),
    "/api/ebay/status": () => ({ connected: true }),
    "/api/ebay/listing-metrics": () => ({
      metrics: { l1: { views: 40, watchers: 3 }, l2: { views: 12, watchers: 1 } },
      traffic_ok: true,
    }),
    "/api/ebay/duplicates": () => ({ groups: [] }),
    "/api/notifications": () => ({ notifications: [], unread: 0, checked: true }),
    "/api/marketplaces": () => ({ marketplaces: [] }),
    "/api/tokens": () => ({ enabled: false, total: 0, packs: [], costs: {} }),
    "/api/insights": () => ({ recommendations: RECS, group_totals: { specifics: 2 } }),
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

let root = null;
let host = null;

async function unmount() {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
}

async function mount(userId = 7) {
  await unmount();
  vi.stubGlobal("fetch", vi.fn(server(userId)));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><Dashboard /></AppProvider></ToastProvider>);
  });
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  return { text: () => host.textContent || "" };
}

/** The disclosure button inside a section heading. */
const fold = (title) => [...host.querySelectorAll("h2 > button[aria-expanded]")]
  .find((b) => (b.textContent || "").startsWith(title));

afterEach(async () => {
  await unmount();
  vi.unstubAllGlobals();
  delete window.matchMedia;
});

describe("Home's folded sections on a phone", () => {
  beforeEach(() => {
    localStorage.clear();
    phoneShell();
  });

  it("starts with the insights and the suggestions folded, saying what is in them", async () => {
    const { text } = await mount();
    const insights = fold("Insights");
    const suggestions = fold("Suggestions");
    expect(insights.getAttribute("aria-expanded")).toBe("false");
    expect(suggestions.getAttribute("aria-expanded")).toBe("false");
    // What each holds, in words, without opening it.
    expect(suggestions.textContent).toContain("2");
    expect(suggestions.textContent).toContain("Finish details");
    expect(insights.textContent).toContain("52 views");
    // And none of it drawn while folded.
    expect(text()).not.toContain("Canon AE-1");
    expect(text()).not.toContain("Traffic · 90 days");
  });

  it("opens on a tap, as a real disclosure", async () => {
    const { text } = await mount();
    const suggestions = fold("Suggestions");
    await act(async () => { suggestions.click(); });
    expect(suggestions.getAttribute("aria-expanded")).toBe("true");
    const region = document.getElementById(suggestions.getAttribute("aria-controls"));
    expect(region).toBeTruthy();
    expect(region.textContent).toContain("Finish details");
    expect(text()).not.toContain("Traffic · 90 days");
  });

  it("remembers an opened section for the same seller, and only for them", async () => {
    await mount(7);
    await act(async () => { fold("Suggestions").click(); });
    expect(JSON.parse(localStorage.getItem("thryft-u:7:home-sections")))
      .toEqual({ suggestions: true });

    await mount(7);
    expect(fold("Suggestions").getAttribute("aria-expanded")).toBe("true");
    expect(fold("Insights").getAttribute("aria-expanded")).toBe("false");

    // Somebody else on the same phone gets their own default.
    await mount(8);
    expect(fold("Suggestions").getAttribute("aria-expanded")).toBe("false");
  });

  it("puts folding a section away again on record too", async () => {
    await mount(7);
    await act(async () => { fold("Insights").click(); });
    await act(async () => { fold("Insights").click(); });
    expect(JSON.parse(localStorage.getItem("thryft-u:7:home-sections")))
      .toEqual({ insights: false });
  });
});

describe("Home's sections on the desktop", () => {
  beforeEach(() => { localStorage.clear(); });

  it("keeps everything open, the way it always was", async () => {
    const { text } = await mount();
    expect(host.querySelector("h2 > button[aria-expanded]")).toBeNull();
    expect(text()).toContain("Suggested actions");
    expect(text()).toContain("Traffic · 90 days");
  });
});
