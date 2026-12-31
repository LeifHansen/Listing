/* photoSync — the photo list's writes to the server: one at a time, and a
 * delete that waits for its Undo.
 *
 * ORDER. Every move used to send its own PATCH the moment it was made, and
 * on a weak connection they raced. Two quick moves were two requests in
 * flight, and whichever answered last set the screen: a slow first answer put
 * the photos back in the order from before the second move, and the server
 * could end up holding an older order than the one on screen -- the main
 * photo the seller had just chosen, quietly not the one eBay gets. With Move
 * earlier and Move later as buttons, quick successive moves are the normal
 * case. So there is never more than one write in flight here; moves made
 * meanwhile wait, and only the latest of them is sent when it is their turn.
 * The server's answer is taken only when nothing newer is waiting, and a
 * failure goes back to the order the server last CONFIRMED -- not to "the
 * order before this move", which may itself never have been saved.
 *
 * DELETE. A photo used to be deleted on the server the moment the bin was
 * pressed, behind a confirm, with no way back. A removal that is cheap and
 * can be undone gets Undo instead of a confirm (D5), so the photo now leaves
 * the screen at once and is HELD: still in the listing the server keeps,
 * until the first of these --
 *
 *   - the Undo window passes (UNDO_WINDOW_MS, longer than the toast that
 *     offers it lives, so a toast held open under a thumb still works);
 *   - the editor closes, or moves to another listing;
 *   - the app goes into the background, where it may be killed (and a held
 *     photo left on the server is one a publish from another device sends);
 *   - a publish, a save or an AI pass starts (commitAll(sid) from the editor);
 *   - the photo list changes under the editor (photos added, which saves
 *     the whole listing without the held photo in it: changedUnder).
 *
 * While a photo is held, every order sent carries it where it was (putBack):
 * the server only accepts an order that is a reshuffle of the photos it
 * holds, and it still holds that one. Deletes are sent before any order that
 * is waiting, and an order is worked out when it is SENT, from the screen and
 * whatever is still held then, so whatever the deletes did is already in it.
 *
 * `io` is the editor, as it is now:
 *   session()                 the open listing's id, or null
 *   visible()                 the photo list on screen
 *   show(images)              put a photo list on screen (form and session)
 *   saveOrder(sid, images)    PATCH the order; resolves to { images }
 *   remove(sid, name)         POST the delete; resolves to { images }
 *   say(message, opts)        a toast
 *   changed()                 the listing cards may show another photo now
 */

import { onBackground } from "@/lib/appLifecycle";

export const UNDO_WINDOW_MS = 30000;

const key = (sid, name) => `${sid}\n${name}`;
export const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** `visible` with each held photo put back where it was: straight after the
 *  photo that was before it when it was deleted, or at its old place when
 *  that one is gone as well. `held` is in the order the photos were deleted
 *  (so a photo held after its neighbour was goes back after it). */
export function putBack(visible, held) {
  const names = new Set(held.map((h) => h.name));
  const out = visible.filter((n) => !names.has(n));
  for (const h of held) {
    let at = 0;
    if (h.before != null) {
      const i = out.indexOf(h.before);
      at = i >= 0 ? i + 1 : Math.min(h.at, out.length);
    }
    out.splice(at, 0, h.name);
  }
  return out;
}

/** A delete that may have happened even though it failed: its answer was
 *  lost on the way back, or the server failed part way through (the route
 *  takes the photo out of the listing before it removes the file). Only a
 *  refusal -- answered before anything changed -- says for certain that the
 *  photo is still there. */
const mayHaveHappened = (e) => !!e?.unknownOutcome || e?.status >= 500;

/** What a failed delete tells the seller. The photo goes back on screen
 *  either way (when its listing is still open), and deleting it again settles
 *  it whichever way the first one went: the route answers a photo that is
 *  already gone like any other delete. */
function deleteFailed(e) {
  if (e?.unknownOutcome) {
    return "Couldn't confirm the photo was deleted: the connection dropped. "
      + "If it's still there, delete it again once you're connected.";
  }
  if (mayHaveHappened(e) || !e?.status) return `Couldn't confirm the photo was deleted: ${e?.message}`;
  return `Couldn't delete the photo, so it's still in the listing: ${e.message}`;
}

/** `back`'s order for the photos on screen, then any it does not know. A
 *  rollback changes where the photos are, never which photos there are. */
function inOrderOf(back, visible) {
  const shown = new Set(visible);
  const known = new Set(back);
  return [...back.filter((n) => shown.has(n)), ...visible.filter((n) => !known.has(n))];
}

export function createPhotoSync(io, { windowMs = UNDO_WINDOW_MS } = {}) {
  const held = new Map();       // key(sid, name) -> { name, sid, before, at, timer, sending }
  const queue = [];             // writes not yet sent: deletes, then orders
  const confirmed = new Map();  // sid -> the order the server last confirmed
  const gone = new Set();       // key(sid, name) of deletes the server has done
  let pumping = null;

  const heldIn = (sid) => [...held.values()].filter((h) => h.sid === sid);
  const isHeld = (sid, name) => held.has(key(sid, name));
  const isOpen = (sid) => sid != null && io.session() === sid;
  const fullOrder = (sid) => putBack(io.visible(), heldIn(sid));
  const show = (images) => { if (!sameList(images, io.visible())) io.show(images); };
  const ordersWaiting = (sid) => queue.some((q) => q.kind === "order" && q.sid === sid);
  const dropOrders = (sid) => {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (queue[i].kind === "order" && queue[i].sid === sid) queue.splice(i, 1);
    }
  };

  async function sendOrder(op) {
    // Worked out now, not when it was queued, for the listing that is open;
    // a listing left behind gets the order it was left with.
    const images = isOpen(op.sid)
      ? fullOrder(op.sid)
      : op.images.filter((n) => !gone.has(key(op.sid, n)));
    try {
      const res = await io.saveOrder(op.sid, images);
      const saved = Array.isArray(res?.images) && res.images.length ? res.images : images;
      confirmed.set(op.sid, saved);
      // When the server kept something other than what it was sent, its
      // answer wins -- it is what eBay will be handed -- unless a newer move
      // is already waiting to go. Photos the screen has and the answer does
      // not (added while this was in flight) stay.
      if (isOpen(op.sid) && !ordersWaiting(op.sid) && !sameList(saved, images)) {
        show(inOrderOf(saved.filter((n) => !isHeld(op.sid, n)), io.visible()));
      }
      // The first photo is the listing card's thumbnail.
      io.changed();
    } catch (e) {
      // Whatever waited behind it was a move on top of the order that failed.
      dropOrders(op.sid);
      const back = confirmed.get(op.sid);
      if (isOpen(op.sid) && back) {
        show(inOrderOf(back.filter((n) => !isHeld(op.sid, n)), io.visible()));
      }
      io.say(`Photo order not saved: ${e.message}`, { kind: "error" });
    }
  }

  // Asked once more when the first answer may not be the whole story: a
  // phone between networks loses answers to deletes that went through, and
  // repeating this one is safe.
  async function removeOnServer(sid, name) {
    try {
      return await io.remove(sid, name);
    } catch (e) {
      if (!mayHaveHappened(e)) throw e;
      return io.remove(sid, name);
    }
  }

  async function sendDelete(op) {
    const k = key(op.sid, op.name);
    const h = held.get(k);
    try {
      const res = await removeOnServer(op.sid, op.name);
      gone.add(k);
      held.delete(k);
      // A photo held next to this one goes back where this one would have.
      for (const other of held.values()) {
        if (other.sid === op.sid && other.before === op.name) {
          other.before = h ? h.before : null;
          other.at = h ? h.at : other.at;
        }
      }
      const remaining = Array.isArray(res?.images) && res.images.length ? res.images : null;
      if (remaining) {
        // What the server holds now, against what it was last known to hold
        // less this photo: one it has dropped was removed somewhere else (in
        // another tab), one it has gained was added somewhere else. Where
        // the photos sit on screen stays the seller's, and a photo the
        // server has not heard of yet (added here, its save still on the
        // way) stays on screen too.
        const before = confirmed.get(op.sid);
        confirmed.set(op.sid, remaining);
        if (isOpen(op.sid) && before) {
          const now = new Set(remaining);
          const knew = new Set(before);
          const vis = io.visible();
          show([...vis.filter((n) => now.has(n) || !knew.has(n)),
            ...remaining.filter((n) => !vis.includes(n) && !knew.has(n) && !isHeld(op.sid, n))]);
        }
      }
      // Deleting the FIRST photo changes the thumbnail every card renders.
      io.changed();
    } catch (e) {
      if (isOpen(op.sid)) {
        const full = fullOrder(op.sid);
        held.delete(k);
        show(full.filter((n) => !isHeld(op.sid, n)));
      } else {
        held.delete(k);
      }
      io.say(deleteFailed(e), { kind: "error" });
    }
  }

  function pump() {
    if (pumping) return pumping;
    pumping = (async () => {
      try {
        while (queue.length) {
          const op = queue.shift();
          if (op.kind === "delete") await sendDelete(op);
          else await sendOrder(op);
        }
      } finally {
        pumping = null;
      }
    })();
    return pumping;
  }

  function enqueue(op) {
    if (op.kind === "delete") {
      const firstOrder = queue.findIndex((q) => q.kind === "order");
      queue.splice(firstOrder < 0 ? queue.length : firstOrder, 0, op);
    } else {
      dropOrders(op.sid);
      queue.push(op);
    }
    return pump();
  }

  /** Send a held photo's delete now: its Undo is over. */
  function commit(sid, name) {
    const h = held.get(key(sid, name));
    if (!h || h.sending) return;
    clearTimeout(h.timer);
    h.sending = true;
    enqueue({ kind: "delete", sid, name });
  }

  /** Every held photo's delete, or every one in listing `sid`. */
  function commitAll(sid) {
    for (const h of [...held.values()]) {
      if (sid === undefined || h.sid === sid) commit(h.sid, h.name);
    }
    return pumping || Promise.resolve();
  }

  return {
    visible: () => io.visible(),

    /** Take a photo off the screen and hold its delete. Returns the listing
     *  it was held for (for Undo), or null when nothing was done. */
    remove(name) {
      const sid = io.session();
      const visible = io.visible();
      if (!visible.includes(name)) return null;
      const next = visible.filter((n) => n !== name);
      if (sid == null) { show(next); return null; }
      const full = fullOrder(sid);
      const at = full.indexOf(name);
      const entry = {
        name, sid, before: at > 0 ? full[at - 1] : null, at, timer: null, sending: false,
      };
      held.set(key(sid, name), entry);
      show(next);
      entry.timer = setTimeout(() => commit(sid, name), windowMs);
      return sid;
    },

    /** Undo a held delete: the photo goes back where it was. True when it
     *  did; false (and the seller is told) when the delete has gone out. */
    undo(sid, name) {
      const h = held.get(key(sid, name));
      if (!h || h.sending) {
        io.say("Too late to undo: that photo has already been deleted.", { kind: "warning" });
        return false;
      }
      clearTimeout(h.timer);
      if (!isOpen(sid)) { held.delete(key(sid, name)); return true; }
      const full = fullOrder(sid);
      held.delete(key(sid, name));
      show(full.filter((n) => !isHeld(sid, n)));
      // The server never let go of it, and every order sent meanwhile had it
      // in this place -- unless one of those failed and the screen was put
      // back, in which case this is said once more.
      const back = confirmed.get(sid);
      if (back && !sameList(fullOrder(sid), back)) enqueue({ kind: "order", sid, images: fullOrder(sid) });
      return true;
    },

    /** Show `next` and save it as the order, in turn. */
    reorder(next) {
      const sid = io.session();
      const seen = new Set();
      const clean = [];
      for (const n of next) {
        if (seen.has(n) || isHeld(sid, n)) continue;
        seen.add(n);
        clean.push(n);
      }
      show(clean);
      if (sid == null) return Promise.resolve();
      return enqueue({ kind: "order", sid, images: fullOrder(sid) });
    },

    commitAll,

    /** A listing was opened on `images`, the photos the server holds. */
    opened(sid, images) {
      if (sid != null) confirmed.set(sid, [...images]);
    },

    /** The photo list changed without this queue -- photos were added,
     *  which saves the whole listing with the held photos left out. The
     *  server's list is not the one they were held against any more, so
     *  their Undo is over. */
    changedUnder(sid) {
      commitAll(sid);
    },

    /** Send every held delete when the app leaves the screen: it may not
     *  come back. Returns the unsubscribe. */
    whenAppLeaves: () => onBackground(() => { commitAll(); }),

    /** Resolves when every write so far has been answered. */
    settled: () => pumping || Promise.resolve(),

    /** Names held for an Undo, in the order they were deleted. */
    held: (sid) => heldIn(sid).map((h) => h.name),
  };
}
