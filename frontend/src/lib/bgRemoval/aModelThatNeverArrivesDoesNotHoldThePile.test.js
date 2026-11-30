/* A model download that goes silent is not waited on for ever.
 *
 * On Android the segmentation model comes down through Play services, and
 * Play services can park a download -- no connection, waiting for Wi-Fi --
 * without ever saying it finished or failed. The plugin's prepare() then
 * never answers. Nothing timed that out, and every photo joins the ONE
 * shared wait, so the whole pile hung for good and so did the button in
 * Settings.
 *
 * The limit is on silence, not on time: a download that keeps reporting
 * progress is alive however long it takes. After a minute of nothing the
 * wait ends as "not downloaded yet", the download is left running, and the
 * next photo is told at once instead of waiting out the same silence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal()),
  nativePlatform: () => "android",
}));

import {
  configureLocal, getSnapshot, makeMask, prepareLocal, resetLocal,
} from "./service";

const MINUTE = 60000;
let plugin;
let progress;
let answer;

beforeEach(() => {
  vi.useFakeTimers();
  progress = null;
  answer = null;
  plugin = {
    isSupported: vi.fn(async () => ({ supported: true, ready: false,
                                      reason: "model_not_downloaded" })),
    // Never answers on its own: the parked download.
    prepare: vi.fn(() => new Promise((resolve) => { answer = resolve; })),
    addListener: vi.fn(async (_name, fn) => { progress = fn; return { remove: async () => {} }; }),
    segment: vi.fn(async () => ({ mask: btoa("png"), width: 4, height: 3 })),
  };
  window.Capacitor = { Plugins: { ThryftCutout: plugin } };
  resetLocal();
  configureLocal({ providers: ["android"], timeout_ms: 500 });
});

afterEach(() => {
  resetLocal();
  delete window.Capacitor;
  vi.useRealTimers();
});

/** The promise's outcome, without leaving an unhandled rejection behind. */
function outcome(promise) {
  const box = { settled: false, value: undefined, error: undefined };
  promise.then((v) => { box.settled = true; box.value = v; },
               (e) => { box.settled = true; box.error = e; });
  return box;
}

describe("a model download that goes silent", () => {
  it("stops being waited on after a minute, and says the model is not here yet", async () => {
    const cut = outcome(makeMask(new Blob(["one"])));
    await vi.advanceTimersByTimeAsync(MINUTE - 1000);
    expect(cut.settled).toBe(false);
    expect(getSnapshot().status).toBe("downloading");

    await vi.advanceTimersByTimeAsync(2000);
    expect(cut.settled).toBe(true);
    expect(cut.error?.code).toBe("model_not_downloaded");
    expect(getSnapshot()).toMatchObject({ status: "needs-download", progress: null });
    expect(plugin.segment).not.toHaveBeenCalled();
  });

  it("tells the next photo at once rather than waiting out the same silence", async () => {
    const first = outcome(makeMask(new Blob(["one"])));
    await vi.advanceTimersByTimeAsync(MINUTE + 1000);
    expect(first.settled).toBe(true);

    const second = outcome(makeMask(new Blob(["two"])));
    await vi.advanceTimersByTimeAsync(50);
    expect(second.settled).toBe(true);
    expect(second.error?.code).toBe("model_not_downloaded");
    expect(plugin.prepare).toHaveBeenCalledTimes(1);
  });

  it("is asked for again when the seller presses the button, and after a while", async () => {
    const first = outcome(makeMask(new Blob(["one"])));
    await vi.advanceTimersByTimeAsync(MINUTE + 1000);
    expect(first.settled).toBe(true);

    // The Settings button does not wait for the pause to pass.
    const pressed = outcome(prepareLocal({ force: true }));
    await vi.advanceTimersByTimeAsync(50);
    expect(plugin.prepare).toHaveBeenCalledTimes(2);
    answer({ supported: true, ready: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(pressed.value?.status).toBe("ready");

    // And a photo after that is cut.
    const cut = outcome(makeMask(new Blob(["two"])));
    await vi.advanceTimersByTimeAsync(50);
    expect(cut.value?.mask).toBeTruthy();
  });

  it("tries the download again by itself once the pause has passed", async () => {
    const first = outcome(makeMask(new Blob(["one"])));
    await vi.advanceTimersByTimeAsync(MINUTE + 1000);
    expect(first.settled).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const later = outcome(makeMask(new Blob(["two"])));
    await vi.advanceTimersByTimeAsync(50);
    expect(plugin.prepare).toHaveBeenCalledTimes(2);
    // By now Play services had it: the second ask answers straight away.
    answer({ supported: true, ready: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(later.value?.mask).toBeTruthy();
  });
});

describe("a download that is slow but alive", () => {
  it("is waited for as long as it keeps reporting progress", async () => {
    const cut = outcome(makeMask(new Blob(["one"])));
    await vi.advanceTimersByTimeAsync(50);
    for (let i = 1; i <= 6; i += 1) {
      await vi.advanceTimersByTimeAsync(MINUTE - 5000);   // just inside the limit, six times over
      progress({ progress: i / 10 });
    }
    expect(cut.settled).toBe(false);
    expect(getSnapshot()).toMatchObject({ status: "downloading", progress: 0.6 });

    answer({ supported: true, ready: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(cut.value?.mask).toBeTruthy();
    expect(getSnapshot().status).toBe("ready");
  });
});
