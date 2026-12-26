/* The one thing Home asks the seller to do next.
 *
 * Home used to offer six or seven ways to start a listing — a hero button,
 * three tiles that all opened the same uploader under different names, a
 * "Listed today" tile, an empty-state button — while the things that were
 * actually waiting for the seller had no place on it at all. "Continue" did
 * exist, but it REPLACED "Create a listing" rather than being chosen over it,
 * and it named whichever draft was newest whether or not anything was missing
 * from it.
 *
 * So the choice is made here, once, from what the seller's store says, and
 * Home shows its answer as the one primary control on the screen:
 *
 *   1. Work already in their hands: a batch that is running, waiting on them
 *      or finished with drafts to check; a pile whose upload failed; the
 *      listing open in the editor. "Continue…".
 *   2. When the server cannot be reached and nothing above applies: "Try
 *      again". Every other answer below is a claim about the store, and none
 *      of them can be made about a store nobody could read.
 *   3. While the store is still loading: no answer yet. Home draws a
 *      placeholder rather than a guess it would have to take back under the
 *      seller's thumb a moment later. When the read failed: "Try again".
 *   4. Drafts eBay would refuse as they stand: "N drafts need a detail" (or
 *      the one draft itself, by name).
 *   5. Drafts that are complete: the same, to publish.
 *   6. Nothing at all yet: "List your first item".
 *   7. Otherwise: "List an item".
 *
 * Pure: it reads plain data and returns a description, and the screen maps
 * `go` onto the store's navigation. That keeps every branch testable without
 * mounting Home (lib/dashboardNext.test.js).
 */
import { isDraft } from "@/lib/listingsView";
import { blockerLabels, ebayBlockers } from "@/views/listing/blockers";

// A session whose listing has left the draft stage has nothing to continue:
// publishing it, or it selling, ends the edit. Either record saying so is
// enough (see dashboard.continue.test.jsx for the story of the one that
// went on pointing at a live listing).
const DONE = ["published", "live", "sold", "ended"];

const titleOf = (item) => (item?.listing?.title || item?.title || "").trim();

/** What eBay would refuse this draft for as it stands, by name — the same
 *  rules the drafts grid and the editor use (views/listing/blockers.js), so
 *  "needs a detail" here and the blocked Publish button there cannot
 *  disagree. */
export function missingDetails(item) {
  return ebayBlockers(item?.listing || {});
}

/** The drafts that still need something before eBay would take them, in the
 *  order the store holds them (newest touched first). */
export function draftsNeedingDetail(items) {
  return (items || []).filter((i) => isDraft(i) && missingDetails(i).length > 0);
}

/** "Price, Package weight" — the fields most of these drafts are missing,
 *  most common first, at most `limit` of them. One draft's own list when
 *  there is one draft. */
export function commonlyMissing(drafts, limit = 3) {
  const counts = new Map();
  for (const d of drafts || []) {
    for (const b of missingDetails(d)) {
      counts.set(b.label, (counts.get(b.label) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([label]) => label);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * @param {object} state
 * @param {Array}  state.items       the store's listings (listingsState.items)
 * @param {string} state.listings    "loading" | "ready" | "unavailable"
 * @param {object} state.session     the store's open session, or null
 * @param {object} state.activeBulk  the store's batch, or null
 * @param {object} state.bulkRetry   a pile whose upload failed, or null
 * @param {boolean} state.reachable  false when the server cannot be reached
 * @param {boolean} state.importing  an eBay store import is filling the store
 * @returns {{ kind: string, label?: string, detail?: string, title?: string,
 *             go?: { to: string, id?: string } }}
 */
export function nextAction({
  items = [], listings = "ready", session = null, activeBulk = null,
  bulkRetry = null, reachable = true, importing = false,
} = {}) {
  const all = items || [];

  // 1. Work already in the seller's hands. None of these needs the store to
  //    have loaded: the batch and the open listing are known on this device.
  if (activeBulk) {
    if (activeBulk.done) {
      return { kind: "batch", label: "Continue your batch",
        detail: "It finished. Check the drafts it made before they go live.",
        go: { to: "batch" } };
    }
    if (activeBulk.awaiting) {
      return { kind: "batch", label: "Continue your batch",
        detail: "It’s waiting for your notes on some of the photos.",
        go: { to: "batch" } };
    }
    return { kind: "batch", label: "Continue your batch",
      detail: "Your photos are being turned into drafts.",
      go: { to: "batch" } };
  }
  if (bulkRetry) {
    return { kind: "upload", label: "Continue your upload",
      detail: "It didn’t go through. Your photos are still here to send again.",
      go: { to: "uploader" } };
  }
  if (session) {
    const sessionItem = all.find((i) => i.id === session.sessionId);
    const done = DONE.includes(session.status) || DONE.includes(sessionItem?.status);
    if (!done) {
      const title = (session.listing?.title || "").trim() || titleOf(sessionItem);
      return { kind: "continue",
        label: `Continue "${title || "your listing"}"`,
        detail: "Pick up where you left off.",
        go: { to: "editor" } };
    }
  }

  // 2. Nothing can be said about a store nobody could read.
  if (!reachable) {
    return { kind: "unreachable", label: "Try again",
      title: "Can’t reach Thryft Shop right now",
      detail: "Check your connection. Home fills in again as soon as the "
        + "server answers.",
      go: { to: "retry" } };
  }

  // 3. Not yet known, or the read failed. A failed read is not an empty
  //    store, and the only thing worth pressing is the read again.
  if (listings === "loading") return { kind: "loading" };
  if (listings === "unavailable") {
    return { kind: "unavailable", label: "Try again",
      title: "Your listings didn’t load",
      detail: "This doesn’t mean you don’t have any. Try again in a moment.",
      go: { to: "retry" } };
  }

  // 4-6. Only from a store that was actually read.
  if (listings === "ready") {
    const drafts = all.filter(isDraft);
    const needing = drafts.filter((d) => missingDetails(d).length > 0);
    if (needing.length > 1) {
      return { kind: "drafts",
        label: `${needing.length} drafts need a detail`,
        detail: `Missing: ${commonlyMissing(needing).join(", ")}`,
        count: needing.length,
        go: { to: "drafts" } };
    }
    if (needing.length === 1) {
      const [draft] = needing;
      return { kind: "continue",
        label: `Continue "${titleOf(draft) || "your draft"}"`,
        detail: `Missing: ${blockerLabels(missingDetails(draft))}`,
        go: { to: "listing", id: draft.id } };
    }
    if (drafts.length === 1) {
      const [draft] = drafts;
      return { kind: "continue",
        label: `Continue "${titleOf(draft) || "your draft"}"`,
        detail: "Ready to list. Check it over and publish.",
        go: { to: "listing", id: draft.id } };
    }
    if (drafts.length > 1) {
      return { kind: "drafts",
        label: `${plural(drafts.length, "draft")} ready to list`,
        detail: "Check them over and publish.",
        count: drafts.length,
        go: { to: "drafts" } };
    }
    // An import that is still filling an empty store is not "nothing yet".
    if (!all.length && !importing) {
      return { kind: "first", label: "List your first item",
        detail: "Take a few photos and the AI drafts the listing for you.",
        go: { to: "uploader" } };
    }
  }

  // 7. Everything that would come first is done.
  return { kind: "list", label: "List an item",
    detail: "Take a few photos and the AI drafts it for you.",
    go: { to: "uploader" } };
}
