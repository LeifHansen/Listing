import { useSyncExternalStore } from "react";

/* What is happening to a draft card right now, kept where every screen can
 * see it: the quick edits on their way to the server, the ones the server
 * did not take, and the publish a card is being held still for.
 *
 * A draft card's own controls (category, format, price, shipping) PATCH the
 * saved draft the moment the seller leaves them. Its Publish button builds
 * the listing eBay gets. Those two used to meet nowhere: a price typed on
 * the card and a tap on Publish went out in the same gesture, and the
 * publish carried the copy the grid had loaded BEFORE the edit, so eBay got
 * the AI's price while the card showed the seller's. Here is where a publish
 * asks first (settleDraftPatches): every edit still in flight is waited for,
 * and one the server refused stops the publish with the reason, instead of
 * a listing going live without it.
 *
 * The same record is what a control shows (useDraftWork): a refused edit is
 * named under the control with a Retry, rather than left in the box as a
 * number the server never took.
 *
 * Module state, not component state: an edit is made in one control and the
 * publish is started from another (the card's button, the selection bar's,
 * the batch screen's), and either can unmount mid-flight when the seller
 * opens the editor or changes tab. A publish run outlives its screen in the
 * same way, so the cards it holds stay held when the grid comes back.
 */

const inFlight = new Map();   // id -> Set<Promise>
const failures = new Map();   // id -> Map<fields, { fields, patch, what, shown, message }>
const newest = new Map();     // id -> Map<fields, the newest edit's number>, while unanswered
const holds = new Map();      // id -> what the card is waiting on (see HOLD_WORDS)
let run = null;               // { done, total } while a publish run is going
let edits = 0;
let version = 0;
const watchers = new Set();

function changed() {
  version += 1;
  watchers.forEach((fn) => fn());
}

function subscribe(fn) {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

const snapshot = () => version;

/** Re-render when any of the state above changes. Readers then ask the
 *  getters below during render. */
export function useDraftWork() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Which fields a patch writes, as one key: two edits to the same field
 *  replace each other's verdict, edits to different fields do not. */
export const patchFields = (patch) => Object.keys(patch || {}).sort().join(",");

/**
 * Send one quick edit and remember it until the server has answered.
 *
 * `send` is called at once (synchronously), so an edit committed by the
 * same tap that starts a publish is already counted when the publish asks.
 * Resolves { ok: true } or { ok: false, message }; it never rejects — a
 * refusal is recorded here for the control and the publish to read.
 *
 * `what` names the field in a sentence ("the price"); `shown` is the value
 * as the seller would recognise it ("Price $120.00").
 */
export function trackDraftPatch(id, { patch, what, shown }, send) {
  const key = String(id);
  const fields = patchFields(patch);
  // Two edits of the same field can be on their way at once (a price typed,
  // then a suggested price tapped before the first answer), and whether the
  // field is saved is the NEWER one's answer. An older one answering late
  // used to leave its refusal under a price that had saved (stopping the
  // publish, with a Retry that put the older number back), or to clear the
  // newer one's refusal with its own success. So only the newest edit of a
  // field, while it is unanswered, records a verdict.
  const mine = ++edits;
  const latest = newest.get(key) || new Map();
  latest.set(fields, mine);
  newest.set(key, latest);
  const decides = () => {
    const now = newest.get(key);
    if (now?.get(fields) !== mine) return false;
    now.delete(fields);
    if (!now.size) newest.delete(key);
    return true;
  };
  let settle;
  const promise = new Promise((resolve) => { settle = resolve; });
  const pending = inFlight.get(key) || new Set();
  pending.add(promise);
  inFlight.set(key, pending);
  changed();

  const finish = (outcome) => {
    pending.delete(promise);
    if (!pending.size && inFlight.get(key) === pending) inFlight.delete(key);
    changed();
    settle(outcome);
  };

  let sent;
  try {
    sent = Promise.resolve(send());
  } catch (e) {
    sent = Promise.reject(e);
  }
  sent.then(
    () => {
      const refused = failures.get(key);
      if (decides() && refused) {
        refused.delete(fields);
        if (!refused.size) failures.delete(key);
      }
      finish({ ok: true });
    },
    (e) => {
      const message = (e && e.message) || "The server didn't take it.";
      if (decides()) {
        const refused = failures.get(key) || new Map();
        refused.set(fields, { fields, patch, what, shown: shown || what, message });
        failures.set(key, refused);
      }
      finish({ ok: false, message });
    },
  );
  return promise;
}

/** Is a quick edit on this draft still waiting for the server? */
export const draftPatchPending = (id) => (inFlight.get(String(id))?.size || 0) > 0;

/** The quick edits on this draft the server refused, oldest first. */
export const draftPatchFailures = (id) => [...(failures.get(String(id))?.values() || [])];

/** Forget a refused edit: the seller chose to keep what is saved. */
export function dismissDraftPatch(id, fields) {
  const key = String(id);
  const mine = failures.get(key);
  if (!mine || !mine.delete(fields)) return;
  if (!mine.size) failures.delete(key);
  changed();
}

/**
 * Wait until every quick edit on this draft has been answered, then say
 * which were refused. A publish calls this first and goes no further while
 * the answer is a non-empty list. An edit that starts while this waits (a
 * blur landing in the same tap) is waited for too.
 */
export async function settleDraftPatches(id) {
  const key = String(id);
  for (let rounds = 0; rounds < 20; rounds += 1) {
    const pending = inFlight.get(key);
    if (!pending || !pending.size) break;
    await Promise.all([...pending]);
  }
  return draftPatchFailures(key);
}

/* ── Holding a card still while it is being published ─────────────────── */

/** The words a held card shows, by what it is waiting on. */
export const HOLD_WORDS = {
  saving: "Saving your changes first…",
  reading: "Checking the saved copy…",
  queued: "Waiting its turn to publish…",
  publishing: "Publishing…",
  checking: "Checking with eBay…",
};

/** Hold these cards still: no edits, no second publish, no opening them. */
export function holdDrafts(ids, status) {
  for (const id of ids) holds.set(String(id), status);
  changed();
}

export function releaseDrafts(ids) {
  let any = false;
  for (const id of ids) any = holds.delete(String(id)) || any;
  if (any) changed();
}

/** What a held card is waiting on, or "" when it is free. */
export const draftHold = (id) => holds.get(String(id)) || "";

/** The run of publishes in progress ({ done, total }), or null. */
export const publishRunState = () => run;

export function setPublishRun(next) {
  run = next;
  changed();
}

/* ── A publish nobody answered ─────────────────────────────────────────── */

/* Drafts whose last publish got no answer, and that the store has not shown
   live since. Kept here with the holds for the same reason: the check after
   a lost answer runs for minutes, and its verdict ("eBay never confirmed
   it — look before publishing again") must still be on the card when the
   seller comes back to the grid. */
const unanswered = new Set();

export function markUnanswered(id, yes) {
  const key = String(id);
  if (yes === unanswered.has(key)) return;
  if (yes) unanswered.add(key);
  else unanswered.delete(key);
  changed();
}

/** Did this draft's last publish go unanswered? */
export const draftUnanswered = (id) => unanswered.has(String(id));

/** Tests only: start from nothing. */
export function resetDraftWork() {
  inFlight.clear();
  failures.clear();
  newest.clear();
  holds.clear();
  unanswered.clear();
  run = null;
  changed();
}
