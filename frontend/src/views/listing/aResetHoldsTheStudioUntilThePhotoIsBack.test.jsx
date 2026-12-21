/**
 * Reset edits holds the studio still until the photo it reloads is back.
 *
 * A reset downloads the saved photo again, and the canvas shows the edits
 * until it lands. Nothing was locked in that gap: a Save pressed in it
 * wrote the very edits the seller had just reset, and a stroke made in it
 * vanished when the photo landed. Restore original was already held still
 * through its reload; a reset now is too, and lets go if the photo cannot
 * be had.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

import {
  button, click, json, mountStudio, stubWorld, until, writes,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));

let studio;
let fetch;
let onClose;
// While set, the photo's downloads wait until the test answers them.
let photos;

function holdPhotos() {
  let answer;
  const promise = new Promise((resolve) => { answer = resolve; });
  photos = { promise, answer };
}

/** Lets the held downloads go with `response`; later ones answer at once. */
async function answerPhotos(response) {
  const { answer } = photos;
  photos = null;
  await act(async () => { answer(response); });
}

beforeEach(() => {
  photos = null;
  fetch = stubWorld((url) => (photos && url.includes("/api/image/file/") ? photos.promise : null));
  onClose = vi.fn();
  studio = mountStudio();
});

afterEach(async () => {
  await studio.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** An edit, then Reset edits, confirmed, with the photo not back yet. */
async function resetWhileThePhotoIsOut() {
  await studio.render({ name: "img_000.jpg", onClose });
  await click("Rotate");
  holdPhotos();
  await click("Revert");
  await click("Reset edits");
}

describe("while Reset edits brings the photo back", () => {
  it("Save waits, and a press on it writes nothing", async () => {
    await resetWhileThePhotoIsOut();
    expect(button("Save").disabled).toBe(true);
    await click("Save");
    expect(writes(fetch)).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("the tools wait too", async () => {
    await resetWhileThePhotoIsOut();
    for (const label of ["Cancel", "Rotate", "Crop", "Restore original"]) {
      expect(button(label).disabled, label).toBe(true);
    }
  });

  it("lets go once the photo is back, with the edits gone", async () => {
    await resetWhileThePhotoIsOut();
    await answerPhotos(json({}));
    // Back: the studio has let go, and the photo came with an empty history.
    await until(() => !button("Save").disabled && button("Undo").disabled);
    expect(button("Undo").disabled).toBe(true);
    expect(button("Save").disabled).toBe(false);
    expect(writes(fetch)).toEqual([]);
  });

  it("lets go if the photo cannot be had, saying why, with the edits still there", async () => {
    await resetWhileThePhotoIsOut();
    await answerPhotos(json({ detail: "That photo is gone." }, 404));
    await until(() => document.body.textContent.includes("That photo is gone."));
    expect(document.body.textContent).toContain("That photo is gone.");
    expect(button("Save").disabled).toBe(false);
    expect(button("Undo").disabled).toBe(false);
  });
});
