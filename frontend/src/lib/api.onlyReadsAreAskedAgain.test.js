/* A read the caller marks `retry` is asked again after a blip; nothing else
 * ever is.
 *
 * A phone between networks drops a request now and then, and a server that
 * is restarting answers 503 for a few seconds. For a read that is nothing:
 * ask again a moment later. For a write it is the opposite — a publish, a
 * label purchase or a delete whose answer was lost may already have landed
 * on the marketplace, and repeating it is how a seller lists an item twice
 * or pays twice. So the request layer asks again only for GET/HEAD/OPTIONS,
 * only when the caller asked for it, only about failures that can clear by
 * themselves (no answer, 429/502/503/504, a suspension), and with backoff and
 * jitter so a fleet of phones does not meet a recovering server at the same
 * instant. A timeout is never asked again: the seller has already waited the
 * whole deadline once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, retryDelayMs } from "./api.js";
import { installConnectivity, reportDevice } from "./connectivity.js";

let uninstall;

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
  uninstall = installConnectivity();
});

afterEach(() => {
  uninstall();
  delete window.navigator.onLine;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function answer(status, body = {}, headers = {}) {
  return Promise.resolve({
    ok: status < 400, status, statusText: "",
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: () => Promise.resolve(body),
  });
}

function dropped() {
  return Promise.reject(new TypeError("Failed to fetch"));
}

/** Each call gives the next of `results`; the last one repeats. */
function answers(...results) {
  let i = 0;
  return vi.fn(() => {
    const next = results[Math.min(i, results.length - 1)];
    i += 1;
    return next();
  });
}

describe("a read that may be asked again", () => {
  it("is asked again after no answer, and the caller gets the answer that came", async () => {
    const fetchMock = answers(dropped, () => answer(200, { items: [1] }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/listings", { retry: true });
    await vi.advanceTimersByTimeAsync(10000);

    await expect(pending).resolves.toEqual({ items: [1] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("is asked again when the server says it is briefly unable", async () => {
    const fetchMock = answers(() => answer(503, { detail: "Restarting." }),
                              () => answer(200, { ok: 1 }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/me/stats", { retry: true });
    await vi.advanceTimersByTimeAsync(10000);

    await expect(pending).resolves.toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up after the number of tries it was given, saying the server could not be reached", async () => {
    const fetchMock = answers(dropped);
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/listings", { retry: 2 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60000);
    const err = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(err.kind).toBe("unreachable");
  });

  it("waits out the Retry-After the server sent before asking again", async () => {
    const fetchMock = answers(() => answer(503, {}, { "retry-after": "2" }),
                              () => answer(200, { ok: 1 }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/listings", { retry: true });
    await vi.advanceTimersByTimeAsync(1500);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not sit out a Retry-After longer than half a minute", async () => {
    const fetchMock = answers(() => answer(503, {}, { "retry-after": "120" }));
    vi.stubGlobal("fetch", fetchMock);

    const err = await api("/api/listings", { retry: true }).catch((e) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.status).toBe(503);
    expect(err.retryAfterMs).toBe(120000);
  });

  it("stops waiting the moment the caller cancels", async () => {
    const fetchMock = answers(dropped, () => answer(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    const ctl = new AbortController();

    const pending = api("/api/listings", { retry: true, signal: ctl.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    ctl.abort();
    const err = await pending;

    expect(err.kind).toBe("aborted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("what is never asked again", () => {
  it("is never a write, whatever the caller passes", async () => {
    const fetchMock = answers(dropped, () => answer(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/publish", { method: "POST", retry: 5 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60000);
    const err = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.unknownOutcome).toBe(true);
  });

  it("is not a read whose caller did not ask for it", async () => {
    const fetchMock = answers(dropped, () => answer(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    const err = await api("/api/listings").catch((e) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.kind).toBe("unreachable");
  });

  it("is not a refusal that will be the same next time", async () => {
    const fetchMock = answers(() => answer(404, { detail: "No such listing." }));
    vi.stubGlobal("fetch", fetchMock);

    const err = await api("/api/listings/gone", { retry: true }).catch((e) => e);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.message).toBe("No such listing.");
  });

  it("is not a read that ran out its deadline", async () => {
    const fetchMock = vi.fn((_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
      });
    }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/listings", { retry: true, timeoutMs: 1000 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60000);
    const err = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.kind).toBe("timeout");
  });

  it("is not a read on a device that has lost its network", async () => {
    const fetchMock = vi.fn(() => {
      reportDevice(false);
      return dropped();
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = api("/api/listings", { retry: true }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60000);
    const err = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.kind).toBe("offline");
  });
});

describe("how long it waits between tries", () => {
  it("doubles each time, from half a second, within a band of jitter", () => {
    const low = () => 0;
    const high = () => 1;

    expect([1, 2, 3].map((n) => retryDelayMs(n, null, low))).toEqual([250, 500, 1000]);
    expect([1, 2, 3].map((n) => retryDelayMs(n, null, high))).toEqual([750, 1500, 3000]);
  });

  it("stops growing at eight seconds", () => {
    expect(retryDelayMs(12, null, () => 0.5)).toBe(8000);
  });

  it("is never shorter than the server's Retry-After", () => {
    expect(retryDelayMs(1, { retryAfterMs: 5000 }, () => 0.5)).toBe(5000);
    expect(retryDelayMs(5, { retryAfterMs: 100 }, () => 0.5)).toBe(8000);
  });
});
