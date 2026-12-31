/**
 * A photo the device queue cut out is marked in the grid, and its options
 * offer the photo as shot.
 *
 * The queue saves each cutout straight onto the listing photo, and the only
 * automatic check on a cutout is "found nothing", so a bad one -- the strap
 * of a bag taken with the background, a pale item on a pale table -- is
 * caught by the seller's eye or not at all. Tiles used to carry no sign of
 * which photos had been cut, on a 95px thumbnail. Now a cut tile has a mark
 * and says so in its name, the line under the grid says what the mark
 * means, and "Use the photo as shot" (the server's restore-original) is one
 * tap from the tile.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MotionGlobalConfig } from "framer-motion";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const app = { current: null };
vi.mock("@/store", () => ({ useApp: () => app.current }));

import { ToastProvider } from "@/components/ui/Toaster";
import { PhotosCard } from "./PhotosCard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const IMAGES = ["img_000.jpg", "img_001.jpg", "img_002.jpg"];

function queueWith(outcomes) {
  const listeners = new Set();
  const q = {
    state: { outcomes },
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    getState: () => q.state,
    noteRestored: vi.fn((sid, name) => {
      const next = { ...q.state.outcomes };
      delete next[`${sid}/${name}`];
      q.state = { ...q.state, outcomes: next };
      listeners.forEach((fn) => fn());
    }),
  };
  return q;
}

function editor() {
  return {
    sessionId: "s1",
    form: { images: [...IMAGES], source: "" },
    completion: {},
    fixTarget: null,
    imageVersions: {},
    imageBase: 1,
    videos: [],
    addingPhotos: false,
    reorderImages: vi.fn(),
    addImages: vi.fn(),
    bumpImageVersion: vi.fn(),
  };
}

let root;
let host;
let calls;
let motionWasSkipping;
beforeAll(() => {
  motionWasSkipping = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
});
afterAll(() => { MotionGlobalConfig.skipAnimations = motionWasSkipping; });

beforeEach(() => {
  calls = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    calls.push({ url: String(url), opts });
    return Promise.resolve({
      ok: true, status: 200, headers: { get: () => "application/json" },
      json: () => Promise.resolve({ ok: true }), text: () => Promise.resolve("{}"),
    });
  }));
});
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  vi.unstubAllGlobals();
});

async function mount(w) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><PhotosCard w={w} onEdit={() => {}} onDelete={() => {}} onRemoveVideo={() => {}} /></ToastProvider>);
  });
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const photoButton = (n) => host.querySelector(`[aria-label^="Photo ${n} of"]`);
const tile = (n) => photoButton(n).closest("[data-photo-tile]");
const dialog = () => document.querySelector('[role="dialog"]');
const dialogButton = (label) => [...(dialog()?.querySelectorAll("button") || [])]
  .find((b) => b.textContent.trim() === label);

describe("a photo the queue cut out", () => {
  it("is marked, and says so in its name, where a photo as shot is not", async () => {
    app.current = { cutoutQueue: queueWith({ "s1/img_001.jpg": { state: "cut", provider: "ios" } }) };
    await mount(editor());
    expect(photoButton(2).getAttribute("aria-label")).toContain("background removed");
    expect(photoButton(1).getAttribute("aria-label")).not.toContain("background removed");
    expect(tile(2).querySelector('[title="Background removed"]')).not.toBeNull();
    expect(tile(1).querySelector('[title="Background removed"]')).toBeNull();
    expect(host.textContent).toContain("marks a photo whose background was removed on this device");
  });

  it("offers the photo as shot in its options, and loses the mark once it is back", async () => {
    const queue = queueWith({ "s1/img_001.jpg": { state: "cut", provider: "ios" } });
    app.current = { cutoutQueue: queue };
    const w = editor();
    await mount(w);

    act(() => { tile(1).querySelector('[aria-label="Options for photo 1"]').click(); });
    expect(dialogButton("Make main photo")).toBeDefined();
    expect(dialogButton("Use the photo as shot")).toBeUndefined();
    act(() => { dialog().querySelector('[aria-label="Close"]').click(); });
    await settle();
    expect(dialog()).toBeNull();

    act(() => { tile(2).querySelector('[aria-label="Options for photo 2"]').click(); });
    await act(async () => { dialogButton("Use the photo as shot").click(); });
    await settle();

    const restore = calls.find((c) => c.url.includes("/api/image/restore-original"));
    expect(restore.opts.method).toBe("POST");
    expect(restore.opts.body.get("session_id")).toBe("s1");
    expect(restore.opts.body.get("name")).toBe("img_001.jpg");
    expect(w.bumpImageVersion).toHaveBeenCalledWith("img_001.jpg");
    expect(queue.noteRestored).toHaveBeenCalledWith("s1", "img_001.jpg");
    expect(dialog().querySelector('[role="status"]').textContent).toBe("Back to the photo as shot.");
    expect(dialogButton("Use the photo as shot")).toBeUndefined();
    expect(tile(2).querySelector('[title="Background removed"]')).toBeNull();
  });

  it("marks nothing when there is no queue to ask", async () => {
    app.current = {};
    await mount(editor());
    expect(host.querySelector('[title="Background removed"]')).toBeNull();
    expect(host.textContent).not.toContain("marks a photo whose background");
  });
});
