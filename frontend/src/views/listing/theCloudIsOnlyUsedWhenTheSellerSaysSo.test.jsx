/**
 * When this device cannot cut a photo, the studio says so and offers
 * Photoroom -- saying what is sent where and what it costs -- instead of
 * sending the photo by itself.
 *
 * The studio's Remove background let the device cut fall back to the
 * cloud on its own (allowCloud), so a photo went to another company and a
 * token was spent with only a toast afterwards. Decision D6: the cloud is
 * used only with the seller's explicit say-so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { button, click, mountStudio, studio as dialog, stubWorld } from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({
    bgRemoval: { available: true, active: true, budget_exhausted: false },
    // Token billing on: where it is off nothing is charged, and the studio
    // says nothing of cost (aCutFailureSaysWhoFailedAndWhatItCosts).
    tokens: { enabled: true, costs: { image_ai: 1 } },
    loadBgRemovalStatus() {}, openSettings() {},
  }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: true }) }));
const cut = vi.hoisted(() => ({ preview: null, cloud: null }));
vi.mock("@/lib/bgRemoval/service", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, previewCut: (...args) => cut.preview(...args) };
});
vi.mock("@/lib/bgRemoval/providers/photoroom", () => ({
  PhotoroomProvider: { id: "photoroom", removeBackground: (...args) => cut.cloud(...args) },
}));

let studio;
beforeEach(async () => {
  stubWorld();
  const { LocalCutoutError } = await import("@/lib/bgRemoval/service");
  cut.preview = vi.fn(async () => { throw new LocalCutoutError("inference_failed", "The model couldn't find the item."); });
  cut.cloud = vi.fn(async () => ({ image: "data:image/png;base64,AAAA" }));
  studio = mountStudio();
});
afterEach(async () => { await studio.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("a cut this device cannot make", () => {
  it("is never handed to the cloud by itself", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    expect(cut.preview).toHaveBeenCalledTimes(1);
    expect(cut.preview.mock.calls[0][0].allowCloud).toBe(false);
    expect(cut.cloud).not.toHaveBeenCalled();
  });

  it("says why, what Photoroom would be sent and what it costs", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    const text = dialog().textContent;
    expect(text).toContain("This device couldn't remove the background.");
    expect(text).toContain("The model couldn't find the item.");
    expect(text).toContain("This sends the photo to Photoroom");
    expect(text).toContain("1 token");
  });

  it("goes to Photoroom once the seller chooses it", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    await click("Use Photoroom");
    expect(cut.cloud).toHaveBeenCalledTimes(1);
    // Unedited: the stored photo is cut, not the canvas.
    expect(cut.cloud.mock.calls[0][0]).toBeNull();
    expect(button("Undo").disabled).toBe(false);
  });

  it("is left alone when the seller keeps the photo as it is", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    await click("Keep the photo as it is");
    expect(cut.cloud).not.toHaveBeenCalled();
    expect(button("Use Photoroom")).toBeUndefined();
  });
});
