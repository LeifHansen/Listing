/**
 * A brush stroke the finger did not finish is not kept.
 *
 * A touch the system takes back (an incoming call, an edge swipe, palm
 * rejection) left its half-drawn stroke on the canvas but out of the
 * history: Undo could not remove it, and Save composed it into the photo.
 * A pinch painted with its first finger. Now a cancelled touch, or a second
 * finger, puts the layers back to the strokes that were committed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  button, click, finger, mountStudio, stroke, stubWorld,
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
    finger.down([10, 10]);
    finger.move([30, 30]);
    expect(painted()).not.toHaveLength(0);
    finger.cancel();
    expect(painted()).toHaveLength(0);
    expect(button("Undo").disabled).toBe(true);
  });

  it("is not painted by a pinch: the second finger stops it", async () => {
    await studio.render({ name: "img_000.jpg" });
    finger.down([10, 10]);
    finger.move([12, 12], [60, 60]);
    finger.move([30, 30]);
    finger.up();
    expect(painted()).toHaveLength(0);
    expect(button("Undo").disabled).toBe(true);
  });

  it("leaves the strokes before it as they were", async () => {
    await studio.render({ name: "img_000.jpg" });
    stroke();
    finger.down([50, 50]);
    finger.move([70, 70]);
    finger.cancel();
    expect(painted()).toHaveLength(1);
    await click("Undo");
    expect(painted()).toHaveLength(0);
  });
});
