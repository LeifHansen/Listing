/* The photo studio's editing model, kept out of the component so it can be
   reasoned about (and tested) on its own.

   Three layers, never flattened until Save:

     original  the photo exactly as it arrived. Never written to.
     cutout    the current background-removed composite. Replaced wholesale by
               a big operation (remove background, crop, auto levels).
     mask      where the cutout shows. Opaque = cutout, transparent = the
               original underneath.
     paint     what the seller has brushed on, drawn last.

   Why it matters: the old editor had ONE canvas, and the only brush painted
   white onto it. That makes background removal a one-way door — when the
   cutout eats a strap or a heel there is nothing to paint back, and the
   seller's only recourse is Revert, which throws away the whole cutout along
   with the parts it got right. Keeping the original underneath means
   "restore" is just erasing the mask.

   Edits are recorded as STROKES (a tool, a radius, and the points), not as
   pixel snapshots. Undo replays what's left onto fresh layers, which is what
   makes the history affordable: a 1600x1600 snapshot is 10MB of ImageData,
   and ten of those is a tab that gets killed on a phone.

   Memory. A full-size canvas of the 1600px working copy is 7.3 MiB of
   pixels, and WebKit -- the engine inside the iOS shell -- caps the canvas
   memory one page may hold. So nothing here makes a canvas it can reuse:
   compose() keeps one scratch per stack, an operation and an undo redraw the
   stack's own canvases in place, and every canvas that stops being needed
   (a history entry pushed off the bottom, a redo branch abandoned, a stack
   let go) is zeroed on the spot instead of being left for a collector. */

export const RESTORE = "restore";  // bring the original back through the mask
export const ERASE = "erase";      // paint the background colour over whatever is there

function makeCanvas(width, height) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(width));
  c.height = Math.max(1, Math.round(height));
  return c;
}

const widthOf = (src) => src.naturalWidth || src.width;
const heightOf = (src) => src.naturalHeight || src.height;

/** Give a canvas's pixels back now. A canvas holds them until it is garbage
    collected, which on a phone can be long after the page has hit WebKit's
    cap; a zero-sized canvas holds nothing. */
export function release(canvas) {
  if (canvas) { canvas.width = 0; canvas.height = 0; }
}

// Make `target` the frame `width` x `height`, empty. Resizing clears a
// canvas by itself; an unchanged frame is cleared by hand.
function reframe(target, width, height) {
  if (target.width !== width || target.height !== height) {
    target.width = width;
    target.height = height;
  } else {
    target.getContext("2d").clearRect(0, 0, width, height);
  }
}

// Draw `src` into `target`, which takes src's frame. In place: no canvas is
// made, so nothing is left behind for a collector.
function copyInto(target, src) {
  reframe(target, widthOf(src), heightOf(src));
  target.getContext("2d").drawImage(src, 0, 0);
}

function cloneCanvas(src) {
  const c = makeCanvas(src.width, src.height);
  c.getContext("2d").drawImage(src, 0, 0);
  return c;
}

// A fresh layer set from one image (or canvas). cutout starts as a copy of the
// original, so an untouched photo composes back to exactly itself.
//
// `distinct` says whether the cutout can differ from the original: false
// here, true once something has replaced the cutout without changing the
// frame. It is what Restore needs to have anything to bring back, and what
// lets a snapshot keep one canvas instead of two when they are the same.
export function layersFrom(source) {
  const width = widthOf(source);
  const height = heightOf(source);
  const original = makeCanvas(width, height);
  original.getContext("2d").drawImage(source, 0, 0);
  const cutout = cloneCanvas(original);
  const mask = makeCanvas(width, height);
  const paint = makeCanvas(width, height);
  resetMask(mask);
  return { original, cutout, mask, paint, width, height, distinct: false, scratch: null };
}

/** A layer set from two pictures of one photo: `original` underneath (the
    photo as shot) and `cutout` on top (the working copy, already cut out).
    This is what lets Restore reach a background that was removed before the
    studio opened -- by the queue at upload, say. Null when the two frames
    differ: a pairing that is not pixel for pixel would paint the wrong
    pixels back, so it is refused rather than stretched to fit. */
export function layersFromPair(original, cutout) {
  if (widthOf(original) !== widthOf(cutout) || heightOf(original) !== heightOf(cutout)) {
    return null;
  }
  const layers = layersFrom(cutout);
  copyInto(layers.original, original);
  layers.distinct = true;
  return layers;
}

// Opaque everywhere: with no strokes yet, the cutout is what shows.
function resetMask(mask) {
  const ctx = mask.getContext("2d");
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, mask.width, mask.height);
}

// One stroke's path on one context, in one composite operation and colour.
//
// The points are joined with lineTo rather than stamped as separate circles.
// Stamping is what the old brush did, and a quick drag outruns the pointer
// event stream — so the "stroke" arrived as a dotted line of disconnected
// blobs and the seller had to go back over the gaps.
function trace(ctx, stroke, operation, colour) {
  const pts = stroke.points;
  ctx.save();
  ctx.globalCompositeOperation = operation;
  ctx.strokeStyle = colour;
  ctx.fillStyle = colour;
  ctx.lineWidth = Math.max(1, stroke.radius * 2);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (pts.length === 1) {
    ctx.arc(pts[0][0], pts[0][1], Math.max(0.5, stroke.radius), 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  }
  ctx.restore();
}

// Draw one stroke into the layers it belongs to.
//
// RESTORE punches a hole in the mask, so the original shows through -- and
// clears any paint along the same path, because an Erase stroke sits on top
// of everything: restoring underneath one changed nothing the seller could
// see, so a slip of the Erase brush could not be painted back.
//
// ERASE lays the background colour on top. The stroke carries its own
// colour (white unless the cut was put on another one), so replaying an
// old stroke paints what it painted then.
export function drawStroke(layers, stroke) {
  if (!stroke.points || !stroke.points.length) return;
  if (stroke.tool === RESTORE) {
    trace(layers.mask.getContext("2d"), stroke, "destination-out", "#fff");
    trace(layers.paint.getContext("2d"), stroke, "destination-out", "#fff");
    return;
  }
  trace(layers.paint.getContext("2d"), stroke, "source-over", stroke.colour || "#fff");
}

// A quarter turn clockwise of one image (or canvas), into a fresh canvas
// with its sides swapped. The studio rotates the COMPOSED picture and
// rebuilds the layer stack around it, the way crop does: both change the
// frame, so strokes recorded in the old frame's coordinates would land in
// the wrong place and the original has to be re-cut to match.
export function rotateQuarter(source) {
  const width = widthOf(source);
  const height = heightOf(source);
  const out = makeCanvas(height, width);
  const ctx = out.getContext("2d");
  ctx.save();
  ctx.translate(out.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(source, 0, 0);
  ctx.restore();
  return out;
}

// The stack's one scratch canvas, at the stack's frame. compose() used to
// make a new full-size canvas on every call -- once per brush move -- and
// a 40-move stroke left 40 of them behind.
function scratchFor(layers) {
  if (!layers.scratch) layers.scratch = makeCanvas(layers.width, layers.height);
  else reframe(layers.scratch, layers.width, layers.height);
  return layers.scratch;
}

// original -> cutout through the mask -> paint on top.
export function compose(layers, target) {
  if (target.width !== layers.width || target.height !== layers.height) {
    target.width = layers.width;
    target.height = layers.height;
  }
  const ctx = target.getContext("2d");
  ctx.clearRect(0, 0, target.width, target.height);
  ctx.drawImage(layers.original, 0, 0);
  // The mask is applied to a scratch copy so the cutout layer itself stays
  // intact — it has to survive being re-masked on every undo.
  const scratch = scratchFor(layers);
  const sctx = scratch.getContext("2d");
  sctx.save();
  sctx.drawImage(layers.cutout, 0, 0);
  sctx.globalCompositeOperation = "destination-in";
  sctx.drawImage(layers.mask, 0, 0);
  sctx.restore();
  ctx.drawImage(scratch, 0, 0);
  ctx.drawImage(layers.paint, 0, 0);
}

// Rebuild mask + paint from a stroke list. The whole point of recording
// strokes instead of pixels: undo is "replay one fewer".
export function replay(layers, strokes) {
  resetMask(layers.mask);
  layers.paint.getContext("2d")
    .clearRect(0, 0, layers.paint.width, layers.paint.height);
  for (const stroke of strokes) drawStroke(layers, stroke);
}

/** Land a big operation's picture as the new cutout, in the stack's own
    canvases. The ORIGINAL stays when the frame is unchanged: it is what
    Restore paints back, and a cutout that replaced it would leave nothing
    to restore FROM. A new frame (crop, rotate) takes the picture as its
    original too -- Restore can only reach back to pixels still in frame.
    `newFrame` says so for an operation that moves the pixels whatever its
    size: a quarter turn of a square photo keeps its size, and keeping the
    unturned original under it would paint the wrong pixels back.
    Mask and paint come back empty; replaying any strokes is the caller's. */
export function landOperation(layers, source, { newFrame = false } = {}) {
  const width = widthOf(source);
  const height = heightOf(source);
  const sameFrame = !newFrame && width === layers.width && height === layers.height;
  copyInto(layers.cutout, source);
  if (!sameFrame) {
    copyInto(layers.original, source);
    layers.width = width;
    layers.height = height;
  }
  reframe(layers.mask, width, height);
  reframe(layers.paint, width, height);
  resetMask(layers.mask);
  layers.distinct = sameFrame;
  return layers;
}

/* Undo/redo over two kinds of edit: brush strokes, and the big operations
   that replace the cutout outright. Strokes replay; operations are snapshots,
   because there is nothing to replay — a cutout came back from a model.

   Capped twice, and both caps are about memory rather than tidiness: at most
   MAX_HISTORY entries, and at most HISTORY_BUDGET bytes of snapshot pixels.
   A stroke costs nothing; an operation holds one or two full-size canvases
   per side. Past the budget the oldest entries drop off the bottom of the
   undo stack (and are zeroed as they go): a seller keeps every stroke and
   the last several big operations to step back through, and the page stays
   well inside what a phone's web view will hold. */
const MAX_HISTORY = 24;
export const HISTORY_BUDGET = 160 * 1024 * 1024;

export function createHistory() {
  return { undo: [], redo: [] };
}

// The canvases one entry holds, each once (a snapshot of a stack whose
// cutout is its original holds a single canvas for both).
function canvasesOf(entry) {
  if (entry.kind !== "operation") return [];
  return [...new Set([entry.before.original, entry.before.cutout,
                      entry.after.original, entry.after.cutout])];
}

function releaseEntry(entry) {
  for (const c of canvasesOf(entry)) release(c);
}

/** Bytes of pixels the history is holding. */
export function historyBytes(history) {
  let bytes = 0;
  for (const entry of [...history.undo, ...history.redo]) {
    for (const c of canvasesOf(entry)) bytes += c.width * c.height * 4;
  }
  return bytes;
}

// After a push: drop the redo branch the new edit replaced, then the oldest
// entries while there are too many or they hold too much. The entry just
// pushed always stays.
function settle(history) {
  for (const entry of history.redo) releaseEntry(entry);
  history.redo.length = 0;
  while (history.undo.length > MAX_HISTORY
         || (history.undo.length > 1 && historyBytes(history) > HISTORY_BUDGET)) {
    releaseEntry(history.undo.shift());
  }
}

export function pushStroke(history, stroke) {
  history.undo.push({ kind: "stroke", stroke });
  settle(history);
}

// Call BEFORE replacing the cutout, with the layers as they are now.
export function snapshot(layers, strokes) {
  const original = cloneCanvas(layers.original);
  return {
    original,
    // The same picture twice is kept once.
    cutout: layers.distinct ? cloneCanvas(layers.cutout) : original,
    distinct: !!layers.distinct,
    strokes: strokes.map((s) => ({ ...s, points: s.points.slice() })),
    width: layers.width,
    height: layers.height,
  };
}

export function pushOperation(history, before, after) {
  history.undo.push({ kind: "operation", before, after });
  settle(history);
}

// Let go of a layer stack and its history, all at once.
//
// The studio stays mounted between photos, so a closed photo's stack, and
// the full-size canvases its history holds, sat there until a collector got
// round to them. Zeroing a canvas frees its pixels now. Only for a stack
// nothing will read again — which is safe to do whole, because a history
// snapshot never shares a canvas with the live stack: snapshots are clones,
// both ways.
export function releaseLayers(layers, history) {
  if (layers) {
    for (const c of [layers.original, layers.cutout, layers.mask, layers.paint,
                     layers.scratch]) {
      release(c);
    }
  }
  for (const entry of [...(history?.undo || []), ...(history?.redo || [])]) {
    releaseEntry(entry);
  }
}

// Restore a snapshot into `layers`/`strokes`, drawing into the stack's own
// canvases rather than swapping in new ones (every undo and redo used to
// leave the four it replaced behind). Returns the strokes.
export function applySnapshot(layers, snap) {
  layers.width = snap.width;
  layers.height = snap.height;
  copyInto(layers.original, snap.original);
  copyInto(layers.cutout, snap.cutout);
  reframe(layers.mask, snap.width, snap.height);
  reframe(layers.paint, snap.width, snap.height);
  layers.distinct = !!snap.distinct;
  const strokes = snap.strokes.map((s) => ({ ...s, points: s.points.slice() }));
  replay(layers, strokes);
  return strokes;
}
