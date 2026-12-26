/* The crop box's rules (cropMath.js), in canvas pixels. */
import { describe, expect, it } from "vitest";
import { cropTooSmall, moveCrop, resizeCrop, seedCrop, withAspect } from "./cropMath";

const frame = { w: 1600, h: 1200 };

describe("the crop box", () => {
  it("starts 8% in from every edge", () => {
    expect(seedCrop(frame)).toEqual({ x: 128, y: 96, w: 1344, h: 1008 });
  });

  it("starts square when asked for a square", () => {
    const r = seedCrop(frame, "square");
    expect(r.w).toBe(r.h);
  });

  it("moves a corner while the opposite corner stays put", () => {
    const r = resizeCrop({ x: 100, y: 100, w: 800, h: 600 }, "nw", 50, 40, frame);
    expect(r).toEqual({ x: 150, y: 140, w: 750, h: 560 });
  });

  it("keeps its shape when one is chosen", () => {
    const r = resizeCrop({ x: 100, y: 100, w: 800, h: 800 }, "se", -200, 0, frame, "square");
    expect(r.w).toBe(r.h);
    expect([r.x, r.y]).toEqual([100, 100]);
  });

  it("stays inside the photo when moved or stretched", () => {
    expect(moveCrop({ x: 100, y: 100, w: 800, h: 600 }, 5000, -5000, frame))
      .toEqual({ x: 800, y: 0, w: 800, h: 600 });
    expect(resizeCrop({ x: 100, y: 100, w: 800, h: 600 }, "e", 5000, 0, frame).w).toBe(1500);
  });

  it("reshapes about its centre for a new aspect, inside the photo", () => {
    const r = withAspect({ x: 128, y: 96, w: 1344, h: 1008 }, "4:5", frame);
    expect(r.w / r.h).toBeCloseTo(0.8, 2);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.y + r.h).toBeLessThanOrEqual(1200);
  });

  it("is too small for eBay under 500 px on its longest side", () => {
    expect(cropTooSmall({ x: 0, y: 0, w: 499, h: 300 })).toBe(true);
    expect(cropTooSmall({ x: 0, y: 0, w: 500, h: 100 })).toBe(false);
  });
});
