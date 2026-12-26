/* "Check again": a publish nobody could confirm is asked about, never resent.
 *
 * A publish whose answer was lost may well be live. The server keeps an
 * attempt ledger and refuses to send a second create while one is in doubt,
 * and it copies that doubt onto the listing (marketplaces.ebay.attempt_state)
 * so a card or the editor can show it after a reload, on another device or in
 * a reinstalled app. What was missing was a way out that is not "Publish":
 * POST /api/listings/{id}/reconcile asks eBay and sends nothing.
 *
 * Pinned here:
 *   - the editor's bar and the drafts card read the record's doubt, say
 *     "not confirmed", and offer Check again in place of Publish;
 *   - Check again calls the reconcile route, never /api/publish, and shows
 *     what it found: live, not on eBay (Publish is back), or still unknown;
 *   - a live publish goes out under one key per listing, kept while the
 *     outcome is in doubt and dropped once an answer settles it, under the
 *     signed-in seller's account and swept with it.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";

import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { forgetAccount } from "@/lib/localPrefs";
import { PublishBar } from "./PublishBar";
import { DraftsStrip } from "./DraftsStrip";
import { resetDraftWork } from "./draftPatches";
import { useListingForm } from "./useListingForm";
import {
  attemptInDoubt, checkPublish, heldPublishKey, publishKeyFor, publishListing,
} from "./publishShared";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function answer(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status, statusText: "",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const IN_DOUBT = {
  ebay: { attempt_state: "unknown", attempt_id: "att-1",
          attempt_at: "2026-12-21T10:00:00+00:00" },
};

const LISTING = {
  title: "Enamel Coffee Pot", description: "Body", price: 24.5, currency: "USD",
  quantity: 1, condition: "USED_EXCELLENT", category_id: "11450",
  images: ["a.jpg"], package_weight_lb: 1, package_weight_oz: 0,
  fulfillment_policy_id: "fp-1",
};

let host;
let root;
let calls;
let skipping;

beforeEach(() => {
  localStorage.clear();
  resetDraftWork();
  calls = [];
  skipping = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
  vi.stubGlobal("requestAnimationFrame", (fn) => { fn(); return 1; });
});

afterEach(async () => {
  MotionGlobalConfig.skipAnimations = skipping;
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const posted = (path) => calls.filter((c) => c.path === path && c.method === "POST");
const publishes = () => calls.filter((c) => c.path.startsWith("/api/publish"));
const checks = (id) => posted(`/api/listings/${id}/reconcile`);

/* ── The publish key ───────────────────────────────────────────────────── */

describe("the publish key", () => {
  // The server answers each publish from `replies`, in order.
  function server(replies) {
    vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
      const path = String(url);
      const body = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
      calls.push({ path, method: opts.method || "GET", body });
      if (path.startsWith("/api/save/")) return answer({ ok: true });
      if (path === "/api/publish") return answer(replies.shift());
      if (path.endsWith("/reconcile")) return answer(replies.shift());
      return answer({});
    }));
  }
  const keys = () => publishes().map((c) => c.body.idempotency_key);

  it("is the same on the press after an answer nobody could settle", async () => {
    server([{ error: true, outcome_unknown: true, state: "unknown" },
            { published: true, listing_id: "1", state: "confirmed" }]);

    await publishListing("d1", LISTING, null, "live", { account: "7" });
    await publishListing("d1", LISTING, null, "live", { account: "7" });

    expect(keys()[0]).toMatch(/^pk-[0-9a-f]{32}$/);
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("is new on the press after a settled answer, refusal included", async () => {
    server([{ error: true, issues: [{ title: "Add a weight" }], state: "failed" },
            { published: true, listing_id: "1", state: "confirmed" },
            { published: true, listing_id: "1", state: "confirmed" }]);

    await publishListing("d1", LISTING, null, "live", { account: "7" });
    await publishListing("d1", LISTING, null, "live", { account: "7" });
    await publishListing("d1", LISTING, null, "live", { account: "7" });

    const [a, b, c] = keys();
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("is kept under the seller's account and swept with it", async () => {
    server([{ error: true, outcome_unknown: true }]);
    await publishListing("d1", LISTING, null, "live", { account: "7" });

    const stored = Object.keys(localStorage);
    expect(stored).toContain("thryft-u:7:publish-key:d1");
    expect(publishKeyFor("8", "d1")).not.toBe(keys()[0]);

    forgetAccount("7");
    expect(localStorage.getItem("thryft-u:7:publish-key:d1")).toBeNull();
  });

  it("is not sent for a guest, or for a draft save", async () => {
    server([{ published: true }, { draft: true }]);

    await publishListing("d1", LISTING, null, "live");
    await publishListing("d1", LISTING, null, "draft", { account: "7" });

    expect(keys()).toEqual([undefined, undefined]);
  });

  it("goes when a check settles the doubt, and stays while it doesn't", async () => {
    server([{ error: true, outcome_unknown: true },
            { state: "unknown", message: "Not yet." },
            { state: "confirmed", listing_id: "1" }]);
    await publishListing("d1", LISTING, null, "live", { account: "7" });
    const key = keys()[0];

    await checkPublish("d1", { account: "7" });
    expect(heldPublishKey("7", "d1")).toBe(key);

    await checkPublish("d1", { account: "7" });
    expect(heldPublishKey("7", "d1")).toBe("");
  });

  // The server answers a key it has seen before looking at anything else.
  // A create that landed while this phone was offline, then an edit and
  // Update: under the old key that Update would be answered "published"
  // from the create, and the edit would never reach eBay.
  it("is new when the press sends something else, so an edit is never answered from before", async () => {
    server([{ error: true, outcome_unknown: true },
            { published: true, listing_id: "1", state: "confirmed" },
            { error: true, outcome_unknown: true },
            { published: true, listing_id: "1", state: "confirmed" }]);

    await publishListing("d1", LISTING, null, "live", { account: "7" });
    await publishListing("d1", { ...LISTING, price: 30 }, null, "live", { account: "7" });
    expect(keys()[1]).not.toBe(keys()[0]);

    // The same request again is still the same key.
    await publishListing("d2", LISTING, null, "live", { account: "7" });
    await publishListing("d2", { ...LISTING }, null, "live", { account: "7" });
    expect(keys()[3]).toBe(keys()[2]);
    expect(localStorage.getItem("thryft-u:7:publish-key:d2")).toBeNull();
  });

  it("reads the record's doubt, and only an open one", () => {
    expect(attemptInDoubt({ marketplaces: IN_DOUBT })).toBe("unknown");
    expect(attemptInDoubt({ marketplaces: { ebay: { attempt_state: "pending" } } }))
      .toBe("pending");
    expect(attemptInDoubt({ marketplaces: { ebay: { attempt_state: "failed" } } })).toBe("");
    expect(attemptInDoubt({})).toBe("");
    expect(attemptInDoubt(null)).toBe("");
  });
});

/* ── The editor's bar ──────────────────────────────────────────────────── */

function barStub(over = {}) {
  return {
    sessionId: "s1", isLive: false, blockers: [], chipTargets: null,
    publishResult: null, saveStatus: "saved", ebayListingId: "",
    setFixTarget: () => {}, dismissPublishResult: () => {},
    flushSave: async () => {}, publish: (mode) => calls.push({ path: "publish", mode }),
    refine: async () => true, runPreflight: () => {}, endListing: () => {},
    collect: () => ({}),
    checkAgain: () => calls.push({ path: "check" }), checking: false,
    publishDoubt: "",
    ...over,
  };
}

async function renderBar(w) {
  vi.stubGlobal("fetch", vi.fn(() => answer({})));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><PublishBar w={w} /></AppProvider></ToastProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const barText = () => host.querySelector("[data-publish-bar]").textContent || "";
const barButton = (label) => [...host.querySelectorAll("[data-publish-bar] button")]
  .find((b) => (b.textContent || "").trim().includes(label));
// "Publish Live" with eBay connected, "Publish" without (a dry run): either
// is the button that sends a publish.
const publishButtonOnBar = () => [...host.querySelectorAll("[data-publish-bar] button")]
  .find((b) => /^Publish( Live)?$/.test((b.textContent || "").trim()));

describe("the editor's bar", () => {
  it("offers Check again in place of Publish when the record is in doubt", async () => {
    await renderBar(barStub({ publishDoubt: "unknown" }));

    expect(barText()).toContain("Not confirmed yet");
    expect(barText()).toContain("Check again to ask eBay before publishing");
    expect(publishButtonOnBar()).toBeUndefined();
    await act(async () => { barButton("Check again").click(); });
    expect(calls).toEqual([{ path: "check" }]);
  });

  it("puts the doubt ahead of the fields still missing", async () => {
    // A listing that may already be live is not "kept off eBay" by a field.
    await renderBar(barStub({
      publishDoubt: "unknown",
      blockers: [{ key: "price", label: "Price", target: "price", why: "Add a price." }],
    }));

    expect(barText()).toContain("Not confirmed yet");
    expect(barText()).not.toContain("keeping this off");
    expect(barButton("Check again")).toBeTruthy();
    expect(publishButtonOnBar()).toBeUndefined();
  });

  it("does the same after a publish this visit could not confirm", async () => {
    await renderBar(barStub({
      publishResult: { error: true, outcome_unknown: true, message: "We can't tell." },
    }));

    expect(publishButtonOnBar()).toBeUndefined();
    expect(barButton("Check again")).toBeTruthy();
  });

  it("says a check that is still unsure in its own words, not as a timeout", async () => {
    await renderBar(barStub({
      publishResult: { error: true, outcome_unknown: true, checked: true,
                       state: "unknown", message: "eBay doesn't show this listing yet." },
    }));

    const status = host.querySelector('[data-publish-result] [role="status"]');
    expect(status.textContent).toContain("Still not confirmed");
    expect(status.textContent).toContain("eBay doesn't show this listing yet.");
    expect(status.textContent).not.toContain("didn't answer in time");
  });

  it("goes back to Publish when the check found it isn't on eBay", async () => {
    await renderBar(barStub({
      publishDoubt: "unknown",   // the record the check has just settled
      publishResult: { checked: true, state: "failed",
                       message: "eBay doesn't have this listing. You can publish it again." },
    }));

    expect(publishButtonOnBar()).toBeTruthy();
    expect(barButton("Check again")).toBeUndefined();
    expect(barText()).toContain("Ready to publish");
    const panel = host.querySelector("[data-publish-result]");
    expect(panel.querySelector('[role="status"]').textContent)
      .toContain("You can publish it again");
  });

  it("asks nothing of a live listing's Update button", async () => {
    await renderBar(barStub({ isLive: true, publishDoubt: "" }));
    expect(barButton("Check again")).toBeUndefined();
    expect(barButton("Update Live Listing")).toBeTruthy();
  });
});

/* ── The editor, end to end through the hook ───────────────────────────── */

function Probe({ onValue }) {
  const app = useApp();
  const form = useListingForm();
  useEffect(() => { onValue({ app, form }); });
  return null;
}

function editorServer(check) {
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const path = String(url);
    const body = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    calls.push({ path, method: opts.method || "GET", body });
    if (path === "/api/listings/s1/reconcile") return answer(check);
    if (path === "/api/listings/s1" && !opts.method) {
      return answer({ id: "s1", status: "draft",
                      listing: { ...LISTING, marketplaces: IN_DOUBT } });
    }
    if (opts.method === "PATCH") return answer({ ok: true });
    if (path.startsWith("/api/save/")) return answer({ saved: true });
    return answer({});
  }));
}

async function mountEditor() {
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
    value.app.setSession({ sessionId: "s1", status: "draft",
                           listing: { ...LISTING, marketplaces: IN_DOUBT } });
  });
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
  return () => value;
}

describe("the editor", () => {
  it("knows the record is in doubt without a publish having been pressed", async () => {
    editorServer({ state: "unknown" });
    const get = await mountEditor();
    expect(get().form.publishDoubt).toBe("unknown");
    expect(get().form.publishResult).toBeNull();
  });

  it("asks the server, sends no publish, and shows the listing live when eBay has it", async () => {
    editorServer({
      state: "confirmed", published: true, adopted: true, listing_id: "110000000777",
      url: "https://www.ebay.com/itm/110000000777", message: "Found it: this listing is live on eBay.",
      status: "published",
      listing: { ...LISTING, source: "ebay", ebay_listing_id: "110000000777", marketplaces: {} },
    });
    const get = await mountEditor();

    await act(async () => { await get().form.checkAgain(); });

    expect(checks("s1")).toHaveLength(1);
    expect(publishes()).toHaveLength(0);
    expect(get().form.publishResult.published).toBe(true);
    expect(get().form.publishResult.listing_id).toBe("110000000777");
    expect(get().app.session.status).toBe("published");
    expect(get().form.publishDoubt).toBe("");
  });

  it("clears the doubt when eBay says it isn't there", async () => {
    editorServer({
      state: "failed", published: false, status: "draft",
      message: "eBay doesn't have this listing, so the earlier publish didn't go through. "
        + "You can publish it again.",
      listing: { ...LISTING, marketplaces: {} },
    });
    const get = await mountEditor();

    await act(async () => { await get().form.checkAgain(); });

    expect(get().form.publishDoubt).toBe("");
    expect(get().form.publishResult).toMatchObject({ checked: true, state: "failed" });
    expect(get().app.session.status).toBe("draft");
    expect(publishes()).toHaveLength(0);
  });

  it("keeps the doubt, with eBay's words, when it still can't tell", async () => {
    editorServer({
      state: "unknown", published: false, lookup: "early", retry_after: 90,
      message: "eBay doesn't show this listing yet.", status: "draft",
      listing: { ...LISTING, marketplaces: IN_DOUBT },
    });
    const get = await mountEditor();

    await act(async () => { await get().form.checkAgain(); });

    expect(get().form.publishDoubt).toBe("unknown");
    expect(get().form.publishResult).toMatchObject({
      outcome_unknown: true, checked: true, message: "eBay doesn't show this listing yet." });
  });
});

/* ── The drafts card ───────────────────────────────────────────────────── */

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: true },
  "/api/ebay/status": { connected: false },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/insights": { recommendations: [] },
};

function gridServer(check) {
  const srv = {
    record: { id: "d1", status: "draft", updated_at: "2026-12-21T00:00:00Z",
              listing: { ...LISTING, marketplaces: IN_DOUBT } },
  };
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    const body = typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    calls.push({ path, method: opts.method || "GET", body });
    if (path === "/api/listings/d1/reconcile") {
      const res = check(srv);
      return answer({ ...res, listing: srv.record.listing, status: srv.record.status });
    }
    if (path === "/api/publish") return answer({ error: true, outcome_unknown: true });
    if (path.startsWith("/api/listings/")) return answer(JSON.parse(JSON.stringify(srv.record)));
    if (path.startsWith("/api/listings")) {
      return answer({ authed: true, db: { configured: true, connected: true },
                      listings: [JSON.parse(JSON.stringify(srv.record))] });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return answer(key ? BASE[key] : {});
  }));
  return srv;
}

async function mountGrid() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><DraftsStrip /></AppProvider></ToastProvider>);
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const card = () => host.querySelector('[data-draft-card="d1"]');
const cardButton = (label) => [...(card()?.querySelectorAll("button") || [])]
  .find((b) => (b.textContent || "").trim() === label);
const page = () => document.body.textContent || "";

async function press(el) {
  expect(el, "tried to press something that isn't on screen").toBeTruthy();
  await act(async () => { el.click(); });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

describe("a drafts card the record says is in doubt", () => {
  it("says so after a reload, and offers Check again with Publish held back", async () => {
    gridServer(() => ({ state: "unknown" }));
    await mountGrid();

    expect(card().textContent).toContain("eBay never confirmed the last publish");
    expect(cardButton("Check again")).toBeTruthy();
    expect(cardButton("Publish").disabled).toBe(true);
  });

  it("leaves the grid as live when eBay has it, and sends no publish", async () => {
    gridServer((srv) => {
      srv.record.status = "published";
      srv.record.listing = { ...srv.record.listing, ebay_listing_id: "110000000777",
                             source: "ebay", marketplaces: {} };
      return { state: "confirmed", published: true, listing_id: "110000000777",
               message: "Found it: this listing is live on eBay." };
    });
    await mountGrid();

    await press(cardButton("Check again"));

    expect(checks("d1")).toHaveLength(1);
    expect(publishes()).toHaveLength(0);
    expect(card()).toBeNull();
    expect(page()).toContain("is live on eBay");
  });

  it("is publishable again when eBay says it isn't there", async () => {
    gridServer((srv) => {
      srv.record.listing = { ...srv.record.listing, marketplaces: {} };
      return { state: "failed",
               message: "eBay doesn't have this listing, so the earlier publish didn't go "
                 + "through. You can publish it again." };
    });
    await mountGrid();

    await press(cardButton("Check again"));

    expect(card().textContent).not.toContain("eBay never confirmed");
    expect(cardButton("Publish").disabled).toBe(false);
    expect(page()).toContain("You can publish it again");
    expect(publishes()).toHaveLength(0);
  });

  it("stays in doubt, saying why, when eBay still can't say", async () => {
    gridServer(() => ({ state: "unknown",
                        message: "We couldn't get an answer from eBay just now." }));
    await mountGrid();

    await press(cardButton("Check again"));

    expect(card().textContent).toContain("eBay never confirmed the last publish");
    expect(page()).toContain("We couldn't get an answer from eBay just now.");
    expect(cardButton("Publish").disabled).toBe(true);
  });
});
