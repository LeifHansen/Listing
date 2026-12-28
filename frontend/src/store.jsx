import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from "react";
import { api, postJson, pollJob, downscaleAllForUpload, UPLOAD_TIMEOUT_MS } from "@/lib/api";
import {
  EMPTY_FILTERS, addSavedView, normalizeFilters, normalizeSavedView,
  normalizeSavedViews, removeSavedView,
} from "@/lib/listingFilters";
import {
  readLocal, writeLocal, clearLocal, readAccountLocal, writeAccountLocal,
  clearAccountLocal, forgetAccount, forgetOtherAccounts, forgetUnscopedAccountData,
} from "@/lib/localPrefs";
import { DEFAULT_SORT, normalizeSort } from "@/lib/listingSort";
import { DEFAULT_LIMITS, saleIndex } from "@/lib/saleEvents";
import { isDraft } from "@/lib/listingsView";
import { API_BASE, storeToken, storedToken, tokenReady } from "@/lib/platform";
import { connectivity, onConnectivityChange } from "@/lib/connectivity";
import { isBackground, onBackground, onForeground } from "@/lib/appLifecycle";
import { screenOnArrival, useScreenHistory } from "@/lib/back";
import { useToast } from "@/components/ui/Toaster";
import { configureLocal } from "@/lib/bgRemoval/service";
import { createCutoutQueue } from "@/lib/bgRemoval/queue";
import { useLocalCutout } from "@/lib/bgRemoval/useLocalCutout";
import { forgetAiConsent } from "@/lib/aiConsent";

/* Central app state, ported from the original app.js:
   auth session, eBay connection, server health, theme, navigation, the
   listing being worked on, and the saved-listings cache. */

const AppContext = createContext(null);

// "We know nothing about eBay traffic" — the state the metrics below fall back
// to whenever they are not ours to show (signed out, or eBay disconnected).
// Module-level so that fallback keeps a stable identity across renders.
const NO_METRICS = {};
const NO_METRICS_STATUS = { trafficOk: false, needsReconnect: false };

// How long a freshly loaded page of listings is trusted without asking for
// it again. Only the passive refreshes read it (coming back to a tab that has
// been open a while); every WRITE goes through invalidateListings, which
// refetches regardless of how recent the last load was.
const LISTINGS_FRESH_MS = 60000;
// How long invalidateListings waits before refetching, so a burst of small
// writes (drag three photos, then save) costs one /api/listings instead of
// four. Short enough that a card is corrected before anyone looks away.
const INVALIDATE_DEBOUNCE_MS = 350;

// The same question for eBay's per-listing numbers — views, watchers, and the
// pending-offer badge. They used to have no answer at all: they were read once
// per app session and never again, so a seller who did the one thing the offer
// badge exists to send them off and do — answer the offer in eBay, which is
// the only place it can be answered — came back to a card still saying a buyer
// was waiting, and it stayed there until a reload.
//
// Matched to the server's own cache for this call (see
// backend/services/metrics.py): asking sooner cannot produce a newer answer
// than the one we hold, and asking later leaves a settled offer on the card
// for no reason. It is a floor on the passive refreshes, not a poll — each
// refresh past it is real eBay calls (a walk of the active list plus a Best
// Offer lookup per listing that has ever had one), and that allowance is
// per-day and shared with publishing.
const METRICS_FRESH_MS = 120000;

// The statuses /api/ebay/listing-metrics answers for. Kept in step with the
// endpoint: it asks eBay about the live listings and nothing else.
const METRICS_STATUSES = ["published", "live"];

// The rest of "nobody is signed in": the shapes each per-account cache starts
// at, and the shapes logout() puts them back to. They are the same values, so
// they are written once — a signed-out app has to look identical whether it
// just booted or someone just left, and two copies of these drift.
const NO_EBAY = {
  connected: false, env: "", username: "", email: "", oauth_ready: false,
  oauth_missing: [], messaging_enabled: false,
  foreign_listings: 0,
  unowned_listings: 0,
  // Connected before the newer eBay APIs' permissions were asked for, and
  // asked to reconnect once, by eBay's date (components/EbayReconnect).
  reconnect_needed: false,
  reconnect_by: "",
};
// Background removal in the CLOUD (Photoroom, on the app's account):
// `available` is the server having a key at all, `active` is this seller
// having switched it on in Settings, `budget_exhausted` the app's month of
// Photoroom being spent. Removal ON THE DEVICE needs none of these -- it is
// free and nothing leaves the phone -- and lives in lib/bgRemoval, configured
// from the same status read (its `local` block).
const NO_BG_REMOVAL = {
  available: false, active: false, needs_activation: true, used: 0, limit: 0,
  resets_on: "", sandbox: false, budget_exhausted: false, loaded: false,
};
const NO_NOTIFICATIONS = { items: [], unread: 0, checked: true };
const NO_MESSAGES = {
  conversations: [], unread: 0, sources: [], available: false, reason: "",
  message: "", loaded: false,
};
const NO_STORE_SYNC = {
  syncing: false, error: null, progress: null,
  // Whether the last sweep actually covered the store — it SAMPLES on a
  // big one, and the list it samples is a capped read, so the oldest live
  // listings may never reach it. The Dashboard's green tick is a
  // completeness claim and needs this to be honest. See lib/storeMirror.
  partial: false,
};
// `authed` starts true and only logout sets it false: on boot we have not
// asked yet, and guessing "signed out" there would flash the logged-out empty
// state at every returning user before /api/auth/me answers.
const NO_LISTINGS = {
  loaded: false, loading: false, authed: false, dbConfigured: true, items: [],
};
// The seller's saved listing views, before anyone has asked for them.
// `loaded` separates "nothing saved" from "not asked yet": the two look
// identical in an empty array, and only one of them is a reason to tell a
// seller they have no saved views.
const NO_SAVED_VIEWS = { items: [], loaded: false, saving: false };
// The seller's eBay sale events (lib/saleEvents). `checked` false means the
// last pull could not reach eBay and `items` is what was last known — never
// "no sales". `needsReconnect`: the token predates the sell.marketing scope.
const NO_SALE_EVENTS = Object.freeze({
  items: [], loaded: false, loading: false, checked: true, needsReconnect: false,
  connected: false, syncedAt: "", limits: DEFAULT_LIMITS,
});
// How long a pull of the seller's sales is good for on this screen. The
// server keeps its own, longer window (sale_events.REFRESH_MAX_AGE); this
// only stops the Manage tab asking again every time it is opened.
const SALE_EVENTS_FRESH_MS = 10 * 60 * 1000;

// How long a mirror rebuild stays good enough to skip.
//
// An import is one eBay GetItem per listing, against a default allowance of
// 5,000 Trading calls a DAY. Rebuilding on every app session spent that on
// second tabs, phones and reloads; six hours means an unattended day of
// ordinary use costs a handful of rebuilds instead of one per visit, while a
// seller who wants it now presses "Sync with eBay".
const AUTO_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUTO_SYNC_KEY = "last-store-sync";   // see lib/localPrefs

/**
 * Which tab, if any, the URL asks the sign-in dialog to open on.
 *
 * The app has no separate login page — the prompt IS a dialog over the shell —
 * and the marketing site, on another origin, cannot open that dialog itself.
 * So its Log in and Sign up buttons carry the intent as `?login=1` and
 * `?signup=1` (marketing/src/lib/site.js), and loadAuth opens the dialog on
 * that tab once it knows nobody is signed in. Anything else is an ordinary
 * visit and opens nothing.
 */
export function authIntentFromSearch(search) {
  const params = new URLSearchParams(search);
  if (params.get("signup") === "1") return "signup";
  if (params.get("login") === "1") return "login";
  return null;
}

// The same list of session ids, in the same order? Answers "nothing changed"
// for a batch that has been settled twice with the same result — see
// bulkSettled, where handing back a fresh object for the same facts is a
// state change the whole app re-renders on.
function sameIds(a, b) {
  const x = a || [];
  const y = b || [];
  return x.length === y.length && x.every((id, i) => id === y[i]);
}

// Whether a listing is still on the server: true, false (the server said
// there is no such listing), or null when it could not be asked. For a write
// whose answer was lost on the way back (api.js marks it `unknownOutcome`):
// the request may well have done its work, and a seller told "Couldn't
// delete" deletes again, or is told about a failure that never happened.
async function listingExists(id) {
  try {
    await api(`/api/listings/${id}`);
    return true;
  } catch (e) {
    return e.status === 404 ? false : null;
  }
}

// A reference the client makes up for one upload, sent with it and sent
// again with a retry of the same pile, so the server can tell a retry from
// a second upload (it does not act on it yet; see the report's hand-off).
function newClientRef() {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  } catch (e) { /* the fallback below */ }
  return `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// A listing's content as text, remembered per object: a refresh compares
// each listing it read against the copy on screen, and the copy on screen is
// usually the one compared last time.
const contentOf = new WeakMap();
function listingContent(item) {
  let text = contentOf.get(item);
  if (text === undefined) {
    try { text = JSON.stringify(item); } catch (e) { text = null; }
    contentOf.set(item, text);
  }
  return text;
}

// The listings a refresh read, with every one whose content did not change
// replaced by the object already on screen -- and the very same array when
// nothing changed at all. Every write and every return to the app re-reads
// the page, and a fresh object for each of 300 unchanged listings re-rendered
// all 300 cards to show the one that changed. Compared by content, not by
// `updated_at`: a server write that does not bump it (a status sweep, a sale
// landing) must still reach its card.
function keepUnchanged(prev, next) {
  if (!prev || !prev.length) return next;
  const onScreen = new Map(prev.map((item) => [item.id, item]));
  const out = next.map((item) => {
    const old = onScreen.get(item.id);
    if (!old) return item;
    const was = listingContent(old);
    return was !== null && was === listingContent(item) ? old : item;
  });
  return out.length === prev.length && out.every((item, i) => item === prev[i]) ? prev : out;
}

// The layout a seller who never chose one starts on: the dense list on a
// phone-width screen, where the grid is one card per screen under the page's
// chrome (a 300-listing store was 137,000 px of scrolling), and the grid
// everywhere else. Only the default: a seller who picked either keeps it.
const PHONE_WIDTH = "(max-width: 639px)";
function defaultListingsLayout() {
  try {
    return window.matchMedia?.(PHONE_WIDTH)?.matches ? "list" : "grid";
  } catch (e) {
    return "grid";
  }
}

// Per user, so connecting a different eBay account (or a different person on
// a shared device) still gets the first-run import rather than inheriting
// someone else's "recently synced".
function autoSyncKey(userId) {
  return `${AUTO_SYNC_KEY}:${userId || "anon"}`;
}

/** Is an AUTOMATIC mirror rebuild worth its eBay quota right now? */
export function autoSyncDue(userId, now = Date.now()) {
  try {
    const last = Number(readLocal(autoSyncKey(userId)) || 0);
    // No record at all is the first load after connecting: without this run
    // the seller sees an empty app, so it is the one automatic rebuild that
    // earns its cost. A corrupt or future value reads as due for the same
    // reason -- erring toward showing the store.
    if (!Number.isFinite(last) || last <= 0 || last > now) return true;
    return now - last >= AUTO_SYNC_INTERVAL_MS;
  } catch (e) {
    // Storage unavailable (private mode, blocked cookies). Falling back to
    // "due" keeps the app working rather than leaving it permanently empty.
    return true;
  }
}

export function markAutoSynced(userId, now = Date.now()) {
  writeLocal(autoSyncKey(userId), String(now));
}

// ---------- who was signed in on this device ----------
// `thryft-account` is the identity of the seller whose session this device
// believes is alive: id, email, name and role, nothing of their store. It is
// what lets a launch that cannot reach the server say "you, but we cannot
// reach Thryft Shop right now" instead of a signed-out app full of zeros,
// which is what it used to show: `user === null` meant both "nobody is signed
// in" and "we could not find out", and nothing asked again afterwards.
//
// Written whenever the server confirms who is signed in, removed by an
// explicit sign-out. When a session ENDS on its own (it ran out, or "Sign out
// everywhere" was pressed on another device) only the id stays, marked ended:
// never shown as signed in again, but enough to tell the same seller signing
// back in -- who gets their batch and their screen back -- from somebody else,
// who gets nothing of theirs (owner decision 4).
const ACCOUNT_RECORD = "account";

function readAccountRecord() {
  try {
    const rec = JSON.parse(readLocal(ACCOUNT_RECORD) || "null");
    return rec && rec.id !== undefined && rec.id !== null ? rec : null;
  } catch (e) {
    return null;
  }
}

function rememberAccount(u) {
  if (!u || u.id === undefined || u.id === null) return;
  writeLocal(ACCOUNT_RECORD, JSON.stringify({
    id: u.id, email: u.email || "", display_name: u.display_name || "",
    role: u.role || "user", created_at: u.created_at || null,
  }));
}

function markAccountEnded(id) {
  if (id === undefined || id === null) return;
  writeLocal(ACCOUNT_RECORD, JSON.stringify({ id, ended: true }));
}

// The record as somebody to show while the server cannot be asked, or null.
function assumedAccount() {
  const rec = readAccountRecord();
  if (!rec || rec.ended) return null;
  const { id, email, display_name, role, created_at } = rec;
  return { id, email, display_name, role, created_at };
}

// The same record, with nothing about it changed? Compared field by field,
// for flat records of plain values (the server's user, the listings state).
function sameFields(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  return ka.length === kb.length && ka.every((k) => Object.is(a[k], b[k]));
}

// What a seller is told when their session ends without them asking it to.
// "Pick up where you left off" is a promise, and it is kept: signing back in
// as the same account returns them to the screen and the listing they had
// open, with their batch still watched (see clearSignedInState and the
// account adoption below), and the edit journal keeps what they typed.
const EXPIRED_MESSAGE = "You’ve been signed out — sign in again to pick up where you "
  + "left off.";

// A batch started before the running batch moved under the account was kept
// under a device key. Moved into the account the server has just confirmed,
// which on the first launch since then is the session that started it.
function adoptLegacyBulk(userId) {
  const legacy = readLocal("bulk");
  if (!legacy) return;
  if (!readAccountLocal(userId, "bulk")) writeAccountLocal(userId, "bulk", legacy);
  clearLocal("bulk");
}

/**
 * Where the store meets the edit journal (lib/editJournal.js): the edits a
 * seller typed that have not reached the server yet, kept on this device per
 * account -- through a session expiry for the same seller, purged when a
 * different one signs in, gone after 30 days (owner decision 4).
 *
 * The journal is being written in parallel and is not on this branch, so the
 * places in this file that decide what happens to those edits call through
 * this object, and each is wired to the journal once both have landed:
 *
 *   unsentCount(uid)            logout, before anything is cleared: how many
 *                               listings have unsent edits (a number or a
 *                               promise of one). Any at all asks first.
 *   signedOut(uid)              logout and account deletion: delete this
 *                               account's entries.
 *   accountConfirmed(uid, ctx)  the server confirmed who is signed in (boot,
 *                               sign-in, the same seller back after an
 *                               expiry, the server reachable again): purge
 *                               every other account's entries, then replay
 *                               this one's. ctx.isOpen(listingId) says
 *                               whether the editor has that listing open.
 *   listingDeleted(uid, id)     a listing was deleted: its entry goes too.
 *
 * The expiry handler calls none of them, on purpose: an expired session's
 * entries are kept for the same seller's return.
 */
export const editJournalSeam = {
  unsentCount: () => 0,
  signedOut: () => {},
  accountConfirmed: () => {},
  listingDeleted: () => {},
};

// Everything outside the store that holds one seller's things in memory --
// the uploader's staged pile (lib/stagedPile.js, being written in parallel),
// a cache of their photos -- hears about every session end here, and lets go
// of them, without the store having to import each one. Called with
// { reason, accountId }: reason "signed-out" (the seller asked, or deleted
// the account), "expired" (the session ran out under them; the same seller
// may well sign straight back in) or "switched" (another account replaced
// it with no sign-out between). Returns an unsubscribe function.
const sessionEndListeners = new Set();
export function onSessionEnd(fn) {
  sessionEndListeners.add(fn);
  return () => { sessionEndListeners.delete(fn); };
}

// A seam call never stands between a seller and signing out, or deleting:
// a throw, or a promise that rejects, reads as "nothing to report".
function throughSeam(fn) {
  try {
    const out = fn();
    return out && typeof out.then === "function" ? out.then(undefined, () => undefined) : out;
  } catch (e) {
    return undefined;
  }
}

// Off the screen, by any of the signals that say so: the page hidden, or the
// native shell in the background (lib/appLifecycle, which also catches the
// app switcher and a frozen page that never fired visibilitychange).
function appAway() {
  return document.hidden || isBackground();
}

// Resolves when the app is on screen again: at once if it already is. For
// loops that watch a job, which have nobody to show progress to while the
// app is away, and on a phone wake the radio with every read.
function whenOnScreen() {
  if (!appAway()) return Promise.resolve();
  return new Promise((resolve) => {
    let offForeground = () => {};
    const check = () => {
      if (appAway()) return;
      document.removeEventListener("visibilitychange", check);
      offForeground();
      resolve();
    };
    document.addEventListener("visibilitychange", check);
    offForeground = onForeground(check);
  });
}

// A refresh that several signals start at once asks one request at a time.
// Coming back to the app is announced by the page, the window and the native
// shell (lib/appLifecycle turns the page's own signal into one of them), all
// in the same moment, while the freshness stamps below are written only when
// an answer lands. So each signal of one return used to ask again: the bell,
// the inbox and the balance twice, the listings page (up to a few MB) three
// times. `refresh` returns the request's promise when it starts one and
// nothing when it had no reason to ask.
function oneAtATime(refresh) {
  let asking = false;
  return () => {
    if (asking) return;
    const out = refresh();
    if (!out || typeof out.then !== "function") return;
    asking = true;
    const done = () => { asking = false; };
    out.then(done, done);
  };
}

// A poll that has read this recently is not re-read by the app coming back
// to the screen: coming back is announced several times over (the page, the
// window, the native shell), and a glance at another app is not news.
const POLL_FRESH_MS = 30000;

// A token balance read this recently is still the balance: coming back to
// the app re-reads it only past this.
const TOKENS_FRESH_MS = 30000;

// How long the app has to have been away before coming back re-checks who is
// signed in. A glance at another app is not worth a request; an hour in a
// pocket is the case this exists for.
const AUTH_RECHECK_AWAY_MS = 60000;

// How long to wait before asking again who is signed in, after an ask that
// got no answer: quick at first (a blip, a server restarting), then every
// half minute for as long as the app is on screen. Coming back to the app and
// the network coming back ask at once, whatever is left of the wait.
const AUTH_RETRY_MS = [2000, 5000, 15000, 30000];

// How long one ask of who is signed in may take before it counts as no
// answer. Not the 90 s every other request gets: in a dead spot a request
// is not refused, it just hangs, and until this ask ends a signed-in seller
// sees the signed-out app. A server that answers at all answers this small
// read in well under this; one that does not is "unreachable", which shows
// the seller this device last confirmed and keeps asking.
const AUTH_ASK_TIMEOUT_MS = 15000;

// The running batch, kept under the seller's account (lib/localPrefs) so the
// next seller on this device is never handed it.
function readSavedBulk(userId) {
  try {
    const b = JSON.parse(readAccountLocal(userId, "bulk") || "null");
    return b && b.jobId ? { jobId: b.jobId } : null;
  } catch (e) {
    return null;
  }
}

// Where a seller was when their session ran out: the screen, and the listing
// open on it. Read by the same seller's next sign-in and then removed; a
// different seller never reads it (it is under the first one's account, and
// goes with the rest of it when somebody else signs in).
const RESUME_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function readResume(userId) {
  try {
    const r = JSON.parse(readAccountLocal(userId, "resume") || "null");
    if (!r || !Number.isFinite(r.at) || Date.now() - r.at > RESUME_MAX_AGE_MS) return null;
    return {
      view: typeof r.view === "string" && r.view ? r.view : null,
      listingId: r.listingId || null,
    };
  } catch (e) {
    return null;
  }
}

// Jobs a seller started that run on the server for minutes -- a store
// import, the AI writing both halves of a split -- kept under their account,
// so that a reload, or the phone killing the app, no longer loses the only
// thing watching them: the next launch confirmed as the same seller watches
// them again. Past a couple of hours a record has nothing left to show: the
// job ended long ago, and what it made is in the listings the launch read.
const JOB_RESUME_MAX_MS = 2 * 60 * 60 * 1000;

function readImportJob(userId) {
  try {
    const r = JSON.parse(readAccountLocal(userId, "import") || "null");
    if (!r || !r.jobId || !Number.isFinite(r.at) || Date.now() - r.at > JOB_RESUME_MAX_MS) {
      return null;
    }
    return r.jobId;
  } catch (e) {
    return null;
  }
}

// [{ jobs: [jobId, ...], at }], one entry per split still being written.
function readSplitJobs(userId) {
  try {
    const list = JSON.parse(readAccountLocal(userId, "splits") || "[]");
    if (!Array.isArray(list)) return [];
    return list.filter((s) => s && Array.isArray(s.jobs) && s.jobs.length
      && Number.isFinite(s.at) && Date.now() - s.at <= JOB_RESUME_MAX_MS);
  } catch (e) {
    return [];
  }
}

function writeSplitJobs(userId, list) {
  if (list.length) writeAccountLocal(userId, "splits", JSON.stringify(list));
  else clearAccountLocal(userId, "splits");
}

// What the eBay callback's ?why= means, in words a seller can act on. The
// backend picks the bucket from eBay's own error code; "eBay connection
// failed. Please try again." was the whole message before, which is advice
// that cannot work for two of these three.
const EBAY_CONNECT_ERRORS = {
  expired: "That eBay connection link expired or was already used. Start it again from Settings.",
  config: "eBay rejected this app's credentials, so this isn't something you can fix by retrying — the app's eBay setup needs attention.",
  network: "Couldn't reach eBay just now. Try again in a moment.",
  // The server could not store the connection it had just made (main.py
  // sends why=storage). Nothing is linked, and retrying is the right move.
  storage: "We couldn’t save the eBay connection just now — nothing was linked. Try again in a moment.",
  unknown: "eBay connection failed. Please try again.",
};

/** Which main-nav tab a lifecycle tab belongs to.
 *
 * "Sell" used to be one screen, so every deep link landed on it and scrolled.
 * It is two tabs now: drafts are the List tab's business (they sit under the
 * uploader that makes them), and everything with a lifecycle behind it —
 * active, finds, inactive, all — is the Manage tab's.
 *
 * Exported because it is the whole routing rule for a dozen call sites
 * (dashboard tiles, Shop Mode, the publish paths) and none of them says it
 * out loud; getting it wrong sends a tile somewhere plausible and silent.
 */
export const viewForTab = (tab) => (tab === "drafts" ? "new" : "manage");

/** The tabs that render the listing editor when a session is open.
 *
 * Both halves of the old Sell screen do, which is what lets a listing open
 * where the seller already is — tap a live one on Manage and you stay on
 * Manage, rather than being handed the photo uploader. Anywhere else (Home,
 * Messages, the notifications bell) there is nothing to render the editor,
 * so opening one has to go somewhere: List, as it always did.
 */
export const EDITOR_VIEWS = ["new", "list", "manage"];

export function AppProvider({ children }) {
  const { toast, confirm } = useToast();

  // ---------- theme ----------
  const [dark, setDark] = useState(() =>
    document.documentElement.classList.contains("dark"));
  const toggleDark = useCallback(() => {
    setDark((d) => {
      const next = !d;
      document.documentElement.classList.toggle("dark", next);
      writeLocal("theme", next ? "dark" : "light");
      return next;
    });
  }, []);

  // ---------- navigation ----------
  // The dashboard on a fresh arrival; on a reload, the screen that was
  // showing (the history entry remembers it; a view that cannot load any
  // more — admin without the role — renders the dashboard, see screenFor).
  const [view, setView] = useState(() => screenOnArrival() || "dashboard");
  // Every screen is an entry in the browser's history, so Back goes to the
  // previous screen rather than out of the app (see lib/back).
  useScreenHistory(view, setView);
  // The screen as of the last commit, for the session-expiry handler, which
  // writes down where the seller was so signing back in can return them there.
  const viewNow = useRef(view);
  useEffect(() => { viewNow.current = view; }, [view]);
  // A deep link into Settings: which section to land on. Set by
  // openSettings("shipping") from wherever a screen says "fix this in
  // Settings", read once by the Settings screen (which scrolls there and
  // clears it), so a plain tap on the nav still lands at the top.
  const [settingsSection, setSettingsSection] = useState(null);
  const openSettings = useCallback((section) => {
    setSettingsSection(section || null);
    setView("settings");
  }, []);
  const clearSettingsSection = useCallback(() => setSettingsSection(null), []);
  // Which tab of the listings manager is showing. Deep links (a dashboard
  // tile, a task row) set it and jump: openListings("active"). Opening the
  // manager clears any open editor session, the same way the nav's own
  // startNew always did.
  const [listingsTab, setListingsTab] = useState("active");
  // Grid (the default) or list, for the listing grids. Drafts (List) and the
  // manager (Manage) are two screens now but share this one preference: a
  // seller who likes rows wants rows in both places.
  // It's a per-device viewing preference, not account data, so it rides
  // localStorage next to the theme rather than the server.
  const [listingsLayout, setLayout] = useState(() => {
    try {
      const chosen = readLocal("listings-layout");
      if (chosen === "list" || chosen === "grid") return chosen;
    } catch (e) { /* nothing chosen that can be read: the default */ }
    return defaultListingsLayout();
  });
  const setListingsLayout = useCallback((next) => {
    const mode = next === "list" ? "list" : "grid";
    setLayout(mode);
    writeLocal("listings-layout", mode);
  }, []);
  // Where a listing lives — the second cut of the listings pipeline, beside
  // the lifecycle tab. Remembered like the tab is, per device.
  const [listingsMarket, setMarket] = useState(() => {
    try { return readLocal("listings-market") || "all"; } catch (e) { return "all"; }
  });
  const setListingsMarket = useCallback((next) => {
    const id = next || "all";
    setMarket(id);
    try { writeLocal("listings-market", id); } catch (e) { /* a preference */ }
  }, []);
  // The order of the Manage grid (lib/listingSort). Remembered per device
  // like the layout, and for the same reason the filters below are NOT: a
  // sort hides nothing, and the Sort button always names the one that is on,
  // so a remembered order can never look like missing listings.
  const [listingsSort, setSort] = useState(() => {
    try { return normalizeSort(readLocal("listings-sort")); } catch (e) { return DEFAULT_SORT; }
  });
  const setListingsSort = useCallback((next) => {
    const id = normalizeSort(next);
    setSort(id);
    try { writeLocal("listings-sort", id); } catch (e) { /* a preference */ }
  }, []);
  // The ticks on the LIVE listings (the drafts have draftSelection below):
  // an id -> true map of what the seller picked for a bulk action on the
  // Manage tab (End & relist, or a crosspost). Memory-only, and held here so
  // opening a listing to fix it keeps the other ticks.
  const [liveSelection, setLiveSelection] = useState({});
  // Which half of the Manage tab is showing: the listings grid or the Sales
  // list. Memory-only, like the tab: Manage opens on the listings.
  const [manageSection, setManageSection] = useState("listings");
  const listingsJumpRef = useRef(null);
  const openListings = useCallback((tab) => {
    const t = tab || "active";
    if (tab) setListingsTab(tab);
    // The ref is a signal to the List screen alone (a batch in flight reads
    // it to step aside for the lists -- see NewListing). Setting it on a jump
    // that lands on Manage would leave it set with nobody to consume it, and
    // the NEXT visit to List would hide a running batch queue for no reason.
    listingsJumpRef.current = t === "drafts" ? t : null;
    setSession(null);
    setView(viewForTab(t));
  }, []);

  // ---------- the listings filters ----------
  // What the grid is cut down to on top of its tab — format, condition,
  // price range, brand, category, photos, age, unfinished. See
  // lib/listingFilters, which owns every predicate; this holds the choice.
  //
  // Memory-only, like `listingsTab` and unlike the grid/list layout and the
  // marketplace cut, which are both remembered per device. A filter is a
  // thing the seller did a moment ago and can see chips for; one restored
  // silently on the next visit is how somebody concludes their listings are
  // missing. The way to keep a filter IS a saved view, which is named,
  // visible and applied on purpose.
  const [listingFilters, setFilters] = useState(EMPTY_FILTERS);
  const setListingFilters = useCallback((next) => {
    // As typed: the brand and category boxes are bound to this, and trimming
    // here would eat the space between two words (lib/listingFilters).
    setFilters((cur) => normalizeFilters(
      typeof next === "function" ? next(cur) : next, { asTyped: true }));
  }, []);
  const clearListingFilters = useCallback(() => setFilters(EMPTY_FILTERS), []);

  // ---------- saved views ----------
  // A name for a tab plus a set of filters, kept on the ACCOUNT (the same
  // per-user JSON the new-listing defaults ride in) rather than in this
  // browser: a named list the seller built is work, and work that exists only
  // on the laptop it was made on is work they do twice.
  //
  // `loaded` separates "nothing saved" from "not asked yet", so the strip
  // does not flash an empty state at a seller who has ten views.
  const [savedViews, setSavedViews] = useState(NO_SAVED_VIEWS);
  const loadSavedViews = useCallback(async () => {
    try {
      const res = await api("/api/listing-views");
      setSavedViews({
        items: normalizeSavedViews(res.views), loaded: true, saving: false,
      });
    } catch (e) {
      // Not `loaded`, and not empty: a read that fell over must not render as
      // a seller who has saved nothing. The strip simply doesn't appear.
      setSavedViews((v) => ({ ...v, saving: false }));
    }
  }, []);

  // Both writes send the WHOLE strip and adopt the server's answer, so what
  // is on screen is what is stored — there is no local copy to drift.
  const writeSavedViews = useCallback(async (views) => {
    setSavedViews((v) => ({ ...v, saving: true }));
    try {
      const res = await postJson("/api/listing-views", { views },
        { method: "PUT" });
      setSavedViews({
        items: normalizeSavedViews(res.views), loaded: true, saving: false,
      });
      return { ok: true };
    } catch (e) {
      setSavedViews((v) => ({ ...v, saving: false }));
      return { ok: false, error: e.message };
    }
  }, []);

  const saveListingView = useCallback(async (name) => {
    // The order rides along only when it is not the default: a view saved
    // in "Recommended" is a list, not an instruction to re-sort.
    const result = addSavedView(savedViews.items, {
      name, tab: listingsTab, filters: listingFilters,
      sort: listingsSort === DEFAULT_SORT ? "" : listingsSort,
    });
    if (!result.ok) {
      toast(result.error, { kind: "warning" });
      return result;
    }
    const written = await writeSavedViews(result.views);
    if (!written.ok) {
      toast(`Couldn't save that view: ${written.error}`, { kind: "error" });
      return written;
    }
    toast(result.replaced
      ? `Updated “${result.view.name}”.`
      : `Saved “${result.view.name}” — it's on every device you sign in from.`,
    { kind: "success" });
    return result;
  }, [savedViews.items, listingsTab, listingFilters, listingsSort, writeSavedViews, toast]);

  const deleteListingView = useCallback(async (id) => {
    const gone = savedViews.items.find((v) => v.id === id);
    const written = await writeSavedViews(removeSavedView(savedViews.items, id));
    if (!written.ok) {
      toast(`Couldn't delete that view: ${written.error}`, { kind: "error" });
      return written;
    }
    if (gone) toast(`Deleted “${gone.name}”.`, { kind: "success" });
    return written;
  }, [savedViews.items, writeSavedViews, toast]);

  // Applying one sets both halves at once — the tab it was saved on and the
  // filters on top of it. A view that restored only the filters would land a
  // seller on whatever tab they happened to be on, which is a different list
  // under the same name.
  const applyListingView = useCallback((viewToApply) => {
    const v = normalizeSavedView(viewToApply);
    if (!v) return;
    setListingsTab(v.tab);
    setFilters(v.filters);
    if (v.sort) setListingsSort(v.sort);
  }, [setListingsSort]);

  // ---------- sale events (eBay markdown sales) ----------
  // The list is the SERVER's: every sale route answers with the whole of it,
  // and `adoptSaleEvents` takes that answer as it is — the same arrangement
  // as the saved views, so what is on screen is what is recorded.
  const [saleEvents, setSaleEvents] = useState(NO_SALE_EVENTS);
  const saleEventsFreshUntil = useRef(0);
  const saleEventsRequest = useRef(0);
  const adoptSaleEvents = useCallback((res) => {
    if (!res || !Array.isArray(res.events)) return;
    setSaleEvents((cur) => ({
      ...cur,
      items: res.events,
      loaded: true,
      loading: false,
      connected: res.connected !== false,
      checked: res.checked ?? cur.checked,
      needsReconnect: res.needs_reconnect ?? cur.needsReconnect,
      syncedAt: res.synced_at ?? cur.syncedAt,
      limits: { ...DEFAULT_LIMITS, ...(res.limits || {}) },
    }));
  }, []);
  /* Read the seller's sales — pulled from eBay first when the server's copy
     is old (`force` always pulls). Only the newest request's answer lands,
     the same guard the metrics use. */
  const loadSaleEvents = useCallback(async ({ force = false, quiet = false } = {}) => {
    if (!force && Date.now() < saleEventsFreshUntil.current) return;
    const seq = ++saleEventsRequest.current;
    saleEventsFreshUntil.current = Date.now() + SALE_EVENTS_FRESH_MS;
    if (!quiet) setSaleEvents((cur) => ({ ...cur, loading: true }));
    try {
      const res = force
        ? await postJson("/api/sale-events/refresh", { force: true })
        : await api("/api/sale-events");
      if (seq !== saleEventsRequest.current) return;
      adoptSaleEvents(res);
    } catch (e) {
      if (seq !== saleEventsRequest.current) return;
      // Keep what we had, marked as unchecked — and give the window back.
      saleEventsFreshUntil.current = 0;
      setSaleEvents((cur) => ({ ...cur, loading: false, checked: false }));
    }
  }, [adoptSaleEvents]);

  // ---------- server health ----------
  const [health, setHealth] = useState({
    anthropic_configured: false, google_ai_configured: false,
    ebay_configured: false, taxonomy_configured: false,
  });
  const loadHealth = useCallback(async () => {
    try {
      const h = await api("/api/health");
      setHealth({ ...h, _loaded: true });
    } catch (e) { /* banner stays hidden until we know */ }
  }, []);

  // ---------- eBay connection ----------
  // Declared ahead of auth because `canPublishLive` below reads it. logout()
  // also names loadEbayStatus in its dependency array, and a useCallback
  // dependency array is evaluated during render — a forward reference there is
  // a temporal-dead-zone crash, not a lint nit — but logout has moved down to
  // the bottom of the file, past everything it touches.
  const [ebay, setEbay] = useState(NO_EBAY);
  const [policiesData, setPoliciesData] = useState(null); // cached /api/ebay/policies
  // The ticks on the drafts grid: an id -> true map of the drafts picked for
  // a bulk action. Held here rather than inside DraftsStrip because opening a
  // draft UNMOUNTS that component — so ticking twelve of thirteen and then
  // opening one to fix it used to throw the other eleven ticks away.
  // Deliberately memory-only: it is a working state, not a preference.
  const [draftSelection, setDraftSelection] = useState({});
  // cached /api/ebay/store-categories — the seller's own store shelves, which
  // every editor session reads and nobody's store rearranges mid-session.
  const [storeCategoriesData, setStoreCategoriesData] = useState(null);

  /** Refresh the eBay panel's state, and RETURN it.
   *
   * The return value matters for a caller that needs the answer NOW rather
   * than on the next render: `ebay` starts out as the signed-out shape and
   * fills in a moment later, so anything that reads the cache to decide
   * whether to refuse an action can refuse it for a seller who is perfectly
   * well connected and merely early. Returns null when the lookup failed —
   * which is not "disconnected", and callers must not read it as one.
   */
  const loadEbayStatus = useCallback(async () => {
    try {
      const s = await api("/api/ebay/status");
      const next = {
        connected: !!s.connected,
        env: s.env || "",
        username: s.username || "",
        email: s.email || "",
        oauth_ready: !!s.oauth_ready,
        oauth_missing: s.oauth_missing || [],
        messaging_enabled: !!s.messaging_enabled,
        // Listings still here from an eBay account other than the connected
        // one — see the banner in Settings.
        foreign_listings: s.foreign_listings || 0,
        unowned_listings: s.unowned_listings || 0,
        reconnect_needed: !!s.reconnect_needed,
        reconnect_by: s.reconnect_by || "",
      };
      setEbay(next);
      return next;
    } catch (e) { /* keep previous */ }
    return null;
  }, []);

  // Background removal, loaded beside the eBay status on the same
  // keep-previous rule: a failed read is not "switched off", and the uploader
  // decides from this whether to offer the toggle.
  const [bgRemoval, setBgRemoval] = useState(NO_BG_REMOVAL);
  // The device queue (lib/bgRemoval/queue): photos whose backgrounds this
  // device is to take off, worked through one at a time. One per app, made
  // once. It asks whether the cloud may step in for a photo the device
  // cannot cut through a ref, so it always reads the seller's CURRENT
  // switch rather than the one it was made with.
  const bgRemovalRef = useRef(NO_BG_REMOVAL);
  useEffect(() => { bgRemovalRef.current = bgRemoval; }, [bgRemoval]);
  const cutoutHooks = useRef({});
  const [cutoutQueue] = useState(() => createCutoutQueue({
    cloudAllowed: () => {
      const b = bgRemovalRef.current;
      return !!(b.available && b.active && !b.budget_exhausted);
    },
    onPhotoDone: (photo, saved) => cutoutHooks.current.onPhotoDone?.(photo, saved),
    onFinished: (state) => cutoutHooks.current.onFinished?.(state),
  }));
  const localCutout = useLocalCutout();
  const loadBgRemovalStatus = useCallback(async () => {
    try {
      const s = await api("/api/bg-removal/status");
      const next = {
        available: !!s.available,
        active: !!s.active,
        needs_activation: s.needs_activation !== false,
        used: Number(s.used) || 0,
        limit: Number(s.limit) || 0,
        resets_on: s.resets_on || "",
        sandbox: !!s.sandbox,
        budget_exhausted: !!s.budget_exhausted,
        loaded: true,
      };
      setBgRemoval(next);
      // Which engines this device may run is the server's call, read here on
      // every start so one can be switched off without an app release.
      configureLocal(s.local || null);
      return next;
    } catch (e) { /* keep previous */ }
    return null;
  }, []);

  // Publishing is live if EITHER the user connected their eBay account or the
  // server has env-level credentials.
  // A connected seller account is the only thing that can produce a live
  // listing. Server-side eBay credentials (health.ebay_configured) used to
  // count too, because the Inventory engine could publish with them; it is
  // gone, so an env-only deployment now gets the dry-run payload. Claiming
  // "Publish Live" for it promised a listing the backend would not create.
  const canPublishLive = ebay.connected;

  // ---------- auth ----------
  const [user, setUserState] = useState(null);
  // Whether the server has been ASKED who is signed in, and answered:
  //   "checking"     not yet -- the first moments of a launch
  //   "ready"        it answered, and `user` is who it said (null: nobody)
  //   "unreachable"  it could not be asked: no network, no answer, a 5xx.
  //                  `user` stays whoever it was, and on a launch it is the
  //                  last account this device confirmed (see assumedAccount)
  //                  -- never a signed-out app with zeros for a seller who is
  //                  merely on a train. The store keeps asking meanwhile.
  const [authStatus, setAuthStatus] = useState("checking");
  // Everything outside the store that sets the user -- the sign-in form, the
  // profile card after a save -- does it with the server's answer in hand.
  // Counted, so that loadAuth can tell an answer about the session before
  // one of these from an answer about the session in use (see loadAuth).
  const userSets = useRef(0);
  const setUser = useCallback((next) => {
    userSets.current += 1;
    setUserState(next);
    setAuthStatus("ready");
  }, []);
  // The user and the answer as of the last commit, for handlers and async
  // work that cannot wait for a render to find out.
  const userNow = useRef(null);
  useEffect(() => { userNow.current = user; }, [user]);
  const authStatusNow = useRef(authStatus);
  useEffect(() => { authStatusNow.current = authStatus; }, [authStatus]);
  const [authOpen, setAuthOpen] = useState(false);
  // Which tab the auth dialog opens on. Lifted out of AuthDialog so arriving
  // from the marketing site's "Log in" or "Sign up" can choose it before the
  // dialog mounts.
  const [authMode, setAuthMode] = useState("login");
  // The marketing site's Log in links land on /?login=1 and its Sign up links
  // on /?signup=1. Read once, at the first render, because loadAuth removes
  // the param from the URL once it has acted.
  const authIntent = useRef(
    typeof window !== "undefined" ? authIntentFromSearch(window.location.search) : null,
  );
  // Action to resume after a login that interrupted it (e.g. Shop-mode "Buy").
  const afterLogin = useRef(null);
  // Bumped by every sign-out. Long work that outlives a request (the store
  // import, a bulk upload) reads it before it acts on its answer, so the last
  // seller's job cannot land in the next seller's session.
  const signOuts = useRef(0);
  // The account reads the first render starts before anybody knows who is
  // signed in: listings, the marketplace roster, the token balance. On the
  // web they go out with the session cookie, so when the first answer from
  // /api/auth/me names a seller they ARE that seller's reads -- and asking
  // again when `user` arrived was the listings page (up to a few MB) twice on
  // every launch. loadAuth marks whose they turned out to be; the account
  // effect at the bottom of the file waits on them instead of repeating them.
  const bootReads = useRef(null);
  // clearSignedInState, for loadAuth, which is declared long before it.
  const endSession = useRef(null);

  // One question at a time: the retry timer, a return to the app and the
  // network coming back can all ask at once, and three answers in flight
  // would land in any order.
  const authAsk = useRef(null);
  const loadAuth = useCallback(() => {
    if (authAsk.current) return authAsk.current;
    const ask = (async () => {
      const was = authStatusNow.current;
      let signedIn = false;
      let definitive = false;
      // A sign-in or a sign-out while the question is out makes its answer
      // old news: it describes the session as it was when asked. Acted on,
      // a "nobody" asked just before the seller signed in ended the session
      // they had just started (as an expiry, sign-in form and all), and a
      // seller asked about just before signing out was signed back in.
      const asked = [userSets.current, signOuts.current];
      const overtaken = () => userSets.current !== asked[0] || signOuts.current !== asked[1];
      let stale = false;
      // What a definitive answer means. `next` is who the server says is
      // signed in, null for nobody.
      const answered = (next) => {
        definitive = true;
        const before = userNow.current;
        if (!next) {
          if (before) {
            // Signed in a moment ago, and now nobody: the session ended while
            // the app was away or out of reach. That is an expiry, handled
            // where every other one is -- once, keeping the seller's work on
            // this device, with the sign-in form open.
            window.dispatchEvent(new CustomEvent("auth:expired",
              { detail: "Your session has ended." }));
          } else {
            const rec = readAccountRecord();
            if (rec && !rec.ended) {
              // The app was last closed signed in and the server no longer
              // knows the session: it ran out, or was signed out from another
              // device, while the app was closed. Say so and ask, rather than
              // open on a signed-out app as if nobody had ever been here.
              markAccountEnded(rec.id);
              setAuthMode("login");
              setAuthOpen(true);
              toast(EXPIRED_MESSAGE, { kind: "warning" });
            }
            // Seller data with no record of whose it is stays put until
            // somebody signs in, and goes then (see the adoption below): the
            // first launch after an update is the same seller far more often
            // than anyone else, and their paused question is in there.
          }
          setUserState(null);
          return;
        }
        signedIn = true;
        if (!readAccountRecord()) {
          // The first launch since seller data moved under the account. The
          // session just confirmed is the one this device was already using,
          // so what it left under the old device keys is this seller's:
          // claim it before the account is adopted (see the bulk restore).
          rememberAccount(next);
          adoptLegacyBulk(next.id);
        }
        if (before && before.id !== next.id) {
          // A different account with no sign-out in between (the session
          // cookie changed under another tab): the last one's state goes
          // first, the way a sign-out would take it.
          endSession.current?.({ switched: true, account: before });
        }
        if (bootReads.current && was === "checking") bootReads.current.forAccount = next.id;
        // The same account confirmed again keeps the same object. Every
        // account read hangs off `user`, and a fresh object for the same
        // seller on each return to the app would reload all of them. An
        // account that was only ASSUMED gets the server's copy, which is
        // exactly what reloads everything that failed meanwhile.
        setUserState((cur) => (cur && was === "ready" && sameFields(cur, next) ? cur : next));
      };
      try {
        let res = null;
        // In the native shell the session IS the stored token: with none
        // there is nobody to ask about, and asking a server that may be out
        // of reach could only turn a plain "signed out" into "unknown".
        if (API_BASE) {
          await tokenReady();
          if (!storedToken()) res = { user: null };
        }
        if (!res) res = await api("/api/auth/me", { timeoutMs: AUTH_ASK_TIMEOUT_MS });
        if (overtaken()) {
          stale = true;
          return;
        }
        // A renewed session: the server hands a fresh token back when the
        // one in use is getting on, so a seller who keeps using the app is
        // never signed out mid-listing by a date. (The cookie is its own.)
        if (res.user && res.token) storeToken(res.token);
        answered(res.user || null);
        setAuthStatus("ready");
      } catch (e) {
        if (overtaken()) {
          stale = true;
          return;
        }
        // A server that cannot ANSWER is not a server saying "not signed in".
        // /api/auth/me is 503 when the session lookup itself fails (a
        // database blip used to make that lookup answer "anonymous" instead),
        // and a dropped request is the same kind of silence. Clearing `user`
        // on either dropped a seller mid-session into the logged-out app and
        // took everything gated on it -- the listings, the bell, the eBay
        // state, the token balance -- with it, for one bad poll.
        //
        // Only a definitive answer ends the session: a 4xx, or the ordinary
        // expiry, which is a 200 with a null user and never reaches here.
        if (e.status && e.status < 500) {
          answered(null);
          setAuthStatus("ready");
        } else {
          setAuthStatus("unreachable");
          if (userNow.current) {
            signedIn = true;
          } else {
            // A launch: show the seller this device last had confirmed, not
            // a signed-out app. Nothing of theirs is read from the device on
            // the strength of it (see confirmedId) until the server agrees.
            const assumed = assumedAccount();
            if (assumed) {
              setUserState(assumed);
              signedIn = true;
            }
          }
        }
      } finally {
        // Someone who clicked "Log in" or "Sign up" on the marketing site
        // should land in that form, not on a signed-out dashboard with
        // nothing open. "Log in" used to do exactly that: the visitor asked
        // to sign in and was handed a dashboard with a sign-in button
        // somewhere on it to find.
        //
        // This lives here, after the answer, rather than in an effect
        // watching `user`: a seller who is ALREADY signed in and follows the
        // same link (a bookmark, a pasted URL) must never get a sign-in box
        // thrown over their own dashboard while the request is still in
        // flight. The param is then dropped, so a refresh does not reopen it
        // forever.
        const intent = authIntent.current;
        if (intent) {
          authIntent.current = null;
          if (!signedIn && !stale) {
            setAuthMode(intent);
            setAuthOpen(true);
          }
          const url = new URL(window.location.href);
          url.searchParams.delete("login");
          url.searchParams.delete("signup");
          // The entry's state stays: it is where the screen history lives (lib/back).
          window.history.replaceState(window.history.state, "", url.toString());
        }
      }
      // Back from "unreachable": the reads that are not the account's -- the
      // server's health, the eBay connection, background removal -- failed
      // along with this one, and nothing else asks them again.
      if (was === "unreachable" && definitive) {
        loadHealth();
        loadEbayStatus();
        loadBgRemovalStatus();
      }
    })();
    authAsk.current = ask;
    ask.then(() => { authAsk.current = null; });
    return ask;
  }, [toast, loadHealth, loadEbayStatus, loadBgRemovalStatus]);

  const openAuth = useCallback((resume) => {
    afterLogin.current = resume || null;
    setAuthOpen(true);
  }, []);

  // The operator console gate, for RENDERING only (the Admin nav entry and
  // the admin view). The server re-checks the role on every /api/admin call,
  // so this can never grant anything. /api/auth/me re-reads the role from the
  // database, but it is read at boot only (nothing polls it), so a revoked
  // admin keeps the nav until the next load -- and every panel behind it 404s.
  const isSuperadmin = user?.role === "superadmin";

  // ---------- AI tokens (monetization) ----------
  // Balance + catalog from /api/tokens. `enabled: false` (dev/self-hosted
  // installs) hides the whole surface. The dialog opens from the TopBar chip
  // or automatically when any AI call comes back 402 "out of tokens".
  const [tokens, setTokens] = useState({ enabled: false, total: 0, packs: [], costs: {} });
  const [tokensOpen, setTokensOpen] = useState(false);
  // When the balance was last read, so a return to the app re-reads it only
  // once it could have changed (see the refresh at the bottom of the file).
  const tokensReadAt = useRef(0);
  // Closing the buy dialog may mean a purchase went to the system browser
  // (TokensDialog sends a native one there), so the balance read while it
  // was open is not trusted past it: the next return re-reads it however
  // recently the dialog did. A wallet payment brings the seller back well
  // inside the half minute that keeps a flick between apps from asking,
  // and the toast has told them the tokens appear here on their own.
  useEffect(() => { if (!tokensOpen) tokensReadAt.current = 0; }, [tokensOpen]);
  // Resolves true when the balance landed (the boot read is waited on, not
  // repeated -- see bootReads).
  const loadTokens = useCallback(async () => {
    try {
      setTokens(await api("/api/tokens"));
      tokensReadAt.current = Date.now();
      return true;
    } catch (e) {
      return false;   // keep previous
    }
  }, []);

  // ---------- marketplace roster (eBay + Etsy + Depop + ...) ----------
  // Every registered marketplace with this user's connection state, from
  // GET /api/marketplaces. The `ebay` object above stays the eBay fast-path
  // every existing consumer uses; this roster powers the generic Settings
  // cards and the publish-target chips.
  const [marketplaces, setMarketplaces] = useState([]);
  const loadMarketplaces = useCallback(async () => {
    try {
      const res = await api("/api/marketplaces");
      setMarketplaces(res.marketplaces || []);
      return true;
    } catch (e) {
      return false;   // keep previous
    }
  }, []);
  const connectedMarketplaces = useMemo(
    () => marketplaces.filter((m) => m.connected),
    [marketplaces]);

  // The Etsy shop's shipping profiles, return policies and processing
  // profiles plus the account defaults (GET /api/etsy/settings-options).
  // Loaded once Etsy is connected and read by everything that judges a
  // listing "Etsy-ready" — the editor's blockers, the drafts grid, the
  // crosspost — so the answer is the same on every screen. null until
  // asked; {error: true} when the shop could not be read.
  const [etsyShop, setEtsyShop] = useState(null);
  const loadEtsyOptions = useCallback(async () => {
    try {
      setEtsyShop(await api("/api/etsy/settings-options"));
    } catch (e) {
      setEtsyShop({ error: true, shipping_profiles: [], return_policies: [],
        readiness_states: [], selected: {} });
    }
  }, []);
  const etsyConnected = connectedMarketplaces.some((m) => m.key === "etsy");
  useEffect(() => {
    if (etsyConnected) loadEtsyOptions();
  }, [etsyConnected, loadEtsyOptions]);
  // Gone the moment Etsy is disconnected, whatever was last loaded.
  const etsyOptions = etsyConnected ? etsyShop : null;

  // ---------- notifications (sold alerts) ----------
  // Polled while logged in so "your item sold" reaches the seller without a
  // refresh. The bell in the TopBar renders items + the unread badge; a sold
  // notification's primary action opens that listing.
  const [notifications, setNotifications] = useState(NO_NOTIFICATIONS);
  // When the bell was last read, so the app coming back re-reads it only
  // once it could have changed (POLL_FRESH_MS).
  const notificationsReadAt = useRef(0);
  const loadNotifications = useCallback(async () => {
    if (!user) { setNotifications(NO_NOTIFICATIONS); return; }
    try {
      const res = await api("/api/notifications");
      notificationsReadAt.current = Date.now();
      // `checked` distinguishes "nothing has sold" from "we couldn't read
      // the notifications" — the bell states the first as fact.
      setNotifications({
        items: res.notifications || [], unread: res.unread || 0,
        checked: res.checked !== false,
      });
    } catch (e) { /* keep previous */ }
  }, [user]);
  useEffect(() => {
    // This effect IS the subscription the rule asks for: a 60s poll of an
    // external system, plus one immediate read so the bell isn't blank until
    // the first tick. The state it writes lands after the fetch resolves; the
    // one synchronous write is the signed-out branch above, which clears the
    // bell exactly once per logout and cannot cascade (it depends only on
    // `user`, which it does not change).
    //
    // It skips while the tab is hidden and catches up on return, which the
    // messages poll below already did and this one did not -- its own comment
    // describes itself as "the same subscription shape as the notifications
    // poll, with one addition". The reason is weaker here (this reads our own
    // database, not a marketplace quota) but not absent: every backgrounded
    // tab, and the native shell sitting in the app switcher, woke once a
    // minute for a badge nobody was looking at. Coming back is now the thing
    // that refreshes it, so the bell is no less current than before.
    //
    // "Away" is the native shell's word as well as the page's (appAway): in
    // the app switcher, or behind a call, the page is not hidden and the
    // shell's timers were still ticking. And a return re-reads only a bell
    // that has gone stale, since every return is announced more than once.
    loadNotifications();
    if (!user) return undefined;
    const tick = oneAtATime(() => {
      if (appAway()) return undefined;
      if (Date.now() - notificationsReadAt.current < POLL_FRESH_MS) return undefined;
      return loadNotifications();
    });
    const t = setInterval(tick, 60000);
    document.addEventListener("visibilitychange", tick);
    const offForeground = onForeground(tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
      offForeground();
    };
  }, [user, loadNotifications]);
  const markNotificationsRead = useCallback(async (ids) => {
    // Optimistic: the badge clears instantly, the server catches up.
    // Only what was unread comes off the badge: opening a notification that
    // was already read used to take one off anyway, until the next poll.
    setNotifications((n) => {
      const newlyRead = ids
        ? n.items.filter((i) => ids.includes(i.id) && !i.read).length
        : n.unread;
      return {
        ...n,
        items: n.items.map((i) => (
          !ids || ids.includes(i.id) ? { ...i, read: true } : i)),
        unread: Math.max(0, n.unread - newlyRead),
      };
    });
    try {
      await postJson("/api/notifications/read", ids ? { ids } : { all: true });
    } catch (e) { /* the next poll re-syncs */ }
  }, []);

  // ---------- buyer messages (the unified P2P inbox) ----------
  // Conversations with actual people, merged across every marketplace that
  // can carry one. Deliberately NOT the bell: that is app-generated alerts,
  // this is someone typing to you, and mixing the two is what makes a seller
  // stop reading both. Each marketplace adapter excludes its own automated
  // mail server-side, so nothing here has to filter.
  const [messages, setMessages] = useState(NO_MESSAGES);
  const [activeConversationId, setActiveConversationId] = useState(null);
  // Which marketplace the inbox is filtered to ("" = all). The unread badge
  // stays global regardless, so a filter never makes the other marketplace's
  // waiting messages look like they went away.
  const [messageSource, setMessageSource] = useState("");
  const [threads, setThreads] = useState({});
  // The threads as of the last commit, for a send whose answer was lost: it
  // compares what the server holds with what was here before it was sent.
  const threadsNow = useRef(threads);
  useEffect(() => { threadsNow.current = threads; }, [threads]);

  const messagingOn = !!(user && ebay.messaging_enabled);
  const messagesReadAt = useRef(0);
  const loadMessages = useCallback(async () => {
    // A deployment with messaging off makes no network requests at all — the
    // flag is default-off precisely so it costs nothing until switched on.
    if (!messagingOn) { setMessages(NO_MESSAGES); return; }
    try {
      const res = await api("/api/messages");
      messagesReadAt.current = Date.now();
      setMessages({
        conversations: res.conversations || [], unread: res.unread || 0,
        sources: res.sources || [], available: !!res.available,
        reason: res.reason || "", message: res.message || "", loaded: true,
      });
    } catch (e) { /* keep previous — a poll must never blank the inbox */ }
  }, [messagingOn]);

  useEffect(() => {
    // Same subscription shape as the notifications poll, with one addition:
    // it skips while the tab is hidden and catches up on return. Without that
    // every open tab would poll a marketplace API forever in the background,
    // and that quota is shared with publishing.
    // Away and stale mean what they mean for the bell above.
    loadMessages();
    if (!messagingOn) return undefined;
    const tick = oneAtATime(() => {
      if (appAway()) return undefined;
      if (Date.now() - messagesReadAt.current < POLL_FRESH_MS) return undefined;
      return loadMessages();
    });
    const t = setInterval(tick, 60000);
    document.addEventListener("visibilitychange", tick);
    const offForeground = onForeground(tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
      offForeground();
    };
  }, [messagingOn, loadMessages]);

  const markConversationRead = useCallback(async (id) => {
    // Optimistic, like the bell: the badge drops now and the next poll
    // reconciles if the marketplace disagreed.
    setMessages((m) => {
      const hit = m.conversations.find((c) => c.id === id);
      if (!hit || !hit.unread) return m;
      return {
        ...m,
        unread: Math.max(0, m.unread - hit.unread),
        conversations: m.conversations.map((c) => (
          c.id === id ? { ...c, unread: 0 } : c)),
      };
    });
    try {
      await postJson("/api/messages/read", { conversation_id: id });
    } catch (e) { /* the next poll re-syncs */ }
  }, []);

  const loadThread = useCallback(async (id) => {
    if (!id) return;
    setThreads((t) => ({ ...t, [id]: { ...(t[id] || {}), loading: true, error: "" } }));
    try {
      const res = await api(`/api/messages/${encodeURIComponent(id)}`);
      setThreads((t) => ({
        ...t,
        [id]: { loading: false, error: "", messages: res.messages || [],
          conversation: res.conversation || null },
      }));
    } catch (e) {
      setThreads((t) => ({
        ...t, [id]: { ...(t[id] || {}), loading: false, error: e.message },
      }));
    }
  }, []);

  const openConversation = useCallback((id) => {
    setActiveConversationId(id || null);
    if (id) { loadThread(id); markConversationRead(id); }
  }, [loadThread, markConversationRead]);

  const openMessages = useCallback((id) => {
    setView("messages");
    openConversation(id);
  }, [openConversation]);

  const sendMessage = useCallback(async (id, text) => {
    const body = (text || "").trim();
    if (!id || !body) return false;
    // Optimistic bubble: the seller sees their words land immediately and the
    // server's version replaces it. A failure MARKS the bubble rather than
    // removing it, so nobody loses what they typed.
    const pendingId = `pending-${Date.now()}`;
    // How many times this text is in the thread already, as sent by the
    // seller: what a lost answer is checked against (below). Compared the
    // way the server keeps it: it sends at most 2,000 characters and reads
    // the thread back with runs of spaces collapsed and every line trimmed
    // (services/ebay_messages.py), so the words as typed are not always the
    // words read back.
    const said = (s) => String(s || "").slice(0, 2000).replace(/\s+/g, " ").trim();
    const mine = (list) => (list || []).filter((m) => m.from_me && !m.pending && !m.failed
      && said(m.text) === said(body)).length;
    const sentBefore = mine(threadsNow.current[id]?.messages);
    setThreads((t) => ({
      ...t,
      [id]: {
        ...(t[id] || {}),
        messages: [...((t[id] || {}).messages || []),
          { id: pendingId, from_me: true, text: body, sent_at: "", pending: true }],
      },
    }));
    try {
      const res = await postJson("/api/messages/send",
        { conversation_id: id, text: body });
      setThreads((t) => ({
        ...t,
        [id]: { ...(t[id] || {}), loading: false, error: "",
          messages: res.messages || [] },
      }));
      loadMessages();
      return true;
    } catch (e) {
      // The answer was lost, not necessarily the message. Marked "failed",
      // the seller sends it again and the buyer gets it twice -- so the
      // thread is asked first, and a message that landed is shown as sent.
      // One that cannot be checked is marked failed AND unconfirmed, for the
      // inbox to say "may have been sent" rather than offer a plain retry.
      let unconfirmed = !!e.unknownOutcome;
      if (e.unknownOutcome) {
        try {
          const res = await api(`/api/messages/${encodeURIComponent(id)}`);
          if (mine(res.messages) > sentBefore) {
            setThreads((t) => ({
              ...t,
              [id]: { ...(t[id] || {}), loading: false, error: "",
                messages: res.messages || [] },
            }));
            loadMessages();
            return true;
          }
          // Not there is not proof it was not sent: the marketplace's thread
          // can lag a send, and which messages are the seller's is its say
          // (an author it does not flag is matched by username). So it stays
          // unconfirmed -- a plain "not sent" is what gets a buyer the same
          // message twice.
        } catch (checkError) { /* still unknown */ }
      }
      setThreads((t) => ({
        ...t,
        [id]: {
          ...(t[id] || {}),
          messages: ((t[id] || {}).messages || []).map((m) => (
            m.id === pendingId ? { ...m, pending: false, failed: true, unconfirmed } : m)),
        },
      }));
      return false;
    }
  }, [loadMessages]);

  // ---------- saved listings cache ----------
  // `error` separates a store with nothing in it from a store we could not
  // read: without it a failed load rendered as "No listings yet", the app
  // stating something about the seller's account on the strength of having
  // failed to find out. See lib/listingsView.js; it is the same distinction
  // metricsStatus makes below for eBay's traffic numbers.
  // The committed listings state, for the callbacks that must read it without
  // going through a setState updater (see loadMoreListings for what that cost).
  const listingsStateRef = useRef(null);
  const [listingsState, setListingsState] = useState({
    loaded: false, loading: false, authed: true, dbConfigured: true,
    error: "", items: [],
  });
  // Kept in step during render rather than in an effect: a callback fired from
  // the same commit that changed this state (a click on a button the new state
  // just enabled -- "Load older listings" is exactly that) would otherwise read
  // the previous value, which is the bug the ref exists to prevent.
  listingsStateRef.current = listingsState;
  // eBay views/watchers per live listing, keyed by our listing record id.
  const [metricsById, setMetricsById] = useState(NO_METRICS);
  // Whether eBay's traffic report (views/impressions) was actually readable —
  // so the UI can say "we couldn't ask" instead of showing everything as 0.
  const [metricsStatus, setMetricsStatus] = useState(NO_METRICS_STATUS);
  // Metrics only mean anything while someone is signed in AND eBay is
  // connected; the moment either drops, whatever we cached stops being ours to
  // show. That forget-it step used to sit at the top of the fetch effect near
  // the bottom of this file, which made it a setState inside an effect (a
  // cascading render, and one commit late). React's documented alternative is
  // to adjust state DURING render, so the stale numbers are already gone in
  // the render that loses the connection.
  // The fetch itself still lives in the effect — only the reset moved.
  //
  // The condition is "not ours to show", NOT "the moment it stopped being
  // ours": the effect below cleared on every run while signed out, and an
  // edge-triggered version would lose one case. An in-flight metrics response
  // can resolve in the gap between the render that drops the connection and
  // that render's effect cleanup (a concurrent render yields, microtasks run,
  // `alive` is still true) — so a write can land AFTER the edge has passed.
  // Level-triggering it costs an identity check and cannot leave stale numbers
  // on screen. It converges: the clear is skipped once both are the shared
  // empties, so this settles after at most one extra render pass.
  const metricsLive = !!user && ebay.connected;
  if (!metricsLive
      && (metricsById !== NO_METRICS || metricsStatus !== NO_METRICS_STATUS)) {
    setMetricsById(NO_METRICS);
    setMetricsStatus(NO_METRICS_STATUS);
  }

  // When the numbers stop being worth trusting. 0 = stale right now. Same
  // shape as listingsFreshUntil below, and read by the same kind of passive
  // refresh: coming back to a tab that has been sitting open.
  const metricsFreshUntil = useRef(0);
  // Only the NEWEST request's answer may land. Several things ask — the live
  // set changing, a store sync, the return to the tab — and an earlier,
  // slower answer arriving last would put a badge the seller has just dealt
  // with back on the card. Same guard, for the same reason, as listings.
  const metricsRequest = useRef(0);
  // `fresh` is the seller having pressed "Sync with eBay": the server keeps
  // these numbers for a couple of minutes so the grid and the dashboard cost
  // one set of eBay calls between them, and that copy is the wrong answer to
  // give the one person who has just asked, deliberately, for the truth.
  const loadMetrics = useCallback(async ({ fresh = false } = {}) => {
    if (!metricsLive) return;
    const seq = ++metricsRequest.current;
    // The window is claimed BEFORE the request, not when the answer lands:
    // coming back to a tab fires visibilitychange and focus together, and a
    // window opened only on the answer would let both of them spend a sweep
    // of the seller's eBay account on the same question.
    metricsFreshUntil.current = Date.now() + METRICS_FRESH_MS;
    try {
      const r = await api(
        `/api/ebay/listing-metrics${fresh ? "?refresh=1" : ""}`);
      if (seq !== metricsRequest.current) return;
      setMetricsById(r.metrics || {});
      setMetricsStatus({
        trafficOk: !!r.traffic_ok, needsReconnect: !!r.needs_reconnect });
      metricsFreshUntil.current = Date.now() + METRICS_FRESH_MS;
    } catch (e) {
      // Keep what we have: a refresh that failed knows nothing, and blanking
      // the grid's numbers over it would state something we didn't learn.
      // It does give the window back, so the next return to the app tries
      // again rather than sitting on numbers nobody managed to re-read.
      if (seq === metricsRequest.current) metricsFreshUntil.current = 0;
    }
  }, [metricsLive]);

  // WHICH listings the numbers are about, not how many of them there are.
  // The fetch below used to key off the item count, so a store that changed
  // without changing size — one listing sells while another goes live, an
  // ended one is relisted — kept the numbers eBay gave for the store it used
  // to be, offers included.
  const liveListingKey = useMemo(
    () => listingsState.items
      .filter((i) => METRICS_STATUSES.includes(i.status))
      .map((i) => i.id).sort().join("|"),
    [listingsState.items]);

  // When the copy we hold stops being worth trusting. 0 = stale right now.
  const listingsFreshUntil = useRef(0);

  // Only the NEWEST request's answer may land. Several writers refetch in
  // quick succession — a publish patches the card and refetches, the shell's
  // heartbeat refetches when a batch ends, a focus refreshes a stale copy,
  // a shipping pick on a card refetches — and a slower, EARLIER answer
  // arriving after a later one put the store back to what it was before the
  // write. That is how a draft the seller had just published sat under
  // Drafts until a hard refresh: the server said "published", and then an
  // older page that still said "draft" overwrote it.
  const listingsRequest = useRef(0);
  const loadListings = useCallback(async ({ quiet = false } = {}) => {
    const seq = ++listingsRequest.current;
    // `quiet` suppresses the spinner for background refreshes — but the FIRST
    // load is quiet too (the boot effect), and suppressing it there meant the
    // skeletons never rendered and every visit flashed "No listings yet"
    // before the store appeared. A load that has nothing to show yet always
    // counts as loading.
    // The same state when the spinner is not changing: a quiet refresh of a
    // loaded store would otherwise re-render every reader of the store as it
    // starts, for nothing.
    setListingsState((s) => {
      const loading = !quiet || !s.loaded;
      return s.loading === loading ? s : { ...s, loading };
    });
    try {
      const res = await api("/api/listings");
      if (seq !== listingsRequest.current) return null;   // superseded: a newer answer is coming
      const page = res.listings || [];
      setListingsState((s) => {
        // This answer is the FIRST page. Pages behind it that the seller
        // loaded with "Load older listings" are kept (a refresh is every
        // write and every return to the tab, and replacing them threw away
        // the listing the seller was working on), unless this page is now
        // the whole store. A listing in both is the first page's copy.
        const onPage = new Set(page.map((i) => i.id));
        const olderIds = new Set(s.olderIds || []);
        const older = res.truncated
          ? s.items.filter((i) => olderIds.has(i.id) && !onPage.has(i.id)) : [];
        const keep = older.length > 0;
        const olderNow = older.map((i) => i.id);
        const next = {
          loaded: true,
          loading: false,
          error: "",
          authed: !!res.authed,
          dbConfigured: !!(res.db && res.db.configured),
          // Unchanged listings keep the objects on screen (keepUnchanged).
          items: keepUnchanged(s.items, keep ? [...page, ...older] : page),
          olderIds: sameIds(s.olderIds, olderNow) && s.olderIds ? s.olderIds : olderNow,
          // The server says when the page is not the whole store. Every count,
          // tab, dashboard group and bulk checkbox below is built on `items`,
          // so this is what stops them reading as complete. See
          // lib/listingsView. With older pages kept, the last of them says.
          truncated: keep ? !!s.truncated : !!res.truncated,
          // How many there are, when the server was able to count. Only sent
          // for a page that WAS cut, and null when the count itself failed --
          // `listingsView` names it only if it arrived. See lib/listingsView.
          total: Number.isFinite(res.total) ? res.total : null,
          // Where the next page starts. Keyset, so it names the last row rather
          // than counting rows -- see db.list_listings. Absent on a complete
          // page, which is what stops `loadMoreListings` looping. With older
          // pages kept, it is where THEY end.
          nextCursor: keep ? s.nextCursor || null : res.next_cursor || null,
          // An older page still on its way lands on top of this one; letting
          // the button go here would ask for that same page again.
          loadingMore: !!s.loadingMore,
        };
        // A refresh that changed nothing is the state already held, so
        // nothing re-renders at all.
        return sameFields(s, next) ? s : next;
      });
      listingsFreshUntil.current = Date.now() + LISTINGS_FRESH_MS;
      // Whose page it was: the boot read is waited on rather than repeated
      // once the session is known, and only re-asked when it was read signed
      // out (see bootReads).
      return { authed: !!res.authed };
    } catch (e) {
      // Recorded, not just toasted: the toast is gone in seconds, the view
      // stays, and without this it goes on saying the store is empty.
      // Read off `e` here rather than inside the updater — capturing the
      // caught binding in the callback makes the React compiler give up on
      // this component, which quietly retires every set-state-in-effect
      // suppression in the file.
      const failure = e.message || "we couldn’t reach the server";
      if (seq !== listingsRequest.current) return null;
      setListingsState((s) => ({ ...s, loading: false, loaded: true,
                                 error: failure }));
      if (!quiet) toast(`Couldn't load listings: ${e.message}`, { kind: "error" });
      return false;
    }
  }, [toast]);

  // Apply a known-authoritative change to one card without waiting for the
  // next /api/listings round trip. Publishing is the case that matters: the
  // server has already told us the listing is live, so the card must not sit
  // under Drafts for the length of a refresh (or, if that refresh is slow or
  // fails, indefinitely). The next loadListings still wins — this only
  // closes the gap.
  const patchListing = useCallback((id, patch) => {
    if (!id || !patch) return;
    setListingsState((s) => {
      // The same state when no card is this listing (a .map() is never the
      // array it came from, so comparing those could not bail out).
      if (!s.items.some((it) => it.id === id)) return s;
      return { ...s, items: s.items.map((it) => (it.id === id ? { ...it, ...patch } : it)) };
    });
  }, []);

  // ---------- keeping the cache honest ----------
  // Every screen — Dashboard, Listings, the drafts strip, the tab counts —
  // renders from `listingsState.items`, and nothing else re-reads the store
  // on its own. So a write that isn't followed by a refetch leaves the app
  // showing what the store USED to be: a photo still sideways on its card
  // after a rotate, a draft under the title it had before it was renamed, a
  // listing just created missing from Drafts entirely until something
  // unrelated happened to refresh.
  //
  // The rule here is the ordinary one every data-backed site follows: a
  // mutation invalidates the cache. Callers say "this changed" and this owns
  // the refetch — coalesced, because a burst of small writes (drag three
  // photos, then save) is one change as far as any card is concerned and one
  // /api/listings shows all of it.
  //
  // patchListing above is the other half and not a substitute: it applies one
  // change we already know the answer to, so a card doesn't wait on a round
  // trip. This is what makes the record itself authoritative again.
  const invalidateTimer = useRef(null);
  const invalidateListings = useCallback(() => {
    listingsFreshUntil.current = 0;
    if (invalidateTimer.current) clearTimeout(invalidateTimer.current);
    invalidateTimer.current = setTimeout(() => {
      invalidateTimer.current = null;
      loadListings({ quiet: true });
    }, INVALIDATE_DEBOUNCE_MS);
  }, [loadListings]);

  // What the device queue does to the screen as each photo is cut: the
  // card's thumbnail version moves at once (patchListing), an open editor
  // hears about its own photo (the "cutout:done" event useListingForm
  // listens for), and the list is re-read once, when the run ends -- not
  // once per photo of a 250-photo pile.
  useEffect(() => {
    cutoutHooks.current = {
      onPhotoDone: (photo, saved) => {
        if (saved?.updated_at) patchListing(photo.session_id, { updated_at: saved.updated_at });
        try {
          window.dispatchEvent(new CustomEvent("cutout:done", { detail: {
            sessionId: photo.session_id, name: photo.name, version: saved?.version } }));
        } catch (e) { /* display only */ }
      },
      onFinished: () => invalidateListings(),
    };
  }, [patchListing, invalidateListings]);

  // Start on whatever waits for this device once there is a seller and an
  // engine that can run -- on every open, which is what makes a pile the app
  // was closed in the middle of carry on by itself.
  useEffect(() => {
    if (user && localCutout.usable) cutoutQueue.refresh();
  }, [user, localCutout.usable, cutoutQueue]);
  // In the background the OS freezes the page anyway; pausing says so, and
  // means the photo in hand is not abandoned half way.
  // The native shell says so before the page does (the app switcher never
  // hides the page at all), so both are listened to.
  useEffect(() => {
    const onVisibility = () => cutoutQueue.setPaused(appAway());
    document.addEventListener("visibilitychange", onVisibility);
    const offBackground = onBackground(onVisibility);
    const offForeground = onForeground(onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      offBackground();
      offForeground();
    };
  }, [cutoutQueue]);
  useEffect(() => () => {
    if (invalidateTimer.current) clearTimeout(invalidateTimer.current);
  }, []);

  // The passive half: a tab (or the native shell) can sit in the background
  // for hours while the seller edits on their phone, and what it holds is a
  // snapshot from whenever it was last looked at. Coming back re-reads it
  // once it has gone stale — the refresh-on-focus every list-backed app does.
  // Gated on freshness so flicking between tabs isn't a fetch each time, and
  // on `user` because signed out there is nothing of theirs to load.
  // The native shell's own "back on screen" counts too: a resume from the
  // app switcher shows no page becoming visible.
  useEffect(() => {
    if (!user) return undefined;
    const refreshIfStale = oneAtATime(() => {
      if (appAway()) return undefined;
      if (Date.now() < listingsFreshUntil.current) return undefined;
      return loadListings({ quiet: true });
    });
    document.addEventListener("visibilitychange", refreshIfStale);
    window.addEventListener("focus", refreshIfStale);
    const offForeground = onForeground(refreshIfStale);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfStale);
      window.removeEventListener("focus", refreshIfStale);
      offForeground();
    };
  }, [user, loadListings]);

  // ---------- eBay store mirror ----------
  // The app mirrors the seller's WHOLE eBay store, not just what it created,
  // so the dashboard and Listings ARE the store.
  //
  // The mirror is DURABLE — it lives in the database — so showing it costs
  // nothing. Rebuilding it does: an import is one eBay GetItem per listing,
  // and this used to rebuild on every app session. A second tab, a phone, a
  // reload, a redeploy each spent up to 2,500 calls against a default
  // allowance of 5,000 a DAY, plus a concurrent forced status sweep, and none
  // of it was asked for.
  //
  // So an automatic sync now runs only when it would otherwise show the
  // seller nothing or something stale: no record of ever having synced (the
  // first load after connecting), or the last one was long enough ago to be
  // worth redoing. Everything else waits for "Sync with eBay", which is the
  // button that already exists for exactly this.
  const [storeSync, setStoreSync] = useState(NO_STORE_SYNC);
  const syncedOnce = useRef(false);
  const lastReconcile = useRef(0); // ms — throttles the quiet status re-checks
  // The import is a background job now (one eBay GetItem per listing takes
  // minutes on a real store, which no browser will hold a request open for),
  // so the spinner follows the JOB, not one fetch. Polling ends on done, on a
  // job the server has no record of, or after a run of failed polls — the
  // "Syncing your eBay store…" line can no longer hang forever waiting on a
  // request that will never answer.
  const watchImport = useCallback(async (jobId, gen) => {
    let fails = 0;
    let missing = 0;
    // An overall deadline as well as the per-poll rules below. A job that
    // keeps answering "not done" — a worker that died without marking its
    // job, say — would otherwise keep the spinner up and the Sync button
    // disabled for as long as the tab stayed open. Forty minutes is past
    // the biggest store's real sync time, so it is a floor under the
    // pathological case, not a cap on the ordinary one.
    //
    // It is forty minutes of the app RUNNING, though. Off screen the loop
    // waits for the seller to come back rather than read progress nobody
    // sees, and a locked phone freezes timers outright, so one 2 s wait can
    // end an hour later; either way that time is given back to the deadline.
    // Measured on the clock, not counted from events: a frozen page fires
    // none. A job that stalls while the seller watches still times out.
    let deadline = Date.now() + 40 * 60 * 1000;
    for (;;) {
      const waitFrom = Date.now();
      await new Promise((r) => setTimeout(r, 2000));
      await whenOnScreen();
      const lost = Date.now() - waitFrom - 2000;
      if (lost > 5000) deadline += lost;
      // Signed out meanwhile: the job is not this session's to watch (and
      // its status route would only 404 into a "sync stopped" error).
      if (gen !== signOuts.current) return null;
      if (Date.now() > deadline) {
        throw new Error("The sync is taking longer than expected. Anything "
                        + "imported already is in Listings — check back in a "
                        + "few minutes, or press Sync with eBay again.");
      }
      let job;
      try {
        job = await api(`/api/ebay/import-status/${jobId}`);
      } catch (e) {
        // `e.status`, never the message: api() words the message from the
        // server's own `detail`, which never carries the number, so a check
        // for "(404)" in it could not match and a forgotten job read as a
        // run of blips until the forty-minute deadline.
        const gone = e.status === 404;
        // A 404 twice over means the server really has no such job (a restart
        // that predates the mirror, say). Anything else is a blip worth
        // retrying — the import itself is still running server-side.
        missing = gone ? missing + 1 : 0;
        // A phone with no network at all has not lost the sync, which runs
        // on the server either way: only reads that had a network to fail on
        // count towards giving up. The wait goes on until one gets through.
        if (connectivity() !== "offline") fails += 1;
        if (missing >= 2) {
          throw new Error("The sync stopped — the server lost track of it. "
                          + "Try Sync with eBay again.", { cause: e });
        }
        if (fails >= 8) {
          throw new Error("Lost the connection while syncing your store. "
                          + "Anything imported already is in Listings.", { cause: e });
        }
        continue;
      }
      if (gen !== signOuts.current) return null;
      fails = 0;
      missing = 0;
      setStoreSync((s) => ({
        ...s,
        progress: job.total_items
          ? { phase: job.phase, done: job.current || 0, total: job.total_items }
          : null,
      }));
      if (job.done) {
        if (job.error) throw new Error(job.error);
        return {
          found: job.found || 0, imported: job.imported || 0,
          updated: job.updated || 0, deduped: job.deduped || 0,
          failed: job.failed || 0,
          // Cards this run took OFF the grid: listings eBay reports as ended,
          // and ended records past their grace period. The server has always
          // counted them and this dropped the number on the floor, so the one
          // sync that removes five of them said "everything's already in sync".
          removed: job.removed || 0,
          // eBay's per-seller call limits are windowed, so a big store can
          // run into one part-way. Carried through because the counts alone
          // read as a complete sync of a store that was only half read.
          rateLimited: !!job.rate_limited,
          retryAfter: job.retry_after ?? null,
        };
      }
    }
  }, []);
  const syncStore = useCallback(async ({ force = false } = {}) => {
    if (!user || !ebay.connected) return null;
    if (syncedOnce.current && !force) return null;
    // An automatic run that isn't due does nothing. `force` is the seller
    // pressing the button, and always runs.
    if (!force && !autoSyncDue(user.id)) return null;
    syncedOnce.current = true;
    const gen = signOuts.current;
    const signedOut = () => gen !== signOuts.current;
    setStoreSync((s) => ({ ...s, syncing: true, error: null, progress: null }));
    try {
      const started = await postJson("/api/ebay/import-listings", {});
      if (signedOut()) return null;
      // Status reconciliation (sold/ended) can lag behind — fold it in quietly.
      // The full per-item sweep is reserved for the deliberate "Sync with
      // eBay" press: it is a second per-listing pass over the store, and
      // running it alongside an automatic import doubled the quota an
      // unattended app load could spend.
      lastReconcile.current = Date.now();
      postJson("/api/ebay/sync-listings", { force })
        .then((r) => {
          if (signedOut()) return;
          setStoreSync((s) => ({ ...s, partial: !!r.partial }));
          // `removed` as well as `changed`: the sweep that clears ended
          // listings takes cards OFF this screen, and those are the ones the
          // seller is watching for. Without it they sit there until a reload.
          if (r.changed || r.removed) loadListings({ quiet: true });
        })
        .catch(() => {});
      // job_id: the import runs in the background and we watch it. A body with
      // the counts already in it is a server that still imports inline.
      // Written down under the seller first, so a reload or a killed app
      // finds it running and watches it again (see resumeImport).
      if (started?.job_id) {
        writeAccountLocal(user.id, "import", JSON.stringify({ jobId: started.job_id, at: Date.now() }));
      }
      const res = started?.job_id ? await watchImport(started.job_id, gen) : started;
      // Signed out while it ran: nothing below is the next session's business
      // -- not its listings, its spinner, or the last seller's "synced" latch.
      if (signedOut()) return null;
      clearAccountLocal(user.id, "import");
      await loadListings({ quiet: true });
      // "Sync with eBay" means the whole picture the seller is looking at,
      // and the badge on a card is as much a part of that as the card. Read
      // past the cache: this press is the seller saying what they hold is out
      // of date, which is exactly what a cached answer would hand back.
      loadMetrics({ fresh: force });
      // And the sales: one made in Seller Hub since the last pull is part of
      // the store the seller just asked to see.
      loadSaleEvents({ force, quiet: true });
      // A pass eBay cut short has NOT rebuilt the mirror, so it must not
      // latch "synced" for the next six hours — that would leave the rest of
      // the store missing until the window expired twice over.
      if (!res?.rateLimited) markAutoSynced(user.id);
      // `partial` is left alone: the sweep above answers asynchronously and
      // may well land after this, and overwriting it here would reset an
      // honest "we couldn't cover it all" back to a clean tick.
      setStoreSync((s) => ({
        ...s, syncing: false, error: null,
        progress: null,
      }));
      return res;
    } catch (e) {
      if (signedOut()) return null;
      clearAccountLocal(user.id, "import");
      setStoreSync({
        syncing: false, error: e.message, progress: null,
      });
      // Failed for a reason worth retrying: let a later deliberate sync (or the
      // next app load) start a fresh one instead of latching "already synced".
      syncedOnce.current = false;
      return { error: e.message };
    }
  }, [user, ebay.connected, loadListings, loadMetrics, loadSaleEvents, watchImport]);
  // An import this seller started that was still running when the app last
  // went (a reload, the phone killing it): the spinner and its progress come
  // back, and the screen catches up when it ends, as if it had never gone.
  // Before, the job ran on unwatched and the app said nothing until the
  // seller pressed Sync again -- which the server answers with the same job.
  const resumeImport = useCallback(async (uid, jobId) => {
    // A sync of this session is already watching (the server hands a press
    // made meanwhile the same job), or has finished: nothing to pick up.
    if (syncedOnce.current) return;
    syncedOnce.current = true;
    const gen = signOuts.current;
    setStoreSync((s) => ({ ...s, syncing: true, error: null, progress: null }));
    try {
      const res = await watchImport(jobId, gen);
      if (gen !== signOuts.current) return;
      clearAccountLocal(uid, "import");
      await loadListings({ quiet: true });
      loadMetrics();
      loadSaleEvents({ quiet: true });
      if (!res?.rateLimited) markAutoSynced(uid);
      setStoreSync((s) => ({ ...s, syncing: false, error: null, progress: null }));
    } catch (e) {
      if (gen !== signOuts.current) return;
      clearAccountLocal(uid, "import");
      setStoreSync({ syncing: false, error: e.message, progress: null });
      syncedOnce.current = false;
    }
  }, [watchImport, loadListings, loadMetrics, loadSaleEvents]);
  // Offer the mirror an automatic rebuild as soon as we have a user and a
  // connected eBay account — syncStore decides whether one is actually DUE,
  // and bails out immediately in every other case (including no user, no
  // connection, and already run this session). The listings already on screen
  // come from the database either way, so skipping the rebuild costs the
  // seller nothing except freshness they can restore with one press.
  useEffect(() => { syncStore(); }, [syncStore]);

  // The mirror import runs once per app session — but a tab (or the native
  // shell) can stay open for days, and a listing that ends or sells ON eBay
  // in that time would sit under Active until a manual sync. Quietly re-check
  // live statuses when the app comes back into focus and on a slow heartbeat
  // while it stays visible, so a sale is archived and a listing that ended
  // without selling leaves the grid on its own.
  //
  // Cadence is a QUOTA decision, not a UI one: every check fans out real eBay
  // calls server-side, and eBay's Trading API is capped per DAY for the whole
  // app. At the original 10-minute beat one open tab spent the entire daily
  // allowance by itself, and once it ran out every call failed — including
  // the one that publishes a listing. Half-hourly (and never inside 20
  // minutes) keeps a day's background checks in the dozens; the server also
  // skips the expensive per-item sweeps for these unforced calls, so what
  // runs here is the cheap finished-list pass that actually moves records.
  const reconcileStatuses = useCallback(async () => {
    if (!user || !ebay.connected || appAway()) return;
    if (Date.now() - lastReconcile.current < 20 * 60000) return;
    lastReconcile.current = Date.now();
    try {
      const r = await postJson("/api/ebay/sync-listings", {});
      setStoreSync((s) => ({ ...s, partial: !!r.partial }));
      if (r.changed || r.removed) loadListings({ quiet: true });
    } catch (e) { /* best-effort — the next pass tries again */ }
  }, [user, ebay.connected, loadListings]);
  useEffect(() => {
    const onVisible = () => { if (!appAway()) reconcileStatuses(); };
    document.addEventListener("visibilitychange", onVisible);
    const offForeground = onForeground(onVisible);
    const t = setInterval(reconcileStatuses, 30 * 60000);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      offForeground();
      clearInterval(t);
    };
  }, [reconcileStatuses]);

  // ---------- the listing being worked on ----------
  // session: { sessionId, listing, confidence } — null until AI identify runs
  // or a saved listing is opened.
  const [session, setSession] = useState(null);
  // What is open in the editor NOW, for async work that finishes after its
  // own screen has gone. A single-item draft polls its job from the uploader,
  // and a seller who switches to Manage and opens another listing unmounts
  // that uploader while the job runs on -- so nothing it held could say what
  // was open when the draft landed. The store stays mounted; this is kept in
  // step in an effect (React's refs rule) and read through a stable getter.
  const sessionNow = useRef(null);
  useEffect(() => { sessionNow.current = session; }, [session]);
  const currentSession = useCallback(() => sessionNow.current, []);

  // Drafts the user has set aside. A skipped draft still lives in Drafts (and
  // can be un-skipped from its card), but the post-publish queue never offers
  // it as the "next" one to work on. In-memory on purpose: a reload clears the
  // skips, so nothing is ever permanently hidden.
  const [skippedDraftIds, setSkippedDraftIds] = useState(() => new Set());
  const toggleSkipDraft = useCallback((id) => {
    setSkippedDraftIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // The rest of the store, a page at a time. Appending rather than replacing:
  // everything on that screen -- the tab counts, the search box, the bulk
  // checkboxes -- reads `items`, so loading more only ever makes the view more
  // complete, and no other code has to learn that paging exists.
  //
  // Without this a seller past the cap could not reach their older listings at
  // all: the page stops, the search filters only what was loaded, so those
  // records were not on the page, not in the tabs, not findable and not
  // openable. The notice was honest about it and offered no way through.
  const loadMoreListings = useCallback(async () => {
    // The cursor is read from a ref, not smuggled out of a setState updater.
    //
    // It used to be the latter -- `let cursor` assigned inside the updater,
    // read on the line after. That only works when React runs the updater
    // synchronously, which it does as an optimisation (the eager-state bailout
    // check) and only while nothing else is already queued on this hook. With
    // an update in flight the updater is deferred to the render phase, the
    // read below still sees `null`, and the function returns having done
    // nothing: the button clicks, no request goes out, and the notice keeps
    // saying the store was cut. No error anywhere -- it looks like a dead
    // button, which is exactly how it was found (the smoke test's "the rest of
    // the store can be reached", once splitting Sell in two changed what else
    // was rendering at the moment of the click).
    //
    // A ref always holds the committed state, so the read cannot miss. The
    // updater below still guards the flag itself, which is what keeps two
    // quick clicks from fetching and appending the same page twice.
    const current = listingsStateRef.current;
    if (current.loadingMore || !current.nextCursor) return;
    const cursor = current.nextCursor;
    let started = false;
    setListingsState((s) => {
      // Guarded here too, where the current state is: two clicks (or a click
      // during the fetch) would otherwise ask for the same page twice and
      // append it twice.
      if (s.loadingMore || !s.nextCursor) return s;
      started = true;
      return { ...s, loadingMore: true };
    });
    if (!started && listingsStateRef.current.loadingMore) return;
    // A page asked for before a sign-out is the last seller's.
    const gen = signOuts.current;
    try {
      const res = await api(`/api/listings?before=${encodeURIComponent(cursor)}`);
      if (gen !== signOuts.current) return;
      setListingsState((s) => {
        // Belt and braces against a double append: a page that arrives twice
        // would put every id on screen twice, and the checkboxes a bulk
        // reprice runs over are keyed by id.
        const have = new Set(s.items.map((i) => i.id));
        const fresh = (res.listings || []).filter((i) => !have.has(i.id));
        return {
          ...s,
          items: [...s.items, ...fresh],
          // What a refresh of the first page keeps (see loadListings).
          olderIds: [...(s.olderIds || []), ...fresh.map((i) => i.id)],
          truncated: !!res.truncated,
          total: Number.isFinite(res.total) ? res.total : s.total,
          nextCursor: res.next_cursor || null,
          loadingMore: false,
        };
      });
    } catch (e) {
      if (gen !== signOuts.current) return;
      // Not recorded as `error`: that field means "there is nothing on
      // screen", and here there is a whole page of listings the seller can
      // still work with. The toast says what failed; the button stays.
      setListingsState((s) => ({ ...s, loadingMore: false }));
      toast(`Couldn't load more listings: ${e.message}`, { kind: "error" });
    }
  }, [toast]);

  // Takes no options any more. It used to carry `{ openUploader: true }` from
  // the dashboard's create-a-listing buttons (#333), so that one arrival
  // landed on the open photo box while every other door stayed folded. The
  // List tab opens on the box for every door now, so there is nothing left
  // for a caller to ask for. Call sites that still pass something — including
  // the `onClick={startNew}` ones that hand it a MouseEvent — are ignored, as
  // they always were.
  // Only the NEWEST open may land, the same guard loadListings and
  // loadMetrics carry. Opening is a read and, for an imported listing, a
  // photo copy of up to 24 files, so tapping one listing and then another
  // could land the FIRST one second: it replaced the listing the seller was
  // already editing, and the edits made in between went with it. Starting a
  // new listing retires an open still in flight for the same reason.
  const openRequest = useRef(0);

  const startNew = useCallback(() => {
    openRequest.current += 1;
    setSession(null);
    setView("new");
  }, []);

  // `quiet`: a reopen the seller did not tap for (after signing back in, or
  // the shell restoring the screen after a reload) says nothing when it
  // cannot open -- the listing may be gone, and a red toast about something
  // they never asked for is noise.
  const openListing = useCallback(async (id, { quiet = false } = {}) => {
    const seq = ++openRequest.current;
    try {
      let rec = await api(`/api/listings/${id}`);
      if (seq !== openRequest.current) return;
      // An imported listing's photos live on eBay, and the editor only works
      // on images the app owns. Copying them used to happen invisibly inside
      // the GET above, which made a plain read download up to 24 files and
      // write the record — so a prefetch or a double-click paid for it too.
      // Opening the EDITOR is the moment that work is actually wanted, so it
      // is asked for here. Idempotent server-side; a failure is not fatal,
      // the listing still opens against eBay's own photo strip.
      const l = rec.listing || {};
      if (l.source === "ebay" && !(l.images || []).length
          && (l.image_urls || []).length && rec.status !== "sold") {
        try {
          const prepared = await api(`/api/listings/${id}/prepare-for-editing`,
                                     { method: "POST" });
          if (prepared?.listing) rec = { ...rec, listing: prepared.listing };
        } catch {
          // Non-fatal: the editor falls back to the read-only eBay photos.
        }
        if (seq !== openRequest.current) return;
      }
      // status rides along so the workflow knows a live listing is being
      // REVISED (Update Live Listing / End listing) rather than published.
      // `conflicts` is the described form: fields the seller and eBay both
      // changed, which the sync deliberately sends NEITHER way. Carried into
      // the session because an unanswered one is an edit that will never
      // reach eBay, and the editor is where the question gets asked.
      setSession({ sessionId: rec.id, listing: rec.listing, confidence: null,
                   status: rec.status, conflicts: rec.conflicts || [] });
      // Stay put if this screen can show the editor, and only move if it
      // cannot. Always forcing "new" is what would drag someone who tapped a
      // live listing on Manage over to List, and drop them back on a screen
      // they never asked for when they closed it. Never moving is worse: a
      // draft opened from Home, the inbox or the notifications bell would
      // set a session nothing on screen renders, and the tap would look
      // like it did nothing at all.
      setView((v) => (EDITOR_VIEWS.includes(v) ? v : "new"));
    } catch (e) {
      if (seq === openRequest.current && !quiet) {
        toast(`Couldn't open listing: ${e.message}`, { kind: "error" });
      }
    }
  }, [toast]);

  // A delete whose answer was lost asks the server whether the listing is
  // still there before it says anything: "Couldn't delete" over a delete
  // that went through was a failure that never happened, and the seller's
  // second press then failed for real.
  const deleteListing = useCallback(async (id) => {
    const gone = () => {
      // Drop it from the cache immediately (snappy), and close it if open.
      setListingsState((s) => ({ ...s, items: s.items.filter((i) => i.id !== id) }));
      setSession((cur) => (cur && cur.sessionId === id ? null : cur));
      // Its unsent edits have nowhere to go now (the edit journal seam).
      throughSeam(() => editJournalSeam.listingDeleted(userNow.current?.id, id));
      toast("Listing deleted.", { kind: "success" });
    };
    try {
      await api(`/api/listings/${id}`, { method: "DELETE" });
      gone();
    } catch (e) {
      if (!e.unknownOutcome) {
        toast(`Couldn't delete: ${e.message}`, { kind: "error" });
        return;
      }
      const there = await listingExists(id);
      if (there === false) gone();
      else if (there) toast("Couldn't delete — it's still in your listings. Try again.", { kind: "error" });
      else {
        toast("We couldn't confirm the delete. Check your listings before trying again.",
          { kind: "warning" });
      }
    }
  }, [toast]);

  // Duplicate -- "sell similar": a brand-new draft copied from any listing
  // (draft, live, ended or sold), photos included, with nothing of the
  // first listing's life on a marketplace (see the server's duplicate
  // route). Opens the copy where the seller already is, the way openListing
  // does, with `confidence` unset so the paid specifics fill does not run
  // again over specifics that are already filled.
  const duplicateListing = useCallback(async (id) => {
    try {
      const res = await postJson(`/api/listings/${id}/duplicate`, {});
      loadListings({ quiet: true });
      openRequest.current += 1;
      setSession({ sessionId: res.id, listing: res.listing, confidence: null,
                   status: "draft", conflicts: [] });
      setView((v) => (EDITOR_VIEWS.includes(v) ? v : "new"));
      toast(res.photos
        ? "Duplicated — this is a new draft, edit it and publish when you're ready."
        : "Duplicated — this is a new draft. It has no photos yet, so add some.",
        { kind: res.photos ? "success" : "warning" });
      return res.id;
    } catch (e) {
      if (e.unknownOutcome) {
        // The copy may well have been made: a second press would make two.
        loadListings({ quiet: true });
        toast("We couldn't confirm the copy was made. Check Drafts before "
          + "duplicating again.", { kind: "warning" });
        return null;
      }
      toast(`Couldn't duplicate: ${e.message}`, { kind: "error" });
      return null;
    }
  }, [toast, loadListings]);

  // Split -- the inverse of the merge, for a draft written for two items
  // (the uploader's bulk toggle left off). `body` is what the split dialog
  // collected: the photos that belong to the other item, whether to rewrite
  // this draft from the photos it keeps, and a line about each. The server
  // moves the photos and starts the AI on both drafts (see its split route).
  //
  // THROWS on failure, which is what keeps the dialog up with its ticks in
  // place. On success the grid is refreshed at once -- the new draft is in
  // Drafts as a stub, this one has fewer photos -- and refreshed again when
  // the AI lands, which is minutes away and must not be waited on here. The
  // caller closes an editor it has open on this listing: a chain is
  // rewriting it, and an autosave over the rewrite would undo it.
  //
  // The AI's jobs are written down under the seller while they run, so a
  // reload or a killed app does not lose the only thing that would tell the
  // seller how they went: the next launch confirmed as the same seller
  // watches them again (followSplit, from the account adoption).
  const followingSplits = useRef(new Set());
  const followSplit = useCallback((uid, jobs) => {
    const key = jobs.join(" ");
    if (followingSplits.current.has(key)) return;   // already being watched
    followingSplits.current.add(key);
    const gen = signOuts.current;
    Promise.allSettled(jobs.map((j) => pollJob(j))).then((outcomes) => {
      followingSplits.current.delete(key);
      // Signed out meanwhile: the next seller hears nothing of the last
      // one's drafts. An expired session keeps the record, and the same
      // seller signing back in hears it then.
      if (gen !== signOuts.current) return;
      writeSplitJobs(uid, readSplitJobs(uid).filter((s) => s.jobs.join(" ") !== key));
      loadListings({ quiet: true });
      const failed = outcomes.filter((o) => o.status === "rejected");
      if (failed.length) {
        toast(`The AI couldn't finish ${failed.length === jobs.length ? "the" : "one of the"} `
          + `split listings: ${failed[0].reason?.message || "unknown error"}. `
          + "The photos are safe — use Start over on that draft to retry.",
          { kind: "error", ttl: 12000 });
      } else {
        toast(jobs.length > 1 ? "Both listings are written — find them in Drafts."
          : "The new listing is written — find it in Drafts.", { kind: "success" });
      }
    });
  }, [toast, loadListings]);
  const splitListing = useCallback(async (id, body) => {
    let res;
    try {
      res = await postJson(`/api/listings/${id}/split`, body);
    } catch (e) {
      // A lost answer may be a split that happened: the grid is read again
      // so it shows which, and the dialog says to check (api's sentence).
      if (e.unknownOutcome) loadListings({ quiet: true });
      throw e;
    }
    loadListings({ quiet: true });
    const jobs = Object.values(res.jobs || {}).filter(Boolean);
    toast(`${res.photos} photo${res.photos === 1 ? "" : "s"} moved to a new draft — `
      + (jobs.length > 1 ? "the AI is writing both listings now."
        : "the AI is writing it now."), { kind: "success" });
    const uid = userNow.current?.id;
    if (jobs.length) writeSplitJobs(uid, [...readSplitJobs(uid), { jobs, at: Date.now() }]);
    followSplit(uid, jobs);
    return res;
  }, [toast, loadListings, followSplit]);

  // Mass delete (drafts): one request for the whole selection.
  const bulkDeleteListings = useCallback(async (ids) => {
    try {
      const res = await postJson("/api/listings/bulk-delete", { ids });
      const gone = new Set(res.deleted || []);
      setListingsState((s) => ({ ...s, items: s.items.filter((i) => !gone.has(i.id)) }));
      setSession((cur) => (cur && gone.has(cur.sessionId) ? null : cur));
      const uid = userNow.current?.id;
      gone.forEach((id) => throughSeam(() => editJournalSeam.listingDeleted(uid, id)));
      toast(`Deleted ${gone.size} listing${gone.size === 1 ? "" : "s"}.`
        + (res.skipped?.length ? ` ${res.skipped.length} couldn't be removed.` : ""),
        { kind: res.skipped?.length ? "warning" : "success" });
      return true;
    } catch (e) {
      if (e.unknownOutcome) {
        // The answer was lost: some or all of them may be gone. The list is
        // read again so it shows what is, rather than "Couldn't delete" over
        // a delete that went through.
        loadListings({ quiet: true });
        toast("We couldn't confirm the delete — your listings are being re-read, "
          + "so check what's still there before trying again.", { kind: "warning" });
        return false;
      }
      toast(`Couldn't delete: ${e.message}`, { kind: "error" });
      return false;
    }
  }, [toast, loadListings]);

  // Turn one of a saved listing's photos 90° clockwise, from its card (the
  // studio's Rotate makes the same server call), for the seller who can see from the grid that a photo is sideways and
  // used to have to open the full editor to turn it. Resolves with the
  // rotated file's own version -- the cache-buster no load of this photo has
  // used, which is what the card needs to show the new bytes -- and RETHROWS
  // after the toast: the card turns the photo ahead of the answer and takes
  // that turn back on a rejection, which a swallowed error made unreachable.
  const rotateListingPhoto = useCallback(async (id, name) => {
    try {
      const res = await postJson("/api/rotate-image", { session_id: id, name });
      // The saved file changed, so every card showing this listing -- the
      // dashboard, the drafts strip, the manager -- is showing a photo that
      // no longer exists. Their thumbnails are versioned by updated_at, which
      // the server has just bumped; see invalidateListings.
      invalidateListings();
      return Number.isFinite(res?.version) ? res.version : undefined;
    } catch (e) {
      if (e.unknownOutcome) {
        // It may have turned: the thumbnails are re-read so the card shows
        // the photo as it is, and a second turn is not made blind.
        invalidateListings();
        toast("We couldn't confirm the photo turned. It's being reloaded — "
          + "check it before turning it again.", { kind: "warning" });
      } else {
        toast(`Couldn't rotate: ${e.message}`, { kind: "error" });
      }
      throw e;
    }
  }, [invalidateListings, toast]);

  // ---------- active bulk job (survives navigation + reload) ----------
  // { jobId } — persisted so leaving the progress screen (or a reload)
  // never strands a running batch. Completed items also auto-save to Drafts.
  //
  // Persisted under the SELLER (thryft-u:<id>:bulk), and read back only once
  // the server has confirmed who that is -- see the account adoption below.
  // It used to be read at the first render from a device key, before anyone
  // knew who was signed in, so a batch outlived its seller's session into
  // whoever signed in next.
  const [activeBulk, setActiveBulk] = useState(null);
  const startBulk = useCallback((jobId) => {
    const b = { jobId };
    setActiveBulk(b);
    writeAccountLocal(userNow.current?.id, "bulk", JSON.stringify(b));
    setView("new");
  }, []);
  // A batch begins when the seller hits the button, not when the server hands
  // back a job id: uploading a big pile takes seconds, and until now those
  // seconds were spent still sitting on the Sell tab with the listings in
  // view. Parking a job-less entry flips straight to the batch screen, which
  // shows "Uploading your photo pile…" until the id arrives. Not persisted —
  // there is no job to resume yet.
  const beginBulk = useCallback(() => {
    setActiveBulk({ jobId: null });
    setView("new");
  }, []);
  // The pile of a batch whose upload never got off the ground. The uploader
  // unmounts the moment the batch screen takes over, so without handing the
  // photos back the seller would return to an empty drop zone and have to
  // pick every one of them again.
  const [bulkRetry, setBulkRetry] = useState(null); // { files, removeBg, notes }
  const clearBulkRetry = useCallback(() => setBulkRetry(null), []);

  // Job finished: stop persisting (a reload shouldn't restore a done batch) but
  // keep it in memory so the results stay on screen until the user moves on.
  // Marking it done is what stops the shell's banner from claiming the batch is
  // still processing for the rest of the session — it only knew "a batch
  // exists", so a finished one kept its spinner on every screen until the
  // seller reopened the queue and exited it.
  //
  // `itemIds` are the sessions the batch drafted, when the caller has them
  // (the queue screen's status, or the full status the heartbeat fetches
  // once at the end). They are what lets the finished banner retire itself
  // below, once every one of them has been listed.
  const bulkSettled = useCallback((itemIds) => {
    const ids = Array.isArray(itemIds) ? itemIds.filter(Boolean) : null;
    setActiveBulk((b) => {
      if (!b) return b;
      // Already settled on the same items: hand back the SAME object. A new
      // one is a state change every reader of this context sees, and the
      // batch screen re-settles its job every time it mounts — which is
      // every time the seller comes back from the editor. NewListing reads
      // the pending listings-jump on exactly that change, so a re-settle
      // that changed nothing was enough to decide the seller had asked for
      // the lists and throw them off the batch screen they had just
      // returned to.
      if (b.done && (!ids || sameIds(b.itemIds, ids))) return b;
      return { ...b, done: true, itemIds: ids || b.itemIds || null };
    });
    clearAccountLocal(userNow.current?.id, "bulk");
    clearLocal("bulk");
  }, []);
  const clearBulk = useCallback(() => {
    setActiveBulk(null);
    clearAccountLocal(userNow.current?.id, "bulk");
    clearLocal("bulk");
  }, []);

  // ---------- the account this device's data is read for ----------
  // Only an account the SERVER confirmed: one merely assumed while the
  // server cannot be asked is shown, but nothing of theirs is read back from
  // the device for it -- if the session turns out to have ended, that would
  // be the same leak as never clearing it.
  const confirmedId = authStatus === "ready" && user && user.id !== undefined
    && user.id !== null ? user.id : null;
  // What this device kept for the seller comes back the moment they are
  // confirmed: the batch they had running, and -- when their session ran out
  // under them -- the screen they were on. Adjusted during render, like the
  // metrics reset above, so the batch screen and the banner are right in the
  // first frame that has the seller in it rather than one commit later.
  const [adoptedId, setAdoptedId] = useState(null);
  if (confirmedId !== adoptedId) {
    setAdoptedId(confirmedId);
    if (confirmedId !== null) {
      const saved = readSavedBulk(confirmedId);
      // A batch already on screen (one being uploaded right now) wins.
      if (saved) setActiveBulk((b) => b || saved);
      const resume = readResume(confirmedId);
      if (resume?.view) setView(resume.view);
    }
  }
  // ...and what goes with a confirmed seller that writes to the device, so
  // waits for the commit. Declared ahead of the record's own write below,
  // because it reads the record as it was: who this device had BEFORE.
  useEffect(() => {
    if (confirmedId === null) return;
    const before = readAccountRecord();
    // A different seller from the one this device last had (or one nobody
    // can vouch for): what the last one left under device keys goes, and so
    // does everything under any other account.
    if (!before || before.id !== confirmedId) forgetUnscopedAccountData();
    // The device's note of an AI yes was the last seller's, not this one's
    // (lib/aiConsent; the account's own answer is on the server). Only on a
    // known different seller: a first launch has no one else to have said it.
    if (before && before.id !== confirmedId) forgetAiConsent();
    forgetOtherAccounts(confirmedId);
    throughSeam(() => editJournalSeam.accountConfirmed(confirmedId, {
      isOpen: (listingId) => sessionNow.current?.sessionId === listingId,
    }));
    // Back where their session ran out: the screen came back with the
    // account (above), and the listing that was open on it opens again --
    // quietly, since it may have been deleted from another device meanwhile,
    // and a failure to reopen it is not something they asked for.
    const resume = readResume(confirmedId);
    clearAccountLocal(confirmedId, "resume");
    if (resume?.listingId) openListing(resume.listingId, { quiet: true });
  }, [confirmedId, openListing]);
  useEffect(() => {
    if (confirmedId !== null) rememberAccount(user);
  }, [confirmedId, user]);
  // For the shell putting the screen back after a reload (shell-nav SH-13):
  // reopen the listing that was open, once the server has confirmed the
  // seller it was open for. Quietly, because it may have been deleted from
  // another device meanwhile; and not at all when a different seller is
  // confirmed, or the seller has opened something else while the launch was
  // still asking. `account` is the seller id the shell saved with the
  // listing (leave it out to accept whoever is confirmed). A later call
  // replaces an earlier one that has not run yet.
  const pendingRestore = useRef(null);
  const [restoreAsks, setRestoreAsks] = useState(0);
  const restoreListing = useCallback((id, { account } = {}) => {
    if (!id) return;
    pendingRestore.current = {
      id, account: account ?? null, opened: openRequest.current,
    };
    setRestoreAsks((n) => n + 1);
  }, []);
  useEffect(() => {
    const want = pendingRestore.current;
    if (!want || confirmedId === null) return;
    pendingRestore.current = null;
    if (want.account !== null && String(want.account) !== String(confirmedId)) return;
    if (openRequest.current !== want.opened) return;   // they opened something else
    openListing(want.id, { quiet: true });
  }, [confirmedId, restoreAsks, openListing]);
  // The jobs the seller had running when the app last went (readImportJob,
  // readSplitJobs), watched again now that the server says it is them.
  // Running this again -- the server reachable again, a callback renewed --
  // finds them already watched, or finished and crossed off.
  useEffect(() => {
    if (confirmedId === null) return;
    const importJob = readImportJob(confirmedId);
    if (importJob) resumeImport(confirmedId, importJob);
    else clearAccountLocal(confirmedId, "import");
    const splits = readSplitJobs(confirmedId);
    writeSplitJobs(confirmedId, splits);   // without the ones too old to matter
    splits.forEach((s) => followSplit(confirmedId, s.jobs));
  }, [confirmedId, resumeImport, followSplit]);
  // A running batch is watched from the SHELL, not only from the queue screen.
  // The queue polls the full status while it's open, but a seller who walks
  // away from it (Home, Listings, a reload that lands elsewhere) left nothing
  // watching — so a batch that finished server-side was never marked done and
  // the banner kept claiming it was processing for the rest of the session.
  // This is the cheap items-free poll: a heartbeat whose only job is to settle
  // the batch and refresh Drafts when it ends.
  useEffect(() => {
    const jobId = activeBulk?.jobId;
    if (!jobId || activeBulk?.done) return undefined;
    let timer;
    let stopped = false;
    let misses = 0;
    let fails = 0;
    // Off screen the heartbeat stops: nobody is looking at the banner, and on
    // a phone every beat wakes the radio. It beats again the moment the app
    // is back (onReturn below) rather than up to a beat later.
    let resting = false;
    const tick = async () => {
      if (stopped) return;
      if (appAway()) { resting = true; return; }
      try {
        const j = await api(`/api/bulk/status/${jobId}/brief`);
        misses = 0;
        fails = 0;
        if (stopped) return;
        // A batch that has stopped to ask the seller what its items are is
        // not "processing", and saying so is the whole reason this is read
        // from every screen. A batch that is working finishes on its own; one
        // that is waiting waits forever, so a seller who walked away has to
        // be told it is their turn. The SAME object is handed back when
        // nothing changed — see bulkSettled for what a fresh identity here
        // costs every reader of this context.
        setActiveBulk((b) => {
          if (!b || b.jobId !== jobId) return b;
          const awaiting = j.phase === "awaiting_notes";
          return !!b.awaiting === awaiting ? b : { ...b, awaiting };
        });
        if (j.done) {
          // One full read at the end, for the drafted session ids: the brief
          // deliberately leaves them out on every other tick.
          let ids = null;
          try {
            const full = await api(`/api/bulk/status/${jobId}`);
            ids = (full.items || []).map((it) => it.session_id);
          } catch { /* the banner keeps its X */ }
          if (stopped) return;
          bulkSettled(ids);
          loadListings({ quiet: true });
          // A pile uploaded for the device has its photos waiting now, in
          // each item's own session.
          cutoutQueue.refresh();
          return;  // settled — the effect tears itself down on the state change
        }
      } catch (e) {
        // Only a job the server truly has no record of ends the watch, and
        // only after a second look: a 404 on a blip (an auth hiccup mid-batch)
        // must not declare a running batch finished. Everything else is worth
        // retrying — the batch is still running, and this heartbeat is the only
        // thing that will notice it finish while the queue screen is closed.
        // `e.status`, not the message, which carries the server's sentence
        // and never the number: read off the message, a forgotten job never
        // settled, and the banner said "processing" for as long as the tab
        // stayed open.
        if (e.status === 404) misses += 1;
        fails += 1;
        if (misses >= 2) {
          if (!stopped) bulkSettled();
          return;
        }
      }
      // Back off while the server is unreachable so a dropped connection
      // doesn't mean a request every 5 seconds for as long as the tab is open.
      if (!stopped) timer = setTimeout(tick, fails ? 15000 : 5000);
    };
    const onReturn = () => {
      if (!resting || appAway()) return;
      resting = false;
      clearTimeout(timer);
      tick();
    };
    timer = setTimeout(tick, 5000);
    document.addEventListener("visibilitychange", onReturn);
    const offForeground = onForeground(onReturn);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onReturn);
      offForeground();
    };
  }, [activeBulk, bulkSettled, loadListings, cutoutQueue]);

  // The finished banner retires itself once there is nothing left to review:
  // every item the batch drafted has been listed (or sold, ended, put in
  // inventory), and none is still a draft. "Every item is saved to Drafts —
  // tap to review the results" sat on every screen after a seller had listed
  // the whole batch, until they found the X. A batch that drafted nothing
  // that went anywhere keeps its banner, and its way back to the errors.
  useEffect(() => {
    const ids = activeBulk?.done ? activeBulk.itemIds : null;
    if (!ids || !ids.length || !listingsState.loaded) return;
    const byId = new Map(listingsState.items.map((it) => [it.id, it]));
    if (ids.some((id) => byId.has(id) && isDraft(byId.get(id)))) return;
    if (!ids.some((id) => byId.has(id))) return;  // nothing landed: keep the way back
    clearBulk();
  }, [activeBulk, listingsState, clearBulk]);

  // The whole bulk upload — screen flip first, then the slow part. It lives
  // here rather than in the uploader because that flip unmounts the uploader
  // while the downscale + POST are still running.
  // `cutMode` is how the backgrounds come off, when they do: "device" (on
  // this phone or browser, free -- asked for as remove_bg=false plus
  // cutout=device, so none of the cloud's gates apply) or "cloud"/"" for
  // Photoroom as before.
  // `cardScan` is the Card Scanner's account of the pile (lib/cards.scanUpload:
  // which photo is which face of which card), sent as the `card_scan` field so
  // the server pairs the photos by what the seller did instead of sorting
  // them by eye. Empty for every pile that was not scanned.
  //
  // Each pile carries a client reference, and a retry of the SAME pile (the
  // same photos, which is what the retry the failure offers is) carries the
  // same one: an upload whose answer was lost may have started a batch, and
  // the reference is how the server can tell the retry from a second batch.
  const lastPile = useRef(null);   // { files: [File], ref }
  const runBulkUpload = useCallback(async (files, removeBg, notes = "", cutMode = "",
    cardScan = "") => {
    const pile = files.map((f) => f.file);
    const prev = lastPile.current;
    const clientRef = prev && prev.files.length === pile.length
      && prev.files.every((f, i) => f === pile[i]) ? prev.ref : newClientRef();
    lastPile.current = { files: pile, ref: clientRef };
    beginBulk();
    // A sign-out during the upload (minutes, on a phone) has already cleared
    // the batch; the last seller's job must not come back as the next one's.
    const gen = signOuts.current;
    try {
      const prepped = await downscaleAllForUpload(files.map((f) => f.file));
      const fd = new FormData();
      prepped.forEach((f) => fd.append("files", f));
      const device = removeBg && cutMode === "device";
      fd.append("remove_bg", removeBg && !device ? "true" : "false");
      if (device) fd.append("cutout", "device");
      // The seller's hints about what is in the pile — what to expect and how
      // many items. Sent even when empty so the field is always present.
      fd.append("notes", notes || "");
      fd.append("client_ref", clientRef);
      if (cardScan) fd.append("card_scan", cardScan);
      const { job_id } = await api("/api/bulk/upload",
        // A whole batch of photos over a phone connection: minutes, legitimately.
        { method: "POST", body: fd, timeoutMs: UPLOAD_TIMEOUT_MS });
      files.forEach((f) => URL.revokeObjectURL(f.url));
      lastPile.current = null;
      if (gen !== signOuts.current) return;
      startBulk(job_id);
    } catch (e) {
      if (gen !== signOuts.current) return;
      // Back to the uploader with the pile intact, so retrying is one click —
      // the notes with it, or the seller retypes every hint they just wrote.
      setBulkRetry({ files, removeBg, notes, cutMode, cardScan });
      clearBulk();
      // A lost answer is not a failed upload: the batch may be running. Not
      // "check Drafts", though: a new batch stops to ask the seller about
      // the pile before it drafts anything, and without the job id that
      // question cannot be shown here, so Drafts would stay empty and read
      // as "it failed" -- the very cue to upload a second, paid-for batch.
      toast(e.unknownOutcome
        ? "We couldn't confirm the upload went through. It may have started "
          + "anyway, so uploading this pile again could start a second batch "
          + "of the same photos."
        : `Bulk upload failed: ${e.message}`,
      { kind: e.unknownOutcome ? "warning" : "error" });
    }
  }, [beginBulk, startBulk, clearBulk, toast]);

  // ---------- signing out ----------
  // Signing out has to take the SESSION with it, not just the name in the
  // sidebar. Clearing `user` alone was the whole of logout, and everything one
  // account's sign-in had loaded stayed exactly where it was: their store on
  // the dashboard, their sold alerts in the bell, their eBay username in
  // Settings, their token balance in the TopBar, a batch of their photos still
  // running. On a shared machine the next person saw all of it.
  //
  // The clears are SYNCHRONOUS, in the same commit that drops the user, rather
  // than left to the refetches the `user` change kicks off. Those refetches are
  // the wrong instrument twice over: they land a commit or more later, so the
  // previous seller's listings stay on screen — and clickable — in between; and
  // the ones that keep their previous value on failure (loadListings' catch
  // does exactly that) never clear it at all in the case that matters most, a
  // network that has just taken the session away.
  //
  // It sits this far down the file so it can name each of those caches without
  // a forward reference. That is not only a temporal-dead-zone question — the
  // React Compiler's analysis of this component degraded when it read the
  // clears above their own declarations, and five unrelated effects quietly
  // stopped being checked for cascading setState. Keep it below the state it
  // resets; it is wired into the context at the bottom like everything else,
  // so its position in the file costs nothing.
  // The local half of signing out: every cache that belongs to one account.
  //
  // Split out because there are several ways a session ends and only one of
  // them has a server to tell. `logout` below asks first; the session-expiry
  // handler cannot, because the session it would be ending is the one that
  // just refused a request. They differ in what happens to what this DEVICE
  // keeps for the seller (lib/localPrefs, the edit journal):
  //
  //   a sign-out (and the account deleted, which calls this bare)
  //       everything of theirs goes: their keys, the record of who was
  //       signed in, and the seller data still kept under device keys
  //   { expired: true }
  //       theirs is KEPT, with a note of the screen and listing they were
  //       on, for the same seller signing back in (owner decision 4); it goes
  //       the moment somebody else is confirmed instead
  //   { switched: true }
  //       the server named a different account with no sign-out between;
  //       the old one's device data goes when the new one is adopted
  //
  // Memory is cleared the same way in all three: nothing of one seller's is
  // ever on screen with nobody, or somebody else, signed in.
  const clearSignedInState = useCallback((opts) => {
    const expired = opts?.expired === true;
    const switched = opts?.switched === true;
    const account = opts?.account || userNow.current;
    const id = account && account.id !== undefined ? account.id : null;
    if (expired) {
      if (id !== null) {
        writeAccountLocal(id, "resume", JSON.stringify({
          view: viewNow.current,
          listingId: sessionNow.current?.sessionId || null,
          at: Date.now(),
        }));
        markAccountEnded(id);
      }
      // The edit journal keeps this account's entries: nothing to call.
    } else if (!switched) {
      throughSeam(() => editJournalSeam.signedOut(id));
      if (id !== null) forgetAccount(id);
      forgetUnscopedAccountData();
      forgetAiConsent();
      clearLocal(ACCOUNT_RECORD);
    }
    const reason = expired ? "expired" : switched ? "switched" : "signed-out";
    sessionEndListeners.forEach((fn) => throughSeam(() => fn({ reason, accountId: id })));
    // The native shell's bearer token (a no-op on the web). Not on a switch:
    // the session in use is the NEW account's.
    if (!switched) storeToken(null);
    setUser(null);
    afterLogin.current = null; // nothing to resume into a session that ended
    // Answers still on their way belong to the session that just ended. Each
    // of these reads already lets only its newest request land; a sign-out
    // counts as newer, so the last seller's sales, or a listing they tapped
    // open, cannot arrive after them.
    signOuts.current += 1;
    saleEventsRequest.current += 1;
    openRequest.current += 1;
    listingsRequest.current += 1;

    // Every cache below is one account's.
    setListingsState(NO_LISTINGS);
    setSession(null);
    setSkippedDraftIds(new Set());
    setNotifications(NO_NOTIFICATIONS);
    setMessages(NO_MESSAGES);
    setActiveConversationId(null);
    setMessageSource("");
    setThreads({});
    setEbay(NO_EBAY);
    setBgRemoval(NO_BG_REMOVAL);
    // A device queue working through the previous seller's photos stops.
    cutoutQueue.reset();
    setPoliciesData(null);
    // Read once and only while empty, so left alone the next seller would be
    // offered these shelves and this Etsy shop as their own.
    setStoreCategoriesData(null);
    setEtsyShop(null);
    setDraftSelection({});
    setLiveSelection({});
    setMarketplaces([]);
    setStoreSync(NO_STORE_SYNC);
    setTokens((t) => ({ ...t, total: 0 })); // balance is theirs; the catalog isn't
    // The store mirror imports once per app session and latches to say so, and
    // the status re-check throttles on when it last ran. Left alone, the next
    // person to sign in on this tab would get neither: their store would never
    // import, because someone else's already had.
    syncedOnce.current = false;
    lastReconcile.current = 0;

    // Dialogs and screens belonging to the session that just ended. The batch
    // leaves the screen with its seller; where it is kept on the device is
    // decided above.
    setTokensOpen(false);
    setBulkRetry(null);
    lastPile.current = null;   // the last pile's photos, held for its retry
    setActiveBulk(null);
    setListingsTab("active");
    // The grid the next person sees is the whole store, not the last one's
    // cut of it — and their saved views are theirs, not the strip left over
    // from the account that just signed out.
    setFilters(EMPTY_FILTERS);
    setSavedViews(NO_SAVED_VIEWS);
    setSaleEvents(NO_SALE_EVENTS);
    saleEventsFreshUntil.current = 0;
    setManageSection("listings");
    listingsJumpRef.current = null;

    // ...and land where signing back in is the obvious next move. There is no
    // separate /login route to send anyone to — the sign-in prompt IS a dialog
    // over the shell — so "back to the login screen" means the dashboard in its
    // signed-out state with that prompt already open. Logging out from the Sell
    // screen used to leave the seller sitting in an editor they no longer had
    // an account for. (An expired session comes back to its screen when the
    // same seller signs in again: the note above, read by the adoption.)
    setView("dashboard");
    if (!switched) setAuthOpen(true);

    loadEbayStatus();
    loadBgRemovalStatus();
  }, [loadEbayStatus, loadBgRemovalStatus, cutoutQueue, setUser]);
  useEffect(() => { endSession.current = clearSignedInState; }, [clearSignedInState]);

  const logout = useCallback(async () => {
    const who = userNow.current;
    // Edits that have not reached the server yet live only on this device
    // (the edit journal), and a sign-out deletes them. That is the one thing
    // here that cannot be undone, so it is asked about rather than done.
    const unsent = who
      ? Number(await throughSeam(() => editJournalSeam.unsentCount(who.id))) || 0
      : 0;
    if (unsent > 0) {
      const leave = await confirm({
        title: "Sign out and delete unsent changes?",
        message: `Changes to ${unsent} listing${unsent === 1 ? "" : "s"} haven’t `
          + "reached the server yet. Signing out deletes them from this device.",
        confirmLabel: "Sign out and delete",
        cancelLabel: "Stay signed in",
        danger: true,
      });
      if (!leave) return;
    }
    // Best effort, and first: the cookie is the server's to clear, and once
    // the state below is gone there is nothing left to send it with. Bounded
    // tightly, though — under the default 90 s deadline a dead connection
    // left "Log out" doing nothing visible while the old account stayed on
    // screen; a sign-out has to feel immediate whatever the network is doing.
    try { await api("/api/auth/logout", { method: "POST", timeoutMs: 5000 }); } catch (e) {}
    clearSignedInState({ account: who });
  }, [clearSignedInState, confirm]);

  // A request refused because the session is gone — expired, or cancelled
  // from another device by "Sign out everywhere" (see lib/api.js, which
  // dispatches this from the one place every request passes through).
  //
  // Without it the revocation worked and the app never noticed: the cached
  // account stayed on screen above a store that would not load, with no
  // prompt to sign in and nothing saying why. On a shared machine that is
  // also someone else's data still rendered.
  //
  // What the seller had is kept on the device for them (see
  // clearSignedInState): signing back in as the same account brings back the
  // screen, the open listing and a running batch, and the edit journal keeps
  // what they typed. Somebody else signing in gets none of it.
  useEffect(() => {
    const onExpired = () => {
      // A dashboard fires half a dozen requests at once and every one of them
      // 401s. Claimed on the spot rather than on the next render, so the
      // clear runs once and the seller gets one sentence rather than six.
      const who = userNow.current;
      if (!who) return;
      userNow.current = null;
      clearSignedInState({ expired: true, account: who });
      toast(EXPIRED_MESSAGE, { kind: "warning" });
    };
    window.addEventListener("auth:expired", onExpired);
    return () => window.removeEventListener("auth:expired", onExpired);
  }, [clearSignedInState, toast]);

  // ---------- OAuth redirect landing (eBay + generic marketplaces) ----------
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const e = params.get("ebay");
    if (e === "connected") {
      // Name the account. "eBay connected!" is equally true of the wrong
      // store, and eBay can hand back whichever account the browser was
      // already signed in to — so the seller needs to see WHICH one before
      // its listings start showing up.
      const who = params.get("as");
      toast(who
        ? `Connected to eBay as @${who}. You can now publish real listings.`
        : "eBay connected! You can now publish real listings.",
        { kind: "success" });
    }
    else if (e === "error") toast(EBAY_CONNECT_ERRORS[params.get("why")] || EBAY_CONNECT_ERRORS.unknown, { kind: "error" });
    // Generic marketplaces land on ?connected=etsy / ?connect_error=etsy, or
    // ?connect_pending=etsy when the marketplace hasn't cleared this seller's
    // shop yet (Etsy's app-tier wall) and we turned them back at the door
    // rather than letting the marketplace refuse them off-site.
    const ok = params.get("connected");
    const bad = params.get("connect_error");
    const pending = params.get("connect_pending");
    const label = (k) => k ? k.charAt(0).toUpperCase() + k.slice(1) : "";
    if (ok) {
      toast(`${label(ok)} connected! You can now cross-post listings there.`, { kind: "success" });
      // Re-read the roster so the new connection shows in Settings. Nothing is
      // written synchronously: loadMarketplaces only calls setState after its
      // fetch resolves, and this effect reads the URL once on mount.
      loadMarketplaces();
    } else if (pending) {
      // Not "try again" — trying again cannot work until they clear the shop.
      // Deliberately vaguer than the roster's per-marketplace note, which is
      // the one that knows whether the app is unapproved or approved with the
      // seats already taken: this line has only the marketplace's name.
      toast(`${label(pending)} hasn't opened this app up to your shop yet. `
        + `Cross-posting switches on as soon as they do — nothing for you to do.`,
        { kind: "warning" });
      // The roster is what disables the button; this landing means theirs was
      // stale, so refresh it before they click again.
      loadMarketplaces();
    } else if (bad) {
      toast(`${label(bad)} connection failed. Please try again.`, { kind: "error" });
    }
    // The state stays: it is where the screen history lives (lib/back).
    if (e || ok || bad || pending) history.replaceState(history.state, "", window.location.pathname);
  }, [toast, loadMarketplaces]);

  // ---------- token purchase redirect landing ----------
  // Stripe Checkout sends the buyer back with ?tokens=success&session_id=…;
  // confirm credits the pack even if the webhook hasn't landed (idempotent
  // server-side, so webhook + confirm can both run).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const t = params.get("tokens");
    if (!t) return;
    history.replaceState(history.state, "", window.location.pathname);
    if (t === "cancelled") { toast("Purchase cancelled — no charge was made."); return; }
    if (t !== "success") return;
    const sessionId = params.get("session_id") || "";
    (async () => {
      try {
        const res = await api(`/api/tokens/confirm?session_id=${encodeURIComponent(sessionId)}`);
        toast(`Payment received — ${res.tokens} tokens added to your account!`, { kind: "success" });
      } catch (e) {
        toast(`Purchase confirmation is still processing: ${e.message}`, { kind: "warning" });
      }
      loadTokens();
    })();
  }, [toast, loadTokens]);

  // Any AI call that 402s for tokens pops the buy dialog (see lib/api.js).
  // Opening it is enough: TokensDialog re-reads the balance as it opens, and
  // reading it here as well was the same /api/tokens request twice.
  useEffect(() => {
    const onNeeded = () => setTokensOpen(true);
    window.addEventListener("tokens:needed", onNeeded);
    return () => window.removeEventListener("tokens:needed", onNeeded);
  }, []);

  // Refresh the balance when the app comes back. In the native shell a
  // token purchase happens in the system browser (App Store rules), so the
  // moment of return IS the moment the balance changed; on the web it just
  // keeps a long-lived tab honest. Not on every flick between apps, though:
  // a balance read in the last half minute is still the balance.
  useEffect(() => {
    const refresh = oneAtATime(() => {
      if (appAway()) return undefined;
      if (Date.now() - tokensReadAt.current < TOKENS_FRESH_MS) return undefined;
      return loadTokens();
    });
    document.addEventListener("visibilitychange", refresh);
    const offForeground = onForeground(refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      offForeground();
    };
  }, [loadTokens]);

  // Boot: what the shell needs before the first screen can be honest. Each
  // writes state only after its fetch resolves, so nothing here renders twice
  // in a row; the deps are stable callbacks, so it runs once. All of them keep
  // what they had when they fail -- loadAuth included, which says
  // "unreachable" rather than "signed out" when /api/auth/me goes unanswered
  // (and is asked again, below). The marketplace roster is the account
  // effect's: asking it here as well was the same request twice per launch.
  useEffect(() => {
    loadHealth();
    loadAuth();
    loadEbayStatus();
    loadBgRemovalStatus();
  }, [loadHealth, loadAuth, loadEbayStatus, loadBgRemovalStatus]);

  // Not able to ask who is signed in: keep asking. On a backoff while the app
  // is on screen (2 s, 5 s, 15 s, then every 30 s), and at once when anything
  // says the answer may have changed -- the network coming back, a request
  // getting through, the app coming back to the screen. A launch with no
  // reachable server used to ask once and never again, so a seller who opened
  // the app in a dead spot stayed "signed out" after the signal returned.
  useEffect(() => {
    if (authStatus !== "unreachable") return undefined;
    let timer = null;
    let tries = 0;
    let stopped = false;
    const ask = () => {
      if (stopped) return;
      clearTimeout(timer);
      loadAuth();
      later();
    };
    const later = () => {
      const wait = AUTH_RETRY_MS[Math.min(tries, AUTH_RETRY_MS.length - 1)];
      tries += 1;
      // Off screen, the wait just runs out: the return to the app asks.
      timer = setTimeout(() => { if (!appAway()) ask(); }, wait);
    };
    later();
    const offNetwork = onConnectivityChange((state) => { if (state !== "offline") ask(); });
    const offForeground = onForeground(ask);
    const onVisible = () => { if (!document.hidden) ask(); };
    window.addEventListener("online", ask);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      offNetwork();
      offForeground();
      window.removeEventListener("online", ask);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [authStatus, loadAuth]);

  // Back in the app after a real absence: ask again who is signed in. A
  // session that ended meanwhile (signed out everywhere from a laptop, or
  // simply run out) is found now, with the sign-in form, instead of at the
  // seller's next save, as a failure. The same account answering keeps the
  // same `user` (see loadAuth), so this costs one small request, not a reload.
  useEffect(() => {
    if (authStatus !== "ready" || !user) return undefined;
    let leftAt = appAway() ? Date.now() : 0;
    const offBackground = onBackground(() => { leftAt = Date.now(); });
    const offForeground = onForeground(() => {
      if (leftAt && Date.now() - leftAt >= AUTH_RECHECK_AWAY_MS) loadAuth();
      leftAt = 0;
    });
    return () => { offBackground(); offForeground(); };
  }, [authStatus, user, loadAuth]);

  // The account's reads, whenever the account changes (sign-in, sign-out,
  // the server confirming who was only assumed): the listings, the
  // marketplace roster and the token balance. The balance also refreshes
  // when its dialog opens.
  // loadListings does flip `loading` synchronously — that is the point of the
  // spinner, and it settles in the same fetch that clears it. It depends on
  // `user`, which it never writes, so there is no cascade: one render to show
  // the skeletons, one when the data lands.
  //
  // At launch these go out before /api/auth/me has answered -- on the web
  // with the session cookie, so they are already the seller's reads. When
  // the first answer then names a seller, they are waited on, not repeated:
  // the listings page is asked again only if it came back signed out (the
  // two answers raced a sign-in), the other two only if they failed.
  useEffect(() => {
    const wave = bootReads.current;
    if (!user) {
      bootReads.current = {
        forAccount: null,
        listings: loadListings({ quiet: true }),
        marketplaces: loadMarketplaces(),
        tokens: loadTokens(),
      };
      return;
    }
    bootReads.current = null;
    if (wave && wave.forAccount === user.id) {
      wave.listings.then((r) => { if (r === false || (r && !r.authed)) loadListings({ quiet: true }); });
      wave.marketplaces.then((ok) => { if (!ok) loadMarketplaces(); });
      wave.tokens.then((ok) => { if (!ok) loadTokens(); });
      return;
    }
    loadListings({ quiet: true });
    loadMarketplaces();
    loadTokens();
  }, [user, loadListings, loadMarketplaces, loadTokens]);

  // The saved views belong to the account, so they are fetched with it and
  // never for a visitor who isn't signed in — /api/listing-views 401s, and a
  // refused request is not a strip worth drawing.
  useEffect(() => {
    if (user) loadSavedViews();
  }, [user, loadSavedViews]);

  // eBay views/watchers/offers for live listings (best-effort; empty until
  // eBay is connected and the analytics scope granted). Refreshes as the live
  // set changes. Signed out / disconnected is handled during render above
  // (the state is cleared there), so this effect only ever fetches.
  //
  // Not before the listings have landed: until then the live set is empty
  // and only LOOKS like a change when the page arrives, so a launch read the
  // seller's metrics twice -- a full sweep of their eBay account each time.
  const listingsLoaded = listingsState.loaded;
  useEffect(() => {
    if (listingsLoaded) loadMetrics();
  }, [loadMetrics, liveListingKey, listingsLoaded]);

  // The passive half, and the one the pending-offer badge rests on. The app
  // READS offers; eBay answers them — the badge's own tooltip sends the seller
  // there to accept, counter or decline — so the moment they come back is the
  // moment what we hold is most likely to be wrong. Nothing else asks again:
  // the numbers arrive with the grid and, until this existed, stayed exactly
  // as they were for the life of the tab, so a declined offer kept its badge
  // (and a sold-out watcher count its watchers) until a reload.
  //
  // Gated on the freshness window, so flicking between two tabs is not an
  // eBay call each time; hidden tabs don't ask at all. Same shape as the
  // listings refresh above, which is what makes the two agree about the store
  // a card is drawn from.
  useEffect(() => {
    if (!metricsLive) return undefined;
    const refreshIfStale = () => {
      if (document.hidden) return;
      if (Date.now() < metricsFreshUntil.current) return;
      loadMetrics();
    };
    document.addEventListener("visibilitychange", refreshIfStale);
    window.addEventListener("focus", refreshIfStale);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfStale);
      window.removeEventListener("focus", refreshIfStale);
    };
  }, [metricsLive, loadMetrics]);

  // Which card is in which sale — joined here once, so the grid, the bulk bar
  // and the filters all read the same answer (lib/saleEvents.saleIndex).
  const saleByListing = useMemo(
    () => saleIndex(saleEvents.items, listingsState.items),
    [saleEvents.items, listingsState.items]);

  const value = useMemo(() => ({
    dark, toggleDark,
    view, setView, listingsTab, setListingsTab, openListings, listingsJumpRef,
    settingsSection, openSettings, clearSettingsSection,
    listingsLayout, setListingsLayout,
    listingsMarket, setListingsMarket, liveSelection, setLiveSelection,
    listingsSort, setListingsSort, manageSection, setManageSection,
    saleEvents, loadSaleEvents, adoptSaleEvents, saleByListing,
    listingFilters, setListingFilters, clearListingFilters,
    savedViews, saveListingView, deleteListingView,
    applyListingView,
    health,
    user, setUser, authStatus, authOpen, setAuthOpen, authMode, setAuthMode, openAuth, afterLogin,
    loadAuth, logout, clearSignedInState,
    isSuperadmin,
    ebay, loadEbayStatus, canPublishLive,
    bgRemoval, loadBgRemovalStatus, cutoutQueue,
    marketplaces, loadMarketplaces, connectedMarketplaces,
    etsyOptions, loadEtsyOptions,
    tokens, tokensOpen, setTokensOpen, loadTokens,
    notifications, loadNotifications, markNotificationsRead,
    messages, loadMessages, threads, sendMessage,
    activeConversationId, openConversation, openMessages,
    messageSource, setMessageSource,
    policiesData, setPoliciesData,
    storeCategoriesData, setStoreCategoriesData,
    draftSelection, setDraftSelection,
    listingsState, loadListings, loadMoreListings, patchListing,
    invalidateListings,
    metricsById, metricsStatus, loadMetrics,
    storeSync, syncStore,
    session, setSession, currentSession, startNew, openListing, deleteListing, bulkDeleteListings,
    duplicateListing, splitListing, restoreListing,
    rotateListingPhoto,
    skippedDraftIds, toggleSkipDraft,
    activeBulk, startBulk, bulkSettled, clearBulk, runBulkUpload,
    bulkRetry, clearBulkRetry,
  }), [
    dark, toggleDark, view, listingsTab, openListings, health, user, setUser, authStatus,
    authOpen, authMode, openAuth,
    settingsSection, openSettings, clearSettingsSection,
    isSuperadmin,
    listingsLayout, setListingsLayout,
    listingsMarket, setListingsMarket, liveSelection,
    listingsSort, setListingsSort, manageSection, setManageSection,
    saleEvents, loadSaleEvents, adoptSaleEvents, saleByListing,
    listingFilters, setListingFilters, clearListingFilters,
    savedViews, saveListingView, deleteListingView,
    applyListingView,
    loadAuth, logout, clearSignedInState, ebay, loadEbayStatus, canPublishLive, policiesData,
    bgRemoval, loadBgRemovalStatus, cutoutQueue,
    etsyOptions, loadEtsyOptions,
    storeCategoriesData, draftSelection,
    marketplaces, loadMarketplaces, connectedMarketplaces,
    tokens, tokensOpen, loadTokens,
    notifications, loadNotifications, markNotificationsRead,
    messages, loadMessages, threads, sendMessage,
    activeConversationId, openConversation, openMessages,
    messageSource,
    listingsState, loadListings, loadMoreListings, patchListing,
    invalidateListings,
    metricsById, metricsStatus, loadMetrics,
    storeSync, syncStore,
    session, currentSession, startNew, openListing,
    deleteListing, bulkDeleteListings, duplicateListing, splitListing, restoreListing,
    rotateListingPhoto,
    skippedDraftIds, toggleSkipDraft,
    activeBulk, startBulk, bulkSettled, clearBulk, runBulkUpload,
    bulkRetry, clearBulkRetry,
  ]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside <AppProvider>");
  return ctx;
}
