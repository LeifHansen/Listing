/* Back: what one press of it does, on every platform the app runs on.
 *
 * The screens are not pages. The whole app is one document at one URL, and
 * the screen showing is a piece of React state (the store's `view`), so a
 * browser left to itself has nothing to go back TO: its history holds one
 * entry for the app — the one the seller arrived on — and Back steps off it
 * to whatever site came before. The Capacitor shell's Android button had a
 * handler of its own (dialog, then the editor, then the dashboard); the web
 * had none, and a seller three screens deep who pressed Back lost the app.
 *
 * Both now share one chain. A press is offered to, in order:
 *
 *   1. An open dialog, through the same Escape path as a keyboard — so a
 *      dialog that refuses to close mid-task refuses here too.
 *   2. The screen's own back, highest priority first and newest among equals
 *      (the editor's "close this listing", which saves a draft or asks about
 *      a live one). Registered with onBackButton / useBackButton.
 *   3. The previous screen. Every screen change pushes a history entry whose
 *      state names the screen, so the browser's own stack IS the app's: going
 *      back a screen is history.back(), and the popstate that follows puts
 *      that screen up. With no screen left behind — the one the seller
 *      arrived on — nothing takes the press: the browser leaves the app, as
 *      it should, and Android puts it in the background (lib/nativeShell).
 *
 * The browser's Back button (and the edge swipe) arrives as a popstate with
 * the browser ALREADY moved, so steps 1 and 2 run from there, and when one
 * of them takes the press the entry the browser dropped is pushed again: a
 * dialog closing costs no screen. Android's button arrives first as a
 * Capacitor event, runs the whole chain, and step 3 does its own
 * history.back() — the popstate that follows is recognised as that and only
 * applies the screen, rather than offering the press to the dialogs twice.
 *
 * Forward is the same stack read the other way: its popstate applies the
 * screen it names, and nothing is asked first. A reload keeps the entry's
 * state, so the app opens on the screen that was showing, with the screens
 * behind it still behind it.
 */
import { useEffect, useRef } from "react";

// ---------- above the screens: dialogs and the screen's own back ----------

const handlers = []; // { run, priority }

/** Register a back handler: `run()` returns true when it handled the press.
 *  Higher priority runs first; among equals, the newest. Returns the
 *  function that unregisters it. */
export function onBackButton(run, priority = 0) {
  const entry = { run, priority };
  handlers.push(entry);
  return () => {
    const i = handlers.indexOf(entry);
    if (i >= 0) handlers.splice(i, 1);
  };
}

/** onBackButton for a component's lifetime, always calling its latest
 *  `run` (so the handler can close over state without re-registering). */
export function useBackButton(run, priority = 0) {
  const latest = useRef(run);
  useEffect(() => { latest.current = run; });
  useEffect(() => onBackButton(() => latest.current(), priority), [priority]);
}

/** Steps 1 and 2. True when a dialog or a screen's handler took the press. */
function takenAboveTheScreens(doc) {
  if (doc.querySelector('[role="dialog"]')) {
    doc.defaultView.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return true;
  }
  const ordered = handlers
    .map((h, i) => ({ ...h, i }))
    .sort((a, b) => b.priority - a.priority || b.i - a.i);
  return ordered.some((h) => h.run() === true);
}

/** One back press, the whole chain. True when something in the app took it;
 *  false means there is nothing left to go back to. */
export function handleBack(doc = document) {
  return takenAboveTheScreens(doc) || goBackAScreen(doc.defaultView);
}

// ---------- the screens, in the browser's history ----------

// history.state[KEY] = { view, depth } on every entry that is the app's.
// `depth` counts screens from the arrival entry: 0 means nothing behind.
const KEY = "screen";
// The screen the store opens on, for an entry that lost its state (a
// reload keeps state, but a replaceState from code that forgot to carry it
// would not). Mirrors the store's initial `view`.
const ARRIVAL_VIEW = "dashboard";

let here = null;      // the entry the app is on: { view, depth }
let show = null;      // the store's setView, while the store is mounted
let ownPop = false;   // a history.back() of goBackAScreen's is in flight

const entryOf = (state) => (state && state[KEY]) || null;

/** The screen the app should open on: the one this history entry names,
 *  when the page is a reload of (or a return to) an entry the app tagged,
 *  else null for a fresh arrival. A reload used to land on the dashboard
 *  whatever was showing; the entry knew better all along. */
export function screenOnArrival(win = window) {
  return entryOf(win.history?.state)?.view || null;
}

/** The store's `view` is this now: make the history say so. The first call
 *  tags the entry the app loaded on; every change after that pushes one. */
export function recordScreen(view, win = window) {
  if (!win.history?.pushState) return;
  if (here === null) {
    // Arrival — or a reload, which keeps the entry's state: the depth stays
    // so Back still walks the screens that were behind it before the reload
    // (and the store opened on the entry's screen; see screenOnArrival).
    here = { view, depth: entryOf(win.history.state)?.depth || 0 };
    win.history.replaceState({ ...win.history.state, [KEY]: here }, "");
    return;
  }
  // The change history itself just made lands here with `here` already
  // moved: nothing to push. Likewise a tap on the screen already showing.
  if (here.view === view) return;
  ownPop = false;
  here = { view, depth: here.depth + 1 };
  win.history.pushState({ [KEY]: here }, "");
}

/** Step 3. True when there was a previous screen and the app is on its way
 *  back to it (the screen itself changes when the popstate lands). */
export function goBackAScreen(win = window) {
  if (!(here?.depth > 0)) return false;
  ownPop = true;
  win.history.back();
  return true;
}

/** Keep the history in step with the store's screen, and let a popstate
 *  change it. Called once, where `view` lives. */
export function useScreenHistory(view, setView) {
  useEffect(() => {
    show = setView;
    return () => { if (show === setView) show = null; };
  }, [setView]);
  useEffect(() => { recordScreen(view); }, [view]);
}

/** Wire the browser's Back (and Forward) to the screens. Call once, before
 *  the first render. Returns an uninstaller (for tests). */
export function installScreenHistory(win = window) {
  const onPop = (e) => {
    // Before the store has recorded a screen there is nothing of ours to
    // move between — Safari used to fire one of these on load.
    if (here === null) return;
    const was = here;
    const to = entryOf(e.state) || { view: ARRIVAL_VIEW, depth: 0 };
    if (ownPop) {
      // goBackAScreen's own: handleBack already offered the press above the
      // screens, so this only applies the one it chose.
      ownPop = false;
    } else if (to.depth < was.depth && takenAboveTheScreens(win.document)) {
      // The browser moved before anyone asked; put its entry back so the
      // screen stays where it was, under the dialog that just closed.
      win.history.pushState({ [KEY]: was }, "");
      return;
    }
    here = to;
    show?.(to.view);
  };
  win.addEventListener("popstate", onPop);
  return () => win.removeEventListener("popstate", onPop);
}
