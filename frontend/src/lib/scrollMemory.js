/* Scroll memory: where each screen was, and when to put it back there.
 *
 * The app is one document, so there is one scroll position for every screen
 * in it. The browser's own restoration cannot help: it restores per history
 * entry, at the moment of the popstate, before React has drawn the screen
 * the entry names, and it knows nothing of a listing opened and closed on the
 * same entry. Left to it, a seller 40 cards down Manage who opened one
 * listing came back to the editor scrolled to its end, and on closing it to
 * a different place in the list, the card they had tapped off screen.
 * Before that the app scrolled to the top on every screen change, so Back
 * lost the place too.
 *
 * So the shell keeps the positions itself, in memory, per screen:
 *
 *   - a screen is a view plus what is showing on it (Manage's section and
 *     tab, or the listing open in the editor) — `screenKey`;
 *   - every scroll is written down against the screen on display;
 *   - a screen the seller TAPPED to starts at the top: a tab is a fresh
 *     start, and the editor always opens at its first field;
 *   - a screen Back (or Forward) put up, and the list a listing was opened
 *     from when the listing closes, go back where they were (`howToArrive`);
 *   - only the tab within a screen changing leaves the position alone.
 *
 * Putting a screen back waits for it to be tall enough: a list that draws in
 * steps, or a screen still loading, is short for a few frames. Each frame
 * scrolls as far as the page allows, until the place fits or a short budget
 * runs out (then the page is left as far down as it went, quietly). The
 * seller touching the screen ends the wait at once: their scroll wins.
 *
 * Positions live in this module, not in history.state. They are only worth
 * anything while the page is alive, and a write to history.state on every
 * scroll is a write the browser throttles and the shell has to serialize.
 * A reload starts at the top (history.scrollRestoration is "manual").
 */
import { useLayoutEffect, useRef } from "react";
import { arrivedByHistory } from "@/lib/back";

/** How long a screen put back may wait to be tall enough. */
export const RESTORE_BUDGET_MS = 1500;

// Two names that are the same screen (see App's VIEWS).
const SAME_SCREEN = { list: "new", ebay: "settings" };

const offsets = new Map(); // screen key -> scrollY last seen on it
let win = null;            // the window installed on
let showing = null;        // the key of the screen on display
let pending = null;        // { key, frame } while a screen is being put back

/** The screen a position belongs to. `listing` is the id open in the editor
 *  (the editor is its own screen); `sub` is what is showing within the
 *  view, such as Manage's section and tab. */
export function screenKey(view, { sub = "", listing = null } = {}) {
  const v = SAME_SCREEN[view] || view || "";
  if (listing != null && listing !== "") return `${v}#listing:${listing}`;
  return sub ? `${v}/${sub}` : v;
}

/** How to show `next` after `prev`. Pure: the answer is
 *  { how: "top" | "restore" | "keep", returnTo } where `returnTo` is the
 *  screen a listing was opened from (carried until the listing closes).
 *
 *  prev, next: { key, view, listing } — `view` already de-aliased or not,
 *  `listing` the open listing's id or null. */
export function howToArrive(prev, next, { byHistory = false, returnTo = null } = {}) {
  if (!prev) return { how: "keep", returnTo: null };
  if (prev.key === next.key) return { how: "keep", returnTo };
  const sameView = (SAME_SCREEN[prev.view] || prev.view) === (SAME_SCREEN[next.view] || next.view);
  if (!sameView && byHistory) {
    // Back or Forward: the screen goes back where it was.
    return { how: "restore", returnTo: next.listing != null ? returnTo : null };
  }
  if (next.listing != null) {
    // Opening a listing, or moving from one to another: its first field.
    // The list it was opened from is remembered for when it closes.
    return { how: "top", returnTo: prev.listing != null ? returnTo : prev.key };
  }
  if (prev.listing != null) {
    // Closing a listing: back to the list it came from, where it was. Closed
    // onto anything else (a deep link), that screen starts at the top.
    return { how: next.key === returnTo ? "restore" : "top", returnTo: null };
  }
  if (!sameView) return { how: "top", returnTo: null };
  // Same screen, another tab within it: leave the position alone.
  return { how: "keep", returnTo };
}

function scrollTop(y) {
  try {
    win.scrollTo({ top: y, left: 0, behavior: "instant" });
  } catch (e) {
    win.scrollTo(0, y);
  }
}

function stopRestoring() {
  if (pending?.frame != null) win.cancelAnimationFrame?.(pending.frame);
  pending = null;
}

function restore(key) {
  const y = offsets.get(key) || 0;
  stopRestoring();
  if (y <= 0) {
    scrollTop(0);
    return;
  }
  const start = Date.now();
  pending = { key, frame: null };
  const step = () => {
    if (!pending || pending.key !== key) return;
    const doc = win.document.documentElement;
    const room = Math.max(0, (doc.scrollHeight || 0) - (win.innerHeight || 0));
    scrollTop(Math.min(y, room));
    if (room >= y || Date.now() - start >= RESTORE_BUDGET_MS) {
      pending = null;
      return;
    }
    pending.frame = (win.requestAnimationFrame || ((f) => win.setTimeout(f, 16)))(step);
  };
  step();
}

/** The screen on display is `key` now; `how` is from howToArrive. */
export function showScreen(key, how = "top") {
  if (!win) return;
  if (pending && pending.key !== key) stopRestoring();
  // The outgoing screen's position is NOT read here. This runs after the
  // incoming screen is in the document, and reading scrollY now gives the
  // position clamped to the new screen's height: a long list left for the
  // short editor would be remembered as the editor's end. Its scroll events
  // wrote it down while it was showing.
  showing = key;
  if (how === "restore") restore(key);
  else if (how === "top") scrollTop(0);
}

/** Where `key` was last seen (for tests and the phone legs). */
export function rememberedOffset(key) {
  return offsets.get(key) || 0;
}

/** Take scroll positions over from the browser. Call once, before the first
 *  render. Returns an uninstaller (for tests). */
export function installScrollMemory(w = window) {
  win = w;
  try {
    if ("scrollRestoration" in w.history) w.history.scrollRestoration = "manual";
  } catch (e) { /* the app still keeps its own positions */ }
  const onScroll = () => {
    // The frames that put a screen back are not the seller's scrolling.
    if (pending || !showing) return;
    offsets.set(showing, w.scrollY || 0);
  };
  // Scroll events are dispatched once per frame, after the frame's changes:
  // one can land after a new screen is up and carry the old screen's
  // clamped position. That one is the new screen's now, which is right.
  // The seller reaching for the page ends any wait to put it back.
  const onInput = () => {
    if (pending) stopRestoring();
  };
  const input = ["pointerdown", "touchstart", "wheel", "keydown"];
  w.addEventListener("scroll", onScroll, { passive: true });
  input.forEach((t) => w.addEventListener(t, onInput, { capture: true, passive: true }));
  return () => {
    stopRestoring();
    w.removeEventListener("scroll", onScroll, { passive: true });
    input.forEach((t) => w.removeEventListener(t, onInput, { capture: true, passive: true }));
    offsets.clear();
    showing = null;
    win = null;
  };
}

/** Show the screen `view` (with `sub` and the open `listing`) at the right
 *  place. Called once, where the screen is rendered: in a layout effect, so
 *  the scroll lands in the same frame as the screen and nothing flashes at
 *  the old offset. */
export function useScrollMemory(view, { sub = "", listing = null } = {}) {
  const key = screenKey(view, { sub, listing });
  const last = useRef(null);
  const returnTo = useRef(null);
  useLayoutEffect(() => {
    const next = { key, view, listing: listing ?? null };
    const { how, returnTo: back } = howToArrive(last.current, next, {
      byHistory: arrivedByHistory(view),
      returnTo: returnTo.current,
    });
    returnTo.current = back;
    last.current = next;
    showScreen(key, how);
  }, [key, view, listing]);
}
