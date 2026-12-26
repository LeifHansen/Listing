/* Where a deleted photo goes back to, while its delete is held for Undo.
 *
 * Every order saved during the Undo window has to carry the held photo (the
 * server still holds it, and refuses an order that is not a reshuffle of
 * its photos), and Undo has to put it somewhere the seller recognises. Both
 * come from putBack: straight after the photo it followed, wherever that has
 * been moved since, or at its old place when that photo is gone too. And a
 * queue that is told the photo list changed under it -- photos added, which
 * saves the listing without the held photo -- ends the Undo there and then.
 */
import { describe, expect, it, vi } from "vitest";
import { createPhotoSync, putBack } from "./photoSync";

describe("putBack", () => {
  it("puts a photo back after the one it followed, wherever that one is now", () => {
    expect(putBack(["a", "c", "d"], [{ name: "b", before: "a", at: 1 }])).toEqual(["a", "b", "c", "d"]);
    expect(putBack(["c", "d", "a"], [{ name: "b", before: "a", at: 1 }])).toEqual(["c", "d", "a", "b"]);
  });

  it("puts the first photo back first", () => {
    expect(putBack(["b", "c"], [{ name: "a", before: null, at: 0 }])).toEqual(["a", "b", "c"]);
  });

  it("falls back to the old place when the photo it followed is gone too", () => {
    expect(putBack(["a", "d"], [{ name: "c", before: "b", at: 2 }])).toEqual(["a", "d", "c"]);
    expect(putBack(["a", "d", "e"], [{ name: "c", before: "b", at: 1 }])).toEqual(["a", "c", "d", "e"]);
  });

  it("puts two photos held one after the other back in the order they had", () => {
    // b was deleted first, then c (which followed b).
    const held = [{ name: "b", before: "a", at: 1 }, { name: "c", before: "b", at: 2 }];
    expect(putBack(["a", "d"], held)).toEqual(["a", "b", "c", "d"]);
  });

  it("never shows a photo twice", () => {
    expect(putBack(["a", "b", "c"], [{ name: "b", before: "a", at: 1 }])).toEqual(["a", "b", "c"]);
  });
});

function editor(images) {
  const io = {
    sid: "s1",
    images: [...images],
    sent: [],
    session: () => io.sid,
    visible: () => io.images,
    show: (next) => { io.images = next; },
    saveOrder: vi.fn(async (sid, order) => { io.sent.push(["order", order]); return { images: order }; }),
    remove: vi.fn(async (sid, name) => { io.sent.push(["delete", name]); return { images: [] }; }),
    say: vi.fn(),
    changed: vi.fn(),
  };
  return io;
}

describe("the photo queue", () => {
  it("sends a held delete before any order still waiting, and leaves the photo out of that order", async () => {
    const io = editor(["a", "b", "c"]);
    const sync = createPhotoSync(io, { windowMs: 60000 });
    sync.opened("s1", ["a", "b", "c"]);
    sync.remove("b");
    sync.reorder(["c", "a"]);         // goes now, with b put back after a
    sync.reorder(["a", "c"]);         // waits
    sync.commitAll();                 // b's delete jumps the waiting order
    await sync.settled();
    expect(io.sent).toEqual([
      ["order", ["c", "a", "b"]],
      ["delete", "b"],
      ["order", ["a", "c"]],
    ]);
  });

  it("ends the Undo when the photo list changes under it", async () => {
    const io = editor(["a", "b", "c"]);
    const sync = createPhotoSync(io, { windowMs: 60000 });
    sync.opened("s1", ["a", "b", "c"]);
    const sid = sync.remove("b");
    sync.changedUnder("s1");
    await sync.settled();
    expect(io.sent).toEqual([["delete", "b"]]);
    expect(sync.undo(sid, "b")).toBe(false);
    expect(io.say).toHaveBeenCalledWith(expect.stringMatching(/^Too late to undo/), expect.anything());
  });
});
