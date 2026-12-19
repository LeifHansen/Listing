/* The app leaving the screen and coming back.
 *
 * What matters is that the rest of the app hears each change exactly once,
 * whichever of the four signals announces it and however many of them do —
 * a draft written down twice is harmless, but "the app came back" heard
 * three times is three refetches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAppLifecycle, isBackground, onBackground, onForeground,
} from "./appLifecycle";

let uninstall = () => {};
let visibility = "visible";

function setVisibility(state) {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

// A stand-in for Capacitor's App plugin: remembers each listener so a test
// can fire the OS event, and hands back a removable handle the way the real
// one does (as a promise).
function nativeApp() {
  const listeners = {};
  const removed = [];
  const app = {
    addListener: (name, fn) => {
      listeners[name] = fn;
      return Promise.resolve({ remove: () => removed.push(name) });
    },
  };
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => "ios", Plugins: { App: app } };
  return { fire: (name, payload) => listeners[name]?.(payload), removed, listeners };
}

beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  delete window.Capacitor;
  delete document.visibilityState;
});

describe("the app leaving the screen", () => {
  it("tells its listeners when the page is hidden", () => {
    uninstall = installAppLifecycle();
    const left = vi.fn();
    onBackground(left);

    setVisibility("hidden");

    expect(left).toHaveBeenCalledTimes(1);
    expect(isBackground()).toBe(true);
  });

  it("says it once when several signals announce the same departure", () => {
    const native = nativeApp();
    uninstall = installAppLifecycle();
    const left = vi.fn();
    onBackground(left);

    native.fire("appStateChange", { isActive: false });
    native.fire("pause");
    setVisibility("hidden");
    window.dispatchEvent(new Event("pagehide"));
    document.dispatchEvent(new Event("freeze"));

    expect(left).toHaveBeenCalledTimes(1);
  });

  it("treats a page being unloaded as leaving, even when nothing said hidden first", () => {
    uninstall = installAppLifecycle();
    const left = vi.fn();
    onBackground(left);

    window.dispatchEvent(new Event("pagehide"));

    expect(left).toHaveBeenCalledTimes(1);
  });

  it("starts out in the background when the page was opened hidden", () => {
    visibility = "hidden";
    uninstall = installAppLifecycle();

    expect(isBackground()).toBe(true);
  });

  it("keeps telling the others when one listener throws", () => {
    uninstall = installAppLifecycle();
    const second = vi.fn();
    onBackground(() => { throw new Error("storage is full"); });
    onBackground(second);

    setVisibility("hidden");

    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("the app coming back", () => {
  it("tells its listeners once, however many signals announce it", () => {
    const native = nativeApp();
    uninstall = installAppLifecycle();
    const back = vi.fn();
    onForeground(back);
    setVisibility("hidden");

    native.fire("appStateChange", { isActive: true });
    native.fire("resume");
    setVisibility("visible");
    window.dispatchEvent(new Event("pageshow"));

    expect(back).toHaveBeenCalledTimes(1);
    expect(isBackground()).toBe(false);
  });

  it("says nothing when the app never left", () => {
    uninstall = installAppLifecycle();
    const back = vi.fn();
    onForeground(back);

    window.dispatchEvent(new Event("pageshow"));
    setVisibility("visible");

    expect(back).not.toHaveBeenCalled();
  });

  it("hears each round trip separately", () => {
    uninstall = installAppLifecycle();
    const left = vi.fn();
    const back = vi.fn();
    onBackground(left);
    onForeground(back);

    setVisibility("hidden");
    setVisibility("visible");
    setVisibility("hidden");
    setVisibility("visible");

    expect(left).toHaveBeenCalledTimes(2);
    expect(back).toHaveBeenCalledTimes(2);
  });
});

describe("listening", () => {
  it("stops for a listener that unsubscribed", () => {
    uninstall = installAppLifecycle();
    const left = vi.fn();
    const stop = onBackground(left);

    stop();
    setVisibility("hidden");

    expect(left).not.toHaveBeenCalled();
  });

  it("works on the web, where there is no native shell", () => {
    uninstall = installAppLifecycle();
    const left = vi.fn();
    onBackground(left);

    document.dispatchEvent(new Event("freeze"));

    expect(left).toHaveBeenCalledTimes(1);
  });

  it("lets go of the native listeners when it is uninstalled", async () => {
    const native = nativeApp();
    const stop = installAppLifecycle();

    stop();
    await Promise.resolve();
    await Promise.resolve();

    expect(native.removed.sort()).toEqual(["appStateChange", "pause", "resume"]);
  });

  it("survives a shell whose App plugin refuses to listen", () => {
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: { App: { addListener: () => { throw new Error("not implemented"); } } },
    };
    uninstall = installAppLifecycle();
    const left = vi.fn();
    onBackground(left);

    setVisibility("hidden");

    expect(left).toHaveBeenCalledTimes(1);
  });
});
