/* An edit the server has not acknowledged survives the app going away.
 *
 * Until the journal (lib/editJournal), an autosaved edit lived in the
 * editor's memory and nowhere else until the server answered. The phone
 * takes the app off the screen whenever it likes and may kill it there; a
 * reload, a crash, a train going into a tunnel did the same. What was typed
 * in that window was simply gone, and with no connection at all every edit
 * was in that window until the editor closed and dropped it.
 *
 * What this pins: an edit typed with the network down is on the device and
 * back in the form after the app is opened again, and goes to the server
 * then; the moment the app leaves the screen writes it down synchronously
 * and tries to send it with a request that outlives the page; "changes
 * retained" is said only when the device really kept them, and otherwise
 * the seller is told the edit is on this screen only; an edit laid back
 * over a listing that changed elsewhere in the meantime is a conflict, not
 * an overwrite; a live listing's edits are offered back, never sent by
 * themselves; and Done never waits on the network when the device holds
 * the edit.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { grantAiConsent } from "@/lib/api";
import { installAppLifecycle } from "@/lib/appLifecycle";
import { installConnectivity } from "@/lib/connectivity";
import { getEdit, GUEST, putEdit } from "@/lib/editJournal";
import { useListingForm, AUTOSAVE_DELAY_MS } from "./useListingForm";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function ok(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  const form = useListingForm();
  useEffect(() => { onValue({ app, form }); });
  return null;
}

const LISTING = {
  title: "Old title", description: "Body", price: 30, quantity: 1,
  condition: "USED_EXCELLENT", category_id: "111", images: ["img_000.jpg"],
};

let mounted = [];
let calls = [];
let network = "up";
let answerPatch = null;
let uninstall = [];

// The server: up, down (no answer at all), or holding a PATCH unanswered.
function stubServer() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const path = String(url);
    const body = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    calls.push({ path, method: opts.method || "GET", body, keepalive: !!opts.keepalive });
    if (network === "down") return Promise.reject(new TypeError("Failed to fetch"));
    if (opts.method === "PATCH") {
      if (answerPatch) return answerPatch(path, body);
      return ok({ ok: true, listing: { ...LISTING, ...body } });
    }
    return ok({});
  }));
}

async function openEditor(session = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  let value = null;
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider><Probe onValue={(v) => { value = v; }} /></AppProvider></ToastProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
  await act(async () => {
    value.app.setSession({ sessionId: "s1", status: "draft", listing: { ...LISTING }, ...session });
  });
  await act(async () => { await Promise.resolve(); });
  grantAiConsent();
  return () => value;
}

// The app going away: every screen unmounted, nothing awaited.
function closeApp() {
  for (const { root, host } of mounted) {
    act(() => root.unmount());
    host.remove();
  }
  mounted = [];
}

async function tick(ms) {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
}

const patches = () => calls.filter((c) => c.method === "PATCH" && c.path === "/api/listings/s1");

function setVisibility(state) {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  network = "up";
  answerPatch = null;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  stubServer();
});

afterEach(() => {
  closeApp();
  for (const u of uninstall) u();
  uninstall = [];
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("an unsent edit and the app going away", () => {
  it("is still there after the app is opened again, and is sent then", async () => {
    network = "down";
    const first = await openEditor();
    await act(async () => { first().form.set("title", "Typed in a tunnel"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(first().form.saveProblem).toBe("offline");
    expect(first().form.saveView).toBe("offline");

    // The app is killed. What survives a reload is storage, and only that.
    // (The editor's last try on the way out still meets no network.)
    closeApp();
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(localStorage.getItem("thryft-edits:guest:s1")).toContain("Typed in a tunnel");

    // Opened again, with the connection back.
    network = "up";
    const again = await openEditor();
    expect(again().form.form.title).toBe("Typed in a tunnel");
    expect(document.body.textContent).toContain("Restored");
    await tick(AUTOSAVE_DELAY_MS + 50);
    const sent = patches().filter((c) => c.body?.title === "Typed in a tunnel");
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(sent.at(-1).body._base).toEqual({ title: "Old title" });
    expect(again().form.saveView).toBe("saved");
    // Acknowledged: nothing left on the device.
    expect(localStorage.getItem("thryft-edits:guest:s1")).toBe(null);
  });

  it("is written down the moment the app leaves the screen, and sent with a request that outlives the page", async () => {
    uninstall.push(installAppLifecycle(window));
    const get = await openEditor();
    await act(async () => { get().form.set("description", "Typed just before the lock button"); });
    // Not yet written, as if the app went the instant the key was pressed.
    localStorage.removeItem("thryft-edits:guest:s1");

    act(() => { setVisibility("hidden"); });
    // Synchronously: no tick, no await between the event and the write.
    expect(localStorage.getItem("thryft-edits:guest:s1")).toContain("Typed just before the lock button");

    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
    const sent = patches();
    expect(sent).toHaveLength(1);
    expect(sent[0].keepalive).toBe(true);
    expect(sent[0].body.description).toBe("Typed just before the lock button");
  });

  it("says changes are retained only when the device kept them, and otherwise that they are on this screen only", async () => {
    network = "down";
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    const get = await openEditor();
    await act(async () => { get().form.set("title", "Nowhere to keep this"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveProblem).toBe("offline");
    expect(get().form.retained).toBe(false);
    expect(get().form.saveView).toBe("failed");
    expect(get().form.saveReason).toMatch(/only on this screen/i);
  });

  it("is retried when the app comes back to the screen", async () => {
    uninstall.push(installAppLifecycle(window));
    network = "down";
    const get = await openEditor();
    await act(async () => { get().form.set("title", "Sent on the way back"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveProblem).toBe("offline");
    act(() => { setVisibility("hidden"); });
    await tick(0);
    const before = patches().length;

    network = "up";
    act(() => { setVisibility("visible"); });
    await tick(0);
    expect(patches().length).toBeGreaterThan(before);
    expect(get().form.saveView).toBe("saved");
  });
});

describe("an unsent edit laid back over the listing", () => {
  it("goes back into the form, and to the server, when the listing still holds what it was made over", async () => {
    putEdit(GUEST, "s1", { base: { title: "Old title" }, mine: { title: "From last night" } });
    const get = await openEditor();
    expect(get().form.form.title).toBe("From last night");
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches()).toHaveLength(1);
    expect(patches()[0].body).toEqual({ title: "From last night", _base: { title: "Old title" } });
  });

  it("is a conflict, not an overwrite, when the listing changed elsewhere meanwhile", async () => {
    putEdit(GUEST, "s1", { base: { title: "Old title" }, mine: { title: "From last night" } });
    const get = await openEditor({ listing: { ...LISTING, title: "Changed on the desktop" } });
    expect(get().form.editConflicts).toEqual([{
      field: "title", label: "Title", mine: "From last night", theirs: "Changed on the desktop",
    }]);
    expect(get().form.saveView).toBe("conflict");
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches()).toHaveLength(0);
    // Still on the device, conflict and all, until the seller settles it.
    expect(getEdit(GUEST, "s1").mine).toEqual({ title: "From last night" });
  });

  it("is dropped when the server already holds it", async () => {
    putEdit(GUEST, "s1", { base: { title: "Old title" }, mine: { title: "Already there" } });
    const get = await openEditor({ listing: { ...LISTING, title: "Already there" } });
    expect(get().form.form.title).toBe("Already there");
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches()).toHaveLength(0);
    expect(getEdit(GUEST, "s1")).toBe(null);
  });

  it("is offered back on a live listing, and never sent by itself", async () => {
    putEdit(GUEST, "s1", { base: { price: 30 }, mine: { price: 25 }, live: true });
    const get = await openEditor({ status: "published" });
    expect(get().form.form.price).toBe(30);
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches()).toHaveLength(0);
    const put = [...document.querySelectorAll("button")]
      .find((b) => b.textContent === "Put them back");
    expect(put).toBeTruthy();
    await act(async () => { put.click(); });
    expect(String(get().form.form.price)).toBe("25");
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches()).toHaveLength(0);
  });

  it("is put back on a live listing as a conflict where the listing was revised elsewhere since", async () => {
    // The price was 30 when this device changed it to 25, and has been
    // revised to 35 since (Seller Hub, the desktop). Put back silently, the
    // 25 would go to eBay over the 35 with the next Update Live Listing.
    putEdit(GUEST, "s1", {
      base: { title: "Old title", price: 30 },
      mine: { title: "Typed on the bus", price: 25 },
      live: true,
    });
    const get = await openEditor({ status: "published", listing: { ...LISTING, price: 35 } });
    const put = [...document.querySelectorAll("button")]
      .find((b) => b.textContent === "Put them back");
    await act(async () => { put.click(); });

    expect(get().form.form.title).toBe("Typed on the bus");
    expect(String(get().form.form.price)).toBe("25");
    expect(get().form.editConflicts).toEqual([
      expect.objectContaining({ field: "price", label: "Price", theirs: 35 }),
    ]);
    expect(document.body.textContent).toContain("Price was changed on another device since");
  });

  it("belongs to the account that typed it, and is not shown to anyone else", async () => {
    putEdit("someone-else", "s1", { base: { title: "Old title" }, mine: { title: "Not yours" } });
    const get = await openEditor();
    expect(get().form.form.title).toBe("Old title");
  });
});

describe("leaving the editor", () => {
  it("returns at once when the device holds the edit, and the save carries on", async () => {
    let release;
    answerPatch = (path, body) => new Promise((r) => {
      release = () => r(ok({ ok: true, listing: { ...LISTING, ...body } }));
    }).then((x) => x);
    const get = await openEditor();
    await act(async () => { get().form.set("title", "Done pressed straight away"); });
    let closed = null;
    await act(async () => { closed = await get().form.closeEditor(); });
    expect(closed).toEqual({ saved: false, retained: true });
    expect(patches()).toHaveLength(1);
    await act(async () => { release(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(get().form.saveView).toBe("saved");
  });

  it("waits no longer than it was given when the device could not keep the edit", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    answerPatch = () => new Promise(() => {});   // a server that never answers
    const get = await openEditor();
    await act(async () => { get().form.set("title", "Nowhere to keep this"); });
    let closed = null;
    act(() => { get().form.closeEditor({ maxWaitMs: 2500 }).then((r) => { closed = r; }); });
    await tick(2000);
    expect(closed).toBe(null);
    await tick(600);
    expect(closed).toEqual({ saved: false, retained: false });
  });

  it("returns at once with nothing to send", async () => {
    const get = await openEditor();
    let closed = null;
    await act(async () => { closed = await get().form.closeEditor(); });
    expect(closed).toEqual({ saved: true, retained: true });
    expect(patches()).toHaveLength(0);
  });

  it("asks the server what changed when the app comes back after a while", async () => {
    uninstall.push(installAppLifecycle(window));
    uninstall.push(installConnectivity(window));
    const get = await openEditor();
    act(() => { setVisibility("hidden"); });
    await tick(2 * 60 * 1000);
    const fetchGet = vi.fn(() => ok({ id: "s1", status: "draft",
      listing: { ...LISTING, description: "Changed on the desktop" } }));
    vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
      if (String(url) === "/api/listings/s1" && !opts.method) return fetchGet();
      return ok({});
    }));
    act(() => { setVisibility("visible"); });
    await tick(0);
    expect(fetchGet).toHaveBeenCalled();
    expect(get().form.form.description).toBe("Changed on the desktop");
  });
});
