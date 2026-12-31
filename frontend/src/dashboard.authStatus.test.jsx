/* Home reads the store's own word on whether the server answered.
 *
 * The store says what it knows about the session in `authStatus`:
 * "checking" while /api/auth/me is out, "ready" once it has answered, and
 * "unreachable" when it could not be asked -- in which case `user` is the
 * last account this phone confirmed, kept so the seller's Home does not turn
 * into a stranger's. Home has to draw each of those differently, and the
 * difference that matters is between "nobody is signed in" (offer to log in)
 * and "we could not ask" (say so, and ask again). Getting them mixed up is
 * how a seller with a full store was shown a signed-out Home full of zeros.
 *
 * The store is mocked here so each state can be set exactly; the real
 * store's version of the outage is in dashboard.unreachable.test.jsx.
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
    user: null,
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
    ebay: { connected: false, messaging_enabled: false },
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

const button = (label) => [...host.querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === label);

beforeEach(() => {
  localStorage.clear();
  // Nothing here may reach a server: every state is the store's word.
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
])("Home on %s, by what the store knows", (_, shell) => {
  beforeEach(() => shell());

  it("says the server could not be reached, for the account it last confirmed", async () => {
    const app = storeWith({
      user: SELLER,
      authStatus: "unreachable",
      listingsState: {
        loaded: false, loading: false, authed: true, dbConfigured: true,
        error: "", items: [],
      },
    });
    const { text } = await mount(app);
    expect(text()).toContain("Can’t reach Thryft Shop right now");
    // Still their Home: their name, and no offer to sign in.
    expect(text()).toContain("seller");
    expect(text()).not.toContain("Log in");
    expect(text()).not.toContain("No listings yet");
    expect(text()).not.toMatch(/Active on eBay\s*0/);

    await act(async () => { button("Try again").click(); });
    expect(app.loadAuth).toHaveBeenCalled();
    expect(app.loadListings).toHaveBeenCalled();
  });

  it("waits, without a verdict, while the session is still being checked", async () => {
    const { text } = await mount(storeWith({
      authStatus: "checking",
      listingsState: {
        loaded: false, loading: true, authed: true, dbConfigured: true,
        error: "", items: [],
      },
    }));
    expect(host.querySelector("[aria-busy='true']")).toBeTruthy();
    expect(text()).not.toContain("Log in");
    expect(text()).not.toContain("List your first item");
    expect(text()).not.toContain("Can’t reach");
  });

  it("offers to log in only once the server has said nobody is signed in", async () => {
    const app = storeWith({ authStatus: "ready", user: null });
    const { text } = await mount(app);
    expect(text()).toContain("List your first item");
    const login = button("Log in to save your work");
    expect(login).toBeTruthy();
    await act(async () => { login.click(); });
    expect(app.openAuth).toHaveBeenCalled();
  });
});
