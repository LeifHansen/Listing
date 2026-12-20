import { createContext, useCallback, useContext, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { CheckCircle2, AlertTriangle, Info, X, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

// Toasts + async confirm dialogs, replacing the old alert()/confirm() calls.
const ToastContext = createContext(null);

const ICONS = {
  success: [CheckCircle2, "text-success-ink"],
  error: [XCircle, "text-error-ink"],
  warning: [AlertTriangle, "text-warning-ink"],
  info: [Info, "text-blue-ink"],
};

let _id = 0;

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const [confirmState, setConfirmState] = useState(null);
  const resolver = useRef(null);
  // Toast actions already taken. The toast stays on screen while it animates
  // out, and a second tap landing on "Undo" in that moment must not undo twice.
  const taken = useRef(new Set());
  const cancelButton = useRef(null);
  const messageId = useId();

  const dismiss = useCallback((id) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  // toast(message, { kind, title, ttl, sticky, action: { label, onClick } })
  //
  // `action` is one button on the toast -- "Undo" after a removal is what it
  // is for. A toast that offers a way back stays long enough to be read and
  // reached (8 seconds unless told otherwise), and taking the action
  // dismisses it. The page under the rest of the toast stays tappable.
  const toast = useCallback((message, opts = {}) => {
    const id = ++_id;
    const t = { id, message, kind: opts.kind || "info", title: opts.title, action: opts.action };
    setToasts((cur) => [...cur.slice(-3), t]);
    const ttl = opts.sticky ? null
      : (opts.ttl || (opts.kind === "error" || opts.action ? 8000 : 5000));
    if (ttl) setTimeout(() => dismiss(id), ttl);
    return id;
  }, [dismiss]);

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

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* On a phone the BOTTOM of the screen is spoken for twice over: the
          fixed nav lives there, and so does the editor's publish bar. A toast
          anchored there lands on top of both — so in the phone shell it comes
          down from the top instead (from under the status bar and the app
          bar: `--top-chrome`), and only takes the bottom-right corner in the
          desktop shell, where there is room for it. */}
      {createPortal(
        <div className="fixed z-[60] top-[calc(var(--top-chrome)+0.5rem)] left-[var(--gutter-left)] right-[var(--gutter-right)] sm:left-auto sm:w-96 desk:top-auto desk:bottom-4 desk:right-4 desk:pb-[var(--safe-bottom)] flex flex-col gap-2 pointer-events-none">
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
                  role={t.kind === "error" ? "alert" : "status"}
                  /* Not pointer-events-auto, and this is the whole point: a
                     toast is an announcement, not a control. Tap-to-dismiss
                     made every message an invisible tap trap over whatever it
                     covered -- and what it covers is decided by where the app
                     happens to have put its buttons. An eBay rejection raises
                     an 8-second, screen-wide error toast directly over the
                     editor's Publish button, so the seller's next tap
                     dismissed the toast (taking the explanation with it) and
                     published nothing. Nothing happened, twice over.
                     The X below is the only part that takes a tap; everything
                     else passes straight through to the page. */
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
                      "pointer-events-auto shrink-0 -m-1 ml-auto grid place-items-center",
                      "size-8 rounded-full cursor-pointer text-ink-faint",
                      "hover:bg-bg-sunken hover:text-ink transition-colors",
                    )}
                  >
                    <X size={15} aria-hidden />
                  </button>
                </motion.div>
              );
            })}
          </AnimatePresence>
        </div>,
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
