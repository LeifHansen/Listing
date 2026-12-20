/* Screens fetched on first use must never cost the seller anything they can
 * see: no empty main area, no flash, no lost typing, no dead app.
 *
 * The editor, the listings manager, Shop and Settings are files of their own
 * now (CP-14), fetched in the background once the app is idle. That only
 * stays invisible if a screen whose file is already here mounts on the
 * commit that asked for it (as when everything was one file); a screen that
 * mounted while its file was on its way is never swapped for another copy
 * when the file lands (a remount would throw away what was typed); a wait
 * shows words, not nothing; and a file that cannot be fetched is a screen
 * with "Try again", inside the bars, rather than a crash of the whole app.
 * These pin each of those rules on lib/lazyRoute directly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const reported = [];
vi.mock("@/lib/clientErrors", () => ({
  reportClientError: (kind, error) => reported.push({ kind, message: String(error?.message || error) }),
}));

const { lazyRoute, preloadWhenIdle, RouteBoundary, RouteLoading, FAILURE_STANDS_MS } = await import("./lazyRoute");

let root;
let host;

beforeEach(() => {
  reported.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
});

/** A load() whose answer the test gives, when it wants to. */
function deferredLoad() {
  const calls = [];
  const load = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
  return { load, calls };
}

let mounts = 0;
function Screen({ label = "the screen" }) {
  useEffect(() => { mounts += 1; }, []);
  const [typed, setTyped] = useState("");
  return (
    <div>
      <p data-testid="screen">{label}</p>
      <input aria-label="Title" value={typed} onChange={(e) => setTyped(e.target.value)} />
    </div>
  );
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe("a screen fetched on first use", () => {
  beforeEach(() => { mounts = 0; });

  it("mounts on the very commit that asks for it when its file is already here", async () => {
    const Route = lazyRoute(() => Promise.resolve({ Screen }), (m) => m.Screen);
    await Route.preload();
    expect(Route.isLoaded()).toBe(true);
    // No await between the render and the look: if the screen suspended even
    // once, the fallback would be what is on the page here.
    act(() => {
      root.render(<Suspense fallback={<RouteLoading />}><Route /></Suspense>);
    });
    expect(host.querySelector("[data-testid=screen]")?.textContent).toBe("the screen");
    expect(host.querySelector("[role=status]")).toBeNull();
  });

  it("shows a status with words in it while its file is on its way, then the screen", async () => {
    const { load, calls } = deferredLoad();
    const Route = lazyRoute(load, (m) => m.Screen);
    act(() => {
      root.render(<Suspense fallback={<RouteLoading />}><Route /></Suspense>);
    });
    const status = host.querySelector("[role=status]");
    expect(status).not.toBeNull();
    expect(status.textContent.trim()).toBe("Loading…");
    expect(calls).toHaveLength(1);
    await act(async () => { calls[0].resolve({ Screen }); });
    expect(host.querySelector("[data-testid=screen]")).not.toBeNull();
    expect(host.querySelector("[role=status]")).toBeNull();
  });

  it("is not mounted a second time when its file arrives after it was asked for", async () => {
    const { load, calls } = deferredLoad();
    const Route = lazyRoute(load, (m) => m.Screen);
    function Parent({ n }) {
      return <Suspense fallback={<RouteLoading />}><Route label={`render ${n}`} /></Suspense>;
    }
    act(() => { root.render(<Parent n={1} />); });
    await act(async () => { calls[0].resolve({ Screen }); });
    expect(mounts).toBe(1);
    // Something typed, then the parent draws again (as it does on every
    // store change): the file is "here" now, but this copy of the screen
    // must stay the one on the page, with what was typed in it.
    const input = host.querySelector("input");
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      set.call(input, "Levi's 501");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => { root.render(<Parent n={2} />); });
    expect(host.querySelector("[data-testid=screen]").textContent).toBe("render 2");
    expect(host.querySelector("input").value).toBe("Levi's 501");
    expect(mounts).toBe(1);
  });

  it("fetches its file once however many times it is asked for", async () => {
    const load = vi.fn(() => Promise.resolve({ Screen }));
    const Route = lazyRoute(load, (m) => m.Screen);
    await Promise.all([Route.preload(), Route.preload()]);
    act(() => { root.render(<Suspense fallback={null}><Route /></Suspense>); });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("can fetch its file again after a fetch failed", async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
      .mockResolvedValueOnce({ Screen });
    const Route = lazyRoute(load, (m) => m.Screen);
    await expect(Route.preload()).rejects.toThrow(/Failed to fetch/);
    expect(Route.isLoaded()).toBe(false);
    await expect(Route.preload()).resolves.toEqual({ default: Screen });
    expect(Route.isLoaded()).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps waiting, rather than drawing nothing, while a new build replaces the page", async () => {
    // lib/staleBuild cancels the import error to reload onto the new build,
    // and the import then comes back empty.
    const Route = lazyRoute(() => Promise.resolve(undefined), (m) => m.Screen);
    let settled = false;
    Route.preload().then(() => { settled = true; }, () => { settled = true; });
    act(() => {
      root.render(<Suspense fallback={<RouteLoading />}><Route /></Suspense>);
    });
    await flush();
    await flush();
    expect(settled).toBe(false);
    expect(host.querySelector("[role=status]")?.textContent.trim()).toBe("Loading…");
  });
});

describe("fetching the tabs' screens ahead of time", () => {
  function fakeWindow({ idle = true } = {}) {
    const listeners = {};
    const w = {
      idleCalls: [],
      timers: [],
      cancelled: [],
      addEventListener: (t, fn) => { (listeners[t] ||= new Set()).add(fn); },
      removeEventListener: (t, fn) => { listeners[t]?.delete(fn); },
      fire: (t) => [...(listeners[t] || [])].forEach((fn) => fn()),
      listening: (t) => (listeners[t]?.size || 0),
      setTimeout: (fn, ms) => { w.timers.push({ fn, ms }); return w.timers.length; },
      clearTimeout: (id) => w.cancelled.push(`timer ${id}`),
    };
    if (idle) {
      w.requestIdleCallback = (fn, opts) => { w.idleCalls.push({ fn, opts }); return w.idleCalls.length; };
      w.cancelIdleCallback = (id) => w.cancelled.push(`idle ${id}`);
    }
    return w;
  }
  const route = () => ({ preload: vi.fn(() => Promise.resolve({})) });

  it("fetches every tab's screen once, when the app has gone quiet", () => {
    const w = fakeWindow();
    const routes = [route(), route(), route()];
    preloadWhenIdle(routes, w);
    expect(routes.every((r) => r.preload.mock.calls.length === 0)).toBe(true);
    expect(w.idleCalls[0].opts).toEqual({ timeout: 4000 });
    w.idleCalls[0].fn();
    expect(routes.map((r) => r.preload.mock.calls.length)).toEqual([1, 1, 1]);
    // A tap afterwards asks for nothing more.
    w.fire("pointerdown");
    expect(routes.map((r) => r.preload.mock.calls.length)).toEqual([1, 1, 1]);
    expect(w.listening("pointerdown")).toBe(0);
    expect(w.listening("keydown")).toBe(0);
  });

  it("fetches them at the first touch or key press when that comes before the quiet", () => {
    for (const input of ["pointerdown", "keydown"]) {
      const w = fakeWindow();
      const routes = [route(), route()];
      preloadWhenIdle(routes, w);
      w.fire(input);
      expect(routes.map((r) => r.preload.mock.calls.length)).toEqual([1, 1]);
      expect(w.cancelled).toEqual(["idle 1"]);
      w.idleCalls[0].fn();
      expect(routes.map((r) => r.preload.mock.calls.length)).toEqual([1, 1]);
    }
  });

  it("falls back to a short timer where the browser has no idle callback (Safari)", () => {
    const w = fakeWindow({ idle: false });
    const routes = [route()];
    preloadWhenIdle(routes, w);
    expect(w.timers).toHaveLength(1);
    expect(w.timers[0].ms).toBe(1500);
    w.timers[0].fn();
    expect(routes[0].preload).toHaveBeenCalledTimes(1);
  });

  it("fetches nothing once cancelled (the app went away first)", () => {
    const w = fakeWindow();
    const routes = [route()];
    const cancel = preloadWhenIdle(routes, w);
    cancel();
    w.fire("pointerdown");
    expect(routes[0].preload).not.toHaveBeenCalled();
    expect(w.cancelled).toEqual(["idle 1"]);
  });

  it("says nothing about a file that failed to arrive ahead of time", async () => {
    const w = fakeWindow();
    const failing = { preload: vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))) };
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      preloadWhenIdle([failing], w);
      w.idleCalls[0].fn();
      await new Promise((r) => setTimeout(r, 0));
      expect(failing.preload).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("a screen that failed to load or to draw", () => {
  beforeEach(() => {
    // React and the boundary both log a caught error; that is wanted (the
    // smoke gate reads it) but is noise here.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  function Shell({ Route, retry }) {
    return (
      <div>
        <nav data-testid="bars">Home Sell Shop Account</nav>
        <RouteBoundary retry={retry ?? Route.preload}>
          <Suspense fallback={<RouteLoading />}><Route /></Suspense>
        </RouteBoundary>
      </div>
    );
  }
  const button = (name) => [...host.querySelectorAll("button")].find((b) => b.textContent.trim() === name);

  it("offers Try again in place of the screen when its file did not arrive, and the screen once it does", async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module: /assets/ManageView.js"))
      .mockResolvedValue({ Screen });
    const Route = lazyRoute(load, (m) => m.Screen);
    act(() => { root.render(<Shell Route={Route} />); });
    await flush();
    const alert = host.querySelector("[role=alert]");
    expect(alert?.querySelector("h2")?.textContent).toBe("This screen didn't load");
    expect(alert.textContent).toMatch(/Check your connection, then try again\./);
    // The bars, and with them every other screen, are still there.
    expect(host.querySelector("[data-testid=bars]")).not.toBeNull();
    expect(reported).toEqual([{ kind: "react", message: expect.stringMatching(/Failed to fetch/) }]);

    await act(async () => { button("Try again").click(); });
    await flush();
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(host.querySelector("[data-testid=screen]")).not.toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("offers Reload once trying again has not helped", async () => {
    const load = vi.fn(() => Promise.reject(new TypeError("Importing a module script failed.")));
    const Route = lazyRoute(load, (m) => m.Screen);
    act(() => { root.render(<Shell Route={Route} />); });
    await flush();
    expect(button("Try again")).toBeDefined();
    await act(async () => { button("Try again").click(); });
    await flush();
    expect(button("Try again")).toBeUndefined();
    expect(button("Reload")).toBeDefined();
    expect(host.querySelector("[role=alert]").textContent).toMatch(/still won't load/);
  });

  it("does not fetch a file that cannot be fetched over and over, and says so instead", async () => {
    // React draws a screen that never got onto the page again from scratch
    // once its wait is over; a fetch per draw would loop for as long as the
    // phone is offline, with only "Loading…" on the screen.
    const load = vi.fn(() => Promise.reject(new TypeError("Failed to fetch dynamically imported module")));
    const Route = lazyRoute(load, (m) => m.Screen);
    act(() => { root.render(<Shell Route={Route} />); });
    for (let i = 0; i < 5; i++) await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[role=alert] h2")?.textContent).toBe("This screen didn't load");
  });

  it("fetches again by itself on a later visit to a screen whose file failed", async () => {
    let now = 1_000_000;
    const load = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch dynamically imported module"))
      .mockResolvedValue({ Screen });
    const Route = lazyRoute(load, (m) => m.Screen, () => now);
    act(() => { root.render(<Shell Route={Route} key="first visit" />); });
    await flush();
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    // Home, then back to this screen a little later: a new boundary, a new
    // mount, and the file is asked for again without a tap on Try again.
    act(() => { root.render(<p>Home</p>); });
    now += FAILURE_STANDS_MS;
    act(() => { root.render(<Shell Route={Route} key="second visit" />); });
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(host.querySelector("[data-testid=screen]")).not.toBeNull();
  });

  it("says a screen that broke while drawing ran into a problem, and draws it again on Try again", async () => {
    let broken = true;
    function Fragile() {
      if (broken) throw new Error("Cannot read properties of undefined (reading 'title')");
      return <p data-testid="screen">fixed</p>;
    }
    const Route = lazyRoute(() => Promise.resolve({ Fragile }), (m) => m.Fragile);
    await Route.preload();
    act(() => { root.render(<Shell Route={Route} />); });
    const alert = host.querySelector("[role=alert]");
    expect(alert.querySelector("h2").textContent).toBe("This screen ran into a problem");
    expect(alert.textContent).toMatch(/Your saved listings are safe on the server/);
    broken = false;
    await act(async () => { button("Try again").click(); });
    expect(host.querySelector("[data-testid=screen]")?.textContent).toBe("fixed");
  });
});
