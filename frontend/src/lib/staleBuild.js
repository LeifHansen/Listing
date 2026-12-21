/* Reload once onto a new build when a lazily loaded screen has gone missing.
 *
 * The tabs' screens (lib/lazyRoute), the admin panels, the crosspost wizard
 * and the inbox are files of their own, named by their content hash. A tab
 * left open across a deploy still asks for the old names, which the new image
 * no longer serves, and Vite reports that as `vite:preloadError` — which,
 * unhandled, reached the error boundary and replaced the whole app with its
 * error card. A reload fetches the new index and its new names.
 *
 * Once per minute at most: if the file is missing for some other reason, the
 * second failure is let through to the boundary instead of reloading forever.
 * Never with the phone offline: the file is missing because there is no
 * network, and a reload would trade the app for the browser's offline page.
 * Let through, the screen says it didn't load, with Try again.
 * Never for a screen's file fetched ahead of time that nobody is waiting for
 * (`onlyPreloading`, from lib/lazyRoute): the app would reload under the
 * seller's thumb a few seconds after it opened, or at their first tap, over
 * a file they have not asked for. Its screen says so if they open it, and
 * that fetch, failing again, is the one that reloads.
 * (The native shell bundles every file, so this only ever fires on the web.)
 */
const KEY = "thryft-stale-build-reload";
const WINDOW_MS = 60_000;

export function installStaleBuildReload(win = window, { onlyPreloading = () => false } = {}) {
  const onError = (event) => {
    if (onlyPreloading()) return;
    if (win.navigator?.onLine === false) return;
    try {
      const last = Number(win.sessionStorage.getItem(KEY) || 0);
      if (Date.now() - last < WINDOW_MS) return;
      win.sessionStorage.setItem(KEY, String(Date.now()));
    } catch (e) {
      return; // no storage, no loop guard: let the boundary handle it
    }
    event.preventDefault();
    win.location.reload();
  };
  win.addEventListener("vite:preloadError", onError);
  return () => win.removeEventListener("vite:preloadError", onError);
}
