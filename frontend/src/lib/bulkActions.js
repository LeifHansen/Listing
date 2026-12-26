/* What the Manage tab's selection bar says about a run, before and after.
 *
 * Every bulk action on the bar is a job that reports {changed, skipped,
 * failed, results}; every one of them toasted that report the same way, in a
 * copy of the same eleven lines. One copy now. */

import { reasonLines, runOutcome } from "@/lib/bulkReport";
import { keptWhenEnded } from "@/lib/listingsView";

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/* The toast for a finished run. `did(n)` says what happened to the changed
   ones ("Relisted 3 listings with fresh copy"); `empty` is the line when
   nothing was. Returns [message, options] for toast().

   It says how the run went and does not round it up: a run where some
   failed is a warning headed "Not all of them went through", not a success
   with "· 2 failed" at the end of it, and one where all failed is an error.
   `retry(ids)`, when given, puts "Retry the failed" on the toast for the
   listings that failed (not the skipped ones: runOutcome), and the toast
   then stays until it is dismissed or used -- a button that vanishes while
   the seller is still reading the reasons is no button. */
export function bulkToast(res, { did, empty = "Nothing to change.", retry }) {
  const parts = [];
  if (res.changed) parts.push(did(res.changed, res));
  if (res.skipped) parts.push(`${res.skipped} skipped`);
  if (res.failed) parts.push(`${res.failed} failed`);
  const results = res.results || {};
  const lines = reasonLines([...(results.failed || []), ...(results.skipped || [])]);
  const outcome = runOutcome(res);
  let kind = "info";
  if (outcome.failed) kind = outcome.changed ? "warning" : "error";
  else if (outcome.changed) kind = "success";
  const options = { kind, ttl: lines.length ? 12000 : undefined };
  if (outcome.failed && outcome.changed) options.title = "Not all of them went through";
  if (retry && outcome.failedIds.length) {
    const ids = outcome.failedIds;
    options.action = {
      label: ids.length === 1 ? "Retry the failed one" : `Retry the ${ids.length} failed`,
      onClick: () => retry(ids),
    };
    options.sticky = true;
  }
  return [[parts.join(" · ") || empty, ...lines].join("\n"), options];
}

/* The confirm for "End listings": what will become of the cards, which is
   not the same for every listing — a copy the store sync made is removed on
   the spot, a listing made here is kept under Inactive for the grace period
   (lib/listingsView.keptWhenEnded mirrors the server's rule). */
export function endingSummary(items, graceDays) {
  const kept = items.filter(keptWhenEnded).length;
  const removed = items.length - kept;
  const n = items.length;
  const head = n === 1
    ? `"${items[0].listing?.title || items[0].title || "This listing"}" comes off eBay immediately.`
    : `${plural(n, "listing")} come off eBay immediately.`;
  const fate = [];
  if (kept) {
    fate.push(`${n === 1 ? "It moves" : `${kept} move`} to Inactive, where you `
      + `can relist ${kept === 1 ? "it" : "them"} — we clear ${kept === 1 ? "it" : "them"} `
      + `out after ${graceDays} days.`);
  }
  if (removed) {
    fate.push(`${n === 1 ? "Its card is" : `${removed} card${removed === 1 ? " is" : "s are"}`} `
      + "removed from here — "
      + `${removed === 1 ? "that one is a copy" : "those are copies"} of your eBay `
      + "listing, with nothing of yours in it to keep.");
  }
  return [head, ...fate].join(" ");
}
