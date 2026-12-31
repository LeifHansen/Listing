import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, CheckCircle2, CircleStop, Combine, PenLine, Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { api, postJson } from "@/lib/api";
import { apiUrl } from "@/lib/platform";
import { useApp } from "@/store";
import { isDraft, isLive } from "@/lib/listingsView";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { AIStatusCard } from "@/components/ui/AIStatus";
import { BrandProgress } from "@/components/ui/Progress";
import { useToast } from "@/components/ui/Toaster";
import { usePublishTargets } from "./publishShared";
import { blockersFor, marketNames } from "./blockers";
import { duplicateSuspects } from "./duplicateSuspects";
import { DraftsStrip } from "./DraftsStrip";
import { AiNotesStep } from "./AiNotesStep";
import { WritingLine } from "./WritingLine";
import { CardBatchReview } from "./CardBatchReview";

/* Bulk mode: one photo dump spanning many items. The server groups the photos,
   identifies each item, and saves each one as a draft as it finishes; this
   component polls the job and is the whole of what comes after the upload.

   ONE screen, from the sorted pile to the published listings. The seller
   checks a line per item, approves them once, and each line turns into its
   draft where it stands, ready to edit and publish: a line being written is a
   WritingLine, and the moment its draft is saved the drafts grid's own card
   takes its place (see `lines` below). It used to be two — the review, then a
   separate screen of drafts, each with its own list of the same items.

   It used to draw its own grid of item cards: its own tile with the title and
   price as text boxes, its own columns, its own Publish/Delete/Merge
   buttons, its own selection. Two grids of the same drafts, and a seller who
   opened one item from a batch and saved it was handed back the OTHER one —
   different cards, different layout, different controls, for the same five
   listings. So the review below is DraftsStrip, scoped to the batch's own
   ids: one grid of draft cards in the app, and the trip through the editor
   comes back to exactly the screen it left.

   What stays here is what belongs to the batch rather than to a draft: the
   progress of the job, the stop switch, and what the run is worth saying
   afterwards — duplicates to look at, how many can't reach eBay yet, what
   went live, and the items the AI could not identify at all (those have no
   draft for the grid to show). */

const PHASE_MESSAGES = {
  uploading: ["Uploading your photo pile…"],
  optimizing: ["Optimizing photos…", "Straightening sideways shots…"],
  grouping: ["Sorting photos into items…", "Matching angles of the same item…"],
  // Only ever on screen for the moment between the seller pressing the button
  // and the next poll bringing back a batch that has moved on — the step
  // itself replaces this card (see `awaiting` below).
  awaiting_notes: ["Starting on your listings…"],
  identifying: ["Identifying items…", "Writing titles & prices…", "Detecting brands…"],
};

// Background removal is a per-upload choice, so the progress text has to be
// one too: this said "removing backgrounds" over every batch, including the
// ones that never asked for it. job.remove_bg is what the batch was actually
// started with (absent on batches started before this shipped — which reads
// as "off", the safe way round: it never claims work that isn't happening).
// job.cutout "device" is a pile whose backgrounds come off on THIS device
// once the server has straightened them -- so the server's pass says it is
// straightening, and the device banner says the rest.
function phaseMessages(phase, removeBg, cutout) {
  if (phase === "optimizing" && removeBg) {
    return ["Optimizing photos…", "Straightening & removing backgrounds…"];
  }
  if (phase === "optimizing" && cutout === "device") {
    return ["Optimizing photos…",
            "Straightening photos — backgrounds come off on this device next…"];
  }
  return PHASE_MESSAGES[phase] || ["Working…"];
}

/* An item the batch could not turn into a draft.
 *
 * There is no listing behind it: nothing to publish, nothing to open, and no
 * row in the store for the drafts grid to show — so it needs a card of its
 * own. It stands where the item's line stood, among the drafts, so a batch
 * still reads as one list: what the AI wrote, and what it could not.
 */
function LostItemCard({ item, onDismiss, dismissing }) {
  const thumb = item.thumb ? apiUrl(`${item.thumb}?v=1`) : null;
  return (
    <Card className="py-4 border-warning/50 bg-warning-soft">
      <div className="flex items-start gap-3">
        {thumb && (
          <img
            src={thumb}
            alt=""
            loading="lazy"
            className="size-12 shrink-0 rounded-[10px] object-cover border border-line"
            onError={(e) => { e.currentTarget.style.display = "none"; }}
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-[13px] font-bold text-ink">
            <AlertTriangle size={14} className="shrink-0 text-warning" aria-hidden />
            <span className="min-w-0 truncate">
              {item.title || "Couldn't identify this item"}
            </span>
          </p>
          <p className="mt-1 text-[13px] text-ink-secondary">
            {item.error || "Couldn't identify this item."}
          </p>
        </div>
        {/* The way off the screen for something that produced nothing. Not a
            draft, so this is a dismissal: it takes the row with it where one
            exists, and simply clears the card where it never did. */}
        <Button variant="ghost" size="sm" onClick={onDismiss} loading={dismissing}
          aria-label="Dismiss this item" title="Take this off the batch"
          className="shrink-0 text-ink-faint hover:text-error">
          <Trash2 aria-hidden />
        </Button>
      </div>
    </Card>
  );
}


// How long this screen keeps polling a batch it cannot reach before it gives
// up watching. Long enough to ride out a deploy: the app runs on ONE machine,
// a deploy replaces it, and the new one answers about a minute later with the
// batch picked back up where it stopped (main._resume_interrupted_batches).
// Six polls at three seconds gave up inside that window every time, and the
// seller was told the connection was lost while the batch went on without
// them.
const RESTART_GRACE_MS = 4 * 60 * 1000;

export function BulkQueue({ jobId, onExit, onSettled }) {
  const { openListing, loadListings, listingsState, etsyOptions } = useApp();
  const { toast } = useToast();

  // Which marketplaces a publish from this screen would go to — read only to
  // judge what they would refuse in the "can't reach … yet" count below.
  // The chips that CHANGE it live in the drafts grid's header, where the
  // publish buttons are (see publishShared, DraftsStrip).
  const { effectiveTargets } = usePublishTargets();
  const [job, setJob] = useState(null);
  const [items, setItems] = useState([]);
  // Items the AI could not identify: which are being dismissed, and which
  // the seller has dismissed.
  const [dismissing, setDismissing] = useState({});
  const [dismissed, setDismissed] = useState({});
  // Watching was given up on (job gone, or too many failed polls). Without it
  // the pre-first-poll "Uploading…" state below would spin forever.
  const [unwatched, setUnwatched] = useState(false);
  // "Stop batch" has been sent and accepted. Latched so the button can't be
  // hit twice in the up-to-1.5s before the next poll brings back the finished
  // job — and so it can say "Stopping…" instead of looking ignored.
  const [stopping, setStopping] = useState(false);
  // The guidance step's answer has been sent. Latched for the same reason as
  // `stopping`: the phase this screen reads still says "waiting on you" until
  // the next poll lands, and leaving the question up for that second and a
  // half invites a second answer over the batch that is already drafting.
  const [notesBusy, setNotesBusy] = useState(false);
  // What the seller has typed at that step, keyed by item (its `key`, which
  // outlives the renumbering a removed item causes — see AiNotesStep). Held HERE
  // rather than inside the step, which the progress card replaces the moment
  // the answer is sent — see AiNotesStep: a failed submit has to come back to
  // forty boxes still full of what they wrote, not to forty empty ones.
  const [itemNotes, setItemNotes] = useState({});
  // The prices typed on the review step's lines, held here for the same
  // reason. Scoped to the job they were typed on: a price belongs to one
  // question, and must never show up on the next upload's line.
  const [itemPrices, setItemPrices] = useState({ jobId: null, map: {} });
  // The lines as they were approved, until the job's own list of them
  // (`drafting_items`) arrives with the next poll — so they stay put on the
  // tap instead of blinking out for a second.
  const [approved, setApproved] = useState({ jobId: null, rows: [] });
  const stopped = useRef(false);
  const fails = useRef(0);
  // When the polls started failing. A deploy restarts the only server and
  // takes it away for a minute or two while the new one warms up; a batch
  // that was running is picked straight back up by the next boot, so the
  // watch has to outlast that window rather than a fixed count of polls.
  const failingSince = useRef(0);
  const notFound = useRef(0);
  // How many items the batch had drafted the last time the store was
  // refreshed. The cards below render the SAVED drafts, so a newly drafted
  // item only appears once the listings are re-read — and re-reading them on
  // every poll would be a request every 1.5 seconds for a batch that is
  // still working on the same photo.
  const refreshedAt = useRef(0);

  // Poll the job until done; items render as they arrive. Resilient to transient
  // poll failures — a busy server (heavy batch) can blip a request even though
  // the job is still running, so we retry instead of abandoning the batch.
  useEffect(() => {
    // No job id yet — the batch is still uploading from the store, and the
    // screen shows the upload phase until the id lands.
    if (!jobId) return;
    stopped.current = false;
    fails.current = 0;
    failingSince.current = 0;
    notFound.current = 0;
    refreshedAt.current = 0;
    // Resets "we stopped watching" for the NEW job. It cannot cascade — the
    // effect keys on jobId and this writes neither jobId nor anything jobId
    // is derived from — and it has to happen here rather than during render,
    // because what it is synchronizing with is the poll loop started below,
    // not anything React can see.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUnwatched(false);
    let timer;
    // A poll is out. Coming back to the tab fires visibilitychange AND focus,
    // and a second poll started while the first was out scheduled a next
    // poll of its own -- one more loop, for good, on every return.
    let polling = false;
    const poll = async () => {
      polling = true;
      try {
        const j = await api(`/api/bulk/status/${jobId}`);
        if (stopped.current) return;
        fails.current = 0;
        failingSince.current = 0;
        notFound.current = 0;
        // A finished batch is shown finished with its last drafts on screen,
        // not a moment before them.
        if (!j.done) setJob(j);
        // A newly drafted item is a new saved draft, and the cards below read
        // the SAVED drafts — so the store is re-read first and the line is
        // handed over second, or it would leave a hole for as long as that
        // takes. Only when the count has actually moved, and once at the end.
        const landed = (j.items || []).length > refreshedAt.current;
        if (j.done || landed) {
          refreshedAt.current = (j.items || []).length;
          await loadListings({ quiet: true });
          if (stopped.current) return;
        }
        // The batch's own list of what it drafted: which sessions, which line
        // each one was, and the ones it could not identify. The listing
        // BODIES are not read from here — the cards read the saved drafts, so
        // an edit made in the editor (or a category picked on another screen)
        // is on the card rather than behind the copy this job handed back.
        if (j.items?.length) setItems(j.items);
        if (!j.done) {
          timer = setTimeout(poll, 1500);
        } else {
          stopped.current = true;  // nothing left to watch — don't re-poll on focus
          setJob(j);
          // Stop persisting (a reload shouldn't restore a done batch), and say
          // which sessions it drafted so the shell's banner can retire itself
          // once they are all listed.
          onSettled?.((j.items || []).map((it) => it.session_id));
        }
      } catch (e) {
        if (stopped.current) return;
        fails.current += 1;
        if (!failingSince.current) failingSince.current = Date.now();
        // A 404 means the server has no record of this job at all. Confirm it
        // with a second poll before believing it: a status check can 404 on a
        // blip (an auth hiccup mid-batch does it) while the batch itself is
        // still running, and declaring it dead is not something we can undo.
        // `e.status`, not the message: api() carries the server's sentence
        // there, never the number.
        const gone = e.status === 404;
        notFound.current = gone ? notFound.current + 1 : 0;
        if (gone && notFound.current < 2) {
          timer = setTimeout(poll, 3000);
        } else if (gone) {
          // Terminal. Stop polling for good — including the visibility/focus
          // handler below, which otherwise re-ran this on every tab switch —
          // and mark the batch finished so the queue shows what happened.
          // Without this the progress bar sat spinning on the photo the batch
          // died at, with no result, no error, and no way out of the screen.
          stopped.current = true;
          onSettled?.();
          setUnwatched(true);
          loadListings({ quiet: true });  // whatever it did finish is in Drafts
          // A finished job, so the queue renders the outcome card with this
          // reason and a way off the screen. Clearing `busy` alone (unwatched)
          // stops the spinner but leaves nothing behind it: no explanation,
          // and no exit at all for a batch that died before drafting anything.
          setJob((j) => ({
            ...(j || {}),
            done: true,
            error: "This batch stopped early — the server restarted while it "
              + "was working, and no record of it survived. Anything it "
              + "finished is saved in Drafts; the rest need another run.",
          }));
          toast("This batch was interrupted (the server restarted). Any items it finished are saved in Drafts.",
            { kind: "warning" });
        } else if (Date.now() - failingSince.current < RESTART_GRACE_MS) {
          // Transient, or the server is restarting under a deploy. Either
          // way the batch is most likely still running (or about to be
          // picked back up), so keep asking rather than walking away.
          timer = setTimeout(poll, 3000);
        } else {
          setUnwatched(true);
          // Give up watching but KEEP it persisted — the batch may still be
          // finishing server-side, so the banner lets the user reopen and resume.
          toast("Lost the connection while watching this batch — it may still be finishing. Reopen the Sell tab to check, and see Drafts for completed items.",
            { kind: "warning" });
        }
      } finally {
        polling = false;
      }
    };
    poll();
    // Browsers throttle timers hard in a hidden tab (down to about once a
    // minute, and frozen entirely after a while), so a batch watched from a
    // background tab looks stuck until a manual refresh. Poll immediately
    // whenever the tab comes back to the foreground.
    const onVisible = () => {
      if (document.visibilityState !== "visible" || stopped.current || polling) return;
      clearTimeout(timer);
      fails.current = 0;
      failingSince.current = 0;
      poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      stopped.current = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [jobId, loadListings, toast, onSettled]);

  // Stop the batch. Nothing is deleted and nothing is lost: every item the
  // batch has already drafted was saved as it finished and stays in Drafts, so
  // this doesn't stop to ask — a seller who wants out of a batch that isn't
  // moving should be out of it on the first tap. The server settles the job
  // immediately and the worker stands down at its next item, so the screen
  // lets go even when the batch itself is wedged somewhere it can't answer
  // from, which is the case this exists for.
  const stopBatch = useCallback(async () => {
    setStopping(true);
    try {
      await postJson(`/api/bulk/cancel/${jobId}`, {});
      toast("Stopping the batch — anything it already drafted is saved in Drafts.",
            { kind: "info" });
    } catch (e) {
      // Still running, so the button goes back rather than leaving the seller
      // looking at a "Stopping…" that never happened.
      setStopping(false);
      toast(`Couldn't stop the batch: ${e.message}`, { kind: "error" });
    }
  }, [jobId, toast]);

  // Answer the guidance step, and let the batch draft.
  //
  // Leaving every box blank is a legitimate answer and lands on exactly the
  // drafts a batch without the step would have produced, so there is nothing
  // to validate here. A failure leaves the question up: the batch is still
  // paused server-side and its photos are still on the volume, so pressing
  // again is the whole recovery.
  const submitNotes = useCallback(async (notes, prices, rows) => {
    setNotesBusy(true);
    setApproved({ jobId, rows: rows || [] });
    try {
      await postJson(`/api/bulk/notes/${jobId}`, { notes, prices: prices || {} });
    } catch (e) {
      setNotesBusy(false);
      toast(`Couldn't start the listings: ${e.message}`, { kind: "error" });
    }
  }, [jobId, toast]);

  // Drop one photo from one item, while the batch is still asking about it.
  // Nothing has been drafted or charged for at this point, so the photo just
  // isn't in the item the drafting run copies out of the pile.
  //
  // It THROWS on failure, which is the contract AiNotesStep's queue reads to
  // put the thumb back: a photo still in the batch has to be back on screen,
  // or the seller presses on believing it is out of that item.
  const deletePhoto = useCallback(async (gi, photo) => {
    try {
      return await postJson(`/api/bulk/notes/${jobId}/delete-photo`, { gi, photo });
    } catch (e) {
      toast(`Couldn't remove that photo: ${e.message}`, { kind: "error" });
      throw e;
    }
  }, [jobId, toast]);

  // "Submit Changes" on one card: Google is asked about that item again
  // with what the seller typed, and the new answer arrives on the next polls.
  // Throws like the others, which keeps the card's button for another try.
  const askGoogle = useCallback(async (gi, photo, notes) => {
    try {
      return await postJson(`/api/bulk/notes/${jobId}/google`, { gi, photo, notes });
    } catch (e) {
      toast(`Couldn't look it up again: ${e.message}`, { kind: "error" });
      throw e;
    }
  }, [jobId, toast]);

  // Take a whole item out of the batch at the same moment, for the same
  // price: nothing. `photo` is one of its own, which is how the server knows
  // the slot still holds the item the seller tapped. Throws like the above,
  // which is what puts the card back.
  const deleteItem = useCallback(async (gi, photo) => {
    try {
      return await postJson(`/api/bulk/notes/${jobId}/delete-item`, { gi, photo });
    } catch (e) {
      toast(`Couldn't remove that item: ${e.message}`, { kind: "error" });
      throw e;
    }
  }, [jobId, toast]);

  // Fold items the grouping split apart back into one, at the same moment
  // and for the same price. Each of `items` is {gi, photo} — a slot and one
  // of its own photos, the same proof the item delete sends — so a merge
  // aimed at slots a removal has renumbered is refused rather than folding
  // together the wrong ones. Throws like the above, which leaves the cards
  // ticked for another try.
  const mergeItems = useCallback(async (items) => {
    try {
      return await postJson(`/api/bulk/notes/${jobId}/merge-items`, { items });
    } catch (e) {
      toast(`Couldn't merge those items: ${e.message}`, { kind: "error" });
      throw e;
    }
  }, [jobId, toast]);

  // Take an item the AI could not identify off the batch.
  //
  // Best-effort server-side: a failed identify usually produced no record at
  // all, so a 404 is the expected answer here and clearing the card is the
  // whole job. (Drafts are deleted from their own card in the grid below,
  // with the confirm and the undo-less warning that deleting a real listing
  // deserves — this is not that.)
  const dismissOne = async (it) => {
    setDismissing((d) => ({ ...d, [it.session_id]: true }));
    try {
      await api(`/api/listings/${it.session_id}`, { method: "DELETE" });
    } catch (e) {
      if (e.status !== 404) {
        toast(`Couldn't dismiss that: ${e.message}`, { kind: "error" });
        setDismissing((d) => ({ ...d, [it.session_id]: false }));
        return;
      }
    }
    // Held in state rather than by filtering `items`: a batch that is still
    // running would otherwise bring the card back on its next poll.
    setDismissed((d) => ({ ...d, [it.session_id]: true }));
    setDismissing((d) => ({ ...d, [it.session_id]: false }));
    loadListings({ quiet: true });
  };

  // Stopped at the guidance step: the photos are optimized and split, nothing
  // has been drafted or charged for a draft, and the batch is waiting on the
  // seller rather than on the machine. It takes the progress card's place —
  // a bar that claims to be working while it waits for a person is a bar
  // that will sit there until the tab is closed.
  const awaiting = !notesBusy && !job?.done
    && job?.phase === "awaiting_notes" && !!(job?.pending_items || []).length;
  // Busy from the very first frame: the batch screen goes up on the click, so
  // it opens on "Uploading your photo pile…" while the photos are still going
  // out — before there is a job id, let alone a status to poll.
  const busy = !unwatched && (!job || !job.done) && !awaiting;
  const phase = job?.phase || "uploading";
  // Phase-weighted % for the progress bar shown while the job runs; the
  // lines below it turn into drafts one by one.
  const pct = Math.round((() => {
    const frac = (cur, tot) => (tot ? Math.min(1, (cur || 0) / tot) : 0);
    // Nothing has happened before the server has the pile. A bar that opens
    // on 3% claims progress that was never made, and the seller noticed.
    if (!job) return 0;
    if (job.done) return 100;
    if (phase === "uploading") return 5;
    if (phase === "optimizing") return 10 + 35 * frac(job.current, job.total_photos);
    // The photo work is done and the drafting has not started: the same place
    // in the bar either way, whether the batch is splitting the pile or
    // waiting for the seller to say what it split it into.
    if (phase === "grouping" || phase === "awaiting_notes") return 50;
    if (phase === "identifying") return 55 + 44 * frac(job.current, job.total_items);
    return 95;
  })());
  // The batch, as the store has it. `items` says WHICH sessions this run
  // touched and in what order; every fact about a listing — its title, its
  // price, whether it is still a draft — is read off the saved row, which is
  // what the grid below renders and what the seller's last save wrote. Two
  // sources for that used to disagree the moment anything was edited
  // anywhere else, and the batch screen was always the stale one.
  //
  // Memoized because it is handed to DraftsStrip as `only`, where it is a
  // dependency of that grid's own filter-and-sort memo. A fresh array here on
  // every render is a new identity there, which would miss that memo every
  // time and leave it re-filtering the whole store on each background poll —
  // the exact cost the memo was added to remove.
  const batchIds = useMemo(() => items.map((it) => it.session_id), [items]);
  const rows = new Map(
    (listingsState.items || []).map((it) => [String(it.id), it]));
  const batchRows = batchIds
    .map((id) => rows.get(String(id)))
    .filter(Boolean);
  const drafts = batchRows.filter(isDraft);
  // What went live and cleared out of the batch. Read from the store rather
  // than from a publish this screen happened to watch, so it still says so
  // after a reload — and so it counts the ones published from the grid below,
  // one card at a time, which is where publishing now happens.
  const published = batchRows.filter(isLive);
  // What the run actually wrote, for its verdict: an item the AI could not
  // identify is on screen saying so, and is not a listing.
  const written = items.filter((it) => it.status !== "error").length;

  // The batch, line by line, in the order the seller shot it: each approved
  // line until its draft lands, then that draft — found by the group it was
  // written from (`gi`), since the items land in whatever order they finish.
  // (An item from before the server sent one was in its place in the list.)
  // An item the AI could not do has no draft for the grid to show and gets a
  // card of its own; one that ran out of tokens has both.
  const landed = items.map((it, i) => ({ gi: it.gi ?? i, it }));
  const drafted = new Set(landed.map((l) => l.gi));
  const drafting = !busy ? []
    : job?.drafting_items?.length ? job.drafting_items
      : approved.jobId === jobId ? approved.rows : [];
  const lines = [
    ...landed.map(({ gi, it }) => ({ gi, slots: [
      { id: it.session_id },
      ...(it.status === "error" && !dismissed[it.session_id] ? [{
        key: `lost:${it.session_id}`,
        node: (
          <LostItemCard item={it} onDismiss={() => dismissOne(it)}
            dismissing={!!dismissing[it.session_id]} />
        ),
      }] : []),
    ] })),
    ...drafting.filter((row) => !drafted.has(row.gi)).map((row) => ({
      gi: row.gi,
      slots: [{
        key: `writing:${row.gi}`,
        writing: true,
        node: (
          <WritingLine row={row}
            entry={(job?.google || {})[String(row.key ?? row.gi)]} />
        ),
      }],
    })),
  ].sort((a, b) => a.gi - b.gi).flatMap((line) => line.slots);
  // `it.listing || {}` like every other call site: a row can be sitting on no
  // listing at all (a draft that did not survive a restart), and this one
  // runs in the SCREEN's render, not a card's — so a throw here takes the
  // whole batch down rather than one card.
  //
  // The same question each card below asks (DraftsStrip's blockersFor, with
  // Etsy's rules when Etsy is a target), so the count cannot disagree with
  // the cards it is counting.
  const etsySettings = etsyOptions && !etsyOptions.error ? etsyOptions : null;
  const blocked = drafts.filter(
    (it) => blockersFor(it.listing || {}, effectiveTargets, { etsySettings }).length > 0);
  // Memoized: this screen re-renders on every status poll and on every
  // listings refresh, and the pairwise scan is quadratic in the size of the
  // batch. Keyed on everything the scan reads — ids, titles, and the brand
  // and specifics it weighs against them — so a poll that changed nothing
  // re-uses the last answer, while a brand corrected on a card re-runs it.
  const dupeKey = drafts
    .map((d) => [
      d.id,
      d.listing?.title || d.title || "",
      d.listing?.brand || "",
      (d.listing?.item_specifics || [])
        .map((s) => `${s.name}=${s.value}`).join(","),
    ].join(":"))
    .join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const dupes = useMemo(() => duplicateSuspects(drafts), [dupeKey]);
  const progressDetail = phase === "identifying" && job?.total_items
    ? ` (${job.current}/${job.total_items})`
    : phase === "optimizing" && job?.total_photos
      ? ` (${Math.min(job.current || 0, job.total_photos)}/${job.total_photos} photos)`
      : phase === "grouping" && job?.total_photos
        ? ` (${job.total_photos} photos)` : "";

  return (
    <div className="flex flex-col gap-4">
      {awaiting && (
        <>
          <AiNotesStep
            items={job.pending_items}
            values={itemNotes}
            onChange={(key, text) => setItemNotes((cur) => ({ ...cur, [key]: text }))}
            onSubmit={submitNotes}
            onDeletePhoto={deletePhoto}
            onDeleteItem={deleteItem}
            onMergeItems={mergeItems}
            google={job.google}
            googleEnabled={!!job.google_enabled}
            onAskGoogle={askGoogle}
            prices={itemPrices.jobId === jobId ? itemPrices.map : {}}
            onPriceChange={(key, text) => setItemPrices((cur) => {
              const map = { ...(cur.jobId === jobId ? cur.map : {}) };
              if (text === undefined) delete map[key];
              else map[key] = text;
              return { jobId, map };
            })}
          />
          {/* Still the way off a batch the seller has changed their mind
              about. Nothing has been drafted at this point, so stopping here
              costs them nothing at all. */}
          <div className="flex justify-end">
            <Button
              variant="ghost" size="sm" onClick={stopBatch} disabled={stopping}
              title="Drop this batch. Nothing has been drafted yet, so nothing is charged."
            >
              <CircleStop aria-hidden /> {stopping ? "Stopping…" : "Stop batch"}
            </Button>
          </div>
        </>
      )}
      {busy && (
        <div className="flex flex-col gap-3">
          <AIStatusCard messages={[
            // A batch the server picked back up after a restart keeps the same
            // job id, so this view just carries on polling. Say so, or the
            // count appearing to jump reads as a glitch.
            ...(job?.resumed ? ["Picking your batch back up where it stopped…"] : []),
            ...phaseMessages(phase, job?.remove_bg, job?.cutout).map((m) => m + progressDetail),
          ]} />
          <BrandProgress className="px-1" value={pct} />
          {/* Only once the server has the batch: before the job id lands there
              is nothing to stop yet, and the photos are still on their way. */}
          {jobId && (
            <div className="flex justify-end">
              <Button
                variant="ghost" size="sm" onClick={stopBatch} disabled={stopping}
                title="Stop this batch. Items already drafted stay in Drafts; the rest won't run."
              >
                <CircleStop aria-hidden /> {stopping ? "Stopping…" : "Stop batch"}
              </Button>
            </div>
          )}
        </div>
      )}
      {job?.done && (
        <Card className={cn("py-4", job.error ? "border-warning/40" : "border-success/30")}>
          <div className="flex flex-wrap items-center gap-3">
            {/* min-w rather than min-w-0: with a button beside it the verdict
                was squeezed to three wrapped words on a phone. It keeps a
                readable line and the button drops below it. */}
            <p className="text-sm font-semibold text-ink flex items-center gap-2 flex-1 min-w-[13rem]">
              {job.error
                ? <><AlertTriangle size={17} className="text-warning" aria-hidden /> {job.error}</>
                : job.cancelled
                ? <>
                    <CircleStop size={17} className="text-ink-secondary shrink-0" aria-hidden />
                    <span title="The rest of the batch never ran, so it wasn't charged for.">
                      Batch stopped{items.length
                        ? ` — ${items.length} item${items.length === 1 ? "" : "s"} saved in Drafts`
                        : " before drafting anything"}
                    </span>
                  </>
                : written > 0
                ? <>
                    <CheckCircle2 size={17} className="text-success shrink-0" aria-hidden />
                    <span title="Edit and publish them here, or come back to them in Drafts anytime.">
                      {written} listing{written === 1 ? "" : "s"} written and saved in Drafts
                    </span>
                  </>
                : <>
                    <AlertTriangle size={17} className="text-warning shrink-0" aria-hidden />
                    <span>No listings were written from this batch</span>
                  </>}
            </p>
            <div className="flex flex-wrap items-center gap-2.5 ml-auto">
              {/* Off this screen. Here rather than in a toolbar of its own,
                  so a batch that drafted nothing (a run that failed before it
                  identified anything) still has a way out. */}
              <Button variant="secondary" onClick={onExit}>
                <PenLine aria-hidden /> Start another batch
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* Background removal was asked for but couldn't run: the photos were
          deliberately kept unchanged, so say why instead of leaving the user
          to conclude the feature is broken. */}
      {job?.done && job.bg_error && (
        <Card className="py-3.5 border-warning/40 bg-warning-soft">
          <p className="text-sm text-ink flex items-start gap-2">
            <AlertTriangle size={17} className="text-warning shrink-0 mt-0.5" aria-hidden />
            <span title="The photos were saved unchanged.">
              <strong>Backgrounds weren't removed</strong> on {job.bg_failed || "some"}{" "}
              photo{job.bg_failed === 1 ? "" : "s"} —{" "}
              {String(job.bg_error).trim().replace(/[.!?]*$/, "")}.
            </span>
          </p>
        </Card>
      )}

      {job?.done && (() => {
        if (!dupes.length) return null;
        const [a, b] = dupes[0];
        return (
          <Card className="py-3.5 border-warning/40 bg-warning-soft">
            <p className="text-sm text-ink flex items-start gap-2">
              <Combine size={17} className="text-warning shrink-0 mt-0.5" aria-hidden />
              <span title="If they're the same item, tick both and press Merge — nothing changes until you've picked which one to keep.">
                <strong>Possible duplicate{dupes.length > 1 ? "s" : ""}:</strong>{" "}
                "{(a.listing?.title || a.title || "").slice(0, 40)}…" &amp;{" "}
                "{(b.listing?.title || b.title || "").slice(0, 40)}…"
                {dupes.length > 1 ? ` (+${dupes.length - 1} more)` : ""}
              </span>
            </p>
          </Card>
        );
      })()}

      {job?.done && blocked.length > 0 && (
        <Card className="py-3.5 border-warning/40 bg-warning-soft">
          <p className="text-sm text-ink flex items-start gap-2">
            <AlertTriangle size={17} className="text-warning shrink-0 mt-0.5" aria-hidden />
            {/* Each card names its OWN blocking fields — this banner only
                says how many are affected, so it can't contradict them. */}
            <span title="Each blocked card lists the fields eBay is refusing it over. Category, format and shipping are on the card itself; the rest are one tap away in Edit.">
              <strong>
                {blocked.length} of {drafts.length} draft{drafts.length === 1 ? "" : "s"}{" "}
                can&apos;t reach {marketNames(effectiveTargets)} yet
              </strong>
            </span>
          </p>
        </Card>
      )}

      {/* The receipt. A card leaves the grid the moment its listing goes
          live, so the count of what went collects here. Just the count:
          the eBay item ids are on each listing under Active, and a dozen of
          them strung out here buried the one thing worth reading. */}
      {published.length > 0 && (
        <Card className="py-3.5 border-success/30">
          <p className="text-sm text-ink flex items-center gap-2"
            title="Live on eBay — find them under Active in your listings.">
            <CheckCircle2 size={17} className="text-success shrink-0" aria-hidden />
            <strong>{published.length} listing{published.length === 1 ? "" : "s"} published live</strong>
          </p>
        </Card>
      )}

      {/* The batch's trading cards, when it has any: confirm the ones that
          are right in one go, list true copies as one listing with a
          quantity, and catch the slab that was scanned twice. Nothing at all
          for a batch without cards. */}
      {job?.done && (
        <CardBatchReview drafts={drafts} onOpen={(id) => openListing(id)}
          onChanged={() => loadListings({ quiet: true })} />
      )}

      {/* The batch's lines, turning into drafts. The same component the Sell
          screen's Drafts renders — the same cards, with the same Publish /
          Edit / Delete and the same select, merge and delete — scoped to
          this batch and in its own order, so there is one kind of draft card
          in the app, and coming back from the editor lands on the screen the
          seller left. */}
      <DraftsStrip only={batchIds} lines={lines} />
    </div>
  );
}
