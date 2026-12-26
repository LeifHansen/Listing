import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { useBackButton } from "@/lib/back";
import { Button } from "./Button";

/* Close-on-outside, Escape and Back for anything that opens beneath a
 * trigger. Menu has always done this; the Manage tab's category and sort
 * pickers do the same thing with a different body, so the part every popover
 * gets wrong on its own lives in one hook.
 *
 * Escape is caught first, on the way down (capture), and stopped there: a
 * popover inside a Dialog closes the popover and leaves the dialog open --
 * the dialog listens on the same window, and stopping the event on its way
 * back up would be too late to keep the dialog from hearing it.
 *
 * Back (Android's button, the browser's) closes an open popover before it
 * does anything else -- before the editor's own handler (priority 10) shuts
 * the editor with the menu still hanging over it.
 *
 * `returnFocus` (a ref to the trigger) is where focus goes after Escape or
 * Back, so a keyboard user is not dropped onto <body>. An outside press
 * does not move focus: the press has put it where the user wanted it. */
export function usePopover(open, setOpen, rootRef, { returnFocus } = {}) {
  const isOpen = useRef(open);
  useEffect(() => { isOpen.current = open; });

  useBackButton(() => {
    if (!isOpen.current) return false;
    setOpen(false);
    returnFocus?.current?.focus();
    return true;
  }, 20);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      returnFocus?.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, setOpen, rootRef, returnFocus]);
}

// The strip of screen a popover may use: the strip the app already keeps a
// focused control inside -- the page's scroll-padding, which clears the app
// bar, the tab bar and the editor's action bar with a little room to spare
// (styles/tokens.css) -- cut down to the part of the page that is actually
// on the glass, and inside the side insets (the notch, in landscape).
function visibleBand() {
  const html = getComputedStyle(document.documentElement);
  const px = (v) => parseFloat(v) || 0;
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;"
    + "padding:0 var(--safe-right,0px) 0 var(--safe-left,0px)";
  document.body.appendChild(probe);
  const sides = getComputedStyle(probe);
  const left = px(sides.paddingLeft);
  const right = px(sides.paddingRight);
  probe.remove();
  const vv = window.visualViewport;
  const seen = vv
    ? { top: vv.offsetTop, bottom: vv.offsetTop + vv.height, left: vv.offsetLeft, right: vv.offsetLeft + vv.width }
    : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
  return {
    top: Math.max(seen.top, px(html.scrollPaddingTop)),
    bottom: Math.min(seen.bottom, window.innerHeight - px(html.scrollPaddingBottom)),
    left: Math.max(seen.left, left),
    right: Math.min(seen.right, window.innerWidth - right),
  };
}

/* Where a popover hangs: under its trigger if it fits there, above if there
 * is more room above, never past the app bar or the tab bar (a menu that
 * opened under the tab bar put "End listings" where a tap changed screens),
 * never off either side of the screen. If it is taller than the room it
 * gets, it scrolls inside itself.
 *
 * Returns the classes and the style for the panel, which must be
 * `absolute` inside the trigger's `relative` wrapper. */
export function usePlacement(open, rootRef, panelRef, align = "left") {
  const [place, setPlace] = useState({ up: false, maxHeight: undefined, shift: 0 });

  useLayoutEffect(() => {
    if (!open || !rootRef.current || !panelRef.current) return undefined;
    const measure = () => {
      const panel = panelRef.current;
      const root = rootRef.current;
      if (!panel || !root) return;
      const band = visibleBand();
      const at = root.getBoundingClientRect();
      const margin = 6;   // the gap to the trigger; the band has its own room
      const natural = panel.scrollHeight;
      const below = band.bottom - at.bottom - margin;
      const above = at.top - band.top - margin;
      const up = natural > below && above > below;
      const maxHeight = Math.max(160, Math.floor(up ? above : below));
      const width = panel.offsetWidth;
      const left = align === "right" ? at.right - width : at.left;
      const lo = band.left + 8;
      const hi = band.right - 8 - width;
      const clamped = hi < lo ? lo : Math.min(Math.max(left, lo), hi);
      setPlace({ up, maxHeight, shift: Math.round(clamped - left) });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, rootRef, panelRef, align]);

  return {
    side: place.up ? "bottom-full mb-1.5" : "top-full mt-1.5",
    style: {
      maxHeight: place.maxHeight,
      ...(align === "right" ? { right: -place.shift } : { left: place.shift }),
    },
  };
}

/* A button that opens a panel of arbitrary content beneath it — a checklist,
 * a small form. For a list of ACTIONS use Menu, which adds the menu roles and
 * arrow-key movement a panel of checkboxes should not have.
 *
 * `trigger` is the button's content; `buttonProps` go to the Button (variant,
 * size, className, aria-label). `align` is which edge the panel hangs from. */
export function Popover({ trigger, label, children, buttonProps = {},
                          align = "left", panelClassName, className }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const id = useId();
  usePopover(open, setOpen, rootRef, { returnFocus: triggerRef });
  const { side, style } = usePlacement(open, rootRef, panelRef, align);
  return (
    <div ref={rootRef} className={cn("relative inline-flex", className)}>
      <Button
        ref={triggerRef}
        variant="ghost"
        size="sm"
        {...buttonProps}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={buttonProps["aria-label"] || label}
      >
        {trigger}
      </Button>
      {open && (
        <motion.div
          ref={panelRef}
          id={id}
          role="dialog"
          aria-label={label}
          initial={{ opacity: 0, y: -4, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.12, ease: "easeOut" }}
          style={style}
          className={cn(
            "absolute z-[45] w-72 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain",
            "bg-card border border-line rounded-card shadow-float p-2",
            side,
            align === "right" ? "right-0" : "left-0",
            panelClassName,
          )}
        >
          {typeof children === "function" ? children({ close: () => setOpen(false) }) : children}
        </motion.div>
      )}
    </div>
  );
}
