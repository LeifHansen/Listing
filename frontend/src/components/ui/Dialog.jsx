import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./Button";

// Every open dialog, bottom to top. Two things need to know which one is on
// top: Escape (only the topmost closes — a confirm over the shipping dialog
// used to take both down with one press) and the page scroll lock (owned by
// the first to open, released by the last to close, rather than each one
// resetting it on its own unmount while another was still up).
const openStack = [];
const lockScroll = () => { document.body.style.overflow = "hidden"; };
const unlockScroll = () => { document.body.style.overflow = ""; };

// Everything that is not the top dialog is inert while one is open: the app
// behind the scrim, and any dialog underneath the top one.
//
// The scrim already stops a mouse, and the Tab trap below stops a keyboard.
// What neither stops is a screen reader's own cursor: VoiceOver and TalkBack
// users move by swiping through the page, not by Tab, and a swipe walked
// straight out of the dialog into the buttons behind it -- "Publish",
// "Delete" -- which they could then activate from underneath a modal.
// aria-modal asks assistive tech to prevent that; `inert` makes the browser
// do it, for every way of reaching an element at once.
//
// The app's root is the one thing outside the dialogs that is made inert.
// Toasts and tips live in their own portals on <body> and stay live: a
// "Saved" that arrives while a dialog is open still has to be announced.
function syncInert() {
  const top = openStack[openStack.length - 1];
  const app = document.getElementById("root");
  if (app) app.toggleAttribute("inert", !!top);
  for (const entry of openStack) {
    entry.scrim?.toggleAttribute("inert", entry !== top);
  }
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), '
  + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Dialog — floating card over a soft scrim. Closes on Escape and on backdrop
// click, but only when the press STARTED on the backdrop (a press-drag-release
// gesture that ends over the scrim must not destroy unsaved work).
//
// A modal for everyone, not only the mouse: focus moves into the panel when it
// opens, Tab cycles inside it, and focus goes back to whatever opened it when
// it closes — so a keyboard or screen-reader user is not left on the page
// behind the scrim, able to press the controls the dialog is supposed to be
// in front of. The heading labels the dialog whatever `title` is (a string or
// JSX), through aria-labelledby.
//
// `fullOnMobile` is for a dialog that holds real work -- an editor, a long
// form -- rather than a question. Below the `sm` width it stops being a card
// in the middle of the screen and becomes the screen: edge to edge, clear of
// the notch and the home indicator, with its title bar staying put while the
// body scrolls. On anything wider it is the same floating card as ever.
export function Dialog({
  open, onClose, title, children, className, wide = false, fullOnMobile = false,
}) {
  const downOnBackdrop = useRef(false);
  const panel = useRef(null);
  const scrim = useRef(null);
  const id = useId();
  const headingId = `${id}-title`;

  // Escape needs the CURRENT onClose; the effect below must not depend on it.
  //
  // Nearly every call site passes an arrow declared in its component body
  // (`onClose={close}`, `onClose={() => setOpen(false)}`), so `onClose` is a
  // new function on every render -- and every keystroke in a dialog that holds
  // a text field re-renders the component that owns it. With `onClose` in the
  // dependency array the whole effect tore down and re-ran per character: the
  // cleanup put focus back on whatever had opened the dialog, and the setup
  // scheduled a frame that moved it to the panel. A seller typed one character
  // into Sign in and the rest went nowhere; the same for the delete-account
  // password box and the merge picker's tick boxes. The scroll lock and the
  // open-dialog stack were pushed and popped per keystroke besides.
  //
  // A ref rather than asking twelve call sites to useCallback: the requirement
  // is that a dialog survives its owner re-rendering, and that has to hold
  // here, once, rather than at every call site for ever.
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });

  useEffect(() => {
    if (!open) return;
    const me = { id, get scrim() { return scrim.current; } };
    if (!openStack.length) lockScroll();
    openStack.push(me);
    syncInert();
    const opener = document.activeElement;

    // Into the panel, on the next frame: framer-motion mounts the node before
    // the ref settles, and focusing the panel itself (not its first control)
    // keeps a destructive confirm's button from being pressed by the Enter
    // that opened the dialog.
    const raf = requestAnimationFrame(() => {
      // The scrim's node exists by now; make sure it is not the inert one.
      syncInert();
      panel.current?.focus();
    });

    const onKey = (e) => {
      if (openStack[openStack.length - 1] !== me) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      const items = Array.from(panel.current.querySelectorAll(FOCUSABLE))
        .filter((el) => !el.closest("[hidden]") && el.getAttribute("aria-hidden") !== "true");
      if (!items.length) { e.preventDefault(); panel.current.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const inside = panel.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault(); first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey);
      const at = openStack.indexOf(me);
      if (at >= 0) openStack.splice(at, 1);
      if (!openStack.length) unlockScroll();
      // Before focus goes back: an inert opener cannot take it.
      syncInert();
      if (opener && typeof opener.focus === "function" && document.contains(opener)) {
        opener.focus();
      }
    };
  }, [open, id]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          ref={scrim}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15 }}
          className={cn(
            "fixed inset-0 z-50 grid place-items-center bg-ink/30 backdrop-blur-[2px] overflow-y-auto",
            // The card keeps 16px from every edge, or the device's own inset
            // where that is more (the notch, the home indicator), and the
            // scrim scrolls clear of the keyboard so the last field and the
            // buttons under it can be brought into view above it.
            "pt-[max(1rem,var(--safe-top))] pr-[max(1rem,var(--safe-right))]",
            "pl-[max(1rem,var(--safe-left))]",
            "pb-[calc(max(1rem,var(--safe-bottom))+var(--keyboard-inset))]",
            fullOnMobile && "max-sm:p-0 max-sm:pb-[var(--keyboard-inset)] max-sm:place-items-stretch",
          )}
          onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
          onClick={(e) => {
            if (e.target === e.currentTarget && downOnBackdrop.current) onClose();
            downOnBackdrop.current = false;
          }}
        >
          <motion.div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-labelledby={headingId}
            tabIndex={-1}
            initial={{ opacity: 0, y: 14, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className={cn(
              // min-w-0: the panel is a grid item, and a grid item is by
              // default at least as wide as its widest unbreakable line -- one
              // long truncated title made the whole dialog wider than a phone.
              "relative w-full min-w-0 bg-card rounded-card shadow-pop border border-line p-6 my-8 outline-none",
              // A phone has no room to give a dialog a 24px frame and still
              // show what is in it.
              "max-sm:p-5 max-sm:my-2",
              wide ? "max-w-3xl" : "max-w-md",
              fullOnMobile && [
                "max-sm:max-w-none max-sm:min-h-full max-sm:my-0 max-sm:rounded-none",
                "max-sm:border-0 max-sm:shadow-none max-sm:px-4",
                "max-sm:pt-0 max-sm:pb-[max(1.25rem,var(--safe-bottom))]",
              ],
              className,
            )}
          >
            <div
              className={cn(
                "flex items-center justify-between gap-4 mb-4",
                fullOnMobile && [
                  "max-sm:sticky max-sm:top-0 max-sm:z-10 max-sm:bg-card max-sm:-mx-4 max-sm:px-4",
                  "max-sm:pt-[max(0.75rem,var(--safe-top))] max-sm:pb-3",
                  "max-sm:border-b max-sm:border-line",
                ],
              )}
            >
              <h2 id={headingId} className="text-lg font-bold text-ink min-w-0 break-words">{title}</h2>
              <Button
                variant="ghost" size="iconSm" aria-label="Close" onClick={onClose}
                className="shrink-0 -mr-1.5"
              >
                <X size={18} />
              </Button>
            </div>
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
