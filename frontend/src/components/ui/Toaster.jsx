import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { CheckCircle2, AlertTriangle, Info, X, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { useVisibleFrame } from "./visibleFrame";

// Toasts + async confirm dialogs, replacing the old alert()/confirm() calls.
const ToastContext = createContext(null);

const ICONS = {
  success: [CheckCircle2, "text-success-ink"],
  error: [XCircle, "text-error-ink"],
  warning: [AlertTriangle, "text-warning-ink"],
  info: [Info, "text-blue-ink"],
};

let _id = 0;

// How long a toast stays: long enough to be read, not a fixed five seconds
// for a sentence and a paragraph alike. A message the seller may have to act
// on -- an error, or one that offers Undo -- gets at least eight. Somebody
// reading at a careful pace takes about 70 ms a character.
const LIFE = { plain: 5000, important: 8000, perChar: 70, longest: 30000 };
// Once a finger or the focus leaves a toast that waited for it, it gets at
// least this long again rather than vanishing on the spot.
const GRACE_MS = 2000;
// The spoken copy of a toast is taken down once it has been read out, so a
// screen reader moving through the page does not meet every message twice.
const SPOKEN_FOR_MS = 4000;

const textLength = (v) => (typeof v === "string" || typeof v === "number" ? String(v).length : 0);

function lifetime(message, opts) {
  if (opts.sticky) return null;
  if (opts.ttl) return opts.ttl;
  const floor = opts.kind === "error" || opts.action ? LIFE.important : LIFE.plain;
  const chars = textLength(opts.title) + textLength(message);
  return Math.min(LIFE.longest, Math.max(floor, chars * LIFE.perChar));
}

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  // What the live regions are saying: { id, assertive, title, message }.
  const [spoken, setSpoken] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const resolver = useRef(null);
  // Toast actions already taken. The toast stays on screen while it animates
  // out, and a second tap landing on "Undo" in that moment must not undo twice.
  const taken = useRef(new Set());
  const cancelButton = useRef(null);
  const messageId = useId();
  // Each toast's clock: { left, started, handle, hover, focus }. It stops
  // while a finger (or the mouse) or the focus is on the toast: a message
  // must not disappear from under the thumb about to press its Undo, or
  // while a keyboard user has tabbed to it.
  const clocks = useRef(new Map());

  const dismiss = useCallback((id) => {
    const clock = clocks.current.get(id);
    if (clock?.handle) clearTimeout(clock.handle);
    clocks.current.delete(id);
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  const run = useCallback((id) => {
    const clock = clocks.current.get(id);
    if (!clock || clock.left == null || clock.handle || clock.hover || clock.focus) return;
    clock.started = Date.now();
    clock.handle = setTimeout(() => dismiss(id), clock.left);
  }, [dismiss]);

  const hold = useCallback((id, why, on) => {
    const clock = clocks.current.get(id);
    if (!clock) return;
    clock[why] = on;
    if (on && clock.handle) {
      clearTimeout(clock.handle);
      clock.handle = 0;
      clock.left = Math.max(0, clock.left - (Date.now() - clock.started));
    } else if (!on && clock.left != null) {
      clock.left = Math.max(clock.left, GRACE_MS);
      run(id);
    }
  }, [run]);

  useEffect(() => () => {
    for (const clock of clocks.current.values()) if (clock.handle) clearTimeout(clock.handle);
  }, []);

  // toast(message, { kind, title, ttl, sticky, action: { label, onClick } })
  //
  // `action` is one button on the toast -- "Undo" after a removal is what it
  // is for. A toast that offers a way back stays long enough to be read and
  // reached, and taking the action dismisses it. The page under the rest of
  // the toast stays tappable.
  const toast = useCallback((message, opts = {}) => {
    const id = ++_id;
    const kind = opts.kind || "info";
    const t = { id, message, kind, title: opts.title, action: opts.action };
    setToasts((cur) => {
      // The oldest of five goes; its clock goes with it.
      for (const old of cur.slice(0, -3)) {
        const clock = clocks.current.get(old.id);
        if (clock?.handle) clearTimeout(clock.handle);
        clocks.current.delete(old.id);
      }
      return [...cur.slice(-3), t];
    });
    setSpoken((cur) => [...cur.slice(-3), { id, assertive: kind === "error", title: opts.title, message }]);
    setTimeout(() => setSpoken((cur) => cur.filter((x) => x.id !== id)), SPOKEN_FOR_MS);
    clocks.current.set(id, { left: lifetime(message, opts), started: 0, handle: 0, hover: false, focus: false });
    run(id);
    return id;
  }, [run]);

  // await confirm({ title, message, confirmLabel, danger }) → boolean
  const confirm = useCallback((opts) => {
    return new Promise((resolve) => {
      // A confirm opened over an unanswered confirm answers the first one
      // "no": overwriting its resolver left that caller awaiting forever,
      // with whatever it was about to do silently never happening.
      if (resolver.current) resolver.current(false);
      resolver.current = resolve;
      setConfirmState(opts);
    });
  }, []);

  const settle = (value) => {
    setConfirmState(null);
    if (resolver.current) { resolver.current(value); resolver.current = null; }
  };

  // Both functions are stable, so the value is too. A fresh object here made
  // every toast shown or dismissed re-render every component that can raise
  // one -- the app shell and nearly every screen.
  const value = useMemo(() => ({ toast, confirm }), [toast, confirm]);

  // Watched all the time, not only while a toast is up: the last toast's
  // exit would otherwise jump from the visible part to the page's edges as
  // it went.
  const frame = useVisibleFrame(true);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* On a phone the BOTTOM of the screen is spoken for twice over: the
          fixed nav lives there, and so does the editor's publish bar. A toast
          anchored there lands on top of both — so in the phone shell it comes
          down from the top instead (from under the status bar and the app
          bar: `--top-chrome`), and only takes the bottom-right corner in the
          desktop shell, where there is room for it.
          The stack sits in a layer that covers the part of the page that is
          on the glass (visibleFrame.js): pinned to the page itself, a toast
          on a page wider than the phone ran off both sides of the screen. */}
      {createPortal(
        <>
          <div className="fixed inset-0 z-[60] pointer-events-none" style={frame}>
            <div className="absolute top-[calc(var(--top-chrome)+0.5rem)] left-[var(--gutter-left)] right-[var(--gutter-right)] sm:left-auto sm:w-96 desk:top-auto desk:bottom-4 desk:right-4 desk:pb-[var(--safe-bottom)] flex flex-col gap-2 pointer-events-none">
              <AnimatePresence>
                {toasts.map((t) => {
                  const [Icon, color] = ICONS[t.kind] || ICONS.info;
                  return (
                    <motion.div
                      key={t.id}
                      layout
                      initial={{ opacity: 0, y: 16, scale: 0.97 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 8, scale: 0.97 }}
                      transition={{ duration: 0.2, ease: "easeOut" }}
                      // Announced by the standing regions below, not by itself:
                      // a live region inserted already full is the one screen
                      // readers are least sure to read, and two would read it
                      // twice.
                      role="status"
                      aria-live="off"
                      onPointerEnter={() => hold(t.id, "hover", true)}
                      onPointerLeave={() => hold(t.id, "hover", false)}
                      onFocus={() => hold(t.id, "focus", true)}
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget)) hold(t.id, "focus", false);
                      }}
                      /* Not pointer-events-auto, and this is the whole point: a
                         toast is an announcement, not a control. Tap-to-dismiss
                         made every message an invisible tap trap over whatever it
                         covered -- and what it covers is decided by where the app
                         happens to have put its buttons. An eBay rejection raises
                         an 8-second, screen-wide error toast directly over the
                         editor's Publish button, so the seller's next tap
                         dismissed the toast (taking the explanation with it) and
                         published nothing. Nothing happened, twice over.
                         The buttons below are the only parts that take a tap;
                         everything else passes straight through to the page. */
                      className={cn(
                        "bg-card border border-line rounded-tile shadow-float",
                        "p-4 flex items-start gap-3",
                      )}
                    >
                      <Icon size={19} className={cn("shrink-0 mt-0.5", color)} aria-hidden />
                      <div className="min-w-0 flex-1 text-sm">
                        {t.title && <p className="font-bold text-ink">{t.title}</p>}
                        <p className="text-ink-secondary whitespace-pre-line break-words">{t.message}</p>
                      </div>
                      {t.action && (
                        <Button
                          variant="soft"
                          size="sm"
                          className="pointer-events-auto shrink-0 -my-1"
                          onClick={() => {
                            if (taken.current.has(t.id)) return;
                            taken.current.add(t.id);
                            dismiss(t.id);
                            t.action.onClick?.();
                          }}
                        >
                          {t.action.label}
                        </Button>
                      )}
                      <button
                        type="button"
                        onClick={() => dismiss(t.id)}
                        aria-label="Dismiss"
                        className={cn(
                          // 36px drawn, 48px to the thumb.
                          "pointer-events-auto hit-48 shrink-0 -m-1.5 ml-auto grid place-items-center",
                          "size-9 rounded-full cursor-pointer text-ink-secondary",
                          "hover:bg-bg-sunken hover:text-ink transition-colors",
                        )}
                      >
                        <X size={18} aria-hidden />
                      </button>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </div>
          </div>
          {/* The live regions, on the page from the start: VoiceOver and
              TalkBack read what is added to a region they already know about
              far more reliably than a region that arrives with its words.
              Errors interrupt; everything else waits its turn. */}
          <div className="sr-only" aria-live="polite" aria-relevant="additions">
            {spoken.filter((x) => !x.assertive).map((x) => (
              <p key={x.id}>{x.title && <>{x.title}. </>}{x.message}</p>
            ))}
          </div>
          <div className="sr-only" aria-live="assertive" aria-relevant="additions">
            {spoken.filter((x) => x.assertive).map((x) => (
              <p key={x.id}>{x.title && <>{x.title}. </>}{x.message}</p>
            ))}
          </div>
        </>,
        document.body,
      )}
      {/* The confirm. Its two answers are the dialog's pinned footer, so a
          long message never scrolls them out of reach, and its message is the
          dialog's description, read out with the title. Focus starts on the
          panel -- or, when the answer is one that cannot be taken back
          (`danger`), on Cancel -- never on the confirm button, so the key
          that opened it cannot answer it. The Dialog's press guard keeps the
          second tap of a double tap from answering it. */}
      <Dialog
        open={!!confirmState}
        onClose={() => settle(false)}
        title={confirmState?.title || "Are you sure?"}
        describedBy={confirmState?.message ? messageId : undefined}
        initialFocus={confirmState?.danger ? cancelButton : undefined}
        footer={confirmState && (
          <>
            <Button ref={cancelButton} variant="ghost" onClick={() => settle(false)}>
              {confirmState.cancelLabel || "Cancel"}
            </Button>
            <Button
              variant={confirmState.danger ? "danger" : "primary"}
              onClick={() => settle(true)}
            >
              {confirmState.confirmLabel || "Confirm"}
            </Button>
          </>
        )}
      >
        {confirmState?.message && (
          <p id={messageId} className="text-sm text-ink-secondary whitespace-pre-line break-words">
            {confirmState.message}
          </p>
        )}
      </Dialog>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast must be used inside <ToastProvider>");
  return ctx;
}
