/* The photo studio's layer + history model.
 *
 * Behaviours this pins down, each of which was a real defect:
 *   - a stroke is a joined path, not a row of stamps (a quick drag used to
 *     leave a dotted trail with gaps to go back over);
 *   - Restore erases the MASK so the original shows through, which is the
 *     whole mechanism that lets a seller get back a strap the cutout ate --
 *     and it takes Erase's paint away along the same path, or a slip of the
 *     Erase brush could not be painted back;
 *   - undo is replay, not a pixel snapshot, so the history is affordable;
 *   - memory is bounded: nothing makes a canvas it can reuse, and every
 *     canvas that stops being needed is zeroed at once (a phone's web view
 *     caps the canvas memory a page may hold, and a short session used to
 *     leave 111 full-size canvases behind for a collector).
 */
import { afterEach, describe, expect, it, beforeEach, vi } from "vitest";
import {
  ERASE, HISTORY_BUDGET, RESTORE, applySnapshot, compose, createHistory,
  drawStroke, historyBytes, landOperation, layersFrom, layersFromPair,
  pushOperation, pushStroke, releaseLayers, replay, rotateQuarter, snapshot,
} from "./editorLayers";

function fakeImage(width = 100, height = 80) {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function calls(canvas) {
  return canvas.getContext("2d").calls;
}

let layers;
beforeEach(() => { layers = layersFrom(fakeImage()); });
afterEach(() => { vi.restoreAllMocks(); });

describe("layers", () => {
  it("starts with the cutout equal to the original, so nothing changes", () => {
    expect(layers.width).toBe(100);
    expect(layers.height).toBe(80);
    // The mask starts filled: with no strokes the cutout is what shows.
    const fills = calls(layers.mask).filter((c) => c.op === "fillRect");
    expect(fills).toHaveLength(1);
    expect(fills[0].args).toEqual([0, 0, 100, 80]);
  });

  it("composes original, then the masked cutout, then the paint", () => {
    const target = document.createElement("canvas");
    compose(layers, target);
    const drawn = calls(target).filter((c) => c.op === "drawImage");
    expect(drawn[0].args[0]).toBe(layers.original);
    expect(drawn[2].args[0]).toBe(layers.paint);
    // The middle draw is the scratch copy of the cutout, masked — never the
    // cutout layer itself, which has to survive being re-masked on every undo.
    expect(drawn[1].args[0]).not.toBe(layers.cutout);
  });
});

describe("strokes", () => {
  it("joins its points into one path instead of stamping circles", () => {
    drawStroke(layers, { tool: ERASE, radius: 10, points: [[0, 0], [5, 5], [9, 2]] });
    const ops = calls(layers.paint).map((c) => c.op);
    expect(ops).toContain("moveTo");
    expect(ops.filter((o) => o === "lineTo")).toHaveLength(2);
    expect(ops).not.toContain("arc");
  });

  it("stamps a dot for a single tap, which has no path to join", () => {
    drawStroke(layers, { tool: ERASE, radius: 10, points: [[4, 4]] });
    expect(calls(layers.paint).map((c) => c.op)).toContain("arc");
  });

  it("restore erases the mask so the original shows through", () => {
    drawStroke(layers, { tool: RESTORE, radius: 8, points: [[1, 1], [2, 2]] });
    const stroke = calls(layers.mask).find((c) => c.op === "stroke");
    expect(stroke.gco).toBe("destination-out");
  });

  it("restore also takes away paint along its path, so Erase can be undone with the brush", () => {
    // Erase paints on top of everything. Before, Restore over an Erase
    // stroke only cut the mask underneath it, and the seller still saw the
    // paint: 61,577 pixels stayed wrong on the audit's probe.
    drawStroke(layers, { tool: ERASE, radius: 8, points: [[1, 1], [9, 9]] });
    drawStroke(layers, { tool: RESTORE, radius: 8, points: [[1, 1], [9, 9]] });
    const onPaint = calls(layers.paint).filter((c) => c.op === "stroke").map((c) => c.gco);
    expect(onPaint).toEqual(["source-over", "destination-out"]);
  });

  it("erase lays white on top rather than cutting the mask", () => {
    drawStroke(layers, { tool: ERASE, radius: 8, points: [[1, 1], [2, 2]] });
    expect(calls(layers.paint).find((c) => c.op === "stroke").gco).toBe("source-over");
    expect(calls(layers.paint).find((c) => c.op === "stroke").fillStyle).toBe("#fff");
    expect(calls(layers.mask).filter((c) => c.op === "stroke")).toHaveLength(0);
  });

  it("erase paints the colour the stroke carries, so it matches a cut put on another colour", () => {
    drawStroke(layers, { tool: ERASE, radius: 8, points: [[1, 1], [2, 2]], colour: "#f5e6c8" });
    expect(calls(layers.paint).find((c) => c.op === "stroke").fillStyle).toBe("#f5e6c8");
  });

  it("ignores an empty stroke rather than drawing a stray dot", () => {
    const before = calls(layers.paint).length;
    drawStroke(layers, { tool: ERASE, radius: 8, points: [] });
    expect(calls(layers.paint)).toHaveLength(before);
  });
});

describe("replay", () => {
  it("rebuilds both layers from the stroke list", () => {
    const strokes = [
      { tool: ERASE, radius: 5, points: [[1, 1], [2, 2]] },
      { tool: RESTORE, radius: 5, points: [[3, 3], [4, 4]] },
    ];
    replay(layers, strokes);
    // The mask is refilled first (so a removed stroke's hole closes up), and
    // the paint layer is cleared.
    expect(calls(layers.mask).filter((c) => c.op === "fillRect").length)
      .toBeGreaterThanOrEqual(2);
    expect(calls(layers.paint).some((c) => c.op === "clearRect")).toBe(true);
    // The erase stroke, then the restore stroke clearing paint along its path.
    expect(calls(layers.paint).filter((c) => c.op === "stroke")).toHaveLength(2);
    expect(calls(layers.mask).filter((c) => c.op === "stroke")).toHaveLength(1);
  });
});

describe("history", () => {
  it("undoes strokes by dropping the last one, not by restoring pixels", () => {
    const history = createHistory();
    const a = { tool: ERASE, radius: 5, points: [[1, 1]] };
    pushStroke(history, a);
    expect(history.undo).toHaveLength(1);
    expect(history.undo[0].kind).toBe("stroke");
    expect(history.undo[0].stroke).toBe(a);
  });

  it("a new stroke discards the redo branch", () => {
    const history = createHistory();
    pushStroke(history, { tool: ERASE, radius: 5, points: [[1, 1]] });
    history.redo.push(history.undo.pop());
    pushStroke(history, { tool: ERASE, radius: 5, points: [[2, 2]] });
    expect(history.redo).toHaveLength(0);
  });

  it("caps itself, because operation entries hold full-size canvases", () => {
    const history = createHistory();
    for (let i = 0; i < 40; i++) {
      pushStroke(history, { tool: ERASE, radius: 5, points: [[i, i]] });
    }
    expect(history.undo.length).toBeLessThanOrEqual(24);
    // The most recent edit survives; the oldest is what gets dropped.
    expect(history.undo.at(-1).stroke.points[0]).toEqual([39, 39]);
  });

  it("keeps operations and strokes in one ordered stack", () => {
    const history = createHistory();
    pushStroke(history, { tool: ERASE, radius: 5, points: [[1, 1]] });
    pushOperation(history, snapshot(layers, []), snapshot(layers, []));
    expect(history.undo.map((e) => e.kind)).toEqual(["stroke", "operation"]);
  });
});

describe("snapshots", () => {
  it("copies the stroke list rather than aliasing it", () => {
    const strokes = [{ tool: ERASE, radius: 5, points: [[1, 1]] }];
    const snap = snapshot(layers, strokes);
    strokes[0].points.push([9, 9]);
    expect(snap.strokes[0].points).toHaveLength(1);
  });

  it("restores size and replays the strokes it was taken with", () => {
    const snap = snapshot(layers, [{ tool: RESTORE, radius: 5, points: [[1, 1], [2, 2]] }]);
    const other = layersFrom(fakeImage(40, 40));
    const restored = applySnapshot(other, snap);
    expect(other.width).toBe(100);
    expect(other.height).toBe(80);
    expect(restored).toHaveLength(1);
    expect(calls(other.mask).filter((c) => c.op === "stroke")).toHaveLength(1);
  });
});

describe("releaseLayers", () => {
  // A canvas keeps its pixels until it is collected, and the iOS shell caps
  // the canvas memory a page may hold: a photo the studio is done with has
  // to give its back at once, history snapshots included.
  it("zeroes every canvas the stack and its history hold", () => {
    const history = createHistory();
    pushStroke(history, { tool: ERASE, radius: 5, points: [[1, 1]] });
    pushOperation(history, snapshot(layers, []), snapshot(layers, []));
    pushOperation(history, snapshot(layers, []), snapshot(layers, []));
    history.redo.push(history.undo.pop());   // one undone: redo holds it
    const held = [
      layers.original, layers.cutout, layers.mask, layers.paint,
      ...[...history.undo, ...history.redo]
        .filter((e) => e.kind === "operation")
        .flatMap((e) => [e.before.original, e.before.cutout,
                         e.after.original, e.after.cutout]),
    ];
    expect(held).toHaveLength(12);
    expect(held.every((c) => c.width === 100 && c.height === 80)).toBe(true);

    releaseLayers(layers, history);
    expect(held.every((c) => c.width === 0 && c.height === 0)).toBe(true);
  });

  it("has nothing to do before a photo has loaded", () => {
    expect(() => releaseLayers(null, createHistory())).not.toThrow();
  });
});

describe("rotateQuarter", () => {
  it("turns the picture a quarter clockwise into a canvas with its sides swapped", () => {
    const out = rotateQuarter(fakeImage(100, 80));
    expect(out.width).toBe(80);
    expect(out.height).toBe(100);
    const ops = calls(out);
    // Pivot to the new top-right corner, turn, draw: the picture's top edge
    // becomes the right edge, which is what clockwise means.
    const translate = ops.find((c) => c.op === "translate");
    expect(translate.args).toEqual([80, 0]);
    const rotate = ops.find((c) => c.op === "rotate");
    expect(rotate.args[0]).toBeCloseTo(Math.PI / 2);
    expect(ops.findIndex((c) => c.op === "drawImage")).toBeGreaterThan(ops.indexOf(rotate));
  });

  it("gives the studio a frame it can rebuild the layers around", () => {
    const next = layersFrom(rotateQuarter(fakeImage(100, 80)));
    expect([next.width, next.height]).toEqual([80, 100]);
  });
});

describe("memory", () => {
  const madeCanvases = (spy) => spy.mock.calls.filter(([tag]) => tag === "canvas").length;

  it("compose reuses one scratch canvas instead of making one per call", () => {
    const target = document.createElement("canvas");
    compose(layers, target);   // the first call makes the scratch
    const made = vi.spyOn(document, "createElement");
    for (let i = 0; i < 50; i++) compose(layers, target);
    // A 40-move brush stroke used to leave 41 full-size canvases behind.
    expect(madeCanvases(made)).toBe(0);
  });

  it("an operation redraws the stack's own canvases rather than swapping in new ones", () => {
    const own = [layers.original, layers.cutout, layers.mask, layers.paint];
    const picture = fakeImage(100, 80);
    const made = vi.spyOn(document, "createElement");
    landOperation(layers, picture);
    expect([layers.original, layers.cutout, layers.mask, layers.paint]).toEqual(own);
    expect(madeCanvases(made)).toBe(0);
    // Same frame: the original stays underneath for Restore to reach.
    expect(layers.distinct).toBe(true);
  });

  it("an operation that changes the frame takes the picture as its original too", () => {
    const turned = fakeImage(80, 100);
    landOperation(layers, turned);
    expect([layers.width, layers.height]).toEqual([80, 100]);
    expect([layers.original.width, layers.mask.height]).toEqual([80, 100]);
    expect(calls(layers.original).filter((c) => c.op === "drawImage").at(-1).args[0]).toBe(turned);
    expect(layers.distinct).toBe(false);
  });

  it("a quarter turn of a square photo takes the turned picture as its original", () => {
    const square = layersFrom(fakeImage(90, 90));
    const turned = fakeImage(90, 90);
    landOperation(square, turned, { newFrame: true });
    expect(calls(square.original).filter((c) => c.op === "drawImage").at(-1).args[0]).toBe(turned);
    expect(square.distinct).toBe(false);
  });

  it("undo and redo draw into the live canvases, so nothing is left behind", () => {
    const own = [layers.original, layers.cutout, layers.mask, layers.paint];
    const snap = snapshot(layers, []);
    const made = vi.spyOn(document, "createElement");
    applySnapshot(layers, snap);
    expect([layers.original, layers.cutout, layers.mask, layers.paint]).toEqual(own);
    expect(madeCanvases(made)).toBe(0);
  });

  it("a snapshot of a stack whose cutout is still its original keeps one canvas, not two", () => {
    const same = snapshot(layers, []);
    expect(same.cutout).toBe(same.original);
    layers.distinct = true;
    const cut = snapshot(layers, []);
    expect(cut.cutout).not.toBe(cut.original);
    // ...and undoing to either puts both layers back.
    const other = layersFrom(fakeImage(100, 80));
    applySnapshot(other, same);
    expect(calls(other.cutout).filter((c) => c.op === "drawImage").at(-1).args[0]).toBe(same.original);
    expect(other.distinct).toBe(false);
  });

  it("an entry pushed off the bottom of the history is zeroed", () => {
    const history = createHistory();
    const before = snapshot(layers, []);
    const after = snapshot(layers, []);
    pushOperation(history, before, after);
    for (let i = 0; i < 30; i++) pushStroke(history, { tool: ERASE, radius: 5, points: [[i, i]] });
    expect(history.undo.some((e) => e.kind === "operation")).toBe(false);
    expect([before.original.width, after.original.width]).toEqual([0, 0]);
  });

  it("a redo branch that a new edit replaces is zeroed", () => {
    const history = createHistory();
    const before = snapshot(layers, []);
    const after = snapshot(layers, []);
    pushOperation(history, before, after);
    history.redo.push(history.undo.pop());   // undone
    pushStroke(history, { tool: ERASE, radius: 5, points: [[1, 1]] });
    expect(history.redo).toHaveLength(0);
    expect([before.original.width, after.original.width]).toEqual([0, 0]);
  });

  it("keeps the history's snapshots under its budget, oldest out first", () => {
    // 2000x2000 is 15.3 MiB a canvas, and a cut stack snapshots two of them
    // per side: three operations would hold 183 MiB.
    const big = layersFrom(fakeImage(2000, 2000));
    big.distinct = true;
    const history = createHistory();
    const first = snapshot(big, []);
    pushOperation(history, first, snapshot(big, []));
    pushOperation(history, snapshot(big, []), snapshot(big, []));
    pushOperation(history, snapshot(big, []), snapshot(big, []));
    expect(historyBytes(history)).toBeLessThanOrEqual(HISTORY_BUDGET);
    expect(history.undo).toHaveLength(2);
    expect(first.original.width).toBe(0);
  });

  it("lets go of the scratch with the rest of the stack", () => {
    compose(layers, document.createElement("canvas"));
    const scratch = layers.scratch;
    expect(scratch.width).toBe(100);
    releaseLayers(layers, createHistory());
    expect(scratch.width).toBe(0);
  });
});

describe("a photo cut before the studio opened", () => {
  it("is paired with the photo as shot, which goes underneath the cut", () => {
    const shot = fakeImage(100, 80);
    const cut = fakeImage(100, 80);
    const pair = layersFromPair(shot, cut);
    expect(pair.distinct).toBe(true);
    expect(calls(pair.original).filter((c) => c.op === "drawImage").at(-1).args[0]).toBe(shot);
    // With nothing brushed, the cut is what composes on top.
    const target = document.createElement("canvas");
    compose(pair, target);
    const drawn = calls(target).filter((c) => c.op === "drawImage").map((c) => c.args[0]);
    expect(drawn).toEqual([pair.original, pair.scratch, pair.paint]);
    expect(calls(pair.scratch).filter((c) => c.op === "drawImage")[0].args[0]).toBe(pair.cutout);
  });

  it("is not paired with a picture of another frame", () => {
    expect(layersFromPair(fakeImage(100, 80), fakeImage(80, 100))).toBeNull();
  });
});
