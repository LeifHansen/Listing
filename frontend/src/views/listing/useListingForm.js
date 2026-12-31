import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api, pollJob, postJson, patchJson, downscaleAllForUpload, UPLOAD_TIMEOUT_MS,
} from "@/lib/api";
import { changedFields } from "@/lib/fieldDiff";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { once } from "@/lib/utils";
import { turnedUprightMessage } from "@/lib/turnedUpright";
import {
  descriptorsFor, fitDescriptors, nearestCondition, sameDescriptors,
} from "@/lib/conditions";
import {
  publishListing, usePublishTargets, fixTargetFor,
} from "./publishShared";
import { blockersFor, weightOz } from "./blockers";
import {
  specificRowIndex, specificValues,
  toggleSpecificValue as toggleValue,
} from "./specifics";

/* All state + actions for the listing workflow. The form object mirrors the
   backend Listing model; item_specifics stays the single source of truth for
   both the free-form rows and the category-required aspect fields. */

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
// failed send is retried after each of these, in turn, then the last again.
export const AUTOSAVE_DELAY_MS = 1500;
export const AUTOSAVE_RETRY_MS = [2000, 5000, 15000];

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

export function useListingForm() {
  const {
    session, setSession, health, loadListings, invalidateListings,
    openListings, patchListing, activeBulk, etsyOptions,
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
  // idle: nothing to say yet. saving: a PATCH in flight. saved: the last
  // PATCH landed. error: the last PATCH failed and will be retried. off: the
  // server refused the autosave for this listing (a 409) -- the explicit
  // buttons still work. ("Unsaved" is not a state: it is derived from the
  // diff, see pendingChanges.)
  const [saveState, setSaveState] = useState("idle");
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
    }
  }, [sessionId, session]);

  // Record the listing as the server now holds it. Called by every path that
  // writes -- see savedRef above.
  const rememberSaved = useCallback((listing) => {
    if (listing) setSaved(listing);
  }, []);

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

  // One-click by default; pass a confirmFn to gate it behind a dialog.
  // Optimistic: the tile disappears immediately and comes back only if the
  // server delete fails.
  //
  // The SESSION is updated alongside the form (setImages), and the server's
  // remaining list is applied on top. Both matter beyond tidiness: the delete
  // is now persisted server-side (see /api/delete-image), so its answer is
  // the list the next reorder is checked against.
  const deleteImage = useCallback(async (name, confirmFn) => {
    const prev = form.images || [];
    if (prev.length <= 1) {
      toast("A listing needs at least one photo — add another before deleting this one.", { kind: "warning" });
      return;
    }
    if (confirmFn && !(await confirmFn({
      title: "Delete this photo?",
      message: "This can't be undone.",
      confirmLabel: "Delete",
      danger: true,
    }))) return;
    const next = prev.filter((n) => n !== name);
    setImages(next);
    try {
      const res = await postJson("/api/delete-image", { session_id: sessionId, name });
      const saved = Array.isArray(res?.images) && res.images.length ? res.images : next;
      if (saved.join("|") !== next.join("|")) setImages(saved);
      // Deleting the FIRST photo changes the thumbnail every card renders.
      invalidateListings();
    } catch (e) {
      setImages(prev);
      toast(`Couldn't delete the photo: ${e.message}`, { kind: "error" });
    }
  }, [form.images, sessionId, setImages, invalidateListings, toast]);

  // Persist a new photo order. The FIRST image is the eBay gallery/hero photo,
  // so order matters — it must survive a reload and be what we publish. Update
  // the form + session immediately (optimistic) and save in the background.
  // Persist a new photo order. Two things this deliberately does NOT do any
  // more: send the whole listing (a drag could overwrite a title being edited
  // in another tab with a stale copy), and swallow the failure. It used to end
  // in `.catch(() => {})`, so a rejected save left the new order on screen,
  // saved nowhere, until a reload quietly put it back — which is the seller
  // dragging their main photo into place and finding it moved again later.
  const reorderImages = useCallback(async (nextImages) => {
    const imgs = [...nextImages];
    const previous = form.images || [];
    setImages(imgs);
    if (!sessionId) return;
    try {
      const res = await patchJson(`/api/listings/${sessionId}/images/order`,
        { images: imgs });
      // The server's answer wins — it is what eBay will be handed.
      const saved = res.images || imgs;
      if (saved.join("|") !== imgs.join("|")) setImages(saved);
      // The first image is the card's thumbnail, so a reorder can change what
      // every listing card is showing.
      invalidateListings();
    } catch (e) {
      setImages(previous);
      toast(`Photo order not saved: ${e.message}`, { kind: "error" });
    }
  }, [form.images, sessionId, setImages, invalidateListings, toast]);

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
        let payload;
        if (now && now.sessionId === sessionId) {
          // Still on this listing: onto its photos and fields as they are
          // now, which is also what the editor goes on showing.
          const next = append(now.images);
          setImages(next);
          payload = { ...now.collect(), images: next };
        } else {
          // The seller has moved on to another listing, whose editor this
          // must not touch. The photos still belong on THIS one, so they go
          // onto the copy the server holds rather than onto a snapshot from
          // before the add.
          const rec = await api(`/api/listings/${sessionId}`);
          const saved = rec.listing || {};
          payload = { ...saved, images: append(saved.images || []) };
        }
        // Awaited, inside the try: a rejected save left the new photos on
        // screen and saved nowhere, so a reload lost them with no error ever
        // shown -- the same trap reorderImages above documents having fixed.
        // The outer catch turns it into "Couldn't add photos: ...".
        await postJson(`/api/save/${sessionId}`, payload);
        // A full save: the server holds exactly `payload` now.
        if (now && now.sessionId === sessionId) rememberSaved(payload);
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
  }, [sessionId, setImages, invalidateListings, toast, rememberSaved]);

  // ---------- the listing's video ----------
  // eBay takes ONE video per listing, MP4, and this is the whole of the
  // feature: pick the file, it goes up (a .mov is made an MP4 on the server
  // first), eBay moderates it. No trimming, no thumbnail picking — eBay
  // produces its own renditions from whatever it is given, so an editing pass
  // here would cost the seller quality to make something eBay throws away.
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
      const added = res.videos || [];
      rememberVideos(added);
      const converting = added.some((v) => v.status === "CONVERTING");
      toast(isLive
        ? (converting
          ? "Video added. Once it's converted, press Update Live Listing to put it on eBay."
          : "Video added. Press Update Live Listing to put it on eBay.")
        : (converting
          ? "Video added and converting. It goes to eBay for review when you publish."
          : "Video added. It goes to eBay for review when you publish."),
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
  // A conversion is the exception: that one is ours, takes a minute or so, and
  // the seller is waiting to see it, so it is asked about more often.
  const videoConverting = videos.some((v) => v.status === "CONVERTING");
  const videoPending = videoConverting || videos.some(
    (v) => !v.status || v.status === "PENDING_UPLOAD" || v.status === "PROCESSING");
  useEffect(() => {
    if (!sessionId || !videos.length || !videoPending || addingVideo) return undefined;
    let alive = true;
    const id = setInterval(() => refreshVideos(() => alive),
      videoConverting ? 5000 : 20000);
    return () => { alive = false; clearInterval(id); };
  }, [sessionId, videos.length, videoPending, videoConverting, addingVideo, refreshVideos]);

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
      await beginPublishing();
      const listing = changes ? { ...collect(), ...changes } : collect();
      setSession((s) => ({ ...s, listing }));
      // Same recipe the drafts strip and bulk queue use — see publishListing.
      // The editor is not allowed its own publish path.
      const result = await publishListing(sessionId, listing, chipTargets, mode);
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
        const issues = Object.values(result.results || {})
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
        if (result.error && result.issues && result.issues.length) {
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
      toast(`Publish error: ${e.message}`, { kind: "error" });
    } finally {
      endPublishing();
      setAiBusy(null);
    }
  })(), [collect, sessionId, setSession, loadListings, openListings, patchListing,
      toast, chipTargets, activeBulk, rememberSaved, beginPublishing,
      endPublishing, set, videos.length, refreshVideos]);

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
    const listing = collect();
    try {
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
  // handing its result to rememberSaved, and a PATCH racing them would be
  // diffed against a baseline about to move.
  const autosaveOn = !!sessionId && !isLive && !isSold;
  const canSaveNow = autosaveOn && !aiBusy && !addingPhotos && !addingVideo;
  // What the editor shows that the server does not hold -- the diff, by
  // field, in the shape the server stores (lib/fieldDiff). Empty until the
  // seller has typed something.
  const pendingChanges = useMemo(
    () => (autosaveOn && touched
      ? changedFields(collect(), payloadOf(fromListing(saved), saved)) : {}),
    [autosaveOn, touched, collect, saved]);
  const dirty = Object.keys(pendingChanges).length > 0;

  // Send what differs, now. Returns once the server has answered (or refused).
  // Publish and Done await it; the timer below calls it.
  const flushSave = useCallback(async () => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (!autosaveOn || !sessionId) return;
    const id = sessionId;
    const before = savedRef.current;
    // One PATCH at a time. One already out is waited for, and then whatever
    // was typed meanwhile is diffed against the baseline IT moved -- so a
    // Done pressed mid-flight sends the keystrokes after the flight too,
    // rather than closing the editor on them. (Unless another listing has
    // opened meanwhile: the mirror describes that one now.)
    if (pendingSave.current) await pendingSave.current.catch(() => {});
    const base = seededFor.current === id ? savedRef.current : before;
    const changes = changedFields(collect(), payloadOf(fromListing(base), base));
    if (!Object.keys(changes).length) return;
    if (seededFor.current === id) setSaveState("saving");
    const run = (async () => {
      try {
        const res = await patchJson(`/api/listings/${id}`, changes);
        // The server answers with the merged listing (main.py patch_listing)
        // so the baseline is what it holds, not what was sent.
        const listing = res?.listing || { ...(savedRef.current || {}), ...changes };
        // Still on this listing? A seller who opened another one mid-flight
        // must not have its editor told about this one's save.
        if (seededFor.current === id) {
          // The mirror is written here as well as by its effect: a flush
          // waiting on this very PATCH reads it the moment the await
          // returns, before React has rendered the state change.
          savedRef.current = listing;
          setSaved(listing);
          retryStep.current = 0;
          setSaveState("saved");
        }
        // The card in the grid, without a refetch: a refetch per keystroke
        // re-sorts the drafts under the editor and re-reads the whole store.
        patchListing(id, { listing });
      } catch (e) {
        // Gone: nothing left to say "retrying", and a retry timer would
        // knock on the server from a closed editor until a reload.
        if (seededFor.current !== id || gone.current) return;
        if (e?.status === 409) {
          // The server's own rule: this listing is eBay's to update, not a
          // timer's. The gate above should have said so first; if it did
          // not, stop trying rather than knock every 1.5 seconds.
          setSaveState("off");
          return;
        }
        // Retried, with a widening gap, and said ONCE: the indicator carries
        // the state from here, and a toast per failed retry during an outage
        // is a wall of toasts over the field the seller is typing in.
        const delay = AUTOSAVE_RETRY_MS[Math.min(retryStep.current, AUTOSAVE_RETRY_MS.length - 1)];
        if (retryStep.current === 0) {
          toast(`Couldn't save your changes just now — still trying. ${e.message}`,
            { kind: "warning" });
        }
        retryStep.current += 1;
        setSaveState("error");
        saveTimer.current = setTimeout(() => {
          saveTimer.current = null;
          flushRef.current?.();
        }, delay);
      } finally {
        pendingSave.current = null;
      }
    })();
    pendingSave.current = run;
    await run;
  }, [autosaveOn, sessionId, collect, patchListing, toast]);
  useEffect(() => { flushRef.current = flushSave; });

  // Leaving the editor. Done, Back and the menu's exits await flushSave; the
  // other ways out -- a tab in the nav, another screen -- unmount this hook,
  // and the debounce's cleanup below cancels the timer that would have sent
  // the last edit. So whatever is unsent goes now (once: see `gone`).
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (!discarding.current) flushRef.current?.();
    };
  }, []);

  // The seller chose to discard: no flush on the way out, and no retry left
  // armed to send the edits a moment later.
  const discardUnsaved = useCallback(() => {
    discarding.current = true;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
  }, []);

  // The debounce. Every edit re-runs this; the cleanup of the previous run
  // cancels its timer, so the PATCH goes AUTOSAVE_DELAY_MS after the LAST
  // keystroke rather than after each one. Nothing is armed while a PATCH is
  // out: when it lands, `saved` moves, pendingChanges is recomputed, and
  // this runs again for whatever was typed meanwhile.
  useEffect(() => {
    if (!canSaveNow || !dirty) return undefined;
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
  }, [pendingChanges, dirty, canSaveNow]);

  // What the header shows, in one word. "dirty" outranks "saved": a save that
  // landed a moment ago says nothing about the keystroke since.
  const saveStatus = !autosaveOn ? "off"
    : saveState === "saving" ? "saving"
    : saveState === "error" ? "error"
    : saveState === "off" ? "off"
    : dirty ? "dirty"
    : saveState === "saved" ? "saved"
    : "idle";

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
    // is unsaved now (Done and the publish path use it).
    saveStatus, flushSave,
  };
}
