import { useCallback, useEffect, useRef } from "react";

import { onBackground } from "@/lib/appLifecycle";

/* Removals at the review step wait out their Undo before they reach the
 * server.
 *
 * A photo or an item goes from the screen at the tap -- that part is
 * unchanged -- but the request that makes it final is held for as long as
 * the toast offering Undo is up. Undo inside that window costs nothing: the
 * server never heard about it. That is the whole design, because the server
 * has no way back: a removed photo is off the job for good, and a one-tap
 * bin on a 64px thumb is exactly the control a thumb hits by accident.
 *
 * What is held is sent, oldest first, the moment anything would make holding
 * it wrong:
 *   - its window runs out;
 *   - the step is about to send something that renumbers the items (a merge,
 *     the seller's answer), which must land on the rows as the seller left
 *     them -- `flush` before it;
 *   - the step goes away (the uploader closed, the tab changed): the seller
 *     meant those removals, and a held request dies with the component;
 *   - the app goes to the background, which on a phone is often the last
 *     moment it gets to run anything at all.
 */

// How long a removal can be taken back: the life of the toast that offers it.
export const UNDO_MS = 8000;
// The toast animates out after its time is up, and a tap already on its way
// to Undo in that moment still counts as made in time.
const GRACE_MS = 600;

export function useDeferredRemovals() {
  const held = useRef(new Map());   // id -> { send, timer }
  const seq = useRef(0);

  // Send one now. Resolves to whether the server took it (a held removal
  // that was already sent or taken back counts as fine: nothing is owed).
  const send = useCallback((id) => {
    const entry = held.current.get(id);
    if (!entry) return Promise.resolve(true);
    held.current.delete(id);
    clearTimeout(entry.timer);
    return entry.send();
  }, []);

  // Hold a removal. `sendIt` makes it final and resolves to true when the
  // server took it, false when it was refused (and put back on screen).
  const hold = useCallback((sendIt) => {
    const id = ++seq.current;
    const timer = setTimeout(() => { send(id); }, UNDO_MS + GRACE_MS);
    held.current.set(id, { send: sendIt, timer });
    return id;
  }, [send]);

  // Take one back. false when it is too late: it has already been sent.
  const takeBack = useCallback((id) => {
    const entry = held.current.get(id);
    if (!entry) return false;
    held.current.delete(id);
    clearTimeout(entry.timer);
    return true;
  }, []);

  // Send everything still held, oldest first (a Map keeps insertion order,
  // and each send queues its request at once, so they go out in that order).
  // Resolves to true when every one of them went through.
  const flush = useCallback(() => {
    const ids = [...held.current.keys()];
    return Promise.all(ids.map((id) => send(id))).then((oks) => oks.every(Boolean));
  }, [send]);

  // Let go of everything held without sending it, because what it was for
  // has gone (the whole upload was discarded). Returns the senders, so a
  // discard that fails can still send them.
  const release = useCallback(() => {
    const senders = [...held.current.values()].map((entry) => {
      clearTimeout(entry.timer);
      return entry.send;
    });
    held.current.clear();
    return senders;
  }, []);

  // The background, as lib/appLifecycle.js hears it: not only the page
  // being hidden, but the native shell's pause and a page being unloaded,
  // which on a phone can come before that -- or instead of it.
  useEffect(() => {
    const stop = onBackground(() => { flush(); });
    return () => {
      stop();
      flush();
    };
  }, [flush]);

  return { hold, takeBack, flush, release };
}
