import { useMemo, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import {
  FilePen, Rocket, PenLine, Trash2, X, Truck, AlertTriangle, Combine,
  ChevronRight, Loader2, RefreshCw,
} from "lucide-react";
import { api, pollJob, postJson } from "@/lib/api";
import { cn, formatMoney } from "@/lib/utils";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { SectionHeader } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { StateIllustration } from "@/components/ui/illustrations";
import { ListingCard } from "@/components/ListingCard";
import { MergeListingsDialog } from "@/components/MergeListingsDialog";
import { SplitListingDialog } from "@/components/SplitListingDialog";
import { ViewToggle } from "@/components/ui/ViewToggle";
import { AUCTION, AUCTION_BIN, isAuctionFormat, listingFormat } from "@/lib/listingFormat";
import { DraftCategoryEdit, UnsavedEdits, useDraftPatch } from "./CategoryQuickPick";
import { DraftFormatEdit } from "./FormatQuickPick";
import { DraftPriceEdit } from "./PriceQuickEdit";
import { ShippingPolicySelect, useFulfillmentPolicies } from "./ShippingPolicySelect";
import {
  MarketTargetChips, publishListing, usePublishTargets, publishTally,
  UNCONFIRMED_PUBLISH, attemptInDoubt, blocksEveryListing, checkPublish,
  refusalFix, resolveLostPublish,
} from "./publishShared";
import { blockerLabels, blockersFor, marketLabel, marketNames } from "./blockers";
import {
  liveLabel, PublishedBurst, publishedCardMotion, usePublishCelebration,
  withCelebrating,
} from "./publishCelebration";
import {
  HOLD_WORDS, draftHold, draftPatchPending, draftUnanswered, holdDrafts,
  markUnanswered, publishRunState, releaseDrafts, setPublishRun,
  settleDraftPatches, useDraftWork,
} from "./draftPatches";
import { isDraft, lastRefusal } from "@/lib/listingsView";

/* The drafts experience on the List tab: every draft one click from Publish
   or Review & List, plus a tick box on every card for bulk publish / merge /
   delete.
   Renders nothing when there are no drafts — the upload box directly above
   is the empty-state CTA — unless the screen asks for `emptyState`. A search
   that matches none of them says so.

   THE ONLY grid of draft cards in the app. The bulk queue used to draw its
   own — its own tile, its own columns, its own buttons — so a seller who
   imported a batch, opened one item and saved it was handed back a different
   grid of the same drafts than the one they had been working in. The batch
   screen renders THIS component now, scoped to the batch with `only`, which
   is what makes the two impossible to tell apart (see BulkMode).

   WHAT A PUBLISH FROM HERE SENDS is the saved draft, read fresh from the
   server at the moment it goes — never the copy this grid loaded. The card's
   own controls PATCH the draft as the seller leaves them, and the tap that
   leaves the price box is very often the tap on Publish: the publish used to
   carry the copy from before that PATCH, so eBay got the AI's price while
   the card showed the seller's, and the save in front of the publish wrote
   the old price back over the new one (NL-01). So every publish here first
   waits for the card's edits to land (draftPatches), refuses if one did not,
   and builds the listing from GET /api/listings/{id}. A card being published
   is held still until it is done. */

// Shipping policy right on a draft's card — the same one control the editor
// uses (see ShippingPolicySelect). Saves on change, through the same tracked
// PATCH as the other card controls, so a publish waits for it too.
function DraftShipping({ item, className }) {
  const { connected, policies } = useFulfillmentPolicies();
  const { save, failed, retry, dismiss, saving } = useDraftPatch(item, "the shipping policy");
  // The pick, on screen while it saves; the saved value the rest of the time.
  // A refused pick goes back to what is saved, with the reason underneath.
  const [picked, setPicked] = useState(null);
  // Nothing to choose between — and no icon left standing on its own.
  if (!connected || !policies.length) return null;
  const stored = item.listing?.fulfillment_policy_id || "";
  const choose = (id) => {
    setPicked(id);
    const name = id ? policies.find((p) => p.id === id)?.name : "Default from Settings";
    // PATCH, not a full save: one field, so there is no stale copy to send.
    save({ fulfillment_policy_id: id }, `shipping policy “${name || id}”`)
      .then(() => setPicked(null));
  };
  return (
    <div className={cn("flex flex-col", className || "mt-1.5")}>
      <div className="flex items-center gap-1.5" title="Shipping policy for this draft">
        <Truck size={14} className="shrink-0 text-ink-faint" aria-hidden />
        <ShippingPolicySelect
          className="h-9 text-13 touch:text-15"
          data-draft-field="fulfillment_policy_id"
          value={picked ?? stored}
          onChange={choose}
        />
      </div>
      <UnsavedEdits failed={failed} onRetry={retry} onDismiss={dismiss}
        saving={saving} className="mt-1.5" />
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

const titleOf = (item) => item.listing?.title || item.title || "this draft";

// A title short enough to sit in a sentence beside two others.
function short(title, max = 34) {
  const t = String(title || "").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

// “Carhartt Detroit Jacket…”, “Pyrex Butterprint 403…” and 4 more — what a
// dialog that publishes many listings names, so the question is about THESE
// listings and a reflex tap on it is at least a tap on a list of names.
function someTitles(items, shown = 2) {
  const names = items.slice(0, shown).map((d) => `“${short(titleOf(d))}”`);
  const rest = items.length - names.length;
  if (rest > 0) return `${names.join(", ")} and ${rest} more`;
  return names.length > 1
    ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
    : names[0] || "";
}

// What the listing asks, in the words of its format: " at $45.00", or
// ", bidding opening at $9.99" for an auction. Empty when there is no number
// to say (a run's drafts each have their own; the single confirm says it).
function askingWords(listing) {
  const l = listing || {};
  const currency = l.currency || "USD";
  const fmt = listingFormat(l);
  const price = formatMoney(l.price, currency);
  const start = formatMoney(l.auction_start_price, currency);
  if (fmt === AUCTION) return start ? `, bidding opening at ${start}` : "";
  if (fmt === AUCTION_BIN) {
    if (!start) return "";
    return `, bidding opening at ${start}${price ? ` with Buy It Now at ${price}` : ""}`;
  }
  return price ? ` at ${price}` : "";
}

// How sure the AI was of what the item IS when it drafted it (see
// badges.ConfidenceChip). "low" is the one that means "this may be the wrong
// item": the title, the brand and the price are guesses.
const isUnsure = (item) => item.listing?.ai_confidence === "low";
const UNSURE_ONE = "The AI wasn't sure what this item is — check the title, "
  + "brand and price before it goes live.";

// A card's own Publish while a run is going: one publish at a time, and a
// tap that does nothing at all reads as a broken button.
const RUN_BUSY = "A run is publishing right now, one listing at a time. "
  + "Publish this one when it's done.";

// Which control ON THE CARD fixes a blocker, or null when the fix lives in
// the editor. A blocked price is the price box (or, on an auction, the
// starting bid); a missing category is the category line; Etsy's "no
// auctions" is the format.
function cardFieldFor(blocker, listing) {
  if (blocker.key === "price") {
    return isAuctionFormat(listingFormat(listing)) ? "auction_start_price" : "price";
  }
  if (blocker.key === "bin_price") return "price";
  if (blocker.key === "category") return "category";
  if (blocker.key === "format") return "listing_format";
  return null;
}

// A number typed into a card and not left yet. The decimal keypad on a phone
// has no Return key, so the tap on Publish is what commits it — and on iOS a
// tap on a button does not always take the focus out of the box. Leaving the
// box here commits it now, through the card's own blur, before anything is
// read.
function commitTypedEdit() {
  const el = typeof document === "undefined" ? null : document.activeElement;
  if (el && el.matches?.("input, select, textarea") && el.closest?.("[data-draft-card]")) {
    el.blur();
  }
}

function cardElement(id) {
  return [...document.querySelectorAll("[data-draft-card]")]
    .find((el) => el.dataset.draftCard === String(id)) || null;
}

/* Nothing on the grid: the art and a sentence, rather than a blank where
   the drafts go. A search that matches nothing says THAT, not "no drafts". */
function DraftsEmpty({ search }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
      <StateIllustration name={search ? "empty-search" : "empty-drafts"} className="w-28" />
      <p className="text-15 font-bold text-ink">
        {search ? `No drafts match “${search}”` : "No drafts yet"}
      </p>
      <p className="max-w-xs text-13 text-ink-secondary text-balance">
        {search
          ? "Try another word, or clear the search to see every draft."
          : "Photograph an item above and its draft lands here, ready to check and publish."}
      </p>
    </div>
  );
}

/**
 * @param search    the Sell screen's search box, narrowing the grid.
 * @param only      listing ids this grid is limited to, or null for every
 *                  draft. The batch review screen passes the ids ONE batch
 *                  drafted, so the seller reviews a batch through the same
 *                  cards, in the same columns, with the same buttons as the
 *                  drafts they already know.
 * @param publishAll adds "Publish all" beside the layout toggle — the batch
 *                  screen's one-tap ending, which ticking nothing should not
 *                  stand in the way of. It runs the same publish as
 *                  "Publish selected" (one confirm, a counted progress, the
 *                  send-off on every card that goes live).
 * @param emptyState draw the "no drafts yet" art instead of nothing when
 *                  there are no drafts at all (for a screen that mounts the
 *                  grid whether or not there are any).
 */
export function DraftsStrip({ search = "", only = null, publishAll = false, emptyState = false }) {
  const {
    listingsState, openListing, loadListings, patchListing, deleteListing,
    bulkDeleteListings, rotateListingPhoto, duplicateListing, splitListing,
    metricsById, skippedDraftIds, toggleSkipDraft,
    listingsLayout, setListingsLayout,
    draftSelection, setDraftSelection,
    etsyOptions, user,
  } = useApp();
  // Whose publish key a card's publish goes out under (publishKeyFor).
  const keyAccount = user?.id != null ? String(user.id) : null;
  const { confirm, toast } = useToast();
  const { selected, toggle, otherConnected, effectiveTargets } = usePublishTargets();
  // Which cards are held still, and the run's count: module state, so a run
  // started here still holds its cards when the seller opens a draft or
  // changes tab and comes back (see draftPatches).
  useDraftWork();
  // Drafts follow the same grid/list preference as the listings manager on
  // Manage. Two tabs, one layout: grid-vs-list is a per-device viewing
  // habit, and a seller who likes rows wants rows in both places.
  const list = listingsLayout === "list";

  // The ticks live in the app store (see store.jsx): opening a draft to edit
  // it unmounts this component, and they have to still be there when the
  // seller comes back. Read here under the names every call site below uses.
  const sel = draftSelection;
  const setSel = setDraftSelection;
  // Drafts eBay REFUSED, and what it said. A refusal is the seller's to fix —
  // a field to fill in, an account hold to clear — and until this existed the
  // only place it was ever said was a toast that is gone in seconds. The card
  // it belongs to now carries it: amber background, the reason underneath,
  // and it stays there until the next publish attempt answers differently.
  // Keyed by id and in-memory — a reload re-asks eBay rather than showing a
  // verdict from an hour ago. (An unconfirmed publish is NOT in here: nobody
  // established that it was refused, and painting it "needs info" would send
  // the seller to edit and republish a listing that may already be live.)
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
  const bulkProgress = publishRunState(); // { done, total } | null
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
  const { drafts, inScope } = useMemo(() => {
    const scope = only ? new Set(only.map(String)) : null;
    const mine = listingsState.items
      .filter(isDraft)
      .filter((i) => !scope || scope.has(String(i.id)));
    return {
      inScope: mine.length,
      drafts: mine
        .filter((i) => !q
          || (i.listing?.title || i.title || "").toLowerCase().includes(q)
          || (i.listing?.brand || "").toLowerCase().includes(q)
          || (i.listing?.description || "").toLowerCase().includes(q))
        .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "")),
    };
  }, [listingsState.items, only, q]);

  // What the grid actually renders. A published card is out of `drafts` the
  // instant the server confirms it (publishItem patches the record), so its
  // snapshot is spliced back at the position it held for as long as the
  // animation runs — including when it was the last one, which is why the
  // strip is kept mounted on `cards` rather than on `drafts`.
  const cards = withCelebrating(drafts, celebrating);

  if (!cards.length) {
    // Drafts there, none matching: say so, rather than the section blinking
    // out of existence under the search box.
    if (q && inScope) return <DraftsEmpty search={search.trim()} />;
    return emptyState && !only ? <DraftsEmpty /> : null;
  }

  // Both bulk actions work on the drafts you can actually see: narrowing the
  // search after selecting must not publish or delete something off-screen.
  const selectedDrafts = drafts.filter((d) => sel[d.id]);
  // A draft eBay would refuse can't be published from here — the per-card
  // Publish button is disabled and says which field is holding it (see
  // blockers.js, the same rules the editor uses). Bulk publish holds the same
  // line: those drafts are counted and left as drafts, not fired off to fail
  // one at a time.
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

  /* The draft a publish sends: the SAVED one, as the server has it now.

     First every edit made on the card is waited for — a PATCH still in
     flight is exactly the price the seller just typed — and an edit the
     server refused stops here, named, instead of the listing going live
     without it. Then the record is read fresh. A read that fails stops too:
     the copy this grid holds is the stale one this exists to avoid, so it is
     never the fallback. */
  const freshDraft = async (item) => {
    holdDrafts([item.id], draftPatchPending(item.id) ? "saving" : "reading");
    const unsaved = await settleDraftPatches(item.id);
    if (unsaved.length) return { stop: "unsaved", unsaved };
    holdDrafts([item.id], "reading");
    let rec;
    try {
      rec = await api(`/api/listings/${item.id}`);
    } catch (e) {
      return { stop: "unread", message: e.message };
    }
    // Published from another screen or device, deleted, or merged away in
    // the meantime: not this grid's to publish.
    if (!rec || !isDraft(rec)) return { stop: "gone" };
    const listing = rec.listing || {};
    const saved = { ...item, status: rec.status, listing };
    const blockers = blockersFor(listing, effectiveTargets, { etsySettings });
    // The saved copy rides along with a stop for blockers, so a caller that
    // changes a field on its way out (publishWithFix) checks THAT, and never
    // has the grid's copy to fall back on.
    if (blockers.length) return { stop: "blocked", blockers, item: saved };
    return { item: saved };
  };

  // A draft as saved, for counting what a run can send. The grid's own copy
  // when the read fails, which only ever makes the count more cautious.
  const savedCopy = async (d) => {
    try {
      const rec = await api(`/api/listings/${d.id}`);
      return rec && isDraft(rec) ? { ...d, status: rec.status, listing: rec.listing || {} } : d;
    } catch {
      return d;
    }
  };

  const unsavedWords = (unsaved) => {
    const names = unsaved.map((u) => u.shown);
    const joined = names.length > 1
      ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
      : names[0];
    return `Your ${joined} ${names.length > 1 ? "weren't" : "wasn't"} saved`;
  };

  // Why a single publish stopped before it was sent, in a sentence.
  const stopWords = (out) => {
    switch (out.stop) {
      case "unsaved":
        return `${unsavedWords(out.unsaved)}, so this draft wasn't published. `
          + "Retry it on the card, then publish.";
      case "unread":
        return "Couldn't check the saved copy of this draft, so it wasn't "
          + `published. ${out.message}`;
      case "gone":
        return "This one isn't a draft any more — it may already be live. "
          + "Nothing was sent.";
      default:
        return `Not published — ${marketNames(effectiveTargets)} won't take it yet: `
          + `${blockerLabels(out.blockers)}.`;
    }
  };

  /* A publish nobody got an answer to. publishListing has already asked the
     store for half a minute; the server very often finishes after that, so
     the card goes on asking — held, saying "Checking with eBay…", and never
     offered as a retry — and leaves the grid if the listing turns up live.
     If it never does, the card says to look before publishing again.
     Success is only ever what the server confirmed. */
  const followUp = (item) => {
    holdDrafts([item.id], "checking");
    resolveLostPublish(item.id, { attempts: 12, waitMs: 10000 })
      .then(async (settled) => {
        if (settled.published) {
          markUnanswered(item.id, false);
          patchListing(item.id, { status: "published" });
          toast(`“${short(titleOf(item))}” is live — confirmed from your eBay store.`,
            { kind: "success" });
        } else {
          // Not a refusal, so not amber: a line on the card that says to
          // look before publishing again (draftUnanswered).
          markUnanswered(item.id, true);
        }
        await loadListings({ quiet: true });
      })
      .catch(() => {})
      .finally(() => releaseDrafts([item.id]));
  };

  /* "Check again" on a card whose last publish was never confirmed -- by
     this visit (draftUnanswered) or by the record, after a reload or on
     another device (attemptInDoubt). The server asks eBay and sends nothing;
     the card is held while it does, like any other wait on eBay. */
  const checkOne = async (item) => {
    if (draftHold(item.id)) return;
    holdDrafts([item.id], "checking");
    try {
      const res = await checkPublish(item.id, { account: keyAccount });
      if (res?.state === "confirmed") {
        markUnanswered(item.id, false);
        patchListing(item.id, { status: "published" });
        toast(`“${short(titleOf(item))}” is live on eBay.`, { kind: "success" });
      } else if (res?.state === "unknown" || res?.state === "pending") {
        markUnanswered(item.id, true);
        toast(res.message || UNCONFIRMED_PUBLISH, { kind: "warning" });
      } else {
        markUnanswered(item.id, false);
        toast(res?.message || "Nothing is waiting on eBay.", { kind: "info" });
      }
      await loadListings({ quiet: true });
    } catch (e) {
      toast(`Couldn't check with eBay: ${e.message}`, { kind: "error" });
    } finally {
      releaseDrafts([item.id]);
    }
  };

  // Publish one saved draft, already read fresh (freshDraft). Returns whether
  // it went live; the caller owns the toast and the listings refresh, so a
  // bulk run does one of each at the end rather than one per item.
  const publishItem = async (item) => {
    // Last run's verdict is not this run's. Cleared up front so a retry never
    // shows the old refusal beside the new attempt.
    setRefused((r) => (r[item.id] ? { ...r, [item.id]: undefined } : r));
    setFixes((f) => (f[item.id] ? { ...f, [item.id]: undefined } : f));
    markUnanswered(item.id, false);
    try {
      const res = await publishListing(item.id, item.listing || {}, effectiveTargets,
                                       "live", { account: keyAccount });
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
      if (tally.unconfirmed) followUp(item);
      return { published: tally.published, res, reason: tally.reason,
               unconfirmed: tally.unconfirmed,
               ...(tally.unconfirmed ? { error: UNCONFIRMED_PUBLISH } : {}) };
    } catch (e) {
      // publishListing has already asked the server what became of a publish
      // whose answer was lost; still flagged here means it could not tell.
      // Not a refusal, and not something to retry blind — see BulkMode.
      if (e?.unknownOutcome) {
        followUp(item);
        return { published: false, unconfirmed: true, error: UNCONFIRMED_PUBLISH };
      }
      // The server (or eBay through it) said no, with a reason. Same
      // treatment as a refusal in the body above — it is the seller's to fix.
      setRefused((r) => ({ ...r, [item.id]: e.message }));
      return { published: false, error: e.message };
    }
  };

  // What the single confirm says: the listing as it will go out — its title,
  // where, at what price — and, for a draft the AI could not pin down, that.
  const singleQuestion = (item) => {
    const l = item.listing || {};
    const again = draftUnanswered(item.id);
    return {
      title: again ? "Publish it again?" : "Publish this draft live?",
      message: [
        `“${titleOf(item)}” goes straight to ${targetNames}${askingWords(l)}.`,
        again
          ? "Its last publish never got an answer from eBay and may already be "
            + "live. Check your eBay store first — publishing again would list it twice."
          : "",
        isUnsure(item) ? UNSURE_ONE : "",
      ].filter(Boolean).join("\n\n"),
      confirmLabel: again ? "Publish again" : "Publish live",
    };
  };

  const publishOne = async (item) => {
    // One publish per card at a time: a second tap while the first is still
    // reading, asking or sending does nothing.
    if (draftHold(item.id)) return false;
    if (publishRunState()) { toast(RUN_BUSY, { kind: "info" }); return false; }
    commitTypedEdit();
    // Held from the tap: nothing on this card changes between the read below
    // and the publish, so what the dialog shows is what is sent.
    holdDrafts([item.id], "reading");
    try {
      const fresh = await freshDraft(item);
      if (fresh.stop) {
        toast(stopWords(fresh), { kind: fresh.stop === "unread" ? "error" : "warning" });
        if (fresh.stop === "gone" || fresh.stop === "blocked") await loadListings({ quiet: true });
        return false;
      }
      // Publishing two drafts asks first; publishing one used to post a real,
      // fee-incurring listing on a single tap from the card — the more
      // dangerous action had the weaker gate. Same question, same wording.
      if (!(await confirm(singleQuestion(fresh.item)))) return false;
      holdDrafts([item.id], "publishing");
      const { published, res, error, reason, unconfirmed } = await publishItem(fresh.item);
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
      } else if (!unconfirmed) {
        // The reason publishItem worked out, not res.message — see
        // publishShared: eBay's catch-all for an account-level hold blames the
        // title.
        toast(reason, { kind: "warning" });
      } else {
        toast(UNCONFIRMED_PUBLISH, { kind: "warning" });
      }
      await loadListings({ quiet: true });
      return published;
    } finally {
      // An unanswered publish stays held while followUp asks the store.
      if (draftHold(item.id) !== "checking") releaseDrafts([item.id]);
    }
  };

  // The card's "Switch to “Priority Mail” and publish": the change rides in
  // the listing publishListing saves on its way to publishing, so the field
  // and the publish cannot disagree. No second "Publish live?" — the button
  // already says, in so many words, that it publishes. The listing it rides
  // in is the fresh one, like every other publish here.
  const publishWithFix = async (item, action) => {
    if (draftHold(item.id)) return false;
    if (publishRunState()) { toast(RUN_BUSY, { kind: "info" }); return false; }
    commitTypedEdit();
    holdDrafts([item.id], "reading");
    try {
      const fresh = await freshDraft(item);
      if (fresh.stop && fresh.stop !== "blocked") {
        toast(stopWords(fresh), { kind: fresh.stop === "unread" ? "error" : "warning" });
        if (fresh.stop === "gone") await loadListings({ quiet: true });
        return false;
      }
      // The fix goes into the saved draft as just read. A blocker that is
      // still there with the fix in (a price cleared since, in the editor or
      // on another device) stops it here: the grid's copy is never the
      // fallback, because publishListing saves what it is given over the
      // draft — that is how the old price went live and back into the draft.
      const next = { ...fresh.item,
        listing: { ...fresh.item.listing, [action.field]: action.value } };
      const still = blockersFor(next.listing, effectiveTargets, { etsySettings });
      if (still.length) {
        toast(stopWords({ stop: "blocked", blockers: still }), { kind: "warning" });
        await loadListings({ quiet: true });
        return false;
      }
      holdDrafts([item.id], "publishing");
      const { published, res, error, reason, unconfirmed } = await publishItem(next);
      if (error) {
        toast(unconfirmed ? error : `Publish error: ${error}`,
          { kind: unconfirmed ? "warning" : "error" });
      } else if (published) {
        toast(res.message || "Published! It's live now.", { kind: "success" });
      } else {
        toast(unconfirmed ? UNCONFIRMED_PUBLISH : reason, { kind: "warning" });
      }
      await loadListings({ quiet: true });
      return published;
    } finally {
      if (draftHold(item.id) !== "checking") releaseDrafts([item.id]);
    }
  };

  /* What a run's one confirm says. The count, the first names, and the two
     things a seller must not find out afterwards: which of these the AI was
     not sure about, and which are staying drafts. When some are sure and
     some are not, the dialog's yes publishes the sure ones only and its no
     is the way to review the rest — nothing unsure goes live on a reflex,
     and nothing is held back without being named. */
  const runQuestion = ({ all, ready, sure, unsure, notReady, unsaved, picked }) => {
    const left = [
      notReady
        ? `${notReady} of the ${picked}${all ? "" : " selected"} ${notReady === 1 ? "is" : "are"} still blocked by a field eBay requires, and will stay ${notReady === 1 ? "a draft" : "drafts"}.`
        : "",
      unsaved
        ? `${unsaved} ${unsaved === 1 ? "has an edit" : "have edits"} on the card that ${unsaved === 1 ? "wasn't" : "weren't"} saved, and will stay ${unsaved === 1 ? "a draft" : "drafts"} until ${unsaved === 1 ? "it is" : "they are"}.`
        : "",
    ].filter(Boolean).join(" ");
    if (unsure.length && sure.length) {
      return {
        title: `Publish ${sure.length} of these ${ready.length} drafts live?`,
        message: [
          `The AI wasn't sure what ${unsure.length === 1 ? "one of them is" : `${unsure.length} of them are`}: `
            + `${someTitles(unsure)}. Check ${unsure.length === 1 ? "its" : "their"} title, brand and price first — `
            + `${unsure.length === 1 ? "it stays a draft" : "they stay drafts"}, still ticked.`,
          `The other ${sure.length} ${sure.length === 1 ? "goes" : "go"} straight to ${targetNames}: ${someTitles(sure)}.`,
          left,
        ].filter(Boolean).join("\n\n"),
        // Short, because the confirm puts its two answers side by side:
        // "Review them first" and "Publish the other 3" pushed the first one
        // off the left edge of a 320 or 360px screen. The title and the
        // message say the rest.
        confirmLabel: `Publish ${sure.length}`,
        cancelLabel: "Review first",
      };
    }
    const n = ready.length;
    return {
      title: `Publish ${all ? "all " : ""}${n} draft${n === 1 ? "" : "s"} live?`,
      message: [
        `${n === 1 ? "It goes" : "Each goes"} straight to ${targetNames}: ${someTitles(ready)}.`,
        unsure.length
          ? `The AI wasn't sure what ${n === 1 ? "this item is" : "these items are"} — check the title, brand and price before ${n === 1 ? "it goes" : "they go"} live.`
          : "",
        left,
      ].filter(Boolean).join("\n\n"),
      confirmLabel: "Publish live",
    };
  };

  /* Publish a set of drafts: one request each (eBay's API is per-item),
     behind ONE confirm for the whole set — the point of a batch is not
     answering the same question twenty times.

     Shared by "Publish selected" (the ticked ones) and the batch screen's
     "Publish all", which used to be a second copy of this loop over in the
     bulk queue: same job, its own confirm, its own counting, its own wording
     for a refusal, and no send-off on the cards that went live.

     Every card in the run is held still from the tap to its own turn's end:
     a price changed on the third card while the first was publishing used to
     be saved, and then the third was published from the copy the run had
     picked up before it — at the old price. Each one is still read fresh
     at its turn, so an edit that lands from anywhere else is the one sent. */
  const publishRun = async (picked, { all = false } = {}) => {
    if (!picked.length) {
      toast(all ? "No drafts to publish." : "Nothing selected to publish.",
        { kind: "warning" });
      return;
    }
    if (publishRunState()) return;
    // A card already being published on its own is not this run's.
    const free = picked.filter((d) => !draftHold(d.id));
    if (!free.length) return;
    commitTypedEdit();
    const ids = free.map((d) => d.id);
    for (const id of ids) holdDrafts([id], draftPatchPending(id) ? "saving" : "queued");
    let queued = [];
    try {
      // What was typed on these cards, saved (or refused) before anything is
      // counted.
      const settled = await Promise.all(free.map((d) => settleDraftPatches(d.id)));
      const unsavedIds = new Set(free.filter((d, i) => settled[i].length).map((d) => d.id));
      // The grid's copy can be a step behind an edit that landed in this
      // very tap: a price typed into a blocked card is saved by the blur on
      // the way to this button, and the listings refresh comes after. So a
      // draft this copy calls blocked is asked about as saved, before the
      // question calls it "still blocked" and leaves it out. (Every draft is
      // read again at its own turn; this is only about the count.)
      const candidates = await Promise.all(free
        .filter((d) => !unsavedIds.has(d.id))
        .map((d) => (blockersOf(d).length ? savedCopy(d) : d)));
      const ready = candidates.filter((d) => blockersOf(d).length === 0);
      const notReady = candidates.length - ready.length;
      const these = all ? "drafts" : "selected drafts";
      if (!ready.length) {
        const n = notReady + unsavedIds.size;
        toast(notReady
          ? `${n === 1 ? "That draft has" : `All ${n} ${these} have`} fields eBay won't accept without — open them to see which.`
          : `${n === 1 ? "That draft has an edit" : `All ${n} ${these} have edits`} on the card that ${n === 1 ? "wasn't" : "weren't"} saved — retry ${n === 1 ? "it" : "them"} there, then publish.`,
          { kind: "warning" });
        return;
      }
      const unsure = ready.filter(isUnsure);
      const sure = ready.filter((d) => !isUnsure(d));
      if (!(await confirm(runQuestion({
        all, ready, sure, unsure, notReady, unsaved: unsavedIds.size, picked: picked.length,
      })))) return;
      // Mixed: the dialog's yes is "the sure ones". All unsure: the seller
      // picked exactly those, was told, and said yes.
      const keepUnsure = unsure.length > 0 && sure.length > 0;
      queued = keepUnsure ? sure : ready;
      releaseDrafts(ids.filter((id) => !queued.some((d) => d.id === id)));
      holdDrafts(queued.map((d) => d.id), "queued");
      await runQueue(queued, { notReady, unsaved: unsavedIds.size, keptUnsure: keepUnsure ? unsure : [] });
    } finally {
      // Whatever is not still being checked with eBay is free again.
      releaseDrafts(ids.filter((id) => draftHold(id) !== "checking"));
    }
  };

  const runQueue = async (queued, { notReady, unsaved, keptUnsure }) => {
    let ok = 0, failed = 0, unconfirmed = 0, gone = 0, blockedNow = 0, unsavedNow = 0, unread = 0;
    // Set when eBay refuses one draft for a reason that is about the ACCOUNT
    // (blocksEveryListing): every draft after it would be refused the same
    // way, each one spending a real publish call, the server's whole 240
    // diagnosis again, and a refusal card of its own to say the same
    // sentence. Production's error feed carried 18 such refusals in a day
    // from runs like this. The rest stay drafts, untouched, and say so.
    let accountHold = null;
    let notTried = 0;
    const reasons = [];
    const total = queued.length;
    setPublishRun({ done: 0, total });
    try {
      for (const [n, item] of queued.entries()) {
        if (accountHold) {
          notTried = total - n;
          break;
        }
        holdDrafts([item.id], "reading");
        const fresh = await freshDraft(item);
        if (fresh.stop) {
          if (fresh.stop === "gone") gone++;
          else if (fresh.stop === "blocked") blockedNow++;
          else if (fresh.stop === "unsaved") unsavedNow++;
          else unread++;
          releaseDrafts([item.id]);
          setPublishRun({ done: n + 1, total });
          continue;
        }
        holdDrafts([item.id], "publishing");
        const out = await publishItem(fresh.item);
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
        if (!out.unconfirmed) releaseDrafts([item.id]);
        setPublishRun({ done: n + 1, total });
      }
    } finally {
      setPublishRun(null);
    }
    await loadListings({ quiet: true });
    // The drafts the seller chose to review rather than publish stay ticked,
    // ready for "Publish selected" once they have been looked at. Everything
    // else in the run has had its answer.
    setSel(Object.fromEntries(keptUnsure.map((d) => [d.id, true])));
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
    const blocked = notReady + blockedNow;
    const notSaved = unsaved + unsavedNow;
    toast(`Published ${ok} listing${ok === 1 ? "" : "s"}.`
      + (failed
          ? (shared ? ` All ${failed} were refused: ${shared}`
                    : ` ${failed} need attention — open them to fix.`)
          : "")
      + (unconfirmed
          ? ` ${unconfirmed} didn't answer in time and may already be live — `
            + "checking with eBay; don't publish "
            + `${unconfirmed === 1 ? "it" : "them"} again until it says.`
          : "")
      + (keptUnsure.length
          ? ` Kept ${keptUnsure.length} the AI wasn't sure about as `
            + `${keptUnsure.length === 1 ? "a draft" : "drafts"}, still ticked — check `
            + `${keptUnsure.length === 1 ? "its" : "their"} title, brand and price.`
          : "")
      + (blocked ? ` ${blocked} skipped — blocked by a field eBay requires.` : "")
      + (notSaved ? ` ${notSaved} skipped — an edit on the card wasn't saved.` : "")
      + (gone ? ` ${gone} ${gone === 1 ? "wasn't a draft" : "weren't drafts"} any more, so ${gone === 1 ? "it wasn't" : "they weren't"} sent.` : "")
      + (unread ? ` ${unread} couldn't be checked, so ${unread === 1 ? "it wasn't" : "they weren't"} sent.` : ""),
      { kind: failed || unconfirmed || blocked || notSaved || gone || unread || keptUnsure.length
        ? "warning" : "success" });
  };

  const publishSelected = () => publishRun(selectedDrafts);
  // Every draft the grid is SHOWING — scoped to the batch on the batch
  // screen, narrowed by the search box on the Sell screen. Same rule as
  // publish-selected and delete-selected: a button here never acts on a
  // draft that is off screen.
  const publishEvery = () => publishRun(drafts, { all: true });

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

  /* A blocker on a card goes to the thing that fixes it. Four of them are
     fixed right here on the card — the price (or starting bid), the
     category, the format — so the tap lands in that control: the price box
     takes the focus (and the keyboard comes up), the category opens its
     matches. Everything else is fixed in the editor, which opens on the
     draft and is asked to go to that field. */
  const goToBlocker = (item, blocker) => {
    const field = cardFieldFor(blocker, item.listing || {});
    const el = field
      ? cardElement(item.id)?.querySelector(`[data-draft-field="${field}"]`)
      : null;
    if (el && !el.disabled) {
      el.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
      el.focus({ preventScroll: true });
      if (field === "category") el.click();
      else if (el.tagName === "SELECT") {
        try { el.showPicker?.(); } catch { /* not offered from here: focused is enough */ }
      }
      return;
    }
    openListing(item.id, { field: blocker.target });
  };

  return (
    <div className="flex flex-col gap-3">
      <SectionHeader
        icon={FilePen}
        // Counts what the grid is SHOWING: a card mid-send-off is still on
        // screen, and a count that dropped a second before the card did read
        // as a miscount rather than as the animation it is.
        title={`Drafts (${cards.length})`}
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <MarketTargetChips selected={selected} toggle={toggle}
              otherConnected={otherConnected} />
            <ViewToggle value={listingsLayout} onChange={setListingsLayout} />
            {/* The batch screen's ending: everything it drafted, live, on one
                tap. Off on the Sell screen, where "every draft you have" is
                not a set anybody means to publish in one go — and off once
                anything is ticked, where "Publish selected" is the button
                that means what the seller just said. */}
            {publishAll && !selectedDrafts.length && (
              <Button variant="primary" size="sm" onClick={publishEvery}
                disabled={!!bulkProgress} loading={!!bulkProgress}
                title="Publish every draft shown here — no ticking required.">
                <Rocket aria-hidden />
                {bulkProgress
                  ? `Publishing ${Math.min(bulkProgress.done + 1, bulkProgress.total)} of ${bulkProgress.total}…`
                  : `Publish all (${drafts.length})`}
              </Button>
            )}
          </div>
        }
      />

      {/* The bulk actions get their own bar rather than a row of buttons
          wedged into the header: on a phone they used to wrap behind the
          title, which made "publish everything I just drafted" look
          impossible. It arrives with the first tick and leaves with the last
          — there is no mode to be in, so an empty bar would be a row of
          disabled buttons over every seller's drafts forever.

          Pinned under the app bar (--top-chrome includes the status bar), and
          on a phone laid out in two rows — "Select all" and "Clear" over the
          three actions, with the longer words dropped — so it covers two
          rows of the grid instead of five. */}
      {selectedDrafts.length > 0 && (
        <div data-drafts-bar
          className="sticky top-[calc(var(--top-chrome)+0.5rem)] z-20 flex flex-wrap items-center gap-2 rounded-card
          border border-blue/35 bg-blue-soft/90 backdrop-blur px-3 py-2.5 shadow-card touch:gap-y-1 touch:py-1">
          <label className={cn(
            "flex items-center gap-2 text-13 font-semibold text-ink cursor-pointer select-none mr-1",
            // A finger's 48px around a box drawn at 24.
            "touch:order-1 touch:min-h-12 touch:-ml-3 touch:pl-3 touch:pr-2")}>
            <input
              type="checkbox"
              checked={allSelected}
              ref={(el) => { if (el) el.indeterminate = selectedDrafts.length > 0 && !allSelected; }}
              onChange={toggleAll}
              disabled={!!bulkProgress}
              className="size-4 touch:size-6 accent-(--brand-blue) cursor-pointer"
            />
            Select all
            {/* At a large text size on a phone the count goes: it is on
                the Publish button too, and here it cost the bar a row. */}
            <span className="text-ink-secondary font-medium tabular-nums bigtext:max-[30rem]:hidden">
              ({selectedDrafts.length} of {drafts.length})
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-2 ml-auto touch:contents">
            <Button variant="primary" size="sm" onClick={publishSelected}
              className="touch:order-3"
              disabled={!!bulkProgress}
              loading={!!bulkProgress}
              title={!readyToPublish.length
                ? "Every selected draft is blocked by a field eBay requires — open them to finish"
                : undefined}>
              <Rocket aria-hidden />
              {bulkProgress
                ? `Publishing ${Math.min(bulkProgress.done + 1, bulkProgress.total)} of ${bulkProgress.total}…`
                : <>Publish<span className="touch:hidden"> selected</span> ({selectedDrafts.length})</>}
            </Button>
            {/* Same item, drafted twice? Between publish and delete because it
                is the third thing a seller does with a tick: keep it, fold it
                into another, or bin it. Armed by ONE tick, like the queue's —
                the dialog asks what it merges with. */}
            {/* On the narrowest phones Merge and Clear are their icons
                alone (their words still name them), so the bar stays two
                rows there too. */}
            <Button variant="secondary" size="sm" onClick={mergeSelected}
              className="touch:order-3 max-[22rem]:px-3"
              disabled={!!bulkProgress}
              title="Same item split into duplicates? Pick what it merges with, which draft is the master, and whose entries win.">
              <Combine aria-hidden />
              <span className="max-[22rem]:sr-only">
                Merge<span className="touch:hidden"> into one</span>
              </span>
            </Button>
            {/* On a phone the bin alone; its words are still its name. */}
            <Button variant="danger" size="sm" onClick={deleteSelected}
              className="touch:order-3 touch:px-3"
              disabled={!!bulkProgress}>
              <Trash2 aria-hidden />
              <span className="touch:sr-only">Delete selected ({selectedDrafts.length})</span>
            </Button>
            {/* Not "Cancel": there is nothing to come out of. It unticks
                what is ticked, which is also what takes this bar away. */}
            <Button variant="ghost" size="sm" onClick={clearSelection} disabled={!!bulkProgress}
              className="touch:order-2 touch:ml-auto max-[22rem]:px-3">
              <X aria-hidden />
              <span className="max-[22rem]:sr-only">Clear</span>
            </Button>
          </div>
          {/* The phone layout's line break, after "Clear". */}
          <span aria-hidden className="hidden touch:block touch:order-2 basis-full h-0" />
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
      <div data-drafts-grid className={cn(list
        ? "flex flex-col gap-3"
        : "grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4")}>
        {cards.map((item, i) => {
          const blockers = blockersOf(item);
          // What this card is waiting on, if it is held still for a publish.
          const hold = draftHold(item.id);
          // Two ways a draft ends up needing the seller, and the card looks
          // the same for both: fields a browser can already see eBay will
          // refuse it over, and a publish eBay actually turned down. The
          // second is the one the seller could previously miss entirely —
          // the toast said it once and the card went on looking publishable.
          // This page's own verdict from a publish it just ran, else the one
          // the server recorded -- see lastRefusal for why both are read.
          // A publish nobody could confirm: the record's word (it outlives
          // this visit -- a reload, another device) or this visit's own.
          // Above a refusal: the server keeps an old refusal's sentence
          // through an unconfirmed publish, and "refused" over a listing
          // that may be live is the line that gets it published twice.
          const recordDoubt = attemptInDoubt(item.listing);
          const doubt = recordDoubt || (draftUnanswered(item.id) ? "unknown" : "");
          const refusal = doubt ? null : lastRefusal(item, {
            local: refused[item.id],
            inFlight: hold === "publishing" || hold === "checking" });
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
          // Held: being published (or waiting its turn, or being checked with
          // eBay). Nothing on it takes a tap until that is over — inert, so a
          // finger, a keyboard and a screen reader all agree — and it says
          // what it is waiting on, outside the inert part so it is read out.
          const held = !!hold && !leaving;
          return (
            <motion.div
              key={item.id}
              data-draft-card={item.id}
              aria-busy={held || undefined}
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
              {/* The card face is ListingCard's; what follows it is this
                  grid's (data-draft-controls), and the phone checks tell the
                  two apart by these. Delete lives in the labeled row below,
                  not as another tiny icon in the card's corner cluster. */}
              <div inert={held || undefined} data-draft-card-face
                className={cn("transition-opacity", held && "opacity-60")}>
                <ListingCard item={item} layout={listingsLayout} onOpen={openListing}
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
              </div>
              {held && (
                <p role="status"
                  className="mt-1.5 flex items-center gap-1.5 px-1 text-13 font-semibold text-ink">
                  {hold !== "queued" && (
                    <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden />
                  )}
                  {HOLD_WORDS[hold] || HOLD_WORDS.publishing}
                </p>
              )}
              {!leaving && (
                <div inert={held || undefined} data-draft-controls
                  className={cn("transition-opacity", held && "opacity-60", list
                    && "mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 pl-1")}>
                  {/* One row on every phone: on the narrowest (320px) the
                      two words lose their icons rather than push the card
                      past the edge of the screen, and at large text sizes
                      the row wraps instead. */}
                  <div className={cn("flex flex-wrap items-center gap-1.5", !list && "mt-1.5")}>
                    <Button variant="secondary" size="sm" className={cn(!list && "flex-1")}
                      onClick={() => publishOne(item)}
                      loading={hold === "publishing"}
                      disabled={blockers.length > 0 || !!recordDoubt}
                      title={blockers.length
                        ? `${marketNames(effectiveTargets)} won't take this yet — ${blockerLabels(blockers)}. Open Review & List to finish.`
                        : recordDoubt ? "Its last publish was never confirmed — check again first."
                        : undefined}>
                      <Rocket aria-hidden className="max-[22rem]:hidden" /> Publish
                    </Button>
                    <Button variant="ghost" size="sm" className={cn(!list && "flex-1")}
                      onClick={() => openListing(item.id)}>
                      <PenLine aria-hidden className="max-[22rem]:hidden" /> Review &amp; List
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => askDelete(item)}
                      aria-label="Delete this draft" title="Delete this draft"
                      className="shrink-0 text-ink-faint hover:text-error-ink">
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                  {/* What is keeping it off eBay, each one a way to it: the
                      field on the card when the card can fix it, the editor
                      when it cannot. In a list row this drops to the end of
                      the wrapped line (order-last); stacked cards keep it
                      under the buttons, where it reads as the reason Publish
                      is disabled. */}
                  {blockers.length > 0 && (
                    <div className={cn("flex flex-col gap-1", list ? "w-full order-last" : "mt-1.5")}>
                      <p className="flex items-start gap-1.5 text-12 font-semibold text-warning-ink">
                        <AlertTriangle size={13} className="shrink-0 mt-px" aria-hidden />
                        <span className="min-w-0">
                          Keeping this off {marketNames(effectiveTargets)}: {blockerLabels(blockers)}
                        </span>
                      </p>
                      {blockers.map((b) => {
                        const here = !!cardFieldFor(b, item.listing || {});
                        return (
                          <button key={`${b.key}-${b.label}`} type="button"
                            onClick={() => goToBlocker(item, b)}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-input border border-warning/40",
                              "bg-card px-2.5 py-1.5 text-left cursor-pointer touch:min-h-12",
                              "transition-colors duration-150 hover:bg-warning-soft")}>
                            <span className="min-w-0 flex-1">
                              <span className="block text-13 font-semibold text-ink">{b.label}</span>
                              <span className="block text-12 leading-snug text-ink-secondary">{b.why}</span>
                            </span>
                            <span className="shrink-0 text-12 font-semibold text-blue-ink">
                              {here ? "Fix" : "Open"}
                            </span>
                            <ChevronRight size={14} className="shrink-0 text-ink-faint" aria-hidden />
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {!blockers.length && refusal && (
                    /* eBay's verdict, kept on the card. Nothing local is
                       blocking, so without this the amber card would have no
                       reason on it at all. */
                    <p className={cn(
                      "flex items-start gap-1.5 text-12 font-semibold text-warning-ink",
                      list ? "w-full order-last" : "mt-1.5")}>
                      <AlertTriangle size={13} className="shrink-0 mt-px" aria-hidden />
                      <span className="min-w-0">Last publish refused: {refusal}</span>
                    </p>
                  )}
                  {/* Straight under the Publish it holds back, in both
                      layouts: not order-last like the lines around it, or a
                      phone's list row puts the reason Publish is grey below
                      the price and shipping, a screen away from it. */}
                  {doubt && !hold && (
                    <div className={cn("flex flex-col gap-1.5",
                      list ? "w-full" : "mt-1.5")}>
                      <p className="flex items-start gap-1.5 text-12 font-semibold text-ink-secondary">
                        <AlertTriangle size={13} className="shrink-0 mt-px" aria-hidden />
                        <span className="min-w-0">
                          {doubt === "pending"
                            ? "This is still being sent to eBay. Check again in a minute."
                            : "eBay never confirmed the last publish. Check again before "
                              + "publishing this again."}
                        </span>
                      </p>
                      <Button variant="secondary" size="sm"
                        className={cn("touch:min-h-12", !list && "w-full")}
                        onClick={() => checkOne(item)}>
                        <RefreshCw aria-hidden /> Check again
                      </Button>
                    </div>
                  )}
                  {!blockers.length && refusal && fixes[item.id] && (
                    <Button variant="primary" size="sm"
                      className={cn("whitespace-normal text-left h-auto min-h-9 py-1.5 touch:min-h-12",
                        list ? "order-last" : "mt-1.5 w-full")}
                      loading={hold === "publishing"}
                      onClick={() => publishWithFix(item, fixes[item.id])}>
                      <Rocket aria-hidden /> {fixes[item.id].label}
                    </Button>
                  )}
                  {/* Category and shipping stay reachable in both layouts —
                      a wrong category is the AI misfire that costs most, and
                      hiding it behind a layout switch would bury it. */}
                  <div className={cn(list ? "min-w-0 w-full sm:w-56" : "mt-1.5")}>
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
    </div>
  );
}
