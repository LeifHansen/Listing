/**
 * A crop is proposed, adjusted, and applied only when the seller says so.
 *
 * Crop used to apply the instant a finger lifted: a 10 px slip on a phone
 * cropped a 1600x1200 photo to 30x30, with no handles to adjust it, no
 * Apply to confirm it, and no way to do it from a keyboard. eBay refuses a
 * photo under 500 px on its longest side and the seller only found out at
 * publish. A box set up and then saved is the crop the seller meant: Save
 * used to close the studio and drop it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

import {
  FakeImage, button, canvas, click, finger, mountStudio, pressEscape, studio as dialog, stubWorld,
  writes,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));

let studio;
let fetch;
beforeEach(() => {
  FakeImage.size = [1000, 800];
  fetch = stubWorld();
  studio = mountStudio();
});
afterEach(async () => {
  await studio.unmount();
  FakeImage.size = [100, 80];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const frame = () => [canvas().width, canvas().height];
const box = () => {
  const el = dialog().querySelector('[aria-label="Crop area"]').parentElement;
  return ["left", "top", "width", "height"].map((k) => parseFloat(el.style[k]));
};
const handle = (name) => dialog().querySelector(`[aria-label="${name}"]`);
const shrink = () => {
  const corner = handle("Bottom right corner");
  finger.down(1, [0, 0], corner);
  finger.move(1, [-500, -400], corner);
  finger.up(1, [-500, -400], corner);
};

describe("crop", () => {
  it("proposes a box 8% in from the edges and changes nothing yet", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Crop");
    expect(box()).toEqual([8, 8, 84, 84]);
    expect(frame()).toEqual([1000, 800]);
    expect(button("Undo").disabled).toBe(true);
  });

  it("follows a dragged handle without applying anything", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Crop");
    const corner = handle("Bottom right corner");
    finger.down(1, [0, 0], corner);
    finger.move(1, [-100, -80], corner);
    finger.up(1, [-100, -80], corner);
    expect(box()).toEqual([8, 8, 74, 74]);
    expect(frame()).toEqual([1000, 800]);
    expect(button("Undo").disabled).toBe(true);
  });

  it("moves a focused handle with the arrow keys", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Crop");
    const edge = handle("Left edge");
    act(() => {
      edge.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    });
    // 5 % of the width per press with Shift: 80 px -> 130 px of 1000.
    expect(box()[0]).toBe(13);
  });

  it("applies as exactly one step that Undo takes back", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Crop");
    await click("Apply crop");
    expect(frame()).toEqual([840, 672]);
    expect(dialog().querySelector('[aria-label="Crop area"]')).toBeNull();
    await click("Undo");
    expect(frame()).toEqual([1000, 800]);
    expect(button("Undo").disabled).toBe(true);
  });

  it("cannot be applied under 500 px on the longest side, and says why", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Crop");
    shrink();
    expect(button("Apply crop").disabled).toBe(true);
    expect(dialog().textContent).toContain("eBay needs at least 500 px on the longest side");
  });

  it("holds Undo and Redo while the box is set up, so it never hangs outside the photo", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Rotate");
    expect(frame()).toEqual([800, 1000]);
    await click("Crop");
    expect(button("Undo").disabled).toBe(true);
    act(() => {
      canvas().dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
    });
    expect(frame()).toEqual([800, 1000]);
    expect(box()).toEqual([8, 8, 84, 84]);
  });

  it("is applied by Save, which writes the cropped photo", async () => {
    const onSaved = vi.fn();
    await studio.render({ name: "img_000.jpg", onSaved });
    await click("Crop");
    await click("Save");
    expect(frame()).toEqual([840, 672]);
    expect(writes(fetch)).toEqual(["/api/edit-image"]);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("stops a Save when the box is under 500 px, and says why", async () => {
    const onClose = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Crop");
    shrink();
    await click("Save");
    expect(writes(fetch)).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("make the crop bigger, or cancel it");
  });

  it("is put away by Escape, which leaves the studio open", async () => {
    const onClose = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Crop");
    await pressEscape();
    expect(dialog().querySelector('[aria-label="Crop area"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
