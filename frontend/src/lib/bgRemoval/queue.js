/* The device queue: the photos an upload asked to have their backgrounds
   taken off ON THIS DEVICE, worked through one at a time.

   The server's photo pass keeps each such photo as shot and writes it down
   (/api/cutout/pending). This works through the list -- the photo's source
   bytes in, a matte from this device's engine, the cutout saved through
   /api/cutout/apply -- serially, because the engine is one GPU or one
   Neural Engine and two photos at once only slow each other down.

   Nothing here is urgent and nothing is lost: a photo not reached yet is
   still the photo as shot, and still on the list. Close the app mid-pile
   and the rest wait for the next time it opens; nothing is handed to
   Photoroom because the app was closed. A photo the device cannot cut goes
   to Photoroom only for a seller who switched cloud removal on (and once);
   for anyone else it is marked as given up with the reason, and stays as
   shot.

   It also stays out of the seller's way: it pauses while the app is in the
   background (the OS would freeze it anyway), skips past the photo open in
   the studio, and stops on sign-out.

   And it says what it did. A cutout is judged by eye and nowhere else (the
   only automatic check is "found nothing"), so the run keeps a record, for
   this app session, of which photos it cut and which it kept as shot and
   why (`outcomes`, read by the photo grid to mark cut tiles), and when a run
   ends -- finished, stopped, or ended by a device that cannot cut -- the
   state says so until the seller dismisses it (`finished`, with the counts
   and reasons), rather than the banner vanishing the moment it is over.

   Stop stops: the photo in hand is cancelled through an AbortSignal, so no
   new matte is made and nothing new is saved. A save that had already gone
   out is not called back (it may have reached the server), and when it
   comes back the screen is told like any other -- the queue used to drop
   that answer on the floor, leaving the tile showing the photo as shot over
   a server copy that was the cutout. */
import { api } from "@/lib/api";
import { DEVICE_CODES, LocalCutoutError } from "./errors";
import { checkLocal, cutPhoto, localUsable } from "./service";

// `run` numbers the run the counts belong to; `finished` is a run that has
// ended and not been dismissed; `notStarted` the photos it never reached
// (after Stop, or a device that could not cut); `kept` the photos it gave up
// on, with the reason; `firstCut` where Review goes; `outcomes` every photo
// the queue has dealt with this session, "sid/name" -> {state, provider,
// reason}, state being "cut" or "kept".
const IDLE = { running: false, total: 0, done: 0, failed: 0, current: null,
               stopped: false, message: "", run: 0, finished: false,
               notStarted: 0, kept: [], firstCut: null, outcomes: {} };

export function createCutoutQueue({ onPhotoDone, onFinished, cloudAllowed } = {}) {
  let state = { ...IDLE };
  let pending = [];           // [{session_id, name, kind}]
  let editing = null;         // "sid/name" open in the studio
  let generation = 0;         // bumps on stop/reset: a run from before ends
  let paused = false;
  let wake = null;
  let cloudOff = false;       // tokens ran out mid-run: no more cloud tries
  let controller = null;      // aborts the photo in hand on Stop
  let runs = 0;               // numbers each run, for whose counts are whose
  let forgottenBefore = 0;    // runs older than this were forgotten (sign-out)
  // Photos already taken in hand this session, done or given up on. The
  // server's pending list can lag a photo that was just cut (or still list
  // one being cut); without this a refresh in that moment cut it twice.
  const handled = new Set();
  const listeners = new Set();

  const emit = (next) => {
    state = { ...state, ...next };
    for (const fn of listeners) {
      try { fn(); } catch (e) { /* never breaks the run */ }
    }
  };

  const key = (p) => `${p.session_id}/${p.name}`;

  function waitWhilePaused(gen) {
    if (!paused) return Promise.resolve();
    return new Promise((resolve) => {
      wake = () => { wake = null; resolve(); };
      if (gen !== generation) resolve();
    });
  }

  async function run(gen) {
    const id = ++runs;
    controller = new AbortController();
    const { signal } = controller;
    emit({ running: true, stopped: false, message: "", run: id });
    while (gen === generation && pending.length) {
      await waitWhilePaused(gen);
      if (gen !== generation) return;
      // The photo open in the studio waits its turn at the back: cutting it
      // now would be saved over by the studio's own Save a moment later.
      let i = pending.findIndex((p) => key(p) !== editing);
      if (i < 0) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const photo = pending.splice(i, 1)[0];
      handled.add(key(photo));
      emit({ current: photo });
      try {
        const allowCloud = !cloudOff && !!cloudAllowed?.();
        const saved = await cutPhoto({ sessionId: photo.session_id, name: photo.name,
                                       origin: "queue", allowCloud, signal });
        // Saved -- even when Stop was pressed while it was in hand: the
        // server holds the cutout now, so the screen has to hear of it. Only
        // a sign-out (reset) forgets it.
        if (gen < forgottenBefore) return;
        const outcomes = { ...state.outcomes,
          [key(photo)]: { state: "cut", provider: saved?.provider || "", reason: "" } };
        if (state.run === id) {
          emit({ done: state.done + 1, outcomes, firstCut: state.firstCut || photo });
        } else {
          emit({ outcomes });
        }
        try { onPhotoDone?.(photo, saved); } catch (e) { /* display only */ }
        if (gen !== generation) return;
      } catch (e) {
        if (gen !== generation) {
          // Stopped with this one in hand, and it was not saved: it waits
          // with the rest for next time (counted as not started, unless a
          // newer run has taken over the counts).
          if (gen >= forgottenBefore) {
            handled.delete(key(photo));
            if (state.run === id) emit({ notStarted: state.notStarted + 1 });
          }
          return;
        }
        if (e?.status === 402) cloudOff = true;
        // What the device said -- directly, or carried on the cloud's error
        // when the cloud was tried after it (see cutPhoto).
        const local = e instanceof LocalCutoutError;
        const code = local ? e.code : (e?.deviceCode || "");
        // The DEVICE could not even try (unsupported, no Play services, its
        // model not downloaded yet) and the cloud did not cut the photo
        // either: every other photo would go the same way, so the run ends
        // here and the rest stay pending -- for a device that can, or for
        // this one once its model has arrived. The one exception is the
        // cloud refusing THIS photo (a 422: a close-up, nothing found):
        // that is about the photo, and the next one may well be cut.
        // This used to ask only whether the seller ALLOWS the cloud, so with
        // the cloud allowed but out of images, a phone still downloading its
        // model gave up on every photo in the pile, one after another.
        if (code && DEVICE_CODES.has(code) && (local || e?.status !== 422)) {
          pending.unshift(photo);
          handled.delete(key(photo));
          emit({ running: false, current: null, message: e.message,
                 finished: true, notStarted: pending.length });
          return;
        }
        const reason = e?.message || "";
        emit({
          failed: state.failed + 1, message: reason,
          kept: [...state.kept, { session_id: photo.session_id, name: photo.name, reason }],
          outcomes: { ...state.outcomes, [key(photo)]: { state: "kept", provider: "", reason } },
        });
        // Given up on this photo: say so, so it is not offered again. A 409
        // already moved the row (photo changed, listing live) server side;
        // a 404 is a photo that is gone.
        if (e?.status !== 409 && e?.status !== 404) {
          try {
            await api("/api/cutout/skip", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ session_id: photo.session_id, name: photo.name,
                                     reason: e?.message || "" }),
            });
          } catch (err) { /* stays pending; offered again next time */ }
        }
      }
    }
    if (gen !== generation) return;
    emit({ running: false, current: null, finished: true });
    try { onFinished?.(state); } catch (e) { /* display only */ }
  }

  function enqueue(photos) {
    const list = (photos || []).filter((p) => p?.session_id && p?.name);
    const known = new Set(pending.map(key));
    const fresh = list.filter((p) => !known.has(key(p)) && !handled.has(key(p)));
    if (!fresh.length) return;
    pending.push(...fresh);
    if (state.running) {
      emit({ total: state.total + fresh.length });
    } else {
      cloudOff = false;
      emit({ done: 0, failed: 0, total: pending.length, finished: false,
             notStarted: 0, kept: [], firstCut: null, stopped: false, message: "" });
      run(generation);
    }
  }

  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    getState() { return state; },
    pendingIds() { return new Set(pending.map((p) => p.session_id)); },

    /** Read what waits for this device and start on it (no-op while a run is
        going: what it finds is appended). */
    async refresh() {
      const local = await checkLocal();
      if (!localUsable(local)) return state;
      let photos;
      try {
        photos = (await api("/api/cutout/pending")).photos || [];
      } catch (e) {
        return state;   // checked again on the next open
      }
      enqueue(photos);
      return state;
    },

    /** Photos an upload on THIS device just asked to have cut: start on
        them now rather than waiting for the next refresh. */
    add(photos) {
      enqueue(photos);
    },

    /** The seller pressed Stop: finish nothing more this time, and cancel
        the photo in hand. What is left stays pending on the server for the
        next open. */
    stop() {
      if (!state.running) return;
      const left = pending.length;
      const inHand = state.current;
      generation += 1;
      controller?.abort();
      pending = [];
      handled.clear();
      // Its save may still come back; until it does it is not offered again.
      if (inHand) handled.add(key(inHand));
      if (wake) wake();
      emit({ running: false, current: null, stopped: true, finished: true, notStarted: left });
    },

    /** Sign-out: forget everything. */
    reset() {
      generation += 1;
      forgottenBefore = generation;
      controller?.abort();
      pending = [];
      handled.clear();
      editing = null;
      if (wake) wake();
      state = { ...IDLE };
      emit({});
    },

    /** The seller has read the end-of-run summary. */
    dismiss() {
      if (state.finished) emit({ finished: false });
    },

    /** What the queue did to this photo this session: {state, provider,
        reason} with state "cut" or "kept", or undefined. */
    outcomeOf(sessionId, name) {
      return state.outcomes[`${sessionId}/${name}`];
    },

    /** The photo is back as shot ("Use the photo as shot"): no longer cut. */
    noteRestored(sessionId, name) {
      const k = `${sessionId}/${name}`;
      if (!state.outcomes[k]) return;
      const outcomes = { ...state.outcomes };
      delete outcomes[k];
      emit({ outcomes });
    },

    setPaused(value) {
      paused = !!value;
      if (!paused && wake) wake();
    },

    /** The studio opened (or closed, with null) this photo. */
    setEditing(sessionId, name) {
      editing = sessionId && name ? `${sessionId}/${name}` : null;
    },
  };
}
