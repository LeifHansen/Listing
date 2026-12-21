/**
 * A Save or a Restore original that is out holds the studio still, and one
 * that lands late only closes or repaints the photo it was for.
 *
 * The lock looked at background removal alone. With a Save in flight,
 * Cancel, Escape and every tool stayed live, and strokes painted after
 * tapping Save were not in the picture sent. Save closed the studio when it
 * landed, whatever photo was open by then: photo 1's late Save closed photo
 * 3's studio and threw away its edit. Restore original forgot the cut on
 * screen before checking which photo it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, held, mountStudio, pressEscape, stubWorld, until, writes,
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
let saving;
let restoring;

beforeEach(() => {
  saving = held();
  restoring = held();
  fetch = stubWorld((url) => {
    if (url.includes("/api/edit-image")) return saving.promise;
    if (url.includes("/api/image/restore-original")) return restoring.promise;
    return null;
  });
  studio = mountStudio();
});

afterEach(async () => {
  await studio.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a Save that is out", () => {
  it("keeps Escape, the X and Cancel from closing the studio, and the tools off", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose, onSaved });
    await click("Rotate");
    await click("Save");

    await pressEscape();
    await click("Close");
    expect(onClose).not.toHaveBeenCalled();
    for (const label of ["Cancel", "Rotate", "Undo", "Crop", "Restore original", "Revert"]) {
      expect(button(label).disabled).toBe(true);
    }

    saving.answer({});
    await until(() => onClose.mock.calls.length > 0);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("that lands after another photo was opened leaves that photo's studio open", async () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose, onSaved });
    await click("Rotate");
    await click("Save");
    expect(writes(fetch)).toEqual(["/api/edit-image"]);

    // The editor moves the studio to another photo, which gets an edit.
    await studio.render({ name: "img_001.jpg", onClose, onSaved });
    saving.answer({});
    await until(() => onSaved.mock.calls.length > 0 && !button("Rotate").disabled);
    await click("Rotate");

    // Photo 1 did change, so its thumbnail is refreshed...
    expect(onSaved).toHaveBeenCalledTimes(1);
    // ...but photo 2's studio stays open with its edit.
    expect(onClose).not.toHaveBeenCalled();
    expect(button("Undo").disabled).toBe(false);
  });
});

describe("a Restore original that is out", () => {
  it("keeps the studio open and the tools off until it lands", async () => {
    const onClose = vi.fn();
    await studio.render({ name: "img_000.jpg", onClose });
    await click("Restore original");
    await click("Restore it");

    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(button("Rotate").disabled).toBe(true);
    expect(button("Save").disabled).toBe(true);

    restoring.answer({});
    await until(() => !button("Rotate").disabled);
    expect(button("Rotate").disabled).toBe(false);
  });

});
