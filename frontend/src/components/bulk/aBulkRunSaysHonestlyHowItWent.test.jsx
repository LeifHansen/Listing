/* A bulk run says how it went and does not round it up.
 *
 * Before: a run where 3 of 5 prices came down and 2 failed toasted as a
 * success ("Lowered 3 prices by 10% · 2 failed", in the green), the reasons
 * for the failures were cut at three, and nothing offered the failed ones
 * another try. The state kit's "bulk complete" drawing was not used at all.
 *
 * What is pinned here: runOutcome is the one judge of a run -- "complete"
 * only when every listing asked about changed; the toast is a success only
 * then (or when the rest were merely left alone), a warning headed so when
 * some failed, an error when all did; Retry is offered for the failed ones
 * and never for the skipped, and a toast carrying it stays until used; the
 * result card draws the celebration only for a complete run, and lists
 * every listing that did not go through, with its reason. The toast's
 * wording is pinned by the per-action tests (lowerPricesFromTheManageTab
 * and the rest) and is unchanged. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bulkToast } from "@/lib/bulkActions";
import { runOutcome } from "@/lib/bulkReport";
import { BulkRunResult } from "./BulkRunResult";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const row = (id, message) => ({ listing_id: id, title: `Listing ${id}`, message });
const did = (n) => `Lowered ${n} price${n === 1 ? "" : "s"} by 10%`;

const COMPLETE = { changed: 2, skipped: 0, failed: 0,
  results: { changed: [row("a"), row("b")], skipped: [], failed: [] } };
const PARTIAL = { changed: 1, skipped: 1, failed: 2,
  results: { changed: [row("a")], skipped: [row("b", "No longer live on eBay.")],
    failed: [row("c", "eBay timed out."), row("d", "eBay said no.")] } };
const ALL_FAILED = { changed: 0, skipped: 0, failed: 1,
  results: { changed: [], skipped: [], failed: [row("c", "eBay timed out.")] } };
const ONLY_SKIPPED = { changed: 0, skipped: 1, failed: 0,
  results: { changed: [], skipped: [row("b", "Nobody is watching that listing yet.")], failed: [] } };

describe("a bulk run's outcome", () => {
  it("is complete only when every listing it was asked about changed", () => {
    expect(runOutcome(COMPLETE).kind).toBe("complete");
    expect(runOutcome(PARTIAL)).toMatchObject({ kind: "partial", changed: 1, failed: 2,
      skipped: 1, total: 4, failedIds: ["c", "d"] });
    expect(runOutcome({ changed: 1, skipped: 1, failed: 0 }).kind).toBe("partial");
    expect(runOutcome(ALL_FAILED).kind).toBe("failed");
    expect(runOutcome(ONLY_SKIPPED).kind).toBe("nothing");
    expect(runOutcome({}).kind).toBe("nothing");
  });
});

describe("the toast for a finished run", () => {
  it("is a success only when nothing failed", () => {
    expect(bulkToast(COMPLETE, { did })[1]).toMatchObject({ kind: "success" });
    expect(bulkToast(COMPLETE, { did })[1].title).toBeUndefined();
    const [message, opts] = bulkToast(PARTIAL, { did });
    expect(opts).toMatchObject({ kind: "warning", title: "Not all of them went through" });
    expect(message.split("\n")[0]).toBe("Lowered 1 price by 10% · 1 skipped · 2 failed");
    expect(message).toContain("Listing c: eBay timed out.");
    expect(bulkToast(ALL_FAILED, { did })[1]).toMatchObject({ kind: "error" });
    expect(bulkToast(ONLY_SKIPPED, { did, empty: "Nothing to lower." })).toEqual([
      "1 skipped\n• Listing b: Nobody is watching that listing yet.",
      { kind: "info", ttl: 12000 },
    ]);
    expect(bulkToast({ changed: 0, skipped: 0, failed: 0 }, { did, empty: "Nothing to lower." }))
      .toEqual(["Nothing to lower.", { kind: "info", ttl: undefined }]);
  });

  it("offers to retry the failed ones, not the skipped, and stays until used", () => {
    const retry = vi.fn();
    const [, opts] = bulkToast(PARTIAL, { did, retry });
    expect(opts.action.label).toBe("Retry the 2 failed");
    expect(opts.sticky).toBe(true);
    opts.action.onClick();
    expect(retry).toHaveBeenCalledWith(["c", "d"]);
    expect(bulkToast(ALL_FAILED, { did, retry })[1].action.label).toBe("Retry the failed one");
    // Nothing failed: nothing to retry, and the toast goes on its own.
    const [, skippedOnly] = bulkToast(ONLY_SKIPPED, { did, retry });
    expect(skippedOnly.action).toBeUndefined();
    expect(skippedOnly.sticky).toBeUndefined();
  });
});

describe("the result card", () => {
  let root;
  let host;
  const render = async (el) => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(el); });
    return host;
  };
  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    document.body.innerHTML = "";
  });

  it("celebrates only a run where every listing went through", async () => {
    await render(<BulkRunResult report={COMPLETE} did={did} onDismiss={() => {}} />);
    expect(host.querySelector("img").getAttribute("src")).toContain("success-bulk-complete");
    expect(host.textContent).toContain("Lowered 2 prices by 10%");
    expect(host.textContent).toContain("All 2 went through.");
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Done"]);
  });

  it("says how many went through, lists every one that did not and why, and retries the failed", async () => {
    const onRetry = vi.fn();
    const failed = Array.from({ length: 5 }, (_, i) => row(`f${i}`, `Reason ${i}.`));
    const report = { changed: 1, skipped: 0, failed: 5,
      results: { changed: [row("a")], skipped: [], failed } };
    await render(<BulkRunResult report={report} did={did} onRetry={onRetry} onDismiss={() => {}} />);
    expect(host.querySelector("img")).toBeFalsy();
    expect(host.firstElementChild.dataset.bulkResult).toBe("partial");
    expect(host.textContent).toContain("1 of 6 went through.");
    expect(host.textContent).toContain("5 didn't go through");
    // All five, not the toast's three and a count.
    expect(host.querySelectorAll("li")).toHaveLength(5);
    expect(host.textContent).toContain("Listing f4: Reason 4.");
    const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry the 5 failed");
    await act(async () => { retry.click(); });
    expect(onRetry).toHaveBeenCalledWith(["f0", "f1", "f2", "f3", "f4"]);
  });

  it("does not celebrate or offer a retry when the rest were only left alone", async () => {
    const report = { changed: 1, skipped: 1, failed: 0,
      results: { changed: [row("a")], skipped: [row("b", "No longer live on eBay.")], failed: [] } };
    await render(<BulkRunResult report={report} did={did} onRetry={() => {}} onDismiss={() => {}} />);
    expect(host.querySelector("img")).toBeFalsy();
    expect(host.textContent).toContain("Left alone");
    expect(host.textContent).toContain("Listing b: No longer live on eBay.");
    expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Dismiss"]);
  });
});
