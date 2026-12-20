/* The studio's view of the photo: how big it is drawn, and where.

   The photo is laid out once, fitted inside the stage (`fitRect`), and then
   moved and magnified with a CSS transform -- translate(x, y) scale(s),
   about the photo's centre. Nothing here touches pixels: zooming is the
   browser magnifying an element, and every stroke still lands where the
   finger is because the studio maps a touch through the canvas's own
   on-screen box (getBoundingClientRect includes the transform).

   Pure functions, so the rules can be tested without a browser:
   zooming about a point keeps that point under the finger; the photo can
   be moved only as far as its edges reach the stage's (no dragging it off
   into empty space); fitting puts it back. */

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;

export const FITTED = Object.freeze({ scale: 1, x: 0, y: 0 });

/** The photo fitted inside the stage, centred: its box in stage px. */
export function fitRect(stageW, stageH, frameW, frameH, pad = 0) {
  const w = Math.max(0, stageW - pad * 2);
  const h = Math.max(0, stageH - pad * 2);
  if (!frameW || !frameH || !w || !h) return { x: 0, y: 0, w: 0, h: 0 };
  const k = Math.min(w / frameW, h / frameH);
  const fw = frameW * k;
  const fh = frameH * k;
  return { x: (stageW - fw) / 2, y: (stageH - fh) / 2, w: fw, h: fh };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// How far the photo may move along one axis: until its edge meets the
// stage's. A photo smaller than the stage on that axis stays centred.
function reach(size, scale, stage) {
  return Math.max(0, (size * scale - stage) / 2);
}

/** The view held inside its limits: zoom 1x to 8x, edges never inside. */
export function clampView(view, fit, stageW, stageH) {
  const scale = clamp(view.scale, MIN_ZOOM, MAX_ZOOM);
  const rx = reach(fit.w, scale, stageW);
  const ry = reach(fit.h, scale, stageH);
  // `|| 0`: no -0 from clamping a centred photo.
  return { scale, x: clamp(view.x, -rx, rx) || 0, y: clamp(view.y, -ry, ry) || 0 };
}

/** Zoom by `factor` about the stage point (px, py), which stays put. */
export function zoomAbout(view, fit, stageW, stageH, px, py, factor) {
  const scale = clamp(view.scale * factor, MIN_ZOOM, MAX_ZOOM);
  const k = scale / view.scale;
  // The photo's centre on the stage before the transform.
  const cx = fit.x + fit.w / 2;
  const cy = fit.y + fit.h / 2;
  // A point at offset u from the centre is drawn at c + t + s*u; keep the
  // point under (px, py) there as s changes.
  const x = px - cx - k * (px - cx - view.x);
  const y = py - cy - k * (py - cy - view.y);
  return clampView({ scale, x, y }, fit, stageW, stageH);
}

/** Move the photo by (dx, dy) stage px, as far as its edges allow. */
export function panBy(view, fit, stageW, stageH, dx, dy) {
  return clampView({ ...view, x: view.x + dx, y: view.y + dy }, fit, stageW, stageH);
}

export function transformOf(view) {
  return `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
}
