/* The browser's Back button goes to the previous screen, not out of the app.
 *
 * Every screen is a piece of state behind one URL, so until lib/back the
 * browser had a single history entry for the whole app: Back from three
 * screens deep landed on whatever site came before. Now a tap on the nav is
 * a history entry, and Back (a popstate, which jsdom fires a task after
 * history.back(), like a browser) puts the screen before it up — down to the
 * dashboard the app opened on, where the browser is left to leave.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = {
  "/api/auth/me": { user: { id: "u1", email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: false },
  "/api/ebay/status": { connected: false },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/insights": { recommendations: [] },
  "/api/listings": {
    authed: true, db: { configured: true, connected: true }, listings: [],
  },
};

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const server = (url) => {
  const path = String(url);
  const key = Object.keys(BASE).find((k) => path.startsWith(k));
  return key ? json(BASE[key]) : json({ detail: "Not found" }, 404);
};

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

// Where the app is in the history is module state in lib/back, as it is in
// a page: each test is its own page load, so each gets fresh modules.
async function mount() {
  vi.resetModules();
  const { installScreenHistory } = await import("@/lib/back");
  uninstall = installScreenHistory();
  const { default: App, ROUTES } = await import("@/App");
  // The screens are files of their own, fetched once the app is idle
  // (lib/lazyRoute); here they are fetched first, so what is pinned is
  // where Back goes and not how long a busy machine takes to import a file.
  await Promise.all(Object.values(ROUTES).map((r) => r.preload()));
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(<App />); });
  await tick();
  return { root, host };
}

/** A sidebar/bottom-nav button by its label. */
function navButton(host, label) {
  return [...host.querySelectorAll("nav button")]
    .find((b) => (b.textContent || "").trim().startsWith(label));
}

const tap = (el) => act(() => el.click());
const onScreen = (host, text) => (host.textContent || "").includes(text);

let root, host, uninstall = () => {};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(server));
  history.replaceState(null, "", "/");
});

afterEach(async () => {
  if (root) await act(() => root.unmount());
  root = null;
  host?.remove();
  uninstall();
  uninstall = () => {};
  vi.unstubAllGlobals();
});

describe("the browser's Back button", () => {
  it("walks back through the screens that were opened, down to the dashboard", async () => {
    ({ root, host } = await mount());
    const home = navButton(host, "Home");
    expect(home).toBeTruthy();

    await tap(navButton(host, "Manage"));
    expect(onScreen(host, "Active")).toBe(true);
    await tap(navButton(host, "Account"));
    expect(onScreen(host, "Account & settings")).toBe(true);
    expect(history.state).toEqual({ screen: { view: "settings", depth: 2 } });

    history.back();
    await tick();
    // Manage, not the dashboard: Back is the previous screen, not Home.
    expect(onScreen(host, "Active")).toBe(true);
    expect(history.state).toEqual({ screen: { view: "manage", depth: 1 } });

    history.back();
    await tick();
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 0 } });
    // Home's own mark: the nav highlights it (aria-current).
    expect(home.getAttribute("aria-current")).toBeTruthy();
  });

  it("a reload opens on the screen that was showing, not the dashboard", async () => {
    // What the browser hands a reloaded page: the entry's state, intact.
    history.replaceState({ screen: { view: "settings", depth: 1 } }, "", "/");
    ({ root, host } = await mount());
    expect(onScreen(host, "Account & settings")).toBe(true);
    expect(navButton(host, "Account").getAttribute("aria-current")).toBeTruthy();
    expect(history.state).toEqual({ screen: { view: "settings", depth: 1 } });
  });

  it("closes an open dialog first and stays on the screen", async () => {
    ({ root, host } = await mount());
    await tap(navButton(host, "Account"));
    // Any dialog will do: a bare role=dialog is what the chain looks for.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    const keys = [];
    const onKey = (e) => keys.push(e.key);
    window.addEventListener("keydown", onKey);
    history.back();
    await tick();
    window.removeEventListener("keydown", onKey);
    dialog.remove();
    expect(keys).toEqual(["Escape"]);
    expect(onScreen(host, "Account & settings")).toBe(true);
    expect(history.state).toEqual({ screen: { view: "settings", depth: 1 } });
  });
});
