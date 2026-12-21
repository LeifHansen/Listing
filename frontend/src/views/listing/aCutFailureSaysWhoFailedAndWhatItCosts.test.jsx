/**
 * When a cut fails, the studio says whose failure it was, and what
 * Photoroom would cost only where it costs something.
 *
 * On a device that cannot cut for itself the studio asks Photoroom, and a
 * photo Photoroom turned down (a 422) was reported as "This device couldn't
 * remove the background" with Use Photoroom as the way out -- offering the
 * service that had just refused it. And the offer said "It costs a token"
 * on a server with token billing off, where nothing is charged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, json, mountStudio, studio as dialog, stubWorld, until,
} from "./studio/studioHarness";

const world = vi.hoisted(() => ({ local: false, tokens: { enabled: false, costs: {} } }));
vi.mock("@/store", () => ({
  useApp: () => ({
    bgRemoval: { available: true, active: true, budget_exhausted: false },
    tokens: world.tokens,
    loadBgRemovalStatus() {}, openSettings() {},
  }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({
  useLocalCutout: () => ({ usable: world.local }),
}));
const cut = vi.hoisted(() => ({ preview: null }));
vi.mock("@/lib/bgRemoval/service", async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, previewCut: (...args) => cut.preview(...args) };
});

let studio;
beforeEach(() => { studio = mountStudio(); });
afterEach(async () => {
  await studio.unmount();
  world.local = false;
  world.tokens = { enabled: false, costs: {} };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const DEVICE = "This device couldn't remove the background.";

/** The device tries the cut and cannot make it. */
async function deviceFails() {
  world.local = true;
  stubWorld();
  const { LocalCutoutError } = await import("@/lib/bgRemoval/service");
  cut.preview = vi.fn(async () => {
    throw new LocalCutoutError("inference_failed", "The model couldn't find the item.");
  });
}

describe("a photo Photoroom turned down", () => {
  it("is said to be Photoroom's failure, with no offer of Photoroom", async () => {
    stubWorld((url) => (url.includes("/api/image/remove-bg")
      ? json({ detail: "Photoroom found nothing to cut out." }, 422) : null));
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    await until(() => document.body.textContent.includes("Remove background failed"));
    expect(document.body.textContent)
      .toContain("Remove background failed: Photoroom found nothing to cut out.");
    expect(dialog().textContent).not.toContain(DEVICE);
    expect(button("Use Photoroom")).toBeUndefined();
  });
});

describe("a photo this device could not cut", () => {
  it("is said to be this device's failure, with Photoroom offered", async () => {
    await deviceFails();
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    expect(dialog().textContent).toContain(DEVICE);
    expect(button("Use Photoroom")).toBeTruthy();
  });

  it("is still this device's failure when the server finds its matte unusable", async () => {
    world.local = true;
    stubWorld();
    cut.preview = vi.fn(async () => {
      throw Object.assign(new Error("The cutout came back empty."), { status: 422 });
    });
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    expect(dialog().textContent).toContain(DEVICE);
    expect(button("Use Photoroom")).toBeTruthy();
  });

  it("says nothing of tokens where token billing is off", async () => {
    await deviceFails();
    world.tokens = { enabled: false, costs: { image_ai: 1 } };
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    const text = dialog().textContent;
    expect(text).toContain("This sends the photo to Photoroom.");
    expect(text).not.toMatch(/token/i);
  });

  it("says what Photoroom costs where token billing is on", async () => {
    await deviceFails();
    world.tokens = { enabled: true, costs: { image_ai: 2 } };
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    expect(dialog().textContent).toContain("It costs 2 tokens, refunded if it fails.");
  });
});
