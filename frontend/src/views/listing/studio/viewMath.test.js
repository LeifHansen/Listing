/* The studio's zoom and pan rules (viewMath.js): a pinch keeps the point
   between the fingers where it is, the photo cannot be dragged off into
   empty space, and fitting puts it back. */
import { describe, expect, it } from "vitest";
import { FITTED, MAX_ZOOM, clampView, fitRect, panBy, zoomAbout } from "./viewMath";

const stage = [390, 500];
const fit = fitRect(...stage, 1600, 1200);

// Where a photo-space offset from the centre is drawn on the stage.
function drawnAt(view, u) {
  return [fit.x + fit.w / 2 + view.x + view.scale * u[0], fit.y + fit.h / 2 + view.y + view.scale * u[1]];
}

describe("the photo's view", () => {
  it("fits the photo inside the stage, centred", () => {
    expect(fit).toEqual({ x: 0, y: 103.75, w: 390, h: 292.5 });
  });

  it("keeps the point being zoomed about under the fingers", () => {
    const at = [300, 200];
    const view = zoomAbout(FITTED, fit, ...stage, ...at, 3);
    // The photo point that was under (300, 200) at 1x...
    const u = [at[0] - (fit.x + fit.w / 2), at[1] - (fit.y + fit.h / 2)];
    const [x, y] = drawnAt(view, u);
    expect(Math.round(x)).toBe(300);
    // ...is still there (vertically the photo had room to stay put too).
    expect(Math.round(y)).toBe(200);
  });

  it("zooms between 1x and 8x only", () => {
    expect(zoomAbout(FITTED, fit, ...stage, 0, 0, 0.5).scale).toBe(1);
    expect(zoomAbout({ scale: 6, x: 0, y: 0 }, fit, ...stage, 0, 0, 4).scale).toBe(MAX_ZOOM);
  });

  it("cannot drag the photo's edge inside the stage's", () => {
    const zoomed = { scale: 2, x: 0, y: 0 };
    const far = panBy(zoomed, fit, ...stage, 5000, 5000);
    // 780 px wide on a 390 px stage: 195 px each way, no more. 585 px tall
    // on 500: 42.5 px.
    expect(far).toEqual({ scale: 2, x: 195, y: 42.5 });
  });

  it("does not move a photo that fits", () => {
    expect(clampView({ scale: 1, x: 40, y: -30 }, fit, ...stage)).toEqual(FITTED);
  });
});
