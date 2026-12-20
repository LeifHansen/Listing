/* This trip's scans: what Shop Mode remembers between screens and across a
 * reload.
 *
 * The screen remounts on every tab change (App.jsx keys <main> by view), and
 * it used to hold its one result in component state, so a seller who checked
 * Home between two shelves came back to "Nothing scanned yet" and had to scan
 * the item again: another upload on a shop's signal, another AI charge. A
 * reload, or the phone reclaiming a backgrounded webview while the camera
 * was up, did the same. This module is where a scan lives instead.
 *
 * Two layers, deliberately different:
 *
 *   In memory (module state): everything, including the scan running right
 *   now, the photo it is working on (a File, kept until an answer lands so
 *   a failure never means "take it again"), and the full listing each
 *   identify returned. A tab switch keeps all of it.
 *
 *   On the device (localStorage, decision D9): the TRIP, and only the trip:
 *   for each scan the text the result card shows (what it is, its condition,
 *   the trimmed price answer, what the seller typed in "You paid", whether
 *   it was saved) and a thumbnail of about a hundred pixels. No photo, no
 *   listing record, no description: the server holds those under the scan's
 *   id, and the screen asks for the record again before it saves one.
 *   Written synchronously on every change, so a webview killed in the
 *   background loses nothing the seller saw.
 *
 * Bounded three ways: ten scans, a day old at most (a trip is one outing;
 * yesterday's scans are in Finds if they mattered), and a size cap that
 * drops thumbnails, oldest first, before it drops a scan. A browser that
 * refuses the write keeps the trip for this session only; storage that
 * throws (Safari with site data blocked, a WKWebView without storage) is
 * never an error here.
 *
 * Account-scoped, by the rule D4 set for unsent edits: the key carries the
 * account id; a session expiry and the same seller signing back in finds the
 * trip where it was; a DIFFERENT account signing in on this device purges
 * every other account's trip. Scans made signed out (an anonymous trip) join
 * the account that signs in next, which is the ordinary "sign in to save
 * this find" path. Signing out shows the signed-out trip, not the last
 * seller's. */
import { useSyncExternalStore } from "react";

export const TRIP_PREFIX = "thryft-shop-trip:";
const ANON = "anon";
export const TRIP_LIMIT = 10;
export const TRIP_TTL_MS = 24 * 60 * 60 * 1000;
// The whole stored record, thumbnails included: well inside the 5MB a
// browser gives an origin, which the rest of the app shares.
export const TRIP_MAX_CHARS = 160000;
export const THUMB_PX = 112;
const THUMB_MAX_CHARS = 16000;

const EMPTY = Object.freeze({
  account: null, entries: [], current: null, shelf: null, live: null, notes: {},
});

let state = EMPTY;
let accountKey;                 // undefined until Shop Mode says whose trip it is
let attemptSeq = 0;
const listeners = new Set();
const listings = new Map();     // id -> the listing as the server last gave it
const controllers = new Map();  // attempt -> AbortController

const keyFor = (account) => `${TRIP_PREFIX}${account}`;

function emit() {
  for (const fn of [...listeners]) {
    try { fn(); } catch (e) { /* one listener's failure is not the others' */ }
  }
}

function set(next) {
  state = next;
  emit();
}

// ---------------------------------------------------------------- storage

function fresh(entry, now = Date.now()) {
  return entry && typeof entry === "object" && typeof entry.id === "string"
    && entry.id && Number.isFinite(entry.at) && now - entry.at < TRIP_TTL_MS
    && entry.at <= now + 60000;
}

function prune(entries) {
  const seen = new Set();
  const out = [];
  for (const e of [...entries].sort((a, b) => (b?.at || 0) - (a?.at || 0))) {
    if (!fresh(e) || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out.slice(0, TRIP_LIMIT);
}

const STATES = new Set(["pending", "done", "saved", "listing"]);
const text = (v, max = 300) => (typeof v === "string" ? v.slice(0, max) : "");

/* A stored scan, read back with only the fields this module writes and each
 * of the type it was written as: whatever else is in the record (an older
 * version's, or anything another script put there) does not reach the
 * screen. */
function clean(e) {
  if (!e || typeof e !== "object") return null;
  const paid = Number(e.paid);
  return {
    id: text(e.id, 120),
    at: Number(e.at),
    state: STATES.has(e.state) ? e.state : "done",
    stage: text(e.stage, 20),
    title: text(e.title),
    brand: text(e.brand, 120),
    condition: text(e.condition, 60),
    category_id: text(e.category_id, 40),
    currency: /^[A-Z]{3}$/.test(e.currency || "") ? e.currency : "USD",
    confidence: text(e.confidence, 20),
    priced: ["checked", "failed", "skipped"].includes(e.priced) ? e.priced : "checked",
    price: e.price && typeof e.price === "object" ? e.price : null,
    paid: e.paid == null || e.paid === "" || !Number.isFinite(paid) ? null : paid,
    thumb: typeof e.thumb === "string" && e.thumb.startsWith("data:image/")
      && e.thumb.length <= THUMB_MAX_CHARS ? e.thumb : null,
    image: text(e.image, 200) || null,
  };
}

function read(account) {
  let raw;
  try {
    raw = localStorage.getItem(keyFor(account));
  } catch (e) {
    return null;
  }
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    if (!rec || typeof rec !== "object" || !Array.isArray(rec.entries)) return null;
    const entries = prune(rec.entries.map(clean).filter(Boolean));
    const ids = new Set(entries.map((e) => e.id));
    const shelf = rec.shelf && Number.isFinite(rec.shelf.at)
      && Date.now() - rec.shelf.at < TRIP_TTL_MS && Array.isArray(rec.shelf.items)
      ? {
        at: rec.shelf.at,
        items: rec.shelf.items.slice(0, 20).filter((i) => i && typeof i === "object")
          .map((i) => ({ name: text(i.name, 200), confidence: text(i.confidence, 20),
                         reason: text(i.reason), location: text(i.location, 200) })),
      } : null;
    return {
      entries,
      current: ids.has(rec.current) ? rec.current : null,
      shelf,
    };
  } catch (e) {
    return null;   // a record this version cannot read is no record
  }
}

function remove(account) {
  try { localStorage.removeItem(keyFor(account)); } catch (e) { /* nothing to do */ }
}

function storedKeys() {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(TRIP_PREFIX)) out.push(k);
    }
  } catch (e) { /* storage refused: nothing to list */ }
  return out;
}

function encode(record) {
  return JSON.stringify(record);
}

/* The record as it will be stored: inside the size cap, which costs the
 * oldest thumbnails first. A scan without its picture still says what it
 * was and what it is worth; a dropped scan says nothing. */
function fit(record) {
  let text = encode(record);
  if (text.length <= TRIP_MAX_CHARS) return text;
  const entries = record.entries.map((e) => ({ ...e }));
  for (let i = entries.length - 1; i >= 0 && text.length > TRIP_MAX_CHARS; i--) {
    if (entries[i].thumb) {
      entries[i].thumb = null;
      text = encode({ ...record, entries });
    }
  }
  while (text.length > TRIP_MAX_CHARS && entries.length > 1) {
    entries.pop();
    text = encode({ ...record, entries });
  }
  return text;
}

function persist() {
  if (accountKey === undefined) return;
  const record = {
    v: 1, current: state.current, shelf: state.shelf,
    entries: state.entries,
  };
  if (!record.entries.length && !record.shelf) {
    remove(accountKey);
    return;
  }
  const key = keyFor(accountKey);
  try {
    localStorage.setItem(key, fit(record));
    return;
  } catch (e) { /* most likely full: try again without pictures */ }
  try {
    localStorage.setItem(key, fit({
      ...record, entries: record.entries.map((x) => ({ ...x, thumb: null })),
    }));
  } catch (e) { /* refused outright: the trip lasts this session only */ }
}

// ---------------------------------------------------------------- reading

export function subscribeScanSession(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getScanSession() {
  return state;
}

/** The trip and the scan in progress, as a React hook. */
export function useScanSession() {
  return useSyncExternalStore(subscribeScanSession, getScanSession, getScanSession);
}

export function entryFor(id) {
  return state.entries.find((e) => e.id === id) || null;
}

// ---------------------------------------------------------------- account

function merge(first, second) {
  return prune([...first, ...second]);
}

/** Whose trip this is: the signed-in account's id, or null when signed out.
 *  Call it before anything else, and again whenever the account changes. */
export function setTripAccount(id) {
  const next = id == null || id === "" ? ANON : String(id);
  if (next === accountKey) return;
  const prev = accountKey;
  accountKey = next;
  const mine = read(next) || { entries: [], current: null, shelf: null };
  let { entries, current, shelf } = mine;
  let live = null;

  if (next !== ANON) {
    // Scans made signed out join the account that signs in: that is the
    // "sign in to save this find" path, and the scan that asked for the
    // sign-in carries on into the account it was waiting for.
    const anon = prev === ANON ? state : (read(ANON) || EMPTY);
    if (anon.entries.length || anon.shelf) {
      entries = merge(anon.entries, entries);
      current = anon.current ?? current;
      shelf = anon.shelf ?? shelf;
    }
    if (prev === ANON) live = state.live;
    remove(ANON);
    // A different seller on this device: every other account's trip goes.
    for (const k of storedKeys()) {
      if (k !== keyFor(next)) {
        try { localStorage.removeItem(k); } catch (e) { /* nothing to do */ }
      }
    }
  }
  if (!live) {
    dropLive(state.live);
    listings.clear();
  }
  set({ ...EMPTY, account: next, entries, current, shelf, live, notes: {} });
  persist();
}

// ---------------------------------------------------------------- the scan in progress

function dropLive(live) {
  if (!live) return;
  controllers.get(live.attempt)?.abort();
  controllers.delete(live.attempt);
  if (live.preview) {
    try { URL.revokeObjectURL(live.preview); } catch (e) { /* not ours to keep */ }
  }
}

/**
 * Begin a scan: `{ kind: "item" | "shelf", file, preview, stage, ... }`.
 * Replaces any scan that was showing (its photo is let go). Returns the
 * attempt number every later write must carry, and the AbortController that
 * Stop pulls.
 */
export function startAttempt(live) {
  const attempt = ++attemptSeq;
  const prev = state.live;
  if (prev && prev.preview && prev.preview === live.preview) {
    // The same photo again: stop its old run, keep the picture.
    controllers.get(prev.attempt)?.abort();
    controllers.delete(prev.attempt);
  } else {
    dropLive(prev);
  }
  const controller = new AbortController();
  controllers.set(attempt, controller);
  set({ ...state, live: { ...live, attempt } });
  return { attempt, signal: controller.signal };
}

/** Whether `attempt` is still the scan on screen. A scan the seller replaced,
 *  stopped and discarded, or that belonged to an account that signed out,
 *  must not write its answer over someone else's. */
export function isCurrentAttempt(attempt) {
  return state.live?.attempt === attempt;
}

export function patchAttempt(attempt, patch) {
  if (!isCurrentAttempt(attempt)) return false;
  set({ ...state, live: { ...state.live, ...patch } });
  return true;
}

/** Pull Stop on the scan in progress. */
export function stopAttempt() {
  const live = state.live;
  if (!live) return;
  controllers.get(live.attempt)?.abort();
}

/** Restart the scan on screen from where it stopped: same photo, new
 *  attempt number, new AbortController. */
export function restartAttempt(patch = {}) {
  const live = state.live;
  if (!live) return null;
  controllers.get(live.attempt)?.abort();
  controllers.delete(live.attempt);
  const attempt = ++attemptSeq;
  const controller = new AbortController();
  controllers.set(attempt, controller);
  set({ ...state, live: { ...live, ...patch, failure: null, attempt } });
  return { attempt, signal: controller.signal };
}

/** The scan is over (an answer landed, or the seller let it go). */
export function endAttempt(attempt) {
  if (attempt != null && !isCurrentAttempt(attempt)) return;
  const live = state.live;
  if (!live) return;
  dropLive(live);
  set({ ...state, live: null });
}

// ---------------------------------------------------------------- the trip

/** Add or update a scan in the trip; newest first. */
export function putEntry(entry, { show = false } = {}) {
  const at = Number.isFinite(entry.at) ? entry.at : Date.now();
  const prev = entryFor(entry.id);
  const next = { ...(prev || {}), ...entry, at: prev?.at ?? at };
  const entries = prune([next, ...state.entries.filter((e) => e.id !== entry.id)]);
  set({ ...state, entries, current: show ? entry.id : state.current });
  persist();
}

export function patchEntry(id, patch) {
  if (!entryFor(id)) return;
  set({ ...state, entries: state.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)) });
  persist();
}

export function removeEntry(id) {
  listings.delete(id);
  const notes = { ...state.notes };
  delete notes[id];
  set({
    ...state, notes,
    entries: state.entries.filter((e) => e.id !== id),
    current: state.current === id ? null : state.current,
  });
  persist();
}

/** Which scan the result card shows (null: none). */
export function showEntry(id) {
  if (id != null && !entryFor(id)) return;
  set({ ...state, current: id });
  persist();
}

/** The last shelf scan, kept like a scan: `{ at, items }` or null. */
export function setShelf(shelf) {
  set({ ...state, shelf: shelf ? { at: Date.now(), ...shelf } : null });
  persist();
}

/** What the screen is doing with a scan right now (saving, checking) and
 *  why that failed: memory only, never stored. */
export function setNote(id, note) {
  const notes = { ...state.notes };
  if (note) notes[id] = note;
  else delete notes[id];
  set({ ...state, notes });
}

export function rememberListing(id, listing) {
  if (id && listing) listings.set(id, listing);
}

export function listingFor(id) {
  return listings.get(id) || null;
}

// ---------------------------------------------------------------- thumbnails

/** A small square JPEG of the photo, as a data URL, for the trip list: or
 *  null when this browser cannot make one (an undecodable HEIC, no canvas).
 *  Never throws, and never returns more than the trip can afford to store. */
export async function thumbnailOf(blob, size = THUMB_PX) {
  try {
    if (!blob || typeof createImageBitmap !== "function") return null;
    const bitmap = await createImageBitmap(blob);
    const side = Math.min(bitmap.width, bitmap.height);
    if (!side) {
      bitmap.close?.();
      return null;
    }
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close?.();
      return null;
    }
    // JPEG has no transparency: a cut-out drawn straight onto the canvas
    // would come out on black.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2,
                  side, side, 0, 0, size, size);
    bitmap.close?.();
    const url = canvas.toDataURL("image/jpeg", 0.72);
    return typeof url === "string" && url.startsWith("data:image/")
      && url.length <= THUMB_MAX_CHARS ? url : null;
  } catch (e) {
    return null;
  }
}

/** Test seam: forget everything held in memory, as a reload would. The
 *  stored trip stays unless `storage` is false. */
export function resetScanSessionForTests({ storage = true } = {}) {
  dropLive(state.live);
  for (const c of controllers.values()) c.abort();
  controllers.clear();
  listings.clear();
  listeners.clear();
  state = EMPTY;
  accountKey = undefined;
  if (!storage) {
    for (const k of storedKeys()) {
      try { localStorage.removeItem(k); } catch (e) { /* nothing to do */ }
    }
  }
}
