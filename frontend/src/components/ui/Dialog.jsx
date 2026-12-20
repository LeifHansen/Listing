import { useEffect, useId, useMemo, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./Button";
import { usePressSettle } from "./pressGuard";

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

// What a held-down Enter or Space would press over and over.
const PRESSABLE = 'button, a[href], summary, [role="button"], [role="menuitem"], [role="option"], '
  + '[role="tab"], [role="switch"], input[type="checkbox"], input[type="radio"]';

// The part of the page that is actually on the screen, while it differs
// from the box a fixed element is drawn in. On iOS the keyboard covers the
// page without making it shorter, and a page that is even slightly wider
// than the phone is zoomed out to fit, so a layer pinned to the "bottom"
// ends below the bottom of the glass: on a 320px phone the confirm's
// Delete and Cancel were cut off by 9px. While they differ, the scrim is
// laid over the visible part instead (and, since that already leaves the
// keyboard out, the keyboard inset inside it is 0).
function visibleFrameKey() {
  const vv = window.visualViewport;
  if (!vv) return "";
  const same = vv.offsetTop === 0 && vv.offsetLeft === 0
    && Math.abs(vv.height - window.innerHeight) < 1 && Math.abs(vv.width - window.innerWidth) < 1;
  return same ? "" : [vv.offsetTop, vv.offsetLeft, vv.width, vv.height].join(",");
}
function watchVisibleFrame(changed) {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  vv.addEventListener("resize", changed);
  vv.addEventListener("scroll", changed);
  window.addEventListener("resize", changed);
  return () => {
    vv.removeEventListener("resize", changed);
    vv.removeEventListener("scroll", changed);
    window.removeEventListener("resize", changed);
  };
}
const watchNothing = () => () => {};
const noFrame = () => "";

function useVisibleFrame(open) {
  const key = useSyncExternalStore(
    open ? watchVisibleFrame : watchNothing,
    open ? visibleFrameKey : noFrame,
    noFrame,
  );
  return useMemo(() => {
    if (!key) return undefined;
    const [top, left, width, height] = key.split(",").map(Number);
    return { top, left, width, height, right: "auto", bottom: "auto", "--keyboard-inset": "0px" };
  }, [key]);
}

// Dialog — floating card over a soft scrim. Closes on Escape and on backdrop
// click, but only when the press STARTED on the backdrop (a press-drag-release
// gesture that ends over the scrim must not destroy unsaved work).
//
// A modal for everyone, not only the mouse: focus moves into the panel when it
// opens, Tab cycles inside it, and focus goes back to whatever opened it when
// it closes — so a keyboard or screen-reader user is not left on the page
// behind the scrim, able to press the controls the dialog is supposed to be
// in front of. The heading labels the dialog whatever `title` is (a string or
// JSX), through aria-labelledby; `describedBy` names the element that says
// what the dialog is asking, so it is read out with the title.
//
// Nothing in a dialog takes a tap in its first half second (pressGuard.js):
// the second tap of a double tap on the control that opened it lands on
// whatever the dialog drew under the finger, and in a confirm that was the
// button that deletes. A key held down does not repeat into its buttons.
//
// The panel is three rows: the title bar, the body (the only part that
// scrolls), and the optional `footer` -- the dialog's actions, pinned. A
// dialog taller than the screen, or squeezed by the keyboard, keeps its
// title, its Close and its actions in view instead of scrolling them away
// with the content.
//
// On a phone (below `sm`) the card becomes a sheet on the bottom edge, where
// the thumb is, clear of the home indicator. From `sm` up it is the same
// centred card as ever.
//
// `fullOnMobile` is for a dialog that holds real work -- an editor, a long
// form -- rather than a question. Below the `sm` width it stops being a card
// and becomes the screen: edge to edge, clear of the notch and the home
// indicator, its title bar and footer staying put while the body scrolls.
//
// `sheet` is the whole screen at every width, for a workspace that brings its
// own bars (the photo studio, on a phone -- the caller decides when): no
// drawn title bar (the heading stays, for screen readers), no padding, the
// body a column the caller fills, the device's insets kept clear.
//
// `initialFocus` (a ref) is where focus lands instead of the panel: the safe
// answer, for a question whose other answer cannot be taken back.
export function Dialog({
  open, onClose, title, children, className, wide = false, fullOnMobile = false,
  sheet = false, footer = null, describedBy, initialFocus, closeOnBackdrop = true,
}) {
  const downOnBackdrop = useRef(false);
  const allowPress = usePressSettle(open);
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
  const frame = useVisibleFrame(open);
  const closeRef = useRef(onClose);
  const focusRef = useRef(initialFocus);
  useEffect(() => { closeRef.current = onClose; focusRef.current = initialFocus; });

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
    // that opened the dialog. A caller can name a safer landing place.
    const raf = requestAnimationFrame(() => {
      // The scrim's node exists by now; make sure it is not the inert one.
      syncInert();
      const target = focusRef.current?.current;
      if (target && panel.current?.contains(target)) target.focus();
      else panel.current?.focus();
    });

    const onKey = (e) => {
      if (openStack[openStack.length - 1] !== me) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
        return;
      }
      // Enter held down on "Delete" keeps arriving after the dialog it opened
      // has taken focus; the repeats would press whatever focus landed on.
      // A fresh press still works, and text fields keep their own repeats.
      if ((e.key === "Enter" || e.key === " ") && e.repeat
        && panel.current?.contains(e.target) && e.target.closest?.(PRESSABLE)) {
        e.preventDefault();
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

  const phoneSheet = !fullOnMobile && !sheet;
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
            "fixed inset-0 z-50 flex flex-col items-center justify-center bg-ink/30 backdrop-blur-[2px]",
            "overflow-y-auto overscroll-contain",
            sheet
              // The whole screen; the panel keeps the insets clear itself.
              ? "items-stretch p-0 pb-[var(--keyboard-inset)] overflow-hidden"
              : [
                // The card keeps 16px from every edge, or the device's own
                // inset where that is more (the notch, the home indicator),
                // and stays above the keyboard.
                "pt-[max(1rem,var(--safe-top))] pr-[max(1rem,var(--safe-right))]",
                "pl-[max(1rem,var(--safe-left))]",
                "pb-[calc(max(1rem,var(--safe-bottom))+var(--keyboard-inset))]",
              ],
            // A phone's sheet sits on the bottom edge (or on the keyboard).
            phoneSheet && "max-sm:justify-end max-sm:px-0 max-sm:pb-[var(--keyboard-inset)]",
            fullOnMobile && "max-sm:p-0 max-sm:pb-[var(--keyboard-inset)] max-sm:place-items-stretch max-sm:items-stretch",
          )}
          style={frame}
          // The guard sits in front of every control in the dialog, the
          // backdrop and Close included: a tap that began before the dialog
          // had settled is the tail of the press that opened it.
          onClickCapture={(e) => {
            if (allowPress(e.nativeEvent)) return;
            e.preventDefault();
            e.stopPropagation();
            downOnBackdrop.current = false;
          }}
          onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
          onClick={(e) => {
            if (closeOnBackdrop && e.target === e.currentTarget && downOnBackdrop.current) onClose();
            downOnBackdrop.current = false;
          }}
        >
          <motion.div
            ref={panel}
            role="dialog"
            aria-modal="true"
            aria-labelledby={headingId}
            aria-describedby={describedBy}
            tabIndex={-1}
            initial={{ opacity: 0, y: 14, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 10, scale: 0.98 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className={cn(
              // min-w-0: one long unbreakable title line must not make the
              // dialog wider than a phone. max-h-full: never taller than the
              // space between the insets; the body scrolls instead.
              "relative flex flex-col w-full min-w-0 max-h-full bg-card outline-none",
              sheet
                ? "h-full max-w-none rounded-none pt-[var(--safe-top)] pl-[var(--safe-left)] pr-[var(--safe-right)]"
                : ["rounded-card shadow-pop border border-line", wide ? "max-w-3xl" : "max-w-md"],
              phoneSheet && "max-sm:max-w-none max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0",
              fullOnMobile && [
                "max-sm:max-w-none max-sm:min-h-full max-sm:h-full max-sm:rounded-none",
                "max-sm:border-0 max-sm:shadow-none",
              ],
              className,
            )}
          >
            {sheet ? (
              <h2 id={headingId} className="sr-only">{title}</h2>
            ) : (
              <div
                className={cn(
                  "shrink-0 flex items-center justify-between gap-3 pl-6 pr-4 pt-4 pb-2",
                  "max-sm:pl-5 max-sm:pr-3",
                  fullOnMobile && [
                    "max-sm:pl-4 max-sm:pr-2 max-sm:pt-[max(0.5rem,var(--safe-top))] max-sm:pb-2",
                    "max-sm:border-b max-sm:border-line",
                  ],
                )}
              >
                <h2 id={headingId} className="text-lg font-bold text-ink min-w-0 break-words">{title}</h2>
                <Button variant="ghost" size="icon" aria-label="Close" onClick={onClose} className="shrink-0">
                  <X size={20} />
                </Button>
              </div>
            )}
            <div
              className={cn(
                "min-h-0 flex-auto overflow-y-auto overscroll-contain",
                sheet
                  ? ["flex flex-col", !footer && "pb-[var(--safe-bottom)]"]
                  : [
                    "px-6 pt-2 max-sm:px-5",
                    footer ? "pb-2" : "pb-6 max-sm:pb-[max(1.25rem,var(--safe-bottom))]",
                    fullOnMobile && "max-sm:px-4 max-sm:pt-4",
                  ],
              )}
            >
              {children}
            </div>
            {footer && (
              <div
                className={cn(
                  "shrink-0 flex flex-wrap items-center justify-end gap-2",
                  sheet
                    ? "px-4 pt-3 pb-[max(0.75rem,var(--safe-bottom))] border-t border-line"
                    : [
                      "px-6 pt-3 pb-6 max-sm:px-5 max-sm:pb-[max(1.25rem,var(--safe-bottom))]",
                      fullOnMobile && "max-sm:px-4 max-sm:pt-3 max-sm:border-t max-sm:border-line",
                    ],
                )}
              >
                {footer}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
