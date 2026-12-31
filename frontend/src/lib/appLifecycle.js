/* When the app leaves the screen, and when it comes back — one place that knows.
 *
 * A phone takes an app off the screen all the time: the seller switches to
 * the eBay app, a call comes in, the screen locks. After that the system may
 * freeze the page, or kill it, without another word. So "the app went to the
 * background" is the last moment anything is guaranteed to run, and it is the
 * moment unsaved work has to be written down, polls have to stop, and long
 * jobs have to be left in a state they can be picked up from.
 *
 * Four different signals say it, depending on where the app runs, and none of
 * them is enough alone:
 *
 *   visibilitychange   every browser and both webviews; the reliable one
 *   pagehide/pageshow  the page is being unloaded or put in the back/forward
 *                      cache (Safari does not always fire visibilitychange
 *                      first)
 *   freeze/resume      Chromium's page lifecycle: a hidden page about to be
 *                      frozen, and thawed
 *   App plugin         the native shell: `appStateChange`, `pause`, `resume`
 *                      arrive from the OS and are sent even when the webview
 *                      has not noticed yet
 *
 * This module folds them into two events and one question, and reports each
 * change ONCE however many signals announce it:
 *
 *   onBackground(fn)   the app has left the screen. fn must do its work
 *                      synchronously (write to storage) or start a request
 *                      that outlives the page (fetch with keepalive); a
 *                      promise it awaits may never resolve.
 *   onForeground(fn)   the app is on screen again. It may have been seconds
 *                      or days: check what went stale, do not assume.
 *   isBackground()     right now.
 *   whenForeground()   a promise: at once on screen, else on the return.
 *   backgroundCount()  how many departures so far, to tell whether one
 *                      happened between two moments.
 *
 * Both return an unsubscribe function. A listener that throws does not stop
 * the others.
 *
 * "Background" here includes iOS's *inactive* state (the app switcher, a
 * system sheet over the app): the app can be killed from there too, so work
 * is flushed on the way in. That makes onForeground fire after short
 * interruptions as well — listeners that refetch should check staleness.
 */

const leaving = new Set();
const returning = new Set();
let away = false;
let departures = 0;

export function isBackground() {
  return away;
}

/** How many times the app has left the screen since it started. Two equal
 *  readings mean it stayed on screen in between — which is how a request
 *  that failed tells "the OS suspended the app under it" (ask again on
 *  return) from "the network failed" (say so). */
export function backgroundCount() {
  return departures;
}

/** Resolves at once while the app is on screen, otherwise when it next
 *  comes back. */
export function whenForeground() {
  if (!away) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = onForeground(() => {
      stop();
      resolve();
    });
  });
}

export function onBackground(fn) {
  leaving.add(fn);
  return () => leaving.delete(fn);
}

export function onForeground(fn) {
  returning.add(fn);
  return () => returning.delete(fn);
}

function tell(listeners, reason) {
  for (const fn of [...listeners]) {
    try {
      fn(reason);
    } catch (e) { /* one listener's failure is not the others' */ }
  }
}

function leave(reason) {
  if (away) return;
  away = true;
  departures += 1;
  tell(leaving, reason);
}

function arrive(reason) {
  if (!away) return;
  away = false;
  tell(returning, reason);
}

/** Start listening. Call once, before the first render. Returns an
 *  uninstaller (for tests). */
export function installAppLifecycle(win = window) {
  const doc = win.document;
  away = doc.visibilityState === "hidden";

  const onVisibility = () => (doc.visibilityState === "hidden" ? leave("hidden") : arrive("visible"));
  const onPageHide = () => leave("pagehide");
  const onPageShow = () => arrive("pageshow");
  const onFreeze = () => leave("freeze");
  const onResume = () => arrive("resume");

  doc.addEventListener("visibilitychange", onVisibility);
  win.addEventListener("pagehide", onPageHide);
  win.addEventListener("pageshow", onPageShow);
  doc.addEventListener("freeze", onFreeze);
  doc.addEventListener("resume", onResume);

  // The native shell. addListener returns a handle or a promise of one,
  // depending on the Capacitor version; both are tolerated, and a plugin that
  // is missing or rejects leaves the web signals above in charge.
  const handles = [];
  const app = win.Capacitor?.Plugins?.App;
  if (app?.addListener) {
    const listen = (name, fn) => {
      try {
        handles.push(Promise.resolve(app.addListener(name, fn)).catch(() => null));
      } catch (e) { /* the web signals still work */ }
    };
    listen("appStateChange", (state) => (state?.isActive ? arrive("active") : leave("inactive")));
    listen("pause", () => leave("pause"));
    listen("resume", () => arrive("resume"));
  }

  return () => {
    doc.removeEventListener("visibilitychange", onVisibility);
    win.removeEventListener("pagehide", onPageHide);
    win.removeEventListener("pageshow", onPageShow);
    doc.removeEventListener("freeze", onFreeze);
    doc.removeEventListener("resume", onResume);
    for (const h of handles) h.then((l) => l?.remove?.());
    leaving.clear();
    returning.clear();
    away = false;
    departures = 0;
  };
}
