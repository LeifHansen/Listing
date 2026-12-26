import { useEffect, useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Check, MoreHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./Button";
import { usePlacement, usePopover } from "./Popover";

/* Menu — a button that opens a short list of actions beneath it.
 *
 * The editor's header used to carry five buttons (My drafts, Start over,
 * Delete, Exit, Back to batch) and its publish bar four more (Cancel,
 * Delete, Check, Save Draft), most of them pressed once a month. They are
 * one ⋯ now (LISTING_REDESIGN.md, "Header"), and this is the first popover
 * the app has had: Dialog is modal and the notifications bell draws its own
 * panel. What this holds is the part every menu gets wrong on its own:
 *
 *  - it closes on a click anywhere outside it, on Escape, and after an item
 *    is chosen -- a menu that stays open over the form is a modal with no
 *    scrim;
 *  - the list is `role="menu"` with `role="menuitem"` entries, and the
 *    trigger says `aria-expanded` and `aria-haspopup`, so a screen reader
 *    hears a menu and not a column of buttons;
 *  - arrow keys move between items, Home/End jump, typing a letter jumps to
 *    the next item that starts with it, Tab leaves, and focus lands on the
 *    first item when the menu opens;
 *  - focus goes back to the trigger when the menu closes by Escape, by Back
 *    or by a choice, so a keyboard user carries on from where they were;
 *  - Back closes the menu and does nothing else (usePopover);
 *  - it opens downwards, or upwards when there is more room there, inside
 *    the strip between the app bar and the tab bar, and scrolls inside
 *    itself when it is taller than that (usePlacement). A menu that ran on
 *    under the tab bar put "End listings" where a tap changed screens;
 *  - a hint sits UNDER its label and wraps, and the list is never wider than
 *    the screen. Beside the label, a long hint ("Buyers waiting first, then
 *    newest changes") squeezed the label to nothing and pushed the page
 *    sideways (MG-07).
 *
 * `items`: [{ label, icon, onSelect, danger, disabled, hint, divider,
 * checked, className }].
 * An item with `divider` draws a rule above itself. `hint` is a short
 * note under the label (a shortcut, a consequence). `checked` (true/false)
 * makes the item one of a radio set — a sort order, say — read as
 * `menuitemradio` with a tick on the chosen one. `className` lands on the
 * item's <li>, so a menu can hold entries that only exist at one screen size
 * (the Manage bulk bar folds its overflow into More on a phone). */
const ITEM_SELECTOR = '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])';

/* The enabled items actually on screen. An item can be in the DOM and hidden
   at this screen size (its `className`), and focus must skip it. */
function visibleItems(list) {
  return [...(list?.querySelectorAll(ITEM_SELECTOR) || [])].filter((el) => {
    const li = el.closest("li");
    return !li || window.getComputedStyle(li).display !== "none";
  });
}

export function Menu({ items, label = "More actions", className,
                      size = "icon", variant = "ghost", children, disabled,
                      triggerClassName, align = "right" }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const triggerRef = useRef(null);
  const typed = useRef({ text: "", at: 0 });
  const id = useId();

  usePopover(open, setOpen, rootRef, { returnFocus: triggerRef });
  const { side, style } = usePlacement(open, rootRef, listRef, align === "left" ? "left" : "right");

  // Focus the first item once the list is on screen, so the keyboard path
  // (Enter on the trigger) lands somewhere useful. Without scrolling: this
  // runs before the list has been placed, and a focus that scrolled the page
  // to it pushed the placed list half off the top of a small phone.
  useEffect(() => {
    if (!open) return;
    const first = visibleItems(listRef.current)[0];
    first?.focus({ preventScroll: true });
  }, [open]);

  const focusItem = (el) => {
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "nearest" });
  };

  const onKeyDown = (e) => {
    // Visible ones only: an item hidden at this screen size (`className`)
    // is in the DOM but must not take the focus.
    const items_ = visibleItems(listRef.current);
    if (!items_.length) return;
    const i = items_.indexOf(document.activeElement);
    const go = (n) => { e.preventDefault(); focusItem(items_[(n + items_.length) % items_.length]); };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items_.length - 1);
    else if (e.key === "Tab") {
      // Out of the menu, onwards from the trigger: the items are not in
      // the tab order, so the next stop is whatever follows the menu.
      triggerRef.current?.focus();
      setOpen(false);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Typeahead: letters typed within half a second build one prefix;
      // a single repeated letter steps through the items that start with it.
      const now = Date.now();
      const key = e.key.toLowerCase();
      const prev = now - typed.current.at < 500 ? typed.current.text : "";
      const text = prev === key ? key : prev + key;
      typed.current = { text, at: now };
      const label = (el) => (el.querySelector("[data-label]")?.textContent || el.textContent).trim().toLowerCase();
      const from = text.length === 1 ? i + 1 : Math.max(i, 0);
      const order = [...items_.slice(from), ...items_.slice(0, from)];
      const hit = order.find((el) => label(el).startsWith(text));
      if (hit) { e.preventDefault(); focusItem(hit); }
    }
  };

  const choose = (item) => {
    setOpen(false);
    // Before the action: whatever it opens (a confirm, say) takes the focus
    // from here and gives it back here when it closes.
    triggerRef.current?.focus();
    item.onSelect?.();
  };

  return (
    <div ref={rootRef} className={cn("relative inline-flex", className)}>
      <Button
        ref={triggerRef}
        variant={variant}
        size={size}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        className={triggerClassName}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={label}
      >
        {children || <MoreHorizontal aria-hidden />}
      </Button>
      {open && (
          <motion.ul
            ref={listRef}
            id={id}
            role="menu"
            aria-label={label}
            onKeyDown={onKeyDown}
            initial={{ opacity: 0, y: -4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.12, ease: "easeOut" }}
            style={style}
            className={cn(
              "absolute z-[45] w-max min-w-56 max-w-[min(22rem,calc(100vw-2rem))] py-1.5",
              "overflow-y-auto overscroll-contain",
              "bg-card border border-line rounded-card shadow-float",
              side,
              align === "left" ? "left-0" : "right-0",
            )}
          >
            {items.filter(Boolean).map((item, i) => (
              <li key={item.key || item.label} role="none"
                className={cn(item.divider && i > 0 && "border-t border-line mt-1.5 pt-1.5",
                  item.className)}>
                <button
                  type="button"
                  role={item.checked == null ? "menuitem" : "menuitemradio"}
                  aria-checked={item.checked == null ? undefined : !!item.checked}
                  // Arrow keys move between items; Tab leaves the menu.
                  tabIndex={-1}
                  disabled={item.disabled}
                  title={item.title}
                  onClick={() => choose(item)}
                  className={cn(
                    // 44px rows, 48 under a finger; the text wraps rather
                    // than being cut, so a row grows with a large text size.
                    "w-full flex items-center gap-2.5 px-3.5 py-2.5 min-h-11 touch:min-h-12",
                    "text-left text-14 font-semibold",
                    "cursor-pointer transition-colors duration-100 outline-none",
                    "[&_svg]:size-4 [&_svg]:shrink-0",
                    item.danger ? "text-error-ink hover:bg-error-soft focus-visible:bg-error-soft"
                      : "text-ink hover:bg-bg-sunken focus-visible:bg-bg-sunken",
                    // Keyboard focus shows as a ring as well as a tint.
                    "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-ink",
                    item.disabled && "opacity-45 cursor-default hover:bg-transparent",
                  )}
                >
                  {item.icon}
                  <span className="flex-1 min-w-0">
                    <span data-label className="block break-words">{item.label}</span>
                    {item.hint && (
                      <span className="block text-xs font-medium text-ink-secondary break-words">{item.hint}</span>
                    )}
                  </span>
                  {item.checked != null && (
                    <Check aria-hidden className={cn("text-blue-ink", !item.checked && "invisible")} />
                  )}
                </button>
              </li>
            ))}
          </motion.ul>
      )}
    </div>
  );
}
