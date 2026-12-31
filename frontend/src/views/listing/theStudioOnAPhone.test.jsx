/**
 * The studio on a phone: full screen, nothing painted until a brush is
 * chosen, every tool one tap from a labelled rail, and every gesture with a
 * button beside it.
 *
 * It was the desktop dialog squeezed onto a phone: the Erase brush armed
 * the moment a photo opened, so a swipe meant to move the photo painted; a
 * pinch painted with its first finger and never zoomed; the tools were a
 * strip that scrolled sideways. (Layout itself is checked in a real
 * browser by scripts/phone/studio.mjs.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, finger, mountStudio, pressEscape, stroke, studio as dialog, stubPhone, stubWorld,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({
    bgRemoval: { available: true, active: true }, loadBgRemovalStatus() {}, openSettings() {},
  }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));

let studio;
beforeEach(() => { stubPhone(); stubWorld(); studio = mountStudio(); });
afterEach(async () => { await studio.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function pinch() {
  finger.down(1, [100, 100]);
  finger.down(2, [120, 120]);
  finger.move(2, [220, 220]);
  finger.move(1, [60, 60]);
  finger.up(2, [220, 220]);
  finger.up(1, [60, 60]);
}

describe("on a phone", () => {
  it("opens with nothing armed: a one-finger drag paints nothing", async () => {
    await studio.render({ name: "img_000.jpg" });
    stroke();
    expect(button("Undo").disabled).toBe(true);
  });

  it("keeps Cancel and Save in the bar over the photo, and names every control", async () => {
    await studio.render({ name: "img_000.jpg" });
    const bar = dialog().querySelector("[data-studio-bar]");
    expect([...bar.querySelectorAll("button")].map((b) => b.textContent.trim())).toEqual(["Cancel", "Save"]);
    for (const label of ["Undo", "Redo", "Zoom out", "Fit photo to screen", "Zoom in",
      "Cut out", "Brush", "Crop", "Adjust", "More"]) {
      expect(button(label), label).toBeTruthy();
    }
    const unnamed = [...dialog().querySelectorAll("button")]
      .filter((b) => !(b.getAttribute("aria-label") || b.textContent.trim()));
    expect(unnamed).toHaveLength(0);
  });

  it("arms the brush from the rail, and the same tab puts it away", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Brush");
    stroke();
    expect(button("Undo").disabled).toBe(false);
    await click("Brush");
    stroke([40, 40], [60, 60]);
    await click("Undo");
    expect(button("Undo").disabled).toBe(true);
  });

  it("zooms with a pinch, even with a brush armed, and paints nothing", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Brush");
    expect(button("Zoom out").disabled).toBe(true);
    pinch();
    expect(button("Undo").disabled).toBe(true);
    expect(button("Zoom out").disabled).toBe(false);
    await click("Fit photo to screen");
    expect(button("Zoom out").disabled).toBe(true);
  });

  it("zooms with the buttons too", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Zoom in");
    expect(button("Zoom out").disabled).toBe(false);
    await click("Zoom out");
    expect(button("Zoom out").disabled).toBe(true);
  });

  it("puts an open tray away on Escape (Android's Back) before leaving", async () => {
    const onClose = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Adjust");
    expect(button("Rotate 90°")).toBeTruthy();
    await pressEscape();
    expect(button("Rotate 90°")).toBeUndefined();
    expect(onClose).not.toHaveBeenCalled();
    await pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("puts the brush away with its tray on Escape: the next swipe paints nothing", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Brush");
    await pressEscape();
    expect(button("Erase background")).toBeUndefined();
    stroke();
    expect(button("Undo").disabled).toBe(true);
  });

  it("crops in the rail's place, with Cancel crop and Apply crop, then gives the rail back", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Crop");
    expect(dialog().querySelector('[aria-label="Tools"]')).toBeNull();
    expect(button("Apply crop")).toBeTruthy();
    await click("Cancel crop");
    expect(dialog().querySelector('[aria-label="Crop area"]')).toBeNull();
    expect(dialog().querySelector('[aria-label="Tools"]')).toBeTruthy();
  });
});
