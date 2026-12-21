/* The record a publish reads before it sends: which quick edits on a draft
 * card are still on their way, and which the server refused.
 *
 * A publish from a card waits on this (settleDraftPatches) so that the price
 * typed into the card is saved before the listing is read back and sent.
 * The rules it depends on: an edit counts from the moment it is made — the
 * same tap that commits a price starts the publish — the wait covers an edit
 * that starts while it waits, and a refusal is kept until the field is saved
 * or the seller lets it go.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  dismissDraftPatch, draftPatchFailures, draftPatchPending, resetDraftWork,
  settleDraftPatches, trackDraftPatch,
} from "./draftPatches";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

afterEach(() => { resetDraftWork(); });

describe("quick edits on their way to the server", () => {
  it("counts an edit from the moment it is made, before any answer", () => {
    const sent = deferred();
    trackDraftPatch("d1", { patch: { price: 120 }, what: "the price" }, () => sent.promise);
    expect(draftPatchPending("d1")).toBe(true);
    expect(draftPatchPending("d2")).toBe(false);
  });

  it("makes a publish wait for the answer", async () => {
    const sent = deferred();
    trackDraftPatch("d1", { patch: { price: 120 }, what: "the price" }, () => sent.promise);
    let done = false;
    const waiting = settleDraftPatches("d1").then((failed) => { done = true; return failed; });
    await Promise.resolve();
    expect(done).toBe(false);
    sent.resolve({ ok: true });
    expect(await waiting).toEqual([]);
    expect(draftPatchPending("d1")).toBe(false);
  });

  it("also waits for an edit that starts while it is waiting", async () => {
    const first = deferred();
    const second = deferred();
    trackDraftPatch("d1", { patch: { price: 120 }, what: "the price" }, () => first.promise);
    const waiting = settleDraftPatches("d1");
    trackDraftPatch("d1", { patch: { listing_format: "AUCTION" }, what: "the selling format" },
      () => second.promise);
    first.resolve();
    await Promise.resolve();
    second.reject(new Error("The database is busy."));
    const failed = await waiting;
    expect(failed.map((f) => f.what)).toEqual(["the selling format"]);
  });

  it("keeps a refusal, with what was not saved and why", async () => {
    const out = await trackDraftPatch("d1",
      { patch: { price: 120 }, what: "the price", shown: "price $120.00" },
      () => Promise.reject(new Error("The database is busy.")));
    expect(out).toEqual({ ok: false, message: "The database is busy." });
    expect(draftPatchFailures("d1")).toEqual([{
      fields: "price", patch: { price: 120 }, what: "the price",
      shown: "price $120.00", message: "The database is busy.",
    }]);
  });

  it("clears a refusal once the same field saves", async () => {
    await trackDraftPatch("d1", { patch: { price: 120 }, what: "the price" },
      () => Promise.reject(new Error("busy")));
    // A different field saving says nothing about the price.
    await trackDraftPatch("d1", { patch: { auction_start_price: 9 }, what: "the price" },
      () => Promise.resolve());
    expect(draftPatchFailures("d1")).toHaveLength(1);
    await trackDraftPatch("d1", { patch: { price: 120 }, what: "the price" },
      () => Promise.resolve());
    expect(draftPatchFailures("d1")).toEqual([]);
  });

  it("forgets a refusal the seller lets go", async () => {
    await trackDraftPatch("d1", { patch: { price: 120 }, what: "the price" },
      () => Promise.reject(new Error("busy")));
    dismissDraftPatch("d1", "price");
    expect(await settleDraftPatches("d1")).toEqual([]);
  });

  it("treats a send that throws on the spot as a refusal, not a crash", async () => {
    const out = await trackDraftPatch("d1", { patch: { price: 1 }, what: "the price" },
      () => { throw new Error("offline"); });
    expect(out.ok).toBe(false);
    expect(draftPatchPending("d1")).toBe(false);
  });

  // Two edits of one field can be on their way at once: a price typed, then
  // a suggested price tapped before the first answer came. Whether the field
  // is saved is the NEWER one's answer. An older refusal arriving late used
  // to sit under a price that had saved, stop the publish, and offer a Retry
  // that would put the older number back over the newer.
  it("lets the newest edit of a field decide whether it is saved", async () => {
    const typed = deferred();
    const tapped = deferred();
    trackDraftPatch("d1", { patch: { price: 30 }, what: "the price" }, () => typed.promise);
    trackDraftPatch("d1", { patch: { price: 39.99 }, what: "the price" }, () => tapped.promise);
    tapped.resolve();
    await Promise.resolve();
    typed.reject(new Error("The database is busy."));
    expect(await settleDraftPatches("d1")).toEqual([]);
  });

  it("keeps the newest edit's refusal when an older one saves after it", async () => {
    const typed = deferred();
    const tapped = deferred();
    trackDraftPatch("d1", { patch: { price: 30 }, what: "the price" }, () => typed.promise);
    trackDraftPatch("d1", { patch: { price: 39.99 }, what: "the price" }, () => tapped.promise);
    tapped.reject(new Error("The database is busy."));
    await Promise.resolve();
    typed.resolve();
    const failed = await settleDraftPatches("d1");
    expect(failed.map((f) => f.patch)).toEqual([{ price: 39.99 }]);
  });
});
