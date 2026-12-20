/* Whether the app can reach its server — as far as anything can tell.
 *
 * Two different things get called "offline", and the app must not confuse
 * them, because what the seller should do is different:
 *
 *   "offline"       the device says it has no network (navigator.onLine is
 *                   false, the `offline` event). Certain when it says no.
 *   "unreachable"   the device believes it is online — hotel wifi, one bar,
 *                   the server is down — but a request died without an
 *                   answer. This is evidence, not a verdict: the next request
 *                   is still worth making, and one answer clears it.
 *   "online"        neither of the above.
 *
 * navigator.onLine === true proves nothing (it is true on any connected
 * network, working or not; an Android webview that was never told otherwise
 * reports true forever). So the request layer reports what actually happened:
 *
 *   reportReachable()     the server answered — ANY answer, an error status
 *                         included. It is there.
 *   reportUnreachable()   a request ended with no answer at all (a network
 *                         error or a timeout, not an abort the app asked for).
 *
 * In the native shell, the Network plugin (when the build carries it) feeds
 * the device's word through reportDevice() as well; see installConnectivity.
 *
 * Everything else reads:
 *
 *   connectivity()              "online" | "offline" | "unreachable"
 *   isOnline()                  connectivity() === "online"
 *   onConnectivityChange(fn)    fn(state) on each change; returns unsubscribe
 *   useConnectivity()           the same, as a React hook
 *
 * Nothing here promises that work can be done offline. It exists so the app
 * can say the truth — "not sent yet, no connection" instead of "saved", or
 * instead of a spinner that never ends — and try again when the answer
 * changes.
 */
import { useSyncExternalStore } from "react";

import { onForeground } from "@/lib/appLifecycle";

const listeners = new Set();
let device = true;      // what the device claims
let reachable = true;   // what the last request showed
let state = "online";

function compute() {
  if (!device) return "offline";
  return reachable ? "online" : "unreachable";
}

function settle() {
  const next = compute();
  if (next === state) return;
  state = next;
  for (const fn of [...listeners]) {
    try {
      fn(state);
    } catch (e) { /* one listener's failure is not the others' */ }
  }
}

export function connectivity() {
  return state;
}

export function isOnline() {
  return state === "online";
}

export function onConnectivityChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useConnectivity() {
  return useSyncExternalStore(onConnectivityChange, connectivity, () => "online");
}

export function reportReachable() {
  reachable = true;
  settle();
}

export function reportUnreachable() {
  reachable = false;
  settle();
}

/** For a source that knows the device's network state better than the
 *  webview does (the native Network plugin). */
export function reportDevice(hasNetwork) {
  device = !!hasNetwork;
  // A network that just came back has not failed anything yet.
  if (device) reachable = true;
  settle();
}

/** Start listening to the device. Call once, before the first render.
 *  Returns an uninstaller (for tests). */
export function installConnectivity(win = window) {
  device = win.navigator?.onLine !== false;
  reachable = true;
  state = compute();
  let live = true;

  const onOnline = () => reportDevice(true);
  const onOffline = () => reportDevice(false);
  win.addEventListener("online", onOnline);
  win.addEventListener("offline", onOffline);

  // The native shell's Network plugin, in a build that carries it, knows the
  // device's network better than the webview does: an Android webview that
  // was never told otherwise reports navigator.onLine true forever. Read once
  // at start and on every change. A plugin that is missing, or that fails,
  // leaves the web events above in charge. (Read off window.Capacitor rather
  // than imported, so a build without the plugin needs nothing.)
  const handles = [];
  const network = win.Capacitor?.Plugins?.Network;
  const hear = (status) => {
    if (live && typeof status?.connected === "boolean") reportDevice(status.connected);
  };
  // The same answer, read on the way back on screen (below): only a change
  // is news, because reportDevice(true) also clears "unreachable".
  const recheck = (status) => {
    if (typeof status?.connected === "boolean" && status.connected !== device) hear(status);
  };
  const askPlugin = (then = hear) => {
    try {
      Promise.resolve(network.getStatus?.()).then(then, () => {});
    } catch (e) { /* the web events still work */ }
  };
  if (network) {
    askPlugin();
    try {
      handles.push(Promise.resolve(network.addListener?.("networkStatusChange", hear))
        .catch(() => null));
    } catch (e) { /* the web events still work */ }
  }

  // Asked again on the way back on screen. An `online` event that came while
  // the page was frozen may never be delivered, and since a request is now
  // refused while the device says it has no network, a stale "offline" would
  // stop the whole app rather than one screen. Only a CHANGE is reported, so
  // coming back does not wipe what the last request showed.
  const stopResync = onForeground(() => {
    if (network?.getStatus) {
      askPlugin(recheck);
      return;
    }
    const hasNetwork = win.navigator?.onLine !== false;
    if (live && hasNetwork !== device) reportDevice(hasNetwork);
  });

  return () => {
    live = false;
    stopResync();
    win.removeEventListener("online", onOnline);
    win.removeEventListener("offline", onOffline);
    for (const handle of handles) {
      handle.then((h) => h?.remove?.()).catch(() => {});
    }
    listeners.clear();
    device = true;
    reachable = true;
    state = "online";
  };
}
