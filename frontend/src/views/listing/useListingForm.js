import {
  useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore,
} from "react";
import {
  api, pollJob, postJson, patchJson, downscaleAllForUpload, UPLOAD_TIMEOUT_MS,
} from "@/lib/api";
import { AUTOSAVE_FIELDS, changedFields, fieldLabel, same, wire } from "@/lib/fieldDiff";
import {
  GUEST, getEdit, journalHolds, onJournalChange, putEdit, removeEdit, resumeAccount,
} from "@/lib/editJournal";
import { onBackground, onForeground } from "@/lib/appLifecycle";
import { connectivity, onConnectivityChange } from "@/lib/connectivity";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { once } from "@/lib/utils";
import { turnedUprightMessage } from "@/lib/turnedUpright";
import { createPhotoSync, sameList } from "./photoSync";
import {
  descriptorsFor, fitDescriptors, nearestCondition, sameDescriptors,
} from "@/lib/conditions";
import {
  attemptInDoubt, checkPublish, publishListing, usePublishTargets, fixTargetFor,
  outcomeUnknown, UNCONFIRMED_PUBLISH,
} from "./publishShared";
import { blockersFor, weightOz } from "./blockers";
import {
  specificRowIndex, specificValues,
  toggleSpecificValue as toggleValue,
} from "./specifics";

/* All state + actions for the listing workflow. The form object mirrors the
   backend Listing model; item_specifics stays the single source of truth for
   both the free-form rows and the category-required aspect fields. */

/* THE SAVE CONTRACT -- what the editor's frame draws the save state from.

   A draft saves itself: AUTOSAVE_DELAY_MS after the last keystroke the
   fields that differ from the server's copy go out as one PATCH, each with
   the value this editor believed the server held (`_base`, audit section
   5.4; today's server ignores it, a checking one refuses to overwrite a
   field that moved). Every edit is also written down on the device at once
   (lib/editJournal) and taken out only when the server has acknowledged it,
   so a reload, a crash or the phone killing the app loses nothing; it is
   laid back when the listing next opens, or replayed by lib/editReplay.

   Read during render:

     saveStatus     "off" | "idle" | "dirty" | "saving" | "saved" | "error"
                    As it always was (tests pin it). "saved" only once the
                    server has answered 2xx for what the form shows; "off"
                    for a live or sold listing, and for a draft the server
                    says is live (409).
     saveProblem    null | "offline" | "server" | "refused" | "gone" | "live"
                    Why the last save did not land. offline: no answer at
                    all (no network, the server unreachable, or nothing
                    within AUTOSAVE_TIMEOUT_MS). server: a 5xx or 429. Both
                    retry by themselves, after AUTOSAVE_RETRY_MS in turn and
                    at once when the connection or the app comes back.
                    refused: a 400/413/422 (or 401), not retried until the
                    seller changes one of the fields it carried. gone: a
                    403/404, never retried; the edit stays on the device
                    until the seller discards it. live: a 409, the listing
                    is eBay's to update (Update Live Listing).
     saveReason     One sentence for the seller: what happened and what
                    happens next, including -- whenever the device could not
                    keep a copy -- that the changes exist only on this
                    screen. "" with nothing to say.
     retained       True while every unsent change is written down on the
                    device. False means a reload would lose them.
     editConflicts  [{ field, label, mine, theirs }]: fields this editor and
                    another device or tab both changed. Neither side is sent
                    or overwritten until the seller picks one; Publish is
                    refused while any stands. `mine` and `theirs` are wire
                    values (lib/fieldDiff.wire).
     saveView       The one state to draw, first match wins:
                      "conflict"  editConflicts is not empty
                                  -> "Conflict — review required" + Review
                      "failed"    saveProblem is server, refused, gone or
                                  live, or offline without `retained`
                                  -> "Unable to save" + Retry + saveReason
                      "offline"   saveProblem offline, `retained`
                                  -> "Offline — changes retained"
                      "saving"    unsent changes, or a save in flight
                                  -> "Saving…"
                      "saved"     -> "Saved"
                      null        nothing to draw (nothing typed yet; live
                                  and sold listings)

   Called:

     retrySave()              Send now, clearing the backoff (Retry).
     resolveEditConflict(field | [fields], "mine" | "theirs")
                              "theirs" puts the other device's value in the
                              form; "mine" sends this one, over theirs, with
                              `_base` = theirs.
     refreshFromServer()      Read the listing again and lay it under the
                              form (what the frame calls to "reopen" a draft
                              that went live elsewhere).
     closeEditor({ maxWaitMs = 2500 })
                              Done and Back. Writes the journal and starts
                              the save, and resolves AT ONCE when the device
                              holds the edit -- the save carries on, or is
                              replayed later. Only when the device could not
                              keep a copy does it wait, up to maxWaitMs.
                              Resolves { saved, retained }.
     flushSave()              Send now and wait for the answer, for callers
                              that need the server to have it before they
                              go on (the menu's restart, split, duplicate).
                              At most AUTOSAVE_TIMEOUT_MS per request.
     discardUnsaved()         The seller threw the edits away: nothing more
                              is sent, and the device forgets them.
*/

const EMPTY = {
  title: "", subtitle: "", brand: "", price: "", purchase_price: "",
  retail_price: "", quantity: 1,
  // What it ACTUALLY sold for (see models.Listing.sold_price) — eBay fills
  // this in from the transaction; the seller can correct it in the editor
  // when eBay never reported one. "" = unknown, not free.
  sold_price: "",
  listing_format: "FIXED_PRICE", auction_start_price: "", auction_duration: "DAYS_7",
  package_weight_lb: "", package_weight_oz: "",
  package_length_in: "", package_width_in: "", package_height_in: "",
  fulfillment_policy_id: "",
  category_suggestion: "", category_id: "", condition: "USED_GOOD",
  // The seller's own eBay Store shelf ("" = the top level of their store).
  store_category_id: "", store_category_name: "",
  // The second half of a trading card's condition (grading service, grade,
  // certification number -- or card condition); see lib/conditions.
  condition_descriptors: [],
  condition_description: "", description: "", item_specifics: [],
  promote: false, ad_rate_percent: 0,
  images: [], image_urls: [], currency: "USD", missing_info: [],
  // "ebay" for a listing imported from the seller's store (edits go back via
  // the Trading API); "" for one created here.
  source: "", sku: "", ebay_listing_id: "", view_url: "",
  // Marketplace-specific fields (their own editor cards) + per-marketplace
  // publish state (server-owned; carried through saves untouched).
  etsy: {
    taxonomy_id: 0, who_made: "", when_made: "", is_supply: false,
    materials: [], tags: [], shipping_profile_id: "", return_policy_id: "",
    readiness_state_id: "",
  },
  depop: { category: "", size: "" },
  marketplaces: {},
};

// Autosave waits this long after the last keystroke before it sends; a
// failed send is retried after each of these, in turn, then every 30
// seconds -- and at once when the connection or the app comes back.
export const AUTOSAVE_DELAY_MS = 1500;
export const AUTOSAVE_RETRY_MS = [2000, 5000, 15000, 30000];
// One save's deadline. The app-wide default (90 seconds) is sized for an
// image round trip; a save is a few hundred bytes, and a seller pressing
// Done behind a stalled one waited the whole 90 (audit ED-04). Past this a
// save counts as unanswered: offline, kept on the device, retried.
export const AUTOSAVE_TIMEOUT_MS = 15000;
// A phone picked up after this long off the screen asks the server what
// changed before the seller types over it.
export const STALE_AFTER_MS = 60000;
// Every browser caps what keepalive requests may carry, together, at 64 KB.
// A save bigger than this goes as an ordinary request.
const KEEPALIVE_MAX_CHARS = 60 * 1024;
// The stages the server refuses a background save at (main.py
// _PATCH_LIVE_STAGES).
const LIVE_STAGES = new Set(["published", "live", "sold"]);

// Which card each form field lives on, in the same vocabulary eBay's issues
// use for `target`. Read by `set` to take the refusal ring off a field the
// seller has just answered.
//
// Only fields whose card is unambiguous are listed. `brand` is deliberately
// absent: it sits on the Title card but is just as often what a specifics
// refusal ("eBay needs Brand and MPN") is about, so editing it clears
// neither ring rather than the wrong one.
const CARD_OF = {
  title: "title",
  subtitle: "title",
  description: "description",
  category_id: "category",
  store_category_id: "category",
  condition: "condition",
  condition_descriptors: "condition",
  condition_description: "condition",
  price: "price",
  auction_start_price: "price",
  package_weight_lb: "weight",
  package_weight_oz: "weight",
  package_length_in: "weight",
  package_width_in: "weight",
  package_height_in: "weight",
  item_specifics: "specifics",
};

function fromListing(l) {
  if (!l) return { ...EMPTY };
  return {
    ...EMPTY,
    ...l,
    etsy: { ...EMPTY.etsy, ...(l.etsy || {}) },
    depop: { ...EMPTY.depop, ...(l.depop || {}) },
    marketplaces: l.marketplaces || {},
    price: l.price != null ? l.price : "",
    purchase_price: l.purchase_price != null ? l.purchase_price : "",
    retail_price: l.retail_price != null ? l.retail_price : "",
    sold_price: l.sold_price != null ? l.sold_price : "",
    auction_start_price: l.auction_start_price != null ? l.auction_start_price : "",
    quantity: l.quantity || 1,
    package_weight_lb: l.package_weight_lb || "",
    package_weight_oz: l.package_weight_oz || "",
    package_length_in: l.package_length_in || "",
    package_width_in: l.package_width_in || "",
    package_height_in: l.package_height_in || "",
    item_specifics: (l.item_specifics || []).map((s) => ({ ...s })),
    images: l.images || [],
    image_urls: l.image_urls || [],
  };
}

// The form, read back as a backend Listing payload, over `base` (the listing
// the session was opened on, for every field the form does not hold). Pure,
// so autosave can put the SAVED listing through the same door and diff like
// against like: a record from before a field existed opens with the form's
// default for it, and that default must not read as an edit.
function payloadOf(form, base) {
  const num = (v) => parseFloat(v) || 0;
  return {
    ...(base || {}),
    ...form,
    price: form.price === "" ? null : parseFloat(form.price),
    purchase_price: form.purchase_price === "" ? null : parseFloat(form.purchase_price),
    retail_price: form.retail_price === "" ? null : parseFloat(form.retail_price),
    sold_price: form.sold_price === "" ? null : parseFloat(form.sold_price),
    auction_start_price: form.auction_start_price === "" ? null : parseFloat(form.auction_start_price),
    quantity: parseInt(form.quantity || "1", 10),
    package_weight_lb: num(form.package_weight_lb),
    package_weight_oz: num(form.package_weight_oz),
    package_length_in: num(form.package_length_in),
    package_width_in: num(form.package_width_in),
    package_height_in: num(form.package_height_in),
    // Blank rows are kept (a specific being typed still needs its row) —
    // except where the SAME aspect already has an answer elsewhere in the
    // list. Those are pure leftovers, and a blank row sitting in front of
    // the answer is what made a filled aspect read as empty.
    item_specifics: (() => {
      const rows = (form.item_specifics || [])
        .map((s) => ({ name: (s.name || "").trim(), value: (s.value || "").trim(),
                       confidence: s.confidence || "" }))
        .filter((s) => s.name);
      const answered = new Set(
        rows.filter((s) => s.value).map((s) => s.name.toLowerCase()));
      return rows.filter((s) => s.value || !answered.has(s.name.toLowerCase()));
    })(),
    images: form.images || [],
    currency: form.currency || "USD",
    // Written by their own routes (the video upload and removal, the
    // conflict answer), never by a field here: the session's copy is kept
    // current and the form's is whatever the listing held when it opened.
    // A full save carrying the form's dropped a just-added video (the server
    // reads an omitted one as deleted) and re-asked an answered conflict.
    ...(base && "videos" in base ? { videos: base.videos } : {}),
    ...(base && "conflicts" in base ? { conflicts: base.conflicts } : {}),
  };
}

// The autosaved fields of a payload, each in the shape the server stores it.
function wireFields(payload) {
  const out = {};
  for (const f of AUTOSAVE_FIELDS) out[f] = wire(f, payload?.[f]);
  return out;
}

// The same for a listing as the server sent it, through the door the form
// goes through, so like is compared with like.
function wireOf(listing) {
  return wireFields(payloadOf(fromListing(listing), listing));
}

/* The server's copy laid under the form (audit ED-01).

   Every answer from the server is the listing as it holds it, and it used
   to become the new baseline with nothing else looked at: a field another
   device had changed arrived in it, the form still showed the old value,
   the diff read that old value as the seller's edit, and the next save sent
   it back over the other device's. So each field is decided on its own,
   with `base` what this editor believed the server held, `server` what it
   holds, and `mine` the form (wire values throughout):

     the server has not moved it         nothing to do
     it moved, the form has not          the form takes the server's value
     both moved, to the same value       nothing to do
     both moved, differently             a conflict: neither is sent or
                                         overwritten until the seller picks

   `applied` are the fields of a save this answer is for that the server
   took. One it stored in its own form (a trimmed title, a format in
   capitals) is taken into the form too, unless typed over since. `held` are
   the conflicts already standing: they stay, following the server's value,
   until the two sides agree. Pure. */
function rebase({ server, base, mine, applied = {}, held = {} }) {
  const s = wireOf(server);
  const b = wireOf(base);
  const adopt = {};
  const conflicts = {};
  const fresh = [];
  for (const f of AUTOSAVE_FIELDS) {
    const m = mine[f];
    if (held[f]) {
      if (!same(f, m, s[f])) conflicts[f] = { theirs: s[f], base: held[f].base };
      continue;
    }
    if (f in applied) {
      if (!same(f, s[f], applied[f]) && same(f, m, applied[f])) adopt[f] = s[f];
      continue;
    }
    if (same(f, s[f], b[f])) continue;
    if (same(f, m, b[f])) { adopt[f] = s[f]; continue; }
    if (same(f, m, s[f])) continue;
    conflicts[f] = { theirs: s[f], base: b[f] };
    fresh.push(f);
  }
  return { adopt, conflicts, fresh };
}

// The conflicts that still describe something: the two sides differ, and
// the server still holds the value recorded as theirs. One the seller's
// own whole-listing save has since overtaken (a refine sends the form) is
// over.
function standingOf(conflicts, mine, server) {
  const out = {};
  for (const [f, c] of Object.entries(conflicts || {})) {
    if (!same(f, mine[f], c.theirs) && same(f, server[f], c.theirs)) out[f] = c;
  }
  return out;
}

// "Title", "Title and Price", "Title, Price and Description".
function listOf(names) {
  if (names.length < 2) return names[0] || "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

// The device says it has no network (as opposed to a server that did not
// answer): lib/connectivity, or the browser's own flag.
function deviceOffline() {
  return connectivity() === "offline"
    || (typeof navigator !== "undefined" && navigator.onLine === false);
}

// The listing as the server holds it, never thrown: { id, status, listing }
// as the route answers, { gone, error } for a 403/404, { error } otherwise.
async function readListing(id) {
  try {
    return await api(`/api/listings/${id}`, { timeoutMs: AUTOSAVE_TIMEOUT_MS });
  } catch (e) {
    return e?.status === 403 || e?.status === 404 ? { gone: true, error: e } : { error: e };
  }
}

// Write one listing's unsent edit down on the device, each field with the
// server value it was changed from (or, for a field in conflict, the value
// the seller's edit was made over -- so laying it back later finds the same
// conflict instead of overwriting the other device). True when it is kept.
function keepUnsent(account, id, { unsent, conflicts, savedPayload, live, title }) {
  const base = {};
  for (const f of Object.keys(unsent)) {
    base[f] = conflicts[f] ? conflicts[f].base : wire(f, savedPayload[f]);
  }
  return putEdit(account, id, { base, mine: unsent, title, live });
}

// The server took these: off the device, unless typed over since (then the
// newer value is still unsent). For an editor that may have closed by the
// time the answer comes, so it works from the journal alone.
function forgetAcknowledged(account, id, applied) {
  const entry = getEdit(account, id);
  if (!entry) return;
  const mine = { ...entry.mine };
  const base = { ...entry.base };
  let changed = false;
  for (const [f, v] of Object.entries(applied)) {
    if (f in mine && same(f, mine[f], v)) {
      delete mine[f];
      delete base[f];
      changed = true;
    }
  }
  if (changed) putEdit(account, id, { base, mine, title: entry.title, live: entry.live });
}

// The listing a publish sends: the form as the seller pressed it, except
// that a field this editor never changed (the form still shows what the
// editor last knew the server held) carries what the server holds NOW.
function overServer(mine, before, server) {
  const latest = payloadOf(fromListing(server), server);
  const out = { ...mine };
  for (const f of AUTOSAVE_FIELDS) {
    if (same(f, mine[f], before[f])) out[f] = latest[f];
  }
  return out;
}

// "14:32" today, "Dec 19, 21:05" before that.
function timeOf(at) {
  const d = new Date(at);
  const today = d.toDateString() === new Date().toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export function useListingForm() {
  const {
    session, setSession, health, loadListings, invalidateListings,
    openListings, patchListing, activeBulk, etsyOptions, user,
  } = useApp();
  const { toast } = useToast();

  const [form, setForm] = useState(() => fromListing(session?.listing));
  // The listing's video, held apart from `form` because it is not the seller's
  // to edit field by field: each entry carries the id eBay minted and where
  // eBay's moderation got to, and the routes answer with the whole list. See
  // "the listing's video" further down.
  const [videos, setVideos] = useState(
    () => (session?.listing?.videos || []).map((v) => ({ ...v })));
  const [aiBusy, setAiBusy] = useState(null); // string[] of friendly messages, or null
  const [publishResult, setPublishResult] = useState(null);
  const [fixTarget, setFixTarget] = useState(null); // which field group eBay flagged
  // The publish bar's result panel has a close button; closing it also
  // takes the refusal text off the sections that quote it (TitleCard,
  // SpecificsCard), because the seller has said they have read it.
  const dismissPublishResult = useCallback(() => setPublishResult(null), []);
  const [catSuggestions, setCatSuggestions] = useState(null);
  const [priceData, setPriceData] = useState(null);
  const [categoryMeta, setCategoryMeta] = useState(
    { conditions: [], aspects: [], conditionsChecked: true });

  // ---------- autosave: what the server is known to hold ----------
  // `savedRef` is the listing as the server last confirmed it, and it is the
  // one thing autosave diffs against (lib/fieldDiff). There was no such
  // record before: `session.listing` is what the editor was OPENED on and is
  // only sometimes updated by the paths that write (refine updates it, the
  // specifics autofill did not, a full save after "Add photos" did not), so
  // nothing in the hook could say what the server held NOW. Every path that
  // writes the listing hands its result to rememberSaved below -- that is
  // the whole discipline, and the reason autosave can send three keys rather
  // than the listing.
  //
  // Autosave is for DRAFTS. A listing eBay is showing is edited with Update
  // Live Listing (a save and a revise in one request, the seller watching),
  // never by a timer: the row would move while eBay's copy did not, and the
  // server answers 409 to the attempt in any case (main.py _PATCH_LIVE_STAGES).
  // A sold record is an archive with its own explicit save. Both are gated
  // out below.
  //
  // State, not a ref, because the "is anything unsaved?" question is answered
  // DURING render (the header's indicator, the Done button's decision) and
  // React's refs rule keeps refs out of render. The async paths that need the
  // latest value after an await read the mirror `savedRef`, written in an
  // effect below.
  const [saved, setSaved] = useState(session?.listing || null);
  const savedRef = useRef(saved);
  useEffect(() => { savedRef.current = saved; });
  // The form as last rendered, for a server answer that arrives between
  // renders (takeServerCopy) -- the same mirror as savedRef.
  const formNow = useRef(form);
  useEffect(() => { formNow.current = form; });
  // idle: nothing to say yet. saving: a PATCH in flight. saved: the last
  // PATCH landed. error: the last PATCH failed (saveProblem says how). off:
  // the server refused the autosave for this listing (a 409) -- the explicit
  // buttons still work. ("Unsaved" is not a state: it is derived from the
  // diff, see pendingChanges.)
  const [saveState, setSaveState] = useState("idle");
  // Why the last save did not land, and the server's sentence for it (see
  // the save contract at the top). The ref is for answers handled between
  // renders: the toast is said on the way INTO a problem, not on every retry.
  const [saveProblem, setSaveProblem] = useState(null);
  const [problemText, setProblemText] = useState("");
  const problemRef = useRef(null);
  const noteProblem = useCallback((problem, text = "") => {
    problemRef.current = problem;
    setSaveProblem(problem);
    setProblemText(text);
  }, []);
  // The fields and values a refused save carried. Sending them again would
  // only be refused again; changing one of them is what re-arms the save.
  const [refusedValues, setRefusedValues] = useState(null);
  // Fields this editor and another device both changed: { field: { theirs,
  // base } } -- `theirs` the server's value, `base` what this editor's edit
  // was made over. Kept beside the state for answers handled between
  // renders; every write goes to both.
  const [conflicts, setConflicts] = useState({});
  const conflictsRef = useRef(conflicts);
  // Which listing the form was last seeded for. It trails sessionId by one
  // render when another listing opens -- that render still holds the old
  // listing's form -- and nothing may be written down for the new listing
  // from it.
  const [formFor, setFormFor] = useState(session?.sessionId);
  // How many save answers have arrived: a publish that waited for one
  // knows it has the server's copy as of a moment ago.
  const answers = useRef(0);
  // When the app last left the screen (see "the app leaving the screen").
  const hiddenAt = useRef(0);
  // Whose device journal unsent edits go in (lib/editJournal).
  const account = user?.id != null ? String(user.id) : GUEST;
  // Whose publish key a publish goes out under (publishShared.publishKeyFor):
  // a signed-in seller's, or none.
  const keyAccount = user?.id != null ? String(user.id) : null;
  // Only the seller's own edits start the timer. Opening a listing normalises
  // a few values on the way into the form (a blank row dropped, a number
  // parsed) and a diff of that against the server would save a listing
  // nobody touched -- on every open, of every listing.
  const [touched, setTouched] = useState(false);
  const saveTimer = useRef(null);
  const pendingSave = useRef(null);   // the in-flight PATCH, awaited by publish
  const retryStep = useRef(0);
  const publishingRef = useRef(false);
  // The latest flushSave (written in an effect further down), and whether
  // this editor has gone: see "leaving the editor" below.
  const flushRef = useRef(null);
  const gone = useRef(false);
  // Set when the seller confirmed "Close" on a dialog that says unsaved edits
  // are DISCARDED (a draft whose last save failed): the automatic flushes on
  // the way out must not then send them after all. See discardUnsaved.
  const discarding = useRef(false);
  // The newest category lookup: only its answer may land (loadCategoryMeta).
  const metaRequest = useRef(0);

  // ---------- marketplace targets ----------
  // Which marketplaces the Publish buttons hit — the shared remembered
  // selection (publishShared) also used by the drafts strip and bulk queue.
  // chipTargets: the effective list; null = selector hidden -> legacy eBay
  // publish path.
  const {
    selected: marketTargets, toggle: toggleMarketTarget,
    effectiveTargets: chipTargets,
  } = usePublishTargets();

  const sessionId = session?.sessionId;
  // Live = this session is (still) a live eBay listing being revised, so the
  // publish actions become Update / End instead of Publish / Save Draft.
  // source==="ebay" alone is NOT enough: every Trading publish sets it, so a
  // settled listing would wrongly show Update/End. A SOLD record is the one
  // that reaches this in practice, and it never reaches the publish path at
  // all: the editor renders SoldArchive for it and the server refuses to
  // publish it. `ended` is kept in the test below for a record that has not
  // been swept yet (they are removed now, not archived) — it gets the
  // Publish action, and the server relists it as a fresh listing, because
  // eBay cannot revise an item that has already ended.
  const settled = session?.status === "ended" || session?.status === "sold";
  // A sold listing is an archive record — SoldArchive replaces the whole
  // workflow rather than the workflow growing a sold-only branch.
  const isSold = session?.status === "sold";
  const isLive = !settled && (session?.status === "published" || session?.status === "live"
    || (session?.listing?.source || "") === "ebay");
  const ebayListingId = session?.listing?.ebay_listing_id
    || publishResult?.listing_id || "";

  // Re-seed the form whenever a different listing session is opened. The
  // guard is a ref that is read and written ONLY inside the effect below:
  // comparing it during render (to expose a "reseed is pending" flag) is
  // exactly what React's refs rule rejects, because a render that React
  // throws away would still have consumed the comparison. Nothing outside
  // this effect needs to know a re-seed is pending — see the category-meta
  // effect further down, which reads the incoming listing directly instead.
  const seededFor = useRef(sessionId);
  useEffect(() => {
    if (seededFor.current !== sessionId) {
      // An edit to the listing being left that the debounce had not sent:
      // the switch cancelled its timer, so it goes now. flushRef still holds
      // the last render's flush, which closes over that listing's id and form.
      if (!discarding.current) flushRef.current?.();
      discarding.current = false;
      seededFor.current = sessionId;
      setForm(fromListing(session?.listing));
      // Re-seeded with everything else, or opening a second listing would
      // show the first one's video — and offer to remove it from a listing
      // it was never on.
      setVideos((session?.listing?.videos || []).map((v) => ({ ...v })));
      setPublishResult(null);
      setFixTarget(null);
      setCatSuggestions(null);
      setPriceData(null);
      setCategoryMeta({ conditions: [], aspects: [], conditionsChecked: true });
      metaRequest.current += 1;   // the last listing's lookup is not this one's
      // A different listing: what the server holds is what it was opened on,
      // and nothing has been typed into it yet.
      setSaved(session?.listing || null);
      setTouched(false);
      retryStep.current = 0;
      if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
      setSaveState("idle");
      // Nor are the last listing's conflicts, problem or refusal this one's.
      conflictsRef.current = {};
      setConflicts({});
      problemRef.current = null;
      setSaveProblem(null);
      setProblemText("");
      setRefusedValues(null);
      setFormFor(sessionId);
    }
  }, [sessionId, session]);

  // Record the listing as the server now holds it. Called by every path that
  // writes -- see savedRef above.
  const rememberSaved = useCallback((listing) => {
    if (listing) setSaved(listing);
  }, []);

  // A server answer laid under the form (see rebase above): the baseline
  // moves to it, a field only the other device changed shows its value, and
  // a field both changed is held as a conflict. Called with every answer
  // that carries the listing -- a save's, a read's -- while this listing is
  // the one open. Returns the conflicts standing afterwards.
  const resolveRef = useRef(null);
  const takeServerCopy = useCallback((server, { applied = {} } = {}) => {
    const mine = wireFields(payloadOf(formNow.current, null));
    const { adopt, conflicts: next, fresh } = rebase({
      server, base: savedRef.current, mine, applied, held: conflictsRef.current,
    });
    savedRef.current = server;
    setSaved(server);
    conflictsRef.current = next;
    setConflicts(next);
    const fields = Object.keys(adopt);
    if (fields.length) {
      const values = fromListing(server);
      setForm((f) => {
        const shown = wireFields(payloadOf(f, null));
        let out = f;
        for (const k of fields) {
          // Typed over since the answer was read: the keystroke stays, and
          // goes out against the server's value like any other edit.
          if (!same(k, shown[k], mine[k])) continue;
          if (out === f) out = { ...f };
          out[k] = values[k];
        }
        return out;
      });
    }
    if (fresh.length) {
      const names = [...new Set(fresh.map(fieldLabel))];
      toast(`${listOf(names)} ${names.length === 1 ? "was" : "were"} also changed on another `
        + "device. Your version is still here and hasn't been saved over it.", {
        kind: "warning",
        action: { label: "Use theirs", onClick: () => resolveRef.current?.(fresh, "theirs") },
      });
    }
    return next;
  }, [toast]);

  // A conflict answered with eBay's value: the server has written it, and
  // the form, seeded once on open, still shows the value the seller turned
  // down -- which the next full save would send straight back to eBay. Only
  // eBay's side is taken over: "keep mine" leaves whatever is in the box,
  // which may be newer than the copy the conflict recorded.
  const adoptConflictAnswer = useCallback((field, choice, listing) => {
    if (choice !== "ebay" || !field || !listing) return;
    setForm((f) => ({ ...f, [field]: fromListing(listing)[field] }));
    rememberSaved(listing);
  }, [rememberSaved]);

  // The listing as the server rewrote it from a card correction (the card
  // panel: POST /api/cards/facts). The server took the editor's current copy,
  // applied the seller's card facts to it -- the title unless the seller had
  // edited it, the specifics, the condition and its grading descriptors --
  // and SAVED the result, so this is what it holds now: adopted whole, the
  // way refine's answer is, and remembered as saved so autosave does not send
  // the rewrite straight back.
  const adoptListing = useCallback((listing) => {
    if (!listing) return;
    setSession((s) => (s ? { ...s, listing } : s));
    setForm(fromListing(listing));
    rememberSaved(listing);
    invalidateListings();
  }, [setSession, rememberSaved, invalidateListings]);

  // A new card record and nothing else (the card panel's comps refresh). The
  // card is the server's own (main._restore_server_state puts the stored copy
  // back over anything a client sends) and is not among the fields autosave
  // sends, so this changes what the panel shows and writes nothing.
  const setCardRecord = useCallback((card) => {
    if (!card) return;
    setSession((s) => (s?.listing ? { ...s, listing: { ...s.listing, card } } : s));
    setForm((f) => ({ ...f, card }));
    setSaved((cur) => (cur ? { ...cur, card } : cur));
  }, [setSession]);

  const set = useCallback((key, value) => {
    setTouched(true);
    setForm((f) => ({ ...f, [key]: value }));
    // A refusal names a field, and the editor rings that field red until the
    // next publish. So a seller who did exactly what they were told — edit the
    // title eBay named — watched the box stay red anyway, beside a "Complete"
    // badge and a bar reading "Ready to publish". Three things on one screen
    // disagreeing about the same field, and no way to make the red go away
    // short of publishing again to find out.
    //
    // eBay's verdict was about the value that WAS in the box. Once that value
    // changes, the verdict no longer describes anything on screen, so the ring
    // comes off. What eBay said stays on the card (see TitleCard) — it is what
    // the seller is working from — and the live blocker list still marks the
    // field amber if the new value is itself unpublishable.
    setFixTarget((t) => (t && CARD_OF[key] === t ? null : t));
  }, []);

  // Read the form back into a backend Listing payload.
  const collect = useCallback(() => payloadOf(form, session?.listing),
    [form, session]);


  // ---------- item specifics (single source of truth) ----------
  // The aspect's ANSWER row — the first one holding a value, not just the
  // first one carrying the name (see specifics.js). An empty leftover row
  // used to shadow the real value: the field rendered blank and the blocker
  // list called a filled aspect missing.
  const getSpecificRow = useCallback((name) => {
    const i = specificRowIndex(form.item_specifics, name);
    return i >= 0 ? form.item_specifics[i] : null;
  }, [form.item_specifics]);

  const getSpecific = useCallback(
    (name) => getSpecificRow(name)?.value || "", [getSpecificRow]);

  // Every value held under one aspect name. A multi-select (checkbox) aspect
  // — Features, Style, Season — legitimately holds several rows, and the
  // checkbox group needs all of them, not just the first.
  const getSpecificValues = useCallback(
    (name) => specificValues(form.item_specifics, name), [form.item_specifics]);

  // Tick / untick one value of a multi-select aspect (see specifics.js).
  const toggleSpecificValue = useCallback((name, value, on) => {
    setTouched(true);
    setForm((f) => {
      const specs = toggleValue(f.item_specifics, name, value, on);
      return specs === f.item_specifics ? f : { ...f, item_specifics: specs };
    });
  }, []);

  // A seller edit clears the AI confidence flag: the value is now theirs, so
  // neither the ✓ (AI high) nor the ⚠ (review) badge applies anymore.
  const upsertSpecific = useCallback((name, value) => {
    setTouched(true);
    setForm((f) => {
      const specs = [...f.item_specifics];
      // The same row getSpecificRow shows, so an edit lands on the value the
      // seller is looking at rather than on an empty row hiding above it.
      const i = specificRowIndex(specs, name);
      if (i >= 0) specs[i] = { ...specs[i], value, confidence: "" };
      else if (value) specs.push({ name, value, confidence: "" });
      return { ...f, item_specifics: specs };
    });
  }, []);

  // ---------- category-driven fields ----------
  // Fetch the category's valid conditions + required/recommended aspects so
  // the seller completes everything without leaving.
  //
  // Only the newest lookup's answer lands. Two picks in quick succession (or
  // a listing switched to mid-lookup) otherwise took whichever came back
  // last: the abandoned category's specifics, and the condition fitted to it.
  const loadCategoryMeta = useCallback(async (categoryId) => {
    const seq = ++metaRequest.current;
    const cid = (categoryId ?? form.category_id ?? "").trim();
    if (!health.taxonomy_configured || !cid) {
      setCategoryMeta({ conditions: [], aspects: [], conditionsChecked: true });
      return;
    }
    const [cond, asp] = await Promise.all([
      // `checked: false` is the route saying it could not ask eBay. An empty
      // list otherwise means "eBay puts no condition requirement on this
      // category", and the editor falls back to the generic list — which is
      // how a seller picks a condition eBay refuses at publish (error 25021,
      // the reason this lookup exists). A failed request is the same news.
      postJson("/api/item-conditions", { category_id: cid })
        .catch(() => ({ conditions: [], checked: false })),
      postJson("/api/item-aspects", { category_id: cid }).catch(() => ({ aspects: [] })),
    ]);
    if (seq !== metaRequest.current) return;
    const conditions = cond.conditions || [];
    setCategoryMeta({ conditions, aspects: asp.aspects || [],
                      conditionsChecked: cond.checked !== false });
    // If the current condition isn't one this category offers, move it to the
    // CLOSEST one that is, so we never submit a condition eBay rejects
    // (25021). Closest, not first: eBay lists "New" first almost everywhere,
    // and snapping a worn item to it — which is what this did — swaps a
    // publish error for a listing that lies about the item. nearestCondition
    // never crosses the new/used line, and returns null when the category
    // offers nothing honest, in which case the listing keeps what it has and
    // the Condition card flags it.
    //
    // The second step follows the first: a trading card's grade is kept only
    // in the shape eBay lists for the condition it now has (a category change
    // away from cards drops it; an imported card's ids pick up eBay's wording).
    if (conditions.length) {
      setForm((f) => {
        const fitted = nearestCondition(f.condition, conditions.map((c) => c.enum));
        const condition = fitted || f.condition;
        const descriptors = fitDescriptors(
          f.condition_descriptors, descriptorsFor(conditions, condition));
        if (condition === f.condition
            && sameDescriptors(descriptors, f.condition_descriptors, { labels: true })) {
          return f;
        }
        return { ...f, condition, condition_descriptors: descriptors };
      });
    }
  }, [form.category_id, health.taxonomy_configured]);

  // Load meta when a session opens with a category already set. This effect
  // runs only on mount and on a session switch, and in both cases the
  // category to load is the incoming listing's: on a switch the form state is
  // one render behind (the effect above re-seeds it in this same commit), and
  // on mount the form was itself seeded from this listing, so reading the
  // listing covers both without needing to know which case we are in.
  useEffect(() => {
    if (!sessionId) return;
    const cid = session?.listing?.category_id;
    // loadCategoryMeta is async: the conditions/aspects it sets land after the
    // /api/item-conditions + /api/item-aspects round trip, so this is a
    // fetch-on-open rather than a synchronous render cascade. Its one
    // synchronous setState path (taxonomy not configured on the server) only
    // re-asserts the empty meta a session switch has just written.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (cid) loadCategoryMeta(cid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // `search` is the seller's own words, when they typed some into the
  // picker; without it the lookup runs on the listing (brand, title and
  // the category text it carries). The picker has no numeric-id box any
  // more (LISTING_REDESIGN.md, "Category"), so a search is how a seller
  // reaches a category the title alone does not suggest.
  const suggestCategories = useCallback(async (search) => {
    if (!health.taxonomy_configured) {
      setCatSuggestions({ error: "Automatic categories need eBay API credentials on the server, and they aren't set up yet." });
      return;
    }
    const l = collect();
    const query = (typeof search === "string" && search.trim())
      || [l.brand, l.title, l.category_suggestion].filter(Boolean).join(" ").trim();
    if (!query) { setCatSuggestions({ error: "Add a title or brand first." }); return; }
    setCatSuggestions({ loading: true });
    try {
      const res = await postJson("/api/category-suggestions", { query, limit: 5 });
      setCatSuggestions({ items: res.suggestions || [] });
    } catch (e) {
      setCatSuggestions({ error: `Couldn't fetch categories: ${e.message}` });
    }
  }, [collect, health.taxonomy_configured]);

  const chooseCategory = useCallback((s) => {
    setTouched(true);
    setForm((f) => ({
      ...f,
      category_id: s.category_id,
      category_suggestion: s.path || s.category_name,
    }));
    loadCategoryMeta(s.category_id);
  }, [loadCategoryMeta]);

  const checkMarketPrice = useCallback(async () => {
    if (!health.taxonomy_configured) {
      setPriceData({ error: "Price check needs eBay API credentials on the server." });
      return;
    }
    const l = collect();
    const query = [l.brand, l.title].filter(Boolean).join(" ").trim();
    if (!query) { setPriceData({ error: "Add a title or brand first." }); return; }
    setPriceData({ loading: true });
    try {
      const data = await postJson("/api/price-suggestions", {
        query, category_id: l.category_id || null, condition: l.condition || null,
      });
      setPriceData(data);
    } catch (e) {
      setPriceData({ error: `Couldn't check prices: ${e.message}` });
    }
  }, [collect, health.taxonomy_configured]);

  // ---------- AI refine ----------
  const refine = useMemo(() => once("refine", async (prompt) => {
    if (!prompt.trim()) return;
    setAiBusy([
      "Rewriting your listing…",
      "Polishing the details…",
      "Optimizing for eBay search…",
    ]);
    try {
      const current = collect();
      const updated = await postJson("/api/refine", {
        session_id: sessionId, listing: current, prompt,
      });
      setSession((s) => ({ ...s, listing: updated }));
      setForm(fromListing(updated));
      // The server saved what it returned (main.py refine), so this is what
      // it holds -- an autosave diffed against the pre-refine copy would
      // send the whole rewrite straight back.
      rememberSaved(updated);
      // The re-seed guard needs no touching here: it is keyed on sessionId,
      // which a refine never changes, so it already matches. (It used to be
      // re-stamped with the captured sessionId at this point, which was a
      // no-op at best — and actively wrong if the seller opened a different
      // listing while the refine was in flight, since it re-armed a re-seed
      // against a session that had already moved on.)
      toast("Listing refined ✨", { kind: "success" });
      // A refine rewrites the title and price the cards are showing.
      invalidateListings();
      return true;
    } catch (e) {
      toast(`Refine error: ${e.message}`, { kind: "error" });
    } finally {
      setAiBusy(null);
    }
  }), [collect, sessionId, setSession, invalidateListings, toast, rememberSaved]);

  // ---------- images ----------
  // Cache-bust per PHOTO, not globally: a global counter made one rotate
  // re-download every tile's full-size image — the main reason rotating felt
  // slow on a listing with many photos.
  //
  // And never a value this page has used for this photo before. The versions
  // were a per-open counter — 0, then 1, then 2 — so every open of the editor
  // asked for "?v=0" again, and a rotate asked for "?v=1" again. The server
  // marks /media no-cache, but a browser reuses an image it has ALREADY
  // loaded in the same page for an identical URL without asking: "?v=1" was
  // answered with the bytes of an earlier edit, the tile's turn came off over
  // that picture, and the seller watched the photo rotate and then rotate
  // straight back while the file on the server stayed turned. A version is
  // now a fresh clock reading (bumped when the studio saves), and the first
  // load of an open uses a base taken when the editor opened — neither can
  // repeat.
  const [imageBase] = useState(() => Date.now());
  const [imageVersions, setImageVersions] = useState({});
  const bumpImageVersion = useCallback((name) => {
    if (!name) return;
    setImageVersions((m) => ({
      ...m, [name]: Math.max((m[name] || imageBase) + 1, Date.now()),
    }));
  }, [imageBase]);

  // A photo of THIS listing whose background the device queue just took off
  // (lib/bgRemoval/queue): show the new picture, not the cached one.
  useEffect(() => {
    const onCut = (e) => {
      const d = e?.detail || {};
      if (d.sessionId && d.sessionId === sessionId) bumpImageVersion(d.name);
    };
    window.addEventListener("cutout:done", onCut);
    return () => window.removeEventListener("cutout:done", onCut);
  }, [sessionId, bumpImageVersion]);

  // The photo list, written to the form and the session together. A form and
  // session that disagree about the photos are what made a delete followed by
  // a drag come back as "this listing's photos changed somewhere else" — and
  // the session's copy is what the next full save spreads.
  const setImages = useCallback((imgs) => {
    setForm((f) => ({ ...f, images: imgs }));
    setSession((s) => (s ? { ...s, listing: { ...(s.listing || {}), images: imgs } } : s));
  }, [setSession]);

  // ---------- the photo list's writes: in turn, and deletes with Undo ----------
  // One queue per editor (photoSync): an order save never overtakes another,
  // and a delete is held for its Undo before it is sent. `photoIo` is the
  // editor as the queue sees it -- written after each render (React's refs
  // rule) and by the queue itself when it changes the list, so two taps
  // between renders do not both start from the same stale list.
  const photoIo = useRef(null);
  const photoSyncRef = useRef(null);
  const photoSync = useCallback(() => {
    photoSyncRef.current ??= createPhotoSync({
      session: () => photoIo.current?.sessionId ?? null,
      visible: () => photoIo.current?.images ?? [],
      show: (images) => {
        if (!photoIo.current) return;
        photoIo.current.images = images;
        photoIo.current.setImages(images);
      },
      saveOrder: (sid, images) => patchJson(`/api/listings/${sid}/images/order`, { images }),
      // keepalive: a delete sent as the editor closes or the app leaves the
      // screen has to outlive the page that sent it.
      remove: (sid, name) => postJson("/api/delete-image",
        { session_id: sid, name }, { keepalive: true }),
      say: (message, opts) => photoIo.current?.toast(message, opts),
      changed: () => photoIo.current?.invalidateListings(),
    });
    return photoSyncRef.current;
  }, []);
  useEffect(() => {
    const was = photoIo.current;
    const images = form.images || [];
    photoIo.current = { sessionId, images, setImages, toast, invalidateListings };
    const sync = photoSync();
    if (!was || was.sessionId !== sessionId) {
      // Another listing: the one left behind lets go of its held deletes,
      // and this one starts from the photos the server gave it.
      if (was) sync.commitAll(was.sessionId);
      sync.opened(sessionId, session?.listing?.images || []);
    } else if (was.images !== images && !sameList(was.images, images)) {
      // Changed without the queue: photos were added (a save of the whole
      // listing, held photos left out).
      sync.changedUnder(sessionId);
    }
  });
  // A publish, a draft save or an AI pass works from the listing as it is
  // now: a photo held for Undo is deleted before it can be published.
  useEffect(() => {
    if (aiBusy) photoSync().commitAll(sessionId);
  }, [aiBusy, sessionId, photoSync]);
  // Closing the editor, or the app leaving the screen, ends every Undo.
  // What closing sends is answered after this editor is gone, so the queue
  // is told first that no listing is open here any more: a late failure is
  // still said, but never put on screen. Its `show` writes the session, and
  // by then the session may be the next listing the seller opened.
  useEffect(() => {
    const sync = photoSync();
    const stop = sync.whenAppLeaves();
    return () => {
      stop();
      if (photoIo.current) photoIo.current = { ...photoIo.current, sessionId: null };
      sync.commitAll();
    };
  }, [photoSync]);

  // Delete a photo, with Undo. It leaves the grid (and the session) at once;
  // the server is asked to delete it only when the Undo is over -- see
  // photoSync for when that is. A removal that can be taken back needs no
  // confirm (D5), so a second argument (a confirm) is no longer asked.
  const deleteImage = useCallback((name) => {
    const sync = photoSync();
    const visible = sync.visible();
    if (!visible.includes(name)) return;
    if (visible.length <= 1) {
      toast("A listing needs at least one photo — add another before deleting this one.", { kind: "warning" });
      return;
    }
    const n = visible.indexOf(name) + 1;
    const sid = sync.remove(name);
    if (sid == null) return;
    toast(`Photo ${n} deleted.`, {
      action: { label: "Undo", onClick: () => sync.undo(sid, name) },
    });
  }, [photoSync, toast]);

  // Persist a new photo order. The FIRST image is the eBay gallery/hero photo,
  // so order matters — it must survive a reload and be what we publish. The
  // grid shows it at once and the save goes in turn (photoSync): one PATCH in
  // flight, the latest waiting move after it, and a failure back to the order
  // the server last confirmed, with the error said. It sends the photo order
  // and nothing else -- never the whole listing, which could overwrite a title
  // being edited in another tab with a stale copy. Resolves when the queue
  // has been answered.
  const reorderImages = useCallback(
    (nextImages) => photoSync().reorder([...nextImages]), [photoSync]);

  // Upload more photos onto this listing: optimize server-side, append the new
  // files to the image order, and persist.
  const [addingPhotos, setAddingPhotos] = useState(false);
  // The editor as it is NOW, for an add to finish against. An add runs for
  // minutes -- an upload, then a polled job -- and the seller keeps working
  // while it does: deleting a photo, reordering, retitling, even opening
  // another listing. Finishing against the values captured when it STARTED
  // saved that whole snapshot back over everything done since: a deleted
  // photo came back (its file already gone), a new title reverted, and a
  // listing opened meanwhile had the first listing's photos written into its
  // editor. Written in an effect, never during render (React's refs rule).
  const editorNow = useRef(null);
  useEffect(() => {
    editorNow.current = { sessionId, collect, images: form.images || [] };
  });
  // What the add is doing right now, for the tile: "Uploading…", "Photo 2 of
  // 4…". Minutes of cutouts behind a plain "Adding…" is the shape of a hang.
  const [addingStatus, setAddingStatus] = useState("");
  const addImages = useCallback(async (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length || !sessionId) return;
    setAddingPhotos(true);
    setAddingStatus("Uploading…");
    try {
      const fd = new FormData();
      // Every other upload path re-encodes to 2000px first; this one did not,
      // so "Add photos" was the one action that shipped raw 5-12MB phone
      // photos -- over a mobile connection, into a 1GB volume, on the request
      // that already has the least time to spare.
      const prepped = await downscaleAllForUpload(files);
      prepped.forEach((f) => fd.append("files", f));
      // Photos added to an existing listing go in AS SHOT.
      //
      // This used to reuse the uploader's remembered checkbox, so that a
      // listing whose first photos were cut out got cut-out additions too.
      // The reasoning was consistency; what it actually produced was a
      // destructive edit nobody asked for. The remembered value is a choice
      // the seller made about a DIFFERENT pile, possibly weeks ago, on a
      // screen that is not on the page — "Add photos" has no toggle, and the
      // result was that adding a photo silently replaced its background.
      // Reported as: "when uploading additional photos to a listing, it auto
      // removes background. Don't do that."
      //
      // Nothing is lost by asking. Cutting a photo out afterwards is one tap
      // per photo in the image editor (POST /api/image/remove-bg), it is
      // reversible there, and the seller is looking at the photo when they
      // decide. Doing it on the way in is neither.
      fd.append("remove_bg", "false");
      // The request only carries the files; the orientation pass and the
      // cutouts run as a job the way every other upload path's do. They used
      // to run INLINE here, and a deadline stretched to fit N inferences was
      // still a spinner for minutes and, past it, photos and tokens lost to
      // work the server was mid-way through.
      const start = await api(`/api/upload-more/${sessionId}`,
        { method: "POST", body: fd, timeoutMs: UPLOAD_TIMEOUT_MS });
      const res = start.job_id
        ? await pollJob(start.job_id, {
            onUpdate: (j) => setAddingStatus(
              j.phase === "optimizing" && j.total_photos
                ? `Photo ${Math.min((j.current || 0) + 1, j.total_photos)} of ${j.total_photos}…`
                : "Adding…"),
          })
        : start;
      const added = res.added || [];
      if (added.length) {
        const append = (images) => [
          ...images, ...added.filter((n) => !images.includes(n))];
        const now = editorNow.current;
        const here = !!now && now.sessionId === sessionId;
        if (res.attached === true && Array.isArray(res.images)) {
          // The job put the photos on the listing itself, under the row lock
          // (the server half of ED-10): nothing is left to save, and so
          // nothing of this editor's can ride along over a change made
          // elsewhere. The editor shows them after its own photos, and its
          // copy of what the server holds moves to the list the server
          // answered with.
          if (here) {
            setImages(append(now.images));
            if (savedRef.current) takeServerCopy({ ...savedRef.current, images: res.images });
          }
        } else {
          // The job leaves attaching them to the editor, and that used to be
          // a save of the editor's WHOLE copy: every field as this screen
          // had it, minutes old by the time the job finished. A description
          // fixed on another device in those minutes went back to the old
          // one, and this editor's own unsent edits went out by a door that
          // checks nothing. So the listing as the server holds it is read,
          // only its photo list changes, and the editor's edits go out by
          // autosave, field by field, like any other.
          //
          // The photo list is the editor's when it is still open on this
          // listing (a photo deleted or moved meanwhile stays deleted or
          // moved); otherwise the server's. A save already in flight lands
          // first, so the read below includes it.
          if (pendingSave.current) await pendingSave.current.catch(() => {});
          const rec = await readListing(sessionId);
          if (rec?.error) throw rec.error;
          const stored = rec?.listing || (here ? savedRef.current : null);
          if (!stored) throw new Error("the listing couldn't be read to put them on.");
          const still = editorNow.current;
          const open = !!still && still.sessionId === sessionId;
          const images = open ? append(still.images) : append(stored.images || []);
          const payload = { ...stored, images };
          // Awaited, inside the try: a rejected save left the new photos on
          // screen and saved nowhere, so a reload lost them with no error
          // ever shown -- the same trap reorderImages above documents having
          // fixed. The outer catch turns it into "Couldn't add photos: ...".
          await postJson(`/api/save/${sessionId}`, payload);
          if (editorNow.current?.sessionId === sessionId) {
            setImages(images);
            // The server holds `payload` now: laid under the form like any
            // answer, so a field changed elsewhere shows and a field typed
            // here stays unsent.
            takeServerCopy(payload);
          }
        }
        // ...and which of them the pass turned upright, so a wrong turn is
        // found now rather than on the live listing.
        const turned = turnedUprightMessage(res.optimize_results);
        toast(`Added ${added.length} photo${added.length === 1 ? "" : "s"}.`
          + (turned ? ` ${turned}` : ""), { kind: "success" });
        // New photos were saved onto the listing — and if it had none, the
        // card was rendering the no-photo placeholder.
        invalidateListings();
      }
    } catch (e) {
      toast(`Couldn't add photos: ${e.message}`, { kind: "error" });
    } finally {
      setAddingPhotos(false);
      setAddingStatus("");
    }
  }, [sessionId, setImages, invalidateListings, toast, takeServerCopy]);

  // ---------- the listing's video ----------
  // eBay takes ONE video per listing, MP4, and this is the whole of the
  // feature: pick the file, it goes up, eBay moderates it. No trimming, no
  // thumbnail picking, no re-encode — eBay produces its own renditions from
  // whatever it is given, so an editing pass here would cost the seller
  // quality and the server minutes to make something eBay throws away.
  //
  // The video list is SERVER-OWNED in a way the photo list is not. Each entry
  // carries the id eBay minted and where eBay's moderation got to, and both
  // arrive minutes to days after the upload — so the routes answer with the
  // list and this holds what they said, rather than deriving it from the form.
  const [addingVideo, setAddingVideo] = useState(false);

  // Keep the session's copy in step, so the next full save (which spreads
  // session.listing) cannot resurrect a video the seller just removed or drop
  // one they just added.
  const rememberVideos = useCallback((list) => {
    setVideos(list);
    setSession((s) => (s ? {
      ...s, listing: { ...(s.listing || {}), videos: list },
    } : s));
  }, [setSession]);

  const addVideo = useCallback(async (file) => {
    if (!file || !sessionId) return;
    setAddingVideo(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      // The same long budget the photo uploads get: 150MB over a seller's
      // connection is minutes, and the default deadline would abandon every
      // real video.
      const res = await api(`/api/listings/${sessionId}/video`,
        { method: "POST", body: fd, timeoutMs: UPLOAD_TIMEOUT_MS });
      rememberVideos(res.videos || []);
      toast(isLive
        ? "Video added. Press Update Live Listing to put it on eBay."
        : "Video added. It goes to eBay for review when you publish.",
        { kind: "success" });
      invalidateListings();
    } catch (e) {
      toast(`Couldn't add that video: ${e.message}`, { kind: "error" });
    } finally {
      setAddingVideo(false);
    }
  }, [sessionId, rememberVideos, invalidateListings, toast, isLive]);

  // `confirmFn` is the editor's own dialog, handed down exactly as it is for
  // deleteImage above — and for a stronger reason: the video is gone from the
  // server with no undo, and getting it back means re-shooting or re-sending
  // up to 150MB over whatever connection the seller has.
  const removeVideo = useCallback(async (name, confirmFn) => {
    if (!name || !sessionId) return;
    if (confirmFn && !(await confirmFn({
      title: "Remove this video?",
      message: "This can't be undone — you'd have to upload it again.",
      confirmLabel: "Remove",
      danger: true,
    }))) return;
    try {
      const res = await api(`/api/listings/${sessionId}/video/${encodeURIComponent(name)}`,
        { method: "DELETE" });
      rememberVideos(res.videos || []);
      invalidateListings();
    } catch (e) {
      toast(`Couldn't remove that video: ${e.message}`, { kind: "error" });
    }
  }, [sessionId, rememberVideos, invalidateListings, toast]);

  // Ask the server where the video stands, in its words. A failure changes
  // nothing on screen and is not worth a toast: the video is saved either way.
  const refreshVideos = useCallback(async (stillWanted = () => true) => {
    try {
      const res = await api(`/api/listings/${sessionId}/video`);
      // rememberVideos, not setVideos: the session's copy is what the next
      // full save spreads, so a status learned here has to land there too --
      // one way in, for every write of this list.
      if (stillWanted() && res.videos) rememberVideos(res.videos);
    } catch { /* the next poll, or the next open, asks again */ }
  }, [sessionId, rememberVideos]);

  // A listing opens with the stored record's video, which has no `note` or
  // player URL -- those are the video route's to say. Without this read, a
  // reopened listing whose video eBay had already approved said nothing about
  // it at all, including that it still needs an Update to reach the listing.
  const videoUnread = videos.some((v) => v.note === undefined);
  useEffect(() => {
    if (!sessionId || !videoUnread) return undefined;
    let alive = true;
    const id = setTimeout(() => refreshVideos(() => alive), 0);
    return () => { alive = false; clearTimeout(id); };
  }, [sessionId, videoUnread, refreshVideos]);

  // eBay moderates a video for hours and up to 48 of them, so there is
  // nothing to wait on and no job to poll — the status is asked for while a
  // video is still in flight and then left alone. The server only calls eBay
  // for videos eBay has not finished with (listing_sync.refresh_video_status),
  // so a LIVE or BLOCKED video costs nothing but the one request that finds
  // out, and a tab left open on a settled listing stops asking entirely.
  const videoPending = videos.some(
    (v) => !v.status || v.status === "PENDING_UPLOAD" || v.status === "PROCESSING");
  useEffect(() => {
    if (!sessionId || !videos.length || !videoPending || addingVideo) return undefined;
    let alive = true;
    const id = setInterval(() => refreshVideos(() => alive), 20000);
    return () => { alive = false; clearInterval(id); };
  }, [sessionId, videos.length, videoPending, addingVideo, refreshVideos]);

  // ---------- pre-publish checklist ----------
  const runPreflight = useCallback(async () => {
    setAiBusy([chipTargets && chipTargets.length > 1
      ? "Checking everything the marketplaces require…"
      : "Checking everything eBay requires…"]);
    try {
      // The mode the PUBLISH will actually run in: an edit to a live listing
      // is a revise, and the server checks a revise against what it resends,
      // not against the full create contract (see preflight.validate). Asking
      // for the create checklist here reported a package weight and category
      // aspects the live listing had already satisfied on eBay.
      const body = {
        session_id: sessionId, listing: collect(),
        mode: isLive ? "revise" : "live",
      };
      if (chipTargets) body.marketplaces = chipTargets;
      const res = await postJson("/api/publish-preflight", body);
      // Marketplace-specific checklists ride along under by_marketplace —
      // fold them into one list so the fix-it panel covers everything.
      const issues = [
        ...(res.issues || []),
        ...Object.values(res.by_marketplace || {}).flat(),
      ];
      const errors = issues.filter((i) => i.level !== "warn");
      setPublishResult({
        preflight: true,
        error: errors.length > 0,
        issues,
        message: errors.length
          ? `Not quite ready — ${errors.length} thing${errors.length === 1 ? "" : "s"} to fix before publishing:`
          : "All checks passed — this listing is ready to publish. 🎉",
      });
      const first = fixTargetFor(errors);
      if (first) setFixTarget(first);
    } catch (e) {
      toast(`Couldn't run the check: ${e.message}`, { kind: "error" });
    } finally {
      setAiBusy(null);
    }
  }, [collect, sessionId, toast, chipTargets, isLive]);

  // ---------- publish ----------
  // Autosave stands down for the whole publish. A PATCH landing between
  // publishListing's save and its publish would write the row from the
  // pre-publish copy (the race Phase 0 closed on the server is the one this
  // closes on the client), so the timer is cancelled and anything already in
  // flight is waited for before the publish starts.
  const beginPublishing = useCallback(async () => {
    publishingRef.current = true;
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (pendingSave.current) await pendingSave.current.catch(() => {});
  }, []);
  const endPublishing = useCallback(() => { publishingRef.current = false; }, []);

  // What the server holds now, before a publish sends the whole listing over
  // it (audit ED-01). A save that landed while the publish waited has just
  // said so; otherwise the listing is read. Answers { server } -- null when
  // the read said nothing either way (an answer without the listing in it),
  // which is no reason to refuse -- or { refused: why }. Never retried: a
  // refused publish waits for the seller to press it again.
  const checkAgainstServer = useCallback(async (fresh) => {
    if (fresh) return { server: savedRef.current };
    const id = sessionId;
    const rec = await readListing(id);
    if (rec?.gone) {
      return { refused: "This listing isn't on the server any more, so it can't be published from here." };
    }
    if (rec?.error) {
      const e = rec.error;
      const kept = journalHolds(account, id) ? " and kept on this device" : "";
      return {
        refused: e?.status == null
          ? `${deviceOffline() ? "You're offline" : "We couldn't reach the server"}, so nothing `
            + `was published. Your changes are still here${kept} — publish again once you're connected.`
          : `We couldn't check this listing against the server, so nothing was published. ${e.message}`,
      };
    }
    if (!rec?.listing) return { server: null };
    if (seededFor.current === id) takeServerCopy(rec.listing);
    return { server: rec.listing };
  }, [sessionId, account, takeServerCopy]);

  // `once` is applied at CALL time, not at render: the body reaches the
  // autosave refs through beginPublishing/endPublishing, and a closure over
  // those handed to once() during render is what React's refs rule (rightly)
  // refuses to see as safe. Same in-flight guard, same key.
  // `changes` are form fields to set AND publish with in the same press — a
  // refusal's one-tap fix ("Switch to “Priority Mail” and publish"). Set on
  // the form for what the seller sees afterwards, and merged into this
  // publish directly: the form state above is the PREVIOUS render's, so
  // collect() alone would send the very value eBay just refused.
  const publish = useCallback((mode, changes) => once("publish", async () => {
    setFixTarget(null);
    setPublishResult(null);
    if (changes) {
      for (const [key, value] of Object.entries(changes)) set(key, value);
    }
    const multi = chipTargets && chipTargets.length > 1;
    setAiBusy(mode === "live"
      ? [multi ? "Publishing to your marketplaces…" : "Publishing to eBay…",
         "Uploading photos…", "Crossing the t's…"]
      : ["Saving your draft…"]);
    try {
      const answered = answers.current;
      await beginPublishing();
      // The form as the seller pressed Publish, with the one-tap fix laid
      // over it, and the server copy it was being compared with.
      const mine = changes ? { ...collect(), ...changes } : collect();
      const before = payloadOf(fromListing(saved), saved);
      // Checked against what the server holds now. It used to send the copy
      // the editor was opened on: a price lowered from the card in another
      // tab, a description fixed on the desktop, all went back to the old
      // values -- and went live that way.
      const check = await checkAgainstServer(answers.current !== answered);
      if (check.refused) {
        setPublishResult({ error: true, message: check.refused });
        return;
      }
      // A field both sides changed is the seller's to settle first.
      const latest = check.server ? wireOf(check.server) : null;
      const unsettled = latest
        ? Object.keys(standingOf(conflictsRef.current, wireFields(mine), latest)) : [];
      if (unsettled.length) {
        const names = [...new Set(unsettled.map(fieldLabel))];
        setPublishResult({
          error: true,
          message: `${listOf(names)} ${names.length === 1 ? "was" : "were"} changed on another `
            + "device while you were editing, so nothing was published. Choose which version "
            + "to keep, then publish again.",
        });
        toast(`Keep your ${listOf(names).toLowerCase()} instead of the other device's?`, {
          kind: "warning",
          action: { label: "Keep mine", onClick: () => resolveRef.current?.(unsettled, "mine") },
        });
        return;
      }
      const listing = check.server ? overServer(mine, before, check.server) : mine;
      setSession((s) => ({ ...s, listing }));
      // Same recipe the drafts strip and bulk queue use — see publishListing.
      // The editor is not allowed its own publish path.
      const result = await publishListing(sessionId, listing, chipTargets, mode,
                                          { account: keyAccount });
      // publishListing saves before it publishes, so whatever else happened
      // the server holds `listing` now. The mirror too, at once: a clean draft
      // save closes the editor below, and its last flush on the way out must
      // diff against this save rather than send the same edits again.
      rememberSaved(listing);
      savedRef.current = listing;
      setPublishResult(result);
      // A clean draft save is "done editing" — hand the seller back the screen
      // they opened this listing from, instead of leaving them parked in the
      // editor. Saves with problems stay put so the fix-it highlight has a
      // form to point at.
      let savedClean = false;
      if (result.multi) {
        if (!result.published && mode === "draft") {
          toast(result.message || "Draft saved — find it anytime under Drafts.",
            { kind: "success" });
        }
        // An unconfirmed marketplace has nothing in the form to fix.
        const issues = Object.values(result.results || {})
          .filter((res) => !res.outcome_unknown)
          .flatMap((res) => res.issues || []);
        savedClean = mode === "draft" && !result.published && !issues.length
          && !Object.values(result.results || {}).some((res) => !res.ok);
        if (!result.published && issues.length) {
          const first = fixTargetFor(issues);
          if (first) setFixTarget(first);
        }
      } else {
        // Live success swaps in the PublishedScreen; draft saves get a toast
        // so there's clear feedback even if the result banner is below the fold.
        if (!result.error && !result.published && mode === "draft") {
          toast(result.ebay_draft
            ? "Draft saved here and staged on your eBay account — publish it live when you're ready."
            : "Draft saved — find it anytime under Drafts.", { kind: "success" });
          savedClean = true;
        }
        if (result.error && !outcomeUnknown(result) && result.issues && result.issues.length) {
          const first = fixTargetFor(result.issues);
          if (first) setFixTarget(first);
        }
      }
      // A live publish that did NOT go live says so in the result panel set
      // above, which rides pinned over the publish bar. It used to be a toast
      // as well, from when the panel was the last card at the foot of the
      // form; beside the panel it only said the same thing twice.
      // Reflect the outcome on the card immediately. loadListings is the
      // authority and lands a moment later, but a listing that just went
      // live must never still be sitting under Drafts while it does.
      //
      // The open SESSION carries a status too, and it was the one thing here
      // that never moved: it stayed "draft" for the rest of the visit, so the
      // dashboard went on offering "Continue <title>" for a listing that was
      // already live — the one screen that reads the session rather than the
      // listings cache. Both are updated, or neither should be.
      if (result.published) {
        patchListing(sessionId, { status: "published" });
        setSession((s) => (s && s.sessionId === sessionId
          ? { ...s, status: "published" } : s));
        // What the card says about the video changes with an update: it was
        // waiting to go, and now it is on the listing (or still is not).
        if (videos.length) refreshVideos();
      }
      // The listing went live but our own record of it didn't move. Say it
      // plainly — the danger here is the seller publishing a second time.
      const recordWarning = result.record_warning
        || Object.values(result.results || {}).map((res) => res.record_warning)
          .find(Boolean);
      if (recordWarning) toast(recordWarning, { kind: "warning" });
      loadListings({ quiet: true });
      if (savedClean) {
        // Back to where the seller came from, which is not always the Sell
        // overview: a draft opened out of a batch is reviewed ON the batch
        // screen — its progress, its receipt, its "Publish all" — and
        // jumping to the overview instead took the seller off that screen
        // the moment they saved one item. Clearing the session alone closes
        // the editor onto whichever of the two they were on (NewListing
        // remembers), and it is the same trip the editor's own "Back to
        // batch" button makes.
        if (activeBulk) setSession(null);
        else openListings("drafts");
      }
    } catch (e) {
      // A live publish whose answer was lost and that the store could not
      // confirm (publishListing asked) is not an error the seller made: it
      // may be live. It goes in the result panel as unconfirmed, where the
      // bar stops saying "publish", rather than a toast saying it failed.
      if (e?.unknownOutcome && mode === "live") {
        setPublishResult({ error: true, outcome_unknown: true, message: UNCONFIRMED_PUBLISH });
        loadListings({ quiet: true });
      } else {
        toast(`Publish error: ${e.message}`, { kind: "error" });
      }
    } finally {
      endPublishing();
      setAiBusy(null);
    }
  })(), [collect, sessionId, setSession, loadListings, openListings, patchListing,
      toast, chipTargets, activeBulk, rememberSaved, beginPublishing,
      endPublishing, set, saved, checkAgainstServer, keyAccount,
      videos.length, refreshVideos]);

  // "Check again": what became of a publish nobody could confirm, asked of
  // eBay through the server, with nothing sent (publishShared.checkPublish).
  // The answer lands where the doubt was shown -- the result panel -- and
  // the record it comes back with becomes the editor's server copy, so the
  // next save diffs against the listing as it now stands (on eBay, if it
  // was found) instead of reading its own check as someone else's edit.
  const [checking, setChecking] = useState(false);
  const checkAgain = useCallback(() => once("check-publish", async () => {
    const id = sessionId;
    setChecking(true);
    try {
      const res = await checkPublish(id, { account: keyAccount });
      if (res?.listing && seededFor.current === id) takeServerCopy(res.listing);
      if (res?.state === "confirmed") {
        setPublishResult({ published: true, checked: true,
                           listing_id: res.listing_id, url: res.url,
                           message: res.message });
        patchListing(id, { status: "published" });
        setSession((s) => (s && s.sessionId === id
          ? { ...s, status: "published",
              listing: res.listing ? { ...(s.listing || {}), ...res.listing } : s.listing }
          : s));
        if (res.record_warning) toast(res.record_warning, { kind: "warning" });
      } else if (res?.state === "unknown" || res?.state === "pending") {
        setPublishResult({ error: true, outcome_unknown: true, checked: true,
                           state: res.state, message: res.message,
                           retry_after: res.retry_after });
      } else {
        // Not on eBay (failed), or nothing was in doubt (none): the bar goes
        // back to Publish, and the panel says which.
        setPublishResult({ checked: true, state: res?.state || "none",
                           message: res?.message || "" });
      }
      loadListings({ quiet: true });
    } catch (e) {
      toast(`Couldn't check with eBay: ${e.message}`, { kind: "error" });
    } finally {
      setChecking(false);
    }
  })(), [sessionId, keyAccount, takeServerCopy, patchListing, setSession, toast,
      loadListings]);
  // The record's own word that an eBay create of this listing is in doubt:
  // what the bar shows after a reload, on another device, or in a reinstalled
  // app, where no publish result is in memory to say it.
  const publishDoubt = attemptInDoubt(saved);

  // End (withdraw) the live listing everywhere it's live. Once it is live
  // nowhere the listing has ended, and the server settles the record: the
  // seller's own is kept under Inactive for its grace period (so the editor
  // stays open on it, now settled, with Relist as the action), while a copy
  // the store sync made is removed outright — `removed` says which, and on a
  // removal there is nothing left to show, so the editor closes and goes back
  // to the listings. A listing that turns out to have SOLD is the exception
  // to both. eBay keeps its original endpoint; other marketplaces go through
  // the generic one.
  const endListing = useMemo(() => once("end-listing", async () => {
    setAiBusy(["Ending the listing…"]);
    try {
      const states = session?.listing?.marketplaces || {};
      const others = Object.entries(states)
        .filter(([key, st]) => key !== "ebay" && st?.status === "published")
        .map(([key]) => key);
      // A pre-multi live listing has an eBay id but no marketplaces entry.
      const ebayLive = states.ebay
        ? states.ebay.status === "published"
        : !!session?.listing?.ebay_listing_id;
      let message = "";
      // Whether the record is gone, and — when it isn't — what the server
      // says it became. Both come from the answers rather than being assumed
      // here: a listing still live on another marketplace keeps the status it
      // had, and one that was never on eBay at all goes back to being a
      // draft. Guessing "ended" for all three is what this used to do.
      let removed = false;
      let landedAs = "";
      const read = (res) => {
        message = res?.message || message;
        if (res?.removed) removed = true;
        if (res?.status) landedAs = res.status;
      };
      for (const key of others) {
        try {
          read(await postJson(`/api/${key}/end-listing`, { session_id: sessionId }));
        } catch (e) {
          toast(`Couldn't end it on ${key}: ${e.message}`, { kind: "error" });
        }
      }
      if (ebayLive || !others.length) {
        read(await postJson("/api/ebay/end-listing", { session_id: sessionId }));
      }
      setPublishResult(null);
      if (removed) {
        toast(message || "Listing ended and removed.", { kind: "success" });
        setSession(null);
        loadListings({ quiet: true });
        openListings("active");
        return;
      }
      toast(message
        || (landedAs === "ended"
          ? "Listing ended — it's under Inactive if you want to relist it."
          : "Listing ended."), { kind: "success" });
      setSession((s) => (s ? { ...s, status: landedAs || s.status } : s));
      loadListings({ quiet: true });
    } catch (e) {
      toast(`Couldn't end the listing: ${e.message}`, { kind: "error" });
    } finally {
      setAiBusy(null);
    }
  }), [sessionId, session, setSession, loadListings, openListings, toast]);

  // ---------- the archive (a sold listing) ----------
  // A sold record is not a draft: it is what one finished sale was, so the
  // editor shows it read-only and the server refuses to publish it. Two
  // actions remain, and they are the two an archive needs.

  // Correct the sale's OWN numbers — what it went for and what it cost —
  // which are the inputs to the profit total and the only fields the
  // archive can still get wrong (eBay doesn't always report a sale amount).
  const saveSaleFigures = useMemo(() => once("save-sale-figures", async () => {
    const mine = collect();
    try {
      // Only those two numbers change. The save is still the whole record
      // (there is no narrower door for a sold one), so it is the record as
      // the server holds it with the two figures laid on, not this screen's
      // copy of everything else (audit ED-01).
      const rec = await readListing(sessionId);
      if (rec?.error) throw rec.error;
      const listing = rec?.listing
        ? { ...rec.listing, sold_price: mine.sold_price, purchase_price: mine.purchase_price }
        : mine;
      await postJson(`/api/save/${sessionId}`, listing);
      rememberSaved(listing);
      // The record keeps its sold status (the server never demotes one) —
      // patch the cached copy so the archive card's totals update at once.
      patchListing(sessionId, { listing });
      setSession((cur) => (cur ? { ...cur, listing } : cur));
      toast("Sale figures saved.", { kind: "success" });
    } catch (e) {
      toast(`Couldn't save: ${e.message}`, { kind: "error" });
    }
  }), [collect, sessionId, patchListing, setSession, toast, rememberSaved]);

  // Sell another one. The sold listing itself can never go back on eBay, so
  // this mints a NEW draft from its copy, specifics and surviving photos —
  // the archive record is left exactly as it is.
  const relist = useMemo(() => once("relist", async () => {
    setAiBusy(["Building a fresh listing from this one…"]);
    try {
      const res = await postJson(`/api/listings/${sessionId}/relist`, {});
      await loadListings({ quiet: true });
      setSession({
        sessionId: res.id, listing: res.listing, confidence: null, status: "draft",
      });
      setPublishResult(null);
      // Selling PURGES the photos to reclaim storage, so a relist usually
      // starts with none. Say so — a draft that silently lost its photos
      // reads as a bug, and the seller has to know to add them.
      toast(res.photos
        ? "New draft ready — edit and publish it whenever you like."
        : "New draft ready. Its photos went with the sale, so add fresh ones.",
        { kind: res.photos ? "success" : "warning" });
    } catch (e) {
      toast(`Couldn't start a relist: ${e.message}`, { kind: "error" });
    } finally {
      setAiBusy(null);
    }
  }), [sessionId, loadListings, setSession, toast]);

  // Auto-fill eBay's category item specifics from the photos (fixed-value
  // aspects picked from eBay's allowed values), merged without clobbering
  // anything the seller already entered.
  const autofillSpecifics = useMemo(() => once("autofill-specifics", async () => {
    if (!form.category_id.trim()) {
      toast("Pick an eBay category first — specifics are per category.", { kind: "warning" });
      return;
    }
    setAiBusy(["Reading your photos for eBay item specifics…"]);
    try {
      const res = await postJson(`/api/autofill-specifics/${sessionId}`, {
        session_id: sessionId, listing: collect(), mode: "draft",
      });
      // `enriched_at` rides along: it is the app-wide record that the AI has
      // read this listing against eBay's aspect list, and the editor's copy
      // going stale is how a listing that was just filled gets offered the
      // very same fill again the moment the seller looks at the dashboard.
      const filled = {
        item_specifics: (res.item_specifics || []).map((s) => ({ ...s })),
        ...(res.enriched_at ? { enriched_at: res.enriched_at } : {}),
      };
      setForm((f) => ({ ...f, ...filled }));
      // The route saved the listing it was sent, with these specifics on it
      // -- so the server holds that, and the session's copy should say so
      // too. It used to update the form alone, which left `session.listing`
      // describing a listing the server no longer had.
      const sent = collect();
      setSession((s) => (s ? { ...s, listing: { ...sent, ...filled } } : s));
      rememberSaved({ ...sent, ...filled });
      toast(res.added
        ? `Filled ${res.added} item specific${res.added === 1 ? "" : "s"} from your photos.`
        : "Nothing new to add — your item specifics already look complete.",
        { kind: "success" });
      // Saved server-side, so the record behind every card has changed — and
      // the drafts strip counts unreviewed specifics off it.
      invalidateListings();
    } catch (e) {
      toast(`Couldn't auto-fill specifics: ${e.message}`, { kind: "error" });
    } finally {
      setAiBusy(null);
    }
  }), [form.category_id, sessionId, collect, setForm, setSession, invalidateListings,
      toast, rememberSaved]);

  // Auto-populate item specifics right after a fresh AI identify (session has a
  // confidence score), so listings come SEO-ready with no manual step. Runs
  // once per session, and NOT when reopening a saved listing or a bulk item
  // (confidence is null there) so we never re-spend on an already-filled item.
  // Also NOT when the identify job already ran the server-side enrichment
  // (specificsAutofilled) — re-running the same vision passes seconds later
  // added nothing and charged the account a second time. The effect still
  // fires when the server pass was skipped (no category resolved, taxonomy
  // down), which is exactly when a client-side fill completes the listing.
  //
  // ANY blank aspect starts it, not only a blank REQUIRED one. The required
  // test was the editor asking a narrower question than the pass it triggers:
  // the fill reads the photos against eBay's WHOLE aspect list, required and
  // recommended together, and recommended is where a listing's searchability
  // actually lives. So a draft whose required specifics came back filled and
  // whose twenty recommended ones were blank stood the fill down and left
  // them blank — the seller's only way out being a "Fill 20 with AI" button
  // on the specifics card, for work this listing had already earned. That
  // button is gone (see SpecificsCard); this is what replaces it.
  //
  // Still exactly one call per session: `once` plus the ref below. And still
  // only on a FRESH identify — a later category change brings a whole new
  // aspect set, and re-reading the photos every time a seller re-files a
  // listing they merely reopened would spend a token on every visit. The
  // draft that arrives here has already been filled in end to end (backend
  // _fill_what_is_left); this catches the one case that pass could not,
  // where the category was only settled once the editor asked eBay for it.
  const autoFilledFor = useRef(null);
  useEffect(() => {
    const aspects = categoryMeta.aspects || [];
    const fresh = !!session?.confidence;
    if (!fresh || session?.specificsAutofilled || !aspects.length
      || autoFilledFor.current === sessionId) return;
    if (!aspects.some((a) => !getSpecific(a.name))) return;
    autoFilledFor.current = sessionId;
    autofillSpecifics();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [categoryMeta.aspects, sessionId, session]);

  // ---------- autosave ----------
  // Drafts only (see `saved` above); and never while something else is
  // writing the listing -- a refine or a specifics fill mid-flight (aiBusy),
  // photos or a video going up, a publish running. Each of those ends by
  // handing its result to rememberSaved (or takeServerCopy), and a PATCH
  // racing them would be diffed against a baseline about to move.
  const autosaveOn = !!sessionId && !isLive && !isSold;
  const canSaveNow = autosaveOn && !aiBusy && !addingPhotos && !addingVideo;
  // Unsent edits are written down on the device for any listing this
  // editor changes -- a live one too, whose edits go out only with Update
  // Live Listing and are only ever OFFERED back (see "back in the form").
  // A sold record has its own explicit save.
  const journalOn = !!sessionId && !isSold;

  // The server's copy as a payload, and both sides field by field in the
  // shape the server stores them.
  const savedPayload = useMemo(() => payloadOf(fromListing(saved), saved), [saved]);
  const savedWire = useMemo(() => wireFields(savedPayload), [savedPayload]);
  const formWire = useMemo(() => wireFields(collect()), [collect]);
  // Every field the editor shows differently from the server's copy. Empty
  // until the seller has typed something.
  const unsent = useMemo(
    () => (touched ? changedFields(collect(), savedPayload) : {}),
    [touched, collect, savedPayload]);
  // The conflicts that still stand (see standingOf), and what autosave
  // sends: the unsent fields less those -- they wait for the seller.
  const standing = useMemo(
    () => standingOf(conflicts, formWire, savedWire), [conflicts, formWire, savedWire]);
  const pendingChanges = useMemo(() => {
    if (!autosaveOn) return {};
    const out = { ...unsent };
    for (const f of Object.keys(standing)) delete out[f];
    return out;
  }, [autosaveOn, unsent, standing]);
  const dirty = Object.keys(pendingChanges).length > 0;
  const editConflicts = useMemo(() => Object.entries(standing).map(([f, c]) => ({
    field: f, label: fieldLabel(f), mine: formWire[f], theirs: c.theirs,
  })), [standing, formWire]);

  // Whether the device holds every unsent change. Read as a store: it
  // changes when a write to storage is refused, not when this renders.
  const retained = useSyncExternalStore(
    onJournalChange, () => journalHolds(account, sessionId), () => true);

  // A refused value stays refused until the seller changes one of the
  // fields that carried it; then the problem is over as far as sending goes.
  const refusedStill = saveProblem === "refused" && !!refusedValues
    && Object.entries(refusedValues).every(([f, v]) => same(f, formWire[f], v));
  const problem = saveProblem === "refused" && !refusedStill ? null : saveProblem;

  // ---------- the journal ----------
  // Every change to what is unsent is written down on the device as it
  // happens -- effects run straight after the render that made it -- with
  // the server value each field was changed from, which is what makes
  // laying it back later safe. Nothing is written before the seller types:
  // opening a listing must not touch the entry it is about to restore.
  useEffect(() => {
    if (!journalOn || formFor !== sessionId || !touched || discarding.current) return;
    keepUnsent(account, sessionId, {
      unsent, conflicts: standing, savedPayload, live: isLive, title: formWire.title,
    });
  }, [journalOn, formFor, sessionId, touched, account, unsent, standing, savedPayload,
      isLive, formWire.title]);

  // The same write from the newest values, for the moments no render is
  // coming: the app leaving the screen, the editor unmounting, Done. The
  // server copy is read from its mirror, which a whole-listing save moves
  // at once. Answers { kept, unsent }: whether the device holds it, and how
  // many fields are not on the server.
  const keepNow = useRef(null);
  useEffect(() => {
    keepNow.current = () => {
      if (!journalOn || formFor !== sessionId || !touched) return { kept: true, unsent: 0 };
      const base = savedRef.current;
      const basePayload = payloadOf(fromListing(base), base);
      const current = collect();
      const now = changedFields(current, basePayload);
      const count = Object.keys(now).length;
      if (discarding.current) return { kept: journalHolds(account, sessionId), unsent: count };
      const held = standingOf(conflictsRef.current, wireFields(current), wireFields(basePayload));
      const kept = keepUnsent(account, sessionId, {
        unsent: now, conflicts: held, savedPayload: basePayload, live: isLive,
        title: wire("title", current.title),
      });
      return { kept, unsent: count };
    };
  });

  // Signed in as this account: its journal may be written again, even if
  // the store has not said so yet (lib/editJournal.resumeAccount).
  useEffect(() => {
    if (account !== GUEST) resumeAccount(account);
  }, [account]);

  // ---------- back in the form ----------
  // What the journal holds for a listing when it opens (audit 5.7a), laid
  // over the server's copy field by field: already there, dropped; the
  // server still holding what the edit was made over, laid back, and sent
  // by autosave as usual; anything else, a conflict for the seller. A
  // listing that went live meanwhile gets nothing laid back by itself: the
  // edits are offered, and go out only with Update Live Listing.
  const restoredFor = useRef(null);
  const layBack = useCallback((id, values) => {
    if (seededFor.current !== id) return;
    const shown = fromListing(values);
    setForm((f) => {
      const out = { ...f };
      for (const k of Object.keys(values)) out[k] = shown[k];
      return out;
    });
    setTouched(true);
  }, []);
  useEffect(() => {
    if (!journalOn || formFor !== sessionId || restoredFor.current === sessionId) return;
    restoredFor.current = sessionId;
    const entry = getEdit(account, sessionId);
    if (!entry) return;
    const server = wireOf(saved);
    const back = {};
    const held = {};
    for (const [f, m] of Object.entries(entry.mine)) {
      if (same(f, server[f], m)) continue;
      back[f] = m;
      if (!(f in entry.base) || !same(f, server[f], entry.base[f])) {
        held[f] = { theirs: server[f], base: entry.base[f] };
      }
    }
    if (!Object.keys(back).length) {
      removeEdit(account, sessionId);
      return;
    }
    const id = sessionId;
    const when = timeOf(entry.at);
    // A field changed elsewhere since the edit was made goes back as a
    // conflict, never over the other side's value -- for a live listing
    // too, where Update Live Listing would otherwise carry the older edit
    // over a revision made in Seller Hub or on the desktop.
    const putBack = () => {
      if (seededFor.current !== id) return;
      conflictsRef.current = { ...conflictsRef.current, ...held };
      setConflicts(conflictsRef.current);
      layBack(id, back);
      const names = [...new Set(Object.keys(held).map(fieldLabel))];
      if (names.length) {
        toast(`${listOf(names)} ${names.length === 1 ? "was" : "were"} changed on another device `
          + "since. Your version is still here and hasn't been saved over it.", {
          kind: "warning",
          action: { label: "Use theirs", onClick: () => resolveRef.current?.(Object.keys(held), "theirs") },
        });
      }
    };
    if (isLive) {
      toast(`You changed this listing at ${when}, and those changes never reached eBay.`, {
        kind: "warning", sticky: true,
        action: { label: "Put them back", onClick: putBack },
      });
      return;
    }
    // Restoring from the device's journal, an external store, once per
    // listing opened (the ref guard above): it cannot be derived during
    // render, because reading it there would also have to remove a spent
    // entry, and a render must not write storage.
    toast(`Restored changes from ${when} that hadn't been saved yet.`, { kind: "info" });
    putBack();
  }, [journalOn, formFor, sessionId, account, saved, isLive, toast, layBack]);

  // ---------- a save that did not land ----------
  // Tried again later: after AUTOSAVE_RETRY_MS in turn, then every 30
  // seconds, and at once when the connection or the app comes back. Said
  // ONCE, on the way into the problem: the save state carries it from
  // there, and a toast per retry during an outage is a wall of toasts over
  // the field the seller is typing in. Not the request layer's sentence
  // either -- "check before trying again, so you don't do it twice" is the
  // publish's warning; a save of the same values twice is harmless.
  const retryLater = useCallback((kind, text, who, id) => {
    const first = problemRef.current == null;
    noteProblem(kind, text);
    setSaveState("error");
    if (first) {
      toast("Couldn't save your changes just now — still trying. "
        + (journalHolds(who, id) ? "They're kept on this device in the meantime."
          : "Until then they're only on this screen."), { kind: "warning" });
    }
    const delay = AUTOSAVE_RETRY_MS[Math.min(retryStep.current, AUTOSAVE_RETRY_MS.length - 1)];
    retryStep.current += 1;
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      flushRef.current?.();
    }, delay);
  }, [noteProblem, toast]);

  const saveFailed = useCallback(async (e, { id, who, changes }) => {
    const status = e?.status;
    if (status === 409) {
      // Today's server: the listing is live, and eBay's to update. A server
      // that checks `_base` may answer 409 when the row moved under this
      // save as well; the copy it holds says which.
      const rec = await readListing(id);
      if (seededFor.current !== id || gone.current) return;
      if (rec?.listing && rec.status && !LIVE_STAGES.has(rec.status)) {
        const held = takeServerCopy(rec.listing);
        if (Object.keys(held).length) {
          retryStep.current = 0;
          noteProblem(null);
          setSaveState("idle");
          return;
        }
        retryLater("server", e.message, who, id);
        return;
      }
      noteProblem("live", e.message);
      setSaveState("off");
      return;
    }
    if (status == null || status >= 500 || status === 429) {
      const text = status != null ? e.message
        : deviceOffline() ? "You're offline." : "Can't reach the server.";
      retryLater(status == null ? "offline" : "server", text, who, id);
      return;
    }
    // A 403 or 404: the listing is not there for this account. Anything
    // else -- 400, 413, 422, and a 401 the request layer has already turned
    // into a sign-in prompt -- the server would refuse again as it is.
    const kind = status === 403 || status === 404 ? "gone" : "refused";
    if (problemRef.current !== kind) {
      toast(`Couldn't save your changes. ${e.message}`, { kind: "error" });
    }
    if (kind === "refused") setRefusedValues(changes);
    noteProblem(kind, e.message);
    setSaveState("error");
  }, [noteProblem, retryLater, takeServerCopy, toast]);

  // Send what differs, now. Returns once the server has answered (or
  // refused). Publish and the menu's exits await it; the timer below calls
  // it; the app leaving the screen calls it with `keepalive`, so the request
  // outlives the page.
  const flushSave = useCallback(async ({ keepalive = false } = {}) => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (!autosaveOn || !sessionId) return;
    const id = sessionId;
    const who = account;
    const before = savedRef.current;
    const heldBefore = standing;
    // One PATCH at a time. One already out is waited for, and then whatever
    // was typed meanwhile is diffed against the baseline IT moved -- so a
    // Done pressed mid-flight sends the keystrokes after the flight too,
    // rather than closing the editor on them. (Unless another listing has
    // opened meanwhile: the mirror describes that one now.)
    if (pendingSave.current) await pendingSave.current.catch(() => {});
    const onThis = seededFor.current === id;
    const base = onThis ? savedRef.current : before;
    const basePayload = payloadOf(fromListing(base), base);
    const current = collect();
    const changes = changedFields(current, basePayload);
    const held = onThis
      ? standingOf(conflictsRef.current, wireFields(current), wireFields(basePayload))
      : heldBefore;
    for (const f of Object.keys(held)) delete changes[f];
    if (!Object.keys(changes).length) return;
    // Each field with the value it was changed from, for a server that
    // checks (audit 5.4) -- today's drops the key.
    const sentBase = {};
    for (const f of Object.keys(changes)) sentBase[f] = wire(f, basePayload[f]);
    const body = JSON.stringify({ ...changes, _base: sentBase });
    const here = () => seededFor.current === id && !gone.current;
    if (here()) setSaveState("saving");
    const run = (async () => {
      try {
        const res = await api(`/api/listings/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body,
          timeoutMs: AUTOSAVE_TIMEOUT_MS,
          ...(keepalive && body.length <= KEEPALIVE_MAX_CHARS ? { keepalive: true } : {}),
        });
        answers.current += 1;
        // A checking server names the fields it did not take; the rest of
        // what was sent is on the server.
        const notTaken = new Set((Array.isArray(res?.conflicts) ? res.conflicts : [])
          .map((c) => c?.field).filter(Boolean));
        const applied = {};
        for (const [f, v] of Object.entries(changes)) if (!notTaken.has(f)) applied[f] = v;
        // The merged listing comes back (main.py patch_listing); a server
        // that sent none is taken at its word that what was sent is held.
        const listing = res?.listing || { ...(base || {}), ...applied };
        forgetAcknowledged(who, id, applied);
        // Still on this listing? A seller who opened another one mid-flight
        // must not have its editor told about this one's save.
        if (here()) {
          takeServerCopy(listing, { applied });
          retryStep.current = 0;
          noteProblem(null);
          setSaveState("saved");
        }
        // The card in the grid, without a refetch: a refetch per keystroke
        // re-sorts the drafts under the editor and re-reads the whole store.
        patchListing(id, { listing });
      } catch (e) {
        // Gone: nothing left to say "retrying", and a retry timer would
        // knock on the server from a closed editor until a reload. The edit
        // stays on the device (lib/editJournal) for the next open, or for
        // lib/editReplay.
        if (!here()) return;
        await saveFailed(e, { id, who, changes });
      } finally {
        pendingSave.current = null;
      }
    })();
    pendingSave.current = run;
    await run;
  }, [autosaveOn, sessionId, account, standing, collect, patchListing, takeServerCopy,
      noteProblem, saveFailed]);
  useEffect(() => { flushRef.current = flushSave; });

  // Send now, and start the backoff again: the Retry button.
  const retrySave = useCallback(() => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    retryStep.current = 0;
    noteProblem(null);
    return Promise.resolve(flushRef.current?.());
  }, [noteProblem]);

  // Read the listing as the server holds it and lay it under the form. A
  // listing deleted meanwhile says so; one that went live elsewhere becomes
  // live here too, so its edits go out with Update Live Listing.
  const refreshFromServer = useCallback(async () => {
    if (!sessionId) return null;
    const id = sessionId;
    if (pendingSave.current) await pendingSave.current.catch(() => {});
    const rec = await readListing(id);
    if (seededFor.current !== id || gone.current) return null;
    if (rec?.gone) {
      noteProblem("gone", rec.error?.message || "This listing isn't on the server any more.");
      setSaveState("error");
      return null;
    }
    if (!rec?.listing) return null;
    takeServerCopy(rec.listing);
    if (rec.status) {
      setSession((cur) => (cur && cur.sessionId === id && cur.status !== rec.status
        ? { ...cur, status: rec.status } : cur));
    }
    return rec.listing;
  }, [sessionId, noteProblem, takeServerCopy, setSession]);

  // Keep the seller's side, or take theirs, field by field. "mine" leaves
  // the field simply unsent against their value, so it goes out with
  // `_base` = theirs: a checking server takes it only if theirs is still
  // what it holds. "theirs" puts their value in the form.
  const resolveEditConflict = useCallback((field, choice) => {
    const fields = (Array.isArray(field) ? field : [field])
      .filter((f) => conflictsRef.current[f]);
    if (!fields.length) return;
    const next = { ...conflictsRef.current };
    const theirs = {};
    for (const f of fields) {
      theirs[f] = next[f].theirs;
      delete next[f];
    }
    conflictsRef.current = next;
    setConflicts(next);
    if (choice === "theirs") {
      const shown = fromListing(theirs);
      setForm((f) => {
        const out = { ...f };
        for (const k of fields) out[k] = shown[k];
        return out;
      });
    }
    setTouched(true);
  }, []);
  useEffect(() => { resolveRef.current = resolveEditConflict; });

  // ---------- the app leaving the screen, and coming back ----------
  // Leaving is the last moment anything is sure to run (lib/appLifecycle):
  // the edit is written down synchronously, and a save with `keepalive` is
  // started, which the browser finishes even if the page is frozen or
  // killed. Coming back retries a save the outage stopped, and after a
  // while away asks the server what changed, before the seller types over
  // it. A connection coming back retries at once.
  const comeBack = useRef(null);
  useEffect(() => {
    comeBack.current = (awayMs = 0) => {
      const p = problemRef.current;
      if (p === "offline" || p === "server") {
        if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
        flushRef.current?.();
      } else if (awayMs > STALE_AFTER_MS && !pendingSave.current) {
        refreshFromServer();
      }
    };
  });
  useEffect(() => onBackground(() => {
    hiddenAt.current = Date.now();
    keepNow.current?.();
    if (!pendingSave.current) flushRef.current?.({ keepalive: true });
  }), []);
  useEffect(() => onForeground(() => {
    const away = hiddenAt.current ? Date.now() - hiddenAt.current : 0;
    hiddenAt.current = 0;
    comeBack.current?.(away);
  }), []);
  useEffect(() => onConnectivityChange((state) => {
    if (state === "online") comeBack.current?.(0);
  }), []);

  // Leaving the editor. Every way out -- Done, Back, a tab in the nav,
  // another screen -- unmounts this hook or re-seeds it, and the debounce's
  // cleanup below cancels the timer that would have sent the last edit. So
  // whatever is unsent is written down and goes now (once: see `gone`),
  // with `keepalive`, since an unmount may be the page itself going.
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (discarding.current) return;
      keepNow.current?.();
      flushRef.current?.({ keepalive: true });
    };
  }, []);

  // Done and Back (see the save contract at the top). They never wait on
  // the network when the device holds the edit: the save carries on, or is
  // laid back the next time the listing opens.
  const closeEditor = useCallback(async ({ maxWaitMs = 2500 } = {}) => {
    const state = keepNow.current?.() || { kept: true, unsent: 0 };
    if (!state.unsent) return { saved: true, retained: true };
    if (!autosaveOn) return { saved: false, retained: state.kept };
    const sending = Promise.resolve(flushRef.current?.()).catch(() => {});
    if (state.kept) return { saved: false, retained: true };
    let timer = null;
    await Promise.race([sending, new Promise((r) => { timer = setTimeout(r, maxWaitMs); })]);
    clearTimeout(timer);
    const after = keepNow.current?.() || state;
    return { saved: !after.unsent, retained: after.kept };
  }, [autosaveOn]);

  // The seller chose to discard: no flush on the way out, no retry left
  // armed to send the edits a moment later, and nothing left on the device
  // to lay them back next time.
  const discardUnsaved = useCallback(() => {
    discarding.current = true;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (sessionId) removeEdit(account, sessionId);
  }, [sessionId, account]);

  // The debounce. Every edit re-runs this; the cleanup of the previous run
  // cancels its timer, so the PATCH goes AUTOSAVE_DELAY_MS after the LAST
  // keystroke rather than after each one. Nothing is armed while a PATCH is
  // out (when it lands, `saved` moves, pendingChanges is recomputed, and
  // this runs again for whatever was typed meanwhile), nor while a problem
  // stands: the retry timer has that, or the seller does.
  useEffect(() => {
    if (!canSaveNow || !dirty || problem) return undefined;
    if (pendingSave.current || publishingRef.current) return undefined;
    const id = setTimeout(() => {
      if (saveTimer.current === id) saveTimer.current = null;
      flushRef.current?.();
    }, AUTOSAVE_DELAY_MS);
    saveTimer.current = id;
    return () => {
      clearTimeout(id);
      if (saveTimer.current === id) saveTimer.current = null;
    };
  }, [pendingChanges, dirty, canSaveNow, problem]);

  // What the header shows, in one word. "dirty" outranks "saved": a save that
  // landed a moment ago says nothing about the keystroke since.
  const saveStatus = !autosaveOn ? "off"
    : saveState === "saving" ? "saving"
    : saveState === "error" ? "error"
    : saveState === "off" ? "off"
    : dirty ? "dirty"
    : saveState === "saved" ? "saved"
    : "idle";

  // The sentence under it (see the save contract at the top).
  const notKept = "This device couldn't keep a copy, so your changes are only on this screen";
  const saveReason = !problem ? ""
    : problem === "offline"
      ? `${problemText} ${retained
        ? "Your changes are kept on this device and will be sent when the connection is back."
        : `${notKept} until then.`}`
      : retained ? problemText : `${problemText} ${notKept}.`;

  // The one state to draw, first match wins (the save contract at the top).
  const saveView = editConflicts.length ? "conflict"
    : problem === "offline" ? (retained ? "offline" : "failed")
    : problem ? "failed"
    : dirty || saveStatus === "saving" ? "saving"
    : saveStatus === "saved" ? "saved"
    : null;

  // ---------- what is stopping this listing from reaching eBay ----------
  // The editor's copy of the app-wide blocker list, with the one thing only
  // the editor knows: the category's required item specifics, loaded into
  // categoryMeta. Everything downstream — the card chips, the publish bar,
  // the jump buttons — reads this and nothing else, so a card can only be
  // flagged for a reason that genuinely blocks a publish.
  // Checked against the contract this listing will actually publish under:
  // "revise" for one that is already live on eBay (the Update button), "live"
  // for a draft or a relist. Editing a live listing was being held to the
  // create contract, so a seller could be locked out of fixing a typo by a
  // package weight eBay never asked them for.
  // And against every marketplace the publish is going to: with Etsy among
  // the chips, Etsy's own rules (its category, who/when made, its three
  // profiles) join the list, judged against the shop's settings the store
  // holds — so "Ready to publish" means ready for all of them.
  const blockers = useMemo(
    () => blockersFor(collect(), chipTargets, {
      aspects: categoryMeta.aspects.length ? categoryMeta.aspects : null,
      conditions: categoryMeta.conditions.length ? categoryMeta.conditions : null,
      mode: isLive ? "revise" : "live",
      etsySettings: etsyOptions && !etsyOptions.error ? etsyOptions : null,
    }),
    [collect, categoryMeta.aspects, categoryMeta.conditions, chipTargets, isLive,
      etsyOptions]);

  // Which fields are keeping this listing off eBay right now, and how sure we
  // are. Two levels, the same pair the item-specifics grid has always drawn:
  // "warn" (amber) is our own reading of eBay's rules — required and still
  // empty — and "true" (red) is the marketplace or the server naming the
  // field in an actual refusal, which outranks a prediction.
  //
  // Read from the LIVE blocker list, not from fixTarget alone. fixTarget is
  // set by a publish attempt inside this editor and dies with the component,
  // so a seller whose publish failed in the bulk queue, or who simply came
  // back to the draft later, opened a form with nothing marked at all and no
  // way to tell which field was missing. That was the whole complaint, and
  // the information was already here — `blockers` knows on every render.
  const blockedTargets = useMemo(
    () => new Set(blockers.map((b) => b.target).filter(Boolean)),
    [blockers]);
  const fixLevel = useCallback(
    (target) => (fixTarget && fixTarget === target ? "true"
      : blockedTargets.has(target) ? "warn" : undefined),
    [fixTarget, blockedTargets]);

  // ---------- completion per workflow card ----------
  // Three states, and the distinction between the last two is the whole
  // point: "attention" means eBay refuses the listing until this card is
  // dealt with, "todo" means the card is simply empty and publishing is
  // unaffected. Only cards holding a blocker get "attention" — a description
  // the seller skipped, or specifics the category doesn't require, no longer
  // wear the same warning as a missing price.
  const completion = useMemo(() => {
    const blocked = new Set(blockers.map((b) => b.target));
    const state = (target, filled) =>
      blocked.has(target) ? "attention" : (filled ? "complete" : "todo");
    return {
      // An imported eBay listing has no local files — its photos live on eBay,
      // so image_urls counts as complete.
      photos: state("photos",
        (form.images || []).length > 0 || (form.image_urls || []).length > 0),
      title: state("title", form.title.trim()),
      category: state("category", form.category_id.trim()),
      specifics: state("specifics",
        form.item_specifics.some((s) => s.name.trim())),
      // Price and condition are two sections now (LISTING_REDESIGN.md,
      // "Condition"), so each answers for itself.
      price: state("price",
        Number(form.price) > 0 || Number(form.auction_start_price) > 0),
      condition: state("condition", (form.condition || "").trim()),
      shipping: state("weight", weightOz(form) > 0),
      // eBay doesn't require a description — we fall back to the title — so
      // an empty one is grey, never a warning, and never counts toward the
      // publish bar's blocker count.
      description: form.description.trim() ? "complete" : "todo",
      // A trading card's own section: what the seller still has to settle
      // about it (lib/cards.cardBlockers, inside the blocker list).
      card: state("card", !!form.card?.confirmed || !!form.card?.verified),
    };
  }, [form, blockers]);

  return {
    sessionId, form, set, collect, adoptConflictAnswer, adoptListing, setCardRecord,
    discardUnsaved,
    isLive, isSold, ebayListingId, endListing,
    saveSaleFigures, relist,
    aiBusy,
    marketTargets, toggleMarketTarget, chipTargets,
    publish, publishResult, runPreflight, dismissPublishResult,
    checkAgain, checking, publishDoubt,
    fixTarget, setFixTarget, fixLevel,
    refine,
    suggestCategories, catSuggestions, chooseCategory,
    checkMarketPrice, priceData,
    categoryMeta,
    getSpecific, getSpecificValues, upsertSpecific,
    toggleSpecificValue,
    deleteImage, reorderImages, addImages, addingPhotos, addingStatus,
    videos, addVideo, removeVideo, addingVideo,
    imageVersions, imageBase, bumpImageVersion,
    completion, blockers,
    // Autosave: the one-word status for the header, and a way to send what
    // is unsaved now (the publish path and the menu's exits use it).
    saveStatus, flushSave,
    // The rest of the save contract (see the top of this file).
    saveProblem: problem, saveReason, retained, editConflicts, saveView,
    retrySave, resolveEditConflict, refreshFromServer, closeEditor,
  };
}
