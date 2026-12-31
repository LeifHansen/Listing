/* A screen's file fetched ahead of time that fails to arrive must not reload
 * the app under the seller.
 *
 * The tabs' screens are fetched in the background a few seconds after the
 * app opens, or at the first tap (lib/lazyRoute). lib/staleBuild reloads the
 * page when a lazily loaded file is missing, because after a deploy that is
 * what a missing file usually means. But on a flaky connection a preload
 * also fails, and the reload came with no warning, seconds after the app
 * opened or under the seller's first tap -- over whatever they were typing,
 * for a screen they had not asked for. The reload stays for a file the
 * seller IS waiting for (a screen they opened, or Try again).
 *
 * Vite tells the window about a failed import (`vite:preloadError`) inside
 * its own catch, before lib/lazyRoute hears of the failure; viteLike() below
 * does the same, so the order the two modules meet in is the real one.
 * Isolated in its own file because lib/lazyRoute counts the fetches on their
 * way across every screen, and other tests leave fetches hanging on purpose.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/clientErrors", () => ({ reportClientError: () => {} }));

const { lazyRoute, onlyPreloading, RouteBoundary, RouteLoading, FAILURE_STANDS_MS } = await import("./lazyRoute");
const { installStaleBuildReload } = await import("./staleBuild");

let root;
let host;
let uninstall = () => {};

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  // React and the boundary log a caught error; wanted, but noise here.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  uninstall();
  uninstall = () => {};
  vi.restoreAllMocks();
});

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function fakeWindow() {
  const store = new Map();
  return Object.assign(new EventTarget(), {
    navigator: { onLine: true },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    location: { reload: vi.fn() },
  });
}

/** A dynamic import as Vite's build wraps it: when it fails, the window is
 *  told first (cancelable); if a listener cancelled, the import comes back
 *  empty instead of failing. `fail()` fails the latest one asked for. */
function viteLike(win) {
  let reject = null;
  const load = () => {
    return new Promise((_, no) => { reject = no; }).catch((error) => {
      const event = new Event("vite:preloadError", { cancelable: true });
      event.payload = error;
      win.dispatchEvent(event);
      if (!event.defaultPrevented) throw error;
      return undefined;
    });
  };
  const fail = () => reject(new TypeError("Failed to fetch dynamically imported module: /assets/ManageView-1.js"));
  return { load, fail };
}

function Shell({ Route }) {
  return (
    <RouteBoundary retry={Route.load}>
      <Suspense fallback={<RouteLoading />}><Route /></Suspense>
    </RouteBoundary>
  );
}

describe("a screen's file fetched ahead of time that fails", () => {
  it("does not reload the app: nobody was waiting for it", async () => {
    const win = fakeWindow();
    uninstall = installStaleBuildReload(win, { onlyPreloading });
    const file = viteLike(win);
    const Route = lazyRoute(file.load, (m) => m.Screen);

    const preload = Route.preload().catch(() => {});
    expect(onlyPreloading()).toBe(true);
    file.fail();
    await preload;

    expect(win.location.reload).not.toHaveBeenCalled();
    // Nothing is on its way any more, so nothing is "only a preload" either.
    expect(onlyPreloading()).toBe(false);
  });

  it("is said, with Try again, when its screen is opened straight after", async () => {
    const win = fakeWindow();
    uninstall = installStaleBuildReload(win, { onlyPreloading });
    const file = viteLike(win);
    const Route = lazyRoute(file.load, (m) => m.Screen);
    const preload = Route.preload().catch(() => {});
    file.fail();
    await preload;

    act(() => { root.render(<Shell Route={Route} />); });
    await flush();
    expect(host.querySelector("[role=alert] h2")?.textContent).toBe("This screen didn't load");
    expect(win.location.reload).not.toHaveBeenCalled();
  });

  it("reloads onto a new build when the seller opens the screen and its file fails again", async () => {
    let now = 1_000_000;
    const win = fakeWindow();
    uninstall = installStaleBuildReload(win, { onlyPreloading });
    const file = viteLike(win);
    const Route = lazyRoute(file.load, (m) => m.Screen, () => now);
    const preload = Route.preload().catch(() => {});
    file.fail();
    await preload;
    expect(win.location.reload).not.toHaveBeenCalled();

    // Later, the seller opens the screen: this fetch is waited for.
    now += FAILURE_STANDS_MS;
    act(() => { root.render(<Shell Route={Route} />); });
    expect(onlyPreloading()).toBe(false);
    await act(async () => { file.fail(); });
    await flush();

    expect(win.location.reload).toHaveBeenCalledTimes(1);
    // While the page goes, the screen keeps waiting rather than erroring.
    expect(host.querySelector("[data-route-loading]")).not.toBeNull();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("counts a preload the seller then waits for as theirs", async () => {
    const win = fakeWindow();
    uninstall = installStaleBuildReload(win, { onlyPreloading });
    const file = viteLike(win);
    const Route = lazyRoute(file.load, (m) => m.Screen);
    Route.preload().catch(() => {});
    // The tab is tapped while the background fetch is still on its way.
    act(() => { root.render(<Shell Route={Route} />); });
    expect(onlyPreloading()).toBe(false);
    await act(async () => { file.fail(); });
    await flush();
    expect(win.location.reload).toHaveBeenCalledTimes(1);
  });

  it("counts Try again as the seller waiting for the file", async () => {
    const win = fakeWindow();
    uninstall = installStaleBuildReload(win, { onlyPreloading });
    const file = viteLike(win);
    const Route = lazyRoute(file.load, (m) => m.Screen);
    const preload = Route.preload().catch(() => {});
    file.fail();
    await preload;
    act(() => { root.render(<Shell Route={Route} />); });
    await flush();
    const tryAgain = [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === "Try again");
    expect(tryAgain).toBeDefined();

    act(() => { tryAgain.click(); });
    expect(onlyPreloading()).toBe(false);
    await act(async () => { file.fail(); });
    await flush();
    expect(win.location.reload).toHaveBeenCalledTimes(1);
  });
});
