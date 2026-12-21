import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import {
  AlertCircle, Camera, ChevronRight, CircleCheck, ExternalLink, Eye, Images,
  MapPin, PencilLine, Plus, Square, Tag, Video, X,
} from "lucide-react";
import { conditionSummary } from "@/lib/conditions";
import { cn, mediaUrl } from "@/lib/utils";
import {
  api, postJson, downscaleForUpload, extractFrames, PHOTO_ACCEPT,
  UPLOAD_TIMEOUT_MS, MODEL_TIMEOUT_MS,
} from "@/lib/api";
import { hasAiConsent } from "@/lib/aiConsent";
import { connectivity, useConnectivity } from "@/lib/connectivity";
import { onForeground } from "@/lib/appLifecycle";
import { nativePlatform, openExternal } from "@/lib/platform";
import { useActionBar } from "@/lib/viewport";
import { describeEstimate, exactMoney, profitNote, trimAnswer } from "@/lib/shopEstimate";
import { describeSaveFailure, describeScanFailure } from "@/lib/scanErrors";
import {
  endAttempt, entryFor, getScanSession, isCurrentAttempt, listingFor,
  patchAttempt, patchEntry, putEntry, rememberListing, removeEntry,
  restartAttempt, setNote, setShelf, setTripAccount, showEntry, startAttempt,
  stopAttempt, thumbnailOf, useScanSession,
} from "@/lib/scanSession";
import { useApp } from "@/store";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/fields";
import { ConfidenceBadge } from "@/components/ui/badges";
import { ShopModeIllustration, StateIllustration } from "@/components/ui/illustrations";
import { useToast } from "@/components/ui/Toaster";

// Shop Mode: scan items while thrifting, see what each one is and what the
// eBay market says about it, and keep the ones worth buying.
//
// A scan is NOT a draft. /api/identify writes the row as db.SCANNED, which
// every seller-facing read leaves out, and "Save to Finds" promotes it to
// "unlisted" -- the Finds tab. That is the whole difference between a thrift
// run and the Sell pipeline: ten scans and two saves leaves two records, not
// twelve.
//
// It is also the one flow that does NOT ask the seller what the item is
// before the AI guesses. The single-upload and bulk flows both stop and ask
// (views/listing/AiNotesStep), on the reasoning that the answer is free
// before the guess and expensive after it. It is not free here: the seller is
// standing in a shop holding the item, and the question this screen exists to
// answer is "is this worth buying at all". A box between the shutter and that
// answer costs more than a wrong guess does, and a wrong guess is already
// recoverable -- the scan is re-runnable, and everything the draft needs is
// still asked in the editor once the item has actually been bought. The
// backend takes notes from storage either way (storage.load_notes), so
// wiring a box in later is a UI change and nothing else.
//
// Where things live. The scan in progress, the photo it is working on and
// this trip's results are in lib/scanSession, not in this component: the
// screen remounts on every tab change, and a scan has to survive the seller
// checking Home between two shelves (and a result has to survive a reload).
// The scan itself runs in the module-level functions below and writes its
// progress there, so leaving the screen mid-scan loses nothing either.

// The words for each stage, so the status says what is actually happening
// rather than cycling canned lines over whatever is: "Checking what it sells
// for" used to show while the photo was still uploading.
const STAGES = {
  preparing: { title: "Getting your photo ready…", step: 1, art: "processing-identification" },
  uploading: { title: "Sending your photo…", step: 1, art: "processing-identification" },
  identifying: { title: "Working out what it is…", step: 2, art: "processing-identification" },
  pricing: { title: "Checking eBay prices…", step: 3, art: "processing-price-research" },
  frames: { title: "Picking still frames from your video…", step: 1, art: "processing-identification" },
  sending: { title: "Looking along the shelf…", step: 2, art: "processing-identification" },
};

// A video the webview cannot decode never fires onloadedmetadata, and
// extractFrames has no deadline of its own (a hand-off asks lib/api for one),
// so without this the shelf scan waited forever. Nor does it take a signal,
// so the scan's own Stop ends the wait here too: without it, Stop on a
// video that would never decode did nothing for the whole deadline.
const FRAMES_DEADLINE_MS = 20000;

function withDeadline(promise, ms, signal) {
  let timer;
  let stop;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("The video took too long to read.")), ms);
    stop = () => reject(Object.assign(new Error("Stopped."), { name: "AbortError" }));
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([promise, late]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  });
}

function previewOf(file) {
  try {
    return file ? URL.createObjectURL(file) : null;
  } catch (e) {
    return null;
  }
}

// The desktop shell's width (styles/tokens.css, --breakpoint-desk).
function wide() {
  try {
    return window.matchMedia?.("(min-width: 64rem)")?.matches === true;
  } catch (e) {
    return false;
  }
}

function reducedMotion() {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch (e) {
    return false;
  }
}

function currencySymbol(currency) {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" })
      .formatToParts(0).find((p) => p.type === "currency")?.value || "$";
  } catch (e) {
    return "$";
  }
}

function parsePaid(text) {
  const t = String(text ?? "").trim().replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

function entryFrom(id, found, { priced, price, thumb }) {
  const l = found.listing || {};
  return {
    id, at: Date.now(), state: "done", stage: "",
    title: l.title || "", brand: l.brand || "", condition: l.condition || "",
    category_id: l.category_id != null ? String(l.category_id) : "",
    currency: l.currency || "USD",
    confidence: found.confidence || l.ai_confidence || "",
    priced, price, paid: l.purchase_price ?? null,
    thumb: thumb || null, image: l.images?.[0] || null,
  };
}

/* What eBay's market says about an identified item. Best-effort: a price
 * that could not be looked up never takes the scan down with it, and is
 * kept apart from a market with nothing in it (lib/shopEstimate). */
async function lookUpPrice(listing, signal) {
  const query = [listing.brand, listing.title].filter(Boolean).join(" ").trim();
  if (!query) return { priced: "skipped", price: null };
  try {
    const answer = await postJson("/api/price-suggestions", {
      query, category_id: listing.category_id || null, condition: listing.condition || null,
    }, signal ? { signal } : undefined);
    return { priced: answer?.checked === false ? "failed" : "checked", price: trimAnswer(answer) };
  } catch (e) {
    return { priced: "failed", price: null };   // the request never landed: we did not look
  }
}

/* An identify whose answer was lost may still have finished: the server
 * writes the scanned row at the end of a successful identify, so the record
 * is the answer. Asked before identify runs again, which is a charged call. */
async function answerOnServer(id, signal) {
  try {
    const rec = await api(`/api/listings/${id}`, signal ? { signal } : {});
    const listing = rec?.listing;
    if (!listing || !listing.title) return null;
    return { listing, confidence: listing.ai_confidence || "" };
  } catch (e) {
    return null;
  }
}

function failAttempt(attempt, failure, failedStage, extra = {}) {
  patchAttempt(attempt, { stage: "failed", failure, failedStage, ...extra });
}

/* One item scan, from whichever stage it has to start at. Every write
 * carries the attempt number, so a scan the seller replaced, stopped and
 * discarded, or that belonged to an account that signed out cannot land. */
async function runItemScan({ attempt, signal }, { file, session = null, checkFirst = false,
                                                  pricing = false }) {
  let stage = session ? "identify" : "upload";
  let id = session;
  let thumb = getScanSession().live?.thumb || null;
  try {
    if (!id) {
      patchAttempt(attempt, { stage: "preparing" });
      const prepped = await downscaleForUpload(file);
      // The trip's thumbnail is drawn while the photo travels, not before:
      // the seller is waiting on the upload, not on this.
      const drawing = thumb ? Promise.resolve(thumb) : thumbnailOf(prepped);
      if (!patchAttempt(attempt, { stage: "uploading" })) return;
      const fd = new FormData();
      fd.append("files", prepped);
      fd.append("remove_bg", "false");
      const up = await api("/api/upload",
        { method: "POST", body: fd, timeoutMs: UPLOAD_TIMEOUT_MS, signal });
      id = up.session_id;
      thumb = await drawing;
      if (!patchAttempt(attempt, { session: id, thumb })) return;
      // Written down now: from here the server has the photo, and a reload
      // or a webview the phone reclaimed during identify can still find the
      // answer under this id.
      putEntry({ id, state: "pending", stage: "identify", thumb, at: Date.now() });
    }
    stage = "identify";
    if (!patchAttempt(attempt, { stage: "identifying" })) return;
    let found = checkFirst ? await answerOnServer(id, signal) : null;
    if (!found) {
      // From here the server may finish (and charge for) an identify whose
      // answer never reaches the phone. Remembered on the scan itself, not
      // only on the failure that follows: a Try again that meets no signal
      // fails again with no answer to read, and the Try again after that
      // must still look for the stored answer before paying twice.
      if (!patchAttempt(attempt, { asked: true })) return;
      // A synchronous vision call on a phone in a store. Without its own
      // deadline it inherited api()'s 90s default and gave up on work the
      // server was still doing.
      const res = await api(`/api/identify/${id}`,
        { method: "POST", timeoutMs: MODEL_TIMEOUT_MS, signal });
      found = { listing: res.listing || {}, confidence: res.confidence || "" };
    }
    if (!isCurrentAttempt(attempt)) return;
    rememberListing(id, found.listing);
    let priced = "skipped";
    let price = null;
    if (pricing) {
      stage = "price";
      patchAttempt(attempt, { stage: "pricing" });
      ({ priced, price } = await lookUpPrice(found.listing, signal));
    }
    if (!isCurrentAttempt(attempt)) return;
    putEntry(entryFrom(id, found, { priced, price, thumb }), { show: true });
    endAttempt(attempt);
  } catch (err) {
    if (!isCurrentAttempt(attempt)) return;
    failAttempt(attempt, describeScanFailure(err, {
      stage, what: "item", connectivity: connectivity(),
      consented: hasAiConsent(), stopped: signal.aborted,
    }), stage, { session: id });
  }
}

async function runShelfScan({ attempt, signal }, { file }) {
  let stage = "frames";
  try {
    // Eight, not the default six: /api/shelf-scan reads files[:8] and the
    // scan is charged per run (2 tokens), not per frame -- so two more
    // frames of a pan are free evidence, and a shelf is exactly the subject
    // where the item worth flagging is the one that was only in frame once.
    // The frames are drawn on the phone: the video, and its sound, never
    // leave it.
    let frames;
    try {
      frames = await withDeadline(extractFrames(file, 8), FRAMES_DEADLINE_MS, signal);
    } catch (e) {
      frames = [];
    }
    if (!isCurrentAttempt(attempt)) return;
    if (signal.aborted) {
      failAttempt(attempt, describeScanFailure(null,
        { stage: "frames", what: "shelf", stopped: true }), "frames");
      return;
    }
    if (!frames.length) {
      failAttempt(attempt, describeScanFailure(null, { stage: "frames", what: "shelf" }), "frames");
      return;
    }
    stage = "shelf";
    patchAttempt(attempt, { stage: "sending", frames: frames.length });
    const fd = new FormData();
    frames.forEach((b, i) => fd.append("files", new File([b], `frame_${i}.jpg`, { type: "image/jpeg" })));
    // Uploads up to eight video frames AND runs vision over them: the
    // longest single request in the app, and it was on the 90s default too.
    const res = await api("/api/shelf-scan",
      { method: "POST", body: fd, timeoutMs: MODEL_TIMEOUT_MS, signal });
    if (!isCurrentAttempt(attempt)) return;
    setShelf({
      items: (Array.isArray(res?.items) ? res.items : []).map((it) => ({
        name: String(it?.name || ""), confidence: String(it?.confidence || ""),
        reason: String(it?.reason || ""), location: String(it?.location || ""),
      })),
    });
    endAttempt(attempt);
  } catch (err) {
    if (!isCurrentAttempt(attempt)) return;
    failAttempt(attempt, describeScanFailure(err, {
      stage, what: "shelf", connectivity: connectivity(),
      consented: hasAiConsent(), stopped: signal.aborted,
    }), stage);
  }
}

// Scans left half-way by a reload, checked for once per app session.
const checkedPending = new Set();

async function checkPendingScan(id, { pricing }) {
  if (connectivity() === "offline") {
    setNote(id, { error: { message: "You're offline. Check again when you have signal." } });
    return;
  }
  setNote(id, { busy: "check" });
  const found = await answerOnServer(id);
  if (!found) {
    setNote(id, { error: { message: "No answer on the server yet. It may still be on its way: "
      + "check again in a minute, or scan the item again." } });
    return;
  }
  rememberListing(id, found.listing);
  const { priced, price } = pricing ? await lookUpPrice(found.listing)
    : { priced: "skipped", price: null };
  putEntry(entryFrom(id, found, { priced, price, thumb: entryFor(id)?.thumb || null }));
  setNote(id, null);
}

/* Whether the camera may be used, as far as the browser will say. Asked
 * again on the way back from the phone's Settings, which is exactly where a
 * seller who was told how to turn it on has just been. */
function useCameraAccess() {
  const [state, setState] = useState("unknown");
  useEffect(() => {
    let status = null;
    let gone = false;
    const onChange = () => {
      if (!gone && status) setState(status.state);
    };
    const ask = () => {
      try {
        const query = navigator.permissions?.query?.({ name: "camera" });
        if (!query || typeof query.then !== "function") return;
        query.then((s) => {
          if (gone || !s) return;
          if (status !== s) {
            status?.removeEventListener?.("change", onChange);
            status = s;
            s.addEventListener?.("change", onChange);
          }
          setState(s.state);
        }, () => { /* this browser will not say */ });
      } catch (e) { /* this browser cannot be asked */ }
    };
    ask();
    const off = onForeground(ask);
    return () => {
      gone = true;
      off();
      status?.removeEventListener?.("change", onChange);
    };
  }, []);
  return state;
}

function cameraHelp() {
  const platform = nativePlatform();
  if (platform === "ios") {
    return "Open your iPhone's Settings, tap Thryft Shop, and turn on Camera. Then come back here.";
  }
  if (platform === "android") {
    return "Open your phone's Settings, then Apps, Thryft Shop, Permissions, and allow Camera. "
      + "Then come back here.";
  }
  return "Allow the camera for this site in your browser's settings (usually behind the icon "
    + "beside the web address). Then come back here.";
}

export function ShopMode() {
  const {
    user, openAuth, health, tokens, openListings, openListing, loadListings,
  } = useApp();
  const { toast } = useToast();
  const net = useConnectivity();
  const camera = useCameraAccess();
  const trip = useScanSession();
  const account = user?.id ?? null;

  // Whose trip this is, before the first paint: a seller must never see the
  // last account's scans, not even for a frame.
  useLayoutEffect(() => {
    setTripAccount(account);
  }, [account]);
  const mine = trip.account === (account == null ? "anon" : String(account));

  const aiReady = !health._loaded || health.anthropic_configured || health.google_ai_configured;
  const shelfReady = !health._loaded || health.anthropic_configured;
  const pricing = !!health.taxonomy_configured;
  const cameraOff = camera === "denied";

  const live = mine ? trip.live : null;
  const busy = !!live && live.stage !== "failed";
  const current = mine && trip.current ? trip.entries.find((e) => e.id === trip.current) || null
    : null;
  const others = mine
    ? trip.entries.filter((e) => e.id !== trip.current && e.id !== live?.session) : [];
  const shelf = mine ? trip.shelf : null;
  const notes = mine ? trip.notes : {};

  const cameraRef = useRef(null);
  const libraryRef = useRef(null);
  const videoRef = useRef(null);
  const statusRef = useRef(null);
  const failureHeadingRef = useRef(null);
  const resultRef = useRef(null);
  const resultHeadingRef = useRef(null);
  const shelfCardRef = useRef(null);
  const shelfHeadingRef = useRef(null);
  const barRef = useRef(null);
  const wantResult = useRef(false);

  const showBar = aiReady;
  useActionBar(barRef, showBar);

  // Scans a reload interrupted: ask the server once whether they finished.
  useEffect(() => {
    if (!mine) return;
    const s = getScanSession();
    for (const e of s.entries) {
      if (e.state !== "pending" || e.id === s.live?.session || checkedPending.has(e.id)) continue;
      checkedPending.add(e.id);
      checkPendingScan(e.id, { pricing });
    }
  }, [mine, pricing]);

  // Where the seller's eyes and focus go. Only on a change that happened
  // while the screen was up: a result that landed while they were on
  // another tab is there when they come back, but focus is not taken.
  const { live: tripLive, current: tripCurrent, shelf: tripShelf } = trip;
  const seen = useRef({ live: tripLive, current: tripCurrent, shelf: tripShelf });
  useEffect(() => {
    const before = seen.current;
    seen.current = { live: tripLive, current: tripCurrent, shelf: tripShelf };
    const behavior = reducedMotion() ? "auto" : "smooth";
    const desk = wide();
    const bring = (box, heading) => {
      const target = desk ? box : heading || box;
      target?.scrollIntoView?.({ block: desk ? "nearest" : "start", behavior });
      heading?.focus?.({ preventScroll: true });
    };
    const now = tripLive;
    if (before.live && before.live.stage !== "failed" && !now) {
      // A scan that just landed: its answer, with focus on its name, so the
      // seller (and a screen reader) is taken to it rather than left at a
      // button above the fold with the answer under the tab bar.
      if (before.live.kind === "item" && tripCurrent) bring(resultRef.current, resultHeadingRef.current);
      if (before.live.kind === "shelf" && tripShelf !== before.shelf) {
        bring(shelfCardRef.current, shelfHeadingRef.current);
      }
      return;
    }
    if (now?.stage === "failed" && before.live?.stage !== "failed") {
      bring(statusRef.current, failureHeadingRef.current);
      return;
    }
    if (now && now.attempt !== before.live?.attempt) {
      statusRef.current?.scrollIntoView?.({ block: "nearest", behavior });
      return;
    }
    if (wantResult.current && tripCurrent && tripCurrent !== before.current) {
      wantResult.current = false;
      bring(resultRef.current, resultHeadingRef.current);
    }
  }, [tripLive, tripCurrent, tripShelf]);

  const open = (ref) => {
    if (busy) return;
    ref.current?.click();
  };

  function failOffline(attempt, stage) {
    failAttempt(attempt, describeScanFailure(null, { stage, connectivity: "offline" }), stage);
  }

  function retry() {
    const s = getScanSession().live;
    if (!s) return;
    if (s.kind === "shelf") {
      const run = restartAttempt({ stage: "frames" });
      if (!run) return;
      if (connectivity() === "offline") {
        failAttempt(run.attempt, describeScanFailure(null,
          { stage: "frames", what: "shelf", connectivity: "offline" }), "frames");
        return;
      }
      runShelfScan(run, { file: s.file });
      return;
    }
    const run = restartAttempt({ stage: s.session ? "identifying" : "preparing" });
    if (!run) return;
    if (connectivity() === "offline") {
      failOffline(run.attempt, s.session ? "identify" : "upload");
      return;
    }
    runItemScan(run, {
      file: s.file, session: s.session || null,
      checkFirst: !!s.failure?.checkFirst || !!s.asked, pricing,
    });
  }

  function signIn() {
    // The sign-in resumes the scan with the photo it kept; the closure that
    // runs after the login never needed `user`, so it cannot see the stale one.
    openAuth(() => retry());
  }

  function scanPhoto(file) {
    if (!file || busy) return;
    showEntry(null);   // the last result moves into the trip list below
    const run = startAttempt({
      kind: "item", file, preview: previewOf(file), stage: "preparing",
      session: null, thumb: null, failure: null,
    });
    if (connectivity() === "offline") {
      // Nothing is sent: the photo waits here, with a Try again for when
      // there is signal. Its thumbnail is made now, so it can be shown.
      failOffline(run.attempt, "upload");
      return;
    }
    if (tokens.enabled && !user) {
      // Billing is on and nobody is signed in: the server would take the
      // upload and then refuse the identify, and the 401 handler ignores a
      // caller who was never signed in, so the login never opened. Ask
      // first, and scan the kept photo once they are in.
      failAttempt(run.attempt, describeScanFailure(
        Object.assign(new Error("Sign in"), { status: 401 }), { stage: "upload" }), "upload");
      signIn();
      return;
    }
    runItemScan(run, { file, pricing });
  }

  function scanVideo(file) {
    if (!file || busy) return;
    const run = startAttempt({ kind: "shelf", file, preview: null, stage: "frames", failure: null });
    if (connectivity() === "offline") {
      failAttempt(run.attempt, describeScanFailure(null,
        { stage: "frames", what: "shelf", connectivity: "offline" }), "frames");
      return;
    }
    if (tokens.enabled && !user) {
      // As for a photo: with billing on the server reads every frame and
      // only then refuses a caller nobody signed in, so the stills of the
      // shelf went up for nothing. Ask first; the kept video goes on after.
      failAttempt(run.attempt, describeScanFailure(
        Object.assign(new Error("Sign in"), { status: 401 }), { stage: "frames", what: "shelf" }),
      "frames");
      signIn();
      return;
    }
    runShelfScan(run, { file });
  }

  function discard() {
    const s = getScanSession().live;
    if (!s) return;
    endAttempt(s.attempt);
    if (s.session && entryFor(s.session)?.state === "pending") removeEntry(s.session);
  }

  function openEntry(id) {
    wantResult.current = true;
    showEntry(id);
  }

  async function keep(id, purpose, how) {
    const e = entryFor(id);
    if (!e) return;
    // The resume below runs in the same tick the login sets the user, so this
    // closure still sees nobody signed in; without the flag it asked again,
    // reopening the sign-in and never saving the find. (A click passes its
    // event here, which carries no such flag.)
    if (!user && how?.signedIn !== true) {
      openAuth(() => keep(id, purpose, { signedIn: true }));
      return;
    }
    if (getScanSession().notes[id]?.busy) return;
    setNote(id, { busy: purpose });
    try {
      if (e.state === "done") {
        // The full record, never the trip's text-only copy: the route saves
        // what it is sent over what the scan stored.
        let listing = listingFor(id);
        if (!listing) {
          const rec = await api(`/api/listings/${id}`);
          listing = rec?.listing || null;
          if (!listing) throw Object.assign(new Error("Gone"), { status: 404 });
          rememberListing(id, listing);
        }
        await postJson("/api/inventory/add", {
          session_id: id,
          listing: { ...listing, purchase_price: e.paid ?? listing.purchase_price ?? null },
        });
        patchEntry(id, { state: purpose === "list" ? "listing" : "saved" });
      } else if (purpose === "list") {
        patchEntry(id, { state: "listing" });
      }
      setNote(id, null);
      const reload = loadListings({ quiet: true });
      if (purpose === "list") {
        // Straight into the editor on the record the scan made: no second
        // upload, nothing typed again.
        await openListing(id);
        return;
      }
      // The seller stays in the aisle. The jump to Finds waits for the
      // reload, because the Finds tab is hidden while its count is zero and
      // jumping first sent the first find's seller to a tab that was not
      // there.
      toast("Saved to Finds. It's on the Manage tab when you're ready to list.", {
        kind: "success",
        action: {
          label: "View",
          onClick: async () => {
            try { await reload; } catch (err) { /* the tab still opens */ }
            openListings("finds");
          },
        },
      });
    } catch (err) {
      setNote(id, { error: describeSaveFailure(err, { connectivity: connectivity() }) });
    }
  }

  async function recheckPrice(id) {
    const e = entryFor(id);
    if (!e || getScanSession().notes[id]?.busy) return;
    setNote(id, { busy: "price" });
    const listing = listingFor(id) || {
      title: e.title, brand: e.brand, category_id: e.category_id, condition: e.condition,
    };
    const { priced, price } = await lookUpPrice(listing);
    patchEntry(id, { priced, price });
    setNote(id, null);
  }

  const primaryLabel = cameraOff ? "Choose a photo" : current ? "Scan next" : "Scan an item";
  const primaryRef = cameraOff ? libraryRef : cameraRef;
  const nothingYet = !live && !current && !others.length && !shelf;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        {/* The phone's app bar already says "Shop Mode" (MobileHeader). */}
        <h1 className="text-xl sm:text-2xl font-bold text-ink max-desk:sr-only">Shop Mode</h1>
        <p className="text-15 text-ink-secondary max-w-prose">
          Snap a find to see what it is and what it sells for on eBay, then save it to Finds
          or start a listing.
          {shelfReady && " Filming a shelf sends still frames only, never the sound."}
        </p>
      </div>

      {!aiReady && (
        <Card className="flex flex-col sm:flex-row items-center gap-4 text-center sm:text-left">
          <StateIllustration name="connection-error" className="w-28" />
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-bold text-ink">Scanning isn't available right now</h2>
            <p className="text-15 text-ink-secondary">
              It isn't something you can fix from your phone. Scans you already made are
              still below.
            </p>
          </div>
        </Card>
      )}

      {aiReady && (
        <div className="grid sm:grid-cols-2 gap-4 max-desk:hidden">
          <DeskScanCard
            icon={Camera} tone="blue" label="Scan an item" disabled={busy}
            onClick={() => open(primaryRef)}
            detail="Take or choose a photo of one item."
          />
          {shelfReady && (
            <DeskScanCard
              icon={Video} tone="red" label="Scan a shelf" disabled={busy}
              onClick={() => open(videoRef)}
              detail="Film a slow pan. Only still frames are sent, never the sound."
            />
          )}
        </div>
      )}

      {aiReady && cameraOff && (
        <Card className="flex flex-col sm:flex-row items-center gap-4 text-center sm:text-left">
          <StateIllustration name="camera-permission" className="w-28" />
          <div className="flex flex-col gap-2 items-center sm:items-start">
            <h2 className="text-lg font-bold text-ink">Camera access is off</h2>
            <p className="text-15 text-ink-secondary">{cameraHelp()}</p>
            <p className="text-15 text-ink-secondary">
              Until then, Choose a photo scans one you already have.
            </p>
          </div>
        </Card>
      )}

      {net === "offline" && !(live?.stage === "failed" && live.failure?.kind === "offline") && (
        <div role="status" className="flex items-center gap-3 rounded-card border border-line bg-card p-4">
          <StateIllustration name="offline" className="w-16" />
          <div className="min-w-0">
            <p className="font-semibold text-ink">You're offline</p>
            <p className="text-15 text-ink-secondary">
              You can still take a photo: it's kept here, ready to scan when you have signal.
            </p>
          </div>
        </div>
      )}

      {live && live.stage !== "failed" && (
        <ScanStatus ref={statusRef} live={live} pricing={pricing} onStop={stopAttempt} />
      )}

      {live?.stage === "failed" && (
        <ScanFailure
          ref={statusRef} headingRef={failureHeadingRef} live={live} net={net}
          onRetry={retry} onSignIn={signIn} onDiscard={discard}
          onRetake={() => {
            discard();
            if (live.kind === "shelf") videoRef.current?.click();
            else primaryRef.current?.click();
          }}
        />
      )}

      {current && (
        <ResultCard
          key={current.id} ref={resultRef} headingRef={resultHeadingRef}
          entry={current} note={notes[current.id]}
          onSave={() => keep(current.id, "save")}
          onList={() => keep(current.id, "list")}
          onRecheck={() => recheckPrice(current.id)}
          onSignIn={() => openAuth(() => keep(current.id, "save", { signedIn: true }))}
        />
      )}

      {shelf && (
        <ShelfCard
          ref={shelfCardRef} headingRef={shelfHeadingRef} shelf={shelf}
          busy={busy} onScanItem={() => open(primaryRef)}
        />
      )}

      {others.length > 0 && (
        <TripList
          entries={others} notes={notes} onOpen={openEntry}
          onCheck={(id) => checkPendingScan(id, { pricing })} onRemove={removeEntry}
        />
      )}

      {nothingYet && aiReady && (
        <Card className="p-0">
          <div className="flex flex-col items-center text-center gap-3 py-6 sm:py-10 px-6">
            <ShopModeIllustration className="size-28 sm:size-40" />
            <h2 className="text-lg font-bold text-ink">Nothing scanned yet</h2>
            <p className="text-15 text-ink-secondary max-w-sm text-balance">
              Point your camera at a find. Your scans stay here for the day, so you can
              come back to them.
            </p>
          </div>
        </Card>
      )}

      <input
        ref={cameraRef} type="file" accept={PHOTO_ACCEPT} hidden
        capture={cameraOff ? undefined : "environment"}
        onChange={(e) => { scanPhoto(e.target.files?.[0]); e.target.value = ""; }}
      />
      <input
        ref={libraryRef} type="file" accept={PHOTO_ACCEPT} hidden
        onChange={(e) => { scanPhoto(e.target.files?.[0]); e.target.value = ""; }}
      />
      <input
        ref={videoRef} type="file" accept="video/*" hidden
        capture={cameraOff ? undefined : "environment"}
        onChange={(e) => { scanVideo(e.target.files?.[0]); e.target.value = ""; }}
      />

      {showBar && createPortal(
        <ScanBar
          ref={barRef} busy={busy} label={primaryLabel}
          icon={cameraOff ? Images : Camera}
          onPrimary={() => open(primaryRef)}
          onLibrary={cameraOff ? null : () => open(libraryRef)}
          onShelf={shelfReady ? () => open(videoRef) : null}
          // With the camera refused the video picker opens the library: a
          // screen reader must not be told to film what cannot be filmed.
          shelfHint={cameraOff ? "choose a video of a shelf" : "film a slow pan"}
        />,
        document.getElementById("root") || document.body,
      )}
    </div>
  );
}

function DeskScanCard({ icon: Icon, tone, label, detail, onClick, disabled }) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      disabled={disabled}
      whileHover={disabled ? undefined : { y: -2, boxShadow: "var(--shadow-card-hover)" }}
      whileTap={disabled ? undefined : { scale: 0.98 }}
      className={cn(
        "bg-card border border-line rounded-card shadow-card p-6 flex flex-col items-center gap-3",
        "cursor-pointer text-center disabled:opacity-50 disabled:pointer-events-none",
      )}
    >
      <span className={cn(
        "grid place-items-center size-14 rounded-[18px]",
        tone === "red" ? "bg-red-soft text-error-ink" : "bg-blue-soft text-blue-ink",
      )}>
        <Icon size={26} aria-hidden />
      </span>
      <span className="font-bold text-ink">{label}</span>
      <span className="text-sm text-ink-secondary">{detail}</span>
    </motion.button>
  );
}

/* The thumb's bar: a large scan button above the tab bar, where a thumb
 * already is, with the library and the shelf beside it. Pinned with the
 * edge variables and reported through useActionBar, so the page pads itself
 * clear of it and nothing on the screen can end up underneath. Phones only:
 * the desktop keeps its two cards. Rendered beside the screen, not inside
 * it, because the screen fades in under a transform, and a transformed
 * ancestor would pin a fixed bar to the screen's box instead of the
 * viewport. Beside it in the app's root, not in <body> with the toasts: an
 * open dialog makes the root inert (components/ui/Dialog), and a bar outside
 * it stayed live behind the sign-in and AI consent dialogs, where a screen
 * reader's swipe walked out of the dialog onto "Scan an item". Hidden while
 * the keyboard is up, which is when the seller is typing what they paid. */
const ScanBar = ({ ref, busy, label, icon: Icon, onPrimary, onLibrary, onShelf, shelfHint }) => (
  <div
    ref={ref}
    data-scan-bar=""
    className={cn(
      "fixed inset-x-0 bottom-[calc(var(--bottom-chrome)+0.75rem)] z-30 page-gutter",
      "desk:hidden keyboard:hidden immersive:hidden pointer-events-none",
    )}
  >
    <div className="mx-auto max-w-xl flex gap-2 bigtext:flex-wrap pointer-events-auto">
      <Button
        variant="primary" onClick={onPrimary} disabled={busy} loading={busy}
        className="flex-1 min-w-0 h-14 touch:h-14 px-4 text-base shadow-card-hover bigtext:basis-full"
      >
        {!busy && <Icon aria-hidden />}
        {busy ? "Scanning…" : label}
      </Button>
      {onLibrary && (
        <Button
          variant="secondary" onClick={onLibrary} disabled={busy}
          aria-label="Photo: choose one from your library"
          className="h-14 touch:h-14 min-w-16 px-2 flex-col gap-0.5 text-13 bigtext:flex-1 bigtext:flex-row"
        >
          <Images aria-hidden /> Photo
        </Button>
      )}
      {onShelf && (
        <Button
          variant="secondary" onClick={onShelf} disabled={busy}
          aria-label={`Shelf: ${shelfHint}`}
          className="h-14 touch:h-14 min-w-16 px-2 flex-col gap-0.5 text-13 bigtext:flex-1 bigtext:flex-row"
        >
          <Video aria-hidden /> Shelf
        </Button>
      )}
    </div>
  </div>
);

const ScanStatus = ({ ref, live, pricing, onStop }) => {
  const words = STAGES[live.stage] || STAGES.preparing;
  const steps = live.kind === "shelf" ? 2 : pricing ? 3 : 2;
  const detail = live.kind === "shelf"
    ? `Step ${words.step} of 2. Only still frames are sent: the sound stays on your phone.`
    : `Step ${Math.min(words.step, steps)} of ${steps}. Your photo is kept until the answer lands.`;
  return (
    <Card ref={ref} className="p-4 sm:p-6 flex items-center gap-4">
      <StateIllustration key={words.art} name={words.art} className="w-20 sm:w-28" />
      <div className="min-w-0 flex-1 flex flex-col gap-2 items-start">
        <div role="status" aria-live="polite" aria-atomic="true">
          <p className="text-17 font-bold text-ink">{words.title}</p>
          <p className="text-15 text-ink-secondary">{detail}</p>
        </div>
        <Button variant="ghost" size="sm" onClick={onStop}>
          <Square aria-hidden /> Stop
        </Button>
      </div>
    </Card>
  );
};

const ScanFailure = ({ ref, headingRef, live, net, onRetry, onSignIn, onDiscard, onRetake }) => {
  const f = live.failure || {};
  const backOnline = f.kind === "offline" && net === "online";
  return (
    <Card ref={ref} className="p-4 sm:p-6 flex flex-col gap-4">
      <div className="flex gap-3 sm:gap-4 items-start">
        {live.preview ? (
          <img
            src={live.preview} alt={live.kind === "shelf" ? "" : "The photo you took"}
            className="size-16 sm:size-24 rounded-tile object-cover border border-line shrink-0"
          />
        ) : f.art ? (
          <StateIllustration name={f.art} className="w-16 sm:w-24" />
        ) : null}
        <div className="min-w-0 flex-1">
          <h2 ref={headingRef} tabIndex={-1} className="text-lg font-bold text-ink outline-none">
            {backOnline ? "You're back online" : f.title}
          </h2>
          <p className="text-15 text-ink-secondary mt-1">
            {backOnline ? "Your photo is still here. Try again now." : f.message}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {f.action === "signin" ? (
          <Button variant="primary" onClick={onSignIn}>Sign in</Button>
        ) : f.retry === false ? (
          <Button variant="primary" onClick={onRetake}>
            <Camera aria-hidden /> {live.kind === "shelf" ? "Film again" : "Take another photo"}
          </Button>
        ) : (
          <Button variant="primary" onClick={onRetry}>Try again</Button>
        )}
        <Button variant="secondary" onClick={onDiscard}>Scan something else</Button>
      </div>
    </Card>
  );
};

function chipClasses(kind) {
  return kind === "sold"
    ? "bg-green-soft text-success-ink"
    : "bg-yellow-soft text-warning-ink";
}

function Estimate({ entry, note, onRecheck }) {
  const est = describeEstimate({
    answer: entry.price, looked: entry.priced !== "skipped",
    failed: entry.priced === "failed", currency: entry.currency,
  });
  if (est.kind === "unchecked" || est.kind === "none" || est.kind === "unavailable") {
    return (
      <div className="rounded-tile bg-bg-sunken p-3 flex flex-col gap-2 items-start">
        <p className="text-15 text-ink-secondary">{est.message}</p>
        {est.kind === "unchecked" && (
          <Button variant="secondary" size="sm" onClick={onRecheck}
                  loading={note?.busy === "price"} disabled={!!note?.busy}>
            Check prices again
          </Button>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <span className={cn(
        "self-start inline-flex items-center gap-1.5 rounded-full px-3 py-0.5 text-sm font-semibold",
        chipClasses(est.kind),
      )}>
        {est.kind === "sold" ? <CircleCheck className="size-4" aria-hidden /> : <Tag className="size-4" aria-hidden />}
        {est.chip}
      </span>
      {est.headline && (
        <p className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-15 text-ink-secondary">Suggested list price</span>
          <span className="text-2xl font-bold text-ink">{est.headline}</span>
        </p>
      )}
      <p className="text-17 font-semibold text-ink">{est.range}</p>
      <p className="text-15 text-ink-secondary">{est.basis}. {est.confidence.words}</p>
      {est.also && <p className="text-15 text-ink-secondary">{est.also}</p>}
    </div>
  );
}

function Evidence({ entry }) {
  const est = describeEstimate({
    answer: entry.price, looked: entry.priced !== "skipped",
    failed: entry.priced === "failed", currency: entry.currency,
  });
  if (!est.samples.length && !est.link) return null;
  const what = est.kind === "sold" ? "sales" : "listings";
  return (
    <details className="rounded-tile border border-line">
      <summary className="min-h-12 px-4 flex items-center gap-2 cursor-pointer font-semibold text-15 text-ink">
        See the {what} behind this
      </summary>
      <ul className="flex flex-col divide-y divide-line border-t border-line">
        {est.samples.map((s, i) => (
          <li key={i} className="px-4 py-2.5 flex items-start justify-between gap-3 text-15">
            <span className="min-w-0 text-ink-secondary">
              {s.title}{s.condition ? ` (${s.condition})` : ""}
            </span>
            <span className="shrink-0 font-semibold text-ink">{s.price}</span>
          </li>
        ))}
      </ul>
      {est.link && (
        <a
          href={est.link.url} target="_blank" rel="noopener noreferrer"
          onClick={(ev) => { ev.preventDefault(); openExternal(est.link.url); }}
          className="min-h-12 px-4 flex items-center gap-1.5 border-t border-line font-semibold text-15 text-blue-ink"
        >
          {est.link.label} <ExternalLink className="size-4" aria-hidden />
        </a>
      )}
    </details>
  );
}

function PaidField({ entry }) {
  const [draft, setDraft] = useState(entry.paid == null ? "" : String(entry.paid));
  const est = describeEstimate({
    answer: entry.price, looked: entry.priced !== "skipped",
    failed: entry.priced === "failed", currency: entry.currency,
  });
  const paid = parsePaid(draft);
  const note = profitNote({ listPrice: est.headlineValue, paid, currency: entry.currency })
    || "Optional. Saved with the find, for the profit when it sells.";
  return (
    <Field label="You paid" note={note} className="max-w-sm">
      <span className="relative block">
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-4 flex items-center text-15 text-ink-secondary">
          {currencySymbol(entry.currency)}
        </span>
        <Input
          inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0.00"
          value={draft} className="pl-8"
          onChange={(e) => {
            setDraft(e.target.value);
            patchEntry(entry.id, { paid: parsePaid(e.target.value) });
          }}
        />
      </span>
    </Field>
  );
}

const ResultCard = ({ ref, headingRef, entry, note, onSave, onList, onRecheck, onSignIn }) => {
  const img = entry.thumb || (entry.image ? mediaUrl(entry.id, entry.image) : null);
  const kept = entry.state === "saved" || entry.state === "listing";
  const condition = entry.condition ? conditionSummary({ condition: entry.condition }) : "";
  return (
    <Card ref={ref} className="p-4 sm:p-6 flex flex-col gap-3 sm:gap-4">
      <div className="flow-root">
        {img && (
          <img
            src={img} alt=""
            className="float-left mr-3 mb-1 sm:mr-5 size-14 sm:size-28 rounded-tile object-cover border border-line"
          />
        )}
        <h2 ref={headingRef} tabIndex={-1} className="text-lg font-bold text-ink leading-snug outline-none">
          {entry.title || "We couldn't tell what this is"}
        </h2>
        {(condition || entry.confidence) && (
          // Inline, not a flex row: a flex row beside the photo would be
          // squeezed into the column next to it; this wraps around it.
          <p className="mt-1 text-15 leading-relaxed text-ink-secondary">
            {condition && <span className="mr-2">{condition}</span>}
            {entry.confidence && <ConfidenceBadge level={entry.confidence} className="align-middle" />}
          </p>
        )}
      </div>

      {entry.title ? (
        <Estimate entry={entry} note={note} onRecheck={onRecheck} />
      ) : (
        <p className="text-15 text-ink-secondary">
          Try another photo: the label, the maker's mark, or the whole item in good light.
        </p>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          {kept ? (
            <p className="min-h-12 inline-flex items-center gap-1.5 font-semibold text-15 text-success-ink">
              <CircleCheck className="size-5" aria-hidden /> Saved to Finds
            </p>
          ) : (
            <Button
              variant="primary" onClick={onSave} loading={note?.busy === "save"}
              disabled={!!note?.busy} className="flex-1 min-w-[9.5rem] px-3"
            >
              <Plus aria-hidden /> Save to Finds
            </Button>
          )}
          <Button
            variant="secondary" onClick={onList} loading={note?.busy === "list"}
            disabled={!!note?.busy} className="flex-1 min-w-[9.5rem] px-3"
          >
            <PencilLine aria-hidden /> Start a listing
          </Button>
        </div>
        {note?.error && (
          <div role="alert" className="flex items-start gap-1.5 text-15 font-medium text-error-ink">
            <AlertCircle className="size-4 shrink-0 mt-[0.2em]" aria-hidden />
            <span className="min-w-0">
              {note.error.message}
              {note.error.action === "signin" && (
                <>
                  {" "}
                  <button type="button" onClick={onSignIn}
                          className="hit-48 underline underline-offset-2 font-semibold">
                    Sign in
                  </button>
                </>
              )}
            </span>
          </div>
        )}
      </div>

      {kept ? (
        // Saved: the record is the seller's now, and may already have been
        // edited, so this screen does not write to it again. Where to change
        // it is said instead.
        <p className="text-15 text-ink-secondary">
          {entry.paid != null
            ? `You paid ${exactMoney(entry.paid, entry.currency)}. Saved with the find.`
            : "You can add what you paid later, from the find on the Manage tab."}
        </p>
      ) : (
        entry.title && <PaidField entry={entry} />
      )}

      {entry.title && <Evidence entry={entry} />}
    </Card>
  );
};

const ShelfCard = ({ ref, headingRef, shelf, busy, onScanItem }) => (
  <Card ref={ref} className="p-4 sm:p-6">
    {shelf.items.length === 0 ? (
      <>
        <h2 ref={headingRef} tabIndex={-1} className="text-lg font-bold text-ink outline-none">
          Nothing stood out on that shelf
        </h2>
        <p className="text-15 text-ink-secondary mt-1">Try a slower pan, or better light.</p>
      </>
    ) : (
      <>
        <h2 ref={headingRef} tabIndex={-1}
            className="text-lg font-bold text-ink flex items-center gap-2 mb-3 outline-none">
          <Eye size={18} className="text-blue-ink shrink-0" aria-hidden />
          {shelf.items.length} item{shelf.items.length === 1 ? "" : "s"} worth a closer look
        </h2>
        <ul className="flex flex-col gap-3">
          {shelf.items.map((it, i) => (
            <li key={i} className="border border-line rounded-tile p-3 sm:p-4 flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-15 text-ink">{it.name}</span>
                {it.confidence && <ConfidenceBadge level={it.confidence} />}
              </div>
              {it.reason && <p className="text-15 text-ink-secondary">{it.reason}</p>}
              {it.location && (
                <p className="text-15 text-ink-secondary inline-flex items-center gap-1">
                  <MapPin className="size-4 shrink-0" aria-hidden /> {it.location}
                </p>
              )}
              <Button variant="secondary" size="sm" onClick={onScanItem} disabled={busy}
                      className="self-start mt-1">
                <Camera aria-hidden /> Scan this item
              </Button>
            </li>
          ))}
        </ul>
      </>
    )}
  </Card>
);

function TripRow({ entry, note, onOpen, onCheck, onRemove }) {
  const img = entry.thumb || (entry.image ? mediaUrl(entry.id, entry.image) : null);
  const thumb = img ? (
    <img src={img} alt="" className="size-12 rounded-[10px] object-cover border border-line shrink-0" />
  ) : (
    <span aria-hidden className="size-12 rounded-[10px] bg-bg-sunken grid place-items-center shrink-0">
      <Camera className="size-5 text-ink-secondary" />
    </span>
  );
  if (entry.state === "pending") {
    return (
      <div className="rounded-tile border border-line bg-card p-3 flex flex-col gap-2">
        <div className="flex items-start gap-3">
          {thumb}
          <div className="min-w-0 flex-1">
            <p className="font-semibold text-15 text-ink">This scan was interrupted</p>
            <p className="text-15 text-ink-secondary">
              {/* Not "the app closed": as often the seller scanned the next
                  item over a failed one, and the app never closed at all. */}
              {note?.error?.message
                || "The answer didn't come back. It may be waiting on the server."}
            </p>
          </div>
          <Button variant="ghost" size="iconSm" aria-label="Remove this scan"
                  onClick={() => onRemove(entry.id)}>
            <X aria-hidden />
          </Button>
        </div>
        <Button variant="secondary" size="sm" className="self-start"
                loading={note?.busy === "check"} disabled={!!note?.busy}
                onClick={() => onCheck(entry.id)}>
          Check again
        </Button>
      </div>
    );
  }
  const est = describeEstimate({
    answer: entry.price, looked: entry.priced !== "skipped",
    failed: entry.priced === "failed", currency: entry.currency,
  });
  const saved = entry.state === "saved" || entry.state === "listing";
  return (
    <button
      type="button" onClick={() => onOpen(entry.id)}
      className={cn(
        "w-full min-h-16 flex items-center gap-3 rounded-tile border border-line bg-card p-2 pr-3",
        "text-left cursor-pointer hover:border-line-strong",
      )}
    >
      {thumb}
      <span className="min-w-0 flex-1 flex flex-col">
        <span className="font-semibold text-15 text-ink">{entry.title || "Not identified"}</span>
        <span className="text-14 text-ink-secondary">
          {entry.title ? est.short : "Try another photo"}
          {saved ? " · Saved to Finds" : ""}
        </span>
      </span>
      <ChevronRight className="size-5 text-ink-secondary shrink-0" aria-hidden />
    </button>
  );
}

function TripList({ entries, notes, onOpen, onCheck, onRemove }) {
  return (
    <section aria-labelledby="shop-trip-heading" className="flex flex-col gap-3">
      <div>
        <h2 id="shop-trip-heading" className="text-17 font-bold text-ink">This trip</h2>
        <p className="text-14 text-ink-secondary">Kept on this phone for a day. Tap one to see it again.</p>
      </div>
      <ul className="flex flex-col gap-2">
        {entries.map((e) => (
          <li key={e.id}>
            <TripRow entry={e} note={notes[e.id]} onOpen={onOpen} onCheck={onCheck} onRemove={onRemove} />
          </li>
        ))}
      </ul>
    </section>
  );
}
