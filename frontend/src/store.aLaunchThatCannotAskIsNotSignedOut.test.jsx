/* A launch that cannot reach the server is "unknown", not "signed out".
 *
 * `user === null` used to mean two things: nobody is signed in, and we could
 * not find out. On a cold start with no signal -- a train, a basement, a
 * server restarting -- a seller who IS signed in was shown the signed-out app
 * with zeros everywhere, and nothing ever asked /api/auth/me again, so it
 * stayed that way after the signal came back.
 *
 * The store now keeps the two apart (`authStatus`), shows the seller this
 * device last had confirmed while it cannot ask, and keeps asking: on a
 * backoff, and at once when the network or the app comes back. A 200 with no
 * user is still, and only, "signed out".
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { reportReachable, reportUnreachable } from "@/lib/connectivity";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SELLER = { id: 7, email: "lahey@example.com", display_name: "Jim", role: "user" };

const SIGNED_IN = {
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

// What the network does right now: "down" rejects every request the way a
// dropped connection does; "hanging" never answers, the way a dead spot
// does, until the request layer gives up on it; "up" answers from the table.
let network;
let table;

function respond(path, opts) {
  if (network === "down") return Promise.reject(new TypeError("Failed to fetch"));
  if (network === "hanging") {
    return new Promise((resolve, reject) => {
      opts?.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
      });
    });
  }
  const key = Object.keys(table).find((k) => path.startsWith(k));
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

// Microtasks only, so this works under fake timers as well as real ones.
async function flush() {
  await act(async () => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  });
}

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider><Probe onValue={(v) => { app = v; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  await flush();
  return { root, get: () => app };
}

const asked = (path) => fetch.mock.calls.filter(([u]) => String(u).startsWith(path)).length;

beforeEach(() => {
  network = "up";
  table = { ...SIGNED_IN };
  vi.stubGlobal("fetch", vi.fn((url, opts) => respond(String(url), opts)));
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  reportReachable();
  document.body.innerHTML = "";
});

describe("a launch with no reachable server", () => {
  it("is unknown, not signed out", async () => {
    network = "down";
    const { get, root } = await mount();
    expect(get().authStatus).toBe("unreachable");
    // Nobody was ever confirmed on this device, so there is nobody to show --
    // but it is not "ready": nothing has said this person is signed out.
    expect(get().user).toBe(null);
    await act(async () => { root.unmount(); });
  });

  it("still shows the seller this device last had confirmed", async () => {
    // A launch that DID reach the server remembers who it confirmed.
    const first = await mount();
    expect(first.get().authStatus).toBe("ready");
    expect(first.get().user.email).toBe("lahey@example.com");
    await act(async () => { first.root.unmount(); });

    network = "down";
    const { get, root } = await mount();
    expect(get().authStatus).toBe("unreachable");
    expect(get().user).toEqual(expect.objectContaining({ id: 7, email: "lahey@example.com" }));
    await act(async () => { root.unmount(); });
  });

  it("does not read the seller's batch back from the device until the server agrees", async () => {
    const first = await mount();
    await act(async () => { first.get().startBulk("job-1"); });
    await act(async () => { first.root.unmount(); });

    network = "down";
    const { get, root } = await mount();
    expect(get().user?.id).toBe(7);
    // Shown as signed in, but only ASSUMED: if the session has in fact ended,
    // reading their batch back would be the very leak a sign-out prevents.
    expect(get().activeBulk).toBe(null);

    network = "up";
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await flush();
    expect(get().authStatus).toBe("ready");
    expect(get().activeBulk).toEqual({ jobId: "job-1" });
    await act(async () => { root.unmount(); });
  });

  it("asks again when the connection returns", async () => {
    network = "down";
    const { get, root } = await mount();
    expect(asked("/api/auth/me")).toBe(1);

    network = "up";
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await flush();
    expect(asked("/api/auth/me")).toBe(2);
    expect(get().authStatus).toBe("ready");
    expect(get().user.email).toBe("lahey@example.com");
    // ...and what failed with it is read again, now that it can be.
    expect(get().listingsState.items).toHaveLength(1);
    expect(get().tokens.total).toBe(250);
    await act(async () => { root.unmount(); });
  });

  it("asks again when a request gets through", async () => {
    network = "down";
    const { get, root } = await mount();
    // The request layer reports what happened to each request; a request
    // that died, then one that was answered, is the server coming back.
    reportUnreachable();
    network = "up";
    await act(async () => { reportReachable(); });
    await flush();
    expect(get().authStatus).toBe("ready");
    expect(get().user.id).toBe(7);
    await act(async () => { root.unmount(); });
  });

  it("asks again after the backoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    network = "down";
    const { get, root } = await mount();
    expect(asked("/api/auth/me")).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1900); });
    expect(asked("/api/auth/me")).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    await flush();
    expect(asked("/api/auth/me")).toBe(2);
    // Still nothing: the next wait is longer, not a hammering.
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(asked("/api/auth/me")).toBe(2);
    network = "up";
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    await flush();
    expect(asked("/api/auth/me")).toBe(3);
    expect(get().authStatus).toBe("ready");
    expect(get().user.id).toBe(7);

    // Answered: no more asking.
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(asked("/api/auth/me")).toBe(3);
    await act(async () => { root.unmount(); });
  });

  it("does not ask while the app is off the screen, and asks on the way back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    network = "down";
    const { get, root } = await mount();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
      expect(asked("/api/auth/me")).toBe(1);
    } finally {
      delete document.hidden;
    }
    network = "up";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(asked("/api/auth/me")).toBe(2);
    expect(get().user.id).toBe(7);
    await act(async () => { root.unmount(); });
  });

  // Added on review: in a dead spot a request is not refused, it hangs, and
  // the 90 s any request is allowed kept a signed-in seller on the
  // signed-out app for a minute and a half before any of the above began.
  it("gives up on a question that hangs well before the 90 s a request is allowed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    // A launch that did reach the server remembers who it confirmed.
    const first = await mount();
    await act(async () => { first.root.unmount(); });

    network = "hanging";
    const { get, root } = await mount();
    expect(get().authStatus).toBe("checking");
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    await flush();
    expect(get().authStatus).toBe("unreachable");
    expect(get().user?.id).toBe(7);
    await act(async () => { root.unmount(); });
  });

  it("asks one question at a time however many things say to", async () => {
    network = "down";
    const { root } = await mount();
    network = "up";
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flush();
    expect(asked("/api/auth/me")).toBe(2);
    await act(async () => { root.unmount(); });
  });
});

describe("an answer from the server", () => {
  it("of 200 with no user is still signed out", async () => {
    table["/api/auth/me"] = { user: null };
    table["/api/listings"] = { authed: false, db: { configured: true }, listings: [] };
    const { get, root } = await mount();
    expect(get().authStatus).toBe("ready");
    expect(get().user).toBe(null);
    await act(async () => { root.unmount(); });
  });

  it("of 503 is not one: the seller is not signed out by a database blip", async () => {
    const { get, root } = await mount();
    fetch.mockImplementation((url) => (String(url).startsWith("/api/auth/me")
      ? Promise.resolve({ ok: false, status: 503, headers: { get: () => null },
        json: () => Promise.resolve({ detail: "We couldn’t verify your session just now." }) })
      : respond(String(url))));
    await act(async () => { await get().loadAuth(); });
    expect(get().authStatus).toBe("unreachable");
    expect(get().user.id).toBe(7);
    await act(async () => { root.unmount(); });
  });

  it("naming nobody, after a launch that was signed in, says the session ended", async () => {
    // Signed in when the app was last closed...
    const first = await mount();
    await act(async () => { first.root.unmount(); });
    // ...and the session ran out while it was closed.
    table["/api/auth/me"] = { user: null };
    table["/api/listings"] = { authed: false, db: { configured: true }, listings: [] };
    const { get, root } = await mount();
    expect(get().user).toBe(null);
    expect(get().authOpen).toBe(true);
    expect(document.body.textContent).toContain("sign in again");
    // Said once: the record now says the session ended, not that it is alive.
    expect(JSON.parse(localStorage.getItem("thryft-account"))).toEqual({ id: 7, ended: true });
    await act(async () => { root.unmount(); });
  });

  it("still opens the sign-in form the marketing site asked for", async () => {
    window.history.replaceState(null, "", "/?login=1");
    try {
      network = "down";
      const { get, root } = await mount();
      expect(get().authOpen).toBe(true);
      expect(get().authMode).toBe("login");
      expect(window.location.search).toBe("");
      await act(async () => { root.unmount(); });
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });
});
