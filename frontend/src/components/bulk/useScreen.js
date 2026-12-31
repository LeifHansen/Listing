import { useSyncExternalStore } from "react";

/* Two questions about the screen that decide how the Manage tools lay
 * themselves out.
 *
 *   narrow -- below Tailwind's `sm` width (40rem, 640px): a phone held
 *             upright. The filters become a full-screen sheet there, the
 *             bulk bar folds into one row, and the amount an action needs is
 *             asked for in a sheet instead of under the bar. It is the width
 *             at which Dialog's `fullOnMobile` turns into the whole screen.
 *   touch  -- the test the CSS `touch:` variant uses (styles/tokens.css):
 *             a phone, or any screen whose pointer is a finger. Where a
 *             `title` tooltip can never be reached, and a field that focuses
 *             itself opens a keyboard nobody asked for.
 *
 * These are written with max-width rather than the `width <` range syntax
 * the CSS uses: an older iOS WebView that cannot read the range form would
 * otherwise answer "not a phone" on a phone.
 *
 * Where matchMedia does not exist (jsdom, in the unit tests) both answers
 * are false: the wide, mouse layout every existing test was written
 * against. A test that wants the phone layout stubs matchMedia. */
export const NARROW_QUERY = "(max-width: 39.99rem)";
export const TOUCH_QUERY = "(max-width: 47.99rem), (pointer: coarse)";

function media(query) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query);
}

const subscribeTo = (query) => (onChange) => {
  const list = media(query);
  if (!list?.addEventListener) return () => {};
  list.addEventListener("change", onChange);
  return () => list.removeEventListener("change", onChange);
};

const subscribeNarrow = subscribeTo(NARROW_QUERY);
const subscribeTouch = subscribeTo(TOUCH_QUERY);

/** Asked once, at the moment it matters (a panel mounting, a tap). */
export const isNarrowScreen = () => !!media(NARROW_QUERY)?.matches;
export const isTouchScreen = () => !!media(TOUCH_QUERY)?.matches;

/** The same answers, kept current: a phone turned on its side re-renders. */
export function useNarrowScreen() {
  return useSyncExternalStore(subscribeNarrow, isNarrowScreen, () => false);
}

export function useTouchScreen() {
  return useSyncExternalStore(subscribeTouch, isTouchScreen, () => false);
}
