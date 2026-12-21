/* Sending what the device kept, once the app is back (audit section 5.7b).
 *
 * lib/editJournal holds every edit the server has not acknowledged. The
 * editor lays a listing's entry back into the form when that listing opens
 * (useListingForm, "back in the form"); this is for every other listing --
 * the one the seller was editing when the phone killed the app, and has not
 * opened since. The store calls replayPendingEdits after boot has said who
 * is signed in, when the connection comes back, and when the app returns to
 * the screen.
 *
 * The rule is the editor's: an edit goes out only where the server still
 * holds what it held when the edit was made (the entry's `base`). For each
 * field, with s the server's value now, b the base and m what was typed:
 *
 *   s is m     already there: nothing to send, and the field is forgotten;
 *   s is b     sent, with `_base` = b, and forgotten once acknowledged;
 *   otherwise  changed on both sides: kept on the device, never sent, for
 *              the seller to settle when the listing is opened.
 *
 * A listing that is live (or sold) is never written here: what was typed
 * for it waits for the editor, which offers it back for Update Live
 * Listing. A listing that no longer exists is not dropped without a word:
 * its entry is marked and the seller told, once -- but only once the server
 * has said the same account is still signed in. It answers 404 alike for a
 * listing that is gone, for another account's, and for every listing once
 * the session has expired or been signed out from another device
 * (main.py _owned_listing will not say which), and none of those but the
 * first is a reason to tell the seller their listing has gone.
 *
 * Whose run it is: the journal entry is read again after every request.
 * A sign-out (clearJournalFor) or another account signing in on this
 * device (adoptSession) takes the entry away while a request is out, and
 * from then on the run neither writes it back nor tells whoever holds the
 * device now anything about a listing that may not be theirs.
 *
 * One run at a time, one listing at a time. A request that gets no answer
 * at all ends the run (the next would fail the same way) with everything
 * kept; there is no timer here -- the next call is the retry, and the
 * store makes one whenever the connection or the app comes back. */

import { api } from "./api";
import {
  GUEST, getEdit, markGone, markTold, pendingFor, putEdit, removeEdit,
} from "./editJournal";
import { same } from "./fieldDiff";

// Stages the server will not let an editor field be written in; it answers
// 409. Edits for them wait for the editor (Update Live Listing).
const LIVE_STAGES = new Set(["published", "live", "sold"]);

// The autosave PATCH's budget: one listing's few fields, not a publish.
export const REPLAY_TIMEOUT_MS = 15000;

const nothing = () => ({ sent: 0, conflicts: 0, live: 0, gone: 0, waiting: 0 });

/** What the server holds for a listing: { status, listing }, { gone }, or
 *  { error } (with error.status absent when no answer came at all). */
async function read(id) {
  try {
    const rec = await api(`/api/listings/${encodeURIComponent(id)}`,
      { timeoutMs: REPLAY_TIMEOUT_MS });
    return { status: rec?.status, listing: rec?.listing || null };
  } catch (e) {
    if (e?.status === 403 || e?.status === 404) return { gone: true };
    return { error: e };
  }
}

/** Is the account this entry belongs to the one the server sees signed in?
 *  Asked before a 404 is taken to mean the listing has gone (see the top
 *  of this file). False when it cannot tell, too: an unconfirmed "gone" is
 *  kept for the next run rather than said. */
async function stillSignedIn(account) {
  try {
    const res = await api("/api/auth/me", { timeoutMs: REPLAY_TIMEOUT_MS });
    const id = res?.user?.id;
    return id == null ? account === GUEST : String(id) === account;
  } catch (e) {
    return false;
  }
}

/** Forget, in the journal as it is NOW, the fields the server holds as
 *  typed. A value typed over since this run read the entry (an editor
 *  opened meanwhile) is newer than what was sent, and stays. */
function forget(account, id, values) {
  const entry = getEdit(account, id);
  if (!entry) return null;
  const mine = { ...entry.mine };
  const base = { ...entry.base };
  for (const [f, v] of Object.entries(values)) {
    if (f in mine && same(f, mine[f], v)) {
      delete mine[f];
      delete base[f];
    }
  }
  putEdit(account, id, { base, mine, title: entry.title, live: entry.live });
  return getEdit(account, id);
}

// Conflicts and refusals are told once for the entry as it stands: the app
// comes back to the screen many times a day, and the seller who has been
// told a listing needs them is not helped by hearing it on every return. A
// new edit to the listing clears the mark (lib/editJournal.markTold).
function tellOnce(account, id, event, tell) {
  const entry = getEdit(account, id);
  if (!entry || entry.told === event.kind) return;
  tell(event);
  markTold(account, id, event.kind);
}

async function replayOne(account, id, isOpen, tell) {
  // The entry as the journal holds it NOW, every time it is needed: an
  // editor may have saved, discarded or added to it since the run began,
  // and a sign-out or another account signing in takes it away (see the
  // top of this file). Gone from the journal means not this run's to send,
  // to write back or to tell anyone about.
  const now = () => getEdit(account, id);
  const first = now();
  if (!first) return "skipped";
  if (first.gone) return "gone";
  const title = first.title || "";
  const discard = () => removeEdit(account, id);
  const lost = async () => {
    if (!(await stillSignedIn(account))) return "stop";
    if (!now()) return "skipped";
    markGone(account, id);
    tell({ kind: "gone", listing: id, title, discard });
    return "gone";
  };
  const wentLive = (entry) => {
    if (!entry.live) {
      putEdit(account, id, { base: entry.base, mine: entry.mine, title, live: true });
      tell({ kind: "live", listing: id, title, discard });
    }
    return "live";
  };

  const rec = await read(id);
  if (rec.error && (rec.error.status == null || rec.error.status === 401)) return "stop";
  const entry = now();
  if (!entry) return "skipped";
  if (rec.gone) return lost();
  if (rec.error || !rec.listing) return "waiting";
  if (LIVE_STAGES.has(rec.status)) return wentLive(entry);
  // Opened in an editor while the read was out: that editor has laid the
  // entry back and sends it itself, and two writers would race.
  if (isOpen(id)) return "skipped";

  const server = rec.listing;
  const already = {};
  const send = {};
  const base = {};
  const held = [];
  for (const [f, m] of Object.entries(entry.mine)) {
    if (same(f, server[f], m)) already[f] = m;
    else if (f in entry.base && same(f, server[f], entry.base[f])) {
      send[f] = m;
      base[f] = entry.base[f];
    } else held.push(f);
  }
  if (Object.keys(already).length) forget(account, id, already);

  let taken = [];
  if (Object.keys(send).length) {
    let res;
    try {
      res = await api(`/api/listings/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...send, _base: base }),
        timeoutMs: REPLAY_TIMEOUT_MS,
      });
    } catch (e) {
      if (e?.status == null || e.status === 401) return "stop";
      if (!now()) return "skipped";
      if (e.status === 403 || e.status === 404) return lost();
      if (e.status === 409) {
        // Gone live since the read, or a server that checks `_base` saying
        // a field moved: either way nothing was written, and the editor
        // settles it when the listing is opened.
        const again = await read(id);
        if (again.error && (again.error.status == null || again.error.status === 401)) return "stop";
        const still = now();
        if (!still) return "skipped";
        if (again.gone) return lost();
        // Which of the two it was is not known without the listing: kept,
        // and nothing said that may not be true.
        if (!again.listing) return "waiting";
        if (LIVE_STAGES.has(again.status)) return wentLive(still);
        tellOnce(account, id,
          { kind: "conflict", listing: id, title, fields: [...held, ...Object.keys(send)], sent: [] },
          tell);
        return "conflicts";
      }
      // Refused (400, 413, 422) or failing (5xx): kept, as typed, for the
      // editor to show with the server's reason.
      if (e.status < 500 && e.status !== 429) {
        tellOnce(account, id, { kind: "failed", listing: id, title, reason: e.message }, tell);
      }
      return "waiting";
    }
    // Signed out, or the device taken over, while the save was out: what
    // landed is the server's now, and nobody here is told about it.
    if (!now()) return "skipped";
    // A server that checks `_base` answers 2xx with the fields it did NOT
    // write; everything else it took.
    const refused = new Set((Array.isArray(res?.conflicts) ? res.conflicts : [])
      .map((c) => c?.field).filter(Boolean));
    const applied = {};
    for (const [f, v] of Object.entries(send)) {
      if (refused.has(f)) held.push(f);
      else applied[f] = v;
    }
    forget(account, id, applied);
    taken = Object.keys(applied);
  }

  if (held.length) {
    tellOnce(account, id, { kind: "conflict", listing: id, title, fields: held, sent: taken }, tell);
    return "conflicts";
  }
  if (taken.length) tell({ kind: "sent", listing: id, title, fields: taken });
  return "sent";
}

async function run({ account, isOpen, tell }) {
  const counts = nothing();
  for (const { listing } of pendingFor(account)) {
    if (isOpen(listing)) continue;
    let outcome;
    try {
      outcome = await replayOne(account, listing, isOpen, tell);
    } catch (e) {
      outcome = "waiting";
    }
    if (outcome === "stop") {
      counts.waiting += 1;
      break;
    }
    // "skipped": no longer this run's (see replayOne), so in no count.
    if (outcome in counts) counts[outcome] += 1;
  }
  return counts;
}

let current = null;
let queued = null;
// What the run after the current one is for: the latest call's. A call
// made for an account that has since signed out is not the one to keep --
// the seller who signed in after it would wait for the next return of the
// app before their own edits went.
let nextArgs = null;

/**
 * Send this account's kept edits to the listings no editor has open.
 *
 *   account (or uid)  the signed-in account, as lib/editJournal keys it
 *   isOpen(id)        true for the listing an editor has open now; that
 *                     editor lays its own entry back and sends it
 *   tell(event)       what the seller should hear, once for each entry as
 *                     it stands (a new edit to the listing can be told):
 *                       { kind: "sent", listing, title, fields }
 *                       { kind: "conflict", listing, title, fields, sent }
 *                       { kind: "live", listing, title, discard }
 *                       { kind: "gone", listing, title, discard }
 *                       { kind: "failed", listing, title, reason }
 *                     replayMessage(event) words it.
 *
 * Resolves { sent, conflicts, live, gone, waiting }: listings in each state
 * at the end of the run. A call made while a run is under way gets one
 * more run after it, shared by every call made meanwhile and made with the
 * last of their arguments -- the connection that came back during a run is
 * not missed, and neither is the account that signed in during it.
 */
export function replayPendingEdits(opts = {}) {
  const account = opts.account ?? opts.uid;
  if (account == null || account === "") return Promise.resolve(nothing());
  const args = {
    account: String(account),
    isOpen: typeof opts.isOpen === "function" ? opts.isOpen : () => false,
    tell: typeof opts.tell === "function" ? opts.tell : () => {},
  };
  if (!current) {
    current = run(args).finally(() => { current = null; });
    return current;
  }
  nextArgs = args;
  if (!queued) {
    queued = current.catch(() => {}).then(() => {
      queued = null;
      const next = nextArgs;
      nextArgs = null;
      return replayPendingEdits(next);
    });
  }
  return queued;
}

const named = (title) => (title ? `“${title}”` : "a listing");
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** One sentence for the seller about what a replay did. */
export function replayMessage(event) {
  const name = named(event?.title);
  switch (event?.kind) {
    case "sent":
      return `Changes to ${name} that hadn't reached the server are saved now.`;
    case "conflict":
      return `${capital(name)} was also changed somewhere else while your changes waited `
        + "on this device. Open it to choose which to keep.";
    case "live":
      return `${capital(name)} is live, so the changes kept on this device for it weren't `
        + "sent. Open it to put them back and update the listing.";
    case "gone":
      return `${capital(name)} isn't on the server any more, so the changes kept on this `
        + "device for it can't be saved.";
    case "failed":
      return `Changes to ${name} couldn't be saved. ${event.reason || ""}`.trim();
    default:
      return "";
  }
}
