/**
 * Save with nothing changed writes nothing.
 *
 * It used to post the photo back anyway: the server re-encoded the JPEG,
 * snapshotted it, pushed it to storage again and, by changing its date,
 * made the photo as shot and its matte stale -- which is what Restore item
 * reaches back to. "Changed" is counted, not read off the history: the
 * history drops its oldest steps, and an edit whose undo step is gone is
 * still an edit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, mountStudio, stroke, stubWorld, writes,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({
    bgRemoval: { available: false, active: false },
    loadBgRemovalStatus: () => {},
    openSettings: () => {},
  }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({
  useLocalCutout: () => ({ usable: false }),
}));

let studio;
let fetch;

beforeEach(() => {
  fetch = stubWorld();
  studio = mountStudio();
});

afterEach(async () => {
  await studio.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Save", () => {
  it("on a photo nobody changed sends nothing and closes the studio", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose, onSaved });
    await click("Save");
    expect(writes(fetch)).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("after an edit that was undone sends nothing", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Rotate");
    await click("Undo");
    await click("Save");
    expect(writes(fetch)).toEqual([]);
  });

  it("after a brush stroke sends the picture", async () => {
    await studio.render({ name: "img_000.jpg" });
    stroke();
    await click("Save");
    expect(writes(fetch)).toEqual(["/api/edit-image"]);
  });

  it("still sends an edit whose undo step has dropped off the history", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Rotate");
    // Enough strokes to push the rotation off the bottom of the history...
    for (let i = 0; i < 24; i++) stroke([i, i], [i + 5, i + 5]);
    // ...and every one of them undone: nothing is left to undo, but the
    // photo is still turned.
    for (let i = 0; i < 24; i++) await click("Undo");
    expect(button("Undo").disabled).toBe(true);
    await click("Save");
    expect(writes(fetch)).toEqual(["/api/edit-image"]);
  });
});
