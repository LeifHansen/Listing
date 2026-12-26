/* A job the seller started carries on when the app goes away, and so does
 * the app's watch over it.
 *
 * A phone takes the app off the screen all the time, and may kill it there.
 * The store's watchers used to be the weak link: a store import or the AI
 * writing a split was watched by a loop that died with the page, so after a
 * reload nothing said the job was running or how it ended. The bulk
 * heartbeat and the bell polled on while nobody could see them, waking the
 * radio for a banner in the app switcher. And the import's forty-minute
 * deadline ran on the wall clock, so an hour with the phone locked declared
 * a sync that was still going "taking longer than expected" -- as did eight
 * reads in a tunnel with no network at all.
 *
 * Now running jobs are written down under the seller and watched again when
 * the next launch confirms it is them; the polls rest while the app is away
 * (the page hidden, or the native shell paused) and read at once on return
 * when what they hold has gone stale; and the deadline counts only time the
 * app was running.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { reportDevice, reportReachable } from "@/lib/connectivity";
import { installAppLifecycle } from "@/lib/appLifecycle";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SELLER = { id: 7, email: "lahey@example.com", display_name: "Jim", role: "user" };

const BASE = {
  "/api/auth/me": { user: SELLER },
  "/api/health": { anthropic_configured: true },
  "/api/ebay/status": { connected: false },
  "/api/listings": {
    authed: true, db: { configured: true },
    listings: [{ id: "l1", title: "A trailer park lamp", status: "active" }],
  },
  "/api/notifications": { notifications: [], unread: 0 },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: true, total: 250, packs: [], costs: {} },
  "/api/listing-views": { views: [] },
};

let table;
// Paths that fail the way a dropped connection does.
let unreachable;

function respond(path) {
  if (unreachable.some((p) => path.startsWith(p))) {
    return Promise.reject(new TypeError("Failed to fetch"));
  }
  // Longest prefix first, so a job's own route wins over its family's.
  const key = Object.keys(table).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  const body = key ? table[key] : null;
  return Promise.resolve({
    ok: !!body,
    status: body ? 200 : 404,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body || { detail: "Not found" }),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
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

// Every root a test mounted, unmounted after it whatever happened: a store
// left mounted by a failing test would go on answering the next test's
// visibility events.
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
        <AppProvider><Probe onValue={(v) => { app = v; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  await flush();
  return { root, host, get: () => app };
}

const asked = (path) => fetch.mock.calls.filter(([u]) => String(u).startsWith(path)).length;

function setHidden(hidden) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

async function leave() {
  setHidden(true);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
}

async function comeBack() {
  setHidden(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await flush();
}

// This device last had seller 7 signed in.
function rememberSeller() {
  localStorage.setItem("thryft-account", JSON.stringify(SELLER));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  table = { ...BASE };
  unreachable = [];
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
  localStorage.clear();
  sessionStorage.clear();
  setHidden(false);
});
afterEach(async () => {
  for (const r of roots) await act(async () => { r.unmount(); });
  roots = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  reportDevice(true);
  reportReachable();
  setHidden(false);
  document.body.innerHTML = "";
});

describe("a store import that was running when the app went", () => {
  it("is watched again when the same seller's launch is confirmed, and the screen catches up when it ends", async () => {
    rememberSeller();
    localStorage.setItem("thryft-u:7:import", JSON.stringify({ jobId: "imp-1", at: Date.now() }));
    table["/api/ebay/import-status/imp-1"] = {
      done: false, phase: "listing", current: 3, total_items: 10,
    };
    const { get } = await mount();
    expect(get().storeSync.syncing).toBe(true);

    await wait(2000);
    expect(get().storeSync.progress).toEqual({ phase: "listing", done: 3, total: 10 });

    table["/api/ebay/import-status/imp-1"] = {
      done: true, phase: "done", found: 10, imported: 10, updated: 0,
    };
    const listingsBefore = asked("/api/listings");
    await wait(2000);
    expect(get().storeSync).toEqual(expect.objectContaining({ syncing: false, error: null }));
    expect(asked("/api/listings")).toBe(listingsBefore + 1);
    expect(localStorage.getItem("thryft-u:7:import")).toBe(null);
  });

  it("is not watched for a different seller, and goes with the rest of the last one's data", async () => {
    rememberSeller();
    localStorage.setItem("thryft-u:7:import", JSON.stringify({ jobId: "imp-1", at: Date.now() }));
    table["/api/auth/me"] = { user: { id: 8, email: "randy@example.com" } };
    table["/api/ebay/import-status/imp-1"] = { done: false, phase: "listing" };
    const { get } = await mount();
    await wait(5000);
    expect(asked("/api/ebay/import-status")).toBe(0);
    expect(get().storeSync.syncing).toBe(false);
    expect(localStorage.getItem("thryft-u:7:import")).toBe(null);
  });

  it("is not brought back once it is hours old", async () => {
    rememberSeller();
    localStorage.setItem("thryft-u:7:import",
      JSON.stringify({ jobId: "imp-1", at: Date.now() - 3 * 60 * 60 * 1000 }));
    table["/api/ebay/import-status/imp-1"] = { done: false, phase: "listing" };
    const { get } = await mount();
    await wait(5000);
    expect(asked("/api/ebay/import-status")).toBe(0);
    expect(get().storeSync.syncing).toBe(false);
    expect(localStorage.getItem("thryft-u:7:import")).toBe(null);
  });
});

describe("watching an import", () => {
  async function watching() {
    rememberSeller();
    localStorage.setItem("thryft-u:7:import", JSON.stringify({ jobId: "imp-1", at: Date.now() }));
    table["/api/ebay/import-status/imp-1"] = {
      done: false, phase: "listing", current: 1, total_items: 10,
    };
    return mount();
  }

  it("does not read progress while the app is away, and reads it at once on return", async () => {
    const { get } = await watching();
    await leave();
    await wait(30000);
    expect(asked("/api/ebay/import-status")).toBe(0);
    await comeBack();
    expect(asked("/api/ebay/import-status")).toBe(1);
    expect(get().storeSync.progress).toEqual({ phase: "listing", done: 1, total: 10 });
  });

  it("does not count an hour with the phone locked against its deadline", async () => {
    const { get } = await watching();
    await wait(2000);
    expect(asked("/api/ebay/import-status")).toBe(1);
    // A locked phone: the clock moves on and no timer runs at all.
    await act(async () => { vi.setSystemTime(Date.now() + 60 * 60 * 1000); });
    table["/api/ebay/import-status/imp-1"] = { done: true, phase: "done", imported: 10 };
    await wait(2000);
    expect(get().storeSync).toEqual(expect.objectContaining({ syncing: false, error: null }));
  });

  it("still gives up on a job that stalls while the seller watches", async () => {
    const { get } = await watching();
    // Forty minutes of "not done" with the app open, a read every 2 s.
    for (let i = 0; i < 41; i += 1) await wait(60000);
    expect(get().storeSync.error).toMatch(/taking longer than expected/);
    expect(get().storeSync.syncing).toBe(false);
  });

  it("does not give up over reads made with no network on the phone", async () => {
    const { get } = await watching();
    await act(async () => { reportDevice(false); });
    unreachable = ["/api/ebay/import-status"];
    const before = asked("/api/ebay/import-status");
    // Twelve rounds with no network: the request layer refuses each read
    // before it leaves the phone (lib/api, kind "offline"), and none of them
    // counts towards the eight failed reads that end the watch.
    await wait(2000 * 12);
    expect(asked("/api/ebay/import-status")).toBe(before);
    expect(get().storeSync).toEqual(expect.objectContaining({ syncing: true, error: null }));

    await act(async () => { reportDevice(true); });
    unreachable = [];
    table["/api/ebay/import-status/imp-1"] = { done: true, phase: "done", imported: 10 };
    await wait(2000);
    expect(get().storeSync).toEqual(expect.objectContaining({ syncing: false, error: null }));
  });
});

describe("the AI writing a split when the app went", () => {
  it("is watched again on the same seller's next launch, and the seller is told how it went", async () => {
    rememberSeller();
    localStorage.setItem("thryft-u:7:splits",
      JSON.stringify([{ jobs: ["j1", "j2"], at: Date.now() }]));
    table["/api/bulk/status/j1"] = { done: true, result: {} };
    table["/api/bulk/status/j2"] = { done: true, result: {} };
    const { host } = await mount();
    await wait(0);
    expect(host.ownerDocument.body.textContent).toContain("Both listings are written");
    // Once for the launch, once more for the drafts the split made.
    expect(asked("/api/listings")).toBe(2);
    expect(localStorage.getItem("thryft-u:7:splits")).toBe(null);
  });

  it("is written down while it runs, and crossed off when it ends", async () => {
    rememberSeller();
    localStorage.setItem("thryft-ai-consent", "yes");
    table["/api/listings/l1/split"] = { photos: 2, jobs: { a: "j1" } };
    table["/api/bulk/status/j1"] = { done: false, phase: "identifying" };
    const { get } = await mount();
    await act(async () => { await get().splitListing("l1", { names: ["a.jpg", "b.jpg"] }); });
    const kept = JSON.parse(localStorage.getItem("thryft-u:7:splits"));
    expect(kept).toEqual([expect.objectContaining({ jobs: ["j1"] })]);
    table["/api/bulk/status/j1"] = { done: true, result: {} };
    await wait(1500);
    expect(localStorage.getItem("thryft-u:7:splits")).toBe(null);
  });
});

describe("the polls while the app is away", () => {
  it("the batch heartbeat is silent while the page is hidden, and beats at once on return", async () => {
    rememberSeller();
    localStorage.setItem("thryft-u:7:bulk", JSON.stringify({ jobId: "job-1" }));
    table["/api/bulk/status/job-1/brief"] = { done: false, phase: "identifying" };
    await mount();
    await leave();
    await wait(60000);
    expect(asked("/api/bulk/status/job-1")).toBe(0);
    await comeBack();
    expect(asked("/api/bulk/status/job-1")).toBe(1);
  });

  it("the batch heartbeat follows the native shell's pause and resume, which hide no page", async () => {
    const handlers = {};
    const shell = {
      document,
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      Capacitor: { Plugins: { App: {
        addListener: (name, fn) => { handlers[name] = fn; return { remove() {} }; },
      } } },
    };
    const uninstall = installAppLifecycle(shell);
    rememberSeller();
    localStorage.setItem("thryft-u:7:bulk", JSON.stringify({ jobId: "job-1" }));
    table["/api/bulk/status/job-1/brief"] = { done: false, phase: "identifying" };
    await mount();
    await act(async () => { handlers.pause(); });
    await wait(60000);
    expect(asked("/api/bulk/status/job-1")).toBe(0);
    await act(async () => { handlers.resume(); });
    await flush();
    expect(asked("/api/bulk/status/job-1")).toBe(1);
    uninstall();
  });

  it("the bell is not read while the app is away, and a return re-reads it only once it has gone stale", async () => {
    rememberSeller();
    await mount();
    const reads = () => asked("/api/notifications");
    const atStart = reads();
    // Back within seconds: what the bell holds is still the news.
    await leave();
    await wait(5000);
    await comeBack();
    expect(reads()).toBe(atStart);
    // Away for minutes: no reads while away, one on the way back.
    await leave();
    await wait(5 * 60000);
    expect(reads()).toBe(atStart);
    await comeBack();
    expect(reads()).toBe(atStart + 1);
  });

  it("the token balance is re-read on return only once it could have changed", async () => {
    rememberSeller();
    await mount();
    const reads = () => asked("/api/tokens");
    const atStart = reads();
    await leave();
    await wait(5000);
    await comeBack();
    expect(reads()).toBe(atStart);
    await leave();
    await wait(60000);
    await comeBack();
    expect(reads()).toBe(atStart + 1);
  });
});
