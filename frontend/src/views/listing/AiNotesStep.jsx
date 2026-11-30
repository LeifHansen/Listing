import { useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  AlertTriangle, Check, ChevronDown, Combine, Loader2, MessageSquareText,
  RotateCcw, Search, Split, Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { apiUrl } from "@/lib/platform";
import { charmPrice } from "@/lib/charmPrice";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Textarea } from "@/components/ui/fields";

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

// One item's photos, as a row of thumbs. The paused status carries up to
// eight URLs and the true count, so a pile of twelve shots says so instead of
// quietly showing eight.
//
// Each thumb carries its own delete, because this is the one moment a bad
// shot is free to drop: the photos are optimized and grouped and NOTHING has
// been drafted from them yet, so the blurred one, the one of the floor and
// the receipt that got swept up with the pile cost nothing here and cost a
// draft plus an edit anywhere later. The button is always visible rather than
// on hover — half these sellers are on a phone, where there is no hover and
// an invisible control is no control at all.
function PhotoRow({ item, onDelete, deleted }) {
  const all = item.photos || [];
  const photos = all.filter((src) => !deleted.has(src));
  // What the row is NOT showing. Counted off the item's true total with this
  // row's own deletions taken out, so a twelve-shot item that has just lost
  // one of its visible eight still says "+4 more" — the four it never showed
  // are still there, and only the deleted one is gone.
  const gone = all.length - photos.length;
  const hidden = Math.max(
    0, (item.photo_count || all.length) - gone - photos.length);
  // The last photo stays. An item with none cannot be drafted at all, and the
  // server refuses it for that reason — this says so before the tap rather
  // than after it.
  const last = photos.length + hidden <= 1;
  return (
    <div className="flex items-center gap-2 flex-wrap">
      {photos.map((src, i) => (
        <div key={src} className="relative shrink-0">
          <img
            src={apiUrl(`${src}?v=1`)}
            alt=""
            loading="lazy"
            className="size-16 rounded-[10px] object-cover border border-line"
            // Same as the batch screen's cards: a photo the volume has let go
            // must leave a gap, not a broken-image icon over the seller's item.
            onError={(e) => { e.currentTarget.style.display = "none"; }}
          />
          {onDelete && (
            <button
              type="button"
              onClick={() => onDelete(src)}
              disabled={last}
              aria-label={last
                ? `Remove photo ${i + 1} — not while it's the only one left`
                : `Remove photo ${i + 1}`}
              title={last
                ? "Every item needs at least one photo"
                : "Remove this photo — the AI won't see it"}
              className="absolute top-0.5 left-0.5 grid place-items-center size-6
                rounded-full bg-card/85 backdrop-blur border border-line text-ink-faint
                shadow-card cursor-pointer transition-colors duration-150
                hover:text-error hover:border-error/40
                disabled:opacity-35 disabled:pointer-events-none"
            >
              <Trash2 size={12} aria-hidden />
            </button>
          )}
        </div>
      ))}
      {hidden > 0 && (
        <span className="text-xs font-semibold text-ink-faint px-1">
          +{hidden} more
        </span>
      )}
    </div>
  );
}

// A price the way a seller says it: "$54.99", "$1,200", "" for none.
function dollars(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  return Number.isInteger(n)
    ? `$${n.toLocaleString("en-US")}`
    : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// The highest of these figures in Google's answer, or 0.
function topOf(entry, keys) {
  return keys
    .map((k) => Number(entry[k]))
    .filter((n) => Number.isFinite(n) && n > 0)
    .reduce((a, b) => Math.max(a, b), 0);
}

// The one price an item is held up to, as { price, ifNew }, on a .99. Not a
// range and not a new/used pair — the seller approves a number, and the draft
// never goes out under it: the server holds the price up to the same number
// (google_lookup.top_price, main._price_from_google), and only the market can
// take it higher.
//
// The card is shown before the draft is graded, so it cannot know the
// condition; it shows what a USED item is held to — the top of the used range
// — because that is what most of these items are, and a new one is held to
// no less (the top of everything Google said). When Google gave only a new
// price, that is the number, marked `ifNew`: a used item is never priced off
// what it costs in a shop, so used, the eBay comps have the say. null when
// Google gave no price at all.
export function googlePrice(entry) {
  if (entry?.status !== "done") return null;
  const used = topOf(entry, ["used_low", "used_high"]);
  if (used > 0) return { price: charmPrice(used), ifNew: false };
  const fresh = topOf(entry, ["new_low", "new_high"]);
  return fresh > 0 ? { price: charmPrice(fresh), ifNew: true } : null;
}

const NO_PRICE = "Google didn't give a price — it will be priced from "
  + "comparable eBay listings instead.";
const IF_NEW = "Google only gave a price for this new. If it's used, it will "
  + "be priced from comparable eBay listings instead.";

// Where a source link points, for its label when Google gave no name.
function hostOf(link) {
  try { return new URL(link).hostname.replace(/^www\./, ""); } catch { return ""; }
}

// What Google said about one item: the name, the price, the answer in
// Google's own words and the pages it read. The seller is being asked to
// approve a listing on the strength of this, so every part of it is shown —
// the summary folded to a few lines, not cut.
//
// `compact` is the opened row of a batch, whose header already carries the
// name and the price: the panel under it is the rest of the answer.
export function GooglePanel({ entry, compact = false }) {
  const [open, setOpen] = useState(false);
  const status = entry?.status || "pending";
  if (status === "pending") {
    return (
      <div role="status"
        className="flex items-center gap-2.5 rounded-[12px] border border-line
          bg-bg-sunken px-3.5 py-3 text-[13px] text-ink-secondary">
        <Loader2 size={15} className="animate-spin text-blue shrink-0" aria-hidden />
        {entry?.hint
          ? "Asking Google again with what you said…"
          : "Asking Google what this is and what it sells for…"}
      </div>
    );
  }
  if (status !== "done") {
    return (
      <div className="flex flex-col gap-2 rounded-[12px] border border-warning/40
        bg-warning-soft px-3.5 py-3 text-[13px] text-ink">
        <p className="flex items-start gap-2">
          <AlertTriangle size={15} className="text-warning shrink-0 mt-0.5" aria-hidden />
          <span>
            {entry?.reason || "Google couldn't answer for this photo."}{" "}
            You can still continue — the AI works from the photos. Press{" "}
            <strong>Retry</strong> to ask again, and to tell it what this is.
          </span>
        </p>
      </div>
    );
  }
  const priced = googlePrice(entry);
  const summary = (entry.summary || "").trim();
  const long = summary.length > 280 || summary.split("\n").length > 4;
  const sources = (entry.sources || []).filter((s) => /^https?:\/\//.test(s?.link || ""));
  return (
    <section aria-label="What Google says"
      className="flex flex-col gap-2 rounded-[12px] border border-blue/25
        bg-blue-soft/60 px-3.5 py-3">
      <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase
        tracking-wide text-blue">
        <Search size={12} aria-hidden /> Google says
      </p>
      {!compact && entry.identified && (
        <p className="text-[15px] font-bold text-ink leading-snug">{entry.identified}</p>
      )}
      {priced ? (
        !compact && (
          <p className="text-[13px] text-ink-secondary">
            Price{" "}
            <span className="ml-0.5 text-[15px] font-bold text-ink">{dollars(priced.price)}</span>
            {priced.ifNew && " if it's new"}
          </p>
        )
      ) : (
        <p className="text-[12.5px] text-ink-secondary">{NO_PRICE}</p>
      )}
      {priced?.ifNew && (
        <p className="text-[12.5px] text-ink-secondary">{IF_NEW}</p>
      )}
      {entry.confidence === "low" && (
        <p className="flex items-start gap-1.5 text-[12.5px] text-ink">
          <AlertTriangle size={13} className="text-warning shrink-0 mt-0.5" aria-hidden />
          Google isn&apos;t sure about this one. If it&apos;s wrong, press{" "}
          <strong>Retry</strong> and say what it is.
        </p>
      )}
      {summary && (
        <p className={cn("text-[13px] text-ink-secondary whitespace-pre-line",
          long && !open && "line-clamp-4")}>
          {summary}
        </p>
      )}
      {long && (
        <button type="button" onClick={() => setOpen((v) => !v)}
          className="self-start text-[12.5px] font-semibold text-blue cursor-pointer
            hover:underline">
          {open ? "Show less" : "Show more"}
        </button>
      )}
      {sources.length > 0 && (
        <p className="text-[12px] text-ink-faint">
          From:{" "}
          {sources.map((src, i) => (
            <span key={src.link}>
              {i > 0 && " · "}
              <a href={src.link} target="_blank" rel="noopener noreferrer"
                title={src.title || src.link}
                className="underline decoration-line hover:text-ink">
                {src.source || hostOf(src.link) || "source"}
              </a>
            </span>
          ))}
        </p>
      )}
    </section>
  );
}

// The most a price typed on a line may be: mirrors main._SELLER_PRICE_MAX, a
// guard against a slip of the keyboard rather than a view of what anything is
// worth.
const MAX_TYPED_PRICE = 1_000_000;

// What the seller typed in a line's price box, as a number. undefined when the
// line is left to its automatic price (never touched, or emptied back to it);
// NaN when what is there is not a price, which holds up Approve and Continue
// rather than quietly dropping a number the seller meant.
export function parseTypedPrice(text) {
  const t = String(text ?? "").replace(/[$,\s]/g, "");
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_TYPED_PRICE) return NaN;
  return Math.round(n * 100) / 100;
}

// One line's price, in a box the seller can type over. It shows the price
// the line will go out at — the seller's, once they have typed one, Google's
// until then — and says which: a typed price can be put back to Google's, and
// a number Google only gave for the item new says so.
function PriceBox({ index, typed, auto, locked, onChange }) {
  const id = useId();
  const parsed = parseTypedPrice(typed);
  const invalid = Number.isNaN(parsed);
  const edited = parsed !== undefined && !invalid
    && (!auto || Math.abs(parsed - auto.price) >= 0.005);
  const autoText = auto ? auto.price.toFixed(2) : "";
  return (
    <div className="flex flex-col items-end gap-0.5">
      <label htmlFor={id} className="sr-only">{`Price for item ${index + 1}`}</label>
      <div className={cn(
        "flex items-center gap-0.5 h-9 w-[6.75rem] rounded-[10px] border bg-card px-2.5",
        "focus-within:ring-2 focus-within:ring-blue/30 focus-within:border-blue",
        invalid ? "border-error" : "border-line",
        locked && "opacity-60",
      )}>
        <span className="text-sm font-semibold text-ink-faint" aria-hidden>$</span>
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={typed !== undefined ? typed : autoText}
          placeholder={autoText || "Auto"}
          disabled={locked}
          aria-invalid={invalid || undefined}
          onChange={(e) => onChange(e.target.value)}
          className="min-w-0 w-full bg-transparent text-right text-[15px] font-bold
            text-ink outline-none placeholder:font-semibold placeholder:text-ink-faint"
        />
      </div>
      {invalid ? (
        <span className="text-[11.5px] font-semibold text-error">Not a price</span>
      ) : edited ? (
        <span className="text-[11.5px] text-ink-secondary">
          Your price
          {auto && (
            <>
              {" · "}
              <button type="button" onClick={() => onChange(undefined)}
                className="font-semibold text-blue cursor-pointer hover:underline">
                Reset
              </button>
            </>
          )}
        </span>
      ) : auto?.ifNew ? (
        <span className="text-[11.5px] text-ink-faint" title={IF_NEW}>if new</span>
      ) : null}
    </div>
  );
}

// One item, as one line: a thumb, what it is, a line about it, its price and
// Retry. A pile is read down this column; the price is changed and Retry is
// pressed right on the line. Everything else about the item — every photo,
// Google's whole answer and its sources, merging it into another, leaving it
// out — is under the line, one tap on it away (`collapsible`; a single item
// shows it all the time). The line about it is only shown folded: opened,
// Google's full answer is right underneath.
function ItemRow({ item, index, thumb, entry, googleOn, note, open, collapsible,
                   onToggle, bodyId, typedPrice, onPrice, onRetry, retrying,
                   locked }) {
  const status = entry?.status || "pending";
  const done = googleOn && status === "done";
  const waiting = googleOn && status === "pending";
  const title = (done && (entry.identified || "").trim())
    || item.name || `Item ${index + 1}`;
  const auto = done ? googlePrice(entry) : null;
  const unsure = done && entry.confidence === "low";

  let line;
  if (waiting) {
    line = (
      <span className="inline-flex items-center gap-1.5">
        <Loader2 size={13} className="animate-spin text-blue shrink-0" aria-hidden />
        {entry?.hint ? "Asking Google again with what you said…"
          : "Asking Google what this is…"}
      </span>
    );
  } else if (googleOn && !done) {
    line = (
      <span className="inline-flex items-center gap-1.5">
        <AlertTriangle size={13} className="text-warning shrink-0" aria-hidden />
        Google couldn&apos;t answer for this one — press Retry to try again.
      </span>
    );
  } else if (done) {
    const about = (entry.summary || "").replace(/\s+/g, " ").trim()
      || (entry.brand || "").trim();
    line = unsure ? (
      <>
        <span className="font-semibold text-warning">Google isn&apos;t sure. </span>
        {about}
      </>
    ) : about;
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
            display; a `block` here would switch the clamp off.) */}
        <span className="text-sm font-bold text-ink leading-snug line-clamp-2">
          {title}
        </span>
        {!open && line && (
          <span className="mt-0.5 text-[12.5px] text-ink-secondary leading-snug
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
      <div className="ml-auto flex items-start gap-2">
        <PriceBox index={index} typed={typedPrice} auto={auto} locked={locked}
          onChange={onPrice} />
        <Button variant="secondary" size="sm" onClick={onRetry}
          loading={retrying} disabled={locked || waiting}
          aria-label={googleOn ? `Retry item ${index + 1}`
            : `Add notes for item ${index + 1}`}
          title={googleOn
            ? "Tell the AI what this is — Google is asked again with your words"
            : "Tell the AI anything the photos don't show"}>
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
          <p className="text-[13px] text-ink-secondary">
            {googleOn ? "Google says: " : ""}
            <strong className="text-ink">{title}</strong>
          </p>
        )}
        <Field
          label={googleOn ? "What should the AI know?" : "What should the AI know?"}
          hint="optional"
          help={googleOn
            ? "Say what it actually is, or what Google got wrong — the exact "
              + "model, size, edition or era, or a flaw worth disclosing. Google "
              + "is asked again with your words, and the AI writes the listing "
              + "from them."
            : "Anything you know that the photos don't show — brand, maker, "
              + "model, era, material, size, or a flaw worth disclosing. The AI "
              + "treats it as a strong hint and won't invent details it doesn't "
              + "cover."}
        >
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
                              onSplit, google, googleEnabled, onAskGoogle,
                              prices: pricesProp, onPriceChange }) {
  const notes = values || {};
  const googleOn = !!googleEnabled;
  const baseId = useId();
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

  const drop = (key, src) => {
    const forget = () => setDeleted((cur) => {
      const next = new Set(cur);
      next.delete(src);
      return next;
    });
    setDeleted((cur) => new Set(cur).add(src));
    // The catch is what keeps the queue alive AND is the undo: a delete the
    // server refused has to put the thumb back, or the seller continues
    // believing a photo is out of the pile that isn't. The caller says why.
    queue.current = queue.current
      .then(() => {
        const row = now().find((it) => idOf(it) === key);
        return onDeletePhoto(row ? row.gi : key, src);
      })
      .then(settle)
      .catch(forget);
  };

  // A whole item out of the batch. The same bargain as a photo: it goes at
  // the tap and comes back if the server says no, and since nothing has been
  // drafted from it there is nothing to confirm or to undo.
  const dropItem = (key) => {
    const forget = () => setGoneItems((cur) => {
      const next = new Set(cur);
      next.delete(key);
      return next;
    });
    setGoneItems((cur) => new Set(cur).add(key));
    queue.current = queue.current
      .then(() => {
        const row = now().find((it) => idOf(it) === key);
        // Sent with one of its photos: the server checks the slot still
        // holds this item, rather than removing whatever is there now.
        const photo = (row?.photos || []).find((p) => !deleted.has(p))
          || row?.photos?.[0];
        if (!row || !photo) throw new Error("gone");
        return onDeleteItem(row.gi, photo);
      })
      .then(settle)
      .catch(forget);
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

  const submit = async () => {
    // Not while a merge is out: its answer moves notes between items, and
    // the notes this would read are the ones from before it did.
    if (merging) return;
    // Behind the deletes, so the answer is never the thing that races them:
    // submitting takes the job out of its pause, and a delete still in the
    // air would land on a job that has moved on and be refused. Resolved
    // already when nothing was deleted, which is the ordinary case.
    await queue.current;
    // Only what was actually said, and only the prices actually changed: a
    // line left at Google's price is priced the usual way (and may go out
    // higher, never lower), one the seller typed goes out at exactly that.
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
    onSubmit(out, outPrices);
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

  if (!rows.length) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
      className="flex flex-col gap-4"
    >
      <Card className="py-4 border-blue/30 bg-blue-soft">
        <div className="flex items-start gap-2.5">
          <MessageSquareText size={18} className="text-blue shrink-0 mt-0.5" aria-hidden />
          <div className="min-w-0">
            <h2 className="text-[15px] font-bold text-ink">
              {single
                ? "Check your item before the listing is written"
                : `Your photos are sorted into ${rows.length} items — check each one`}
            </h2>
            <p className="mt-1 text-[13px] text-ink-secondary">
              {googleOn
                ? (single
                  ? "This is what Google image search says your item is, and its price — "
                    + "the top of what Google says used ones sell for. "
                  : "Each line is what Google image search says the item is, and its "
                    + "price — the top of what Google says used ones sell for. ")
                : (single
                  ? "Tell the AI anything the photos don't show with Add notes, and set "
                    + "a price if you already know it. "
                  : "Tell the AI anything the photos don't show with Add notes on any "
                    + "line, and set a price if you already know it. ")}
              {googleOn && (single
                ? "Change the price if you like. If it's wrong, press "
                : "Change any price you like. If one is wrong, press ")}
              {googleOn && <strong>Retry</strong>}
              {googleOn && " and tell the AI what it is. "}
              {single ? "When it looks right, press " : "When they all look right, press "}
              <strong>Approve and Continue</strong>.
            </p>
            {canMerge && (
              <p className="mt-1.5 text-[13px] text-ink-secondary">
                One thing split into two? Open each, tick{" "}
                <strong>Same item</strong> and merge them — it becomes one
                listing with all their photos.
              </p>
            )}
            {canSplit && (
              <p className="mt-1.5 text-[13px] text-ink-secondary">
                More than one item in these photos? Press{" "}
                <strong>It&apos;s more than one item</strong> below — the AI
                sorts the photos into items and writes a listing for each.
              </p>
            )}
          </div>
        </div>
      </Card>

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
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    {/* A tick rather than a button: the usual split is one
                        thing in three, and three ticks and one merge is one
                        step, where pairwise is two. */}
                    {canPick && (
                      <label
                        title="Tick every line that's the same thing, then merge them into one listing"
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1",
                          "text-xs font-semibold border transition-colors duration-150",
                          merging ? "cursor-default opacity-60" : "cursor-pointer",
                          isPicked
                            ? "text-blue border-blue/50 bg-blue-soft"
                            : "text-ink-faint border-line hover:text-ink hover:border-line-strong",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={isPicked}
                          disabled={merging}
                          onChange={() => togglePick(key)}
                          aria-label={`Item ${i + 1} is the same item as another — merge it`}
                          className="size-3.5 accent-blue"
                        />
                        Same item
                      </label>
                    )}
                    {/* Not on the last one: an empty batch is a stopped
                        batch, and the screen already has a button for that. */}
                    {canDrop && (
                      <button
                        type="button"
                        onClick={() => dropItem(key)}
                        disabled={locked}
                        aria-label={`Remove item ${i + 1}`}
                        title="Leave this one out — nothing is drafted or charged for it"
                        className="shrink-0 inline-flex items-center gap-1
                          rounded-full px-2.5 py-1 text-xs font-semibold text-ink-faint
                          border border-line cursor-pointer transition-colors duration-150
                          hover:text-error hover:border-error/40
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
                />
                {googleOn && <GooglePanel entry={entry} compact />}
                {(notes[key] || "").trim() && (
                  <p className="text-[12.5px] text-ink-secondary">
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
          one button that writes every listing. */}
      <div className={cn("flex flex-col gap-3",
        (rows.length > 2 || pickedRows.length > 0)
          && "sticky bottom-0 -mx-1 px-1 py-3 bg-bg/95 backdrop-blur")}>
        {/* The merge, while anything is ticked. In the sticky footer so it
            is in reach from wherever the second tick was made, which on a
            long pile is a long way from the first. */}
        {canMerge && pickedRows.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-button
            border border-blue/30 bg-blue-soft px-3 py-2.5">
            {pickedRows.length > 1 ? (
              <Button variant="secondary" size="sm" onClick={mergePicked}
                loading={merging}
                title="Fold the ticked lines into one item: one listing, with all their photos and anything you told the AI about them">
                <Combine aria-hidden />
                Merge {pickedRows.length} items into one
              </Button>
            ) : null}
            {/* Its own line above the buttons on a phone, where beside them
                it was squeezed to a word per line. */}
            <p className="text-[13px] text-ink-secondary min-w-0 basis-full order-first
              sm:basis-0 sm:flex-1 sm:order-none">
              {pickedRows.length > 1
                ? "They'll become one listing with all their photos — and anything you told the AI about them."
                : "Now tick the other line (or lines) that's the same thing."}
            </p>
            <Button variant="ghost" size="sm" disabled={merging}
              onClick={() => setPicked(new Set())}>
              Cancel
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="lg" onClick={submit}
            disabled={!canContinue}
            title={canContinue ? undefined
              : waitingCount > 0 ? "Google is still looking — this is ready in a moment"
                : badPrices > 0 ? "Fix the price that isn't a number first"
                  : undefined}>
            <Check aria-hidden />
            Approve and Continue
          </Button>
          {/* The way back from the bulk toggle the seller did not tick.
              Beside the button that writes ONE listing, because that is the
              moment they notice the pile is two. */}
          {canSplit && (
            <Button variant="secondary" size="lg"
              onClick={() => onSplit(notes[idOf(rows[0])] || "")}
              title="Sort these photos into separate items, each with its own listing — nothing is drafted until you've checked the split">
              <Split aria-hidden />
              It&apos;s more than one item
            </Button>
          )}
          {(waitingCount > 0 || badPrices > 0) && (
            <p className="text-[13px] text-ink-secondary min-w-0">
              {waitingCount > 0
                && `Waiting on Google for ${waitingCount} ${waitingCount === 1 ? "item" : "items"}…`}
              {waitingCount > 0 && badPrices > 0 && " · "}
              {badPrices > 0
                && `${badPrices} ${badPrices === 1 ? "price isn't" : "prices aren't"} a number`}
            </p>
          )}
        </div>
      </div>
    </motion.div>
  );
}
