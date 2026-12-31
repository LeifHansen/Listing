/* Screens fetched when they are first needed, without ever showing nothing.
 *
 * Every nav screen used to be in the one entry chunk the app starts with:
 * the editor, the listings manager and Settings were parsed before Home
 * could draw, on every start, by every seller, whether or not they went
 * there. Home stays in that chunk (it is the landing screen, and the screen
 * any unknown view falls back to); the others are their own files now,
 * fetched in the background as soon as the app is idle (preloadWhenIdle),
 * so by the time a thumb reaches a tab the screen is usually already here.
 *
 * Three rules keep that from costing anything a seller can see:
 *
 *   - A screen whose file is already here renders on the very commit that
 *     asked for it, exactly as before. The component is chosen ONCE per
 *     mount: a screen that mounted while its file was on its way is never
 *     swapped (remounted, losing what was typed) when the file arrives.
 *   - Waiting shows a status with words in it, never an empty main area.
 *   - A file that fails to arrive is a screen with "Try again", not a crash
 *     of the whole app (RouteBoundary). Trying again fetches it again; if
 *     that fails too, Reload is offered. A file missing because a deploy
 *     replaced it is lib/staleBuild's: it reloads the page onto the new
 *     build, and the import comes back empty while it does — which waits
 *     here rather than rendering nothing. That reload is only for a file a
 *     seller is waiting for (onlyPreloading): one fetched ahead of time
 *     that fails costs nothing until its screen is opened.
 */
import { Component, Fragment, lazy, useState } from "react";
import { reportClientError } from "@/lib/clientErrors";
import { Button } from "@/components/ui/Button";

// How long a failed fetch stands before a visit to the screen fetches again.
// React draws a screen that never got onto the page again from scratch once
// what it waited for settles. If each of those draws started a fetch of its
// own, a file that cannot be fetched (offline) would be fetched in a loop,
// with nothing but the loading status on the screen and never an error with
// Try again in it. So for a moment after a failure, the failure is what a
// mount gets; Try again always fetches again, and so does a later visit.
export const FAILURE_STANDS_MS = 3000;

// The screens' files on their way right now, each with whether a seller is
// waiting for it: a screen that was drawn before its file arrived, or Try
// again. One that nobody waits for is a preload (preloadWhenIdle).
const fetching = new Map(); // request -> waited for

/** Is every screen file on its way right now one fetched ahead of time,
 *  with nobody waiting for it? lib/staleBuild asks when a file fails to
 *  arrive, before this module hears of it. A preload that fails is not worth
 *  reloading the app over -- the seller may be typing on Home, and on a
 *  flaky connection the reload is what fails next -- it is said, with Try
 *  again, if and when its screen is opened. A file the seller waits for
 *  that fails may well be a deploy, and a reload is the cure for that. */
export function onlyPreloading() {
  if (fetching.size === 0) return false;
  for (const waited of fetching.values()) if (waited) return false;
  return true;
}

function waitedFor(request) {
  if (fetching.has(request)) fetching.set(request, true);
  return request;
}

/** A screen loaded by `load()` (a dynamic import) and picked out of its
 *  module by `pick`. Render it like the component; `Route.preload()` fetches
 *  it ahead of time, and fetches it again after a fetch that failed. */
export function lazyRoute(load, pick, clock = Date.now) {
  let Loaded = null;
  let pending = null; // the fetch in flight, or the last one if it failed
  let failedAt = 0; // when that last fetch failed; 0 while it has not
  let Lazy = null; // React's wrapper around `pending`, made when first drawn
  const start = () => {
    failedAt = 0;
    Lazy = null;
    const request = load().then(
      (m) => {
        // Vite hands back nothing when lib/staleBuild cancelled the error to
        // reload onto a new build: keep waiting, the page is going.
        if (!m) {
          fetching.delete(request);
          return new Promise(() => {});
        }
        Loaded = pick(m);
        return { default: Loaded };
      },
      (e) => {
        if (pending === request) failedAt = clock();
        throw e;
      },
    );
    pending = request;
    fetching.set(request, false);
    const settled = () => { fetching.delete(request); };
    request.then(settled, settled);
    return request;
  };
  const preload = () => (pending && !failedAt ? pending : start());
  // What a mount waits on: the fetch in flight, or the one that failed a
  // moment ago (to be shown as failed, not fetched again in a loop).
  const waitFor = () => {
    if (!pending || (failedAt && clock() - failedAt >= FAILURE_STANDS_MS)) start();
    waitedFor(pending);
    if (!Lazy) {
      const request = pending;
      Lazy = lazy(() => request);
    }
    return Lazy;
  };
  function Route(props) {
    // Chosen once per mount: a screen on the page is never swapped for
    // another copy of itself (which would lose what was typed in it).
    const [Impl] = useState(() => Loaded || waitFor());
    return <Impl {...props} />;
  }
  Route.preload = preload;
  // The same fetch, for a seller who is waiting for it (Try again).
  Route.load = () => waitedFor(preload());
  Route.isLoaded = () => Loaded !== null;
  return Route;
}

/** Fetch `routes` once the app has drawn and gone quiet, or at the first
 *  touch or key press if that comes sooner. Returns a canceller. */
export function preloadWhenIdle(routes, win = window) {
  let idle = null;
  let timer = null;
  let done = false;
  const inputs = ["pointerdown", "keydown"];
  const stop = () => {
    if (idle !== null) win.cancelIdleCallback?.(idle);
    if (timer !== null) win.clearTimeout(timer);
    inputs.forEach((t) => win.removeEventListener(t, run, true));
  };
  function run() {
    if (done) return;
    done = true;
    stop();
    // A failure here says nothing: it is said, with Try again, if and when
    // the seller opens that screen.
    routes.forEach((r) => r.preload().catch(() => {}));
  }
  if (win.requestIdleCallback) idle = win.requestIdleCallback(run, { timeout: 4000 });
  else timer = win.setTimeout(run, 1500); // WebKit has no idle callback
  inputs.forEach((t) => win.addEventListener(t, run, { capture: true, passive: true }));
  return () => {
    done = true;
    stop();
  };
}

/** What a screen shows while its file is on its way: words for a screen
 *  reader, and the shape of a page for everyone else. */
export function RouteLoading() {
  return (
    <div role="status" data-route-loading="" className="flex flex-col gap-4">
      <span className="sr-only">Loading…</span>
      <div aria-hidden className="h-10 w-48 rounded-card bg-bg-sunken animate-pulse" />
      <div aria-hidden className="h-40 w-full rounded-card bg-bg-sunken animate-pulse" />
      <div aria-hidden className="h-24 w-full rounded-card bg-bg-sunken animate-pulse" />
    </div>
  );
}

// The messages the browsers give a module that could not be fetched.
const NOT_FETCHED = /dynamically imported module|importing a module script failed|failed to fetch|loading chunk|error loading/i;

/** A screen that failed to load or to draw, in place of the screen only:
 *  the bars stay, and so does the way to every other screen. `retry` fetches
 *  the screen's file again before it is drawn again. */
export class RouteBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, attempt: 0, retrying: false, stuck: false };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Seen by the CI smoke gate (a page error) and by the server.
    console.error(error);
    reportClientError("react", error, { componentStack: info && info.componentStack });
  }

  tryAgain = async () => {
    this.setState({ retrying: true });
    try {
      await this.props.retry?.();
      this.setState((s) => ({ error: null, retrying: false, attempt: s.attempt + 1 }));
    } catch (e) {
      this.setState({ retrying: false, stuck: true });
    }
  };

  render() {
    const { error, attempt, retrying } = this.state;
    // Drawn again from scratch after each try (the key), so a screen that
    // failed is not half-kept.
    if (!error) return <Fragment key={attempt}>{this.props.children}</Fragment>;
    const missing = NOT_FETCHED.test(String(error?.message || error));
    // Once trying again has not helped, the next step is the whole app.
    const stuck = this.state.stuck || attempt > 0;
    return (
      <div role="alert" className="mx-auto max-w-md py-12 text-center flex flex-col items-center gap-3">
        <h2 className="font-display font-bold text-19 text-ink">
          {missing ? "This screen didn't load" : "This screen ran into a problem"}
        </h2>
        <p className="text-15 text-ink-secondary">
          {stuck
            ? "It still won't load. Reloading the app usually fixes this."
            : missing
              ? "Check your connection, then try again."
              : "Your saved listings are safe on the server. Trying again usually fixes this."}
        </p>
        {stuck ? (
          <Button onClick={() => window.location.reload()}>Reload</Button>
        ) : (
          <Button onClick={this.tryAgain} disabled={retrying}>
            {retrying ? "Trying…" : "Try again"}
          </Button>
        )}
      </div>
    );
  }
}
