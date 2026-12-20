/* What the seller typed that the server has not acknowledged yet, written
 * down on this device.
 *
 * Autosave sends an edit a moment after the seller stops typing, and until
 * the server answers, that edit exists in one place: the editor's memory. A
 * phone takes the app off the screen whenever it likes and may kill it
 * there without another word; a reload, a crash or a connection that drops
 * on a train did the same. So every edit is also written here, the moment
 * it is made, and taken out again only once the server has said it holds
 * it. Whatever is here when the app comes back is what the seller typed
 * and never saw arrive, and the editor (and lib/editReplay, for a listing
 * that is not open) sends it then.
 *
 * Synchronous localStorage, by decision: the moment the app leaves the
 * screen is the last moment anything is sure to run, and only a synchronous
 * write is sure to have happened by the time that moment is over. A write
 * that the browser refuses (private mode, a full disk, a webview with
 * storage switched off) returns false and is kept in memory instead, so the
 * editor can say the truth -- this edit is on this screen only -- rather
 * than "changes retained".
 *
 * One entry per account and listing:
 *
 *   { v: 1, account, listing, at, title, live,
 *     base: { field: value the server held when the edit was made },
 *     mine: { field: value the seller typed } }
 *
 * Both maps hold the autosaved fields only (lib/fieldDiff.AUTOSAVE_FIELDS),
 * in the shape the server stores them. Never photos, videos, tokens or
 * anything the server owns: what is kept on the device is listing text and
 * numbers, under the account that typed them, and nothing else. `base` is
 * what makes replaying safe: an edit is laid back over a listing only where
 * the server still holds what it held when the edit was made, and anything
 * else is a conflict for the seller to settle, never a silent overwrite.
 *
 * Whose it is:
 *   - entries are keyed by account; a seller signed out is "guest";
 *   - adoptSession(id) when an account signs in: every other account's
 *     entries go (a different person may be holding the device);
 *   - clearJournalFor(id) on an explicit sign-out: that account's entries
 *     go, and nothing more is written for it until it signs in again (an
 *     editor closing because of the sign-out would otherwise write its last
 *     edit straight back);
 *   - a session that merely expired keeps them, so signing back in as the
 *     same seller finds them;
 *   - anything older than 30 days is dropped. */

import { AUTOSAVE_FIELDS } from "./fieldDiff";

const PREFIX = "thryft-edits:";
export const GUEST = "guest";
export const JOURNAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// One listing's unsent text, at most. A description is a few kilobytes; a
// record past this is not something a seller typed, and a journal that let
// one entry take the whole quota would refuse everyone else's.
export const MAX_ENTRY_CHARS = 64 * 1024;
// Unsent edits to this many listings at once, per account, at most.
export const MAX_ENTRIES_PER_ACCOUNT = 100;

const FIELDS = new Set(AUTOSAVE_FIELDS);

// Entries the browser refused to store, for the rest of this page's life.
const memory = new Map();
// Accounts signed out on purpose in this page: see clearJournalFor.
const retired = new Set();
// Keys whose last write did not reach storage, and who wants to know. The
// editor reads this while it renders ("is what I am showing kept on the
// device?"), so it is a value to subscribe to rather than a promise.
const refusedKeys = new Set();
const watchers = new Set();

const keyOf = (account, listing) =>
  `${PREFIX}${encodeURIComponent(account)}:${encodeURIComponent(listing)}`;

function noteWrite(key, stored) {
  const wasRefused = refusedKeys.has(key);
  if (stored) refusedKeys.delete(key);
  else refusedKeys.add(key);
  if (wasRefused === stored) {
    for (const fn of [...watchers]) {
      try { fn(); } catch (e) { /* one watcher's failure is not the others' */ }
    }
  }
}

/** fn() whenever whether a listing's edit is kept on the device changes. */
export function onJournalChange(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

/** False when the last write of this listing's unsent edit did not reach
 *  storage: the edit is on the screen and nowhere else. */
export function journalHolds(account, listing) {
  if (!account || !listing) return true;
  return !refusedKeys.has(keyOf(account, listing));
}

function parseKey(key) {
  if (!key || !key.startsWith(PREFIX)) return null;
  const [account, listing] = key.slice(PREFIX.length).split(":");
  if (account === undefined || listing === undefined) return null;
  try {
    return { account: decodeURIComponent(account), listing: decodeURIComponent(listing) };
  } catch (e) {
    return null;
  }
}

// Every journal key in storage. Read up front: removing while iterating
// localStorage by index skips keys.
function storedKeys() {
  const keys = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
  } catch (e) { /* storage refused: nothing stored to list */ }
  return keys;
}

function drop(key) {
  memory.delete(key);
  try { localStorage.removeItem(key); } catch (e) { /* nothing to remove */ }
  noteWrite(key, true);
}

// Only the autosaved fields, and only as plain data.
function onlyFields(map) {
  const out = {};
  for (const [f, v] of Object.entries(map || {})) {
    if (FIELDS.has(f) && v !== undefined) out[f] = v;
  }
  return out;
}

function valid(entry) {
  return !!entry && entry.v === 1 && typeof entry.at === "number"
    && entry.mine && typeof entry.mine === "object"
    && entry.base && typeof entry.base === "object";
}

const expired = (entry, now) => now - entry.at > JOURNAL_TTL_MS;

function readStored(key) {
  let raw;
  try { raw = localStorage.getItem(key); } catch (e) { return null; }
  if (raw == null) return null;
  try {
    const entry = JSON.parse(raw);
    if (valid(entry)) return entry;
  } catch (e) { /* torn or foreign: not ours to trust */ }
  drop(key);
  return null;
}

// The newer of what is stored and what is held in memory for one key.
function read(key, now = Date.now()) {
  const held = memory.get(key);
  const stored = readStored(key);
  const entry = held && (!stored || held.at >= stored.at) ? held : stored;
  if (!entry) return null;
  if (expired(entry, now)) {
    drop(key);
    return null;
  }
  return entry;
}

/** Can anything be written down on this device right now? */
export function journalWorks() {
  const probe = `${PREFIX}probe`;
  try {
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Write down one listing's unsent edit, replacing what was there. True when
 * it is in storage, false when it is held in memory only (or refused). An
 * empty `mine` removes the entry: nothing is unsent.
 */
export function putEdit(account, listing, { base, mine, title = "", live = false } = {}) {
  if (!account || !listing) return false;
  const key = keyOf(account, listing);
  const kept = onlyFields(mine);
  if (!Object.keys(kept).length) {
    drop(key);
    return true;
  }
  const entry = {
    v: 1, account: String(account), listing: String(listing), at: Date.now(),
    title: String(title || "").slice(0, 200), live: !!live,
    base: onlyFields(base), mine: kept,
  };
  if (retired.has(entry.account)) {
    noteWrite(key, false);
    return false;
  }
  let json;
  try { json = JSON.stringify(entry); } catch (e) {
    noteWrite(key, false);
    return false;
  }
  const tooMany = () => {
    let n = 0;
    let mineAlready = false;
    for (const k of storedKeys()) {
      const parsed = parseKey(k);
      if (parsed?.account !== entry.account) continue;
      n += 1;
      if (k === key) mineAlready = true;
    }
    return !mineAlready && n >= MAX_ENTRIES_PER_ACCOUNT;
  };
  if (json.length > MAX_ENTRY_CHARS || tooMany()) {
    // Not written: and an older copy in storage would be restored over the
    // newer text on screen after a reload, so it goes too.
    try { localStorage.removeItem(key); } catch (e) { /* nothing stored */ }
    memory.set(key, entry);
    noteWrite(key, false);
    return false;
  }
  try {
    localStorage.setItem(key, json);
    memory.delete(key);
    noteWrite(key, true);
    return true;
  } catch (e) {
    memory.set(key, entry);
    noteWrite(key, false);
    return false;
  }
}

/** One listing's unsent edit for this account, or null. */
export function getEdit(account, listing) {
  if (!account || !listing) return null;
  return read(keyOf(account, listing));
}

/** The server has it (or the seller threw it away): forget it. */
export function removeEdit(account, listing) {
  if (!account || !listing) return;
  drop(keyOf(account, listing));
}

// A note on an entry that is not an edit: its time and contents stay as
// they are. The next putEdit (a new edit) writes the entry afresh, notes
// and all.
function mark(account, listing, note) {
  if (!account || !listing) return;
  const key = keyOf(account, listing);
  const entry = read(key);
  if (!entry) return;
  const next = { ...entry, ...note };
  try {
    localStorage.setItem(key, JSON.stringify(next));
    memory.delete(key);
    noteWrite(key, true);
  } catch (e) {
    memory.set(key, next);
    noteWrite(key, false);
  }
}

/** Mark an entry whose listing no longer exists, so it is shown to the
 *  seller rather than dropped without a word. */
export function markGone(account, listing) {
  mark(account, listing, { gone: true });
}

/** Remember that the seller has been told about this entry as it stands
 *  (lib/editReplay: "changed somewhere else", "couldn't be saved"), so the
 *  next time the app comes back does not tell them again. A new edit to
 *  the listing clears it. */
export function markTold(account, listing, kind) {
  mark(account, listing, { told: String(kind || "") });
}

/** Every unsent edit this account has on this device, newest first. */
export function pendingFor(account) {
  if (!account) return [];
  const now = Date.now();
  const keys = new Set(storedKeys());
  for (const k of memory.keys()) keys.add(k);
  const out = [];
  for (const k of keys) {
    const parsed = parseKey(k);
    if (!parsed || parsed.account !== String(account)) continue;
    const entry = read(k, now);
    if (entry) out.push(entry);
  }
  return out.sort((a, b) => b.at - a.at);
}

/** An explicit sign-out: this account's unsent edits leave the device, and
 *  nothing more is written for it until it signs in again (adoptSession or
 *  resumeAccount). Also what account deletion calls. */
export function clearJournalFor(account) {
  if (!account) return;
  const id = String(account);
  retired.add(id);
  const keys = new Set(storedKeys());
  for (const k of memory.keys()) keys.add(k);
  for (const k of keys) {
    if (parseKey(k)?.account === id) drop(k);
  }
}

/** Writing for this account is allowed again (it has signed in). */
export function resumeAccount(account) {
  if (account) retired.delete(String(account));
}

/** An account has signed in (or the app booted signed in as it). Every other
 *  account's unsent edits leave the device -- a different person may be
 *  holding it -- and anything past 30 days goes with them. Returns how many
 *  entries were removed. */
export function adoptSession(account) {
  const id = account ? String(account) : null;
  if (id) retired.delete(id);
  const now = Date.now();
  const keys = new Set(storedKeys());
  for (const k of memory.keys()) keys.add(k);
  let removed = 0;
  for (const k of keys) {
    const parsed = parseKey(k);
    if (!parsed) continue;
    if (id && parsed.account !== id) {
      drop(k);
      removed += 1;
    } else if (!read(k, now)) {
      removed += 1;
    }
  }
  return removed;
}

/** Drop everything past 30 days, whoever it belongs to. */
export function purgeExpired(now = Date.now()) {
  const keys = new Set(storedKeys());
  for (const k of memory.keys()) keys.add(k);
  for (const k of keys) read(k, now);
}

/** Everything, every account. Account deletion on a shared device, and
 *  each test's clean slate. */
export function clearAll() {
  for (const k of storedKeys()) drop(k);
  for (const k of [...memory.keys()]) drop(k);
  for (const k of [...refusedKeys]) noteWrite(k, true);
  retired.clear();
}
