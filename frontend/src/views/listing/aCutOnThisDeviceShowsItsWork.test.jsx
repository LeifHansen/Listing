/**
 * A background removal on this device shows that it is working, and its
 * colour ends on the last colour the seller chose.
 *
 * While a cut ran the studio showed nothing on the photo and said nothing
 * to a screen reader; the seller could not tell a slow cut from a stuck
 * one. And colours picked while one was being applied were dropped, so the
 * picker could show a colour the photo was never put on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

import { click, mountStudio, studio as dialog, stubWorld, until } from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: true }) }));
const cut = vi.hoisted(() => ({ preview: null, compose: null }));
vi.mock("@/lib/bgRemoval/service", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    previewCut: (...args) => cut.preview(...args),
    composeMask: (...args) => cut.compose(...args),
  };
});

const IMAGE = "data:image/png;base64,AAAA";
/** A promise the test settles when it chooses. */
function pending() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

let studio;
beforeEach(() => {
  stubWorld();
  cut.preview = vi.fn(async () => ({
    image: IMAGE, mask: IMAGE, sourceSha: "a".repeat(64), provider: "local", platform: "web",
    fromSource: true,
  }));
  studio = mountStudio();
});
afterEach(async () => { await studio.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const illustration = () => dialog().querySelector('img[src$="processing-background-removal.webp"]');
const announced = () => dialog().querySelector('.sr-only[aria-live="polite"]').textContent;
const colourInput = () => dialog().querySelector('input[aria-label="Background colour"]');
function chooseColour(value) {
  act(() => {
    const input = colourInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("a cut on this device", () => {
  it("shows the working picture and says so while it runs, and neither once it lands", async () => {
    const running = pending();
    cut.preview = vi.fn(() => running.promise);
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    expect(illustration()).toBeTruthy();
    expect(announced()).toBe("Removing the background on this device…");
    running.resolve({ image: IMAGE, mask: IMAGE, sourceSha: "a".repeat(64), provider: "local",
                      platform: "web", fromSource: true });
    await until(() => !illustration());
    expect(illustration()).toBeNull();
    expect(announced()).toBe("");
  });

  it("ends on the last colour chosen, even when it was chosen mid-change", async () => {
    const first = pending();
    cut.compose = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementation(async () => ({ image: IMAGE }));
    await studio.render({ name: "img_000.jpg" });
    await click("Remove BG");
    await until(() => !!colourInput());
    chooseColour("#ff0000");
    chooseColour("#00ff00");
    chooseColour("#0000ff");
    first.resolve({ image: IMAGE });
    await until(() => cut.compose.mock.calls.length > 1 && colourInput().value === "#0000ff");
    expect(cut.compose.mock.calls.map(([a]) => a.background)).toEqual(["#ff0000", "#0000ff"]);
    expect(colourInput().value).toBe("#0000ff");
  });
});
