import { useSyncExternalStore } from "react";

/* Which shell is showing: the phone's (tab bar and app bar) or the desktop's
 * (sidebar). The same line as `desk:` in styles/tokens.css, written the same
 * way, so the script and the stylesheet can never disagree about which one
 * a 1000px window is.
 *
 * Messages needs to know in script, not only in CSS, because on a phone a
 * conversation is a level of its own -- Back closes it, the bars step aside,
 * the reply box is pinned to the bottom of the screen -- while on a desktop
 * the conversation sits beside the list and Back means the previous screen.
 *
 * With no matchMedia (a test environment) it answers "phone": the two-level
 * behaviour is the one with something to get wrong. */
const PHONE = "(width < 64rem)";

function query(win) {
  return win && typeof win.matchMedia === "function" ? win.matchMedia(PHONE) : null;
}

/** Is the phone shell showing right now? */
export function isPhoneShell(win = typeof window === "undefined" ? null : window) {
  const q = query(win);
  return q ? q.matches : true;
}

function subscribe(onChange) {
  const q = query(typeof window === "undefined" ? null : window);
  if (!q) return () => {};
  if (q.addEventListener) {
    q.addEventListener("change", onChange);
    return () => q.removeEventListener("change", onChange);
  }
  q.addListener?.(onChange);
  return () => q.removeListener?.(onChange);
}

/** isPhoneShell(), kept current as the window crosses the line. */
export function usePhoneShell() {
  return useSyncExternalStore(subscribe, () => isPhoneShell(), () => true);
}

/** Does Return send, or start a new line? A phone's keyboard has no
 *  Shift+Return, so there Return is the only way to break a line -- and a
 *  stray tap on it sent half a reply to a buyer. With a mouse (a fine
 *  primary pointer) there is a real keyboard, and Enter sends as it always
 *  has, Shift+Enter breaking the line. */
export function returnSends(win = typeof window === "undefined" ? null : window) {
  if (!win || typeof win.matchMedia !== "function") return false;
  return win.matchMedia("(pointer: fine)").matches;
}
