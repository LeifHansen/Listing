/* Publish sends what the server holds now, plus this seller's edits -- or
 * nothing, and says why.
 *
 * A publish is a whole-listing save followed by the publish itself
 * (publishShared.publishListing), and the listing it saved was the editor's
 * copy: the one it was opened on, plus whatever was typed. A price lowered
 * from the card in another tab, a description fixed on the desktop, all of
 * it went back to the old value the moment the phone pressed Publish, and
 * went live that way. Nothing on either screen said so.
 *
 * What this pins: the publish reads the listing first (or takes the answer
 * of a save that landed while it waited), takes the server's value for
 * every field this editor did not change, refuses with a reason while a
 * field both sides changed is unsettled or while the server cannot be
 * asked, and is never retried by itself after a refusal.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { grantAiConsent } from "@/lib/api";
import { useListingForm, AUTOSAVE_RETRY_MS } from "./useListingForm";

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
  package_weight_lb: 1, package_weight_oz: 0, fulfillment_policy_id: "fp-1",
};

let root;
let host;
let calls;

// `server` is the row as the server holds it; `reachable` false makes every
// request die without an answer.
function stubServer({ server, reachable = true, status = "draft" }) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const path = String(url);
    const body = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    calls.push({ path, method: opts.method || "GET", body });
    if (!reachable) return Promise.reject(new TypeError("Failed to fetch"));
    if (path === "/api/listings/s1" && !opts.method) {
      return ok({ id: "s1", status, listing: { ...server } });
    }
    if (opts.method === "PATCH") return ok({ ok: true, listing: { ...server, ...body } });
    if (path.startsWith("/api/save/s1")) return ok({ saved: true });
    if (path.startsWith("/api/publish")) return ok({ published: true, listing_id: "123" });
    return ok({});
  }));
}

async function mountEditor(session = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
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
  grantAiConsent();
  return () => value;
}

async function settle() {
  await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
}

const saves = () => calls.filter((c) => c.path.startsWith("/api/save/s1"));
const publishes = () => calls.filter((c) => c.path.startsWith("/api/publish"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("publish and the copy it sends", () => {
  it("takes the server's value for every field this editor did not change", async () => {
    // The desktop fixed the description and the card lowered the price
    // after this editor opened; this seller only retitled it.
    stubServer({ server: { ...LISTING, description: "Fixed on the desktop", price: 25 } });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "My new title"); });
    await act(async () => { await get().form.publish("live"); });
    await settle();

    expect(saves()).toHaveLength(1);
    const sent = saves()[0].body;
    expect(sent.title).toBe("My new title");
    expect(sent.description).toBe("Fixed on the desktop");
    expect(sent.price).toBe(25);
    expect(publishes()).toHaveLength(1);
  });

  it("refuses while a field this editor changed was also changed elsewhere, and names it", async () => {
    stubServer({ server: { ...LISTING, title: "Their title" } });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "My title"); });
    await act(async () => { await get().form.publish("live"); });
    await settle();

    expect(saves()).toHaveLength(0);
    expect(publishes()).toHaveLength(0);
    expect(get().form.publishResult?.error).toBe(true);
    expect(get().form.publishResult.message).toMatch(/Title/);
    expect(get().form.publishResult.message).toMatch(/another device/i);
    expect(get().form.editConflicts.map((c) => c.field)).toEqual(["title"]);
    // Both still exist: the seller's on screen, theirs on the server.
    expect(get().form.form.title).toBe("My title");
  });

  it("refuses when the server cannot be asked, keeps the edit, and does not try again by itself", async () => {
    stubServer({ server: { ...LISTING }, reachable: false });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Typed offline"); });
    await act(async () => { await get().form.publish("live"); });
    await settle();

    expect(saves()).toHaveLength(0);
    expect(publishes()).toHaveLength(0);
    expect(get().form.publishResult?.error).toBe(true);
    expect(get().form.publishResult.message).toMatch(/nothing was published/i);
    expect(get().form.form.title).toBe("Typed offline");

    // Long after every retry gap: a refused publish is not retried.
    for (let i = 0; i < 4; i++) {
      await act(async () => { vi.advanceTimersByTime(AUTOSAVE_RETRY_MS.at(-1)); });
      await settle();
    }
    expect(publishes()).toHaveLength(0);
  });

  it("publishes once the seller has chosen a side", async () => {
    stubServer({ server: { ...LISTING, title: "Their title" } });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "My title"); });
    await act(async () => { await get().form.publish("live"); });
    await settle();
    expect(publishes()).toHaveLength(0);

    await act(async () => { get().form.resolveEditConflict("title", "theirs"); });
    await act(async () => { await get().form.publish("live"); });
    await settle();
    expect(saves()).toHaveLength(1);
    expect(saves()[0].body.title).toBe("Their title");
    expect(publishes()).toHaveLength(1);
  });

  it("does not let Update Live Listing put back a price the card changed meanwhile", async () => {
    stubServer({ server: { ...LISTING, price: 22 }, status: "published" });
    const get = await mountEditor({ status: "published" });
    await act(async () => { get().form.set("title", "Fixed typo"); });
    await act(async () => { await get().form.publish("live"); });
    await settle();

    expect(saves()).toHaveLength(1);
    expect(saves()[0].body.title).toBe("Fixed typo");
    expect(saves()[0].body.price).toBe(22);
  });
});

describe("a publish whose answer was lost", () => {
  // The request went out and no answer came back; the store, asked six
  // times, never showed the listing live. That is not a failure the seller
  // caused, and it may be live: the editor's result says unconfirmed (so the
  // bar stops saying "publish") instead of a "Publish error" toast over a
  // panel left saying nothing.
  it("is shown as unconfirmed, not as an error, and not sent again", async () => {
    stubServer({ server: { ...LISTING } });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
      if (String(url).startsWith("/api/publish")) {
        calls.push({ path: String(url), method: opts.method || "GET", body: null });
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return base(url, opts);
    }));
    const get = await mountEditor();
    await act(async () => {
      const done = get().form.publish("live");
      await vi.advanceTimersByTimeAsync(40_000);
      await done;
    });
    await settle();

    expect(publishes()).toHaveLength(1);
    expect(get().form.publishResult?.outcome_unknown).toBe(true);
    expect(get().form.publishResult.message).toMatch(/may already be live/);
    expect(document.body.textContent).not.toMatch(/Publish error/);
  });
});
