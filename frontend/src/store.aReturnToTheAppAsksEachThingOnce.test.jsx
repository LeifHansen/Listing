/* Coming back to the app asks the server for each thing once.
 *
 * A return is announced several times in the same moment: the page becomes
 * visible, the window takes focus, and lib/appLifecycle (installed by
 * main.jsx before the first render) turns the page's own signal, or the
 * native shell's resume, into onForeground. The store's refreshes listen to
 * all of them and skip what was read recently, but the stamp that says so is
 * written when the answer lands. So with the lifecycle installed the way the
 * app installs it, one return asked for the bell, the inbox and the token
 * balance twice and for the listings page (up to a few MB) three times. The
 * store's other tests never installed the lifecycle, which is how it passed.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { installAppLifecycle } from "@/lib/appLifecycle";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SELLER = { id: 7, email: "lahey@example.com", display_name: "Jim", role: "user" };

const TABLE = {
  "/api/auth/me": { user: SELLER },
  "/api/health": { anthropic_configured: true },
  "/api/ebay/status": { connected: true, messaging_enabled: true },
  "/api/listings": {
    authed: true, db: { configured: true },
    listings: [{ id: "l1", title: "A trailer park lamp", status: "active" }],
  },
  "/api/notifications": { notifications: [], unread: 0 },
  "/api/messages": { conversations: [], unread: 0, available: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: true, total: 250, packs: [], costs: {} },
  "/api/listing-views": { views: [] },
};

const WATCHED = ["/api/notifications", "/api/messages", "/api/tokens", "/api/listings"];

// Paths that fail the way a dropped connection does.
let unreachable;

// Every answer takes a moment, as it does over a phone's radio: the signals
// of one return all arrive before the first answer does.
const LATENCY_MS = 120;

function respond(path) {
  const failed = unreachable.some((p) => path.startsWith(p));
  const key = Object.keys(TABLE).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  const body = key ? TABLE[key] : null;
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (failed) {
        reject(new TypeError("Failed to fetch"));
        return;
      }
      resolve({
        ok: !!body,
        status: body ? 200 : 404,
        headers: { get: () => "application/json" },
        json: () => Promise.resolve(body || { detail: "Not found" }),
      });
    }, LATENCY_MS);
  });
}

// A reader of the store, as every screen is.
function Probe() {
  useApp();
  return null;
}

// Microtasks only, so this works under fake timers.
async function flush() {
  await act(async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  });
}

async function wait(ms) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await flush();
}

// Exactly the path, so /api/listings is not also counting /api/listing-views.
const asked = (path) => fetch.mock.calls
  .filter(([u]) => String(u).split("?")[0] === path).length;
const counts = () => Object.fromEntries(WATCHED.map((p) => [p, asked(p)]));
const since = (before) => Object.fromEntries(WATCHED.map((p) => [p, asked(p) - before[p]]));
const ONCE_EACH = Object.fromEntries(WATCHED.map((p) => [p, 1]));
const NONE = Object.fromEntries(WATCHED.map((p) => [p, 0]));

function setHidden(hidden) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true, get: () => (hidden ? "hidden" : "visible"),
  });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

let root = null;
let uninstall = () => {};

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><Probe /></AppProvider></ToastProvider>);
  });
  // The launch's reads, and the ones its answers lead to, all land.
  await wait(2000);
}

// What a browser (and the webview) sends when the seller switches away and
// back: the page's visibility both ways, and focus on the way back.
async function leaveThePage() {
  setHidden(true);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
}
async function comeBackToThePage() {
  setHidden(false);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  await wait(2000);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  unreachable = [];
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
  localStorage.clear();
  sessionStorage.clear();
  // The store was mirrored a moment ago, so no import starts at launch.
  localStorage.setItem("thryft-last-store-sync:7", String(Date.now()));
  setHidden(false);
});
afterEach(async () => {
  // Unmount before the lifecycle goes: the uninstaller forgets every
  // listener, the store's included.
  if (root) await act(async () => { root.unmount(); });
  root = null;
  uninstall();
  uninstall = () => {};
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setHidden(false);
  document.body.innerHTML = "";
});

describe("coming back to the app on the web", () => {
  it("asks for the bell, the inbox, the balance and the listings once each", async () => {
    uninstall = installAppLifecycle();
    await mount();
    const before = counts();
    await leaveThePage();
    await wait(5 * 60000);
    expect(since(before)).toEqual(NONE);
    await comeBackToThePage();
    expect(since(before)).toEqual(ONCE_EACH);
  });

  it("asks again on the next return when the last one's reads failed", async () => {
    uninstall = installAppLifecycle();
    await mount();
    unreachable = [...WATCHED];
    await leaveThePage();
    await wait(5 * 60000);
    const before = counts();
    await comeBackToThePage();
    expect(since(before)).toEqual(ONCE_EACH);
    // Nothing landed, so nothing is fresh: the next return asks again, once.
    unreachable = [];
    await leaveThePage();
    await wait(5000);
    const again = counts();
    await comeBackToThePage();
    expect(since(again)).toEqual(ONCE_EACH);
  });
});

describe("coming back to the app in the native shell", () => {
  function nativeShell() {
    const handlers = {};
    const shell = {
      document,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      Capacitor: { Plugins: { App: {
        addListener: (name, fn) => { handlers[name] = fn; return { remove() {} }; },
      } } },
    };
    uninstall = installAppLifecycle(shell);
    return handlers;
  }

  it("asks once each when the page and then the shell say so", async () => {
    const shell = nativeShell();
    await mount();
    const before = counts();
    // Sent home: the shell says inactive, then the page goes hidden.
    await act(async () => { shell.appStateChange({ isActive: false }); });
    await leaveThePage();
    await wait(5 * 60000);
    expect(since(before)).toEqual(NONE);
    // Back: the webview shows the page first, the shell says active after.
    setHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      shell.appStateChange({ isActive: true });
      shell.resume();
    });
    await wait(2000);
    expect(since(before)).toEqual(ONCE_EACH);
  });

  it("asks once each after the app switcher, which hides no page", async () => {
    const shell = nativeShell();
    await mount();
    const before = counts();
    await act(async () => { shell.appStateChange({ isActive: false }); });
    await wait(5 * 60000);
    expect(since(before)).toEqual(NONE);
    await act(async () => { shell.appStateChange({ isActive: true }); });
    await wait(2000);
    expect(since(before)).toEqual(ONCE_EACH);
  });
});
