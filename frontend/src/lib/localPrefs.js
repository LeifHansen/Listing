/**
 * Browser-stored preferences, under the app's current name.
 *
 * The keys were minted as `quickflip-*` and the product is Thryft Shop, so
 * the audit asks for the rename. What it also asks for, and what makes this a
 * module rather than a find-and-replace, is that the rename must not throw a
 * seller's settings away: renaming the key alone silently resets their theme,
 * their list/grid choice and their publish
 * targets on the first load after the release — and `bulk` holds the id of a
 * RUNNING batch, so losing it strands a job the app is still processing with
 * nothing on screen to watch it.
 *
 * So a read tries the current key, falls back to the old one, and — when the
 * old one answered — writes the value forward and removes it. One load per
 * browser and the old key is gone; nobody notices anything.
 *
 * Every call is wrapped: `localStorage` THROWS (not returns null) in Safari
 * with site data blocked and in an iOS WKWebView without storage, which this
 * app ships to. A preference that cannot be read is the default, never an
 * error — and never, as the AI-consent bug showed, a "yes".
 */
const NEW = (name) => `thryft-${name}`;
const OLD = (name) => `quickflip-${name}`;

function get(key) {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;   // storage refused — the caller's default stands
  }
}

export function readLocal(name) {
  const value = get(NEW(name));
  if (value !== null) return value;
  const legacy = get(OLD(name));
  if (legacy === null) return null;
  // Carry it forward, then drop the old one. Best-effort: a browser that
  // refuses the write still gets the value back, it just migrates next time.
  try {
    localStorage.setItem(NEW(name), legacy);
    localStorage.removeItem(OLD(name));
  } catch (e) { /* read-only storage — the fallback above still answered */ }
  return legacy;
}

export function writeLocal(name, value) {
  try {
    localStorage.setItem(NEW(name), value);
    // A stale legacy copy would win nothing (reads prefer the new key), but
    // leaving it behind means the migration never finishes for this browser.
    localStorage.removeItem(OLD(name));
  } catch (e) { /* private mode — the preference lasts this session only */ }
}

export function clearLocal(name) {
  try {
    localStorage.removeItem(NEW(name));
    localStorage.removeItem(OLD(name));
  } catch (e) { /* nothing to do */ }
}

/* ---------------------------------------------------------------------------
 * Values that belong to one SELLER rather than to this device.
 *
 * Everything above is the device's: the theme, grid or list, the sort, the
 * marketplace cut. Those stay when someone signs out, because they are about
 * the screen, not about anybody's store. A seller's own things are not — the
 * batch they have running, the store import being watched, where they were
 * when their session ran out — and on a phone handed between two people, or
 * a shop laptop, one seller's must never be read back into another's session.
 *
 * So they live under the account's id, `thryft-u:<userId>:<name>`, which
 * makes "everything of this seller's" one prefix to sweep:
 *
 *   forgetAccount(id)         an explicit sign-out, or the account deleted
 *   forgetOtherAccounts(id)   a seller is confirmed on a device another
 *                             seller's session ended on (an EXPIRED session
 *                             keeps its own, so signing back in as the same
 *                             person picks up where they stopped — owner
 *                             decision 4 — until somebody else signs in)
 *
 * Both sweep sessionStorage as well, for anything a screen keeps only for
 * the life of the tab.
 *
 * Device-level, and deliberately left by both: theme, listings-layout,
 * listings-market, listings-sort, sold-range, bg-web-too-slow, the
 * sessionStorage stale-build-reload latch, and last-store-sync:<id> — a
 * timestamp per account and nothing else, kept so that signing out and back
 * in does not spend another full eBay import (one call per listing, against
 * a daily allowance publishing shares) on a store synced an hour ago.
 *
 * UNSCOPED_ACCOUNT_NAMES are seller data that predates this scheme or is
 * still written by its owning screen under a device key. Nobody can tell
 * whose they are any more, so they go whenever the account changes.
 * ------------------------------------------------------------------------- */
export const ACCOUNT_PREFIX = "thryft-u:";

export const UNSCOPED_ACCOUNT_NAMES = Object.freeze([
  "bulk",                  // the running batch, before it moved under the account
  "ask",                   // the single-item question (views/listing/UploadPhase)
  "publish-marketplaces",  // the publish targets ticked (views/listing/publishShared)
]);

function scoped(userId) {
  if (userId === null || userId === undefined || userId === "") return null;
  return `${ACCOUNT_PREFIX}${userId}:`;
}

export function accountKey(userId, name) {
  const prefix = scoped(userId);
  return prefix ? `${prefix}${name}` : null;
}

export function readAccountLocal(userId, name) {
  const key = accountKey(userId, name);
  return key ? get(key) : null;
}

/** True when it was written. A refused write (private mode, a full disk) is
 *  reported rather than thrown, so a caller that promises the seller
 *  something on the strength of it can choose not to. */
export function writeAccountLocal(userId, name, value) {
  const key = accountKey(userId, name);
  if (!key) return false;
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e) {
    return false;
  }
}

export function clearAccountLocal(userId, name) {
  const key = accountKey(userId, name);
  if (!key) return;
  try { localStorage.removeItem(key); } catch (e) { /* nothing to do */ }
}

// Every key in `storage` the predicate picks, removed. Collected first and
// removed after: removing while walking by index skips the key that slides
// into the removed one's place.
function sweep(storage, pick) {
  try {
    const doomed = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && pick(key)) doomed.push(key);
    }
    doomed.forEach((key) => storage.removeItem(key));
  } catch (e) { /* storage refused — there is nothing in it to leak */ }
}

// Both stores, each fetched inside a try: in Safari with site data blocked,
// merely READING `localStorage` throws.
function stores() {
  const found = [];
  try { found.push(localStorage); } catch (e) { /* refused */ }
  try { found.push(sessionStorage); } catch (e) { /* refused */ }
  return found.filter(Boolean);
}

export function forgetAccount(userId) {
  const prefix = scoped(userId);
  if (!prefix) return;
  stores().forEach((s) => sweep(s, (key) => key.startsWith(prefix)));
}

export function forgetOtherAccounts(userId) {
  const mine = scoped(userId);
  stores().forEach((s) => sweep(s, (key) => key.startsWith(ACCOUNT_PREFIX)
    && (!mine || !key.startsWith(mine))));
}

export function forgetUnscopedAccountData() {
  UNSCOPED_ACCOUNT_NAMES.forEach((name) => clearLocal(name));
}
