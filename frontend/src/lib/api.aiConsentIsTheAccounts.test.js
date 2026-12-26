/**
 * The AI agreement is the ACCOUNT's, recorded on the server.
 *
 * It used to be a note on the device: "yes" in localStorage, read by the
 * request layer before an upload. A second seller on the same phone
 * inherited the first one's yes, a seller who agreed on one phone was asked
 * again on the next, nothing could be withdrawn from anywhere but the device
 * that said it, and the list of AI services the seller saw was the app's
 * guess from /api/health. The server now records each answer against the
 * account and refuses every AI route with 428 `ai_consent_required` until
 * the account has agreed to its current list (services/ai_guard).
 *
 * What the request layer does about it:
 *   - before a photo route, reads the account's standing (GET
 *     /api/ai-consent) unless this device already holds a yes;
 *   - asks with the server's own list, and records the yes (POST, with the
 *     version that list is) before anything is sent; a list that changed
 *     while the seller read it (409) is shown again;
 *   - on a 428 from ANY route, sets the device's note aside, asks, and sends
 *     the refused request once more -- once, never a loop;
 *   - withdraws on the server first, and only then forgets the note.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, uploadForm } from "./api.js";
import {
  forgetAiConsentForTests, hasAiConsent, withdrawAiConsent,
} from "./aiConsent.js";

const V1 = "2026-12.aaaaaaaaaaaa";
const V2 = "2026-12.bbbbbbbbbbbb";
const LIST_V1 = {
  version: V1, policy_rev: "2026-12",
  recipients: [{ key: "anthropic", name: "Anthropic (Claude)",
                 receives: "Reduced copies of your photos, your notes about the item" }],
  optional: [], marketplaces: [{ key: "ebay", name: "eBay", receives: "Your listing" }],
};
const LIST_V2 = {
  ...LIST_V1, version: V2,
  recipients: [...LIST_V1.recipients,
    { key: "google_gemini", name: "Google (Gemini)", receives: "Reduced copies of your photos" }],
};

function reply(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300, status, statusText: "",
    headers: { get: () => null },
    json: () => Promise.resolve(body),
  });
}

let server;
function routes(overrides = {}) {
  server = {
    standing: { ...LIST_V1, required: true, granted: false, needs_login: false, stale: false },
    grants: [],
    revokes: 0,
    sent: [],
    ...overrides,
  };
  vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
    const path = String(url);
    const method = (init.method || "GET").toUpperCase();
    server.sent.push(`${method} ${path}`);
    if (path === "/api/ai-consent" && method === "GET") return reply(server.standing);
    if (path === "/api/ai-consent" && method === "POST") {
      const body = JSON.parse(init.body);
      server.grants.push(body);
      if (server.grantFails) return reply({ detail: "Couldn't save that just now." }, 503);
      if (body.version !== server.standing.version) {
        return reply({ detail: "The list of AI services changed while you were reading it. "
          + "Please review it again.", code: "ai_consent_version_changed",
        consent: { ...server.standing } }, 409);
      }
      server.standing = { ...server.standing, granted: true, granted_at: "2026-12-21T06:00:00Z" };
      return reply(server.standing);
    }
    if (path === "/api/ai-consent/revoke") {
      server.revokes += 1;
      if (server.revokeFails) return reply({ detail: "Couldn't save that just now." }, 503);
      server.standing = { ...server.standing, granted: false, revoked_at: "2026-12-21T07:00:00Z" };
      return reply(server.standing);
    }
    // An AI route: refused while the account has not agreed.
    if (!server.standing.granted && server.gated?.test(path)) {
      return reply({ detail: "Open Thryft Shop's Account settings to allow AI drafting, "
        + "or update the app.", code: "ai_consent_required",
      consent: { ...server.standing } }, 428);
    }
    return reply({ ok: true, path });
  }));
}

// The dialog, as the app shell's AiConsentDialog drives it. `answers` is
// what the seller does at each showing: "agree" | "decline".
let shown;
function seller(...answers) {
  shown = [];
  const onNeeded = async (e) => {
    e.detail.shown = true;
    shown.push(e.detail.disclosure);
    const next = answers.shift() || "decline";
    await Promise.resolve();
    if (next === "decline") { e.detail.decline(); return; }
    // Agree until the yes is kept: a changed list is shown and agreed again.
    for (let i = 0; i < 3; i += 1) {
      let out;
      try {
        out = await e.detail.accept();
      } catch (err) {
        shown.push({ failed: err.message });
        e.detail.decline();
        return;
      }
      if (out?.done) return;
      shown.push(out.disclosure);
    }
  };
  window.addEventListener("ai-consent:needed", onNeeded);
  return () => window.removeEventListener("ai-consent:needed", onNeeded);
}

let stop = () => {};
beforeEach(() => {
  forgetAiConsentForTests();
  localStorage.clear();
});
afterEach(() => {
  stop();
  stop = () => {};
  vi.unstubAllGlobals();
  forgetAiConsentForTests();
  localStorage.clear();
});

const sentTo = (line) => server.sent.filter((s) => s === line).length;

describe("before a photo route", () => {
  it("asks with the server's list and records the yes before anything is sent", async () => {
    routes({ gated: /^\/api\/upload/ });
    stop = seller("agree");

    await api("/api/upload", { method: "POST" });

    expect(shown[0].recipients.map((r) => r.name)).toEqual(["Anthropic (Claude)"]);
    expect(server.grants).toEqual([expect.objectContaining({ version: V1 })]);
    // Read, recorded, and only then sent.
    expect(server.sent).toEqual(["GET /api/ai-consent", "POST /api/ai-consent",
                                 "POST /api/upload"]);
    expect(hasAiConsent()).toBe(true);
  });

  it("does not ask an account that already agreed, on another phone say", async () => {
    routes();
    server.standing = { ...server.standing, granted: true };
    let asked = 0;
    const count = (e) => { asked += 1; e.detail.shown = true; };
    window.addEventListener("ai-consent:needed", count);
    stop = () => window.removeEventListener("ai-consent:needed", count);

    await api("/api/upload", { method: "POST" });

    expect(asked).toBe(0);
    expect(sentTo("POST /api/upload")).toBe(1);
    expect(hasAiConsent()).toBe(true);
  });

  it("shows a list that changed while the seller read it, and records that one", async () => {
    routes({ gated: /^\/api\/upload/ });
    stop = seller("agree");
    // The dialog showed v1; by the time the seller agreed the server had v2.
    const realFetch = fetch;
    let first = true;
    vi.stubGlobal("fetch", vi.fn((url, init) => {
      if (first && String(url) === "/api/ai-consent" && (init?.method || "GET") === "POST") {
        first = false;
        server.standing = { ...LIST_V2, required: true, granted: false };
      }
      return realFetch(url, init);
    }));

    await api("/api/upload", { method: "POST" });

    expect(server.grants.map((g) => g.version)).toEqual([V1, V2]);
    expect(shown[1].recipients.map((r) => r.name))
      .toEqual(["Anthropic (Claude)", "Google (Gemini)"]);
    expect(sentTo("POST /api/upload")).toBe(1);
  });

  it("sends nothing when the yes could not be recorded", async () => {
    routes({ gated: /^\/api\/upload/, grantFails: true });
    stop = seller("agree");

    await expect(api("/api/upload", { method: "POST" })).rejects.toThrow(/without your OK/);

    expect(shown[1]).toEqual({ failed: "Couldn't save that just now." });
    expect(sentTo("POST /api/upload")).toBe(0);
    expect(hasAiConsent()).toBe(false);
  });

  it("sends nothing when the standing cannot be read, and says why", async () => {
    routes();
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    stop = seller("agree");

    const err = await uploadForm("/api/upload", new FormData()).catch((e) => e);

    expect(err.kind).toBe("unreachable");
    expect(shown).toEqual([]);
    expect(fetch.mock.calls.map(([u]) => String(u))).toEqual(["/api/ai-consent"]);
  });

  it("leaves a signed-out seller to the server's sign-in answer", async () => {
    routes();
    server.standing = { ...server.standing, needs_login: true };
    let asked = 0;
    const count = () => { asked += 1; };
    window.addEventListener("ai-consent:needed", count);
    stop = () => window.removeEventListener("ai-consent:needed", count);

    await api("/api/upload", { method: "POST" });

    expect(asked).toBe(0);
    expect(sentTo("POST /api/upload")).toBe(1);
  });

  it("keeps only the device's answer on a server with no accounts", async () => {
    routes();
    server.standing = { ...LIST_V1, required: false, granted: false };
    stop = seller("agree");

    await api("/api/upload", { method: "POST" });

    expect(server.grants).toEqual([]);
    expect(hasAiConsent()).toBe(true);
    expect(sentTo("POST /api/upload")).toBe(1);
  });

  it("asks once for two photo requests started together", async () => {
    routes({ gated: /^\/api\/(upload|shelf-scan)/ });
    stop = seller("agree", "agree");

    await Promise.all([
      api("/api/upload", { method: "POST" }),
      api("/api/shelf-scan", { method: "POST" }),
    ]);

    expect(shown.filter((d) => d && d.version)).toHaveLength(1);
    expect(server.grants).toHaveLength(1);
  });
});

describe("when the server refuses for want of an agreement", () => {
  it("asks with the list the refusal carried and sends the request once more", async () => {
    routes({ gated: /^\/api\/refine/ });
    stop = seller("agree");

    const out = await api("/api/refine", { method: "POST", body: "{}" });

    expect(out).toEqual({ ok: true, path: "/api/refine" });
    expect(shown[0].version).toBe(V1);
    expect(sentTo("POST /api/refine")).toBe(2);
  });

  it("sets aside another account's yes left on this phone", async () => {
    routes({ gated: /^\/api\/upload/ });
    localStorage.setItem("thryft-ai-consent", "yes");
    stop = seller("agree");

    await api("/api/upload", { method: "POST" });

    // The device's note let the request go; the server refused it; the seller
    // was asked; it went again.
    expect(server.sent).toEqual(["POST /api/upload", "POST /api/ai-consent",
                                 "POST /api/upload"]);
    expect(server.grants).toHaveLength(1);
  });

  it("passes a decline back, having sent the request only the once", async () => {
    routes({ gated: /^\/api\/refine/ });
    stop = seller("decline");

    const err = await api("/api/refine", { method: "POST" }).catch((e) => e);

    expect(err.code).toBe("ai_consent_declined");
    expect(err.message).toMatch(/without your OK/);
    expect(sentTo("POST /api/refine")).toBe(1);
    expect(hasAiConsent()).toBe(false);
  });

  it("does not ask in a loop when the server refuses again", async () => {
    routes({ gated: /^\/api\/refine/ });
    stop = seller("agree", "agree");
    // A server whose record does not take: it refuses whatever is agreed.
    const realFetch = fetch;
    vi.stubGlobal("fetch", vi.fn((url, init) => (String(url) === "/api/refine"
      ? reply({ detail: "Allow AI drafting first.", code: "ai_consent_required",
                consent: LIST_V1 }, 428)
      : realFetch(url, init))));

    const err = await api("/api/refine", { method: "POST" }).catch((e) => e);

    expect(err.status).toBe(428);
    expect(err.code).toBe("ai_consent_required");
    expect(fetch.mock.calls.filter(([u]) => String(u) === "/api/refine")).toHaveLength(2);
  });

  it("keeps the server's code on any refusal, for the screens that branch on it", async () => {
    routes();
    vi.stubGlobal("fetch", vi.fn(() => reply(
      { detail: "Too many at once.", code: "ai_rate_limited" }, 429)));

    const err = await api("/api/refine", { method: "POST", retry: 0 }).catch((e) => e);

    expect(err.status).toBe(429);
    expect(err.code).toBe("ai_rate_limited");
    expect(err.message).toBe("Too many at once.");
  });
});

describe("withdrawing", () => {
  it("is recorded on the account, then the device forgets its yes", async () => {
    routes();
    server.standing = { ...server.standing, granted: true };
    localStorage.setItem("thryft-ai-consent", "yes");

    const after = await withdrawAiConsent();

    expect(server.revokes).toBe(1);
    expect(after.granted).toBe(false);
    expect(hasAiConsent()).toBe(false);
  });

  it("changes nothing when the server did not record it", async () => {
    routes({ revokeFails: true });
    localStorage.setItem("thryft-ai-consent", "yes");

    await expect(withdrawAiConsent()).rejects.toThrow(/Couldn't save/);

    expect(hasAiConsent()).toBe(true);
  });
});
