import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  PlusCircle, ArrowRight, Lightbulb, BadgePercent, ListChecks, Loader2,
  ChevronDown, Sparkles,
} from "lucide-react";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { api, pollJob, postJson } from "@/lib/api";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { BulkAmountPanel } from "@/components/ui/BulkAmountPanel";
import { reasonLines } from "@/lib/bulkReport";
import { cn } from "@/lib/utils";

/* Suggested actions: the recommendation engine's picks, one collapsed group
   per category, with the group-level verbs that finish them. Moved here
   from views/Dashboard.jsx as it was; what changed is around it (where Home
   puts it, and when it asks the server). */

// The last answer per signed-in session, so that walking back to Home is not
// a fresh /api/insights round trip every time (CP-11). Keyed by the `user`
// object the store holds for the session -- a sign-in, a sign-out or another
// account is a different object, and its answer is never read back for
// anyone else -- and good for one minute, and only for the store shape it
// was asked about: a sale, a publish or a batch changes the shape and asks
// again at once.
const ANSWERS = new WeakMap();
const ANSWER_FRESH_MS = 60 * 1000;

function cachedAnswer(user, shape) {
  const hit = user ? ANSWERS.get(user) : null;
  if (!hit || hit.shape !== shape) return null;
  return Date.now() - hit.at < ANSWER_FRESH_MS ? hit.answer : null;
}

function remember(user, shape, answer) {
  if (user) ANSWERS.set(user, { shape, at: Date.now(), answer });
}

// The signed-out / no-suggestions list. A shared frozen constant so clearing
// it during render is a no-op state write when it is already empty, instead of
// a fresh [] that re-renders the whole dashboard. Never mutated.
// The small buttons on a suggestion are drawn at 44px with a 48px target
// (Button's sm size); under a finger their label is 16px like every other
// control on Home, not the 15px a 13 steps up to.
const CHIP_TEXT = "touch:text-15";

const NO_INSIGHTS = Object.freeze([]);
// Per-run caps from /api/insights, keyed by rec type (see main._bulk_caps).
// Empty until the fetch lands, and empty is "no cap known" — the group then
// reads as it always did rather than inventing a limit.
const NO_CAPS = Object.freeze({});
// How big each group really is, keyed by rec type (see main's group_totals).
// The recommendations payload is a capped slice PER TYPE, so the rows that
// arrive are the ones that fit, never the count. Empty until the fetch lands,
// and empty means "fall back to the rows", which is what the group did before
// the server counted.
const NO_TOTALS = Object.freeze({});
// The "Finish everything" plan before /api/insights has answered. Zero total
// hides the button rather than offering one that cannot say what it will do.
const NO_PLAN = Object.freeze({ total: 0, enrich: 0, accept: 0 });
// How many of a group ONE tap actually reaches. A group whose type has a cap
// in bulk_caps runs that many and defers the rest; one with none runs all of
// it — which is every group button here now (Enrich all, Send offers). Kept
// for a cap the server may send again, because a capped group
// must not promise the whole badge: it asked to confirm 46, quoted the AI
// cost of 46, then ran 25 and reported "1 of 25".
const runSize = (n, cap) => (cap > 0 ? Math.min(n, cap) : n);
// The count a seller is actually agreeing to, with its noun: "46 listings"
// when the run covers the group, "25 of 46 listings" when it doesn't. The
// noun agrees with the number in front of it — "1 of 3 listings", but "1
// listing".
const runCount = (n, total, noun) =>
  `${n < total ? `${n} of ${total}` : n} ${noun}${Math.max(n, total) === 1 ? "" : "s"}`;

// How many listings a group actually covers. `total` is the server's count
// over the WHOLE ranking (main's group_totals); `recs` is the capped slice of
// it that was sent. Never below the rows on screen — a stale total must not
// make a group claim to be smaller than what it is showing.
const groupSize = (group) => Math.max(group.total || 0, group.recs.length);

/* Finishing a listing's details is ONE group, and there is no second half.
   
   It was two, stacked, and the seller read them as one thing twice:
   "Fill in details · 131" over "Check details · 203", each with its own
   header, its own count and — on only one of them — its own button. Then
   they were merged into one row, which was better and still wrong: the
   second half is a note only the person holding the item can settle, so it
   could only ever shrink one hand-checked listing at a time and it padded
   the count of a button that could not clear it.
   
   So `verify` is gone from the engine altogether (see services/recommender),
   and what it asked for happens inside Enrich all instead: the same press
   that fills a listing in retires the notes that survived the fill. One row,
   one count, one button, and the count is what the button clears. */
const DETAILS = "specifics";

// Icon + tone for each recommendation type from /api/insights.
const REC_ICON = {
  send_offers: BadgePercent, finish: PlusCircle, specifics: ListChecks,
};
const REC_TONE = {
  // The one group here that is an opportunity rather than a chore: somebody
  // is already watching these listings. Green, and the only green on the
  // list, so it reads as the thing to do first — which is also where the
  // engine ranks it (see recommender's send_offers rule).
  send_offers: "bg-green-soft text-success-ink",
  finish: "bg-blue-soft text-blue-ink",
  specifics: "bg-yellow-soft text-warning-ink",
};
// Category headings for the grouped view — the per-rec `label` is an
// imperative for one listing ("Send an offer"); groups need the noun form.
const REC_GROUP_LABEL = {
  send_offers: "Send offers",
  finish: "Finish & list",
  // The noun form of "Fill in details", and the group Enrich all clears.
  [DETAILS]: "Finish details",
};

// One suggestion row: what the listing is, why it is here, and the way in.
//
// No dismiss control, and deliberately none. Every row used to carry an X
// because the list was rebuilt from scratch on every load and could not be
// finished — advice the seller had considered and decided against came back
// for good, so the only way to make it shrink was to hide it. "Finish all"
// is the answer that was missing: the list shrinks because the work gets
// done. Hiding a row would only put back the thing that made the counter
// meaningless — a number that says how much is left while quietly not
// counting the parts the seller waved away.
//
// On the desktop the row is one line: icon, words, button. In the phone
// shell the button goes under the words. Side by side at 320px the button
// took 151 of the row's 256px and left the reason 37px, one word a line.
function RecRow({ rec, openListing, onAct, ActIcon }) {
  const Icon = REC_ICON[rec.type] || Lightbulb;
  return (
    <div className={cn("grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5 p-4",
      "desk:grid-cols-[auto_minmax(0,1fr)_auto]")}>
      <span className={cn(
        "grid place-items-center size-10 rounded-[13px] shrink-0",
        REC_TONE[rec.type] || "bg-blue-soft text-blue-ink",
      )}>
        <Icon size={19} strokeWidth={2} aria-hidden />
      </span>
      <div className="min-w-0">
        <p className="font-semibold text-sm text-ink truncate">{rec.listing_title}</p>
        <p className="text-13 text-ink-secondary">{rec.reason}</p>
      </div>
      {/* Most rows are a way IN to the listing: the work — a measurement, a
          new price — is done in the editor, and the arrow says
          so. `onAct` is for the row whose work is not in the editor at all:
          an offer to this listing's watchers is a call to eBay and there is
          nothing in the editor to press, so that row does the thing instead
          of walking the seller to a screen that cannot. See BULK_ACTIONS. */}
      <Button variant="soft" size="sm"
        className={cn("col-start-2 justify-self-start desk:col-start-3 desk:-mr-1", CHIP_TEXT)}
        onClick={() => (onAct ? onAct(rec) : openListing(rec.listing_id))}>
        {rec.label} {onAct && ActIcon ? <ActIcon aria-hidden /> : <ArrowRight aria-hidden />}
      </Button>
    </div>
  );
}

// The group-level verbs. A suggestion category earns an entry here when the
// same edit makes sense across every listing in it — repeating one edit a dozen
// times by hand is the whole problem. `amount` marks the ones that need a
// number first (a discount of HOW much); the rest fire on click.
//
// Finish is deliberately absent: finishing a draft creates a listing, which is
// not something to hand a single button. So is any price cut: the "Lower
// prices" group and its "Lower all…" are gone on request — whether a price
// should come down is the seller's call, and the cut itself is one tick away
// on the Manage tab (ListingsView's "Lower prices…").
const BULK_ACTIONS = {
  // Finishing a listing's details used to be a prompt to go and do it: open
  // each one, wait for the AI to read its photos, save, repeat. It is the
  // same edit every time and the AI already knows how to make it, so it is a
  // button — eBay's recommended item specifics filled from each listing's own
  // photos and pushed to the live listing, and the notes the AI left for a
  // person marked as checked on the rest.
  //
  // ALL of them. The verb said "all" and meant "a capped 25 of the 50 rows
  // this screen happens to be holding", which on a list of 70 was three
  // presses that each reported what was left — and with BULK_ENRICH_CAP set
  // to 1 in an environment, one listing per press. This run names no ids and
  // has no cap: the server works the set out from the same ranking the
  // screen is rendered from, so "all" is the badge's own number.
  [DETAILS]: {
    verb: "Enrich all",
    icon: Sparkles,
    run: (ctx) => ctx.finishEverything(),
  },
  // The discount that never shows up on the listing. eBay carries it
  // privately to the buyers watching each item; the asking price everyone
  // else sees does not move.
  //
  // The minimum is eBay's, not a taste: an offer below 5% off is refused
  // outright (see services/ebay_offers.MIN_DISCOUNT). The maximum is ours,
  // and lower than the 75% a Manage-tab price cut allows because a buyer
  // accepts one of these with a single tap — a slipped decimal here is a
  // sale at that number, not a price a seller can still think better of.
  send_offers: {
    verb: "Send offers…",
    icon: BadgePercent,
    // ...and the same verb on a single row. The other groups' rows are a way
    // into the editor, because that is where a new price gets made;
    // there is nothing in the editor that sends an offer, so a row
    // that walked the seller there would be a button that leads nowhere. This
    // one opens the same amount panel for that one listing instead.
    perRow: true,
    amount: {
      unit: "% off", initial: 10, min: 5, max: 50, step: 1,
      label: "Offer everyone watching these listings",
      submit: (n, value, total) =>
        `Offer ${runCount(n, total, "listing")} at ${value}% off`,
      note: "Only the buyers watching each listing see the discount — your "
        + "asking price stays as it is. eBay's offer stands for a few days, "
        + "and anything it has no interested buyers for is skipped.",
    },
    run: (ctx, value) => ctx.sendOffers(ctx.group, value),
  },
};

// The icon, name and count every group header shows — shared so the version
// inside the expand toggle and the plain one on a button-only group stay the
// same thing.
function GroupHead({ group, Icon }) {
  return (
    <>
      <span className={cn(
        "grid place-items-center size-10 rounded-[13px] shrink-0",
        REC_TONE[group.type] || "bg-blue-soft text-blue-ink",
      )}>
        <Icon size={19} strokeWidth={2} aria-hidden />
      </span>
      <span className="min-w-0 font-semibold text-sm text-ink break-words desk:truncate">
        {REC_GROUP_LABEL[group.type] || group.recs[0].label}
      </span>
      {/* The group's real size, not the number of rows that came down the
          wire. They are the same thing only on a small store: /api/insights
          ships a capped slice per type, so a seller with 80 listings needing
          the fill was shown 50, filled 25 of them, and found the badge still
          reading 50 — 25 that had been below the cap had taken their place.
          The work happened and the number could not show it. */}
      <span className="grid place-items-center font-display tabular-nums text-12 touch:text-15 font-bold rounded-full bg-bg-sunken px-2 min-w-6 h-6 touch:h-7 text-ink-secondary">
        {groupSize(group)}
      </span>
    </>
  );
}


// One suggestion category: a collapsed header (icon, label, count) that
// expands to the full row list. Collapsed by default — eight "Fill in
// details" rows read as clutter; one "Finish details · 8" reads as a to-do.
function RecGroup({ group, cap, openListing, sendOffers, finishEverything,
                    busy, progress }) {
  const [open, setOpen] = useState(false);
  // WHAT the amount panel is about to run on, or null when it is closed:
  // the whole group, or the one listing whose row asked for it. It was a
  // bare open/closed flag while the group button was the only thing that
  // could open it; a row that runs the action itself (see RecRow's `onAct`)
  // needs the panel to know it is about one listing, or it would quote the
  // seller the whole group's count and then send one offer.
  const [amountFor, setAmountFor] = useState(null);
  const Icon = REC_ICON[group.type] || Lightbulb;
  const action = BULK_ACTIONS[group.type];
  const ActionIcon = action?.icon;
  // What one tap on this group's button reaches. The badge above it is the
  // whole group; this is the part of it a single run touches.
  const total = groupSize(group);
  const perRun = runSize(total, cap);
  // The panel is about one listing when a row opened it, and about the group
  // when the header button did.
  const one = amountFor && amountFor !== group;
  const panelCount = one ? 1 : perRun;
  const panelTotal = one ? 1 : total;
  // The header is one row on the desktop. In the phone shell the group's
  // button goes on a line of its own under the name: beside it, at 320px,
  // "Enrich all" left the name no room at all.
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2 pr-4 desk:flex-nowrap">
        {/* Every group opens. The fill used to render its header as plain
            text — its button was the whole point, and there was nothing to
            choose between — but the two groups it is now one half of pull in
            opposite directions there: the other half is a list of notes only
            a person can settle, one listing at a time. So the button is for
            all of it and the chevron is for going through it. */}
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="w-full desk:w-auto desk:flex-1 min-w-0 flex items-center gap-3.5 p-4 text-left cursor-pointer"
        >
          <GroupHead group={group} Icon={Icon} />
          <motion.span
            animate={{ rotate: open ? 180 : 0 }}
            transition={{ duration: 0.18 }}
            className="ml-auto text-ink-faint shrink-0"
          >
            <ChevronDown size={17} aria-hidden />
          </motion.span>
        </button>
        {/* Sibling of the toggle, never nested inside it (invalid HTML). */}
        {action && (
          <Button variant="soft" size="sm"
            className={cn("shrink-0 ml-[4.375rem] -mt-1 mb-4 desk:m-0", CHIP_TEXT)}
            loading={busy} disabled={busy}
            aria-expanded={action.amount ? amountFor === group : undefined}
            onClick={() => (action.amount
              ? setAmountFor((f) => (f === group ? null : group))
              : action.run({ group, cap, sendOffers, finishEverything }))}>
            <ActionIcon aria-hidden /> {action.verb}
          </Button>
        )}
      </div>
      {/* What a long run is actually doing. "Enrich all" is minutes of AI
          reading photos, one listing at a time, and a spinner with no end in
          sight is the shape of a hang — so the group says which listing it is
          on and how far through it is. */}
      {progress && (
        <p className="px-4 pb-3.5 -mt-1 text-13 text-ink-secondary flex items-center gap-1.5">
          <Loader2 size={14} className="animate-spin shrink-0" aria-hidden />
          <span className="truncate">
            {progress.title ? `“${progress.title}” · ` : ""}
            {Math.min(progress.done + 1, progress.total)} of {progress.total}
            {/* A capped run has to account for its remainder right here, or
                "2 of 25" under a badge reading 46 reads as a contradiction.
                None of the jobs that draw this line has one any more — the
                fill and the offers both take the whole group. */}
            {progress.deferred > 0
              ? ` · ${progress.deferred} more after this run` : ""}
          </span>
        </p>
      )}
      <AnimatePresence initial={false}>
        {action?.amount && amountFor && (
          <BulkAmountPanel
            amount={action.amount} count={panelCount} total={panelTotal}
            busy={busy} className="mx-4 mb-4"
            onCancel={() => setAmountFor(null)}
            onSubmit={(value) => {
              // One listing's run goes through the same handler as the
              // group's, so the result is reported one way — rather than a
              // second, nearly-identical handler that would be the one to
              // drift. `only` is how the handler tells them apart: the group
              // is worked out by the server, one row names its listing.
              const target = one
                ? { type: group.type, recs: [amountFor], total: 1,
                    only: amountFor.listing_id }
                : group;
              setAmountFor(null);
              action.run({ group: target, cap, sendOffers, finishEverything },
                         value);
            }} />
        )}
      </AnimatePresence>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className="overflow-hidden"
          >
            {/* One row per listing, so a seller who would rather go through
                them one at a time can — which is the whole reason the merged
                group kept its list instead of inheriting the fill's
                button-only header. */}
            <div className="divide-y divide-line border-t border-line">
              {group.recs.map((rec) => (
                <RecRow key={`${rec.listing_id}-${rec.type}`} rec={rec}
                  openListing={openListing} ActIcon={ActionIcon}
                  onAct={action?.perRow && action.amount
                    ? (r) => setAmountFor(r) : undefined} />
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* Everything the suggestions need from the server and the store: the answer,
   and the two bulk runs that work on it. `unreachable` holds the request back
   while the server cannot be asked. */
export function useSuggestions({ unreachable = false } = {}) {
  const { user, listingsState, loadListings, openSettings, ebay,
          loadEbayStatus, tokens, loadTokens } = useApp();
  const { confirm, toast } = useToast();
  const items = listingsState.items;
  // WHAT the store is, not how big it is. This used to re-read the
  // suggestions when the item COUNT changed, and a store that changes without
  // changing size — a live listing sells while a draft is published, an ended
  // one is relisted — kept the to-do list, group counts and all, that was
  // built for the store it used to be. Status is in the key because that is
  // what nearly every suggestion turns on. Same fix, for the same reason, as
  // the metrics fetch in store.jsx.
  const storeShape = useMemo(
    () => items.map((i) => `${i.id}:${i.status}`).join("|"), [items]);
  // The server's whole answer, or null before it has given one. An answer
  // for this very store from the last minute is used as it is: coming back
  // to Home is not a reason to ask again (see `ANSWERS`).
  const [answer, setAnswer] = useState(() => cachedAnswer(user, storeShape));
  // "What to do next" — ranked actions across the user's listings.
  const insights = answer?.recommendations || NO_INSIGHTS;
  // How many listings one run of each group's bulk action reaches, straight
  // from the server that enforces it — the dashboard cannot guess it, and
  // guessing wrong is how the group came to promise 46 and deliver 25.
  const bulkCaps = answer?.bulk_caps || NO_CAPS;
  // How many listings each suggestion group really covers — the count the
  // badge shows. Separate from the rows because it is a different question:
  // the rows are a capped slice per type, and counting them is how "Enrich
  // all" came to fill 25 listings and leave the badge exactly where it was.
  const groupTotals = answer?.group_totals || NO_TOTALS;
  // What one press of "Finish everything" would do, split by what it costs
  // (see main._finish_all_plan). `enrich` is the listings the AI has never
  // read — those are the ones charged for; `accept` have been read already,
  // so all that is left on them is the notes, and saying "these are fine" is
  // free. Quoting the total as though it all costs would price a 308-listing
  // press at four times what it spends.
  const finishPlan = answer?.finish_all || NO_PLAN;
  // Signing out throws the suggestions away — they are one account's to-do
  // list, and eBay actions fire straight off them. That reset used to sit at
  // the top of `refreshInsights`, which made it a setState inside the effect
  // below: a cascading render, and one commit late, so the previous account's
  // suggestions stayed on screen (and stayed clickable) for a frame. React's
  // documented alternative is to adjust state DURING render — same shape as
  // the metrics reset in store.jsx. Only the reset moved; the fetch still
  // lives in the effect, and `refreshInsights` is still the single thing the
  // action handlers call after they change eBay.
  //
  // The condition is "there is nobody to show these to", NOT "the moment the
  // user went away": the effect below cleared on EVERY run while signed out,
  // and an edge-triggered version (compare against the previous `user`) would
  // lose that. The `/api/insights` fetch has no abort — a response sent for
  // the old session can resolve after the logout render and repopulate the
  // list, and past that edge nothing would ever clear it again, leaving one
  // account's listings (with live Send-offers / Enrich buttons) on a
  // signed-out dashboard. Level-triggering costs an identity check and
  // converges: once the answer is gone, the write is skipped.
  if (!user && answer !== null) setAnswer(null);
  // Only the NEWEST answer may land -- the guard the store's listings and
  // metrics loads carry. This re-reads on every change to the store's shape,
  // which a batch or a publish run changes several times in a few seconds,
  // and an earlier, slower answer arriving last put back suggestions built
  // for the store as it was: a group the newer answer had already dropped,
  // back on screen with its bulk button live.
  const insightsRequest = useRef(0);
  // The store the next question is about, for the cache. A ref, because the
  // action handlers below ask again without knowing it.
  const shapeNow = useRef(storeShape);
  useEffect(() => { shapeNow.current = storeShape; }, [storeShape]);
  const refreshInsights = useCallback(() => {
    if (!user) return;
    const seq = ++insightsRequest.current;
    const askedOf = shapeNow.current;
    api("/api/insights")
      .then((r) => {
        if (seq !== insightsRequest.current) return;
        remember(user, askedOf, r);
        setAnswer(r);
      })
      .catch(() => {});
  }, [user]);
  // Re-read whenever the store's shape changes — but not while the store is
  // still arriving (the answer would be for a store that is about to change,
  // and a cold start asked twice), not while the server cannot be reached,
  // and not while what is on screen is the answer this Home opened with for
  // this very store and this session.
  const settled = listingsState.loaded || !listingsState.loading;
  const reusedFor = useRef(answer ? { user, shape: storeShape } : null);
  useEffect(() => {
    if (!settled || unreachable || !user) return;
    const reused = reusedFor.current;
    if (reused && reused.user === user && reused.shape === storeShape) return;
    reusedFor.current = null;
    refreshInsights();
  }, [refreshInsights, storeShape, settled, unreachable, user]);

  // Which group's bulk job is running, or null. The fill and the offers are
  // background JOBS the client polls — minutes of vision passes and eBay
  // calls, far longer than any browser holds a request open — and a spinner
  // with no end in sight is the shape of a hang. `bulkProgress.type` says
  // which group the progress line belongs under.
  const [bulkBusy, setBulkBusy] = useState(null); // group type, or null
  const [bulkProgress, setBulkProgress] = useState(null);

  // "Send offers" reports per listing rather than a bare success, because
  // the group was computed minutes ago and eBay
  // decides per listing whether there is anybody to offer it to. "Sent 9
  // offers · 3 skipped" is the honest answer, and the skips are ordinary —
  // a listing whose watchers have already been offered this week, or one
  // eBay no longer counts as having interested buyers.
  //
  // And ALL of them, for the reason "Enrich all" is: the group button used
  // to send the rows this screen held to a route that offers a capped
  // BULK_OFFER_CAP per press. It sends no ids now and runs as a job over the
  // whole group. A single row (`group.only`) still names its one listing —
  // one eBay call fits in any request, and there is no group to work out.
  const sendOffers = async (group, percent) => {
    setBulkBusy(group.type);
    try {
      let res;
      if (group.only) {
        res = await postJson("/api/ebay/send-offers",
          { percent, listing_ids: [group.only] });
      } else {
        setBulkProgress({ type: group.type, done: 0, total: groupSize(group),
                          deferred: 0, title: "" });
        const start = await postJson("/api/ebay/send-offers-all", { percent });
        const total = start.total || groupSize(group);
        res = await pollJob(start.job_id, {
          onUpdate: (j) => setBulkProgress({
            type: group.type, done: j.current || 0,
            total: j.total_items || total, deferred: 0,
            title: j.current_title || "",
          }),
        });
      }
      // The run's own discount: a press that found one already going is
      // handed that run, which may have been started at a different number.
      const off = res.percent ?? percent;
      const parts = [];
      if (res.changed) parts.push(`Sent ${res.changed} offer${res.changed === 1 ? "" : "s"} at ${off}% off`);
      if (res.skipped) parts.push(`${res.skipped} skipped`);
      if (res.failed) parts.push(`${res.failed} failed`);
      const results = res.results || {};
      const lines = reasonLines(
        [...(results.failed || []), ...(results.skipped || [])]);
      toast([parts.join(" · ") || "No offers to send.", ...lines].join("\n"), {
        kind: res.changed ? "success" : res.failed ? "error" : "info",
        ttl: lines.length ? 12000 : undefined,
      });
      refreshInsights();
      loadListings({ quiet: true });
    } catch (e) {
      toast(`Couldn't send offers: ${e.message}`, { kind: "error" });
    } finally {
      setBulkBusy(null);
      setBulkProgress(null);
    }
  };

  // "Enrich all" — the whole suggestions list, in one press.
  //
  // The seller was looking at "Fill in details · 131" above "Check details ·
  // 203" and said: "I want all of this to be done and submitted to eBay with
  // one click, not individually, and not broken out into multiple steps."
  // Every word of that named something real. There was no button spanning
  // both groups; "Check details" had no bulk verb at all, only 203 rows each
  // opening one listing; and "Enrich all" ran a capped 25 and deferred the
  // rest, so 131 was six presses. "Check details" is now gone entirely and
  // its half runs inside this press (see services/recommender).
  //
  // So this one sends NO ids — and neither, now, does Send offers. Handing
  // the server the group's membership is right when the
  // client is naming a selection and wrong here: the recommendations payload
  // is a capped slice per type, so a client-named set could only reach the
  // rows it happens to have been sent. The server works the set out from the
  // same ranking this screen is rendered from, which is what makes "it clears
  // the list" true rather than approximately true.
  const finishEverything = async () => {
    const plan = finishPlan;
    if (!plan.total) return;
    // Same reason as the fill: these listings are live on eBay, and filling
    // one means revising it there. Asked of the SERVER, not the cached flag,
    // so a seller who pressed early isn't bounced to Settings.
    if (!ebay.connected) {
      const fresh = await loadEbayStatus();
      if (fresh && !fresh.connected) {
        toast("Connect eBay first — these listings are live there, so filling "
          + "them in means updating them on eBay.", { kind: "warning" });
        openSettings("ebay-account");
        return;
      }
    }
    const cost = tokens.enabled && tokens.costs?.specifics && plan.enrich
      ? ` It uses ${tokens.costs.specifics * plan.enrich} AI tokens (${tokens.costs.specifics} per listing); you have ${tokens.total}.`
      : "";
    // Said plainly, because it spends money and changes the live listing.
    // Every listing in the set is one the AI has never read — the leftover
    // notes it retires afterwards are free and ride along unannounced.
    const fills = plan.enrich
      ? `The AI fills in item specifics on ${plan.enrich} listing${plan.enrich === 1 ? "" : "s"} `
        + "and updates them live on eBay. "
      : "";
    if (!(await confirm({
      title: `Finish all ${plan.total} listing${plan.total === 1 ? "" : "s"}?`,
      message: `${fills}Nothing you've written is changed.${cost}`,
      confirmLabel: "Finish them",
    }))) return;
    setBulkBusy(DETAILS);
    setBulkProgress({ type: DETAILS, done: 0, total: plan.total,
                      deferred: 0, title: "" });
    try {
      const start = await postJson("/api/listings/finish-all", {});
      const total = start.total || plan.total;
      const res = await pollJob(start.job_id, {
        onUpdate: (j) => setBulkProgress({
          type: DETAILS, done: j.current || 0,
          total: j.total_items || total, deferred: 0,
          title: j.current_title || "",
        }),
      });
      const parts = [];
      if (res.changed) {
        parts.push(`Filled in ${res.changed} listing${res.changed === 1 ? "" : "s"}`
          + (res.filled ? ` · ${res.filled} detail${res.filled === 1 ? "" : "s"} added` : ""));
      }
      if (res.accepted) parts.push(`${res.accepted} marked as checked`);
      // The honest remainder — and only the part of it that is honestly
      // theirs. A skip is not automatically an errand: a sold listing cannot
      // be revised by anyone, and one whose photos the AI could not read for
      // reasons at our end is not waiting on the seller either. Both used to
      // be counted under "still need you", which turned a finished run into a
      // list of chores that did not exist. The server marks the difference
      // (needs_you on each skip); this only ever shows the ones that do.
      const results = res.results || {};
      const skipped = results.skipped || [];
      const theirs = skipped.filter((r) => r.needs_you !== false);
      const ours = skipped.length - theirs.length;
      if (theirs.length) parts.push(`${theirs.length} still need you`);
      // Named, not hidden: the run did not touch them and the count above no
      // longer says so, so something has to.
      if (ours) parts.push(`${ours} couldn't be filled in`);
      if (res.failed) parts.push(`${res.failed} failed`);
      if (res.stopped) parts.push(res.stopped);
      const lines = reasonLines([...theirs, ...(results.failed || [])]);
      toast([parts.join(" · ") || "Nothing left to do.", ...lines].join("\n"), {
        kind: res.failed ? "error" : "success",
        ttl: lines.length ? 12000 : undefined,
      });
      refreshInsights();
      loadListings({ quiet: true });
      loadTokens();
    } catch (e) {
      toast(`Couldn't finish your list: ${e.message}`, { kind: "error" });
    } finally {
      setBulkBusy(null);
      setBulkProgress(null);
    }
  };

  /* The capped, client-named fill that used to sit on "Fill in details" is
     gone from this screen. It handed the server the ids the recommendations
     payload happened to carry (50 per type at most) and the server filled a
     capped 25 of those, so the button could not finish a list bigger than
     itself — and with BULK_ENRICH_CAP set to 1 in an environment it filled
     exactly one listing per press while reporting "69 more after this run".
     `finishEverything` above is what the group runs now: no ids, no cap, the
     set worked out server-side from the same ranking this screen renders.
     POST /api/listings/enrich is still there for a caller that genuinely
     means "these ids, capped" — nothing in the app does. */

  const groups = useMemo(() => groupSuggestions(insights, groupTotals),
    [insights, groupTotals]);
  return {
    insights, groups, bulkCaps, refreshInsights, sendOffers, finishEverything,
    bulkBusy, bulkProgress,
  };
}

/* Group by type, preserving arrival order: the API sorts by priority desc,
   so groups order by their strongest rec.

   The server's count, straight through. It used to have this browser's
   hidden rows netted off it, which is what a count has to do while
   suggestions can be hidden — and is exactly the arithmetic that made the
   badge hard to trust. Nothing hides now, so the number on screen is the
   server's answer to "how much is left", with nothing done to it here. */
export function groupSuggestions(insights, groupTotals = NO_TOTALS) {
  const groups = [];
  const byType = {};
  for (const rec of insights || []) {
    if (!byType[rec.type]) {
      byType[rec.type] = { type: rec.type, recs: [], total: 0 };
      groups.push(byType[rec.type]);
    }
    byType[rec.type].recs.push(rec);
  }
  for (const group of groups) {
    group.total = Math.max(groupTotals[group.type] || 0, group.recs.length);
  }
  return groups;
}

/** How many listings the suggestions cover between them. */
export const suggestionCount = (groups) =>
  (groups || []).reduce((n, g) => n + groupSize(g), 0);

/* The groups, one row each. No control in a header above them: it used to
   carry the press that finishes the work, which was the right place for it
   while that press spanned two groups nothing else could reach -- and the
   wrong place the moment those two became one row with a button of its own.
   Two buttons doing the same thing, one of them naming a number the group
   under it also named, is how a seller comes to distrust both. */
export function SuggestionGroups({ suggestions, openListing, className }) {
  const { groups, bulkCaps, sendOffers, finishEverything, bulkBusy, bulkProgress }
    = suggestions;
  return (
    <Card className={cn("p-0 divide-y divide-line overflow-hidden", className)}>
      {groups.map((g) => (
        <RecGroup key={g.type} group={g} cap={bulkCaps[g.type]}
          openListing={openListing}
          sendOffers={sendOffers} finishEverything={finishEverything}
          busy={bulkBusy === g.type}
          progress={bulkProgress?.type === g.type ? bulkProgress : null} />
      ))}
    </Card>
  );
}

/** A group's name as its header shows it: "Send offers", "Finish details". */
export const groupLabel = (group) => REC_GROUP_LABEL[group.type] || group.recs[0].label;
