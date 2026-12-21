/**
 * The background-removal banner says what the run did, and its Stop is a
 * button a thumb can hit.
 *
 * A cutout is judged by eye and nowhere else, so the end of a run is the
 * moment to send the seller to look. The banner used to disappear the
 * moment the run ended: the queue's count of failures and its reasons were
 * never shown, a photo kept as shot looked the same as one that was cut,
 * and Stop was a bare text link about 20px tall. Now the banner stays until
 * dismissed with how many photos were cut, which were kept as shot and why,
 * and how many were never started -- and it never says a background was
 * removed when none was.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const app = { current: null };
vi.mock("@/store", () => ({ useApp: () => app.current }));

import { CutoutQueueBanner, cutoutSummary } from "./CutoutQueueBanner";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function fakeQueue(state) {
  const listeners = new Set();
  const q = {
    state: { running: false, total: 0, done: 0, failed: 0, finished: false, notStarted: 0,
             kept: [], firstCut: null, stopped: false, message: "", outcomes: {}, ...state },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    getState: () => q.state,
    set: (next) => { q.state = { ...q.state, ...next }; listeners.forEach((fn) => fn()); },
    stop: vi.fn(() => q.set({ running: false, stopped: true, finished: true })),
    dismiss: vi.fn(() => q.set({ finished: false })),
  };
  return q;
}

let root;
let host;
function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(<CutoutQueueBanner />); });
}
const banner = () => host.querySelector('[data-testid="cutout-queue-banner"]');
const button = (name) => [...host.querySelectorAll("button")]
  .find((b) => (b.getAttribute("aria-label") || b.textContent.trim()) === name);

beforeEach(() => { app.current = { openListing: vi.fn() }; });
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
});

describe("while the queue runs", () => {
  it("says how far it has got, and offers Stop as a real button with a 48px tap", () => {
    const q = fakeQueue({ running: true, total: 3, done: 1 });
    app.current.cutoutQueue = q;
    mount();
    expect(banner().textContent).toContain("Removing backgrounds — 2 of 3");
    const stop = button("Stop removing backgrounds on this device");
    expect(stop.textContent).toContain("Stop");
    expect(stop.className).toContain("hit-48");
    act(() => { stop.click(); });
    expect(q.stop).toHaveBeenCalled();
  });
});

describe("when the run has ended", () => {
  it("stays until dismissed, with what was cut, what was kept as shot and why", () => {
    const q = fakeQueue({
      finished: true, done: 2, failed: 1, firstCut: { session_id: "s9", name: "img_000.jpg" },
      kept: [{ session_id: "s9", name: "img_001.jpg", reason: "No item was found in this photo — it was kept as shot." }],
    });
    app.current.cutoutQueue = q;
    mount();
    const text = banner().textContent;
    expect(text).toContain("Backgrounds removed from 2 photos.");
    expect(text).toContain("1 photo kept as shot: No item was found in this photo.");
    act(() => { button("Dismiss").click(); });
    expect(q.dismiss).toHaveBeenCalled();
    expect(banner()).toBeNull();
  });

  it("sends Review to the listing whose photo was cut first", () => {
    const q = fakeQueue({ finished: true, done: 1, firstCut: { session_id: "s9", name: "img_000.jpg" } });
    app.current.cutoutQueue = q;
    mount();
    act(() => { button("Review").click(); });
    expect(app.current.openListing).toHaveBeenCalledWith("s9");
    expect(q.dismiss).toHaveBeenCalled();
  });

  it("never says a background was removed when none was", () => {
    const kept = fakeQueue({
      finished: true, failed: 2,
      kept: [{ reason: "The cutout failed on this device." }, { reason: "The cutout failed on this device." }],
    });
    app.current.cutoutQueue = kept;
    mount();
    expect(banner().textContent).toContain("No backgrounds were removed.");
    expect(banner().textContent).toContain("2 photos kept as shot: The cutout failed on this device.");
    expect(button("Review")).toBeUndefined();
  });

  it("says what Stop left waiting, and what a device that cannot cut yet left waiting", () => {
    expect(cutoutSummary({ stopped: true, done: 1, notStarted: 4, kept: [] })).toEqual({
      headline: "Background removed from 1 photo.",
      lines: ["Stopped with 4 photos not started. They stay as shot and wait for next time."],
    });
    expect(cutoutSummary({
      done: 0, notStarted: 6, kept: [],
      message: "The background remover is still downloading on this device.",
    })).toEqual({
      headline: "No backgrounds were removed.",
      lines: ["The background remover is still downloading on this device. 6 photos will wait until it can."],
    });
  });
});
