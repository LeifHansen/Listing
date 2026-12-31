/* Back in the native shells, and the screen a seller comes back to.
 *
 * lib/back keeps the app's screens in the browser's history (back.test.js
 * pins that part). This file pins what was added on top of it:
 *
 *   - which screen a Back or Forward put up, so scroll memory can put that
 *     screen back where it was instead of at the top;
 *   - inside the Capacitor shells the five tabs are not a trail: moving
 *     between them replaces the entry, and Back from Home leaves the app
 *     (five tab taps used to cost five presses to get out);
 *   - the listing open in the editor rides in the history entry with the
 *     account it belongs to, so a reload (or iOS reloading a killed web
 *     process) can reopen it — once, and never in a loop;
 *   - an Android cold start after the system killed the app reads the same
 *     facts from the device, only for a short while, with Home underneath.
 *
 * The shells are a stand-in `window.Capacitor`, the way appLifecycle.test.js
 * builds one. jsdom's history fires popstate a task after history.back(),
 * like a browser, hence `settle`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let teardown = [];

async function fresh() {
  vi.resetModules();
  return import("./back");
}

// Inside act(), so the screen a popstate set is drawn before the test looks:
// a bare timer could fire in the same turn as jsdom's traversal on a busy
// machine, before React had drawn anything.
const settle = async () => {
  const { act } = await import("react");
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
};

function nativeShell(platform = "android") {
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => platform, Plugins: {} };
}

/** The store as far as the history is concerned (see back.test.js), plus a
 *  way to take it down again, which is what a reload does to it. */
async function mountStore(back) {
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const initial = back.screenOnArrival(window) || "dashboard";
  const s = { view: initial, shown: [], go: null };
  function Store() {
    const [view, setView] = React.useState(initial);
    s.view = view;
    s.go = (v) => React.act(() => setView(v));
    back.useScreenHistory(view, (v) => { s.shown.push(v); setView(v); });
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => { root.render(React.createElement(Store)); });
  const uninstall = back.installScreenHistory(window);
  const down = () => {
    uninstall();
    React.act(() => root.unmount());
  };
  teardown.push(down);
  s.unmount = () => {
    teardown = teardown.filter((d) => d !== down);
    down();
  };
  return s;
}

/** A reload: the page's modules start again; the history entry stays. */
async function reload(s) {
  s.unmount();
  const back = await fresh();
  return { back, s: await mountStore(back) };
}

/** A cold start: modules and history both gone; the device's storage stays. */
async function coldStart(s) {
  s.unmount();
  history.replaceState(null, "", "/");
  const back = await fresh();
  return { back, s: await mountStore(back) };
}

beforeEach(() => {
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  teardown.splice(0).forEach((d) => d());
  delete window.Capacitor;
  vi.useRealTimers();
});

describe("which screen Back or Forward put up", () => {
  it("a screen put up by Back is known as such, and a tap on another screen forgets it", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("settings");
    expect(back.arrivedByHistory("settings")).toBe(false);

    history.back();
    await settle();
    expect(s.view).toBe("manage");
    expect(back.arrivedByHistory("manage")).toBe(true);
    expect(back.arrivedByHistory("settings")).toBe(false);

    s.go("shop");
    expect(back.arrivedByHistory("manage")).toBe(false);
    expect(back.arrivedByHistory("shop")).toBe(false);
  });

  it("Forward counts as history too", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    history.back();
    await settle();
    history.forward();
    await settle();
    expect(s.view).toBe("manage");
    expect(back.arrivedByHistory("manage")).toBe(true);
  });
});

describe("the tabs inside the native shells", () => {
  it("moving between tabs replaces the entry, so one Back from any tab goes Home", async () => {
    nativeShell();
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("shop");
    s.go("settings");
    s.go("new");
    expect(history.state).toEqual({ screen: { view: "new", depth: 1 } });

    expect(back.handleBack(document)).toBe(true);
    await settle();
    expect(s.view).toBe("dashboard");
    // Home now: the next press is not the app's, and Android backgrounds it.
    expect(back.handleBack(document)).toBe(false);
  });

  it("a screen opened from a tab still stacks on it, and Back returns to that tab", async () => {
    nativeShell();
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("messages");
    expect(history.state).toEqual({ screen: { view: "messages", depth: 2 } });
    back.handleBack(document);
    await settle();
    expect(s.view).toBe("manage");
  });

  it("Back from Home leaves the app, even when a tab tap left an entry under it", async () => {
    nativeShell();
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("dashboard"); // the Home tab: replaces Manage's entry, depth stays 1
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 1 } });
    expect(back.goBackAScreen(window)).toBe(false);
    expect(back.handleBack(document)).toBe(false);
  });

  it("on the web every screen still stacks, because that is what a browser's Back walks", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("shop");
    expect(history.state).toEqual({ screen: { view: "shop", depth: 2 } });
    expect(back.handleBack(document)).toBe(true);
    await settle();
    expect(s.view).toBe("manage");
  });
});

describe("the listing open in the editor, across a reload", () => {
  it("the entry names the open listing and its account while it is open, and forgets it when it closes", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    back.noteOpenListing("manage", { id: 41, user: 7 }, window);
    expect(history.state).toEqual({ screen: { view: "manage", depth: 1, listing: { id: 41, user: 7 } } });
    back.noteOpenListing("manage", null, window);
    expect(history.state).toEqual({ screen: { view: "manage", depth: 1 } });
  });

  it("a listing noted before its screen is recorded lands on that screen's entry, not the one before", async () => {
    // Opening a draft from Home: App notes the listing for "new" before the
    // store's effect records the move to "new" (child effects run first).
    const back = await fresh();
    const s = await mountStore(back);
    back.noteOpenListing("new", { id: 9, user: 7 }, window);
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 0 } });
    s.go("new");
    expect(history.state).toEqual({ screen: { view: "new", depth: 1, listing: { id: 9, user: 7 } } });
    history.back();
    await settle();
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 0 } });
  });

  it("a reload hands the listing back once, with its account, on the screen it was open on", async () => {
    let back = await fresh();
    let s = await mountStore(back);
    s.go("manage");
    back.noteOpenListing("manage", { id: 41, user: 7 }, window);

    ({ back, s } = await reload(s));
    expect(s.view).toBe("manage");
    expect(back.takeListingOnArrival(window)).toEqual({ id: 41, user: 7 });
    expect(back.takeListingOnArrival(window)).toBe(null);
    // Back still walks the screens that were behind it.
    expect(history.state.screen.depth).toBe(1);
  });

  it("a fresh arrival has no listing to hand back", async () => {
    const back = await fresh();
    await mountStore(back);
    expect(back.takeListingOnArrival(window)).toBe(null);
  });

  it("the same listing is not handed back twice within ten seconds, so a reopen that crashes cannot loop", async () => {
    let back = await fresh();
    let s = await mountStore(back);
    s.go("new");
    back.noteOpenListing("new", { id: 5, user: 7 }, window);
    ({ back, s } = await reload(s));
    expect(back.takeListingOnArrival(window)).toEqual({ id: 5, user: 7 });
    // Reopened, noted again — and the page dies at once and reloads.
    back.noteOpenListing("new", { id: 5, user: 7 }, window);
    ({ back, s } = await reload(s));
    expect(back.takeListingOnArrival(window)).toBe(null);
    expect(s.view).toBe("new"); // the screen still comes back; only the listing does not
  });
});

describe("a cold start inside the native shells", () => {
  it("the device keeps the screen and the listing, and a start soon after reopens both with Home underneath", async () => {
    nativeShell();
    let back = await fresh();
    let s = await mountStore(back);
    s.go("manage");
    back.noteOpenListing("manage", { id: 41, user: 7 }, window);
    const saved = JSON.parse(localStorage.getItem("thryft-last-screen"));
    expect(saved).toMatchObject({ view: "manage", listing: { id: 41, user: 7 } });

    ({ back, s } = await coldStart(s));
    expect(s.view).toBe("manage");
    expect(back.takeListingOnArrival(window)).toEqual({ id: 41, user: 7 });
    expect(history.state).toEqual({ screen: { view: "manage", depth: 1 } });
    expect(back.handleBack(document)).toBe(true);
    await settle();
    expect(s.view).toBe("dashboard");
    expect(back.handleBack(document)).toBe(false);
  });

  it("a device copy older than the restore window opens on Home, with nothing to reopen", async () => {
    nativeShell();
    let back = await fresh();
    const { RESTORE_WITHIN_MS } = back;
    localStorage.setItem("thryft-last-screen", JSON.stringify({
      view: "manage", listing: { id: 41, user: 7 }, at: Date.now() - RESTORE_WITHIN_MS - 1000,
    }));
    const s = await mountStore(back);
    expect(s.view).toBe("dashboard");
    expect(back.takeListingOnArrival(window)).toBe(null);
  });

  it("the device copy loses its listing as soon as a start takes it, so a crash on reopening does not repeat", async () => {
    nativeShell();
    localStorage.setItem("thryft-last-screen", JSON.stringify({
      view: "new", listing: { id: 5, user: 7 }, at: Date.now(),
    }));
    const back = await fresh();
    expect(back.screenOnArrival(window)).toBe("new");
    expect(JSON.parse(localStorage.getItem("thryft-last-screen")).listing).toBe(null);
  });

  it("the web never writes the device copy: a browser has its own history", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    back.noteOpenListing("manage", { id: 41, user: 7 }, window);
    expect(localStorage.getItem("thryft-last-screen")).toBe(null);
  });

  it("the web ignores a device copy it finds: a fresh tab opens on Home", async () => {
    localStorage.setItem("thryft-last-screen", JSON.stringify({
      view: "manage", listing: { id: 41, user: 7 }, at: Date.now(),
    }));
    const back = await fresh();
    const s = await mountStore(back);
    expect(s.view).toBe("dashboard");
    expect(back.takeListingOnArrival(window)).toBe(null);
  });

  it("leaving the screen stamps the device copy with the moment it was last seen", async () => {
    nativeShell();
    const back = await fresh();
    const lifecycle = await import("./appLifecycle");
    const off = lifecycle.installAppLifecycle(window);
    teardown.push(off);
    const s = await mountStore(back);
    s.go("settings");
    const before = JSON.parse(localStorage.getItem("thryft-last-screen")).at;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(before + 60_000);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.visibilityState;
    expect(JSON.parse(localStorage.getItem("thryft-last-screen"))).toMatchObject({
      view: "settings", at: before + 60_000,
    });
  });
});
