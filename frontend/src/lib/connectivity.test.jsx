/* What the app believes about its connection.
 *
 * The distinction that is pinned here is the one the seller-facing copy
 * depends on: "your phone has no network" and "the server did not answer"
 * are different sentences with different advice, and neither may be shown
 * on the strength of navigator.onLine alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  connectivity, installConnectivity, isOnline, onConnectivityChange,
  reportDevice, reportReachable, reportUnreachable, useConnectivity,
} from "./connectivity";
import { installAppLifecycle } from "./appLifecycle";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let uninstall = () => {};
let onLine = true;

beforeEach(() => {
  onLine = true;
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => onLine });
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  delete window.navigator.onLine;
});

function goOffline() {
  onLine = false;
  window.dispatchEvent(new Event("offline"));
}

function goOnline() {
  onLine = true;
  window.dispatchEvent(new Event("online"));
}

describe("the device's own word", () => {
  it("is believed when it says there is no network", () => {
    uninstall = installConnectivity();

    goOffline();

    expect(connectivity()).toBe("offline");
    expect(isOnline()).toBe(false);
  });

  it("starts offline when the app was opened without a network", () => {
    onLine = false;
    uninstall = installConnectivity();

    expect(connectivity()).toBe("offline");
  });

  it("comes back when the network does", () => {
    uninstall = installConnectivity();
    goOffline();

    goOnline();

    expect(connectivity()).toBe("online");
  });
});

describe("what the requests show", () => {
  it("is 'unreachable', not 'offline', when the device is online but nothing answered", () => {
    uninstall = installConnectivity();

    reportUnreachable();

    expect(connectivity()).toBe("unreachable");
    expect(isOnline()).toBe(false);
  });

  it("is cleared by one answer from the server", () => {
    uninstall = installConnectivity();
    reportUnreachable();

    reportReachable();

    expect(connectivity()).toBe("online");
  });

  it("does not outrank the device: no network is still 'offline' after a failed request", () => {
    uninstall = installConnectivity();
    goOffline();

    reportUnreachable();

    expect(connectivity()).toBe("offline");
  });

  it("gives a network that just came back a clean slate", () => {
    uninstall = installConnectivity();
    reportUnreachable();
    goOffline();

    goOnline();

    expect(connectivity()).toBe("online");
  });

  it("takes a better source's word for the device (the native network plugin)", () => {
    uninstall = installConnectivity();

    reportDevice(false);
    expect(connectivity()).toBe("offline");

    reportDevice(true);
    expect(connectivity()).toBe("online");
  });
});

describe("coming back on screen", () => {
  let visibility;
  let stopLifecycle = () => {};

  beforeEach(() => {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    stopLifecycle = installAppLifecycle();
  });

  afterEach(() => {
    stopLifecycle();
    delete document.visibilityState;
  });

  function leaveAndReturn() {
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("asks the device again, in case its 'online' was missed while frozen", () => {
    uninstall = installConnectivity();
    goOffline();

    onLine = true;  // the network came back with no event delivered
    leaveAndReturn();

    expect(connectivity()).toBe("online");
  });

  it("does not wipe what the last request showed when nothing changed", () => {
    uninstall = installConnectivity();
    reportUnreachable();

    leaveAndReturn();

    expect(connectivity()).toBe("unreachable");
  });

  it("asks the native network plugin again, where there is one", async () => {
    let connected = true;
    window.Capacitor = {
      Plugins: {
        Network: {
          getStatus: () => Promise.resolve({ connected }),
          addListener: () => Promise.resolve({ remove() {} }),
        },
      },
    };
    try {
      uninstall = installConnectivity();
      await Promise.resolve();

      connected = false;  // lost while the app was away, no event delivered
      leaveAndReturn();

      await vi.waitFor(() => expect(connectivity()).toBe("offline"));
    } finally {
      delete window.Capacitor;
    }
  });

  it("does not wipe what the last request showed when the plugin says nothing changed", async () => {
    // The plugin's "connected" is the device's word, not the server's: on
    // the way back it may only change the device flag, as the web check
    // above does. Reported as news, it cleared "unreachable" on every return
    // while the server was still not answering.
    const getStatus = vi.fn(() => Promise.resolve({ connected: true }));
    window.Capacitor = {
      Plugins: {
        Network: { getStatus, addListener: () => Promise.resolve({ remove() {} }) },
      },
    };
    const settled = () => new Promise((r) => setTimeout(r, 0));
    try {
      uninstall = installConnectivity();
      await settled();
      reportUnreachable();

      leaveAndReturn();
      await settled();

      expect(getStatus).toHaveBeenCalledTimes(2);
      expect(connectivity()).toBe("unreachable");
    } finally {
      delete window.Capacitor;
    }
  });
});

describe("the native network plugin", () => {
  let heard;
  let remove;

  function plugin({ connected = true, failing = false } = {}) {
    heard = null;
    remove = vi.fn();
    window.Capacitor = {
      Plugins: {
        Network: failing
          ? {
              getStatus: () => Promise.reject(new Error("not implemented")),
              addListener: () => { throw new Error("not implemented"); },
            }
          : {
              getStatus: () => Promise.resolve({ connected, connectionType: "wifi" }),
              addListener: (event, fn) => {
                if (event === "networkStatusChange") heard = fn;
                return Promise.resolve({ remove });
              },
            },
      },
    };
  }

  afterEach(() => { delete window.Capacitor; });

  it("is believed over the webview when it says there is no network", async () => {
    plugin({ connected: false });
    uninstall = installConnectivity();

    await Promise.resolve();
    await Promise.resolve();

    expect(window.navigator.onLine).toBe(true);
    expect(connectivity()).toBe("offline");
  });

  it("is followed as the network comes and goes", async () => {
    plugin();
    uninstall = installConnectivity();
    await vi.waitFor(() => expect(heard).toBeTypeOf("function"));

    heard({ connected: false, connectionType: "none" });
    expect(connectivity()).toBe("offline");

    heard({ connected: true, connectionType: "cellular" });
    expect(connectivity()).toBe("online");
  });

  it("is let go of when the app stops listening", async () => {
    plugin();
    uninstall = installConnectivity();
    await vi.waitFor(() => expect(heard).toBeTypeOf("function"));

    uninstall();
    uninstall = () => {};
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    heard({ connected: false });

    expect(connectivity()).toBe("online");
  });

  it("leaves the webview's own events in charge when it fails", async () => {
    plugin({ failing: true });
    uninstall = installConnectivity();
    await Promise.resolve();

    goOffline();

    expect(connectivity()).toBe("offline");
  });
});

describe("hearing about a change", () => {
  it("tells a listener the new state, once per change", () => {
    uninstall = installConnectivity();
    const heard = vi.fn();
    onConnectivityChange(heard);

    reportUnreachable();
    reportUnreachable();
    reportReachable();

    expect(heard.mock.calls.map((c) => c[0])).toEqual(["unreachable", "online"]);
  });

  it("stops for a listener that unsubscribed", () => {
    uninstall = installConnectivity();
    const heard = vi.fn();
    const stop = onConnectivityChange(heard);

    stop();
    goOffline();

    expect(heard).not.toHaveBeenCalled();
  });

  it("re-renders a component that reads it", () => {
    uninstall = installConnectivity();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    function Line() {
      return <p>{useConnectivity()}</p>;
    }
    act(() => root.render(<Line />));
    expect(host.textContent).toBe("online");

    act(() => goOffline());
    expect(host.textContent).toBe("offline");

    act(() => goOnline());
    expect(host.textContent).toBe("online");

    act(() => root.unmount());
    host.remove();
  });
});
