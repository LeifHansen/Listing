/**
 * Focus stays in the studio when the control that had it goes.
 *
 * On a phone the crop tray takes the rail's place and gives it back, and
 * Back puts a tray away; on a desktop the crop controls go once a crop is
 * applied. Each took the focused control with it, and focus fell to the
 * page behind the studio: a keyboard or screen-reader user was sent back to
 * the top of the listing with the studio still open over it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

import {
  FakeImage, button, mountStudio, pressEscape, settle, studio as dialog, stubPhone, stubWorld,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));

let studio;
beforeEach(() => {
  // Big enough that the proposed crop box can be applied.
  FakeImage.size = [1000, 800];
  stubWorld();
  studio = mountStudio();
});
afterEach(async () => {
  await studio.unmount();
  FakeImage.size = [100, 80];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A control used from the keyboard: focused, then pressed -- once the
    dialog has settled (a Dialog may move focus to its panel on its first
    frame, long before anyone presses a key). */
async function press(label) {
  await settle(50);
  const b = button(label);
  if (!b) throw new Error(`No button "${label}" in the studio`);
  await act(async () => { b.focus(); });
  await act(async () => { b.click(); });
  await settle();
}

/** What has focus: a control in the studio by its name, or the page. */
function focused() {
  const a = document.activeElement;
  if (!a || a === document.body) return "the page";
  if (!dialog().contains(a)) return "outside the studio";
  return a.getAttribute("aria-label") || a.textContent.trim();
}

describe("on a phone", () => {
  beforeEach(() => stubPhone());

  it("moves focus into the crop tray when it takes the rail's place", async () => {
    await studio.render({ name: "img_000.jpg" });
    await press("Crop");
    expect(focused()).toBe("Free");
  });

  it("gives focus back to the Crop tab once a crop is cancelled", async () => {
    await studio.render({ name: "img_000.jpg" });
    await press("Crop");
    await press("Cancel crop");
    expect(focused()).toBe("Crop");
  });

  it("gives focus back to the Crop tab once a crop is applied", async () => {
    await studio.render({ name: "img_000.jpg" });
    await press("Crop");
    await press("Apply crop");
    expect(focused()).toBe("Crop");
  });

  it("gives focus back to a tray's tab when Back puts the tray away", async () => {
    await studio.render({ name: "img_000.jpg" });
    await press("Brush");
    const size = dialog().querySelector('input[type="range"]');
    await act(async () => { size.focus(); });
    await pressEscape();
    expect(dialog().querySelector('input[type="range"]')).toBeNull();
    expect(focused()).toBe("Brush");
  });
});

describe("on a desktop", () => {
  it("gives focus back to the Crop tool once a crop is applied", async () => {
    await studio.render({ name: "img_000.jpg" });
    await press("Crop");
    await press("Apply crop");
    expect(focused()).toBe("Crop");
  });
});
