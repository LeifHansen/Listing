/* A write whose answer was lost is not a write that failed.
 *
 * When the connection drops after a request has left, the browser cannot
 * tell whether the server did the work: lib/api.js marks such an error
 * `unknownOutcome`, and its sentence already says "may still have gone
 * through". The store's own writes ignored the flag and put "Couldn't
 * delete:" (or "Bulk upload failed:") in front of that sentence, which is a
 * failure stated as fact -- and the seller's natural next step, doing it
 * again, deletes nothing, sends the buyer the same message twice, or uploads
 * a second batch of the same photos.
 *
 * Now the store asks before it answers: is the listing still there, did the
 * message land in the thread. What it cannot check it says it cannot
 * confirm. A bulk upload carries a client reference, the same for a retry of
 * the same pile, so the server can tell a retry from a second batch. And the
 * edit journal hears about every delete, modules holding a seller's things
 * in memory about every session end.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal()),
  // No canvas in jsdom: the pile goes up as it is.
  downscaleAllForUpload: async (files) => files,
}));

const { AppProvider, useApp, editJournalSeam, onSessionEnd } = await import("@/store");
const { ToastProvider } = await import("@/components/ui/Toaster");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "lahey@example.com" } },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/marketplaces": { marketplaces: [] },
  "/api/notifications": { notifications: [], unread: 0 },
  "/api/listing-views": { views: [] },
  "/api/ebay/status": { connected: true, messaging_enabled: true },
  "/api/messages": { conversations: [], unread: 0, available: true },
  "/api/listings": {
    authed: true, db: { configured: true },
    listings: [{ id: "l1", title: "A trailer park lamp", status: "draft" }],
  },
};

// method + path prefix -> what happens: a body (200), { refuse, detail } (the
// server says no with that status), or "drop" (the connection goes after the
// request has left).
let routes;

function answer(status, body) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  });
}

function respond(url, opts = {}) {
  const path = String(url);
  const method = (opts.method || "GET").toUpperCase();
  const key = Object.keys(routes).sort((a, b) => b.length - a.length)
    .find((k) => `${method} ${path}`.startsWith(k));
  if (key) {
    const r = routes[key];
    if (r === "drop") return Promise.reject(new TypeError("Failed to fetch"));
    if (r && r.refuse) return answer(r.refuse, { detail: r.detail || "No." });
    return answer(200, r);
  }
  const base = Object.keys(BASE).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  return base ? answer(200, BASE[base]) : answer(404, { detail: "Not found" });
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
  await settle();
  return () => app;
}

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const said = () => document.body.textContent;
const ids = (get) => get().listingsState.items.map((i) => i.id);

beforeEach(() => {
  routes = {};
  vi.stubGlobal("fetch", vi.fn(respond));
  localStorage.clear();
  localStorage.setItem("thryft-ai-consent", "yes");
});
afterEach(async () => {
  for (const r of roots) await act(async () => { r.unmount(); });
  roots = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("deleting a listing when the answer is lost", () => {
  it("reports the delete when the listing turns out to be gone", async () => {
    routes["DELETE /api/listings/l1"] = "drop";
    routes["GET /api/listings/l1"] = { refuse: 404, detail: "Listing not found" };
    const get = await mount();
    await act(async () => { await get().deleteListing("l1"); });
    expect(said()).toContain("Listing deleted.");
    expect(said()).not.toContain("Couldn't delete");
    expect(ids(get)).toEqual([]);
  });

  it("says it is still there when it is", async () => {
    routes["DELETE /api/listings/l1"] = "drop";
    routes["GET /api/listings/l1"] = { id: "l1", status: "draft" };
    const get = await mount();
    await act(async () => { await get().deleteListing("l1"); });
    expect(said()).toContain("it's still in your listings");
    expect(ids(get)).toEqual(["l1"]);
  });

  it("says it could not confirm, and claims neither, when it cannot ask", async () => {
    routes["DELETE /api/listings/l1"] = "drop";
    routes["GET /api/listings/l1"] = "drop";
    const get = await mount();
    await act(async () => { await get().deleteListing("l1"); });
    expect(said()).toContain("We couldn't confirm the delete");
    expect(said()).not.toContain("Listing deleted.");
    expect(ids(get)).toEqual(["l1"]);
  });

  it("still calls a refusal a failure", async () => {
    routes["DELETE /api/listings/l1"] = { refuse: 409, detail: "It's live on eBay — end it first." };
    const get = await mount();
    await act(async () => { await get().deleteListing("l1"); });
    expect(said()).toContain("Couldn't delete: It's live on eBay");
  });

  it("tells the edit journal the listing is gone", async () => {
    const seen = [];
    vi.spyOn(editJournalSeam, "listingDeleted").mockImplementation((uid, id) => { seen.push([uid, id]); });
    routes["DELETE /api/listings/l1"] = { ok: true };
    const get = await mount();
    await act(async () => { await get().deleteListing("l1"); });
    expect(seen).toEqual([[7, "l1"]]);
  });
});

describe("a buyer message whose answer is lost", () => {
  async function sending(threadAfter) {
    routes["POST /api/messages/send"] = "drop";
    routes["GET /api/messages/c1"] = threadAfter;
    const get = await mount();
    let sent;
    await act(async () => { sent = await get().sendMessage("c1", "Still available?"); });
    return { get, sent };
  }

  it("shows as sent when it landed in the thread", async () => {
    const { get, sent } = await sending({ messages: [
      { id: "m9", from_me: true, text: "Still available?", sent_at: "2026-12-20T10:00:00Z" },
    ] });
    expect(sent).toBe(true);
    expect(get().threads.c1.messages).toEqual([
      expect.objectContaining({ id: "m9", text: "Still available?" }),
    ]);
  });

  it("shows as sent when the thread has it with the spacing the server keeps", async () => {
    routes["POST /api/messages/send"] = "drop";
    routes["GET /api/messages/c1"] = { messages: [
      { id: "m9", from_me: true, text: "Still available?\nYes, $20 firm.", sent_at: "2026-12-20T10:00:00Z" },
    ] };
    const get = await mount();
    let sent;
    await act(async () => {
      sent = await get().sendMessage("c1", "Still available?  \n  Yes,  $20 firm.");
    });
    expect(sent).toBe(true);
    expect(get().threads.c1.messages).toEqual([expect.objectContaining({ id: "m9" })]);
  });

  // Changed on review: this used to be "marked not sent". The thread is read
  // back from the marketplace, which can lag a send, so a message missing
  // from it may still reach the buyer, and "not sent" invites a second copy.
  it("stays unconfirmed when the thread does not have it yet", async () => {
    const { get, sent } = await sending({ messages: [] });
    expect(sent).toBe(false);
    expect(get().threads.c1.messages).toEqual([
      expect.objectContaining({ failed: true, unconfirmed: true }),
    ]);
  });

  it("is marked unconfirmed when the thread cannot be read either", async () => {
    const { get, sent } = await sending("drop");
    expect(sent).toBe(false);
    expect(get().threads.c1.messages).toEqual([
      expect.objectContaining({ failed: true, unconfirmed: true }),
    ]);
  });
});

describe("a bulk upload", () => {
  const photo = (name) => ({ file: new File(["x"], name, { type: "image/jpeg" }), url: `blob:${name}` });
  const refsSent = () => fetch.mock.calls
    .filter(([u]) => String(u) === "/api/bulk/upload")
    .map(([, opts]) => opts.body.get("client_ref"));

  it("sends the same client reference when the same pile is retried, and a new one for a new pile", async () => {
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    routes["POST /api/bulk/upload"] = "drop";
    const get = await mount();
    const pile = [photo("a.jpg"), photo("b.jpg")];
    await act(async () => { await get().runBulkUpload(pile, false, "two jackets"); });
    await act(async () => { await get().runBulkUpload([...pile], false, "two jackets"); });
    await act(async () => { await get().runBulkUpload([photo("c.jpg")], false, ""); });
    const [first, retry, other] = refsSent();
    expect(first).toBeTruthy();
    expect(retry).toBe(first);
    expect(other).toBeTruthy();
    expect(other).not.toBe(first);
  });

  it("does not call a lost answer a failed upload", async () => {
    routes["POST /api/bulk/upload"] = "drop";
    const get = await mount();
    await act(async () => { await get().runBulkUpload([photo("a.jpg")], false, ""); });
    await settle();
    expect(said()).toContain("We couldn't confirm the upload went through");
    expect(said()).not.toContain("Bulk upload failed");
    // Added on review: not sent to Drafts to look for it. A new batch asks
    // about the pile before it drafts anything, so Drafts stays empty, and
    // an empty Drafts says "upload it again". What is said is the risk.
    expect(said()).not.toMatch(/drafts/i);
    expect(said()).toContain("uploading this pile again could start a second batch");
    // The pile is still offered back, in case it did not go.
    expect(get().bulkRetry).toEqual(expect.objectContaining({ notes: "" }));
  });
});

describe("the end of a session", () => {
  it("is heard by whatever holds the seller's things in memory, with the reason", async () => {
    const heard = [];
    const off = onSessionEnd((e) => heard.push(e));
    routes["POST /api/auth/logout"] = { ok: true };
    const get = await mount();
    await act(async () => { await get().logout(); });
    off();
    expect(heard).toEqual([{ reason: "signed-out", accountId: 7 }]);
  });

  it("says when it was an expiry rather than a sign-out", async () => {
    const heard = [];
    const off = onSessionEnd((e) => heard.push(e));
    await mount();
    await act(async () => { window.dispatchEvent(new CustomEvent("auth:expired")); });
    off();
    expect(heard).toEqual([{ reason: "expired", accountId: 7 }]);
  });
});
