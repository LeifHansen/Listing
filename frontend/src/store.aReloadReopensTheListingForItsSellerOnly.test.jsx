/* A reload puts the open listing back -- for the seller it was open for.
 *
 * The shell remembers which listing was open and asks the store to reopen it
 * after a reload (shell-nav SH-13). The store cannot just open it at once:
 * the first moments of a launch do not yet know who is signed in, a
 * different seller may be, the listing may have been deleted from another
 * device, and the seller may already have tapped something else. So
 * `restoreListing` waits for the server to confirm the account, opens the
 * listing only for the seller it was saved for and only if nothing else was
 * opened meanwhile, and says nothing if it is gone.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let table;
let releaseAuth;

function answer(status, body) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  });
}

function respond(url) {
  const path = String(url);
  if (path === "/api/auth/me") {
    // Held, so the test can ask for the restore while the launch is still asking.
    return new Promise((resolve) => { releaseAuth = () => resolve(answer(200, table.me)); });
  }
  const key = Object.keys(table).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  if (!key) return answer(404, { detail: "Not found" });
  const body = table[key];
  return body && body.refuse ? answer(body.refuse, { detail: "Listing not found" }) : answer(200, body);
}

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
        <AppProvider><Probe onValue={(v) => { app = v; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  return () => app;
}

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function answerWhoIsSignedIn() {
  await act(async () => { releaseAuth(); });
  await settle();
}

const opened = (id) => fetch.mock.calls.filter(([u]) => String(u) === `/api/listings/${id}`).length;

beforeEach(() => {
  table = {
    me: { user: { id: 7, email: "lahey@example.com" } },
    "/api/listings/l1": { id: "l1", status: "draft", listing: { title: "A trailer park lamp" } },
    "/api/listings/l2": { id: "l2", status: "draft", listing: { title: "A shopping cart" } },
    "/api/listings": { authed: true, db: { configured: true }, listings: [] },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/marketplaces": { marketplaces: [] },
    "/api/notifications": { notifications: [], unread: 0 },
    "/api/listing-views": { views: [] },
  };
  vi.stubGlobal("fetch", vi.fn(respond));
  localStorage.clear();
});
afterEach(async () => {
  for (const r of roots) await act(async () => { r.unmount(); });
  roots = [];
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("reopening the listing after a reload", () => {
  it("waits for the server to confirm the seller, then opens it", async () => {
    const get = await mount();
    await act(async () => { get().restoreListing("l1", { account: 7 }); });
    await settle();
    expect(opened("l1")).toBe(0);
    await answerWhoIsSignedIn();
    expect(opened("l1")).toBe(1);
    expect(get().session).toEqual(expect.objectContaining({ sessionId: "l1" }));
  });

  it("does not open it for a different seller", async () => {
    table.me = { user: { id: 8, email: "randy@example.com" } };
    const get = await mount();
    await act(async () => { get().restoreListing("l1", { account: 7 }); });
    await answerWhoIsSignedIn();
    expect(opened("l1")).toBe(0);
    expect(get().session).toBe(null);
  });

  it("gives way to a listing the seller opened while the launch was asking", async () => {
    const get = await mount();
    await act(async () => { get().restoreListing("l1", { account: 7 }); });
    await act(async () => { await get().openListing("l2"); });
    await answerWhoIsSignedIn();
    expect(opened("l1")).toBe(0);
    expect(get().session).toEqual(expect.objectContaining({ sessionId: "l2" }));
  });

  it("says nothing when the listing has gone meanwhile", async () => {
    table["/api/listings/l1"] = { refuse: 404 };
    const get = await mount();
    await act(async () => { get().restoreListing("l1", { account: 7 }); });
    await answerWhoIsSignedIn();
    expect(opened("l1")).toBe(1);
    expect(document.body.textContent).not.toContain("Couldn't open listing");
    expect(get().session).toBe(null);
  });
});
