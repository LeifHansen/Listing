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
 *
 * The tabs, in the native shells. A browser's Back walks every screen that
 * was opened, tab after tab, and the web keeps that: it is what Back means
 * in a browser. An app's tab bar is not a trail, though. On Android, Back
 * from a tab goes to the start tab and Back from there leaves the app; an
 * iPhone has no system Back at all and a tab bar never stacks. Five tab taps
 * used to cost five presses to get out. So inside the shells, moving between
 * the five tabs REPLACES the entry instead of adding one (the stack is at
 * most Home, the tab showing, and the screens pushed on top of it), and Back
 * from Home is the floor whatever is underneath it.
 *
 * The open listing. The history entry also carries the listing open in the
 * editor, and whose it is, while one is open (noteOpenListing). A reload
 * keeps the entry, and so does iOS reloading the page after the system
 * killed its web process — which it does under memory pressure, typically
 * while the camera is in front. An Android activity the system destroyed
 * starts again at the bundled page with no history at all, so in the shells
 * the same three facts are also written to the device (MIRROR) and a cold
 * start shortly afterwards reads them from there. The app reopens the
 * listing only for the same account (see App), and the device copy only
 * within RESTORE_WITHIN_MS: after that, a launch is a fresh start on Home.
 */
import { useEffect, useRef } from "react";
import { isNative } from "@/lib/platform";
import { onBackground } from "@/lib/appLifecycle";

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

// history.state[KEY] = { view, depth, listing? } on every entry that is the
// app's. `depth` counts screens from the arrival entry: 0 means nothing
// behind. `listing` = { id, user } only while a listing is open on it.
const KEY = "screen";
// The screen the store opens on, for an entry that lost its state (a
// reload keeps state, but a replaceState from code that forgot to carry it
// would not). Mirrors the store's initial `view`.
const ARRIVAL_VIEW = "dashboard";

// The five tabs. `list` and `ebay` are older names for two of them.
const TABS = new Set(["dashboard", "shop", "new", "list", "manage", "settings", "ebay"]);

let here = null;      // the entry the app is on: { view, depth, listing? }
let show = null;      // the store's setView, while the store is mounted
let ownPop = false;   // a history.back() of goBackAScreen's is in flight
let popped = null;    // the view a Back or Forward just put up (arrivedByHistory)
let open = null;      // { view, listing } — the listing open in the editor, and where
let arrival;          // what this page load opens on; computed once (see arrival())

const entryOf = (state) => (state && state[KEY]) || null;

/** Did a Back or Forward put this screen up, rather than a tap or the app?
 *  True from the popstate that applied `view` until the next screen the app
 *  itself opens. Scroll memory reads it: Back puts a screen back where it
 *  was, a tap starts it at the top. */
export function arrivedByHistory(view) {
  return popped !== null && popped === view;
}

// ---------- the device's copy, for a shell that lost its history ----------

const MIRROR = "thryft-last-screen";
/** How long after the app last showed a screen a cold start may still
 *  reopen it. Long enough to cover a trip to the camera or to the eBay app
 *  and back; short enough that opening the app tomorrow starts on Home. */
export const RESTORE_WITHIN_MS = 30 * 60 * 1000;

function readMirror(win) {
  try {
    const saved = JSON.parse(win.localStorage.getItem(MIRROR) || "null");
    return saved && typeof saved.view === "string" ? saved : null;
  } catch (e) {
    return null;
  }
}

function writeMirror(win) {
  if (!here || !isNative()) return;
  try {
    win.localStorage.setItem(MIRROR, JSON.stringify({
      view: here.view, listing: here.listing || null, at: Date.now(),
    }));
  } catch (e) { /* no storage: a cold start opens on Home, as it always did */ }
}

// A listing reopened on arrival that takes the web process down with it
// again would reload, reopen and die in a loop. Each reopen is noted for the
// tab; the same listing is not reopened twice inside this window.
const REOPENED = "thryft-reopened";
const REOPEN_LOOP_MS = 10_000;

function reopenedJustNow(win, id) {
  try {
    const last = JSON.parse(win.sessionStorage.getItem(REOPENED) || "null");
    return !!last && last.id === id && Date.now() - last.at < REOPEN_LOOP_MS;
  } catch (e) {
    return false;
  }
}

/** What this page load opens on: the history entry's screen and listing
 *  when there is one (a reload), else — inside the shells — the device's
 *  copy when it is recent (the system restarted the app), else nothing.
 *  Read once, before the first screen is recorded over it. */
function arrivalOf(win) {
  if (arrival !== undefined) return arrival;
  arrival = null;
  const entry = entryOf(win.history?.state);
  if (entry) {
    arrival = { view: entry.view || null, listing: entry.listing || null, fromDevice: false };
  } else if (isNative()) {
    const saved = readMirror(win);
    if (saved && Date.now() - (Number(saved.at) || 0) < RESTORE_WITHIN_MS) {
      arrival = { view: saved.view, listing: saved.listing || null, fromDevice: true };
      // Taken, not just read: if reopening it is what brought the app down,
      // the next start comes up without it. Seeing it open writes it back.
      try {
        win.localStorage.setItem(MIRROR, JSON.stringify({ ...saved, listing: null }));
      } catch (e) { /* the loop guard below still holds for this tab */ }
    }
  }
  return arrival;
}

/** The screen the app should open on: the one this history entry names,
 *  when the page is a reload of (or a return to) an entry the app tagged,
 *  else null for a fresh arrival. A reload used to land on the dashboard
 *  whatever was showing; the entry knew better all along. In the native
 *  shells a cold start shortly after the system killed the app answers
 *  from the device's copy instead. */
export function screenOnArrival(win = window) {
  return arrivalOf(win)?.view || null;
}

/** The listing that was open when the page went away — { id, user } — or
 *  null. Handed out once: the app reopens it (for the same account only)
 *  and the question does not come up again on this page. */
export function takeListingOnArrival(win = window) {
  const a = arrivalOf(win);
  const listing = a?.listing;
  if (!listing || listing.id == null) return null;
  a.listing = null;
  if (reopenedJustNow(win, listing.id)) return null;
  try {
    win.sessionStorage.setItem(REOPENED, JSON.stringify({ id: listing.id, at: Date.now() }));
  } catch (e) { /* no storage, no loop guard */ }
  return listing;
}

/** Keep the entry the app is on in step with the open listing. */
function syncEntry(win) {
  if (!here || !win.history?.replaceState) return;
  const want = open && open.view === here.view ? open.listing : null;
  const has = here.listing || null;
  if (!(want === has || (want && has && want.id === has.id && want.user === has.user))) {
    const { listing: _drop, ...rest } = here;
    here = want ? { ...rest, listing: want } : rest;
    win.history.replaceState({ ...win.history.state, [KEY]: here }, "");
  }
  writeMirror(win);
}

/** The listing open in the editor on `view` ({ id, user }), or null when
 *  none is. Written into the history entry for that screen, so a reload
 *  can reopen it. Safe to call before or after the screen change it goes
 *  with is recorded: the entry for `view` gets it whichever comes first. */
export function noteOpenListing(view, listing, win = window) {
  open = listing && listing.id != null
    ? { view, listing: { id: listing.id, user: listing.user ?? null } } : null;
  syncEntry(win);
}

/** The store's `view` is this now: make the history say so. The first call
 *  tags the entry the app loaded on; every change after that pushes one —
 *  except a move between two tabs inside the native shells, which replaces
 *  the entry it leaves (see the top of this file). */
export function recordScreen(view, win = window) {
  if (!win.history?.pushState) return;
  if (here === null) {
    const a = arrivalOf(win);
    if (a?.fromDevice && a.view === view && view !== ARRIVAL_VIEW) {
      // A cold start put back on the screen it left: Home goes underneath
      // it, where it would have been, so Back still has somewhere to go.
      win.history.replaceState({ ...win.history.state, [KEY]: { view: ARRIVAL_VIEW, depth: 0 } }, "");
      here = { view, depth: 1 };
      win.history.pushState({ [KEY]: here }, "");
    } else {
      // Arrival — or a reload, which keeps the entry's state: the depth
      // stays so Back still walks the screens that were behind it before
      // the reload (and the store opened on the entry's screen; see
      // screenOnArrival). The listing it named is the arrival's now
      // (takeListingOnArrival); the entry names one again once it is open.
      here = { view, depth: entryOf(win.history.state)?.depth || 0 };
      win.history.replaceState({ ...win.history.state, [KEY]: here }, "");
    }
    syncEntry(win);
    return;
  }
  // The change history itself just made lands here with `here` already
  // moved: nothing to push. Likewise a tap on the screen already showing.
  if (here.view === view) return;
  ownPop = false;
  popped = null;
  if (isNative() && TABS.has(here.view) && TABS.has(view) && here.depth > 0) {
    here = { view, depth: here.depth };
    win.history.replaceState({ ...win.history.state, [KEY]: here }, "");
  } else {
    here = { view, depth: here.depth + 1 };
    win.history.pushState({ [KEY]: here }, "");
  }
  syncEntry(win);
}

/** Step 3. True when there was a previous screen and the app is on its way
 *  back to it (the screen itself changes when the popstate lands). */
export function goBackAScreen(win = window) {
  if (!(here?.depth > 0)) return false;
  // Home is where Back stops inside the shells, whatever is under it: Back
  // from the start screen leaves the app.
  if (isNative() && here.view === ARRIVAL_VIEW) return false;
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
    popped = to.view;
    show?.(to.view);
  };
  win.addEventListener("popstate", onPop);
  // The moment the app leaves the screen may be the last moment it runs:
  // the device's copy gets the time it was last seen on this screen.
  const offBackground = onBackground(() => writeMirror(win));
  return () => {
    win.removeEventListener("popstate", onPop);
    offBackground();
  };
}
