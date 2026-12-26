/* The tap that lands on something that was not there when it began.
 *
 * A seller double-taps "Delete" on a draft card. The first tap opens "Delete
 * this listing?"; the dialog draws its buttons in the very next frame, they
 * take taps from that frame on, and on a phone the confirm button sat where
 * the card's own small controls had been. So the second half of one nervous
 * double tap answered a question the seller never saw: a draft deleted for
 * good, a live listing ended.
 *
 * The rule, kept here so every overlay applies the same one: something that
 * has just opened is SETTLING until half a second has passed and any finger
 * that was down when it opened has lifted. While it settles it takes no tap.
 * Once it has settled, a tap still does not count if the press behind it
 * BEGAN while it was settling: a slow second tap that happens to lift after
 * the half second is still the tap that opened it.
 *
 * Only presses of a pointer are judged (a click whose `detail` counts
 * presses). Enter, Space, a screen reader's activate and a script's click()
 * have a detail of 0 and pass: none of them can be the stray half of a
 * double tap, and a dialog never opens with focus on its confirm button, so
 * a key has to be moved there on purpose first. That is also why the unit
 * tests, which only ever call click(), see no delay at all.
 */
import { useCallback, useLayoutEffect, useRef } from "react";

/** How long a just-opened overlay ignores taps: more than the gap between
 *  the two taps of a double tap (Android counts two taps 300ms apart as one
 *  gesture), less than it takes to read a question and move a thumb to it. */
export const SETTLE_MS = 500;
/** A finger still down after this long is not the one that opened it, or
 *  its lift was lost; stop waiting for it. */
const HELD_CAP_MS = 3000;
/** A click comes this soon after the lift that made it, or it was not made
 *  by one (an assistive technology's activate can carry a press count with
 *  no pointer behind it). */
const CLICK_FOLLOWS_MS = 1000;

// Date.now() rather than performance.now(): it is what fake timers move.
const now = () => Date.now();

const downAt = new Map();   // pointers down right now -> when they went down
let lastLift = null;        // { at, began } for the most recent lift

function watch(doc) {
  const idOf = (e) => (e.pointerId ?? "mouse");
  // Capture, on the document: this has to see a press before whatever it
  // presses gets the chance to open something.
  doc.addEventListener("pointerdown", (e) => {
    const t = now();
    // A press whose lift never came (the page hidden mid-press, a native
    // sheet taking the touch) is not held any more; forget it, or the map
    // only ever grows.
    for (const [id, at] of downAt) if (t - at > HELD_CAP_MS) downAt.delete(id);
    downAt.set(idOf(e), t);
  }, true);
  const lift = (e) => {
    const id = idOf(e);
    const t = now();
    lastLift = { at: t, began: downAt.get(id) ?? t };
    downAt.delete(id);
  };
  doc.addEventListener("pointerup", lift, true);
  doc.addEventListener("pointercancel", lift, true);
}
if (typeof document !== "undefined") watch(document);

/** Gate for the clicks of an overlay that is open while `openKey` is truthy.
 *  Returns `allow(nativeEvent)`: false for a tap that arrives before the
 *  overlay has settled, or whose press began before it had. */
export function usePressSettle(openKey, ms = SETTLE_MS) {
  // When it settled; null while it settles (and while closed).
  const settledAt = useRef(null);

  // A layout effect, so that no click can be handled between the overlay
  // appearing and the guard knowing it has just appeared.
  useLayoutEffect(() => {
    settledAt.current = null;
    if (!openKey) return undefined;
    const openedAt = now();
    // Fingers down at the moment it opened, by when each went down (a new
    // press with the same pointer id is a different press). Not one that
    // went down longer ago than the cap: its lift was lost, and waiting the
    // cap out for it on every overlay from then on would leave each one
    // deaf to taps for three seconds.
    const holding = [...downAt.entries()].filter(([, t]) => openedAt - t <= HELD_CAP_MS);
    let timer = 0;
    const check = () => {
      const elapsed = now() - openedAt;
      const stillDown = elapsed < HELD_CAP_MS
        && holding.some(([id, t]) => downAt.get(id) === t);
      if (elapsed >= ms && !stillDown) { settledAt.current = now(); return; }
      timer = setTimeout(check, elapsed < ms ? ms - elapsed : 50);
    };
    timer = setTimeout(check, ms);
    return () => clearTimeout(timer);
  }, [openKey, ms]);

  return useCallback((event) => {
    if (!((event?.detail ?? 0) > 0)) return true;
    if (settledAt.current == null) return false;
    const lift = lastLift;
    const fromThatLift = lift && now() - lift.at < CLICK_FOLLOWS_MS;
    return !(fromThatLift && lift.began < settledAt.current);
  }, []);
}
