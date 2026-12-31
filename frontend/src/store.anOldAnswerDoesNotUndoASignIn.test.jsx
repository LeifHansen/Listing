/* An answer about who is signed in that was asked before a sign-in or a
 * sign-out does not undo it.
 *
 * The store asks /api/auth/me at launch, again and again while the server
 * cannot be reached, and on a return after a minute away. Any of those
 * questions can still be out when the seller signs in through the form or
 * signs out, and its answer then describes the session as it was. Acted on,
 * a "nobody" asked just before a sign-in ended the session the seller had
 * just started (as an expiry, with the sign-in form back over the app), a
 * failure asked before it called the fresh session "unreachable", and a
 * seller asked about just before signing out was signed straight back in --
 * their account written back onto the device the sign-out had just cleared.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { reportReachable } from "@/lib/connectivity";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SELLER = { id: 7, email: "lahey@example.com", display_name: "Jim", role: "user" };

const BASE = {
  "/api/auth/me": { user: SELLER },
  "/api/auth/logout": { ok: true },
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
// Answers to /api/auth/me held back until the test lets them go, oldest
// first; when none is waiting the table answers.
let heldMe;

function reply(status, body) {
  return {
    ok: status < 400,
    status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  };
}

function respond(path) {
  if (path.startsWith("/api/auth/me") && heldMe.length) {
    return new Promise((resolve) => { heldMe.shift()(resolve); });
  }
  const key = Object.keys(table).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  if (key && table[key] === "down") return Promise.reject(new TypeError("Failed to fetch"));
  const body = key ? table[key] : null;
  return Promise.resolve(reply(body ? 200 : 404, body || { detail: "Not found" }));
}

// The next /api/auth/me waits; the function returned lets it answer.
function holdNextMe() {
  let answer = null;
  let asked = null;
  heldMe.push((resolve) => { asked = resolve; if (answer) answer(); });
  return (status, body) => {
    answer = () => asked(reply(status, body));
    if (asked) answer();
  };
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  });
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
  await flush();
  return () => app;
}

const said = () => document.body.textContent;
// The toast an ended session gets (EXPIRED_MESSAGE in the store).
const ENDED = "sign in again to pick up where you";

beforeEach(() => {
  table = { ...BASE };
  heldMe = [];
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(async () => {
  for (const r of roots) await act(async () => { r.unmount(); });
  roots = [];
  vi.unstubAllGlobals();
  reportReachable();
  document.body.innerHTML = "";
});

describe("a question asked before the seller signed in", () => {
  // The server could not be reached at launch, so the store keeps asking;
  // one of those questions is still out when the sign-in form succeeds.
  async function signedInWhileAsking() {
    table["/api/auth/me"] = "down";
    const app = await mount();
    expect(app().authStatus).toBe("unreachable");
    const answer = holdNextMe();
    let asking;
    await act(async () => { asking = app().loadAuth(); });
    await act(async () => { app().setUser(SELLER); });
    await flush();
    return { app, answer, asking };
  }

  it("answering nobody does not end the session that was just started", async () => {
    const { app, answer, asking } = await signedInWhileAsking();
    await act(async () => { answer(200, { user: null }); await asking; });
    await flush();
    expect(app().user).toEqual(SELLER);
    expect(app().authStatus).toBe("ready");
    expect(app().authOpen).toBe(false);
    expect(said()).not.toContain(ENDED);
  });

  it("failing does not call the new session unreachable", async () => {
    const { app, answer, asking } = await signedInWhileAsking();
    await act(async () => { answer(503, { detail: "Starting up" }); await asking; });
    await flush();
    expect(app().user).toEqual(SELLER);
    expect(app().authStatus).toBe("ready");
  });
});

describe("a question asked before the seller signed out", () => {
  it("answering with the seller does not sign them back in", async () => {
    const app = await mount();
    expect(app().user).toEqual(SELLER);
    expect(localStorage.getItem("thryft-account")).not.toBe(null);
    const answer = holdNextMe();
    let asking;
    await act(async () => { asking = app().loadAuth(); });
    await act(async () => { await app().logout(); });
    await flush();
    expect(app().user).toBe(null);
    await act(async () => { answer(200, { user: SELLER }); await asking; });
    await flush();
    expect(app().user).toBe(null);
    expect(localStorage.getItem("thryft-account")).toBe(null);
  });
});

describe("a question nothing overtook", () => {
  it("is still acted on: a session that ended is ended", async () => {
    const app = await mount();
    expect(app().user).toEqual(SELLER);
    const answer = holdNextMe();
    let asking;
    await act(async () => { asking = app().loadAuth(); });
    await act(async () => { answer(200, { user: null }); await asking; });
    await flush();
    expect(app().user).toBe(null);
    expect(said()).toContain(ENDED);
  });
});
