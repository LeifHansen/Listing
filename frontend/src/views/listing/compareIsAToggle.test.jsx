/**
 * Compare is a button that stays down: press it to see the photo before
 * the edits, press it again (or touch the photo, or edit) to come back.
 *
 * It was press-and-hold only, which no keyboard, switch or screen reader
 * can do, and nothing said which picture was showing. What it shows is the
 * photo before retouching (background removal, levels, brushing) in the
 * current frame.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, canvas, click, finger, mountStudio, stubWorld, writes,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));

let studio;
let fetch;
beforeEach(() => { fetch = stubWorld(); studio = mountStudio(); });
afterEach(async () => { await studio.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Compare", () => {
  it("toggles with a press, and the photo says which picture it is", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Rotate");
    expect(button("Compare").getAttribute("aria-pressed")).toBe("false");
    await click("Compare");
    expect(button("Compare").getAttribute("aria-pressed")).toBe("true");
    expect(canvas().getAttribute("aria-label")).toContain("before retouching");
    // The frame stays: a turn rebuilds the photo underneath, turned.
    expect([canvas().width, canvas().height]).toEqual([80, 100]);
    await click("Compare");
    expect(button("Compare").getAttribute("aria-pressed")).toBe("false");
    expect(canvas().getAttribute("aria-label")).toContain("unsaved edits");
  });

  it("ends when the photo is touched, and that touch paints nothing", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Rotate");
    await click("Compare");
    finger.down(1, [10, 10]);
    finger.move(1, [30, 30]);
    finger.up(1, [30, 30]);
    expect(button("Compare").getAttribute("aria-pressed")).toBe("false");
    await click("Undo");
    // Only the rotation was there to undo.
    expect(button("Undo").disabled).toBe(true);
  });

  it("does not stop Save from writing the edited photo", async () => {
    await studio.render({ name: "img_000.jpg" });
    await click("Rotate");
    await click("Compare");
    await click("Save");
    expect(writes(fetch)).toEqual(["/api/edit-image"]);
    expect([canvas().width, canvas().height]).toEqual([80, 100]);
  });
});
