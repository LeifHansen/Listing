import {
  createContext, forwardRef, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo,
  useRef, useState,
} from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AlertTriangle, Info, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

// InfoTip — a small ⓘ that shows its text when it is pressed.
//
// It used to be a `title` attribute, which is a tooltip only a mouse can
// reach: a finger has nothing to hover with, so on a phone the help behind
// every ⓘ in the app did not exist. It is a button now. Tap it (or press
// Enter on it) and the text opens beside it; tap anywhere, scroll, or press
// Escape and it closes. A mouse still gets it on hover, as before.
//
// For a screen reader nothing needs opening: the text is the button's
// description, so landing on the ⓘ reads "About Price, button" and then the
// help itself.
//
// The bubble is drawn in a portal, in viewport coordinates, because the ⓘ
// lives in places that would cut it off — a card with clipped corners, a
// scrolling dialog — and because it has to stay on a 320px screen whichever
// edge the ⓘ is near.
export function InfoTip({ text, label, className }) {
  if (!text) return null;
  return <Tip text={text} label={label} className={className} />;
}

// Explained — the same bubble, opened by pressing the thing it explains: a
// chip ("AI: low", "Auction", "eBay import") whose meaning used to be a
// `title` that only a mouse could reach. The chip becomes the button; its
// own words are the button's name and the explanation is its description.
// Without `text` the chip is drawn as it was, a plain label.
//
// A button cannot sit inside another button, so a chip on a card that is
// itself a button stays plain there, and its explanation belongs somewhere
// the card leads to.
export function Explained({ text, children, className }) {
  if (!text) return children;
  return <Tip text={text} className={className}>{children}</Tip>;
}

const TIP_MARGIN = 12;      // kept clear of the screen's edges
const TIP_GAP = 8;          // between the ⓘ and its bubble
const TIP_WIDTH = 320;

/** The bubble behind every tip: where it goes, what closes it, and what a
 *  screen reader reads. The caller draws its own trigger: `trigger` is its
 *  ref, `hover` its pointer handlers, `toggle` what a press does, `open`
 *  its aria-expanded and `textId` its aria-describedby. <TipText> goes next
 *  to the trigger, never inside it. Used by the ⓘ, by chips that explain
 *  themselves, and by a Button that says why it is disabled. */
export function useTip(text) {
  const [pinned, setPinned] = useState(false);    // opened by a press
  const [hovered, setHovered] = useState(false);  // opened by a mouse
  const [place, setPlace] = useState(null);
  const trigger = useRef(null);
  const bubble = useRef(null);
  const id = useId();
  const open = !!text && (pinned || hovered);

  // Where the bubble goes: centred under the trigger, pulled in from the
  // screen's edges, and flipped above when there is no room below (the
  // keyboard, the tab bar and the bottom of a short phone all take that room
  // away).
  //
  // "The screen" is the visual viewport -- the part of the page that is on
  // the glass -- in the layout viewport's coordinates, which is what a fixed
  // bubble is placed in. They differ when a page is wider than the phone (at
  // 200% text the editor is 447px wide on a 320px SE, and the glass shows
  // 52px to 372px of it): clamped to the layout viewport, the bubble started
  // 40px off the left of the screen.
  useLayoutEffect(() => {
    if (!open || !trigger.current) { setPlace(null); return; }
    const at = trigger.current.getBoundingClientRect();
    const view = window.visualViewport;
    const viewLeft = view ? view.offsetLeft : 0;
    const viewTop = view ? view.offsetTop : 0;
    const viewWidth = view ? view.width : (document.documentElement.clientWidth || window.innerWidth);
    const viewBottom = view ? view.height + view.offsetTop : window.innerHeight;
    const width = Math.min(TIP_WIDTH, viewWidth - TIP_MARGIN * 2);
    const left = Math.max(viewLeft + TIP_MARGIN,
      Math.min(at.left + at.width / 2 - width / 2, viewLeft + viewWidth - TIP_MARGIN - width));
    const height = bubble.current?.offsetHeight || 0;
    const below = at.bottom + TIP_GAP;
    const fitsBelow = below + height <= viewBottom - TIP_MARGIN;
    const top = fitsBelow || at.top - TIP_GAP - height < viewTop + TIP_MARGIN
      ? below : at.top - TIP_GAP - height;
    setPlace((was) => (was && was.left === left && was.top === top && was.width === width
      ? was : { left, top, width }));
  }, [open, text, place]);

  useEffect(() => {
    if (!open) return undefined;
    const close = () => { setPinned(false); setHovered(false); };
    const onDown = (e) => {
      // A press on the trigger itself is the trigger's own business (it toggles).
      if (trigger.current?.contains(e.target)) return;
      close();
    };
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      // Inside a dialog, Escape closes the tip and leaves the dialog open.
      e.stopPropagation();
      close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown, { passive: true });
    window.addEventListener("keydown", onKey, true);
    // The bubble is pinned to the screen, not the page: once the page moves
    // under it, it is pointing at the wrong thing.
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  const toggle = useCallback(() => { setPinned((was) => !was); setHovered(false); }, []);
  const hover = useMemo(() => ({
    onPointerEnter: (e) => { if (e.pointerType === "mouse") setHovered(true); },
    onPointerLeave: (e) => { if (e.pointerType === "mouse") setHovered(false); },
  }), []);
  return { trigger, bubble, open, place, textId: `${id}-text`, toggle, hover };
}

/** The words of a tip: a hidden description that is always there, and the
 *  bubble while it is open. */
export function TipText({ text, textId, open, place, bubble }) {
  if (!text) return null;
  return (
    <>
      {/* What a screen reader reads, open or not. `hidden`, not sr-only: a
          hidden element still describes whatever points at it, but is left
          out of the name of a <label> it happens to sit inside -- and this
          sits inside every Field's. */}
      <span id={textId} hidden>{text}</span>
      {open && createPortal(
        <div
          ref={bubble}
          aria-hidden="true"
          data-info-tip=""
          style={place
            ? { left: place.left, top: place.top, width: place.width }
            : { left: 0, top: 0, width: TIP_WIDTH, visibility: "hidden" }}
          className={cn(
            "fixed z-[80] px-3.5 py-3 rounded-[14px] bg-card border border-line-strong",
            "shadow-float text-13 leading-snug font-normal text-ink text-left",
            "whitespace-normal break-words",
          )}
        >
          {text}
        </div>,
        document.body,
      )}
    </>
  );
}

function Tip({ text, label, className, children }) {
  const { trigger, bubble, open, place, textId, toggle, hover } = useTip(text);
  const name = typeof label === "string" && label ? `About ${label}` : "More information";
  const chip = children != null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label={chip ? undefined : name}
        aria-describedby={textId}
        aria-expanded={open}
        {...hover}
        onClick={(e) => {
          // In a <label> a click would otherwise also land on the field.
          e.preventDefault();
          e.stopPropagation();
          toggle();
        }}
        className={chip
          ? cn("hit-48 inline-flex max-w-full rounded-full align-middle text-left cursor-pointer",
            className)
          : cn(
            "hit-48 inline-grid place-items-center shrink-0 size-5 rounded-full align-middle",
            "cursor-pointer text-ink-faint hover:text-ink-secondary aria-expanded:text-blue-ink",
            className,
          )}
      >
        {chip ? children : <Info size={16} aria-hidden />}
      </button>
      <TipText text={text} textId={textId} open={open} place={place} bubble={bubble} />
    </>
  );
}

const controlClasses = cn(
  // The outline is what says "this is a field", so it is the one border in
  // the app held to 3:1 against the page (line-control); cards and dividers
  // keep the soft line.
  "w-full bg-card text-ink border border-line-control rounded-input px-4",
  "placeholder:text-ink-faint transition-colors duration-150",
  "hover:border-ink-secondary focus:border-blue focus:outline-none",
  "focus:ring-2 focus:ring-blue/25",
  "disabled:opacity-60 disabled:cursor-not-allowed",
  // Two levels, so a field can say which kind of wrong it is. Red: eBay or
  // the server named this field in a refusal. Amber: our own rules say it is
  // required and still empty, which is a prediction and reads as one. The
  // border takes the ink step of each colour: the fill colours are too pale
  // against a card to be seen as a change of state.
  "data-[fix=true]:border-error-ink data-[fix=true]:ring-2 data-[fix=true]:ring-error/25",
  "data-[fix=warn]:border-warning-ink data-[fix=warn]:ring-2 data-[fix=warn]:ring-warning/25",
);
// One line of text, in a box a finger can hit: 44px with a mouse, 48 under
// `touch:`. The text is 15px with a mouse and 16 on a phone, which is also
// the size below which iOS zooms the whole page when a field takes focus.
const lineClasses = "h-11 touch:h-12 text-15";

// What a Field tells the control inside it: which elements describe it (the
// consequence note, the flag, the error) and whether it is in error. The
// control reads this rather than being handed ids, so
// `<Field error="…"><Input/></Field>` is announced properly with no wiring
// at the call site. The control tells the Field one thing back: how it is
// flagged (`needsFix`), so the label row can say so in more than colour.
const FieldContext = createContext(null);

// `needsFix` arrives as true, "true" (the editor's fixLevel) or "warn".
function fixLevelOf(needsFix) {
  if (needsFix === true || needsFix === "true") return "true";
  if (needsFix === "warn") return "warn";
  return undefined;
}

// What the two flags say, to a screen reader and beside the label's icon.
// Red: the marketplace or the server named this field in a refusal. Amber:
// our own rules say it is required and still empty.
const FIX_WORDS = {
  true: "Refused, fix this to publish",
  warn: "Needed to publish",
};

function useFieldProps(props, needsFix) {
  const field = useContext(FieldContext);
  const key = useId();
  const level = fixLevelOf(needsFix);
  const report = field?.reportFix;
  useLayoutEffect(() => {
    if (!report) return undefined;
    report(key, level);
    return () => report(key, undefined);
  }, [report, key, level]);
  const described = [props["aria-describedby"], field?.describedBy].filter(Boolean).join(" ");
  // Named by the label's own words. The <label> around the control would
  // name it too, but with everything else in the label row read into the
  // name -- the ⓘ button included ("Price About Price").
  const named = props["aria-labelledby"]
    ?? (props["aria-label"] ? undefined : field?.labelledBy);
  return {
    "aria-labelledby": named || undefined,
    "aria-describedby": described || undefined,
    "aria-invalid": props["aria-invalid"] ?? (field?.invalid || level === "true" || undefined),
  };
}

// Field — label above control.
//
// Three kinds of words can go with a field, and they go in three places:
//
//   `help`   how to fill it in. Behind the ⓘ beside the label: one tap away,
//            and out of the way of someone who already knows.
//   `note`   what choosing this DOES — a fee, a promise eBay holds the
//            seller to, "changes every listing on this policy". Always
//            visible, directly under the control, because a consequence
//            nobody saw is the one that costs money. Kept to a line.
//   `error`  what is wrong. Under the control, in the error ink, with an
//            icon (so it is not colour alone) and announced when it appears.
//
// The note and the error are tied to the control as its description, so a
// screen reader hears them with the field rather than somewhere after it.
//
// A flagged control (`needsFix` on the Input, Select or Textarea) used to be
// told from the others by its border colour alone, and the two flags from
// each other by red against amber. The label row now carries the flag's
// shape too -- a circled cross for refused, a triangle for needed -- and its
// words, which also describe the control. An `error` says it in full, so
// with one the flag stays out of the way.
export function Field({ label, hint, help, note, error, children, className }) {
  const id = useId();
  const labelId = `${id}-label`;
  const noteId = `${id}-note`;
  const fixId = `${id}-fix`;
  const errorId = `${id}-error`;
  const [fixes, setFixes] = useState({});
  const reportFix = useCallback((key, level) => setFixes((was) => {
    if (was[key] === level) return was;
    const next = { ...was };
    if (level) next[key] = level;
    else delete next[key];
    return next;
  }), []);
  const levels = Object.values(fixes);
  const fix = levels.includes("true") ? "true" : levels.includes("warn") ? "warn" : undefined;
  const flagged = !!fix && !error;
  const describedBy = [note && noteId, flagged && fixId, error && errorId].filter(Boolean).join(" ");
  const field = {
    describedBy, invalid: !!error, labelledBy: label ? labelId : undefined, reportFix,
  };
  const flag = flagged && (
    <span id={fixId} className={cn("inline-flex shrink-0",
      fix === "true" ? "text-error-ink" : "text-warning-ink")}>
      {fix === "true" ? <XCircle size={15} aria-hidden /> : <AlertTriangle size={15} aria-hidden />}
      <span className="sr-only">{FIX_WORDS[fix]}</span>
    </span>
  );
  return (
    <label className={cn("flex flex-col gap-1.5 min-w-0", className)}>
      {label && (
        <span className="text-13 font-semibold text-ink flex items-center gap-1.5">
          <span id={labelId} className="min-w-0">
            {label}
            {hint && <span className="font-normal text-ink-faint"> {hint}</span>}
          </span>
          {flag}
          <InfoTip text={help} label={label} />
        </span>
      )}
      <FieldContext.Provider value={field}>
        {children}
      </FieldContext.Provider>
      {!label && flag}
      {note && (
        <span id={noteId} className="text-13 leading-snug text-ink-secondary">{note}</span>
      )}
      {error && (
        <span
          id={errorId}
          role="alert"
          className="flex items-start gap-1.5 text-13 leading-snug font-medium text-error-ink"
        >
          <AlertCircle size={15} className="shrink-0 mt-[0.15em]" aria-hidden />
          <span className="min-w-0">{error}</span>
        </span>
      )}
    </label>
  );
}

export const Input = forwardRef(function Input({ className, needsFix, ...props }, ref) {
  return (
    <input
      ref={ref}
      data-fix={needsFix || undefined}
      className={cn(controlClasses, lineClasses, className)}
      {...props}
      {...useFieldProps(props, needsFix)}
    />
  );
});

export const Textarea = forwardRef(function Textarea({ className, needsFix, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      data-fix={needsFix || undefined}
      className={cn(controlClasses, "py-3 text-15 leading-relaxed resize-y", className)}
      {...props}
      {...useFieldProps(props, needsFix)}
    />
  );
});

export const Select = forwardRef(function Select({
  className, children, needsFix, ...props
}, ref) {
  return (
    <select
      ref={ref}
      data-fix={needsFix || undefined}
      // The chevron is the theme's (--select-chevron, in tokens.css): the
      // secondary ink of whichever theme is on, not one grey for both.
      className={cn(controlClasses, lineClasses, "appearance-none pr-9 bg-no-repeat",
        "bg-[image:var(--select-chevron)] bg-[position:right_14px_center]",
        className)}
      {...props}
      {...useFieldProps(props, needsFix)}
    >
      {children}
    </select>
  );
});

// A switch. `help` is behind the ⓘ; `note` is the visible one-line
// consequence under the label (see Field). `disabled` greys the switch while
// a save is in flight so a second tap cannot race the first.
//
// The whole row is the target, and under `touch:` it is padded out to 48px
// tall -- the switch itself is 24, which is a fine thing to look at and a
// poor thing to aim for.
export function Toggle({ checked, onChange, label, help, note, disabled, className }) {
  const id = useId();
  const noteId = `${id}-note`;
  return (
    <label
      htmlFor={id}
      className={cn("flex items-start gap-3 select-none touch:py-3",
        disabled ? "cursor-default opacity-70" : "cursor-pointer", className)}
    >
      <span className="relative inline-flex shrink-0 mt-0.5">
        <input
          id={id}
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={disabled}
          aria-describedby={note ? noteId : undefined}
          onChange={(e) => onChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden
          className={cn(
            // Off is line-control, not the soft line: an empty track that
            // cannot be seen against the page is a switch that is not there.
            "block h-6 w-11 rounded-full bg-line-control transition-colors duration-200",
            "peer-checked:bg-blue peer-focus-visible:ring-2 peer-focus-visible:ring-blue/40",
            "peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-bg",
          )}
        />
        <span
          aria-hidden
          className={cn(
            // The accent's own "on" colour: white on the light theme's
            // tracks, near-black on the dark theme's, 3:1 or more on both
            // (a literal white was 2.95 on the dark ON track).
            "absolute left-0.5 top-0.5 size-5 rounded-full bg-on-accent shadow-card",
            "transition-transform duration-200 peer-checked:translate-x-5",
          )}
        />
      </span>
      <span className="min-w-0 flex flex-col gap-0.5">
        <span className="flex items-center gap-1.5">
          <span className="text-sm font-semibold text-ink">{label}</span>
          <InfoTip text={help} label={label} />
        </span>
        {note && (
          <span id={noteId} className="text-13 leading-snug text-ink-secondary">{note}</span>
        )}
      </span>
    </label>
  );
}
