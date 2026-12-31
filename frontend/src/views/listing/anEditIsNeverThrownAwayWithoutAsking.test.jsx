/**
 * Leaving the studio with edits that were never saved asks first, whichever
 * way out the seller takes.
 *
 * Escape with unsaved strokes, a tap on the backdrop with an unsaved crop,
 * Android's Back (which arrives as Escape), Revert, and the trips to
 * settings that Remove background and Enhance made when removal was off
 * all threw the edits away without a word. With nothing changed, every
 * way out still closes at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, mountStudio, pressEscape, stroke, stubWorld,
} from "./studio/studioHarness";

const app = vi.hoisted(() => ({
  bgRemoval: { available: true, active: false },
  loadBgRemovalStatus: () => {},
  openSettings: () => {},
}));
vi.mock("@/store", () => ({ useApp: () => app }));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({
  useLocalCutout: () => ({ usable: false }),
}));

let studio;
let onClose;

beforeEach(() => {
  stubWorld();
  app.openSettings = vi.fn();
  onClose = vi.fn();
  studio = mountStudio();
});

afterEach(async () => {
  await studio.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const asked = () => !!button("Discard");

describe("with an edit not yet saved", () => {
  for (const [way, leave] of [
    ["Escape (and Android's Back)", () => pressEscape()],
    ["the X", () => click("Close")],
    ["Cancel", () => click("Cancel")],
  ]) {
    it(`${way} asks first, and Keep editing keeps the studio and the edit`, async () => {
      await studio.render({ name: "img_000.jpg", onClose });
      await click("Rotate");
      await leave();
      expect(asked()).toBe(true);
      await click("Keep editing");
      expect(onClose).not.toHaveBeenCalled();
      expect(button("Undo").disabled).toBe(false);
    });
  }

  it("Discard closes the studio", async () => {
    await studio.render({ name: "img_000.jpg", onClose });
    stroke();
    await pressEscape();
    await click("Discard");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Remove background, with removal off, asks before leaving for Account settings", async () => {
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Rotate");
    await click("Remove BG");
    expect(asked()).toBe(true);
    await click("Keep editing");
    expect(app.openSettings).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Revert asks before throwing the edits away", async () => {
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Rotate");
    await click("Revert");
    expect(button("Reset edits")).toBeTruthy();
    await click("Keep editing");
    expect(button("Undo").disabled).toBe(false);
  });
});

describe("with nothing changed", () => {
  for (const [way, leave] of [
    ["Escape", () => pressEscape()],
    ["the X", () => click("Close")],
    ["Cancel", () => click("Cancel")],
  ]) {
    it(`${way} closes at once`, async () => {
      await studio.render({ name: "img_000.jpg", onClose });
      await leave();
      expect(asked()).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  }

  it("Remove background goes straight to Account settings", async () => {
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Remove BG");
    expect(app.openSettings).toHaveBeenCalledWith("bg-removal");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Revert has nothing to do", async () => {
    await studio.render({ name: "img_000.jpg", onClose });
    expect(button("Revert").disabled).toBe(true);
  });
});
