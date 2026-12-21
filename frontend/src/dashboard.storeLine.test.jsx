/* The line under Home's greeting says, in words a seller can see, how far
 * to trust the store below it, and every state of it that asks for
 * something is a button that does it.
 *
 * A partial sync -- a big store re-checked a batch at a time -- kept its
 * explanation in a `title` tooltip, which nothing with a touch screen can
 * open: the seller saw "checked in batches" and never why. The eBay prompt
 * and the retry after a failed sync are the line's two requests; each has
 * to be a real control that goes straight to the thing, not directions to
 * another screen.
 *
 * The store is mocked so each state can be set exactly.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const store = vi.hoisted(() => ({ value: null }));
vi.mock("@/store", () => ({ useApp: () => store.value }));

const { Dashboard } = await import("@/views/Dashboard");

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

const SELLER = { id: 7, email: "seller@example.com" };

function storeWith(overrides) {
  return {
    user: SELLER,
    authStatus: "ready",
    listingsState: {
      loaded: true, loading: false, authed: true, dbConfigured: true,
      error: "", items: [],
    },
    loadListings: vi.fn(),
    loadAuth: vi.fn(),
    openAuth: vi.fn(),
    startNew: vi.fn(),
    openListing: vi.fn(),
    setView: vi.fn(),
    openSettings: vi.fn(),
    openListings: vi.fn(),
    openMessages: vi.fn(),
    session: null,
    deleteListing: vi.fn(),
    rotateListingPhoto: vi.fn(),
    metricsById: {},
    metricsStatus: { trafficOk: false, needsReconnect: false },
    ebay: { connected: true, messaging_enabled: false },
    loadEbayStatus: vi.fn(),
    messages: { conversations: [], unread: 0, available: false, loaded: false },
    activeBulk: null,
    bulkRetry: null,
    storeSync: { syncing: false, error: "", progress: null, partial: false },
    syncStore: vi.fn(),
    tokens: { enabled: false, total: 0, costs: {} },
    loadTokens: vi.fn(),
    ...overrides,
  };
}

let root = null;
let host = null;

async function mount(value) {
  store.value = value;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><Dashboard /></ToastProvider>);
  });
  return { text: () => host.textContent || "" };
}

/** The button whose own words start with `label`. */
const button = (label) => [...host.querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim().startsWith(label));

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("no network in this test"))));
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  delete window.matchMedia;
});

describe.each([
  ["the phone", phoneShell],
  ["the desktop", () => {}],
])("the store line on %s", (_, shell) => {
  beforeEach(() => shell());

  it("says why a big store is checked in batches, on the screen and not in a tooltip", async () => {
    const { text } = await mount(storeWith({
      storeSync: { syncing: false, error: "", progress: null, partial: true },
    }));
    expect(text()).toContain("Mirroring your eBay store — checked in batches");
    expect(text()).toContain("re-checked a batch at a time");
    const tooltips = [...host.querySelectorAll("[title]")]
      .map((el) => el.getAttribute("title"))
      .filter((t) => /batch/i.test(t));
    expect(tooltips).toEqual([]);
  });

  it("asks to connect eBay with a button that opens the eBay settings", async () => {
    const app = storeWith({ ebay: { connected: false, messaging_enabled: false } });
    await mount(app);
    const connect = button("Connect eBay to see your store here");
    expect(connect).toBeTruthy();
    await act(async () => { connect.click(); });
    expect(app.openSettings).toHaveBeenCalledWith("ebay-account");
  });

  it("offers to try a failed sync again, right on the line", async () => {
    const app = storeWith({
      storeSync: { syncing: false, error: "eBay timed out", progress: null, partial: false },
    });
    const { text } = await mount(app);
    expect(text()).toContain("Store sync hit a snag.");
    const line = [...host.querySelectorAll("p")]
      .find((p) => (p.textContent || "").includes("Store sync hit a snag."));
    const retry = [...line.parentElement.querySelectorAll("button")]
      .find((b) => (b.textContent || "").trim() === "Try again");
    expect(retry).toBeTruthy();
    await act(async () => { retry.click(); });
    expect(app.syncStore).toHaveBeenCalledWith({ force: true });
  });
});
