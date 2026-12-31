/* Waiting on a background job survives a status read that failed, and a
 * phone that was locked while it waited.
 *
 * End & relist, Lower prices, Send offers, Enrich all and the crosspost all
 * run on the server and are watched through /api/bulk/status. One failed read
 * of that status — a phone switching networks, the machine restarting for a
 * deploy — used to end the wait with an error while the job ran on.
 *
 * The same went for a locked phone: the stage deadline is wall-clock time, so
 * five minutes in a pocket used it up while nothing was running, and the
 * first read after the unlock — the one most likely to fail, on a radio still
 * waking up — ended the wait with "Network error" although the next read
 * would have returned the finished job. And while the app was off screen the
 * poll went on asking every second and a half (Android keeps a hidden
 * webview's timers running), for answers nobody could see.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  IDENTIFY_STALLED_MESSAGE, STALLED_MESSAGE, pollBackoffMs, pollJob,
} from "./api";
import { installAppLifecycle } from "./appLifecycle";
import { installConnectivity, reportDevice } from "./connectivity";

function reply(status, body) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  }));
}

afterEach(() => vi.unstubAllGlobals());

describe("polling a job", () => {
  it("rides out a dropped connection and a 503 and returns the result", async () => {
    const answers = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => reply(503, { detail: "starting up" }),
      () => reply(200, { done: false, phase: "working" }),
      () => reply(200, { done: true, result: { ok: 1 } }),
    ];
    const fetchMock = vi.fn(() => answers.shift()());
    vi.stubGlobal("fetch", fetchMock);
    await expect(pollJob("j1", { intervalMs: 1 })).resolves.toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("stops at once on an answer the server meant, like an unknown job", async () => {
    const fetchMock = vi.fn(() => reply(404, { detail: "No such job." }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(pollJob("gone", { intervalMs: 1 })).rejects.toThrow("No such job.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still gives up when the server stays unreachable past the deadline", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(pollJob("j2", { intervalMs: 1, timeoutMs: 20 })).rejects.toThrow();
  });

  it("reports a job that itself failed", async () => {
    vi.stubGlobal("fetch", vi.fn(() => reply(200, { done: true, error: "eBay said no." })));
    await expect(pollJob("j3", { intervalMs: 1 })).rejects.toThrow("eBay said no.");
  });
});

// A status answer without a real Response, so fake timers have nothing of
// the platform's own to hold up.
function status(code, body) {
  return Promise.resolve({
    ok: code < 400, status: code, statusText: "",
    headers: { get: () => null },
    json: () => Promise.resolve(body),
  });
}

describe("polling a job across a locked phone", () => {
  let visibility;
  let uninstall = [];

  const hide = () => {
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  };

  function install() {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true, get: () => visibility,
    });
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
    uninstall = [installAppLifecycle(), installConnectivity()];
  }

  afterEach(() => {
    for (const stop of uninstall) stop();
    uninstall = [];
    delete document.visibilityState;
    delete window.navigator.onLine;
    vi.useRealTimers();
  });

  it("asks again when the first read after a long pause fails", async () => {
    vi.useFakeTimers();
    install();
    const answers = [
      () => status(200, { done: false, phase: "identifying" }),
      () => Promise.reject(new TypeError("The network connection was lost.")),
      () => status(200, { done: true, result: { ok: 1 } }),
    ];
    const fetchMock = vi.fn(() => answers.shift()());
    vi.stubGlobal("fetch", fetchMock);

    const pending = pollJob("j1");
    await vi.advanceTimersByTimeAsync(0);
    // Five minutes in a pocket: the clock moves, no timer runs.
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(30000);

    await expect(pending).resolves.toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("asks again when the read in flight was cut off by the suspension", async () => {
    vi.useFakeTimers();
    install();
    const answers = [
      () => {
        hide();
        vi.setSystemTime(Date.now() + 5 * 60 * 1000);
        show();
        return Promise.reject(new TypeError("The network connection was lost."));
      },
      () => status(200, { done: true, result: { ok: 2 } }),
    ];
    const fetchMock = vi.fn(() => answers.shift()());
    vi.stubGlobal("fetch", fetchMock);

    const pending = pollJob("j2");
    await vi.advanceTimersByTimeAsync(30000);

    await expect(pending).resolves.toEqual({ ok: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not ask while the app is off screen, and asks at once on its return", async () => {
    vi.useFakeTimers();
    install();
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => status(200, { done: false, phase: "identifying" }))
      .mockImplementation(() => status(200, { done: true, result: { ok: 3 } }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = pollJob("j3");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    hide();
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    show();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(pending).resolves.toEqual({ ok: 3 });
  });

  it("waits while the device has no network, and asks once it is back", async () => {
    vi.useFakeTimers();
    install();
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => status(200, { done: false, phase: "identifying" }))
      .mockImplementation(() => status(200, { done: true, result: { ok: 4 } }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = pollJob("j4");
    await vi.advanceTimersByTimeAsync(0);
    reportDevice(false);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reportDevice(true);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toEqual({ ok: 4 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("says a job it lost track of while away may have finished", async () => {
    vi.useFakeTimers();
    install();
    const answers = [
      () => status(200, { done: false, phase: "identifying" }),
      () => status(404, { detail: "Unknown bulk job." }),
    ];
    vi.stubGlobal("fetch", vi.fn(() => answers.shift()()));

    const pending = pollJob("j5").catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    hide();
    show();
    await vi.advanceTimersByTimeAsync(0);
    const err = await pending;

    expect(err.message).toMatch(/may have finished/);
    expect(err.message).toMatch(/check before starting it again/);
    expect(err.status).toBe(404);
    expect(err.unknownOutcome).toBe(true);
  });

  it("stops waiting the moment the caller cancels", async () => {
    vi.useFakeTimers();
    install();
    const fetchMock = vi.fn(() => status(200, { done: false, phase: "identifying" }));
    vi.stubGlobal("fetch", fetchMock);
    const ctl = new AbortController();

    const pending = pollJob("j6", { signal: ctl.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);
    ctl.abort();
    const err = await pending;
    await vi.advanceTimersByTimeAsync(60000);

    expect(err.kind).toBe("aborted");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still gives up on a job that stalls while the app stays on screen", async () => {
    vi.useFakeTimers();
    install();
    vi.stubGlobal("fetch", vi.fn(() => status(200, { done: false, phase: "identifying" })));

    const pending = pollJob("j7", { timeoutMs: 60000 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(90000);
    const err = await pending;

    expect(err.stalled).toBe(true);
    expect(err.kind).toBe("timeout");
    expect(err.unknownOutcome).toBe(true);
  });
});

describe("what a poll that stopped waiting says", () => {
  it("names no job it may not be, unless the caller says what it is", async () => {
    vi.stubGlobal("fetch", vi.fn(() => reply(200, { done: false, phase: "working" })));

    const plain = await pollJob("s1", { intervalMs: 1, timeoutMs: 20 }).catch((e) => e);
    const named = await pollJob("s2", {
      intervalMs: 1, timeoutMs: 20, stalledMessage: IDENTIFY_STALLED_MESSAGE,
    }).catch((e) => e);

    expect(plain.message).toBe(STALLED_MESSAGE);
    expect(plain.message).not.toMatch(/AI|photo|Identify|Drafts/);
    expect(named.message).toBe(IDENTIFY_STALLED_MESSAGE);
  });

  it("says a job the server stopped knowing about may have finished", async () => {
    const answers = [
      () => reply(200, { done: false, phase: "working" }),
      () => reply(404, { detail: "Unknown bulk job." }),
    ];
    vi.stubGlobal("fetch", vi.fn(() => answers.shift()()));

    const err = await pollJob("s3", { intervalMs: 1 }).catch((e) => e);

    expect(err.message).toMatch(/may have finished/);
    expect(err.unknownOutcome).toBe(true);
  });
});

describe("how long a poll waits after a read that failed", () => {
  it("doubles from its own interval, with jitter, up to about eight seconds", () => {
    const middle = () => 0.5;
    expect([1, 2, 3, 4, 9].map((n) => pollBackoffMs(1500, n, middle)))
      .toEqual([1500, 3000, 6000, 8000, 8000]);
    expect(pollBackoffMs(1500, 1, () => 0)).toBe(750);
    expect(pollBackoffMs(1500, 9, () => 1)).toBe(12000);
  });

  it("is never shorter than a slow poll's own interval at its middle", () => {
    expect(pollBackoffMs(20000, 3, () => 0.5)).toBe(20000);
  });
});
