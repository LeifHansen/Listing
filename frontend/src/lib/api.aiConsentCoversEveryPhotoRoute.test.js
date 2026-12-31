/**
 * Every route that hands the seller's photos to the AI asks first.
 *
 * The consent gate in lib/api is a list of paths, and it named only the
 * upload routes. Others read the seller's photos into the AI with no upload
 * on this device in front of them: the dashboard's "Finish all" (and the
 * older capped enrich it replaced) fills item specifics from each listing's
 * own photos, and a split rewrites both drafts from theirs. An imported eBay
 * store has photos without ever passing through the uploader -- the server
 * fetches them from eBay for the fill -- so a seller who connected eBay and
 * pressed "Finish all" sent their whole store to the AI having never been
 * asked.
 *
 * The specifics fill and the guidance step's bulk/notes routes are left
 * ungated on purpose: the app only calls them straight after an identify or
 * an upload in the same tab, which already asked.
 *
 * The one upload that never asks is the manual one -- a plain /api/upload
 * marked ai=off, which the server never refuses for AI and never shows to a
 * model. It is how a seller who said no still makes a listing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.js";
import { forgetAiConsentForTests } from "./aiConsent.js";

const ok = (body = {}) => Promise.resolve({
  ok: true, status: 200, headers: { get: () => null },
  json: () => Promise.resolve(body),
});

// The account has not agreed (services/ai_consent.status). Reading that is
// the one request allowed before the question; the photo route is not.
const NOT_AGREED = {
  required: true, granted: false, needs_login: false, version: "2026-12.abc",
  recipients: [{ key: "anthropic", name: "Anthropic (Claude)", receives: "Reduced copies of your photos" }],
};
const answer = (url) => (String(url) === "/api/ai-consent" ? ok(NOT_AGREED) : ok());
const sentTo = (path) => fetch.mock.calls.filter(([u]) => String(u) === path).length;

// Storage that remembers nothing, and no dialog listening: an ask that
// cannot be delivered is refused, which is how a missing gate shows up here
// as a request that went out anyway.
beforeEach(() => {
  forgetAiConsentForTests();
  vi.stubGlobal("localStorage", {
    getItem: () => null, setItem: () => {}, removeItem: () => {},
  });
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(() => {
  vi.unstubAllGlobals();
  forgetAiConsentForTests();
});

describe("routes that send photos to the AI", () => {
  for (const path of [
    "/api/upload",
    "/api/bulk/upload",
    "/api/shelf-scan",
    "/api/identify/s1",
    "/api/identify-async/s1",
    "/api/listings/finish-all",
    "/api/listings/enrich",
    "/api/listings/s1/split",
  ]) {
    it(`asks before ${path}`, async () => {
      await expect(api(path, { method: "POST" })).rejects.toThrow(/without your OK/);
      expect(sentTo(path)).toBe(0);
      expect(fetch.mock.calls.map(([u]) => String(u))).toEqual(["/api/ai-consent"]);
    });
  }
});

describe("routes that do not", () => {
  for (const path of [
    "/api/listings",
    "/api/listings/s1",
    "/api/listings/s1/duplicate",
    "/api/refine",
    "/api/ebay/end-and-relist",
    // "Add photos": its photo pass never shows a photo to a model.
    "/api/upload-more/s1",
  ]) {
    it(`does not ask before ${path}`, async () => {
      await api(path, { method: "POST" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sentTo(path)).toBe(1);
    });
  }
});

describe("the upload a seller writes up themselves", () => {
  const form = (fields) => {
    const fd = new FormData();
    fd.append("files", new Blob(["x"], { type: "image/jpeg" }), "a.jpg");
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    return fd;
  };

  it("goes without the question when it is marked ai=off", async () => {
    await api("/api/upload", { method: "POST", body: form({ ai: "off", remove_bg: "false" }) });
    expect(sentTo("/api/upload")).toBe(1);
    expect(sentTo("/api/ai-consent")).toBe(0);
  });

  it("takes the server's other words for no", async () => {
    for (const word of ["manual", "NONE", " false "]) {
      await api("/api/upload", { method: "POST", body: form({ ai: word }) });
    }
    expect(sentTo("/api/upload")).toBe(3);
    expect(sentTo("/api/ai-consent")).toBe(0);
  });

  it("still asks when the same upload also asks for the AI pipeline", async () => {
    await expect(api("/api/upload", {
      method: "POST", body: form({ ai: "off", pipeline: "true" }),
    })).rejects.toThrow(/without your OK/);
    expect(sentTo("/api/upload")).toBe(0);
  });

  it("still asks for an upload that does not say", async () => {
    await expect(api("/api/upload", { method: "POST", body: form({ ai: "" }) }))
      .rejects.toThrow(/without your OK/);
    expect(sentTo("/api/upload")).toBe(0);
  });
});
