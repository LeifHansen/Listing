import { useSyncExternalStore } from "react";

/* Which of the app's two shells Home is drawn in.
 *
 * From 64rem up the app has its sidebar and wide header (`desk:` in
 * styles/tokens.css); below it, the phone shell with its tab bar. Home keeps
 * the desktop layout it has always had there, and on the phone shell it is a
 * different page: one column, the next action first, the analytics folded
 * away. Those are different blocks in a different order rather than the same
 * blocks restyled, so the choice is made here, in JS, instead of drawing
 * both and hiding one — a hidden copy is still a second "Continue" button to
 * a test and a second set of requests to the server.
 *
 * With no `matchMedia` at all (jsdom), it is the desktop layout: the one
 * every existing Home test was written against.
 */
const QUERY = "(min-width: 64rem)";

function media() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(QUERY);
}

function subscribe(onChange) {
  const m = media();
  if (!m) return () => {};
  // Safari before 14 has only the older listener pair.
  if (m.addEventListener) {
    m.addEventListener("change", onChange);
    return () => m.removeEventListener("change", onChange);
  }
  m.addListener?.(onChange);
  return () => m.removeListener?.(onChange);
}

const snapshot = () => {
  const m = media();
  return m ? !!m.matches : true;
};

export function useDeskShell() {
  return useSyncExternalStore(subscribe, snapshot, () => true);
}
