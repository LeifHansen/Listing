import { Fragment, useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  AlertTriangle, Check, ChevronDown, Combine, Loader2, MessageSquareText,
  RotateCcw, Search, Split, Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { apiUrl } from "@/lib/platform";
import { useActionBar } from "@/lib/viewport";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Textarea } from "@/components/ui/fields";
import { useToast } from "@/components/ui/Toaster";
import { dollars, googlePrice, IF_NEW, NO_PRICE, parseTypedPrice } from "./review/prices";
import { PhotoRow } from "./review/PhotoRow";
import { PriceBox } from "./review/PriceBox";
import { Mark, nameMark } from "./review/marks";
import { UNDO_MS, useDeferredRemovals } from "./review/useRemovals";
import { useBigText } from "./review/useBigText";

// The prices moved to review/prices.js; their callers and tests import them
// from here, as before.
export { googlePrice, parseTypedPrice };

/* The guidance step: the last moment before the AI starts guessing.
 *
 * By the time this is on screen the photos are optimized and — in a batch —
 * already sorted into items, and nothing has been drafted. Everything the
 * draft is about to get wrong (the brand on a worn-off label, which of two
 * near-identical polos is the large, the mark on the left cuff, what it
 * actually IS) is known to the person holding the thing. Asking here costs
 * one line of typing; the alternative is correcting it afterwards, field by
 * field, across every draft in the pile.
 *
 * Every box is optional, and submitting with all of them blank produces
 * exactly the drafts a run without this step would have. That is deliberate:
 * this is a question, not a gate, so there is one button and no way to get
 * stuck behind it.
 *
 * Presentational on purpose — it takes the paused job's `pending_items`
 * straight off the status and hands back what was typed. Both flows use it:
 * the uploader (one item, one session) and the batch screen (one per group).
 *
 * And CONTROLLED, which is the one thing about it that is not obvious. What
 * the seller types has to live in the caller, because this component is
 * replaced by the progress card the moment the answer is sent — so state held
 * in here would be destroyed by exactly the failure it needs to survive. A
 * 503 on the submit has to come back to forty boxes still full of the
 * sentences the seller wrote, or the retry costs them the whole pile again.
 *
 * Deleted photos are the one thing held HERE, and for the opposite reason:
 * the server is their record, not this component. The moment the request
 * lands the photo is off the item for good, and every later read of the job
 * — the next poll, a reload, coming back tomorrow — already says so. What the
 * local set buys is the two seconds before that: the thumb goes at the tap,
 * and a batch screen polling every 1.5s cannot put it back on screen with a
 * status that was already in flight when the seller pressed it.
 *
 * Merging is the exception to "at the tap", on purpose. Folding two items
 * together is a new item — its photos, its name, its slot — that only the
 * server can say, and guessing at it here would mean undoing a guess. So the
 * cards stay as they are, ticked, until the answer lands, and what the seller
 * typed under each of them is carried into the one they became.
 *
 * The single-item question has the opposite escape, `onSplit`: the uploader's
 * bulk toggle left off puts two items' photos under ONE card here, and this
 * is the last moment that costs nothing to fix — the pile is sorted the way a
 * batch would have sorted it, and the question comes back per item. The line
 * typed under the one card goes with the request, as the seller's inventory
 * of the pile, which is the hint the sort reads first.
 */

/* THE REVIEW. Each item is one line: what Google image search says it is
 * (`google`, one answer per item off the paused job's status, arriving as each
 * search lands), a line about it, and ONE price — the top of what Google says
 * used ones sell for (`googlePrice`) — which the seller can change right there.
 * There is no box and no per-item approval: a line that is wrong gets RETRY,
 * which opens a dialog for the seller to say what it is; their words go back
 * to Google with the photo, the line shows the new answer, and the same words
 * go to the AI that writes the listing. When every line looks right, one
 * button at the bottom — APPROVE AND CONTINUE — writes them all.
 *
 * The draft is written about the item Google named, and priced at no less
 * than the price on its line — or at exactly the price the seller typed there
 * (see main._price_draft).
 *
 * Without Google on the server (`googleEnabled`) there is no answer to show
 * and nothing to retry, so the same button reads Add notes: the dialog keeps
 * what the seller types for the AI.
 */

// Mirrors listing_prompt.ITEM_NOTES_MAX_CHARS. Enforced here as well as on
// the server so the box stops taking characters it is about to drop, rather
// than silently truncating a line the seller watched themselves type.
const MAX_ITEM_NOTES_CHARS = 600;

// Where a source link points, for its label when Google gave no name.
function hostOf(link) {
  try { return new URL(link).hostname.replace(/^www\./, ""); } catch { return ""; }
}

// What Google said about one item: the name and the price up front, and the
// answer in Google's own words with the pages it read one tap away under
// "Details". The name and the price are what the seller checks; the paragraph
// behind them is there for the one that looks wrong.
//
// `compact` is a line's opened details, whose line already carries the name,
// the price and a line of Google's answer: the panel there is the way to the
// rest of it, and nothing more until the seller asks.
export function GooglePanel({ entry, compact = false }) {
  const [open, setOpen] = useState(false);
  const status = entry?.status || "pending";
  if (status === "pending") {
    return (
      <div role="status"
        className="flex items-center gap-2.5 rounded-[12px] border border-line
          bg-bg-sunken px-3.5 py-3 text-13 text-ink-secondary">
        <Loader2 size={15} className="animate-spin text-blue-ink shrink-0" aria-hidden />
        {entry?.hint ? "Looking it up again…" : "Looking up what this is…"}
      </div>
    );
  }
  if (status !== "done") {
    return (
      <div className="flex flex-col gap-2 rounded-[12px] border border-warning/40
        bg-warning-soft px-3.5 py-3 text-13 text-ink">
        <p className="flex items-start gap-2">
          <AlertTriangle size={15} className="text-warning-ink shrink-0 mt-0.5" aria-hidden />
          <span>
            {entry?.reason || "We couldn't identify this."} You can still
            continue, or press <strong>Retry</strong>.
          </span>
        </p>
      </div>
    );
  }
  const priced = googlePrice(entry);
  const summary = (entry.summary || "").trim();
  const sources = (entry.sources || []).filter((s) => /^https?:\/\//.test(s?.link || ""));
  const noPrice = !priced && (
    <p className="text-13 text-ink-secondary">{NO_PRICE}</p>
  );
  const ifNew = priced?.ifNew && (
    <p className="text-13 text-ink-secondary">{IF_NEW}</p>
  );
  const toggle = (summary || sources.length > 0) && (
    <button type="button" onClick={() => setOpen((v) => !v)}
      aria-expanded={open}
      className="self-start inline-flex items-center gap-1 text-13
        font-semibold text-blue-ink cursor-pointer hover:underline
        touch:min-h-12 touch:pr-3">
      {open ? "Hide details" : compact ? "What we found" : "Details"}
      <ChevronDown size={13} aria-hidden
        className={cn("transition-transform duration-150", open && "rotate-180")} />
    </button>
  );
  if (compact && !open) {
    if (!toggle && !noPrice && !ifNew) return null;
    return <div className="flex flex-col gap-1.5">{noPrice}{ifNew}{toggle}</div>;
  }
  return (
    <section aria-label="What we found"
      className="flex flex-col gap-2 rounded-[12px] border border-blue/25
        bg-blue-soft/60 px-3.5 py-3">
      <p className="flex items-center gap-1.5 text-11 font-bold uppercase
        tracking-wide text-blue-ink">
        <Search size={12} aria-hidden /> What we found
      </p>
      {!compact && entry.identified && (
        <p className="text-15 font-bold text-ink leading-snug">{entry.identified}</p>
      )}
      {priced && !compact && (
        <p className="text-13 text-ink-secondary">
          Price{" "}
          <span className="ml-0.5 text-15 font-bold text-ink">{dollars(priced.price)}</span>
          {priced.ifNew && " if it's new"}
        </p>
      )}
      {noPrice}
      {ifNew}
      {entry.confidence === "low" && (
        <p className="flex items-center gap-1.5 text-13 text-ink">
          <AlertTriangle size={13} className="text-warning-ink shrink-0" aria-hidden />
          We&apos;re not sure — check this one.
        </p>
      )}
      {toggle}
      {open && summary && (
        <p className="text-13 text-ink-secondary whitespace-pre-line">{summary}</p>
      )}
      {open && sources.length > 0 && (
        <p className="text-12 text-ink-faint">
          From:{" "}
          {/* Straight in the sentence, not each in a span of its own: they
              are words in a line of text, which is what lets them be the
              size of the text around them on a phone. */}
          {sources.map((src, i) => (
            <Fragment key={src.link}>
              {i > 0 && " · "}
              <a href={src.link} target="_blank" rel="noopener noreferrer"
                title={src.title || src.link}
                className="underline decoration-line hover:text-ink">
                {src.source || hostOf(src.link) || "source"}
              </a>
            </Fragment>
          ))}
        </p>
      )}
    </section>
  );
}

// One item, as one line: a thumb, what it is, a line about it, its price and
// Retry. A pile is read down this column; the price is changed and Retry is
// pressed right on the line. Everything else about the item — every photo,
// the lookup's whole answer and its sources, merging it into another, leaving
// it out — is under the line, one tap on it away (`collapsible`; a single
// item shows it all the time). The lookup's full answer is one more tap,
// under "What we found".
//
// The name carries its mark (review/marks.jsx): matched, suggested or not
// sure, in a word and a shape, so a guess never reads as a fact.
function ItemRow({ item, index, thumb, entry, googleOn, note, open, collapsible,
                   onToggle, bodyId, inputId, typedPrice, onPrice, onRetry,
                   retrying, locked }) {
  const status = entry?.status || "pending";
  const done = googleOn && status === "done";
  const waiting = googleOn && status === "pending";
  const title = (done && (entry.identified || "").trim())
    || item.name || `Item ${index + 1}`;
  const auto = done ? googlePrice(entry) : null;
  const unsure = done && entry.confidence === "low";
  const mark = nameMark({ googleOn, entry, item });

  let line;
  if (waiting) {
    line = (
      <span className="inline-flex items-center gap-1.5">
        <Loader2 size={13} className="animate-spin text-blue-ink shrink-0" aria-hidden />
        {entry?.hint ? "Looking it up again…" : "Looking up what this is…"}
      </span>
    );
  } else if (googleOn && !done) {
    line = (
      <span className="inline-flex items-center gap-1.5">
        <AlertTriangle size={13} className="text-warning-ink shrink-0" aria-hidden />
        Couldn&apos;t identify this — press Retry
      </span>
    );
  } else if (done) {
    line = (entry.summary || "").replace(/\s+/g, " ").trim()
      || (entry.brand || "").trim();
  } else {
    line = note.trim() || "No notes for the AI yet.";
  }

  const text = (
    <>
      {thumb ? (
        <img
          src={apiUrl(`${thumb}?v=1`)}
          alt=""
          loading="lazy"
          className="size-12 shrink-0 rounded-[10px] object-cover border border-line"
          onError={(e) => { e.currentTarget.style.visibility = "hidden"; }}
        />
      ) : (
        <span className="size-12 shrink-0 rounded-[10px] border border-line bg-bg-sunken" />
      )}
      <span className="min-w-0 flex-1">
        <span className="sr-only">{`Item ${index + 1}: `}</span>
        {/* Two lines each, not one: on a phone "Pyrex Butterprint 403…" is
            not enough to check an identification by. (line-clamp is its own
            display; a `block` here would switch the clamp off.) The mark goes
            first so a clamp can never cut it off -- and takes most of the
            first line on a small phone, so a marked name gets a third. */}
        <span className={cn("text-sm font-bold text-ink leading-snug",
          mark ? "line-clamp-3" : "line-clamp-2")}>
          {mark && <Mark kind={mark} className="mr-1.5" />}
          {title}
        </span>
        {line && (
          <span className="mt-0.5 text-13 text-ink-secondary leading-snug
            line-clamp-2">
            {line}
          </span>
        )}
      </span>
      {collapsible && (
        <ChevronDown
          size={18}
          aria-hidden
          className={cn("shrink-0 text-ink-faint transition-transform duration-150",
            open && "rotate-180")}
        />
      )}
    </>
  );

  return (
    // Wraps rather than squeezes: on a phone the price and Retry drop under
    // the name, which is how the seller tells two look-alike lines apart.
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      {collapsible ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={bodyId}
          className="flex min-w-[12rem] flex-1 items-center gap-3 text-left cursor-pointer
            rounded-[12px] -m-1 p-1 transition-colors duration-150 hover:bg-bg-sunken/60
            focus-visible:outline-2 focus-visible:outline-blue"
        >
          {text}
        </button>
      ) : (
        <div className="flex min-w-[12rem] flex-1 items-center gap-3">{text}</div>
      )}
      {/* And wraps again inside, Retry under the price, when the type is
          large enough that the two do not fit side by side. */}
      <div className="ml-auto flex flex-wrap items-start justify-end gap-2 touch:gap-3">
        <PriceBox index={index} inputId={inputId} typed={typedPrice} auto={auto}
          unsure={unsure} found={done} locked={locked} onChange={onPrice} />
        <Button variant="secondary" size="sm" onClick={onRetry}
          loading={retrying} disabled={locked || waiting}
          aria-label={googleOn ? `Retry item ${index + 1}`
            : `Add notes for item ${index + 1}`}>
          {googleOn ? <RotateCcw aria-hidden /> : <MessageSquareText aria-hidden />}
          {googleOn ? "Retry" : "Add notes"}
        </Button>
      </div>
    </div>
  );
}

// Retry's dialog: what the seller knows about the item, for Google to be
// asked again with and for the AI to write the listing from. Starts with what
// they said last time, so a second retry refines the first rather than
// replacing it with a blank.
function RetryDialog({ open, title, googleOn, value, onChange, onCancel, onSend }) {
  return (
    <Dialog open={open} onClose={onCancel}
      title={googleOn ? "Retry this item" : "Notes for the AI"}>
      <div className="flex flex-col gap-4">
        {title && (
          <p className="text-13 text-ink-secondary">
            {googleOn ? "Identified as: " : ""}
            <strong className="text-ink">{title}</strong>
          </p>
        )}
        <Field label="What should the AI know?" hint="optional">
          <Textarea
            rows={4}
            value={value}
            maxLength={MAX_ITEM_NOTES_CHARS}
            autoFocus
            onChange={(e) => onChange(e.target.value.slice(0, MAX_ITEM_NOTES_CHARS))}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) onSend();
            }}
            placeholder={googleOn
              ? "e.g. it's the 2.5 qt 403, not the 404 — small chip on the rim"
              : "e.g. men's L, bought in Tokyo 2019, small mark on the left cuff"}
          />
        </Field>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={onSend}>
            {googleOn ? <RotateCcw aria-hidden /> : <Check aria-hidden />}
            {googleOn ? "Retry" : "Save notes"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

// An item's identity, as opposed to its slot. `gi` is where the server will
// look an answer up, and it is renumbered when an item above it is removed;
// `key` never is. Notes are held against the key so a removal cannot slide
// one item's words under its neighbour. (A server that predates removal sends
// no key, and there the slot never moves, so it serves as one.)
const idOf = (item) => item.key ?? item.gi;

// What the seller typed under several items, as the one line the item they
// became is drafted from. Each item's line was about the same thing (that is
// why they are being merged), so a line typed twice is said once — and the
// server reads the box as one line, so they are joined as sentences rather
// than on a newline it would flatten into a run-on.
export function joinItemNotes(parts) {
  const seen = new Set();
  const lines = [];
  (parts || []).forEach((p) => {
    const text = (p || "").trim();
    if (!text || seen.has(text.toLowerCase())) return;
    seen.add(text.toLowerCase());
    lines.push(text);
  });
  return lines
    .reduce((acc, text) => (!acc ? text
      : /[.!?;,:]$/.test(acc) ? `${acc} ${text}` : `${acc}. ${text}`), "")
    .slice(0, MAX_ITEM_NOTES_CHARS);
}

export function AiNotesStep({ items, values, onChange, onSubmit,
                              onDeletePhoto, onDeleteItem, onMergeItems,
                              onSplit, onDiscard, google, googleEnabled, onAskGoogle,
                              prices: pricesProp, onPriceChange }) {
  const notes = values || {};
  const googleOn = !!googleEnabled;
  const baseId = useId();
  const { toast, confirm } = useToast();
  // Typed prices, by item identity, as the text in the box. Controlled when
  // the caller holds them — for the same reason it holds the notes: a failed
  // submit remounts this step, and forty prices are not something to ask for
  // twice — and held here otherwise.
  const [ownPrices, setOwnPrices] = useState({});
  const prices = pricesProp || ownPrices;
  const setPrice = (key, text) => {
    if (onPriceChange) onPriceChange(key, text);
    else {
      setOwnPrices((cur) => {
        const next = { ...cur };
        if (text === undefined) delete next[key];
        else next[key] = text;
        return next;
      });
    }
  };
  // Retry answers at once with the line's new, pending lookup. A poll
  // already in the air when it landed still carries the OLD answer, which
  // must not flash back onto the line — so the pending one is held here until
  // the status catches up with it (same ticket).
  const [asked, setAsked] = useState({});
  const [asking, setAsking] = useState({});
  // The line whose Retry dialog is open, and what is typed in it.
  const [retryKey, setRetryKey] = useState(null);
  const [draft, setDraft] = useState("");
  // The rows as the last delete left them, once there has been one. While
  // the job is paused a delete is the ONLY thing that changes them, so its
  // answer is never older than a poll — but a poll already in the air when
  // it landed is, and would put a removed item back on screen.
  const [latest, setLatest] = useState(null);
  // Items this seller has removed, by identity. Optimistic, like `deleted`.
  const [goneItems, setGoneItems] = useState(() => new Set());
  const rows = (latest || items || []).filter((it) => !goneItems.has(idOf(it)));
  // Items ticked to be merged, by identity, and whether a merge is out.
  // Read through `rows` rather than on their own, so an item removed while
  // ticked is simply no longer part of the merge.
  const [picked, setPicked] = useState(() => new Set());
  const [merging, setMerging] = useState(false);
  const pickedRows = rows.filter((it) => picked.has(idOf(it)));
  const canMerge = !!onMergeItems && rows.length > 1;
  const single = rows.length === 1;
  // One card holding more than one photo can be two items. One photo cannot.
  const canSplit = !!onSplit && single
    && ((rows[0].photo_count || rows[0].photos?.length || 0) >= 2);
  // Photo URLs this seller has dropped, by the exact string the status gave
  // them. Optimistic: see the note above the component.
  const [deleted, setDeleted] = useState(() => new Set());
  // A batch's lines the seller has opened, by identity. Every line starts
  // folded: the pile is checked by reading it, and opened only to look closer.
  const [opened, setOpened] = useState(() => new Set());
  const toggleOpen = (key) => setOpened((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  // Deletes go out one at a time. Each one rewrites the item's whole photo
  // list server-side, so two in flight together would be two rewrites of the
  // same list and the server refuses the second (it is written against the
  // list the first one changed) — which would put a photo back under the
  // hands of a seller who is clearly pruning. Queueing costs nothing: the
  // thumb is already gone at the tap, and the wait is behind it.
  const queue = useRef(Promise.resolve());
  // What the server last said the rows are, readable from inside the queue.
  // A removal renumbers every item after it, so the `gi` a tap saw can be out
  // of date by the time its turn comes — each queued request looks its item
  // up again here, by the photo or key it was aimed at, when it goes out.
  const known = useRef(null);
  const now = () => known.current || items || [];

  // The Google answer a line shows: the status's, unless this line has just
  // been retried and the status has not caught up yet.
  const entryFor = (item) => {
    const k = String(idOf(item));
    const polled = (google || {})[k];
    const mine = asked[k];
    if (mine && polled?.ticket !== mine.ticket) return mine;
    return polled;
  };
  // Google is still working on this line: nothing to continue with yet.
  const waitingFor = (item) => {
    if (!googleOn) return false;
    const entry = entryFor(item);
    return !entry || entry.status === "pending";
  };
  // The price a line goes out at unless the seller types one, and what they
  // typed, as a number (see parseTypedPrice).
  const autoPriceFor = (item) => (googleOn ? googlePrice(entryFor(item)) : null);
  const typedPriceFor = (item) => parseTypedPrice(prices[idOf(item)]);

  const set = (key, value) => onChange(key, value.slice(0, MAX_ITEM_NOTES_CHARS));

  const settle = (res) => {
    if (Array.isArray(res?.pending_items)) {
      known.current = res.pending_items;
      setLatest(res.pending_items);
    }
  };

  // Removals go from the screen at the tap and reach the server only once
  // the Undo on their toast has run out -- or sooner, when the step is about
  // to send something that has to land after them (review/useRemovals.js).
  // A removal the server then refuses comes back on screen, and the caller
  // says why.
  const removals = useDeferredRemovals();

  // Removals that will never go through, though their Undo may still be on
  // screen: refused by the server (so already back on screen), or let go
  // with a discarded upload. Their Undo has nothing to take back.
  const refused = useRef(new Set());
  const discarded = useRef(false);

  // Undo, from a removal's toast. Honest when it is too late: once the
  // request has gone (a merge or the answer sent it early), it stays gone.
  // Not said of one that never went through: it is not out.
  const takeBack = (id, putBack) => {
    if (removals.takeBack(id)) {
      putBack();
      return;
    }
    if (refused.current.has(id) || discarded.current) return;
    toast("It had already been sent, so it stays out.", { title: "Too late to undo" });
  };

  // Queue one request that makes a removal final, behind everything already
  // out. Resolves to whether the server took it; refused, the screen is put
  // back (`putBack`) -- and the catch keeps the queue alive for the next.
  const sendRemoval = (request, putBack) => {
    const sent = queue.current
      .then(request)
      .then(settle)
      .then(() => true, () => { putBack(); return false; });
    queue.current = sent;
    return sent;
  };

  const drop = (key, src) => {
    const forget = () => setDeleted((cur) => {
      const next = new Set(cur);
      next.delete(src);
      return next;
    });
    setDeleted((cur) => new Set(cur).add(src));
    const id = removals.hold(() => sendRemoval(() => {
      const row = now().find((it) => idOf(it) === key);
      return onDeletePhoto(row ? row.gi : key, src);
    }, () => { refused.current.add(id); forget(); }));
    toast("The AI won't see it.", {
      title: "Photo removed",
      ttl: UNDO_MS,
      action: { label: "Undo", onClick: () => takeBack(id, forget) },
    });
  };

  // A whole item out of the batch. The same bargain as a photo: it goes at
  // the tap, Undo brings it back for as long as the toast is up, and it comes
  // back if the server says no. Nothing has been drafted from it, so there is
  // nothing else to lose.
  const dropItem = (key, name) => {
    const forget = () => setGoneItems((cur) => {
      const next = new Set(cur);
      next.delete(key);
      return next;
    });
    setGoneItems((cur) => new Set(cur).add(key));
    const id = removals.hold(() => sendRemoval(() => {
      const row = now().find((it) => idOf(it) === key);
      // Sent with one of its photos: the server checks the slot still
      // holds this item, rather than removing whatever is there now.
      const photo = (row?.photos || []).find((p) => !deleted.has(p))
        || row?.photos?.[0];
      if (!row || !photo) throw new Error("gone");
      return onDeleteItem(row.gi, photo);
    }, () => { refused.current.add(id); forget(); }));
    toast(`${name} — nothing is drafted or charged for it.`, {
      title: "Item removed",
      ttl: UNDO_MS,
      action: { label: "Undo", onClick: () => takeBack(id, forget) },
    });
  };

  // The bin on an item's last photo: the item cannot stay without one, so
  // it goes with it -- and that is bigger than a photo, so it asks first.
  const dropLast = async (key, name) => {
    const yes = await confirm({
      title: "Remove this item?",
      message: `That's the only photo of ${name}, so the item goes with it: `
        + "it won't be drafted or charged for.",
      confirmLabel: "Remove item",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (yes) dropItem(key, name);
  };

  const togglePick = (key) => setPicked((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  // Fold the ticked items into one. The grouping's usual mistake is one
  // thing shot from enough angles to look like two or three, and this is the
  // last moment that costs nothing to fix: after drafting it is a draft paid
  // for per piece, a merge dialog and the deletes.
  //
  // Queued behind the deletes like everything else that renumbers the rows,
  // and each item is looked up again when its turn comes — by identity, sent
  // with one of its own photos — so a removal that landed first cannot make
  // this merge whatever slid into those slots.
  const mergePicked = () => {
    const keys = pickedRows.map(idOf);
    if (keys.length < 2 || merging) return;
    // The notes as they stand at the tap. The ticked lines are locked until
    // the answer lands, so this is also what they say when it does.
    const atTap = Object.fromEntries(keys.map((k) => [k, notes[k] || ""]));
    // Removals still waiting on their Undo go first: the merge renumbers
    // the items, and they were made against the rows as they are now.
    removals.flush();
    setMerging(true);
    queue.current = queue.current
      .then(async () => {
        const chosen = now().filter((it) => keys.includes(idOf(it)));
        const sent = chosen.map((row) => ({
          gi: row.gi,
          photo: (row.photos || []).find((p) => !deleted.has(p))
            || row.photos?.[0],
        }));
        if (sent.length < 2 || sent.some((it) => !it.photo)) {
          throw new Error("gone");
        }
        const res = await onMergeItems(sent);
        settle(res);
        // The item they became keeps the first one's identity, which is
        // where its notes live — so the others' lines join it there.
        const into = res?.pending_items?.[res?.merged];
        const survivor = into ? idOf(into) : idOf(chosen[0]);
        const text = joinItemNotes(chosen.map((row) => atTap[idOf(row)]));
        chosen.forEach((row) => {
          const k = idOf(row);
          if (k === survivor) {
            if (text !== (atTap[k] || "")) set(k, text);
          } else if (atTap[k]) {
            set(k, "");
          }
          // A price typed for one of the pieces is not a price for the item
          // they became: it goes back to automatic.
          if (prices[k] !== undefined) setPrice(k, undefined);
        });
        setPicked(new Set());
      })
      // Refused, or no longer there to merge: the lines stay as they were and
      // still ticked, so trying again is one tap. The caller says why.
      .catch(() => {})
      .finally(() => setMerging(false));
  };

  const openRetry = (item) => {
    setDraft(notes[idOf(item)] || "");
    setRetryKey(idOf(item));
  };

  // Retry: the seller's words are kept for the AI that writes the listing,
  // and go back to Google with the photo; the line waits for the new answer.
  // Queued behind the deletes like every other request that names a slot,
  // and the slot looked up again when its turn comes. Without Google there
  // is nothing to ask, and the words are simply kept.
  const sendRetry = () => {
    const key = retryKey;
    const text = draft.trim().slice(0, MAX_ITEM_NOTES_CHARS);
    setRetryKey(null);
    if (key === null) return;
    set(key, text);
    if (!googleOn || !onAskGoogle) return;
    setAsking((cur) => ({ ...cur, [key]: true }));
    queue.current = queue.current
      .then(async () => {
        const row = now().find((it) => idOf(it) === key);
        const photo = (row?.photos || []).find((p) => !deleted.has(p))
          || row?.photos?.[0];
        if (!row || !photo) throw new Error("gone");
        const res = await onAskGoogle(row.gi, photo, text);
        const entry = res?.google?.[String(key)];
        if (entry) setAsked((cur) => ({ ...cur, [String(key)]: entry }));
      })
      // Refused (the caller says why): the line keeps its old answer, and
      // Retry is one tap away again.
      .catch(() => {})
      .finally(() => setAsking((cur) => ({ ...cur, [key]: false })));
  };

  // Approve and Continue, once: a second tap while the first is still
  // waiting on the removals ahead of it would send the answer twice.
  const sending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const submit = async () => {
    // Not while a merge is out: its answer moves notes between items, and
    // the notes this would read are the ones from before it did.
    if (merging || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    try {
      // Every removal still waiting on its Undo goes first, then the queue
      // is waited out, so the answer is never the thing that races them:
      // submitting takes the job out of its pause, and a delete still in the
      // air would land on a job that has moved on and be refused. Resolved
      // already when nothing was removed, which is the ordinary case.
      const removed = await removals.flush();
      await queue.current;
      // One the server refused is back on screen, with the caller's reason.
      // Sending now would draft it after all -- the seller looks, then
      // approves again.
      if (!removed) return;
      // Only what was actually said, and only the prices actually changed: a
      // line left at the suggested price is priced the usual way (and may go
      // out higher, never lower), one the seller typed goes out at exactly
      // that.
      //
      // Read off the rows as the server now has them, not this render's: a
      // removal the await just waited out has renumbered the slots it sends.
      const out = {};
      const outPrices = {};
      now().forEach((it) => {
        const text = (notes[idOf(it)] || "").trim();
        if (text) out[it.gi] = text;
        const typed = typedPriceFor(it);
        const auto = autoPriceFor(it);
        if (typed !== undefined && !Number.isNaN(typed)
            && (!auto || Math.abs(typed - auto.price) >= 0.005)) {
          outPrices[it.gi] = typed;
        }
      });
      const answered = onSubmit(out, outPrices);
      // The caller says what went wrong, if anything did.
      if (typeof answered?.then === "function") await answered.catch(() => {});
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  // "It's more than one item" takes the job out of its pause just as the
  // answer does, and the sort reads the photos the server holds -- so the
  // removals still waiting on their Undo go first, the same way. Sent after
  // it, a removal is refused (the job has moved on) and the photo is sorted
  // into an item after all. Refused before it, the photo is back on screen
  // with the caller's reason, and the sort waits for the seller to look.
  // Once, and never beside the answer: both share `sending`.
  const [splitting, setSplitting] = useState(false);
  const split = async () => {
    if (sending.current) return;
    sending.current = true;
    setSplitting(true);
    try {
      const removed = await removals.flush();
      await queue.current;
      if (!removed) return;
      const sorted = onSplit(notes[idOf(rows[0])] || "");
      // The caller says what went wrong, if anything did.
      if (typeof sorted?.then === "function") await sorted.catch(() => {});
    } finally {
      sending.current = false;
      setSplitting(false);
    }
  };

  // Throwing the whole upload away. Bigger than any removal on the screen and
  // not one the server can take back, so it asks first, and says what goes.
  // What was waiting on an Undo is let go rather than sent: there is no job
  // left for it to change. If the discard itself fails, it is sent after all
  // -- the step is still here, and those removals were meant.
  const [discarding, setDiscarding] = useState(false);
  const discard = async () => {
    const photoCount = rows.reduce((n, it) => n + Math.max(0,
      (it.photo_count || it.photos?.length || 0)
        - (it.photos || []).filter((p) => deleted.has(p)).length), 0);
    const photos = `${photoCount} ${photoCount === 1 ? "photo" : "photos"}`;
    const yes = await confirm({
      title: single ? "Discard this upload?" : "Discard this batch?",
      message: `The ${photos}, how they were sorted and anything you typed `
        + "here will go. Nothing is drafted or charged. To list "
        + `${photoCount === 1 ? "it" : "them"} later you'll upload `
        + `${photoCount === 1 ? "it" : "them"} again — this can't be undone.`,
      confirmLabel: single ? "Discard upload" : "Discard batch",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (!yes) return;
    const parked = removals.release();
    setDiscarding(true);
    try {
      await onDiscard();
      discarded.current = true;
    } catch {
      parked.forEach((sendIt) => sendIt());
    } finally {
      setDiscarding(false);
    }
  };

  // The first line whose price is not a price, focused and brought into
  // view: the status under Approve and Continue says one is holding it up,
  // and a tap on that goes straight to it.
  const priceIdFor = (key) => `${baseId}-price-${key}`;
  const goToBadPrice = () => {
    const row = rows.find((it) => Number.isNaN(typedPriceFor(it)));
    const input = row && document.getElementById(priceIdFor(idOf(row)));
    if (!input) return;
    input.focus({ preventScroll: true });
    // Straight there, not animated: a seller who has asked the phone for
    // less motion gets none, and nobody waits on a scroll to start typing.
    input.scrollIntoView?.({ block: "center" });
  };

  // What holds Approve and Continue up: a line Google is still answering, a
  // retry still out, a merge still out, or a price that is not a price.
  const waitingCount = rows.filter((it) => waitingFor(it)).length;
  const badPrices = rows.filter((it) => Number.isNaN(typedPriceFor(it))).length;
  const retrying = rows.some((it) => asking[idOf(it)]);
  const canContinue = rows.length > 0 && !merging && !retrying
    && waitingCount === 0 && badPrices === 0;
  const retryRow = retryKey === null ? null
    : rows.find((it) => idOf(it) === retryKey) || null;

  // What a line is called in a toast or a question: the name it shows.
  const nameOf = (item, i) => {
    const entry = googleOn ? entryFor(item) : null;
    return (entry?.status === "done" && (entry.identified || "").trim())
      || item.name || `Item ${i + 1}`;
  };

  // The footer is pinned over a pile long enough to scroll (or while lines
  // are ticked for a merge), and says how tall it is while it is: the page
  // pads itself clear of it, so it never sits on the last line, and a field
  // brought into view lands above it rather than behind it.
  //
  // Not with large type, though. At 200% "Approve and Continue" wraps to
  // three lines, and a pinned footer took a third of a small phone's screen
  // away from the lines it is there to approve (and at the end of the pile
  // rode up under the app bar). There it waits at the end of the list,
  // where the seller who has read every line arrives anyway.
  const footer = useRef(null);
  const bigText = useBigText();
  const pinned = !bigText && (rows.length > 2 || pickedRows.length > 0);
  useActionBar(footer, pinned);

  if (!rows.length) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
      className="flex flex-col gap-4"
    >
      {/* A batch gets a header for its count. One item asks its question as
          its own card's title instead: a whole box above it for three words
          was one more thing to read past.

          Under each, in words on the screen, what the controls do. They used
          to live in tooltips, and a phone has no hover: a seller there was
          left to guess what "Same item" would do to their pile. */}
      {!single && (
        <Card className="py-4 border-blue/30 bg-blue-soft">
          <div className="flex items-start gap-2.5">
            <MessageSquareText size={18} className="text-blue-ink shrink-0 mt-0.5" aria-hidden />
            <div className="min-w-0 flex flex-col gap-1">
              <h2 className="text-15 font-bold text-ink">
                {googleOn
                  ? `Sorted into ${rows.length} items — check each one`
                  : `Sorted into ${rows.length} items — anything the photos don't show?`}
              </h2>
              <p className="text-13 text-ink-secondary">
                {googleOn
                  ? "Wrong? Press Retry and say what it is. "
                  : "Add notes tells the AI what the photos can't show. "}
                Tap a line to see its photos, merge it or leave it out.
                Nothing is drafted until you approve.
              </p>
            </div>
          </div>
        </Card>
      )}

      {rows.map((item, i) => {
        const key = idOf(item);
        const isPicked = picked.has(key);
        const entry = entryFor(item);
        // Locked while the merge it is part of is out: what was said about it
        // is about to be carried into another line (see mergePicked).
        const locked = merging && isPicked;
        const isOpen = single || opened.has(key);
        const bodyId = `${baseId}-item-${key}`;
        // What acts on the whole item: merging it into another, leaving it
        // out. Both need a second item, so they only ever show in a batch.
        const canPick = canMerge && item.photos?.length > 0;
        const canDrop = !!onDeleteItem && rows.length > 1 && item.photos?.length > 0;
        return (
          <Card key={key}
            className={cn("p-0", isPicked && "border-blue ring-2 ring-blue/25")}>
            {single && (
              <div className="px-4 pt-3.5 -mb-1 flex flex-col gap-1">
                <h2 className="text-15 font-bold text-ink">
                  {googleOn ? "Is this right?" : "Anything the photos don't show?"}
                </h2>
                <p className="text-13 text-ink-secondary">
                  {googleOn
                    ? "Wrong? Press Retry and say what it is — it's looked up again with your words. "
                    : "Add notes tells the AI what the photos can't show — a size, a flaw, where it's from. "}
                  {canSplit && "More than one thing in these photos? Press “It's more than one item”. "}
                  Nothing is drafted until you approve.
                </p>
              </div>
            )}
            <ItemRow
              item={item}
              index={i}
              thumb={(item.photos || []).find((p) => !deleted.has(p))}
              entry={entry}
              googleOn={googleOn}
              note={notes[key] || ""}
              open={isOpen}
              collapsible={!single}
              onToggle={() => toggleOpen(key)}
              bodyId={bodyId}
              inputId={priceIdFor(key)}
              typedPrice={prices[key]}
              onPrice={(text) => setPrice(key, text)}
              onRetry={() => openRetry(item)}
              retrying={!!asking[key]}
              locked={locked}
            />
            {isOpen && (
              <div id={bodyId}
                className="flex flex-col gap-3.5 border-t border-line px-4 pb-4 pt-3.5">
                {(canPick || canDrop) && (
                  <div className="flex flex-wrap items-center justify-end gap-1.5 touch:gap-3">
                    {/* A tick rather than a button: the usual split is one
                        thing in three, and three ticks and one merge is one
                        step, where pairwise is two. */}
                    {canPick && (
                      <label
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1",
                          "touch:min-h-12 touch:gap-2.5 touch:px-4",
                          "text-xs font-semibold border transition-colors duration-150",
                          merging ? "cursor-default opacity-60" : "cursor-pointer",
                          isPicked
                            ? "text-blue-ink border-blue/50 bg-blue-soft"
                            : "text-ink-secondary border-line-control hover:text-ink hover:border-line-strong",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={isPicked}
                          disabled={merging}
                          onChange={() => togglePick(key)}
                          aria-label={`Item ${i + 1} is the same item as another — merge it`}
                          className="size-3.5 touch:size-5 accent-blue"
                        />
                        Same item
                      </label>
                    )}
                    {/* Not on the last one: an empty batch is a stopped
                        batch, and the screen already has a button for that. */}
                    {canDrop && (
                      <button
                        type="button"
                        onClick={() => dropItem(key, nameOf(item, i))}
                        disabled={locked}
                        aria-label={`Remove item ${i + 1}`}
                        className="shrink-0 inline-flex items-center gap-1
                          rounded-full px-2.5 py-1 touch:min-h-12 touch:gap-2 touch:px-4
                          text-xs font-semibold text-ink-secondary
                          border border-line-control cursor-pointer transition-colors duration-150
                          hover:text-error-ink hover:border-error/40
                          disabled:opacity-35 disabled:pointer-events-none"
                      >
                        <Trash2 size={12} aria-hidden />
                        Remove item
                      </button>
                    )}
                  </div>
                )}
                <PhotoRow
                  item={item}
                  deleted={deleted}
                  onDelete={onDeletePhoto && !locked
                    ? (src) => drop(key, src) : undefined}
                  onDeleteLast={canDrop && !locked
                    ? () => dropLast(key, nameOf(item, i)) : undefined}
                />
                {googleOn && <GooglePanel entry={entry} compact />}
                {(notes[key] || "").trim() && (
                  <p className="text-13 text-ink-secondary">
                    <span className="font-semibold text-ink">You told the AI: </span>
                    {notes[key].trim()}
                  </p>
                )}
              </div>
            )}
          </Card>
        );
      })}

      <RetryDialog
        open={retryRow !== null}
        title={retryRow
          ? ((googleOn && (entryFor(retryRow)?.identified || "").trim())
            || retryRow.name || "")
          : ""}
        googleOn={googleOn}
        value={draft}
        onChange={setDraft}
        onCancel={() => setRetryKey(null)}
        onSend={sendRetry}
      />

      {/* The page's own controls: the merge while lines are ticked, and the
          one button that writes every listing.

          Pinned ON TOP of the tab bar (`--bottom-chrome`), as a card of its
          own. It used to be `bottom-0`, which on a phone is underneath the
          tab bar: "Approve and Continue" -- the only way forward on this
          screen -- was entirely behind it, and a tap aimed at the button
          opened Shop or Manage instead. And not pinned at all while the
          keyboard is up: this is a screen of price boxes, and a bar
          floating over the one being typed in is in the way (and one stray
          tap from approving the pile with a half-typed price). */}
      <div ref={footer} className={cn("flex flex-col gap-3",
        pinned && [
          "sticky bottom-[calc(var(--bottom-chrome)+0.5rem)] keyboard:static z-30",
          "rounded-card border border-line bg-card/95 backdrop-blur shadow-float p-3",
        ])}>
        {/* The merge, while anything is ticked. In the sticky footer so it
            is in reach from wherever the second tick was made, which on a
            long pile is a long way from the first. */}
        {canMerge && pickedRows.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-button
            border border-blue/30 bg-blue-soft px-3 py-2.5">
            {/* Its own line above the buttons on a phone, where beside them
                it was squeezed to a word per line. */}
            <p className="text-13 text-ink-secondary min-w-0 basis-full order-first
              sm:basis-0 sm:flex-1 sm:order-none">
              {pickedRows.length > 1
                ? "They become one listing, with all their photos and what you told the AI."
                : "Now tick the other line that's the same thing."}
            </p>
            {pickedRows.length > 1 && (
              <Button variant="secondary" size="sm" onClick={mergePicked}
                loading={merging}>
                <Combine aria-hidden />
                Merge {pickedRows.length} items into one
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={merging}
              onClick={() => setPicked(new Set())}>
              Cancel
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="lg" onClick={submit}
            disabled={!canContinue || splitting} loading={submitting}>
            <Check aria-hidden />
            Approve and Continue
          </Button>
          {/* The way back from the bulk toggle the seller did not tick.
              Beside the button that writes ONE listing, because that is the
              moment they notice the pile is two. */}
          {canSplit && (
            <Button variant="secondary" size="lg" onClick={split}
              disabled={submitting} loading={splitting}>
              <Split aria-hidden />
              It&apos;s more than one item
            </Button>
          )}
          {/* What is holding the button up, in words -- and a price that is
              not a price is a way to it, not just a count. */}
          {(waitingCount > 0 || badPrices > 0) && (
            <p className="flex flex-wrap items-center gap-x-1 text-13 text-ink-secondary min-w-0">
              {waitingCount > 0
                && `Still looking up ${waitingCount} ${waitingCount === 1 ? "item" : "items"}…`}
              {waitingCount > 0 && badPrices > 0 && <span aria-hidden>·</span>}
              {badPrices > 0 && (
                <button type="button" onClick={goToBadPrice}
                  className="font-semibold text-error-ink underline underline-offset-2
                    cursor-pointer touch:min-h-12">
                  {`${badPrices} ${badPrices === 1 ? "price isn't" : "prices aren't"} a number`}
                </button>
              )}
            </p>
          )}
        </div>
      </div>

      {/* Throwing the upload away, apart from the button that keeps it and
          never pinned with it: a step this far from Approve and Continue is
          one a thumb does not take by accident. It asks first (`discard`). */}
      {onDiscard && (
        <div className="flex">
          <Button variant="ghost" onClick={discard} loading={discarding}
            disabled={submitting || splitting}>
            <Trash2 aria-hidden />
            {single ? "Discard this upload" : "Discard this batch"}
          </Button>
        </div>
      )}
    </motion.div>
  );
}
