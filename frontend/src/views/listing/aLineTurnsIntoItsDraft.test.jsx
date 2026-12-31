/* A batch is one screen after the upload: each approved line turns into its
 * draft where it stands.
 *
 * It used to be two. The seller checked the sorted pile on one, pressed
 * Approve and Continue, and was handed over to a second screen that listed
 * the same items again as drafts, filling up in whatever order they finished.
 *
 * What makes one screen of it, and what these pin on the real batch screen
 * against a job that moves the way the server's does: the lines stay put on
 * the tap (before any poll has answered), each one is swapped for the card of
 * the draft written FROM IT however out of order they land, no line ever
 * vanishes between the two, and the item the AI could not do says so in its
 * own place. And that nothing is written until the seller approves.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { BulkQueue } from "./BulkMode";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: true },
  "/api/ebay/status": { connected: true },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
};

const NAMES = ["Pyrex 403 bowl", "Lacoste polo", "Sony Walkman"];
const pending = NAMES.map((name, gi) => ({
  gi, key: gi, name, photo_count: 1,
  photos: [`/media/stg/optimized/img_00${gi}.jpg`],
}));

const draft = (gi) => ({
  id: `s${gi}`, status: "draft", updated_at: `2026-03-0${gi + 1}T00:00:00Z`,
  listing: {
    title: `${NAMES[gi]}, written`, price: 20 + gi, quantity: 1,
    condition: "USED_EXCELLENT", category_id: "11450", images: ["a.jpg"],
    package_weight_lb: 1, package_weight_oz: 0, fulfillment_policy_id: "fp1",
  },
});
const item = (gi, extra = {}) => ({
  gi, session_id: `s${gi}`, status: "draft", title: NAMES[gi], ...extra });

function json(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

let host;
let root;
let job;        // what the next status poll answers
let listings;   // what /api/listings answers
let holdList;   // a promise /api/listings waits on, when set
let approvals;

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
/** Let the next status poll go out and land. */
const poll = () => act(async () => { vi.advanceTimersByTime(1500); await flush(); });

/** The screen's lines, top to bottom: a draft's card by its title, a line
 *  still being written by its name and "…", a failed one by its name and "!".
 *  Read off what is on screen rather than off the component. */
function lines() {
  return [...host.querySelectorAll(".line-clamp-2, p")]
    .map((el) => {
      const text = el.textContent.trim();
      if (el.tagName === "P") {
        return el.closest(".bg-warning-soft") && NAMES.includes(text) ? `${text}!` : null;
      }
      if (/, written$/.test(text)) return text;
      return NAMES.includes(text) && el.parentElement.textContent.includes("Writing")
        ? `${text}…` : null;
    })
    .filter(Boolean);
}
const button = (text) => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.trim().startsWith(text));
const click = (el) => act(async () => { el.click(); await flush(); });

beforeEach(async () => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  approvals = [];
  listings = [];
  holdList = null;
  job = { id: "job1", done: false, phase: "awaiting_notes", current: 0,
          total_items: 3, total_photos: 3, items: [], pending_items: pending };
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path === "/api/bulk/notes/job1") {
      approvals.push(JSON.parse(opts.body));
      return json({ ok: true, items: 3 });
    }
    if (path.startsWith("/api/bulk/status/")) return json(job);
    if (path.startsWith("/api/listings/merge/preview")) return json({ conflicts: [] });
    if (path.startsWith("/api/listings")) {
      if (holdList) await holdList;
      return json({ authed: true, db: { configured: true, connected: true }, listings });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return key ? json(BASE[key]) : json({ detail: "Not found" });
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider>
        <BulkQueue jobId="job1" onExit={() => {}} onSettled={() => {}} />
      </AppProvider></ToastProvider>,
    );
    await flush();
  });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** The job once the answer is in: drafting, with these items landed. */
const drafting = (...items) => ({
  ...job, phase: "identifying", pending_items: null, items,
  current: items.length,
  drafting_items: pending.map(({ gi, key, name, photos }) => (
    { gi, key, name, photo: photos[0] })),
});

describe("the review and the drafts are one screen", () => {
  it("writes nothing until the seller approves", async () => {
    expect(lines()).toEqual([]);
    expect(button("Publish all")).toBeUndefined();
    await poll();
    expect(approvals).toEqual([]);

    await click(button("Approve and Continue"));
    expect(approvals).toHaveLength(1);
  });

  it("keeps every line where it was on the tap, before a poll has answered", async () => {
    await click(button("Approve and Continue"));
    expect(lines()).toEqual(["Pyrex 403 bowl…", "Lacoste polo…", "Sony Walkman…"]);
  });

  it("swaps each line for its own draft, in the pile's order, however they land", async () => {
    await click(button("Approve and Continue"));

    // The last one finishes first.
    listings = [draft(2)];
    job = drafting(item(2));
    await poll();
    expect(lines()).toEqual(["Pyrex 403 bowl…", "Lacoste polo…", "Sony Walkman, written"]);
    expect(host.textContent).toContain("Drafts (1 of 3)");
    // Ready to edit and publish while the others are still being written.
    expect(button("Edit")).toBeTruthy();
    expect(button("Publish all (1)").disabled).toBe(false);

    // Then the first. The store hands them back newest-edited first; the
    // screen keeps the order the seller shot them in.
    listings = [draft(2), draft(0)];
    job = drafting(item(0), item(2));
    await poll();
    expect(lines()).toEqual([
      "Pyrex 403 bowl, written", "Lacoste polo…", "Sony Walkman, written"]);

    listings = [draft(2), draft(1), draft(0)];
    job = { ...drafting(item(0), item(1), item(2)), done: true, phase: "done" };
    await poll();
    expect(lines()).toEqual([
      "Pyrex 403 bowl, written", "Lacoste polo, written", "Sony Walkman, written"]);
    expect(host.textContent).toContain("3 listings written and saved in Drafts");
    expect(host.textContent).toContain("Drafts (3)");
  });

  it("holds the line until the draft that replaces it is there to show", async () => {
    await click(button("Approve and Continue"));
    let release;
    holdList = new Promise((r) => { release = r; });
    listings = [draft(1)];
    job = drafting(item(1));
    await poll();
    // Drafted, but its card has not been read back yet: no hole meanwhile.
    expect(lines()).toEqual(["Pyrex 403 bowl…", "Lacoste polo…", "Sony Walkman…"]);

    await act(async () => { release(); await flush(); });
    expect(lines()).toEqual(["Pyrex 403 bowl…", "Lacoste polo, written", "Sony Walkman…"]);
  });

  it("says what went wrong with an item in that item's own place", async () => {
    await click(button("Approve and Continue"));
    listings = [draft(0), draft(2)];
    job = { ...drafting(item(0), item(1, { status: "error", error: "Too blurry to read." }),
                        item(2)), done: true, phase: "done" };
    await poll();
    expect(lines()).toEqual([
      "Pyrex 403 bowl, written", "Lacoste polo!", "Sony Walkman, written"]);
    expect(host.textContent).toContain("Too blurry to read.");
    // It is not a listing, and is not counted as one.
    expect(host.textContent).toContain("2 listings written and saved in Drafts");
  });

  it("stops saying Writing once the batch has stopped", async () => {
    await click(button("Approve and Continue"));
    listings = [draft(0)];
    job = { ...drafting(item(0)), done: true, cancelled: true, phase: "done" };
    await poll();
    expect(lines()).toEqual(["Pyrex 403 bowl, written"]);
    expect(host.textContent).toContain("Batch stopped — 1 item saved in Drafts");
  });

  it("has the same Merge on the drafts: greyed out until two are ticked", async () => {
    await click(button("Approve and Continue"));
    listings = [draft(0), draft(1), draft(2)];
    job = { ...drafting(item(0), item(1), item(2)), done: true, phase: "done" };
    await poll();
    const ticks = () => [...host.querySelectorAll('input[aria-label^="Select "]')];
    expect(ticks()).toHaveLength(3);
    expect(button("Merge").disabled).toBe(true);

    await click(ticks()[0]);
    expect(button("Merge").disabled).toBe(true);
    // Publish all gives way to what the tick says.
    expect(button("Publish selected (1)")).toBeTruthy();
    expect(button("Publish all")).toBeUndefined();

    await click(ticks()[1]);
    expect(button("Merge (2)").disabled).toBe(false);
    await click(button("Merge (2)"));
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog.textContent).toContain("Pyrex 403 bowl, written");
    expect(dialog.textContent).toContain("Lacoste polo, written");
  });
});
