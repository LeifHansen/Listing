/**
 * A brush stroke the finger did not finish is not kept.
 *
 * A touch the system takes back (an incoming call, an edge swipe, palm
 * rejection) left its half-drawn stroke on the canvas but out of the
 * history: Undo could not remove it, and Save composed it into the photo.
 * A pinch painted with its first finger. Now a cancelled pointer, or a
 * second finger, puts the layers back to the strokes that were committed,
 * and the finger left down after a pinch paints nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, finger, mountStudio, settle, stroke, stubWorld,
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
// The live layer stack, to read what is on its paint layer.
const stacks = vi.hoisted(() => []);
vi.mock("./editorLayers", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    layersFrom: (...args) => {
      const layers = real.layersFrom(...args);
      stacks.push(layers);
      return layers;
    },
  };
});

// What the paint layer holds now: every drawing call since it was last
// cleared.
function painted() {
  const calls = stacks.at(-1).paint.getContext("2d").calls;
  const cleared = calls.map((c) => c.op).lastIndexOf("clearRect");
  return calls.slice(cleared + 1).filter((c) => c.op === "stroke" || c.op === "fill");
}

let studio;

beforeEach(() => {
  stacks.length = 0;
  stubWorld();
  studio = mountStudio();
});

afterEach(async () => {
  await studio.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a stroke the finger did not finish", () => {
  it("is taken off the photo when the system cancels the touch, with nothing to undo", async () => {
    await studio.render({ name: "img_000.jpg" });
    finger.down(1, [10, 10]);
    finger.move(1, [30, 30]);
    await settle(40);           // the stroke is drawn on the next frame
    expect(painted()).not.toHaveLength(0);
    finger.cancel(1);
    expect(painted()).toHaveLength(0);
    expect(button("Undo").disabled).toBe(true);
  });

  it("is not painted by a pinch: the second finger stops it", async () => {
    await studio.render({ name: "img_000.jpg" });
    finger.down(1, [10, 10]);
    finger.move(1, [12, 12]);
    finger.down(2, [60, 60]);
    finger.move(1, [8, 8]);
    finger.move(2, [70, 70]);
    finger.up(2);
    // The finger left down when the pinch ends does not start painting.
    finger.move(1, [30, 30]);
    finger.up(1);
    await settle(40);
    expect(painted()).toHaveLength(0);
    expect(button("Undo").disabled).toBe(true);
  });

  it("leaves the strokes before it as they were", async () => {
    await studio.render({ name: "img_000.jpg" });
    stroke();
    finger.down(1, [50, 50]);
    finger.move(1, [70, 70]);
    await settle(40);
    finger.cancel(1);
    expect(painted()).toHaveLength(1);
    await click("Undo");
    expect(painted()).toHaveLength(0);
  });
});
