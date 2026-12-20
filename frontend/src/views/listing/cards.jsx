import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { motion } from "framer-motion";
import {
  TrendingUp, ExternalLink, Truck, AlertTriangle, Check, CheckCircle2,
  Sparkles, Loader2, Pencil, ChevronDown, ChevronRight,
} from "lucide-react";
import { cn, formatMoney } from "@/lib/utils";
import { postJson } from "@/lib/api";
import { priceView } from "@/lib/priceLookup";
import { charmPrice } from "@/lib/charmPrice";
import {
  AUCTION, AUCTION_DURATIONS, FORMAT_HELP, LISTING_FORMATS, isAuctionFormat,
  normalizeFormat,
} from "@/lib/listingFormat";
import { useToast } from "@/components/ui/Toaster";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Field, Input, Textarea, Select } from "@/components/ui/fields";
import { AIStatusInline } from "@/components/ui/AIStatus";
import { FieldProblem, Required, Section } from "./Section";
import { usePrefs } from "@/lib/prefs";
import { readLocal, writeLocal } from "@/lib/localPrefs";
import {
  ShippingPolicySelect, useFulfillmentPolicies, usePolicyIsOrphaned,
} from "./ShippingPolicySelect";
import { StoreCategorySelect } from "./StoreCategorySelect";
import { ConditionPicker } from "./ConditionPicker";
import { CategorySuggestList } from "./CategorySuggestList";
import { TITLE_MAX } from "./blockers";
import { RefusalNotes, issuesFor } from "./publishShared";
import { riskyWords, riskyWordSummary } from "@/lib/riskyWords";

/* The workflow cards. Each is presentational; all state lives in
   useListingForm (passed down as `w`).

   The photos card (with the video tile) is the one that grew its own file:
   PhotosCard.jsx. It is re-exported here so the editor still takes every
   card from one place. */
export { PhotosCard } from "./PhotosCard";

/* What the AI wrote is marked as the AI's until the seller has looked at it.
 *
 * The item specifics have always said which values were read off the photos
 * and which were inferred. The title, description, condition, category and
 * price did not: on a draft the AI made they opened looking exactly like
 * values the seller had typed, which is a guess presented as a fact (NL-21).
 * Each of those cards now carries a line saying the value is the AI's
 * suggestion -- in amber, and saying it was unsure, where the draft's own
 * confidence is low for that field -- until the seller edits the field or
 * taps "Looks right".
 *
 * Only what the listing already carries is used: `ai_confidence` (set by the
 * server when the AI drafted the listing, and only then) says the values
 * came from the AI and how sure it was of the title, the brand and the
 * price; nothing here invents a confidence per field. What the listing does
 * NOT carry is which fields the seller has since touched, so that is kept
 * on this device in localStorage (decision D9: synchronous and bounded),
 * per listing. A listing id belongs to one account, so the marks of two
 * sellers sharing a phone never meet, and nothing about the account is
 * stored. A seller who checked the title on another device sees the mark
 * again here; asking twice is the honest failure, and the server-side
 * record that would fix it is a hand-off. A live or sold listing has been
 * published by the seller and is not marked. */
const AI_KEY = "ai-checked";
const AI_KEEP = 200;            // listings remembered
const AI_NONE = Object.freeze([]);
let aiRows = null;              // [[listingId, [field, ...]], ...], oldest first
const aiListeners = new Set();

function aiLoad() {
  if (!aiRows) {
    aiRows = [];
    try {
      const raw = JSON.parse(readLocal(AI_KEY) || "[]");
      if (Array.isArray(raw)) {
        aiRows = raw.filter((r) => Array.isArray(r) && typeof r[0] === "string" && Array.isArray(r[1]));
      }
    } catch { /* a damaged entry: start empty */ }
  }
  return aiRows;
}

function aiCheckedFields(listingId) {
  return aiLoad().find(([id]) => id === listingId)?.[1] || AI_NONE;
}

function aiMarkChecked(listingId, field) {
  const was = aiCheckedFields(listingId);
  if (was.includes(field)) return;
  // Most recent last, oldest dropped: the bound is on listings, not fields.
  aiRows = [...aiLoad().filter(([id]) => id !== listingId), [listingId, [...was, field]]]
    .slice(-AI_KEEP);
  writeLocal(AI_KEY, JSON.stringify(aiRows));
  aiListeners.forEach((fn) => fn());
}

function aiSubscribe(fn) {
  aiListeners.add(fn);
  return () => aiListeners.delete(fn);
}

// The two fields `ai_confidence` speaks for besides the brand (models.py:
// "whether the title, the brand and the price ... were read or guessed").
const AI_UNSURE_FIELDS = new Set(["title", "price"]);

function aiHasValue(form, field) {
  if (field === "price") {
    return Number(form.price) > 0 || Number(form.auction_start_price) > 0;
  }
  if (field === "category") return !!String(form.category_id || "").trim();
  return !!String(form[field] || "").trim();
}

/** Which of this listing's values are still the AI's suggestion.
 *  `level(field)` is null (nothing to say), "ai" or "unsure"; `seen(field)`
 *  records that the seller has edited or confirmed it. */
export function useAiSuggestions(w) {
  const listingId = String(w.form?.id ?? "");
  const checked = useSyncExternalStore(aiSubscribe,
    () => aiCheckedFields(listingId), () => AI_NONE);
  // The server writes the identify result's confidence onto the listing it
  // drafts (main.py), so a fresh draft carries it as well as a saved one.
  const confidence = String(w.form?.ai_confidence || "").toLowerCase();
  const active = !!confidence && !w.isLive && !w.isSold;
  return {
    level(field) {
      if (!active || checked.includes(field) || !aiHasValue(w.form, field)) return null;
      return confidence === "low" && AI_UNSURE_FIELDS.has(field) ? "unsure" : "ai";
    },
    seen(field) {
      if (active) aiMarkChecked(listingId, field);
    },
  };
}

/** The line that says a value is the AI's, with the one button that takes
 *  the mark off. Its words (not the button) are what the field's control
 *  should point `aria-describedby` at, so a screen reader hears "suggested by
 *  AI" with the field. Once confirmed it says so in place, where the button
 *  was, so focus has somewhere to land. */
function AiSuggestion({ ai, field, what, id }) {
  const [confirmed, setConfirmed] = useState(false);
  const statusRef = useRef(null);
  useEffect(() => {
    if (confirmed) statusRef.current?.focus();
  }, [confirmed]);
  if (confirmed) {
    return (
      <p ref={statusRef} tabIndex={-1} role="status" data-ai-checked={field}
        className="flex items-center gap-1.5 text-13 text-ink-secondary outline-none">
        <CheckCircle2 size={15} className="shrink-0 text-success-ink" aria-hidden />
        You checked the {what}.
      </p>
    );
  }
  const level = ai.level(field);
  if (!level) return null;
  const unsure = level === "unsure";
  const Icon = unsure ? AlertTriangle : Sparkles;
  return (
    <div
      data-ai-suggested={field}
      data-ai-level={level}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-input border px-3 py-2",
        unsure ? "bg-warning-soft border-warning-ink/30" : "bg-blue-soft border-blue-ink/20",
      )}
    >
      <p className={cn("flex items-start gap-1.5 flex-1 min-w-[12rem] text-13 leading-snug font-medium",
        unsure ? "text-warning-ink" : "text-blue-ink")}>
        <Icon size={15} className="shrink-0 mt-[0.15em]" aria-hidden />
        <span id={id}>
          {unsure
            ? `The AI wasn't sure of this ${what}. Check it before you publish.`
            : `Suggested by AI. Check the ${what} before you publish.`}
        </span>
      </p>
      <Button
        variant="secondary" size="sm"
        aria-label={`Looks right: keep the AI's ${what}`}
        onClick={() => { ai.seen(field); setConfirmed(true); }}
      >
        <Check size={15} aria-hidden /> Looks right
      </Button>
    </div>
  );
}

/* What to say under a field that is keeping the listing off eBay. The
 * blocker list (blockers.js) knows why; these say what to do about it when
 * the field is simply empty, and the blocker's own sentence is used for
 * everything else (over a limit, under eBay's minimum, not offered here). */
function problemOf(w, keys, missingText) {
  const b = (w.blockers || []).find((x) => keys.includes(x.key));
  if (!b) return null;
  const text = typeof missingText === "function" ? missingText(b) : missingText;
  return { level: w.fixLevel(b.target) || "warn", text: text || b.why, key: b.key };
}

/* Words eBay's filters refuse, shown while the seller types.
 *
 * eBay's answer to one of these is error 240 — "the title and/or description
 * may contain improper words" — which is all a seller gets: no word, no
 * field, and the same refusal however many times they rewrite. The word list
 * and the reasoning behind every entry are in lib/riskyWords.
 *
 * It never blocks a publish and it is not a blocker (see blockers.js). eBay
 * keeps its list secret, so this one is inferred, and a seller who knows
 * their word is fine — "spy" really is the collectors' term for a
 * subminiature camera — publishes over it. What it removes is the guessing.
 */
function RiskyWordNotes({ text, field }) {
  const hits = riskyWords(text);
  if (!hits.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {hits.map((h) => (
        <div key={h.id} className={cn(
          "flex items-start gap-2.5 rounded-input border px-3 py-2.5",
          h.severity === "high"
            ? "border-warning/45 bg-warning-soft" : "border-line bg-bg-sunken/50",
        )}>
          <AlertTriangle
            size={15} aria-hidden
            className={cn("shrink-0 mt-0.5",
              h.severity === "high" ? "text-warning-ink" : "text-ink-faint")} />
          <span className="text-13 text-ink flex-1 min-w-0">
            <strong className="font-bold">
              {h.severity === "high"
                ? `eBay is likely to refuse “${h.match}” in your ${field}`
                : `“${h.match}” can trip eBay's filters`}
            </strong>
            <span className="block mt-0.5 text-ink-secondary">{h.why}</span>
            <span className="block mt-1 text-ink-secondary">
              <strong className="font-semibold">Instead: </strong>{h.suggest}
            </span>
          </span>
        </div>
      ))}
      {/* Said once, under the flags, because the alternative is a seller
          deleting an accurate word they were entitled to keep. */}
      <p className="text-13 text-ink-secondary">You can publish anyway.</p>
    </div>
  );
}

export function TitleCard({ w }) {
  const len = w.form.title.length;
  const uid = useId();
  const ai = useAiSuggestions(w);
  const problem = problemOf(w, ["title"], () => {
    if (!w.form.title.trim()) return "Write a title. Every listing needs one.";
    const cut = len - TITLE_MAX;
    return cut > 0
      ? `Shorten it by ${cut} character${cut === 1 ? "" : "s"}: eBay refuses a title over ${TITLE_MAX}.`
      : "";
  });
  // What eBay actually said, on the card holding the field it said it about.
  // Without this the whole of a title refusal was a red ring: the seller was
  // told a title was wrong and never told what was wrong with it, and the one
  // sentence that would have said sits in the publish banner at the bottom of
  // a long page. Same treatment the specifics card already gives a refusal —
  // and the same reason it opens itself via `expand` rather than `flagged`,
  // which belongs to whichever error came back first.
  const refused = issuesFor(w.publishResult, "title");
  // eBay refused this title and, as always with a 240, would not say which
  // word. The scan can — and this is the moment it is worth most, because the
  // seller is looking at a refusal and has no other information. Only when
  // eBay actually named the title, and only when there is a word to name.
  const culprit = refused.length ? riskyWordSummary(w.form.title) : "";
  // eBay's hard ceiling, enforced as the seller types rather than reported
  // back as a rejection — the input stops accepting characters at TITLE_MAX,
  // and the counter goes amber before it gets there so running out of room is
  // never a surprise. The same limit is enforced server-side for titles that
  // arrive any other way (see models.TITLE_MAX_CHARS).
  //
  // Over the limit is still reachable: a draft written before the limit
  // existed opens with its original title, which maxLength can shorten only
  // by being edited. That one is red, not amber — it is a blocker, and the
  // publish bar is naming it as one.
  const over = len > TITLE_MAX;
  const nearLimit = len >= TITLE_MAX - 8;
  return (
    <Section
      id="title" title="Title"
      hint="What buyers see first in search"
      state={w.completion.title} flagged={w.fixTarget === "title"}
      expand={refused.length > 0}
    >
      <div className="flex flex-col gap-4">
        <RefusalNotes issues={refused}>
          {culprit && (
            <p className="text-13 text-ink border-t border-error/25 pt-2.5">
              <strong className="font-bold">Most likely: </strong>{culprit}
            </p>
          )}
        </RefusalNotes>
        <AiSuggestion ai={ai} field="title" what="title" id={`${uid}-ai`} />
        <div className="flex flex-col gap-1.5">
          <Field label="Title" hint={<Required />}>
            <Input
              maxLength={TITLE_MAX}
              value={w.form.title}
              needsFix={w.fixLevel("title")}
              aria-required="true"
              aria-invalid={problem?.level === "true" || over || undefined}
              aria-describedby={[problem && `${uid}-problem`, `${uid}-count`,
                ai.level("title") && `${uid}-ai`].filter(Boolean).join(" ")}
              onChange={(e) => { ai.seen("title"); w.set("title", e.target.value); }}
              placeholder="e.g. Nike Air Max 90 Men's 10.5 White Leather Sneakers"
            />
          </Field>
          {/* The count sits under the field, not in its label: in the
              label it was part of the field's name, so a screen reader
              re-read "Title 24/80" as a new name on every keystroke. Said
              in words, and in colour only as well as the words. */}
          <p id={`${uid}-count`} className={cn("self-end text-13 tabular-nums",
            over ? "text-error-ink font-semibold"
              : nearLimit ? "text-warning-ink font-semibold" : "text-ink-secondary")}>
            {len >= TITLE_MAX
              ? `${len} of ${TITLE_MAX} characters: eBay's limit`
              : `${len} of ${TITLE_MAX} characters`}
          </p>
          <FieldProblem id={`${uid}-problem`} level={problem?.level}>{problem?.text}</FieldProblem>
        </div>
        <RiskyWordNotes text={w.form.title} field="title" />
        {/* Subtitle and Brand used to sit under the title. The subtitle is
            a paid upgrade most listings skip and lives in More options now;
            the brand is mirrored into the Brand item specific (see
            renderAspect) and edited there, with a plain field under More
            options for a category that has no Brand aspect. */}
      </div>
    </Section>
  );
}

// A row of the price card: a comparable listing, or the market's median,
// and what tapping it does.
//
// It used to be a div with button semantics wrapped round a real <a>, which
// is a control inside a control: the link could not be reached as itself,
// and the row's name was its whole paragraph. The row is a real button now,
// at least 48px tall, and the link to eBay sits beside it as its own 48px
// target.
//
// WITHOUT `onClick` it is a measurement and nothing more: no button, no
// focus stop, no pointer. That case is real -- on a plain auction the comps
// say what the item is worth, and the listing has no `price` field for them
// to be applied to (see PricingCard.compsApply) -- and a row that announces
// itself as a button and does nothing is worse than a line of text.
function SuggestionRow({ chosen, onClick, left, right, href, hrefLabel }) {
  const body = (
    <>
      <span className="min-w-0 text-ink">{left}</span>
      <span className="shrink-0 flex items-center gap-1.5 font-display font-bold text-blue-ink tabular-nums">
        {chosen && <Check size={15} aria-hidden />}
        {right}
      </span>
    </>
  );
  const classes = cn(
    "flex-1 min-w-0 min-h-12 flex items-center justify-between gap-3 text-left px-4 py-3",
    "rounded-input border transition-colors duration-150 text-sm",
    chosen
      ? "border-blue-ink bg-blue-soft"
      : onClick
        ? "border-line-control hover:border-ink-secondary hover:bg-bg-sunken"
        : "border-line",
  );
  return (
    <div className="flex items-stretch gap-2">
      {onClick ? (
        <button type="button" onClick={onClick} aria-pressed={!!chosen} data-comp-row
          className={cn(classes, "cursor-pointer")}>
          {body}
        </button>
      ) : (
        <div className={classes} data-comp-row>{body}</div>
      )}
      {href && (
        <a
          href={href} target="_blank" rel="noopener noreferrer"
          aria-label={hrefLabel}
          className="shrink-0 grid place-items-center w-12 min-h-12 rounded-input border border-line text-blue-ink hover:bg-bg-sunken"
        >
          <ExternalLink size={16} aria-hidden />
        </a>
      )}
    </div>
  );
}

/* The condition, in a section of its own under the title.
 *
 * It shared a card with the price, as the last row of the price grid, and
 * was the field sellers missed most often -- a wrong condition is also the
 * one eBay will not revise quietly and the one buyers open disputes over.
 * ConditionPicker keeps the trading-card two-step (Graded / Ungraded, then
 * the grading service or the card's grade), fed by eBay's own answer for
 * the category. The note under it is one line until it is focused, because
 * most listings leave it empty and a two-row box asked for prose every
 * seller felt they had to write. */
export function ConditionCard({ w }) {
  const [noteFocus, setNoteFocus] = useState(false);
  const note = w.form.condition_description || "";
  const uid = useId();
  const ai = useAiSuggestions(w);
  const problem = problemOf(w, ["condition"],
    !w.form.condition ? "Pick the item's condition." : "");
  return (
    <Section
      id="condition" title="Condition"
      hint="Asked the way eBay asks it. The note is what a buyer should know — a mark, a missing button, a repair."
      state={w.completion.condition}
      flagged={w.fixTarget === "condition"}
    >
      <div className="flex flex-col gap-4">
        <AiSuggestion ai={ai} field="condition" what="condition" id={`${uid}-ai`} />
        <div className="grid sm:grid-cols-3 gap-4">
          <ConditionPicker
            conditions={w.categoryMeta.conditions}
            /* When the lookup could not run, the list is the generic one,
               not eBay's for this category — so a pick that looks fine
               here can still come back as error 25021 at publish. The
               picker says so beside the field. */
            checked={w.categoryMeta.conditionsChecked !== false}
            condition={w.form.condition}
            descriptors={w.form.condition_descriptors}
            fixLevel={w.fixLevel("condition")}
            problem={problem}
            describedBy={ai.level("condition") ? `${uid}-ai` : undefined}
            onChange={({ condition, condition_descriptors }) => {
              if (condition !== w.form.condition) ai.seen("condition");
              w.set("condition", condition);
              w.set("condition_descriptors", condition_descriptors);
            }}
          />
        </div>
        <Field label="Condition note" hint="(optional)"
          help="What a buyer should know before they commit — a mark, a missing button, a repair.">
          <Textarea
            rows={noteFocus || note.length > 60 ? 3 : 1}
            value={note}
            placeholder="e.g. Light scuff on the left heel, otherwise clean"
            onFocus={() => setNoteFocus(true)}
            onBlur={() => setNoteFocus(false)}
            onChange={(e) => w.set("condition_description", e.target.value)}
            className="min-h-11 touch:min-h-12 py-2.5"
          />
        </Field>
      </div>
    </Section>
  );
}

/* The category, as a line: the path eBay files the item under, its leaf
 * in bold, and a pencil.
 *
 * The old card had three boxes -- a free-text label, a numeric eBay id and
 * a store shelf -- and a "Suggest categories" button under them. The id was
 * the field a seller could not possibly know and the label was one eBay
 * never reads; both exist only to carry what the picker chooses. So the
 * line shows the path, the pencil swaps in the picker (the same list the
 * draft cards use, CategorySuggestList, with a search box for a category
 * the title alone does not reach), and the number is read-only under More
 * options for anyone who needs to quote it. The store shelf moved there too:
 * it is a different question (where this lives in the seller's own store),
 * and most sellers have no store. */
/* Escape folds an inline disclosure (LISTING_REDESIGN.md, "Keyboard") and
 * hands focus back to the control that opened it, so the keyboard lands
 * where it left off rather than on the body. */
function useReturnFocus(open, ref) {
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) ref.current?.focus();
    wasOpen.current = open;
  }, [open, ref]);
}

function escapeTo(close) {
  return (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
}

export function CategoryCard({ w }) {
  const s = w.catSuggestions;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const lineRef = useRef(null);
  useReturnFocus(open, lineRef);
  const path = (w.form.category_suggestion || "").trim();
  const parts = path.split(">").map((x) => x.trim()).filter(Boolean);
  const leaf = parts.pop() || "";
  const id = String(w.form.category_id || "").trim();
  const missing = !id;
  // The blocker ring, on the line itself: there is no input to wear it.
  const level = w.fixLevel("category");
  const uid = useId();
  const ai = useAiSuggestions(w);
  // An empty line already says "No category yet -- pick one", with an icon;
  // the words under it are for the other blockers (an id that is not
  // eBay's) and for the moment the seller is sent here.
  const problem = problemOf(w, ["category"],
    missing ? "Pick a category: eBay files every listing under one." : "");
  const showProblem = problem && (!missing || problem.level === "true");
  const shown = parts.length ? [...parts, leaf].join(" › ") : (leaf || `Category #${id}`);

  const openPicker = () => {
    setOpen(true);
    w.suggestCategories();
  };
  const choose = (c) => {
    ai.seen("category");
    w.chooseCategory(c);
    setOpen(false);
    setSearch("");
  };
  const runSearch = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (search.trim()) w.suggestCategories(search);
  };

  return (
    <Section
      id="category" title="Category"
      hint="Where eBay files it — the category decides which details eBay asks for"
      state={w.completion.category} flagged={w.fixTarget === "category"}
    >
      {open ? (
        <CategorySuggestList
          sugg={s}
          currentId={id}
          onChoose={choose}
          onClose={() => { setOpen(false); setSearch(""); }}
        >
          {/* Reaching past the title's own matches: type what the item is
              and press Enter. */}
          <Input
            value={search}
            placeholder="Search eBay's categories…"
            aria-label="Search eBay categories"
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={runSearch}
            className="mb-1"
          />
        </CategorySuggestList>
      ) : (
        <div className="flex flex-col gap-1.5">
        <AiSuggestion ai={ai} field="category" what="category" id={`${uid}-ai`} />
        <button
          ref={lineRef}
          type="button"
          onClick={openPicker}
          data-fix={level || undefined}
          data-category-line
          // The visible words are the start of the name (a voice-control
          // user says what they see); "change" says what the tap does.
          aria-label={missing ? undefined : `Category: ${shown} — change`}
          aria-invalid={level === "true" || undefined}
          aria-describedby={[showProblem && `${uid}-problem`,
            ai.level("category") && `${uid}-ai`].filter(Boolean).join(" ") || undefined}
          className={cn(
            "w-full min-h-12 flex items-center gap-2 text-left rounded-input border px-3.5 py-2.5",
            "cursor-pointer transition-colors duration-150 hover:border-line-strong hover:bg-bg-sunken/60",
            level === "true" ? "border-error-ink ring-2 ring-error/25"
              : level === "warn" || missing ? "border-warning-ink ring-2 ring-warning/25"
                : "border-line-control",
          )}
        >
          {missing && <AlertTriangle size={16} className="shrink-0 text-warning-ink" aria-hidden />}
          <span className={cn("min-w-0 flex-1 text-14 leading-snug",
            missing ? "text-warning-ink font-semibold" : "text-ink")}>
            {missing ? (
              "No category yet — pick one"
            ) : parts.length ? (
              <>
                <span className="text-ink-secondary">
                  {parts.map((p) => <span key={p}>{p}<span aria-hidden> › </span></span>)}
                </span>
                <strong className="font-bold">{leaf}</strong>
              </>
            ) : (
              <strong className="font-bold">{leaf || `Category #${id}`}</strong>
            )}
          </span>
          <Pencil size={16} className="shrink-0 text-ink-secondary" aria-hidden />
        </button>
        <FieldProblem id={`${uid}-problem`} level={showProblem ? problem.level : undefined}>
          {problem?.text}
        </FieldProblem>
        </div>
      )}
    </Section>
  );
}

// The server's RETAIL_FLOOR_RATIO (backend/main.py): the fraction of an item's
// own printed retail price below which a NEW listing is raised and the seller
// is told. Mirrored here so the warning colour on the ratio line means the
// same thing as the note the draft arrives carrying, rather than being a
// second, quieter opinion at a different number.
const RETAIL_FLOOR = 0.45;


export function PricingCard({ w }) {
  const p = w.priceData;
  // Taking a number off the market makes it THIS listing's price, so it lands
  // on a .99 like every other price the app chooses (lib/charmPrice, mirroring
  // backend money.charm_price). A price typed into the field above is the
  // seller's and passes through untouched.
  const applyPrice = (amount) => {
    const price = charmPrice(amount);
    if (price !== null) w.set("price", price.toFixed(2));
  };
  const currency = w.form.currency || "USD";
  const fmt = normalizeFormat(w.form.listing_format);
  const isAuction = isAuctionFormat(fmt);
  // A PLAIN auction has no `price` at all — eBay never reads that field for
  // the format (lib/listingFormat), so every comp row here used to write a
  // number into a box the listing does not have, and the one field an auction
  // actually needs was the one the market data never reached. On that format
  // the comps are evidence, not buttons: what a comparable item sells for is
  // not where to open the bidding (see the opener row below).
  const compsApply = fmt !== AUCTION;
  // The opening bid eBay's own comps recommend, already charm-floored by the
  // server (services/pricing.auction_start). Applied to the starting bid,
  // never to `price`.
  const opener = p?.auction || null;
  const applyOpener = () => {
    if (opener) w.set("auction_start_price", Number(opener.start_price).toFixed(2));
  };
  // Three of the fields below cannot be changed once eBay has the listing:
  // format, starting bid and auction length are all absent from
  // services/ebay_trading.REVISABLE_FIELDS, because eBay does not revise
  // them. They stayed editable here, so a seller could switch a live Buy It
  // Now to an auction, save, be told the listing was updated, and find it
  // still a Buy It Now on eBay -- the app's own origin badge already says
  // this is impossible ("the format ... can't be changed after publishing").
  // Shown, and locked, instead of silently ignored.
  const settled = w.isLive;
  const settledWhy = "Format, starting bid and auction length were set when "
    + "this went live on eBay, and eBay can't change them on a listing it's "
    + "already showing. End it and relist to sell it another way.";

  const uid = useId();
  const ai = useAiSuggestions(w);
  const prefs = usePrefs();
  // What is wrong with each price field, in words under it. A quantity
  // under 1 is a price-card blocker too (blockers.js), but it rang the price
  // field, which was fine: the ring goes on the field that is actually wrong
  // and the words say where the other one is.
  const startIssue = isAuction ? problemOf(w, ["price"],
    !(Number(w.form.auction_start_price) > 0) ? "Enter a starting bid: an auction needs one." : "") : null;
  const priceIssue = !isAuction ? problemOf(w, ["price"],
    !(Number(w.form.price) > 0) ? "Enter the price you're asking." : "")
    : fmt === "AUCTION_BIN" ? problemOf(w, ["bin_price"],
      "Enter a Buy It Now price: this format needs one as well as a starting bid.") : null;
  const quantityIssue = problemOf(w, ["quantity"],
    "Quantity must be at least 1. It's under More options.");
  // eBay named the price (or the seller was sent here) and no rule of ours
  // says which field: the ring goes where it always went. So it does for a
  // caller that hands the card no blocker list at all (the card-level ring
  // is all it has).
  const unnamed = !Array.isArray(w.blockers) ? w.fixLevel("price")
    : w.fixTarget === "price" && !startIssue && !priceIssue && !quantityIssue
      ? "true" : undefined;
  const offersOn = !settled && fmt === "FIXED_PRICE" && !!prefs?.allow_offers;
  const offerNote = offersOn ? bestOfferNote(prefs, Number(w.form.price)) : "";
  const describe = (...ids) => ids.filter(Boolean).join(" ") || undefined;

  // The comps live under a disclosure on the price row rather than behind
  // a "Check market price" button with its results stacked under the whole
  // card. Closed until there is something to show; opens itself the moment
  // a lookup answers (state adjusted on the transition, so the rows are in
  // the same commit as the data); a seller can fold it again. Pressing it
  // with nothing loaded runs the lookup.
  const [compsOpen, setCompsOpen] = useState(!!p);
  const [prevP, setPrevP] = useState(p);
  if (p !== prevP) {
    setPrevP(p);
    if (p) setCompsOpen(true);
  }
  const toggleComps = () => {
    if (!p) { setCompsOpen(true); w.checkMarketPrice(); return; }
    setCompsOpen((o) => !o);
  };
  const compsRef = useRef(null);
  useReturnFocus(compsOpen && !!p, compsRef);
  const view = p && !p.loading && !p.error ? priceView(p) : null;
  const lead = (p?.sources || [])[0];
  const compsHead = !p ? "Check market price"
    : p.loading ? "Finding comparable listings…"
      : p.error ? "Couldn't check the market"
        : view?.kind !== "estimate" ? "No comparable listings found"
          : lead ? `Comps · $${lead.estimate} median of ${lead.count} listings`
            : "Market price";

  return (
    <Section
      id="price" title="Price"
      hint="Buy It Now, auction, or both — check live comps so you never guess"
      state={w.completion.price}
      flagged={w.fixTarget === "price"}
    >
      <div className="flex flex-col gap-4">
        <AiSuggestion ai={ai} field="price" what="price" id={`${uid}-ai`} />
        {/* The same three the draft cards offer, with the same names (see
            lib/listingFormat). What the chosen one means is written under
            them -- "Both" cannot say it in one word -- because it is the
            selling consequence of the choice (decision D1), and on a live
            listing the reason the three are locked is written there instead.

            Not wrapped in <Field>: that renders a <label>, and a label
            hands every click inside it to its first control -- so tapping
            the heading switched the listing to Buy It Now. The heading is
            drawn the way Field draws one, over a named group. */}
        <div className="flex flex-col gap-1.5 min-w-0">
          <span id={`${uid}-format`} className="text-13 font-semibold text-ink">
            Selling format
          </span>
          <div role="group" aria-labelledby={`${uid}-format`}
            aria-describedby={`${uid}-format-note`} className={cn(
              "inline-flex w-full sm:w-auto rounded-input border border-line-control p-0.5 bg-bg-sunken",
              settled && "opacity-60",
            )}>
            {LISTING_FORMATS.map(([val, lbl]) => (
              <button
                key={val} type="button" onClick={() => w.set("listing_format", val)}
                aria-pressed={fmt === val}
                disabled={settled}
                className={cn(
                  "flex-1 sm:flex-none inline-flex items-center justify-center gap-1",
                  "px-3.5 touch:px-2 h-9 touch:h-12 rounded-[9px] text-13 font-semibold",
                  "whitespace-nowrap transition-colors duration-150",
                  settled ? "cursor-not-allowed" : "cursor-pointer",
                  fmt === val ? "bg-card text-ink shadow-card" : "text-ink-secondary",
                  !settled && fmt !== val && "hover:text-ink",
                )}
              >
                {/* The chosen one is ticked as well as lifted: a shadow
                    alone is a difference of colour. */}
                {fmt === val && <Check size={14} strokeWidth={2.5} aria-hidden />}
                {lbl}
              </button>
            ))}
          </div>
          <p id={`${uid}-format-note`} className="text-13 leading-snug text-ink-secondary"
            data-format-note>
            {settled ? settledWhy : FORMAT_HELP[fmt]}
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
          {isAuction && (
            <Field label={`Starting bid (${currency})`} hint={settled ? undefined : <Required />}
              className={cn(startIssue && "col-span-2 sm:col-span-1")}>
              <Input
                type="number" step="0.01" min="0" inputMode="decimal"
                value={w.form.auction_start_price}
                needsFix={settled ? undefined : (startIssue?.level || unnamed)}
                /* Not editable on a live auction: bids may already be against
                   it, and the revise leaves StartPrice alone (see
                   build_revise_item). The Buy It Now beside it still is. The
                   reason is the line under the format, which this points at. */
                disabled={settled}
                aria-required={settled ? undefined : "true"}
                aria-invalid={startIssue?.level === "true" || undefined}
                aria-describedby={describe(startIssue && `${uid}-start-problem`,
                  settled && `${uid}-format-note`, ai.level("price") && `${uid}-ai`)}
                onChange={(e) => { ai.seen("price"); w.set("auction_start_price", e.target.value); }}
              />
              <FieldProblem id={`${uid}-start-problem`} level={startIssue?.level}>
                {startIssue?.text}
              </FieldProblem>
            </Field>
          )}
          {(!isAuction || fmt === "AUCTION_BIN") && (
            <Field
              label={isAuction ? `Buy It Now (${currency})` : `Price (${currency})`}
              hint={<Required />}
              className={cn((priceIssue || offerNote) && "col-span-2 sm:col-span-1")}
              note={offerNote || undefined}
              help={"A price we pick for you lands on the nearest .99 — an item "
                + "the AI values at $25 is drafted at $24.99, and tapping a "
                + "comparable listing below does the same. Type any price you "
                + "like; what you type is what goes out."}>
              <Input
                type="number" step="0.01" min="0" inputMode="decimal"
                value={w.form.price}
                needsFix={priceIssue?.level || (!startIssue ? unnamed : undefined)}
                aria-required="true"
                aria-invalid={priceIssue?.level === "true" || undefined}
                aria-describedby={describe(priceIssue && `${uid}-price-problem`,
                  !isAuction && ai.level("price") && `${uid}-ai`)}
                onChange={(e) => { ai.seen("price"); w.set("price", e.target.value); }}
              />
              <FieldProblem id={`${uid}-price-problem`} level={priceIssue?.level}>
                {priceIssue?.text}
              </FieldProblem>
            </Field>
          )}
          {/* The chosen duration used to be discarded: every auction went out
              as Days_7 whatever this said. It is sent now — and eBay charges
              an auction-length fee for the 10-day option, so the one choice
              that costs money says so, in view. Only on the formats that
              take bids; quantity, which took this cell on a Buy It Now, is
              under More options with the other fields most listings leave
              alone. */}
          {isAuction && (
            <Field label="Duration"
              note={!settled && w.form.auction_duration === "DAYS_10"
                ? "eBay charges an extra fee for a 10-day auction." : undefined}>
              <Select value={w.form.auction_duration}
                disabled={settled}
                aria-describedby={settled ? `${uid}-format-note` : undefined}
                onChange={(e) => w.set("auction_duration", e.target.value)}>
                {AUCTION_DURATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </Select>
            </Field>
          )}
          {/* Optional cost basis — auto-read from a RESALE sticker (thrift,
              consignment) when the photos showed one, or typed in Shop Mode.
              Never required; powers profit once sold. Beside the price on
              purpose: the seller's call (LISTING_REDESIGN.md). */}
          <Field
            label={`You paid (${currency})`}
            hint="(optional)"
            help="What it cost you — used to show your profit when it sells."
          >
            <Input
              type="number" step="0.01" min="0" inputMode="decimal"
              placeholder="optional"
              value={w.form.purchase_price}
              onChange={(e) => w.set("purchase_price", e.target.value)}
            />
          </Field>
        </div>
        {quantityIssue && (
          <FieldProblem level={quantityIssue.level}>{quantityIssue.text}</FieldProblem>
        )}
        {/* What fraction of retail this is listed at. The tag price itself
            is edited under More options; the judgment it supports belongs
            here, beside the price it is a judgment on. Shown only when both
            numbers exist, because that ratio is the whole judgment on a new
            item and it is the one nobody was making: a tagged piece drafted
            at a third of its tag reads as a bargain until you see the 38%.
            RETAIL_FLOOR is the server's own RETAIL_FLOOR_RATIO (main.py) —
            the line under which it raises a new item's price and says so, so
            the colour here means the same thing the note there does. */}
        {w.form.retail_price !== "" && Number(w.form.retail_price) > 0
          && Number(w.form.price) > 0 && (
          <p className="text-13 text-ink-secondary -mt-1">
            That is{" "}
            <strong className={Number(w.form.price)
              < Number(w.form.retail_price) * RETAIL_FLOOR
              ? "text-warning-ink" : "text-ink"}>
              {Math.round(Number(w.form.price) / Number(w.form.retail_price) * 100)}%
            </strong>{" "}
            of the ${Number(w.form.retail_price).toFixed(2)} on the tag.
          </p>
        )}
        {/* Only ever a FORECAST here: a sold listing opens as an archive
            (SoldArchive), which does the same sum against what it actually
            went for. */}
        {w.form.purchase_price !== "" && Number(w.form.price) > 0 && (
          <p className="text-13 text-ink-secondary -mt-1">
            Potential profit at this price:{" "}
            <strong className={Number(w.form.price) - Number(w.form.purchase_price) >= 0
              ? "text-success-ink" : "text-warning-ink"}>
              ${(Number(w.form.price) - Number(w.form.purchase_price)).toFixed(2)}
            </strong>{" "}
            before fees & shipping.
          </p>
        )}

        {/* The comps, under a disclosure line. */}
        <div className="flex flex-col gap-2" data-comps
             onKeyDown={compsOpen && p ? escapeTo(() => setCompsOpen(false)) : undefined}>
          <button
            ref={compsRef}
            type="button"
            onClick={toggleComps}
            aria-expanded={compsOpen}
            className={cn(
              "inline-flex items-center gap-1.5 self-start min-h-12 -my-2 pr-2 text-13 font-semibold cursor-pointer",
              "text-blue-ink hover:underline underline-offset-2",
            )}
          >
            {p?.loading
              ? <Loader2 size={15} className="animate-spin" aria-hidden />
              : <TrendingUp size={15} aria-hidden />}
            {compsHead}
            {p && !p.loading && (
              <ChevronDown size={15} aria-hidden
                className={cn("transition-transform duration-200", compsOpen && "rotate-180")} />
            )}
          </button>
          {compsOpen && p && (
            p.loading ? <AIStatusInline message="Finding comparable listings…" />
            : p.error ? <p className="text-sm text-ink-secondary">{p.error}</p>
            : view.kind !== "estimate" ? (
              // "We couldn't check" and "the market has nothing like this"
              // are different answers; the second one also tells the seller
              // to rewrite a title that was never the problem. See
              // lib/priceLookup.
              <p className="text-sm text-ink-secondary">{view.message}</p>
            ) : (
              <div className="flex flex-col gap-2">
                {/* WHERE TO OPEN, before what it is worth.
                    An auction is started, not priced, and the two are
                    different numbers: the comps below say what a comparable
                    item fetches, and a no-reserve auction opened there gets
                    no bids at all — while one opened at a dollar on an item
                    nobody is hunting for sells for a dollar, because the
                    sale ends at the floor when only one bidder turns up. The
                    server works the opener out from the same measurement
                    (services/pricing.auction_start: how DEEP the market is
                    decides how far under it is safe to open) and says so in
                    `basis`, so the seller can overrule it on purpose. Only
                    on the formats that take bids, and only before eBay has
                    the listing — a live auction's starting bid is not
                    revisable. */}
                {isAuction && opener && !settled && (
                  <SuggestionRow
                    chosen={Number(w.form.auction_start_price) === opener.start_price}
                    onClick={() => { ai.seen("price"); applyOpener(); }}
                    left={
                      <>
                        <strong>{opener.label}</strong> — {opener.basis} Open the
                        bidding at ${opener.start_price?.toFixed(2)}.
                      </>
                    }
                    right={`$${opener.start_price?.toFixed(2)}`}
                  />
                )}
                {(p.sources || []).map((src) => (
                  <div key={src.label} className="flex flex-col gap-2">
                    {/* Sold or asking, said on every source: what a thing
                        SOLD for and what sellers are ASKING for it are
                        different evidence, and the median line alone did
                        not say which it was. */}
                    <p className="flex items-center gap-1.5 text-13 font-semibold text-ink">
                      <span className={cn("rounded-full px-2 py-0.5 text-12 font-bold",
                        src.sold_data ? "bg-success-soft text-success-ink" : "bg-bg-sunken text-ink-secondary")}>
                        {src.sold_data ? "Sold prices" : "Asking prices"}
                      </span>
                      <span className="min-w-0">{src.label}</span>
                    </p>
                    {/* The row REPORTS the market (the median, as measured)
                        and APPLIES a price (that median on the nearest .99).
                        Rounding the reported figure instead would misstate
                        the data; not rounding the applied one puts a
                        whole-dollar price on the listing, which is the thing
                        this rule exists to stop. */}
                    <SuggestionRow
                      chosen={compsApply && Number(w.form.price) === charmPrice(src.estimate)}
                      onClick={compsApply ? () => { ai.seen("price"); applyPrice(src.estimate); } : undefined}
                      left={
                        <>
                          Median of {src.count} {src.sold_data ? "sold" : "listed"}
                          {" "}(typical ${src.low}–${src.high}).
                          {compsApply
                            ? <> Price it at ${charmPrice(src.estimate)?.toFixed(2)}.</>
                            : <> This is what the item is worth, not where to start the bidding.</>}
                        </>
                      }
                      right={`$${src.estimate}`}
                    />
                    {(src.sample || []).map((c, i) => (
                      <SuggestionRow
                        key={i}
                        chosen={compsApply && Number(w.form.price) === charmPrice(c.price)}
                        onClick={compsApply ? () => { ai.seen("price"); applyPrice(c.price); } : undefined}
                        href={c.url}
                        hrefLabel={`See “${c.title}” on eBay`}
                        left={
                          <>
                            {c.title}
                            {c.condition && <em className="text-ink-secondary"> ({c.condition})</em>}
                            {compsApply && (
                              <span className="block text-13 text-ink-secondary">
                                Price it at ${charmPrice(c.price)?.toFixed(2)}.
                              </span>
                            )}
                          </>
                        }
                        right={`$${c.price}`}
                      />
                    ))}
                    {src.search_url && (
                      <a
                        href={src.search_url} target="_blank" rel="noopener noreferrer"
                        className="self-start min-h-12 -my-1 text-sm font-semibold text-blue-ink inline-flex items-center gap-1"
                      >
                        See all comparable listings on eBay <ExternalLink size={14} aria-hidden />
                      </a>
                    )}
                  </div>
                ))}
                {!p.suggestion?.sold_data && (
                  <p className="text-13 text-ink-secondary">
                    Asking prices, not sold prices.
                  </p>
                )}
                <button
                  type="button" onClick={w.checkMarketPrice}
                  className="self-start min-h-12 -my-1 pr-2 text-13 font-semibold text-ink-secondary hover:text-ink cursor-pointer underline underline-offset-2"
                >
                  Check again
                </button>
              </div>
            )
          )}
        </div>
      </div>
    </Section>
  );
}

/* What Best Offer does to this listing, in the seller's own money at this
 * price, when their account turns it on for new fixed-price listings
 * (Account settings, "Allow offers on new listings"). The limits are a
 * percentage of the asking price, so the note re-reads as the price moves. */
function bestOfferNote(prefs, price) {
  const accept = Number(prefs?.best_offer_auto_accept_pct) || 0;
  const decline = Number(prefs?.best_offer_auto_decline_pct) || 0;
  const head = "Best Offer is on (Account settings): buyers can offer less, "
    + "and you choose whether to take it.";
  if (!(price > 0) || (!accept && !decline)) return head;
  const parts = [];
  if (accept) parts.push(`$${(price * accept / 100).toFixed(2)} and up is accepted for you`);
  if (decline) parts.push(`under $${(price * decline / 100).toFixed(2)} is declined for you`);
  return `${head} At this price, ${parts.join("; ")}.`;
}

// Weight caps (oz) for services that silently kill a publish, mirrored from
// the backend preflight so the warning shows the moment the weight is typed.
// Mirrors SERVICE_WEIGHT_CAPS_OZ in backend/services/preflight.py — keep the
// two in step. This copy exists so the Shipping card can warn as you type,
// but preflight (and eBay) are the authority, and a client list that quietly
// falls behind the server's is worse than no warning: it says "looks fine"
// about a package eBay will reject.
const SERVICE_CAPS_OZ = [
  ["standardenvelope", 3, "eBay Standard Envelope"],
  ["firstclass", 15.9, "USPS First Class"],
  ["uspsground", 70 * 16, "USPS Ground Advantage"],
  ["mediamail", 70 * 16, "USPS Media Mail"],
];

function capIssueFor(services, weightOz) {
  if (!weightOz) return null;
  for (const code of services || []) {
    // Same normalization as the server's service_cap(): underscores AND
    // spaces out, so "USPS First Class" and "USPS_FirstClass" both match.
    const c = code.toLowerCase().replaceAll("_", "").replaceAll(" ", "");
    for (const [frag, cap, name] of SERVICE_CAPS_OZ) {
      if (c.includes(frag) && weightOz > cap) {
        const prettyCap = cap < 16 ? `${cap} oz` : `${+(cap / 16).toFixed(0)} lb`;
        return `${name} maxes out at ${prettyCap} — this package is ${+weightOz.toFixed(1)} oz. Pick a different service or eBay will reject the publish.`;
      }
    }
  }
  return null;
}

// The business policy's name for one of the three slots, or "not set".
function policyName(data, key, field) {
  return ((data?.policies?.[key] || []).find((p) => p.id === data?.selected?.[field]) || {}).name
    || "not set";
}

/* How it ships, as one sentence: the shipping policy this listing goes out
 * with (its own override, else the account default), the returns and
 * payment policies beside it, and "change".
 *
 * The policy dropdown used to be the whole lower half of the card, and the
 * policy names sat on the Publish card at the bottom of the page where
 * nobody read them until a refusal sent them looking. Most listings ship
 * on the account default and never touch this; the sentence says what will
 * happen, and the dropdown appears only for the seller who presses change.
 * The weight-cap and orphaned-policy warnings stay exactly as they were:
 * both name a publish eBay will refuse. */
function ShippingLine({ w }) {
  const { connected, policies, accountDefaultId } = useFulfillmentPolicies();
  const { policiesData, openSettings } = useApp();
  const [changing, setChanging] = useState(false);
  const changeRef = useRef(null);
  useReturnFocus(changing, changeRef);
  const override = w.form.fulfillment_policy_id || "";
  const chosen = override || accountDefaultId;
  const orphaned = usePolicyIsOrphaned(override);

  if (!connected) return null;

  const policy = policies.find((p) => p.id === chosen);
  // Weight caps come off the policy that will actually be used, so an
  // override naming a policy this account doesn't have has no services to
  // check — the orphan warning below is the thing to say instead.
  const services = policy?.services || [];
  const weightOz = (parseFloat(w.form.package_weight_lb) || 0) * 16
    + (parseFloat(w.form.package_weight_oz) || 0);
  const capIssue = capIssueFor(services, weightOz);
  // The other two policies, named only when they are set: "returns: not
  // set" is a Settings problem, and the blockers say so when it matters.
  const returns = policyName(policiesData, "return", "return_policy_id");
  const payment = policyName(policiesData, "payment", "payment_policy_id");
  const also = [
    returns !== "not set" && `${returns} returns`,
    payment !== "not set" && `${payment} payment`,
  ].filter(Boolean);

  return (
    <div className="flex flex-col gap-3" data-shipping-line>
      <p className="text-14 text-ink flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <Truck size={15} className="text-ink-faint shrink-0" aria-hidden />
        <span>
          Ships with{" "}
          <strong className="font-semibold">
            {policy ? policy.name : orphaned ? "a policy this account doesn’t have" : "your account default"}
          </strong>
          {policy?.summary && <span className="text-ink-secondary"> ({policy.summary})</span>}
          {!override && policy && <span className="text-ink-faint"> · account default</span>}
        </span>
        {also.length > 0 && (
          <span className="text-ink-secondary">· {also.join(" · ")}</span>
        )}
        <button
          ref={changeRef}
          type="button"
          onClick={() => setChanging((c) => !c)}
          aria-expanded={changing}
          className="text-blue-ink font-semibold cursor-pointer hover:underline"
        >
          {changing ? "done" : "change"}
        </button>
      </p>
      {changing && (
        <div className="flex flex-col gap-2 max-w-md" onKeyDown={escapeTo(() => setChanging(false))}>
          <Field
            label="Shipping policy"
            help="The eBay shipping policy this listing goes out with — it's what decides the carrier service. Leave it on Default to follow Settings; USPS Ground Advantage is the cheapest for most packages, up to 70 lb."
          >
            <ShippingPolicySelect
              value={w.form.fulfillment_policy_id}
              onChange={(id) => w.set("fulfillment_policy_id", id)}
            />
          </Field>
          <button
            type="button"
            onClick={() => openSettings("shipping")}
            className="self-start text-13 font-semibold text-blue-ink cursor-pointer hover:underline"
          >
            Edit your policies in Settings
          </button>
        </div>
      )}
      {orphaned && (
        <p className="text-13 font-medium text-warning-ink flex gap-1.5" role="alert">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" aria-hidden />
          This shipping policy isn’t on your eBay account — pick another, or
          Default.
        </p>
      )}
      {capIssue && (
        <p className="text-13 font-medium text-warning-ink flex gap-1.5" role="alert">
          <AlertTriangle size={15} className="shrink-0 mt-0.5" aria-hidden /> {capIssue}
        </p>
      )}
    </div>
  );
}

export function ShippingCard({ w }) {
  return (
    <Section
      id="shipping" title="Shipping"
      hint="eBay needs a weight to publish. The box size is under More options."
      state={w.completion.shipping}
      flagged={w.fixTarget === "weight" || w.fixTarget === "shipping"}
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-4 max-w-md">
          <Field label="Weight — lb">
            <Input
              type="number" min="0" step="1" inputMode="numeric"
              value={w.form.package_weight_lb}
              needsFix={w.fixLevel("weight")}
              onChange={(e) => w.set("package_weight_lb", e.target.value)}
            />
          </Field>
          <Field label="Weight — oz">
            <Input
              type="number" min="0" max="15" step="0.1" inputMode="decimal"
              value={w.form.package_weight_oz}
              needsFix={w.fixLevel("weight")}
              onChange={(e) => w.set("package_weight_oz", e.target.value)}
            />
          </Field>
        </div>
        <ShippingLine w={w} />
      </div>
    </Section>
  );
}

/* The description: three lines of it and "Edit", until the seller wants
 * the whole thing.
 *
 * The AI drafts a full SEO body -- several hundred words in labelled
 * sections -- and most sellers never change a word of it. An 18-row box
 * made it the tallest thing on the page. It opens itself when a refusal or
 * a fix-it target names the description (state adjusted on the transition,
 * so the box is in the same commit as the flag), and stays open once the
 * seller has opened it. */
export function DescriptionCard({ w }) {
  const refused = issuesFor(w.publishResult, "description");
  const wants = w.fixTarget === "description" || refused.length > 0;
  const [open, setOpen] = useState(wants);
  const [prevWants, setPrevWants] = useState(wants);
  if (wants !== prevWants) {
    setPrevWants(wants);
    if (wants) setOpen(true);
  }
  const text = w.form.description || "";
  return (
    <Section
      id="description" title="Description"
      hint="The story buyers read before they commit. eBay doesn't require one — the title stands in."
      state={w.completion.description} flagged={w.fixTarget === "description"}
      expand={refused.length > 0}
    >
      {open ? (
        <div className="flex flex-col gap-3">
          <Textarea
            rows={14}
            value={text}
            needsFix={w.fixTarget === "description"}
            onChange={(e) => w.set("description", e.target.value)}
            autoFocus={!wants}
          />
          {/* Error 240 says "title AND/OR description", and the description
              is where a payment method, a phone number or a guarantee
              actually gets typed. Scanning only the title would leave half
              of it. */}
          <RiskyWordNotes text={text} field="description" />
          <Button variant="ghost" size="sm" className="self-start" onClick={() => setOpen(false)}>
            <ChevronDown size={15} className="rotate-180" aria-hidden /> Collapse
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {text.trim() ? (
            <p
              className="text-14 text-ink-secondary leading-relaxed whitespace-pre-line line-clamp-3"
              data-description-preview
            >
              {text}
            </p>
          ) : (
            <p className="text-14 text-ink-faint">No description yet.</p>
          )}
          <Button variant="ghost" size="sm" className="self-start" onClick={() => setOpen(true)}
            aria-label={text.trim() ? "Edit the description" : "Write a description"}>
            <Pencil size={14} aria-hidden /> {text.trim() ? "Edit" : "Write one"}
            <ChevronRight size={15} aria-hidden />
          </Button>
        </div>
      )}
    </Section>
  );
}

// Promoted Listings — mirrors eBay's Promoted Listings Standard: a slider to
// pick an ad rate, charged only when the item sells through the promotion.
const PROMO_MIN = 2;
const PROMO_MAX = 20;
// Starting rate when the seller turns Promote on by hand. On the automatic
// path (auto-promote at publish) the rate is left at 0, which tells the server
// to use eBay's own recommendation for the listing and fall back to this.
const PROMO_SUGGESTED = 10;

// The Promoted Listings controls, as a block inside More options: the
// switch, and the ad-rate slider once it is on.
function PromoteOptions({ w }) {
  const { ebay } = useApp();
  const on = !!w.form.promote;
  const rate = Number(w.form.ad_rate_percent) || 0;
  const price = Number(w.form.price) || 0;
  const fee = price > 0 && rate > 0 ? (price * rate) / 100 : 0;
  // The fee is a percentage of THIS listing's price, so it is in this
  // listing's money. The price fields label themselves with it; this one
  // was formatting a pound fee with a dollar sign.
  const currency = w.form.currency || "USD";

  const toggle = () => {
    if (on) { w.set("promote", false); return; }
    w.set("promote", true);
    if (!rate) w.set("ad_rate_percent", PROMO_SUGGESTED);
  };

  return (
    <div className="flex flex-col gap-4" data-promote>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="font-semibold text-ink text-14">Promote this listing</p>
        </div>
        <button
          type="button" role="switch" aria-checked={on} onClick={toggle}
          aria-label="Promote this listing"
          className={cn(
            "relative shrink-0 h-7 w-12 rounded-full transition-colors duration-200 cursor-pointer",
            on ? "bg-blue" : "bg-line-strong",
          )}
        >
          <span className={cn(
            "absolute top-0.5 left-0.5 size-6 rounded-full bg-white shadow-card transition-transform duration-200",
            on && "translate-x-5",
          )} />
        </button>
      </div>

      {on && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2 }}
          className="flex flex-col gap-3"
        >
          <div className="flex items-end justify-between gap-4">
            <div>
              <p className="text-13 font-medium text-ink-secondary">Ad rate</p>
              <p className="font-display text-30 font-bold text-ink tabular-nums leading-none mt-1">
                {/* Fredoka has no tabular figures, so the digits change width
                    as the slider steps. Reserve the widest value's box
                    ("20.0") to keep the % from dancing mid-drag. */}
                <span className="inline-block min-w-[1.95em]">{rate.toFixed(1)}</span>
                <span className="text-lg align-top">%</span>
              </p>
            </div>
            <div className="text-right">
              {fee > 0 ? (
                <>
                  <p className="text-13 font-medium text-ink-secondary">Fee if it sells</p>
                  <p className="font-display text-lg font-bold text-blue-ink tabular-nums mt-1">≈ {formatMoney(fee, currency)}</p>
                </>
              ) : (
                <p className="text-13 text-ink-faint">Set a price to preview the fee</p>
              )}
            </div>
          </div>

          <div>
            <input
              type="range" min={PROMO_MIN} max={PROMO_MAX} step={0.5} value={rate}
              onChange={(e) => w.set("ad_rate_percent", parseFloat(e.target.value))}
              className="w-full accent-blue cursor-pointer h-2"
              aria-label="Ad rate percentage"
            />
            <div className="flex justify-between items-center text-11 text-ink-faint mt-1 tabular-nums">
              <span>{PROMO_MIN}%</span>
              <button
                type="button" onClick={() => w.set("ad_rate_percent", PROMO_SUGGESTED)}
                className="font-semibold text-blue-ink hover:underline cursor-pointer"
              >
                Suggested {PROMO_SUGGESTED}%
              </button>
              <span>{PROMO_MAX}%</span>
            </div>
          </div>

          {!ebay.connected && (
            <p className="text-13 font-medium text-warning-ink flex gap-1.5" role="note">
              <AlertTriangle size={15} className="shrink-0 mt-0.5" aria-hidden />
              Connect eBay to run the promotion.
            </p>
          )}
        </motion.div>
      )}
    </div>
  );
}

/* More options: everything most listings never touch, behind one fold.
 *
 * Quantity, the subtitle, the brand, the store shelf, the price on the tag,
 * the box size, promotion, and the eBay category number -- each used to be
 * a row on one of the cards, where it cost the same attention as the price.
 * The AI fills them or the account defaults cover them, and the summary
 * line beside the heading says what is set so nobody opens this to find
 * out. Nothing in here can block a publish, which is why it can be shut. */
export function MoreOptions({ w }) {
  const f = w.form;
  const currency = f.currency || "USD";
  const fmt = normalizeFormat(f.listing_format);
  const isAuction = isAuctionFormat(fmt);
  const qty = parseInt(f.quantity, 10) || 1;
  const summary = [
    !isAuction && qty > 1 && `Qty ${qty}`,
    (f.subtitle || "").trim() && "Subtitle set",
    f.store_category_name && `Shelf: ${f.store_category_name}`,
    f.retail_price !== "" && Number(f.retail_price) > 0
      && `Tag ${formatMoney(f.retail_price, currency)}`,
    f.promote && `Promoted ${(Number(f.ad_rate_percent) || 0).toFixed(0)}%`,
  ].filter(Boolean).join(" · ")
    || "Quantity, subtitle, store shelf, box size, promotion";

  return (
    <Section
      id="more" title="More options" collapsible defaultOpen={false}
      summary={summary}
    >
      <div className="flex flex-col gap-5">
        <div className="grid sm:grid-cols-3 gap-4">
          {!isAuction && (
            <Field label="Quantity">
              <Input
                type="number" min="1" inputMode="numeric"
                value={f.quantity}
                onChange={(e) => w.set("quantity", e.target.value)}
              />
            </Field>
          )}
          {/* Until the SubTitle was emitted, a seller who typed one got no
              subtitle and no explanation. It goes to eBay now, and a
              subtitle is a paid listing upgrade there (eBay's SubtitleFee),
              so the field says so rather than a charge turning up on their
              eBay invoice for something they were never told about. */}
          <Field label="Subtitle"
            hint="(eBay charges a fee)"
            help="Shown under your title in search results. eBay bills its
                  subtitle fee when the listing goes live; leave it empty to
                  avoid the charge."
            className={isAuction ? "sm:col-span-2" : undefined}>
            <Input
              maxLength={55}
              value={f.subtitle}
              onChange={(e) => w.set("subtitle", e.target.value)}
            />
          </Field>
          <Field label="Brand"
            help="Mirrored into the Brand item specific. Most categories ask for it there.">
            <Input
              value={f.brand}
              onChange={(e) => w.set("brand", e.target.value)}
            />
          </Field>
        </div>

        {/* The seller's own shelf, which is a different question from the
            category: that one says what the item IS (and decides which
            fields eBay demands), this one says where it lives in their
            store. Draws nothing at all for a seller without an eBay Store. */}
        <StoreCategorySelect
          value={f.store_category_id}
          name={f.store_category_name}
          onChange={(id, label) => {
            w.set("store_category_id", id);
            w.set("store_category_name", label);
          }}
        />

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          {/* The MSRP off the item's OWN hang tag — a different fact from
              what the seller paid: a shirt whose tag says $130 is not a $49
              shirt. Read from the photos when a brand tag was legible, and
              editable because a mis-read tag is something only the person
              holding it can see is wrong. The Price section does the sum. */}
          <Field
            label={`Retail on tag (${currency})`}
            help="The brand's own price, read off the tag — the anchor for
                  something still new. Not what you paid."
          >
            <Input
              type="number" step="0.01" min="0" inputMode="decimal"
              placeholder="optional"
              value={f.retail_price}
              onChange={(e) => w.set("retail_price", e.target.value)}
            />
          </Field>
          {[
            ["package_length_in", "Box length (in)"],
            ["package_width_in", "Box width (in)"],
            ["package_height_in", "Box height (in)"],
          ].map(([key, label]) => (
            <Field key={key} label={label}>
              <Input
                type="number" min="0" step="0.1" inputMode="decimal"
                placeholder="optional"
                value={f[key]}
                onChange={(e) => w.set(key, e.target.value)}
              />
            </Field>
          ))}
        </div>

        <PromoteOptions w={w} />

        {f.category_id && (
          <p className="text-13 text-ink-faint" data-category-id>
            eBay category <span className="font-display font-semibold tabular-nums">#{f.category_id}</span>
          </p>
        )}
      </div>
    </Section>
  );
}

// --- marketplace-specific cards ---------------------------------------------
// Rendered only while that marketplace is among the publish targets (the
// chips in the publish bar), so eBay-only sellers never see them.

export const WHO_MADE_OPTIONS = [
  ["i_did", "I made it"],
  ["someone_else", "Someone else made it (vintage / resale)"],
  ["collective", "A member of my shop made it"],
];

export const WHEN_MADE_OPTIONS = [
  ["made_to_order", "Made to order"],
  ["2020_2026", "2020–2026"],
  ["2010_2019", "2010–2019"],
  ["2007_2009", "2007–2009"],
  ["2000_2006", "2000–2006"],
  ["1990s", "1990s"],
  ["1980s", "1980s"],
  ["1970s", "1970s"],
  ["1960s", "1960s"],
  ["1950s", "1950s"],
  ["1940s", "1940s"],
  ["1930s", "1930s"],
  ["1920s", "1920s"],
  ["1910s", "1910s"],
  ["1900s", "1900s"],
  ["1800s", "1800s"],
  ["1700s", "1700s"],
  ["before_1700", "Before 1700"],
];

// Etsy — the fields Etsy requires beyond the shared ones: its own category
// (taxonomy), the handmade/vintage/supplies attribution, and per-listing
// overrides of the shipping profile, return policy and processing profile
// (the account defaults live in Settings). Tags and materials are
// auto-derived from the brand + item specifics at publish time; the inputs
// here override that.
export function EtsyCard({ w }) {
  const { toast } = useToast();
  // The shop's profiles come from the store (loaded once Etsy is connected),
  // so this card, the publish bar and the drafts grid all judge a listing
  // against the same defaults.
  const { etsyOptions: options } = useApp();
  // Shown for a publish that includes Etsy — and for a listing that is
  // already on Etsy whatever the chips say, because its Etsy fields are
  // real and a seller who unticked the chip still needs to see them.
  const onEtsy = !!((w.form.marketplaces || {}).etsy || {}).listing_id;
  const show = (w.chipTargets || []).includes("etsy") || onEtsy;
  const [suggesting, setSuggesting] = useState(false);
  const [catPath, setCatPath] = useState("");

  if (!show) return null;
  const e = w.form.etsy || {};
  const setEtsy = (key, value) => w.set("etsy", { ...e, [key]: value });
  const complete = !!(e.taxonomy_id && e.who_made && e.when_made);
  const flagged = typeof w.fixTarget === "string" && w.fixTarget.startsWith("etsy_");

  const suggest = async () => {
    setSuggesting(true);
    try {
      const res = await postJson(`/api/etsy/suggest-taxonomy/${w.sessionId}`,
        { listing: w.collect() });
      if (res.taxonomy_id) {
        setEtsy("taxonomy_id", res.taxonomy_id);
        setCatPath(res.path || "");
        toast(`Etsy category: ${res.path}`, { kind: "success" });
      } else {
        toast("Couldn't find a matching Etsy category — try refining the title.",
          { kind: "warning" });
      }
    } catch (err) {
      toast(`Suggestion failed: ${err.message}`, { kind: "error" });
    } finally {
      setSuggesting(false);
    }
  };

  return (
    <Section
      id="etsy" title="Etsy"
      hint={(w.form.marketplaces || {}).etsy?.listing_id
        ? "Updating replaces the whole Etsy copy — an edit made on etsy.com is overwritten by what's here"
        : "What Etsy needs beyond the shared fields — category, who/when made, shipping, returns, processing time"}
      state={complete ? "complete" : "todo"} flagged={flagged}
    >
      <div className="flex flex-col gap-5">
        <Field
          label="Etsy category"
          help={catPath
            || (e.taxonomy_id ? `Set (taxonomy #${e.taxonomy_id})` : "Etsy has its own category tree — tap Suggest to pick one from your item details.")}
        >
          <div className="flex gap-2">
            <Input
              type="number" min="0" inputMode="numeric" className="max-w-44"
              placeholder="taxonomy id"
              value={e.taxonomy_id || ""}
              needsFix={w.fixTarget === "etsy_taxonomy"}
              onChange={(ev) => { setCatPath(""); setEtsy("taxonomy_id", parseInt(ev.target.value, 10) || 0); }}
            />
            <Button variant="secondary" onClick={suggest} loading={suggesting}>
              <Sparkles aria-hidden /> Suggest
            </Button>
          </div>
        </Field>

        <div className="grid sm:grid-cols-2 gap-4">
          <Field
            label="Who made it?"
            help="Etsy only allows handmade, vintage (20+ years), and craft supplies."
          >
            <Select
              value={e.who_made || ""}
              needsFix={w.fixTarget === "etsy_attribution"}
              onChange={(ev) => setEtsy("who_made", ev.target.value)}
            >
              <option value="">— choose —</option>
              {WHO_MADE_OPTIONS.map(([v, label]) => (
                <option key={v} value={v}>{label}</option>
              ))}
            </Select>
          </Field>
          <Field label="When was it made?">
            <Select
              value={e.when_made || ""}
              needsFix={w.fixTarget === "etsy_attribution"}
              onChange={(ev) => setEtsy("when_made", ev.target.value)}
            >
              <option value="">— choose —</option>
              {WHEN_MADE_OPTIONS.map(([v, label]) => (
                <option key={v} value={v}>{label}</option>
              ))}
            </Select>
          </Field>
        </div>

        <label className="flex items-center gap-2.5 text-sm text-ink cursor-pointer">
          <input
            type="checkbox"
            checked={!!e.is_supply}
            onChange={(ev) => setEtsy("is_supply", ev.target.checked)}
            className="size-4 accent-blue"
          />
          This is a craft supply (not a finished item)
        </label>

        <div className="grid sm:grid-cols-3 gap-4">
          <Field
            label="Shipping profile"
            help="Leave on the account default from Settings unless this item ships differently."
          >
            <Select
              value={e.shipping_profile_id || ""}
              needsFix={w.fixTarget === "etsy_shipping_profile"}
              onChange={(ev) => setEtsy("shipping_profile_id", ev.target.value)}
            >
              <option value="">Account default</option>
              {((options && options.shipping_profiles) || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Return policy" help="Etsy requires one before a listing goes live.">
            <Select
              value={e.return_policy_id || ""}
              needsFix={w.fixTarget === "etsy_return_policy"}
              onChange={(ev) => setEtsy("return_policy_id", ev.target.value)}
            >
              <option value="">Account default</option>
              {((options && options.return_policies) || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Processing time" help="How long an order takes you to ship — Etsy requires a profile on every listing.">
            <Select
              value={e.readiness_state_id || ""}
              needsFix={w.fixTarget === "etsy_readiness_state"}
              onChange={(ev) => setEtsy("readiness_state_id", ev.target.value)}
            >
              <option value="">Account default</option>
              {((options && options.readiness_states) || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="grid sm:grid-cols-2 gap-4">
          <Field
            label="Tags (optional)"
            help="Comma-separated, up to 13. Left empty, we build them from your brand + item details."
          >
            <Input
              value={(e.tags || []).join(", ")}
              onChange={(ev) => setEtsy("tags",
                ev.target.value.split(",").map((t) => t.trim()).filter(Boolean))}
            />
          </Field>
          <Field
            label="Materials (optional)"
            help='Comma-separated. Left empty, we use any "Material" item specifics.'
          >
            <Input
              value={(e.materials || []).join(", ")}
              onChange={(ev) => setEtsy("materials",
                ev.target.value.split(",").map((t) => t.trim()).filter(Boolean))}
            />
          </Field>
        </div>
      </div>
    </Section>
  );
}

// Depop — minimal extras: size and category. Everything else maps from the
// shared fields (title truncated to Depop's limit, condition translated,
// first four photos).
export function DepopCard({ w }) {
  const show = (w.chipTargets || []).includes("depop");
  if (!show) return null;
  const d = w.form.depop || {};
  const setDepop = (key, value) => w.set("depop", { ...d, [key]: value });
  const flagged = typeof w.fixTarget === "string" && w.fixTarget.startsWith("depop_");

  return (
    <Section
      id="depop" title="Depop"
      hint="Depop extras — size and category; title, price, condition and the first 4 photos map automatically"
      state="todo" flagged={flagged}
    >
      <div className="grid sm:grid-cols-2 gap-4">
        <Field
          label="Size"
          help='Leave empty to use the "Size" item specific when there is one.'
        >
          <Input
            value={d.size || ""}
            placeholder="e.g. M, W 32, US 9"
            onChange={(ev) => setDepop("size", ev.target.value)}
          />
        </Field>
        <Field
          label="Depop category"
          help="Optional — Depop can infer it; set one to be exact."
        >
          <Input
            value={d.category || ""}
            needsFix={w.fixTarget === "depop_category"}
            onChange={(ev) => setDepop("category", ev.target.value)}
          />
        </Field>
      </div>
    </Section>
  );
}
