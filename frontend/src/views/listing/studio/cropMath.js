/* The crop rectangle's rules, in canvas pixels.

   Crop used to apply the moment a finger lifted: a 10 px drag on a phone
   cropped a 1600x1200 photo to 30x30, with no way to adjust it first. Now
   a rectangle is proposed, adjusted by its handles, moved by dragging
   inside it or with the arrow keys, and applied only when the seller says
   so -- and only if eBay would still take the result. */

// eBay refuses a photo under 500 px on its longest side, and says so only
// at publish (ebay_errors.py).
export const MIN_LONG_SIDE = 500;
// The smallest box a handle can make, so it never folds over itself.
const MIN_BOX = 16;

export const ASPECTS = [
  { id: "free", label: "Free" },
  { id: "square", label: "Square" },
  { id: "4:5", label: "4:5" },
  { id: "original", label: "Original" },
];

/** Width over height for an aspect choice, or null for a free box. */
export function ratioOf(aspect, frame) {
  if (aspect === "square") return 1;
  if (aspect === "4:5") return 4 / 5;
  if (aspect === "original") return frame.w / frame.h;
  return null;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** The largest box of `ratio` that fits in `rect`, centred on it. */
function fitRatio(rect, ratio) {
  if (!ratio) return rect;
  let w = rect.w;
  let h = w / ratio;
  if (h > rect.h) { h = rect.h; w = h * ratio; }
  return { x: rect.x + (rect.w - w) / 2, y: rect.y + (rect.h - h) / 2, w, h };
}

/** Where a new crop starts: the frame, 8 % in from every edge. */
export function seedCrop(frame, aspect = "free") {
  const inset = { x: frame.w * 0.08, y: frame.h * 0.08, w: frame.w * 0.84, h: frame.h * 0.84 };
  return round(fitRatio(inset, ratioOf(aspect, frame)));
}

/** The same box, reshaped to an aspect about its centre, inside the frame. */
export function withAspect(rect, aspect, frame) {
  const ratio = ratioOf(aspect, frame);
  if (!ratio) return rect;
  // Grow from the current box's centre as far as the frame allows.
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const room = {
    w: 2 * Math.min(cx, frame.w - cx),
    h: 2 * Math.min(cy, frame.h - cy),
  };
  let w = Math.min(rect.w, room.w);
  let h = w / ratio;
  if (h > room.h) { h = room.h; w = h * ratio; }
  if (h < MIN_BOX || w < MIN_BOX) return seedCrop(frame, aspect);
  return round({ x: cx - w / 2, y: cy - h / 2, w, h });
}

/** Move the whole box by (dx, dy), kept inside the frame. */
export function moveCrop(rect, dx, dy, frame) {
  return round({
    ...rect,
    x: clamp(rect.x + dx, 0, frame.w - rect.w),
    y: clamp(rect.y + dy, 0, frame.h - rect.h),
  });
}

// Which edges a handle moves: "nw" moves the top and left edges, "e" only
// the right one.
const EDGES = {
  nw: ["top", "left"], n: ["top"], ne: ["top", "right"], e: ["right"],
  se: ["bottom", "right"], s: ["bottom"], sw: ["bottom", "left"], w: ["left"],
};
export const HANDLES = Object.keys(EDGES);

/** Drag one handle by (dx, dy): the opposite edges stay where they are. */
export function resizeCrop(rect, handle, dx, dy, frame, aspect = "free") {
  const edges = EDGES[handle] || [];
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.w;
  let bottom = rect.y + rect.h;
  if (edges.includes("left")) left = clamp(left + dx, 0, right - MIN_BOX);
  if (edges.includes("right")) right = clamp(right + dx, left + MIN_BOX, frame.w);
  if (edges.includes("top")) top = clamp(top + dy, 0, bottom - MIN_BOX);
  if (edges.includes("bottom")) bottom = clamp(bottom + dy, top + MIN_BOX, frame.h);
  let next = { x: left, y: top, w: right - left, h: bottom - top };
  const ratio = ratioOf(aspect, frame);
  if (ratio) {
    // Keep the shape: the dragged edge decides the size, and the box is
    // anchored at the corner (or edge) opposite the handle.
    const byWidth = edges.includes("left") || edges.includes("right");
    let w = byWidth ? next.w : next.h * ratio;
    let h = w / ratio;
    const maxW = edges.includes("left") ? right : frame.w - left;
    const maxH = edges.includes("top") ? bottom : frame.h - top;
    if (w > maxW) { w = maxW; h = w / ratio; }
    if (h > maxH) { h = maxH; w = h * ratio; }
    const x = edges.includes("left") ? right - w : (byWidth ? left : rect.x + (rect.w - w) / 2);
    const y = edges.includes("top") ? bottom - h : (byWidth && !edges.includes("bottom")
      ? rect.y + (rect.h - h) / 2 : top);
    next = { x: clamp(x, 0, frame.w - w), y: clamp(y, 0, frame.h - h), w, h };
  }
  return round(next);
}

/** Can this box be applied? Not if eBay would refuse the photo it makes. */
export function cropTooSmall(rect) {
  return Math.max(rect.w, rect.h) < MIN_LONG_SIDE;
}

function round(r) {
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
}
