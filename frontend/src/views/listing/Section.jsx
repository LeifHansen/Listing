import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { AlertCircle, AlertTriangle, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { InfoTip } from "@/components/ui/fields";

/* Section — one part of the listing editor, on the one surface the editor is.
 *
 * This replaces WorkflowCard. That drew every part of the editor as its own
 * card: an icon tile, a title, a "Complete / Optional / Blocks publish" chip,
 * a chevron, a shadow, and a gap to the next card -- ten of them in a column,
 * each a box to look into. It was eBay's form in nicer colours: one section
 * per thing eBay asks, each with its own frame (LISTING_REDESIGN.md, "one
 * page, five decisions"). The chrome is gone. A section is a heading, a rule
 * above it, and its fields; the editor is one page.
 *
 * What is kept is everything the rest of the editor depends on, because none
 * of it was about the chrome:
 *
 *  - `id` names the section the way eBay's refusals and the publish bar's
 *    blocker chips name a field group (title, price, specifics, ...), and the
 *    DOM id `card-<id>` keeps the old anchor.
 *  - `flagged` opens the section and takes the seller to it, on a
 *    false→true transition only (a seller who folds a flagged section keeps
 *    it folded; the publish bar re-triggers by clearing and re-setting the
 *    target on the next frame). `expand` opens it the same way but claims no
 *    scroll: two sections fighting over the scroll leaves the seller
 *    wherever the race landed. Both are the WorkflowCard contract, verbatim.
 *  - `state` still says "attention" when something in here is keeping the
 *    listing off eBay, and that one state is still said in words, because it
 *    is the one a seller has to act on. "Complete" and "Optional" said
 *    nothing a filled or empty field did not already say, and are gone.
 *
 * The title is a real heading and the section is a region named by it, so a
 * screen reader can move through the editor card by card, the way an eye
 * does. On a phone it is drawn at 20px: the editor is a long page, and the
 * headings are what a thumb scrolls by. `note` is one visible line under the
 * heading for something the seller must know about the whole section (what
 * an update overwrites, say); `hint` stays behind the ⓘ, for explanations a
 * seller who already knows does not need to read again.
 *
 * Opening and closing: a section is open and stays open. Only a `collapsible`
 * section carries a chevron -- "More options", the fields most listings never
 * touch. A collapsible section may give a `summary`: one line, drawn beside
 * the title only while it is closed, that says what is inside ("Qty 3 ·
 * Promoted 8%") so a seller never has to open it to learn whether they need
 * to. */

// Which heading level a section's title is. The editor's own title is the
// screen's one h1, so a section is an h2 -- unless whoever lays the sections
// out groups them under headings of its own, in which case it wraps the group
// in <SectionHeadingLevel value={3}> and every section inside steps down.
const HeadingLevel = createContext(2);
export const SectionHeadingLevel = HeadingLevel.Provider;

export function Section({ id, title, hint, note, state, flagged, expand, collapsible = false,
                          defaultOpen = true, summary, children }) {
  const wantsOpen = !!(flagged || expand);
  // A section that is flagged as it mounts starts open: the transition
  // below only sees changes after the first render, and the jump on mount
  // used to take the seller to a section that stayed shut.
  const [open, setOpen] = useState(defaultOpen || wantsOpen);
  // Whether the body's height is animating (see the body below).
  const [moving, setMoving] = useState(false);
  const ref = useRef(null);
  const body = useRef(null);
  const uid = useId();
  const headingId = `${uid}-heading`;
  const noteId = `${uid}-note`;
  const stateId = `${uid}-state`;
  const bodyId = `${uid}-body`;
  const Heading = `h${Math.min(6, Math.max(2, useContext(HeadingLevel)))}`;

  // Expanding is state adjusted during render on the transition (React's
  // "adjust state when a prop changes"), so the section is committed already
  // open rather than closed-then-open a frame later. See WorkflowCard's
  // history for why this is a transition and not a level.
  const [prevWantsOpen, setPrevWantsOpen] = useState(wantsOpen);
  if (wantsOpen !== prevWantsOpen) {
    setPrevWantsOpen(wantsOpen);
    if (wantsOpen) setOpen(true);
  }

  // Taking the seller there is a DOM side effect and stays in an effect,
  // firing on mount too when the section starts flagged.
  useEffect(() => {
    if (flagged && ref.current) jumpTo(ref.current, body.current);
  }, [flagged]);

  const shown = collapsible ? open : true;
  const attention = state === "attention";
  const pill = attention && (
    <span
      id={stateId}
      className={cn(
        "inline-flex items-center gap-1 rounded-full shrink-0 px-2 py-0.5",
        "bg-warning-soft border border-warning-ink/40 text-12 font-bold text-warning-ink",
      )}
    >
      <AlertCircle size={12} strokeWidth={2.5} aria-hidden /> Blocks publish
    </span>
  );
  const titleClasses = "font-bold text-16 touch:text-19 text-ink leading-snug min-w-0 break-words";
  const tip = hint && (
    <InfoTip text={String(hint)} label={typeof title === "string" ? title : undefined} />
  );
  const describedBy = [note && noteId, attention && !collapsible && stateId]
    .filter(Boolean).join(" ");

  return (
    <section
      ref={ref}
      id={`card-${id}`}
      data-section={id}
      aria-labelledby={headingId}
      aria-describedby={describedBy || undefined}
      className={cn(
        // A rule above every section but the first: the rules are what make
        // one long page scannable without boxes.
        "border-t border-line first:border-t-0 pt-5 first:pt-0 pb-5 last:pb-0",
        "transition-colors duration-200",
        // A refusal rings the section, not a card: the same red, on the
        // left edge, where the eye lands first.
        flagged && "border-l-2 border-l-error pl-4 -ml-4",
      )}
    >
      {collapsible ? (
        // The whole header row is the button, 48px tall: the old one was a
        // 25px strip of text that a thumb mostly missed. The ⓘ sits outside
        // it -- a button inside a button is two targets nobody can tell
        // apart.
        <div className="flex items-center gap-2">
          <Heading className="flex-1 min-w-0 m-0">
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
              aria-controls={open ? bodyId : undefined}
              className="w-full min-h-12 flex items-center gap-3 text-left cursor-pointer group"
            >
              <span className="flex-1 min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span id={headingId} className={titleClasses}>{title}</span>
                {!open && summary && (
                  <span className="text-13 font-normal text-ink-secondary min-w-0"
                    data-section-summary>
                    {summary}
                  </span>
                )}
              </span>
              {pill}
              <motion.span
                animate={{ rotate: open ? 180 : 0 }}
                transition={{ duration: 0.2 }}
                className="text-ink-secondary group-hover:text-ink shrink-0"
              >
                <ChevronDown size={20} aria-hidden />
              </motion.span>
            </button>
          </Heading>
          {tip}
        </div>
      ) : (
        <div className="flex items-center gap-x-3 gap-y-1 flex-wrap">
          {/* Sized by its words before it grows, so a pill that doesn't fit
              beside the title goes to the next line. With no size of its
              own (flex-1) the title gave way instead, and at large text
              "Price" broke into "Pri" and "ce". */}
          <span className="flex-auto min-w-0 flex items-center gap-1.5">
            <Heading id={headingId} className={cn(titleClasses, "m-0")}>{title}</Heading>
            {tip}
          </span>
          {pill}
        </div>
      )}
      {note && (
        <p id={noteId} className="mt-1 text-13 leading-snug text-ink-secondary" data-section-note>
          {note}
        </p>
      )}
      <AnimatePresence initial={false}>
        {shown && (
          // Clipped only while the height moves. Left clipped once open, it
          // cut the focus ring off every full-width box in here and the
          // 48px hit area off any ⓘ that wrapped to the right-hand edge.
          <motion.div
            id={bodyId}
            initial={collapsible ? { height: 0, opacity: 0 } : false}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            onAnimationStart={() => setMoving(true)}
            onAnimationComplete={() => setMoving(false)}
            className={cn(collapsible && moving && "overflow-hidden")}
          >
            <div ref={body} className="pt-4">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/** "Required", beside a field's label (pass it as the Field's `hint`). Seen,
 *  not heard: the control carries `aria-required`, and a screen reader that
 *  read both would say it twice. */
export function Required() {
  return <span aria-hidden="true">· Required</span>;
}

/** What is wrong with a field that is keeping the listing off eBay, in
 *  words under it -- never only the ring round it, which was amber at 2.5:1
 *  on the card and said nothing about what to do (ED-14). Give the control
 *  `aria-describedby={id}` so the words are read with it.
 *
 *  Two levels, the two the ring has: `"warn"` is our own reading of eBay's
 *  rules (required and still empty), drawn in amber and not announced -- a
 *  seller opening a half-made draft should not hear every gap read out at
 *  once; `"true"` is the field the seller was just sent to, or the one eBay
 *  named in a refusal, drawn in red and announced as it appears. */
export function FieldProblem({ id, level, children, className }) {
  if (!level || !children) return null;
  const refused = level === "true";
  const Icon = refused ? AlertCircle : AlertTriangle;
  return (
    // A span, drawn as a block: it may sit inside a Field's <label>.
    <span
      id={id}
      role={refused ? "alert" : undefined}
      data-field-problem={refused ? "refused" : "missing"}
      className={cn(
        "flex items-start gap-1.5 text-13 leading-snug font-medium",
        refused ? "text-error-ink" : "text-warning-ink",
        className,
      )}
    >
      <Icon size={15} className="shrink-0 mt-[0.15em]" aria-hidden />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

// What a jump focuses, in order: a field this section marks as the one to
// fix (data-fix: the ring the blocker or the refusal drew), else the first
// thing in the section a seller can operate.
const TO_FIX = "[data-fix]:not([disabled])";
const OPERABLE = [
  "input:not([type=hidden]):not([disabled])", "select:not([disabled])",
  "textarea:not([disabled])", "button:not([disabled])", "a[href]",
].join(", ");
const GAP = 8;

/** The strip of the screen a seller can actually see the form through: under
 *  the page's top padding and any sticky header (the editor's own flow
 *  header is not part of the shell's `--top-chrome`), above any bar pinned
 *  to the bottom (the publish bar). Measured, because the header and the bar
 *  change height with the text size and with what they are showing. */
function visibleBand() {
  const height = window.visualViewport?.height || window.innerHeight || 0;
  const rootStyle = getComputedStyle(document.documentElement);
  const pad = parseFloat(rootStyle.scrollPaddingTop) || 0;
  let top = pad;
  let bottom = height - (parseFloat(rootStyle.scrollPaddingBottom) || 0);
  for (const el of document.querySelectorAll(".flow-header")) {
    const style = getComputedStyle(el);
    if (style.position !== "sticky" && style.position !== "fixed") continue;
    const box = el.getBoundingClientRect();
    if (box.height) top = Math.max(top, (parseFloat(style.top) || 0) + box.height);
  }
  for (const el of document.querySelectorAll("[data-publish-bar]")) {
    const style = getComputedStyle(el);
    if (style.position !== "sticky" && style.position !== "fixed") continue;
    const box = el.getBoundingClientRect();
    if (box.height) bottom = Math.min(bottom, height - (parseFloat(style.bottom) || 0) - box.height);
  }
  return { top, bottom: Math.max(bottom, top), pad };
}

/** Bring a flagged section into the visible band and put the caret in the
 *  field to fix (decision D3).
 *
 *  It used to centre the section in the window, which on a phone with the
 *  publish bar up put the field under the bar: at 320x568 Title, Condition,
 *  Price and Weight all landed behind it, and focus stayed on the button that
 *  was tapped. Now the section's heading goes to the top of the band; when
 *  the field to fix sits too far down the section for that to show it, the
 *  field's own label goes there instead. Focus moves without a second
 *  scroll, and nothing animates when the seller has asked for less motion. */
function jumpTo(section, body) {
  const target = body?.querySelector(TO_FIX) || body?.querySelector(OPERABLE) || null;
  const band = visibleBand();
  const sectionBox = section.getBoundingClientRect();
  let scrollEl = section;
  if (target) {
    const holder = target.closest("label") || target;
    const box = holder.getBoundingClientRect();
    // Where the field's bottom would be once the heading is at the band top.
    const after = box.bottom - sectionBox.top + band.top + GAP;
    if (after > band.bottom - GAP && section.contains(holder)) scrollEl = holder;
  }
  // scrollIntoView already keeps clear of the page's scroll padding; the
  // margin adds what the padding does not know about (the sticky header).
  scrollEl.style.scrollMarginTop = `${Math.max(0, band.top + GAP - band.pad)}px`;
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  if (typeof scrollEl.scrollIntoView === "function") {
    scrollEl.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "start" });
  }
  target?.focus({ preventScroll: true });
}
