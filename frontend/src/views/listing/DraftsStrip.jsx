import { useMemo, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import {
  FilePen, Rocket, PenLine, Trash2, X, Truck, AlertTriangle, Combine,
} from "lucide-react";
import { patchJson, pollJob, postJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { SectionHeader } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { ListingCard } from "@/components/ListingCard";
import { MergeListingsDialog } from "@/components/MergeListingsDialog";
import { SplitListingDialog } from "@/components/SplitListingDialog";
import { ViewToggle } from "@/components/ui/ViewToggle";
import { DraftCategoryEdit } from "./CategoryQuickPick";
import { DraftFormatEdit } from "./FormatQuickPick";
import { DraftPriceEdit } from "./PriceQuickEdit";
import { BAR_BUTTON, MergeButton } from "./MergeButton";
import { ShippingPolicySelect } from "./ShippingPolicySelect";
import {
  MarketTargetChips, publishListing, usePublishTargets, publishTally,
  UNCONFIRMED_PUBLISH, blocksEveryListing, refusalFix,
} from "./publishShared";
import { blockerLabels, blockersFor, marketLabel, marketNames } from "./blockers";
import {
  liveLabel, PublishedBurst, publishedCardMotion, usePublishCelebration,
  withCelebrating,
} from "./publishCelebration";
import { isDraft, lastRefusal } from "@/lib/listingsView";

/* The drafts experience on the List tab: every draft one click from Publish
   or Edit, plus a tick box on every card for bulk publish / merge /
   delete.
   Renders nothing when there are no (matching) drafts — the upload box
   directly above is the empty-state CTA.

   THE ONLY grid of draft cards in the app. The bulk queue used to draw its
   own — its own tile, its own columns, its own buttons — so a seller who
   imported a batch, opened one item and saved it was handed back a different
   grid of the same drafts than the one they had been working in. The batch
   screen renders THIS component now, scoped to the batch with `only`, which
   is what makes the two impossible to tell apart (see BulkMode). */

// Shipping policy right on a draft's card — the same one control the editor
// uses (see ShippingPolicySelect). Saves on change.
function DraftShipping({ item, className }) {
  const { loadListings } = useApp();
  const { toast } = useToast();
  const [value, setValue] = useState(item.listing?.fulfillment_policy_id || "");
  const save = async (id) => {
    const previous = value;
    setValue(id);
    try {
      // PATCH, not a full save. This used to spread `item.listing` — the copy
      // loaded whenever /api/listings last ran — so choosing a shipping policy
      // from a card also wrote back a title someone had since fixed in the
      // editor, or anything a background sync had pulled in. Sending one field
      // means there is no stale copy to send.
      await patchJson(`/api/listings/${item.id}`, {
        fulfillment_policy_id: id,
      });
      // Still refreshed: publishItem re-saves this card's in-memory
      // item.listing on the way to publishing, so without this the policy just
      // chosen was overwritten with the stale one at the moment it mattered,
      // and the listing went live with the wrong shipping.
      await loadListings({ quiet: true });
    } catch (e) {
      // Put the dropdown back. Leaving it on the new value showed a policy
      // that was never saved, long after the toast had gone.
      setValue(previous);
      toast(`Couldn't save the shipping policy: ${e.message}`, { kind: "error" });
    }
  };
  return (
    <div className={cn("flex items-center gap-1.5", className || "mt-1.5")}
      title="Shipping policy for this draft">
      <Truck size={14} className="shrink-0 text-ink-faint" aria-hidden />
      <ShippingPolicySelect
        className="h-9 text-[13px]"
        value={value}
        onChange={save}
      />
    </div>
  );
}

// A multi-marketplace publish response as one toast line: "eBay ✓ · Etsy ✗".
function resultSummary(res) {
  if (!res.multi) return null;
  return Object.entries(res.results || {})
    .map(([key, r]) => `${marketLabel(key)} ${r.published ? "✓" : r.ok ? "—" : "✗"}`)
    .join(" · ");
}

/**
 * @param search    the Sell screen's search box, narrowing the grid.
 * @param only      listing ids this grid is limited to, or null for every
 *                  draft. The batch review screen passes the ids ONE batch
 *                  drafted, so the seller reviews a batch through the same
 *                  cards, in the same columns, with the same buttons as the
 *                  drafts they already know.
 * @param lines     the batch screen's lines, top to bottom, or null on the
 *                  List tab. Each is a draft ({ id }) or something standing in
 *                  its place ({ key, node }: a line still being written, an
 *                  item the AI couldn't do). A line turns into its draft where
 *                  it stands, so the order here is the pile's, not "last
 *                  edited first" -- and the action bar is always up, at the
 *                  foot of the screen where the approval was: "Publish all"
 *                  until something is ticked, and Merge beside it.
 */
export function DraftsStrip({ search = "", only = null, lines = null }) {
  const {
    listingsState, openListing, loadListings, patchListing, deleteListing,
    bulkDeleteListings, rotateListingPhoto, duplicateListing, splitListing,
    metricsById, skippedDraftIds, toggleSkipDraft,
    listingsLayout, setListingsLayout, batchLayout, setBatchLayout,
    draftSelection, setDraftSelection,
    etsyOptions,
  } = useApp();
  const { confirm, toast } = useToast();
  const { selected, toggle, otherConnected, effectiveTargets } = usePublishTargets();
  const batch = lines !== null;
  // Drafts follow the same grid/list preference as the listings manager on
  // Manage. Two tabs, one layout: grid-vs-list is a per-device viewing
  // habit, and a seller who likes rows wants rows in both places. A batch has
  // its own, which starts as rows: it is a column of lines being filled in.
  const layout = batch ? batchLayout : listingsLayout;
  const list = layout === "list";

  // The ticks live in the app store (see store.jsx): opening a draft to edit
  // it unmounts this component, and they have to still be there when the
  // seller comes back. Read here under the names every call site below uses.
  const sel = draftSelection;
  const setSel = setDraftSelection;
  const [publishing, setPublishing] = useState({});   // id -> bool
  // Drafts eBay REFUSED, and what it said. A refusal is the seller's to fix —
  // a field to fill in, an account hold to clear — and until this existed the
  // only place it was ever said was a toast that is gone in seconds. The card
  // it belongs to now carries it: amber background, the reason underneath,
  // and it stays there until the next publish attempt answers differently.
  // Keyed by id and in-memory, like `publishing` — a reload re-asks eBay
  // rather than showing a verdict from an hour ago. (An unconfirmed publish
  // is NOT in here: nobody established that it was refused, and painting it
  // "needs info" would send the seller to edit and republish a listing that
  // may already be live.)
  const [refused, setRefused] = useState({});        // id -> reason
  // ...and, beside the reason, the fix eBay already said yes to when the
  // server found one (refusalFix). Same lifetime as `refused`.
  const [fixes, setFixes] = useState({});            // id -> action
  const [startingOver, setStartingOver] = useState(null);
  // The send-off a card gets on its way live (see publishCelebration): a
  // burst of confetti, then it lifts off the grid. What is left when a batch
  // finishes is exactly the drafts that still need the seller.
  const { celebrating, celebrate } = usePublishCelebration();
  const reduced = useReducedMotion();
  // Bulk publish runs one listing at a time (eBay's API is per-item), which on
  // a big selection is a long wait — so the button counts it off out loud.
  const [bulkProgress, setBulkProgress] = useState(null); // { done, total }
  // The merge review dialog (see MergeListingsDialog). Duplicates don't only
  // turn up inside one batch: a seller who photographed the same vase on two
  // different days has two drafts sitting here, and the batch screen — where
  // the only Merge button in the app used to live — is a screen this view has
  // no way back to. It reviews a batch through this grid now, so there is one
  // Merge either way. `key` bumps on every open so the dialog remounts with
  // fresh answers (what merges in, which draft is master, whose entries win)
  // rather than the last merge's.
  const [merge, setMerge] = useState({ open: false, drafts: [], candidates: [], key: 0 });
  // The merge's inverse (see SplitListingDialog): the draft being taken
  // apart, and a key that remounts the dialog with fresh ticks per open.
  const [split, setSplit] = useState({ open: false, item: null, key: 0 });

  const q = search.trim().toLowerCase();
  // Memoized because this is three passes and a sort over the seller's whole
  // store, and it used to run on EVERY render of this screen — which the app
  // context makes frequent whether or not anything here changed: the 60s
  // notification poll, the 60s message poll and each visibility refresh all
  // produce a new context value, and this component reads it. Typing in the
  // search box was the worst of it (now debounced in TopBar as well).
  //
  // The batch screen's scope is built inside, from `only`: it is a Set of
  // ids rather than the batch's own copies of the listings, because the rows
  // here are the SAVED drafts — so a title fixed in the editor (or a
  // category picked on another screen) is on the card the moment the
  // listings refresh lands, instead of the copy the batch job handed back.
  const drafts = useMemo(() => {
    const scope = only ? new Set(only.map(String)) : null;
    return listingsState.items
      .filter(isDraft)
      .filter((i) => !scope || scope.has(String(i.id)))
      .filter((i) => !q
        || (i.listing?.title || i.title || "").toLowerCase().includes(q)
        || (i.listing?.brand || "").toLowerCase().includes(q)
        || (i.listing?.description || "").toLowerCase().includes(q))
      .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  }, [listingsState.items, only, q]);

  // What the grid actually renders. A published card is out of `drafts` the
  // instant the server confirms it (publishItem patches the record), so its
  // snapshot is spliced back at the position it held for as long as the
  // animation runs — including when it was the last one, which is why the
  // strip is kept mounted on `cards` rather than on `drafts`.
  const cards = withCelebrating(drafts, celebrating);

  // What goes on screen, in order: { item } for a draft's card, { key, node }
  // for a batch's line that has no draft. A draft the seller has since
  // published or deleted leaves its line empty, and the rest close up.
  const cardOf = new Map(cards.map((c) => [String(c.id), c]));
  const slots = batch
    ? lines.map((line) => (line.node ? line : { item: cardOf.get(String(line.id)) }))
      .filter((slot) => slot.node || slot.item)
    : cards.map((item) => ({ item }));
  const writing = slots.filter((slot) => slot.writing).length;

  if (!slots.length) return null;

  // Both bulk actions work on the drafts you can actually see: narrowing the
  // search after selecting must not publish or delete something off-screen.
  const selectedDrafts = drafts.filter((d) => sel[d.id]);
  // A draft eBay would refuse can't be published from here — the per-card
  // Publish button is disabled and says which field is holding it (see
  // blockers.js, the same rules the editor uses). Bulk
  // publish holds the same line: those drafts are left selected and counted,
  // not fired off to fail one at a time.
  const etsySettings = etsyOptions && !etsyOptions.error ? etsyOptions : null;
  const blockersOf = (d) => blockersFor(d.listing || {}, effectiveTargets,
    { etsySettings });
  const readyToPublish = selectedDrafts.filter((d) => blockersOf(d).length === 0);
  const allSelected = drafts.length > 0 && selectedDrafts.length === drafts.length;
  const clearSelection = () => setSel({});
  const toggleAll = () => setSel(allSelected
    ? {}
    : Object.fromEntries(drafts.map((i) => [i.id, true])));

  // Where a publish lands, in words — for the confirm dialog.
  const targetNames = effectiveTargets && effectiveTargets.length > 1
    ? effectiveTargets.map(marketLabel).join(" and ")
    : "your eBay store";

  // Publish one saved draft. Returns whether it went live; the caller owns the
  // toast and the listings refresh, so a bulk run does one of each at the end
  // rather than one per item.
  const publishItem = async (item) => {
    setPublishing((p) => ({ ...p, [item.id]: true }));
    // Last run's verdict is not this run's. Cleared up front so a retry never
    // shows the old refusal beside the new attempt.
    setRefused((r) => (r[item.id] ? { ...r, [item.id]: undefined } : r));
    setFixes((f) => (f[item.id] ? { ...f, [item.id]: undefined } : f));
    try {
      const res = await publishListing(item.id, item.listing || {}, effectiveTargets);
      // Move the card out of Drafts on the spot — the refresh below confirms
      // it, but a live listing must never linger under Drafts waiting for one.
      // The send-off is purely visual and runs alongside: it holds the card's
      // PLACE in the grid for a beat, never its draft status.
      if (res.published) {
        celebrate(item.id, item, drafts.findIndex((d) => d.id === item.id));
        patchListing(item.id, { status: "published" });
      }
      // The same three-way read the batch queue uses. An outcome the server
      // could not establish stays a draft here (it may not be one on eBay,
      // which is exactly why the seller is sent to look) but it is never
      // counted or worded as a refusal.
      const tally = publishTally(
        res, "Publish blocked — open the draft to see what to fix.");
      // Refused: mark the card so the reason outlives the toast.
      if (!tally.published && !tally.unconfirmed) {
        setRefused((r) => ({ ...r, [item.id]: tally.reason }));
        const fix = refusalFix(res);
        if (fix) setFixes((f) => ({ ...f, [item.id]: fix }));
      }
      return { published: tally.published, res, reason: tally.reason,
               unconfirmed: tally.unconfirmed,
               ...(tally.unconfirmed ? { error: UNCONFIRMED_PUBLISH } : {}) };
    } catch (e) {
      // publishListing has already asked the server what became of a publish
      // whose answer was lost; still flagged here means it could not tell.
      // Not a refusal, and not something to retry blind — see BulkMode.
      if (e?.unknownOutcome) {
        return { published: false, unconfirmed: true, error: UNCONFIRMED_PUBLISH };
      }
      // The server (or eBay through it) said no, with a reason. Same
      // treatment as a refusal in the body above — it is the seller's to fix.
      setRefused((r) => ({ ...r, [item.id]: e.message }));
      return { published: false, error: e.message };
    } finally {
      setPublishing((p) => ({ ...p, [item.id]: false }));
    }
  };

  const publishOne = async (item) => {
    // Publishing two drafts asks first; publishing one used to post a real,
    // fee-incurring listing on a single tap from the card — the more
    // dangerous action had the weaker gate. Same question, same wording.
    const name = item.listing?.title || item.title || "this draft";
    if (!(await confirm({
      title: "Publish this draft live?",
      message: `"${name}" goes straight to ${targetNames}.`,
      confirmLabel: "Publish live",
    }))) return false;
    const { published, res, error, reason, unconfirmed } = await publishItem(item);
    if (error) {
      // "Publish error" is the wrong headline for a publish that may have
      // worked — the sentence already says what to do, and calling it an
      // error is what makes someone press the button again.
      toast(unconfirmed ? error : `Publish error: ${error}`,
        { kind: unconfirmed ? "warning" : "error" });
      // The listings refresh still runs: if it DID land, the card should
      // leave Drafts on its own rather than sit there inviting a retry.
      if (unconfirmed) await loadListings({ quiet: true });
      return false;
    }
    const summary = resultSummary(res);
    if (published) {
      const partial = res.multi
        && Object.values(res.results || {}).some((r) => !r.ok);
      toast(partial
        ? `${summary} — open the listing to fix the rest.`
        : (res.message || "Published! It's live now."),
        { kind: partial ? "warning" : "success" });
    } else {
      // The reason publishItem worked out, not res.message — see
      // publishShared: eBay's catch-all for an account-level hold blames the
      // title. (An unanswered publish never reaches here; it left through the
      // `error` branch above with its own sentence.)
      toast(reason, { kind: "warning" });
    }
    await loadListings({ quiet: true });
    return published;
  };

  // The card's "Switch to “Priority Mail” and publish": the change rides in
  // the listing publishListing saves on its way to publishing, so the field
  // and the publish cannot disagree. No second "Publish live?" — the button
  // already says, in so many words, that it publishes.
  const publishWithFix = async (item, action) => {
    const next = { ...item,
      listing: { ...(item.listing || {}), [action.field]: action.value } };
    const { published, res, error, reason, unconfirmed } = await publishItem(next);
    if (error) {
      toast(unconfirmed ? error : `Publish error: ${error}`,
        { kind: unconfirmed ? "warning" : "error" });
    } else if (published) {
      toast(res.message || "Published! It's live now.", { kind: "success" });
    } else {
      toast(reason, { kind: "warning" });
    }
    await loadListings({ quiet: true });
    return published;
  };

  /* Publish a set of drafts: one request each (eBay's API is per-item),
     behind ONE confirm for the whole set — the point of a batch is not
     answering the same question twenty times.

     Shared by "Publish selected" (the ticked ones) and the batch screen's
     "Publish all", which used to be a second copy of this loop over in the
     bulk queue: same job, its own confirm, its own counting, its own wording
     for a refusal, and no send-off on the cards that went live. */
  const publishRun = async (picked, { all = false } = {}) => {
    if (!picked.length) {
      toast(all ? "No drafts to publish." : "Nothing selected to publish.",
        { kind: "warning" });
      return;
    }
    const ready = picked.filter((d) => blockersOf(d).length === 0);
    const notReady = picked.length - ready.length;
    const these = all ? "drafts" : "selected drafts";
    if (!ready.length) {
      toast(`${notReady === 1 ? "That draft has" : `All ${notReady} ${these} have`} fields eBay won't accept without — open them to see which.`,
        { kind: "warning" });
      return;
    }
    if (!(await confirm({
      title: `Publish ${all ? "all " : ""}${ready.length} draft${ready.length === 1 ? "" : "s"} live?`,
      message: `Each goes straight to ${targetNames}.`
        + (notReady
          ? ` ${notReady} of the ${picked.length}${all ? "" : " selected"} ${notReady === 1 ? "is" : "are"} still blocked by a field eBay requires, and will stay ${notReady === 1 ? "a draft" : "drafts"}.`
          : ""),
      confirmLabel: "Publish live",
    }))) return;
    let ok = 0, failed = 0, unconfirmed = 0;
    // Set when eBay refuses one draft for a reason that is about the ACCOUNT
    // (blocksEveryListing): every draft after it would be refused the same
    // way, each one spending a real publish call, the server's whole 240
    // diagnosis again, and a refusal card of its own to say the same
    // sentence. Production's error feed carried 18 such refusals in a day
    // from runs like this. The rest stay drafts, untouched, and say so.
    let accountHold = null;
    let notTried = 0;
    const reasons = [];
    setBulkProgress({ done: 0, total: ready.length });
    try {
      for (const [n, item] of ready.entries()) {
        if (accountHold) {
          notTried = ready.length - n;
          break;
        }
        const out = await publishItem(item);
        if (out.published) ok++;
        // A publish nobody got an answer to is its own outcome. Counting it
        // as a refusal tells the seller to open a draft and fix it, when the
        // listing may well be live on eBay already and the only safe next
        // step is to look.
        else if (out.unconfirmed) unconfirmed++;
        else {
          failed++;
          // WHY, not just how many. publishItem hands back the response and
          // this discarded it, so a run where every listing was refused for
          // one account-level hold reported "5 need attention — open them to
          // fix" and sent the seller to inspect five listings that were never
          // the problem. That is the shape of the failures in production.
          reasons.push(out.error || out.reason);
          if (blocksEveryListing(out.res)) accountHold = out.reason;
        }
        setBulkProgress((p) => ({ ...p, done: ok + failed + unconfirmed }));
      }
    } finally {
      setBulkProgress(null);
    }
    await loadListings({ quiet: true });
    clearSelection();
    const shared = reasons.length && reasons.every((r) => r === reasons[0])
      ? reasons[0] : null;
    if (notTried) {
      toast(`Published ${ok} listing${ok === 1 ? "" : "s"}. Stopped there — `
        + `${accountHold} ${notTried} more ${notTried === 1 ? "draft was" : "drafts were"} `
        + "not sent, since eBay would refuse them the same way; they're still "
        + "drafts, ready once the account is sorted.",
        { kind: "warning" });
      return;
    }
    toast(`Published ${ok} listing${ok === 1 ? "" : "s"}.`
      + (failed
          ? (shared ? ` All ${failed} were refused: ${shared}`
                    : ` ${failed} need attention — open them to fix.`)
          : "")
      + (unconfirmed
          ? ` ${unconfirmed} didn't answer in time and may already be live — `
            + `check your eBay store before publishing ${unconfirmed === 1 ? "it" : "them"} again.`
          : "")
      + (notReady ? ` ${notReady} skipped — blocked by a field eBay requires.` : ""),
      { kind: failed || unconfirmed || notReady ? "warning" : "success" });
  };

  const publishSelected = () => publishRun(selectedDrafts);
  // Every draft the grid is SHOWING — scoped to the batch on the batch
  // screen, narrowed by the search box on the Sell screen. Same rule as
  // publish-selected and delete-selected: a button here never acts on a
  // draft that is off screen.
  const publishEvery = () => publishRun(drafts, { all: true });

  const publishingLabel = bulkProgress
    && `Publishing ${Math.min(bulkProgress.done + 1, bulkProgress.total)} of ${bulkProgress.total}…`;

  const deleteSelected = async () => {
    if (!selectedDrafts.length) return;
    if (!(await confirm({
      title: `Delete ${selectedDrafts.length} draft${selectedDrafts.length === 1 ? "" : "s"}?`,
      message: "They'll be permanently removed, photos included. This can't be undone.",
      confirmLabel: "Delete all selected",
      danger: true,
    }))) return;
    if (await bulkDeleteListings(selectedDrafts.map((d) => d.id))) clearSelection();
  };

  // Merge duplicate drafts of the SAME item into one listing. One tick is
  // enough to start: which OTHER draft it merges with, which of them is the
  // master, and whose entry wins where they disagree are all the seller's
  // calls — the dialog asks them, in that order, before anything is written.
  // The dialog keys drafts by `session_id` (it grew up in the bulk queue,
  // whose items carry one); a saved listing's `id` IS its session id — every
  // card's photo URL is built from it — so each draft goes over under both.
  const asMergeable = (d) => ({ ...d, session_id: d.id });
  const mergeSelected = () => {
    if (!selectedDrafts.length) {
      toast("Tick the draft you want to merge.", { kind: "warning" });
      return;
    }
    // Every other draft on screen is a candidate to merge it with — on
    // screen, same as publish and delete, so a search that hides a draft
    // keeps it out of the merge too. The dialog only asks when the seller
    // hasn't already ticked a second one.
    const others = drafts.filter((d) => !sel[d.id]);
    if (selectedDrafts.length < 2 && !others.length) {
      toast("There's no other draft to merge with.", { kind: "warning" });
      return;
    }
    setMerge((m) => ({
      open: true,
      drafts: selectedDrafts.map(asMergeable),
      candidates: others.map(asMergeable),
      key: m.key + 1,
    }));
  };

  // The merge went through: the master carries everything now and the
  // duplicates are deleted server-side. The master's card takes the merged
  // listing on the spot; the deleted ones leave with the refresh, which is
  // awaited BEFORE the dialog closes — so the dialog's Merge button keeps
  // its spinner for the length of the refresh and never hands the seller
  // back a grid where a draft that no longer exists is still there, still
  // ticked, one click from a publish that would 404.
  const onMerged = async (res, { masterId, title }) => {
    const gone = new Set(res.removed || []);
    if (res.listing) patchListing(masterId, { listing: res.listing });
    setSel((s) => {
      const next = { ...s };
      gone.forEach((id) => delete next[id]);
      return next;
    });
    await loadListings({ quiet: true });
    setMerge((m) => ({ ...m, open: false }));
    const fields = res.applied?.length
      ? `, ${res.applied.length} field${res.applied.length === 1 ? "" : "s"} carried over`
      : "";
    toast(`Merged into "${title}" — ${res.added} photo${res.added === 1 ? "" : "s"} moved over${fields}.`,
      { kind: "success" });
  };

  // Split a draft that was written for two items. The store moves the
  // photos and starts the AI on both drafts, and refreshes this grid as each
  // lands; the dialog stays up (with its ticks) if the server says no.
  const askSplit = (item) => setSplit((s) => ({ open: true, item, key: s.key + 1 }));
  const splitDraft = async (body) => {
    await splitListing(split.item.id, body);
    setSplit((s) => ({ ...s, open: false }));
  };

  const askDelete = async (item) => {
    const name = item.listing?.title || item.title || "this listing";
    if (await confirm({
      title: "Delete this listing?",
      message: `"${name}" will be permanently removed. This can't be undone.`,
      confirmLabel: "Delete",
      danger: true,
    })) deleteListing(item.id);
  };

  // Start over on a draft: throw away the drafted copy and re-run the AI over
  // the listing's own photos.
  const startOver = async (item) => {
    const name = item.listing?.title || item.title || "this draft";
    if (!(await confirm({
      title: "Start this listing over?",
      message: `"${name}" is rewritten from its photos. Your text edits will be lost.`,
      confirmLabel: "Start over",
    }))) return;
    setStartingOver(item.id);
    try {
      const { job_id } = await postJson(`/api/identify-async/${item.id}`, {});
      await pollJob(job_id);
      await loadListings({ quiet: true });
      toast("Rewritten from the photos.", { kind: "success" });
    } catch (e) {
      toast(`Couldn't start over: ${e.message}`, { kind: "error" });
    } finally {
      setStartingOver(null);
    }
  };

  const selectAll = (
    <label className="flex items-center gap-2 text-[13px] font-semibold text-ink cursor-pointer select-none mr-1">
      <input
        type="checkbox"
        checked={allSelected}
        ref={(el) => { if (el) el.indeterminate = selectedDrafts.length > 0 && !allSelected; }}
        onChange={toggleAll}
        disabled={!drafts.length}
        className="size-4 accent-(--brand-blue) cursor-pointer"
      />
      Select all
      {selectedDrafts.length > 0 && (
        <span className={cn("text-ink-secondary font-medium tabular-nums",
          batch && "max-sm:hidden")}>
          ({selectedDrafts.length} of {drafts.length})
        </span>
      )}
    </label>
  );
  const publishTicked = (
    <Button variant="primary" size={batch ? "lg" : "sm"}
      className={cn(batch && BAR_BUTTON)} onClick={publishSelected}
      disabled={!!bulkProgress}
      loading={!!bulkProgress}
      title={!readyToPublish.length
        ? "Every selected draft is blocked by a field eBay requires — open them to finish"
        : undefined}>
      <Rocket aria-hidden />
      {publishingLabel || `Publish selected (${selectedDrafts.length})`}
    </Button>
  );
  const deleteTicked = (
    <Button variant="danger" size="sm" onClick={deleteSelected}
      disabled={!!bulkProgress}>
      <Trash2 aria-hidden />
      <span>Delete <span className={cn(batch && "max-sm:hidden")}>selected </span>({selectedDrafts.length})</span>
    </Button>
  );
  /* Not "Cancel": there is nothing to come out of. It unticks what is
     ticked, which on the List tab is also what takes the bar away. */
  const clearTicked = (
    <Button variant="ghost" size="sm" onClick={clearSelection} disabled={!!bulkProgress}>
      <X aria-hidden /> Clear
    </Button>
  );

  return (
    <div className="flex flex-col gap-3">
      {/* A batch whose items all failed has no drafts to head. */}
      {(cards.length > 0 || writing > 0) && (
        <SectionHeader
          icon={FilePen}
          // Counts what the grid is SHOWING: a card mid-send-off is still on
          // screen, and a count that dropped a second before the card did read
          // as a miscount rather than as the animation it is. While a batch is
          // still being written, out of how many there will be.
          title={writing > 0
            ? `Drafts (${cards.length} of ${cards.length + writing})`
            : `Drafts (${cards.length})`}
          action={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <MarketTargetChips selected={selected} toggle={toggle}
                otherConnected={otherConnected} />
              <ViewToggle value={layout}
                onChange={batch ? setBatchLayout : setListingsLayout} />
            </div>
          }
        />
      )}

      {/* The bulk actions get their own bar rather than a row of buttons
          wedged into the header: on a phone they used to wrap behind the
          title, which made "publish everything I just drafted" look
          impossible. On the List tab it arrives with the first tick and
          leaves with the last — there is no mode to be in, so an empty bar
          would be a row of disabled buttons over every seller's drafts
          forever. (A batch's bar is always up: see the foot of the grid.) */}
      {!batch && selectedDrafts.length > 0 && (
        <div className="sticky top-2 z-20 flex flex-wrap items-center gap-2 rounded-card
          border border-blue/35 bg-blue-soft/90 backdrop-blur px-3 py-2.5 shadow-card">
          {selectAll}
          <div className="flex flex-wrap items-center gap-2 ml-auto">
            {publishTicked}
            {/* Same item, drafted twice? Between publish and delete because it
                is the third thing a seller does with a tick: keep it, fold it
                into another, or bin it. Armed by ONE tick — the dialog asks
                what it merges with. */}
            <Button variant="secondary" size="sm" onClick={mergeSelected}
              disabled={!!bulkProgress}
              title="Same item split into duplicates? Pick what it merges with, which draft is the master, and whose entries win.">
              <Combine aria-hidden /> Merge into one
            </Button>
            {deleteTicked}
            {clearTicked}
          </div>
        </div>
      )}
      {split.item && (
        <SplitListingDialog
          key={split.key}
          open={split.open}
          onClose={() => setSplit((s) => ({ ...s, open: false }))}
          sessionId={split.item.id}
          images={split.item.listing?.images || []}
          title={split.item.listing?.title || split.item.title}
          onSplit={splitDraft}
        />
      )}
      {merge.drafts.length > 0 && (
        <MergeListingsDialog
          key={merge.key}
          open={merge.open}
          drafts={merge.drafts}
          candidates={merge.candidates}
          onClose={() => setMerge((m) => ({ ...m, open: false }))}
          onMerged={onMerged}
        />
      )}
      <div className={cn(list
        ? "flex flex-col gap-3"
        : "grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4")}>
        {slots.map(({ item, key, node }, i) => {
          if (node) {
            return <motion.div key={key} layout="position">{node}</motion.div>;
          }
          const blockers = blockersOf(item);
          // Two ways a draft ends up needing the seller, and the card looks
          // the same for both: fields a browser can already see eBay will
          // refuse it over, and a publish eBay actually turned down. The
          // second is the one the seller could previously miss entirely —
          // the toast said it once and the card went on looking publishable.
          // This page's own verdict from a publish it just ran, else the one
          // the server recorded -- see lastRefusal for why both are read.
          const refusal = lastRefusal(item, {
            local: refused[item.id], inFlight: !!publishing[item.id] });
          const needsInfo = blockers.length > 0 || !!refusal;
          // Worded as a verdict on the LAST ATTEMPT, not on the draft as it
          // stands: the flag is cleared by the next publish, not by an edit,
          // so "eBay refuses this" could outlive the fix. "The last publish
          // was refused" stays true either way.
          const needsInfoWhy = blockers.length
            ? `Needs info before it can go on ${marketNames(effectiveTargets)} — ${blockerLabels(blockers)}.`
            : refusal ? `The last publish was refused: ${refusal}` : null;
          // Live, and on its way off the grid. Its controls come off with it:
          // a click landing on a departing card would open, publish or delete
          // a listing the seller never chose.
          const leaving = celebrating[item.id];
          const motionProps = publishedCardMotion(
            leaving?.phase, { reduced: !!reduced, index: i });
          return (
            <motion.div
              key={item.id}
              /* Position only. A full layout animation scales the card's
                 CONTENTS while the grid closes the gap, which smears the
                 title and the price of every card that moves up. */
              layout="position"
              className={cn("relative", leaving && "pointer-events-none")}
              initial={{ opacity: 0, y: 10 }}
              animate={motionProps.animate}
              transition={motionProps.transition}
            >
              {leaving && (
                <PublishedBurst label={liveLabel(effectiveTargets)}
                  reduced={!!reduced} />
              )}
              {/* Delete lives in the labeled row below, not as another tiny
                  icon in the card's corner cluster. */}
              <ListingCard item={item} layout={layout}
                /* On a phone the row's round buttons drop under it: beside
                   it they left the title three words wide. */
                className={cn(list && ["max-sm:flex-wrap",
                  "max-sm:[&>button]:w-auto max-sm:[&>button]:flex-1",
                  "max-sm:[&>button]:min-w-[80%] max-sm:[&>div]:ml-auto"])}
                onOpen={openListing}
                onStartOver={startOver}
                startingOver={startingOver === item.id}
                /* A sideways photo is the one thing on a draft card the
                   seller could see but not fix without opening the editor. */
                onRotate={rotateListingPhoto}
                onDuplicate={duplicateListing}
                onSplit={askSplit}
                onSkip={() => toggleSkipDraft(item.id)}
                skipped={skippedDraftIds.has(item.id)}
                metrics={metricsById[item.id]}
                needsInfo={needsInfo && !leaving}
                needsInfoWhy={needsInfoWhy}
                selectable={!leaving}
                selected={!!sel[item.id]}
                onSelect={() => setSel((s) => ({ ...s, [item.id]: !s[item.id] }))} />
              {!leaving && (
                <div className={cn(list
                  ? "mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-1"
                  : "contents")}>
                  <div className={cn("flex items-center gap-1.5", !list && "mt-1.5")}>
                    <Button variant="secondary" size="sm" className={cn(!list && "flex-1")}
                      onClick={() => publishOne(item)}
                      loading={!!publishing[item.id]}
                      disabled={blockers.length > 0}
                      title={blockers.length
                        ? `${marketNames(effectiveTargets)} won't take this yet — ${blockerLabels(blockers)}. Press Edit to finish.`
                        : undefined}>
                      <Rocket aria-hidden /> Publish
                    </Button>
                    <Button variant="ghost" size="sm" className={cn(!list && "flex-1")}
                      onClick={() => openListing(item.id)}>
                      <PenLine aria-hidden /> Edit
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => askDelete(item)}
                      aria-label="Delete this draft" title="Delete this draft"
                      className="shrink-0 text-ink-faint hover:text-error">
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                  {/* In a list row this drops to the end of the wrapped line
                      (order-last); stacked cards keep it under the buttons,
                      where it reads as the reason Publish is disabled. */}
                  {(blockers.length > 0 || refusal) && (
                    <p className={cn(
                      "flex items-start gap-1.5 text-[12px] font-semibold text-warning",
                      list ? "w-full order-last" : "mt-1.5")}
                      title={blockers.length
                        ? blockers.map((b) => `${b.label}: ${b.why}`).join("\n")
                        : refusal}>
                      <AlertTriangle size={13} className="shrink-0 mt-px" aria-hidden />
                      <span className="min-w-0">
                        {blockers.length
                          ? `Keeping this off eBay: ${blockerLabels(blockers)}`
                          /* eBay's verdict, kept on the card. Nothing local is
                             blocking, so without this the amber card would
                             have no reason on it at all. */
                          : `Last publish refused: ${refusal}`}
                      </span>
                    </p>
                  )}
                  {!blockers.length && refusal && fixes[item.id] && (
                    <Button variant="primary" size="sm"
                      className={cn("whitespace-normal text-left h-auto min-h-9 py-1.5",
                        list ? "order-last" : "mt-1.5 w-full")}
                      loading={!!publishing[item.id]}
                      onClick={() => publishWithFix(item, fixes[item.id])}>
                      <Rocket aria-hidden /> {fixes[item.id].label}
                    </Button>
                  )}
                  {/* Category and shipping stay reachable in both layouts —
                      a wrong category is the AI misfire that costs most, and
                      hiding it behind a layout switch would bury it. */}
                  <div className={cn(list && "min-w-0 w-full sm:w-56")}>
                    <DraftCategoryEdit item={item} />
                  </div>
                  {/* How it sells. Beside category and shipping because it is
                      the same kind of decision — per item, made while looking
                      at the item — and it was the one of the three that could
                      only be made inside the editor, one draft at a time. */}
                  <DraftFormatEdit item={item}
                    className={cn(list ? "min-w-0 w-full sm:w-64" : "mt-1.5")} />
                  {/* And what it asks for. The number the AI chose is the
                      one a review pass most often changes, and it was the
                      last thing on this card that cost a trip into the
                      editor and back. It follows the format beside it, so a
                      draft switched to an auction asks for its starting bid
                      right here — next to the pick that created the gap, and
                      next to the amber line naming it as the reason Publish
                      is off. */}
                  <DraftPriceEdit item={item}
                    className={cn(list ? "min-w-0 w-full sm:w-64" : "mt-1.5")} />
                  <DraftShipping item={item} className={cn(list ? "min-w-0" : undefined)} />
                </div>
              )}
            </motion.div>
          );
        })}
      </div>

      {/* A batch's controls, where the approval that started it was: Merge on
          the left, greyed out until two are ticked, and the button that
          finishes the job on the right. Publish all is this screen's alone —
          on the List tab "every draft you have" is not a set anybody means to
          publish in one go — and gives way to Publish selected on the first
          tick, which is the button that means what the seller just said. */}
      {batch && (drafts.length > 0 || writing > 0) && (
        <div data-action-bar className="sticky bottom-[calc(6rem_+_env(safe-area-inset-bottom))] md:bottom-4 z-20
          flex flex-wrap items-center gap-2 sm:gap-2.5 rounded-card border border-line
          bg-card/95 backdrop-blur p-3 shadow-card">
          <MergeButton count={selectedDrafts.length} onClick={mergeSelected}
            disabled={!!bulkProgress} />
          {/* Beside Merge where there is room, a line of its own above the
              two big buttons on a phone. */}
          <div className="flex items-center gap-2 max-sm:order-first max-sm:basis-full
            max-sm:px-1">
            {selectAll}
            {selectedDrafts.length > 0 && <>{deleteTicked}{clearTicked}</>}
          </div>
          <div className="ml-auto">
            {selectedDrafts.length > 0 ? publishTicked : (
              <Button variant="primary" size="lg" className={BAR_BUTTON}
                onClick={publishEvery}
                disabled={!drafts.length || !!bulkProgress} loading={!!bulkProgress}
                title="Publish every draft shown here — no ticking required.">
                <Rocket aria-hidden />
                {publishingLabel
                  || `Publish all${drafts.length ? ` (${drafts.length})` : ""}`}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
