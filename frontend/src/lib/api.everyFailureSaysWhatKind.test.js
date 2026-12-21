/* Every failed request says what kind of failure it was, and tells the app
 * whether the server is there.
 *
 * A seller in airplane mode was told "Network error — the server may be
 * starting up", a write attempted with no network at all was reported as
 * "we can't tell whether it went through" (nothing can have been sent), and a
 * request the app cancelled itself came back as "that took longer than 90s".
 * The screens could not do better, because every failure was one sentence
 * and an optional status: nothing said offline from unreachable from timed
 * out from refused.
 *
 * So each error now carries `kind` ("offline", "unreachable", "timeout",
 * "aborted", "http"), plus `sent: false` when it never left the device and
 * `interrupted` when the app was off screen while it was in flight. And the
 * request layer is the one that feeds lib/connectivity: any answer means the
 * server is there, no answer means it could not be reached — except when the
 * app asked for the abort, or the OS suspended the app under the request,
 * because neither says anything about the server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "./api.js";
import {
  connectivity, installConnectivity, reportDevice, reportUnreachable,
} from "./connectivity.js";
import { installAppLifecycle } from "./appLifecycle.js";

let uninstall = [];
let visibility = "visible";

beforeEach(() => {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  uninstall = [installConnectivity(), installAppLifecycle()];
});

afterEach(() => {
  for (const stop of uninstall) stop();
  delete window.navigator.onLine;
  delete document.visibilityState;
  vi.unstubAllGlobals();
});

function answer(status, body = {}) {
  return Promise.resolve({
    ok: status < 400, status, statusText: "",
    headers: { get: () => null },
    json: () => Promise.resolve(body),
  });
}

/** A request that never answers until its signal ends it. */
function stall() {
  return vi.fn((_url, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener("abort", () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    });
  }));
}

describe("an answer from the server", () => {
  it("tells the app the server is there, even when the answer is a refusal", async () => {
    reportUnreachable();
    vi.stubGlobal("fetch", vi.fn(() => answer(503, { detail: "Try again in a moment." })));

    const err = await api("/api/listings").catch((e) => e);

    expect(connectivity()).toBe("online");
    expect(err.kind).toBe("http");
    expect(err.status).toBe(503);
  });

  it("keeps the server's own sentence and carries no lost-answer flag", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(400, { detail: "Add a package weight." })));

    const err = await api("/api/publish", { method: "POST" }).catch((e) => e);

    expect(err.message).toBe("Add a package weight.");
    expect(err.unknownOutcome).toBeUndefined();
  });
});

describe("a request that got no answer", () => {
  it("is 'unreachable' when the device has a network, and says so to the app", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));

    const err = await api("/api/listings").catch((e) => e);

    expect(err.kind).toBe("unreachable");
    expect(err.status).toBeUndefined();
    expect(connectivity()).toBe("unreachable");
    expect(err.message).toMatch(/couldn't reach thryft shop/i);
    expect(err.message).toMatch(/try again/i);
  });

  it("is a 'timeout' when the deadline ended it, and that counts as unreachable too", async () => {
    vi.stubGlobal("fetch", stall());

    const err = await api("/api/listings", { timeoutMs: 10 }).catch((e) => e);

    expect(err.kind).toBe("timeout");
    expect(connectivity()).toBe("unreachable");
  });

  it("leaves a write's outcome unknown, whichever way it was lost", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));

    const err = await api("/api/publish", { method: "POST" }).catch((e) => e);

    expect(err.kind).toBe("unreachable");
    expect(err.unknownOutcome).toBe(true);
    expect(err.message).toMatch(/check before trying again/i);
  });

  it("is 'offline' when the device lost its network while it was in flight", async () => {
    vi.stubGlobal("fetch", vi.fn(() => {
      reportDevice(false);
      return Promise.reject(new TypeError("Failed to fetch"));
    }));

    const read = await api("/api/listings").catch((e) => e);
    reportDevice(true);
    vi.stubGlobal("fetch", vi.fn(() => {
      reportDevice(false);
      return Promise.reject(new TypeError("Failed to fetch"));
    }));
    const write = await api("/api/publish", { method: "POST" }).catch((e) => e);

    expect(read.kind).toBe("offline");
    expect(read.message).toMatch(/you're offline/i);
    // It was sent; it may have arrived before the network went.
    expect(write.kind).toBe("offline");
    expect(write.unknownOutcome).toBe(true);
    expect(write.message).toMatch(/check before trying again/i);
  });
});

describe("a device with no network", () => {
  it("does not send a write at all, and says it was not sent", async () => {
    const fetchMock = vi.fn(() => answer(200));
    vi.stubGlobal("fetch", fetchMock);
    reportDevice(false);

    const err = await api("/api/publish", { method: "POST" }).catch((e) => e);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(err.kind).toBe("offline");
    expect(err.sent).toBe(false);
    // Nothing left the phone, so there is nothing to check: this is not the
    // "may still have gone through" case.
    expect(err.unknownOutcome).toBeUndefined();
    expect(err.message).toMatch(/wasn't sent/);
  });

  it("tells a read it is offline instead of blaming the server", async () => {
    const fetchMock = vi.fn(() => answer(200));
    vi.stubGlobal("fetch", fetchMock);
    reportDevice(false);

    const err = await api("/api/listings").catch((e) => e);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(err.kind).toBe("offline");
    expect(err.message).toMatch(/you're offline/i);
    expect(err.message).not.toMatch(/server/i);
  });

  it("sends again as soon as the network is back", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(200, { ok: 1 })));
    reportDevice(false);
    await api("/api/listings").catch(() => {});

    reportDevice(true);

    await expect(api("/api/listings")).resolves.toEqual({ ok: 1 });
  });
});

describe("a request the app cancelled", () => {
  it("says nothing about the connection and is not worded as a timeout", async () => {
    const fetchMock = stall();
    vi.stubGlobal("fetch", fetchMock);
    const ctl = new AbortController();

    const pending = api("/api/listings", { signal: ctl.signal }).catch((e) => e);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    ctl.abort();
    const err = await pending;

    expect(err.kind).toBe("aborted");
    expect(err.name).toBe("AbortError");
    expect(err.message).not.toMatch(/took longer/);
    expect(connectivity()).toBe("online");
  });

  it("may still have gone through when it was a write already sent", async () => {
    const fetchMock = stall();
    vi.stubGlobal("fetch", fetchMock);
    const ctl = new AbortController();

    const pending = api("/api/listings/l1/end", { method: "POST", signal: ctl.signal })
      .catch((e) => e);
    // Cancelled while it is on the wire, not before it left.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    ctl.abort();
    const err = await pending;

    expect(err.kind).toBe("aborted");
    expect(err.unknownOutcome).toBe(true);
  });

  it("is not sent at all when it was cancelled before it started", async () => {
    const fetchMock = vi.fn(() => answer(200));
    vi.stubGlobal("fetch", fetchMock);
    const ctl = new AbortController();
    ctl.abort();

    const err = await api("/api/publish", { method: "POST", signal: ctl.signal })
      .catch((e) => e);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(err.kind).toBe("aborted");
    expect(err.sent).toBe(false);
    expect(err.unknownOutcome).toBeUndefined();
  });

  it("lets go of the caller's signal once the request is over", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(200, {})));
    const ctl = new AbortController();
    const remove = vi.spyOn(ctl.signal, "removeEventListener");

    await api("/api/listings", { signal: ctl.signal });

    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

describe("a request the OS cut off by suspending the app", () => {
  it("is marked interrupted and does not blame the server", async () => {
    vi.stubGlobal("fetch", vi.fn(() => {
      // The phone locks while the request is in flight; it fails on the way
      // back, exactly like a dropped connection.
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      return Promise.reject(new TypeError("The network connection was lost."));
    }));

    const err = await api("/api/listings").catch((e) => e);

    expect(err.interrupted).toBe(true);
    expect(connectivity()).toBe("online");
    expect(err.message).toMatch(/background/i);
  });

  it("leaves a write's outcome unknown all the same", async () => {
    vi.stubGlobal("fetch", vi.fn(() => {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      return Promise.reject(new TypeError("The network connection was lost."));
    }));

    const err = await api("/api/publish", { method: "POST" }).catch((e) => e);

    expect(err.interrupted).toBe(true);
    expect(err.unknownOutcome).toBe(true);
    expect(err.message).toMatch(/check before trying again/i);
  });
});
