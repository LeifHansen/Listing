/* Progressive rendering for a long list: the first `step` rows, then the next
   `step` each time the end of what is rendered comes within `margin` of the
   screen, and a "Show more" the list can offer for anyone who gets there
   another way (a keyboard, a screen reader, a scroll container the observer
   does not see).

   Why: Manage used to mount every listing the seller owns in one go. At 300
   listings that was a 15,000-node page and a two-second freeze on a mid-range
   phone every time the tab was opened, a sort was picked or the layout was
   switched; at a few thousand it is not usable. Forty cards fill several
   phone screens, and the rest arrive while the seller scrolls towards them.

   The count is remembered per list (D10). The shell puts the scroll position
   back when the seller returns to a screen, and a list that came back with
   forty rows after the seller had scrolled to row 150 would leave nothing
   there to scroll back to. So a list that mounts again under the same `key`
   renders at least as many rows as it had, and only a DIFFERENT list (another
   tab, sort, search, filter or layout: a new key while mounted) starts again
   from the top. The memory is a module-level Map, bounded, and gone with the
   page.

   Without IntersectionObserver (jsdom, old webviews) every row renders, which
   is what the screen did before this existed. */
import { startTransition, useCallback, useEffect, useState } from "react";

const remembered = new Map();
// A seller does not keep many lists in their head; the Map only has to cover
// the ones they move between in a session.
const MAX_LISTS = 24;

function remember(key, count) {
  if (key == null) return;
  remembered.delete(key);
  remembered.set(key, count);
  while (remembered.size > MAX_LISTS) remembered.delete(remembered.keys().next().value);
}

/* How many rows the list under `key` had rendered when it was last on
   screen, or undefined. */
export function rememberedRows(key) {
  return remembered.get(key);
}

/* For tests: start from a page that has never shown a list. */
export function forgetRenderWindows() {
  remembered.clear();
}

const observes = () => typeof IntersectionObserver !== "undefined";

/* useRenderWindow(total, { key, step, margin })

   Returns { count, hasMore, more, sentinelRef }:
     count        how many of the `total` rows to render, from the top;
     hasMore      whether any are held back;
     more()       render the next `step` (the "Show more" button's job);
     sentinelRef  a ref for an element placed after the last rendered row:
                  when it comes within `margin` of the screen, the next step
                  renders. The "Show more" button's wrapper does nicely. */
export function useRenderWindow(total, { key, step = 40, margin = "1500px" } = {}) {
  const [state, setState] = useState(() => ({
    key, shown: Math.max(step, remembered.get(key) || 0),
  }));
  // Another list while mounted: from the top. Set during render (React's
  // pattern for state that follows a prop), so the first paint of the new
  // list already has the short window rather than the old list's count.
  let shown = state.shown;
  if (state.key !== key) {
    shown = step;
    setState({ key, shown: step });
  }
  const all = !observes();
  const count = all ? total : Math.min(shown, total);
  const hasMore = count < total;

  const more = useCallback(() => {
    setState((s) => ({ ...s, shown: s.shown + step }));
  }, [step]);

  // Remembered after every change, so whatever unmounts the list (the editor
  // opening over it, another tab of the app, a reload of the page of
  // listings) finds the count where it left it.
  useEffect(() => {
    if (total > 0) remember(key, count);
  }, [key, count, total]);

  // The element after the last row, as state, so the observer follows it in
  // and out of the DOM.
  const [sentinel, sentinelRef] = useState(null);
  useEffect(() => {
    if (all || !sentinel || !hasMore) return undefined;
    // A new observer per step, on purpose: observing reports the current
    // state straight away, so a step too short to push the sentinel out of
    // the margin is followed by another one without waiting for a scroll.
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        // A transition, so a step of cards renders in slices the browser can
        // paint between instead of one long task under the seller's thumb.
        startTransition(() => setState((s) => (s.key === key
          ? { ...s, shown: Math.max(s.shown, count + step) } : s)));
      }
    }, { rootMargin: margin });
    io.observe(sentinel);
    return () => io.disconnect();
  }, [all, sentinel, hasMore, count, step, key, margin]);

  return { count, hasMore, more, sentinelRef };
}
