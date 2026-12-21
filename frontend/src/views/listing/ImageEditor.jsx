import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  RotateCcw, RotateCw, Crop, Eraser, Wand2, Paintbrush, Undo2, Redo2, Brush,
  Eye, History, Cloud, Download, Palette, ZoomIn, ZoomOut, Maximize, Scissors,
  SlidersHorizontal, Ellipsis,
} from "lucide-react";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { AIStatusInline } from "@/components/ui/AIStatus";
import { StateIllustration } from "@/components/ui/illustrations";
import { useToast } from "@/components/ui/Toaster";
import { api, MODEL_TIMEOUT_MS } from "@/lib/api";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { blobFromDataUrl, loadImage, loadPhotoPair } from "@/lib/photoFile";
import { canSaveFiles, saveFile } from "@/lib/listingExport";
import {
  LocalCutoutError, applyMask, composeMask, previewCut,
} from "@/lib/bgRemoval/service";
import { PhotoroomProvider } from "@/lib/bgRemoval/providers/photoroom";
import { useLocalCutout } from "@/lib/bgRemoval/useLocalCutout";
import {
  ERASE, RESTORE, applySnapshot, compose, createHistory, landOperation,
  layersFrom, layersFromPair, pushOperation, pushStroke, release, releaseLayers,
  replay, rotateQuarter, snapshot,
} from "./editorLayers";
import { useStudioLayout } from "./studio/useStudioLayout";
import { useStudioViewport } from "./studio/useStudioViewport";
import { useStudioPointer } from "./studio/useStudioPointer";
import { CropOverlay } from "./studio/CropOverlay";
import { ASPECTS, MIN_LONG_SIDE, cropTooSmall, seedCrop, withAspect } from "./studio/cropMath";
import { IconAction, RailTab, TrayButton } from "./studio/StudioControls";

/* Photo studio -- one-tap tools, all previewed on the canvas (nothing is
   stored until Save):
   - Remove background: on THIS device wherever it can (Apple Vision, ML Kit,
     the browser model -- free, nothing sent anywhere), onto the seller's
     colour. Photoroom only when the seller asks for it: when this device
     cannot cut a photo the studio says so and offers Photoroom, saying what
     is sent where and what it costs, rather than sending it by itself.
     A picture is cut by its edge and a close-up of a detail is asked about
     first, as in the batch.
   - Auto levels: stretch brightness/contrast to make the shot pop (client-side)
   - Crop: a rectangle with handles, adjusted and then applied
   - Rotate: a quarter turn clockwise per tap, on the canvas (client-side)
   - Restore / Erase brushes, undo/redo, and Compare

   Nothing here is destructive. The original photo stays underneath the cutout
   for as long as the studio is open (see editorLayers.js), which is what makes
   Restore possible at all: when the remover eats a strap or a heel, the seller
   paints it back instead of hitting Revert and losing the parts it got right.
   Every edit is undoable, and Save is the only thing that writes.

   Three shapes (studio/useStudioLayout): the desktop dialog, a phone upright
   (full screen: Cancel and Save on top, then Undo, Redo, Compare and the
   zoom buttons, the photo, and a rail of tools along the bottom, each
   opening a tray), and a phone on its side (the rail down the side). On a
   phone the photo pinches and pans; nothing paints until a brush is chosen,
   and every gesture has a button: zoom out, fit, zoom in, crop handles
   that take the arrow keys. */


// One toolbar button — icon + label, with a pressed/active state for the
// toggle tools (Crop, and the two brushes).
function Tool({ icon: Icon, label, active, className, ...props }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1.5 h-9 touch:h-12 px-3 rounded-[10px] text-13 font-semibold",
        "cursor-pointer transition-colors duration-150 shrink-0",
        "disabled:opacity-40 disabled:pointer-events-none",
        active
          ? "bg-blue text-on-accent shadow-card"
          : "text-ink-secondary hover:bg-card hover:text-ink",
        className,
      )}
      {...props}
    >
      <Icon size={16} aria-hidden /> {label}
    </button>
  );
}

// The studio on a phone: the panel is the screen. The Dialog's own header
// (the title its aria-labelledby points at, and its X) stays in the DOM but
// out of sight -- the studio's own bar carries Cancel and Save instead.
// Sized by the screen (dvw, dvh) rather than by the backdrop: a page behind
// that is wider than the phone (at large text, say) widens what a fixed
// backdrop fills, and the studio grew with it until Save was off the edge.
//
// Whatever holds the studio under that header gets the whole panel: no
// padding and no scroll of its own (the trays scroll themselves). Here that
// is the studio's own root; a Dialog that wraps its children in a padded,
// scrolling body (as the ui package's does) framed the studio in 16 px and,
// at 200% text on a 320 px phone, squeezed the photo to nothing.
const PHONE_PANEL = [
  "max-sm:w-dvw max-sm:h-dvh max-sm:min-h-0 max-sm:p-0 flex flex-col overflow-hidden",
  "[&>div:first-child]:sr-only [&>div:first-child>button]:hidden",
  "[&>div:nth-child(2)]:p-0 [&>div:nth-child(2)]:overflow-hidden",
];
// On its side the phone is wider than the Dialog's full-screen breakpoint,
// so the panel fills the frame the scrim keeps clear of the notch and the
// home indicator itself.
const WIDE_PANEL = [
  "p-0 my-0 max-w-none rounded-card",
  "h-[calc(100dvh-max(1rem,var(--safe-top))-max(1rem,var(--safe-bottom)))]",
];

function canvasBlob(canvas, type = "image/jpeg", q = 0.92) {
  return new Promise((r) => canvas.toBlob(r, type, q));
}

// Every studio request. Session and name go as form fields (not in the URL
// path) so nothing falls through to the static handler and 405s.
async function studioCall(path, sessionId, name, blob, timeoutMs) {
  const fd = new FormData();
  fd.append("session_id", sessionId);
  fd.append("name", name);
  if (blob) fd.append("file", new File([blob], name, { type: blob.type }));
  // timeoutMs goes in the opts bag, which is the only channel api() reads.
  // Rolling our own AbortController here looked equivalent and was not: api()
  // computed its own deadline from opts.timeoutMs (absent -> the 90s default)
  // and then replaced our signal with its own. So MODEL_TIMEOUT_MS was
  // imported, passed down, and dropped -- "Remove background" kept giving up
  // at 90 seconds on an inference that takes ~107 in production, told the
  // seller it had taken "longer than 90s", and left them to save the
  // untouched original while the server finished into a closed socket.
  return api(path, { method: "POST", body: fd,
                     ...(timeoutMs ? { timeoutMs } : {}) });
}


// The pointer a photo is opened under decides the first tool. A finger gets
// Move: one finger pans, two pinch, and nothing paints until the seller
// picks a brush -- the Erase brush armed on open painted every swipe. A
// mouse gets the Erase brush, as it always has.
function defaultTool(layout) {
  if (layout !== "desk") return "move";
  const coarse = typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
  return coarse ? "move" : "brush";
}

const RECOLOURING = "Changing the background…";

// What Tab stops at among the studio's own controls.
const TABBABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), '
  + 'textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

export function ImageEditor({ sessionId, name, onClose, onSaved }) {
  // Which photo is open RIGHT NOW. This dialog is one long-lived instance
  // whose `name` prop changes (NewListing renders it unkeyed), so an in-flight
  // request holds the name it started on while the canvas has already moved
  // to another photo. A background removal is a round trip to Photoroom, which
  // is time enough to close the studio and open a different photo.
  //
  // Held as listing AND name: every listing calls its first photo
  // img_000.jpg, so a name alone cannot tell one listing's photo from
  // another's.
  const photoKey = name ? `${sessionId}/${name}` : null;
  const nameRef = useRef(photoKey);
  useEffect(() => { nameRef.current = photoKey; }, [photoKey]);
  const hintId = useId();
  // A phone upright, a phone on its side, or the desktop dialog.
  const layout = useStudioLayout();
  const phone = layout !== "desk";

  const canvasRef = useRef(null);
  const photoRef = useRef(null);      // the photo's box, which zooms and pans
  const [stage, setStage] = useState(null);
  const painting = useRef(false);
  const rafRef = useRef(0);
  const [brush, setBrush] = useState(40);
  const brushRef = useRef(40);
  // The non-destructive layer stack + the edit history over it.
  const layersRef = useRef(null);
  const strokesRef = useRef([]);
  const historyRef = useRef(createHistory());
  // The canvas element changes when the studio changes shape (a phone
  // turned on its side): the new one is drawn at once, from the layers.
  // The one leaving the page -- that, or the studio closing -- gives its
  // full-size backing store back now rather than whenever it is collected.
  const setCanvas = useCallback((node) => {
    if (!node) release(canvasRef.current);
    canvasRef.current = node;
    if (node && layersRef.current) compose(layersRef.current, node);
  }, []);
  const strokeRef = useRef(null);      // the stroke currently under the finger
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [dirty, setDirty] = useState(false);
  // Compare is a toggle: tap to see the photo before the edits, tap (or
  // touch the photo, or edit) to come back. Holding a button down was the
  // only way to compare, which no keyboard or switch can do.
  const [comparing, setComparing] = useState(false);
  const comparingRef = useRef(false);
  const [brushMode, setBrushMode] = useState(ERASE);
  const brushModeRef = useRef(ERASE);
  const [saving, setSaving] = useState(false);
  const [aiBusy, setAiBusy] = useState(null); // destructive op running (locks Save)
  const [restoring, setRestoring] = useState(false);
  const [resetting, setResetting] = useState(false);
  // One lock for everything that is out: a cut, a Save, a Restore, a reset
  // bringing the photo back. The lock used to look at the cut alone, so with
  // a Save in flight Cancel, Escape and every tool stayed live: strokes
  // painted after tapping Save were not in the picture sent and vanished
  // when it closed the studio.
  const busy = !!aiBusy || saving || restoring || resetting;
  const busyRef = useRef(false);
  useEffect(() => { busyRef.current = busy; }, [busy]);
  // Big operations that have landed and not been undone. With the strokes,
  // this is what "the seller changed something" means. Counted, not read off
  // the history: the history drops its oldest entries past its cap, and an
  // edit does not stop being an edit when its undo step is gone.
  const opDepthRef = useRef(0);
  const isDirty = () => strokesRef.current.length > 0 || opDepthRef.current > 0;
  // "move" (pan the photo), "brush" (paint with brushMode) or "crop".
  const [tool, setTool] = useState(() => defaultTool(layout));
  const toolRef = useRef(tool);
  // The crop being set up, in canvas pixels, and its shape.
  const [crop, setCrop] = useState(null);
  const [aspect, setAspect] = useState("free");
  // Which tray a phone's rail has open.
  const [tray, setTray] = useState(null);
  const trayRef = useRef(null);
  // The canvas's size in pixels, for the stage to fit it.
  const [frame, setFrame] = useState({ w: 0, h: 0 });
  // Whether Restore item has anything to bring back: a cutout over a
  // different original.
  const [restorable, setRestorable] = useState(false);
  // A cut this device could not make, said where the seller is looking,
  // with the choice of sending it to Photoroom.
  const [cutFailure, setCutFailure] = useState(null);
  const [ring, setRing] = useState(false);
  const ringTimer = useRef(0);
  const { toast, confirm } = useToast();
  const { bgRemoval, loadBgRemovalStatus, openSettings, cutoutQueue, tokens } = useApp();
  const local = useLocalCutout();
  // The cloud: a seller who switched it on, while the app's month of it is
  // not spent. The device needs neither.
  const canCloud = !!(bgRemoval?.available && bgRemoval?.active
                      && !bgRemoval?.budget_exhausted);
  const canCut = local.usable || !!(bgRemoval?.available && bgRemoval?.active);
  const offerCut = local.usable || !!bgRemoval?.available;
  // What the photo pass's screen said about the open photo ("art", "detail").
  const kindRef = useRef("");
  // The last cut made ON THIS DEVICE, while it is still what the canvas
  // shows: its matte (to re-colour it, hand it over transparent, or save it
  // without cutting again), the bytes it was made from, and the history
  // entry it landed as -- Save compares that to the top of the history to
  // know nothing was changed after it.
  const cutRef = useRef(null);
  const [lastCut, setLastCut] = useState(null);  // {provider, background, cloud}
  // The colour Erase paints: the one the cut was put on, white otherwise.
  const eraseColourRef = useRef("#ffffff");
  useEffect(() => {
    eraseColourRef.current = (lastCut && lastCut.name === name && lastCut.background) || "#ffffff";
  }, [lastCut, name]);
  // A colour picked while the last one is still being applied: applied
  // next, so the picker never ends on a colour the photo is not.
  const pendingColourRef = useRef(null);

  // The device queue leaves the open photo alone: cutting it in the
  // background would be saved over by this studio's own Save.
  useEffect(() => {
    if (!name) return undefined;
    cutoutQueue?.setEditing?.(sessionId, name);
    return () => cutoutQueue?.setEditing?.(null, null);
  }, [cutoutQueue, sessionId, name]);

  // Opening a different photo starts from a clean slate: the first tool, no
  // half-set crop, no tray, no failure carried over from the last one. This
  // is derived DURING RENDER off the previous `name` (React's documented
  // "adjust state when a prop changes" pattern) rather than in an effect, so
  // the reset lands in the same commit as the new photo instead of costing a
  // second render -- the toolbar never paints one frame still showing the
  // previous photo's Crop button lit up.
  const [prevName, setPrevName] = useState(name);
  if (name !== prevName) {
    setPrevName(name);
    // Closing the studio (name -> null) deliberately leaves the tools alone;
    // only opening a photo resets them.
    if (name) {
      setTool(defaultTool(layout));
      setCrop(null);
      setTray(null);
      setCutFailure(null);
      setComparing(false);
    }
  }

  useEffect(() => { toolRef.current = tool; }, [tool]);
  useEffect(() => { trayRef.current = tray; }, [tray]);
  useEffect(() => { brushModeRef.current = brushMode; }, [brushMode]);
  useEffect(() => { brushRef.current = brush; }, [brush]);

  // Revert and Restore original put back a canvas with no cut of this
  // studio's on it.
  const forgetCut = useCallback(() => {
    cutRef.current = null;
    setLastCut(null);
  }, []);

  const syncHistory = useCallback(() => {
    setCanUndo(historyRef.current.undo.length > 0);
    setCanRedo(historyRef.current.redo.length > 0);
    setDirty(strokesRef.current.length > 0 || opDepthRef.current > 0);
  }, []);

  // Re-draw the visible canvas from the layers -- or, while comparing, the
  // photo before the edits. Everything that changes an edit ends here.
  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const layers = layersRef.current;
    if (!canvas || !layers) return;
    if (comparingRef.current) {
      if (canvas.width !== layers.width || canvas.height !== layers.height) {
        canvas.width = layers.width;
        canvas.height = layers.height;
      }
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(layers.original, 0, 0);
    } else {
      compose(layers, canvas);
    }
    setFrame((f) => (f.w === layers.width && f.h === layers.height
      ? f : { w: layers.width, h: layers.height }));
    setRestorable(!!layers.distinct);
  }, []);

  useEffect(() => {
    comparingRef.current = comparing;
    redraw();
  }, [comparing, redraw]);

  // Every edit, and every tool, ends Compare first: an edit made while the
  // canvas shows the original would be judged against the wrong picture.
  const endCompare = useCallback(() => {
    if (!comparingRef.current) return;
    comparingRef.current = false;
    setComparing(false);
  }, []);

  // Replace the cutout layer with the result of a big operation, recording
  // the before/after so it can be undone like anything else. The picture is
  // drawn into the stack's own canvases (see landOperation), which keeps the
  // ORIGINAL underneath for Restore unless the operation moved the frame.
  const commitOperation = useCallback((nextSource, { keepStrokes = false, newFrame = false } = {}) => {
    const layers = layersRef.current;
    if (!layers) return;
    endCompare();
    const before = snapshot(layers, strokesRef.current);
    if (!keepStrokes) strokesRef.current = [];
    landOperation(layers, nextSource, { newFrame });
    replay(layers, strokesRef.current);
    redraw();
    pushOperation(historyRef.current, before,
                  snapshot(layers, strokesRef.current));
    opDepthRef.current += 1;
    syncHistory();
  }, [endCompare, redraw, syncHistory]);

  // Undo and Redo wait while a crop is being set up: the box is drawn in
  // the frame as it is now, and stepping back across a turn or an earlier
  // crop would leave it hanging outside the photo. Cancel crop, then undo.
  const undo = useCallback(() => {
    if (busyRef.current || toolRef.current === "crop") return;
    const entry = historyRef.current.undo.pop();
    if (!entry) return;
    endCompare();
    historyRef.current.redo.push(entry);
    if (entry.kind === "stroke") {
      strokesRef.current = strokesRef.current.slice(0, -1);
      replay(layersRef.current, strokesRef.current);
    } else {
      strokesRef.current = applySnapshot(layersRef.current, entry.before);
      opDepthRef.current = Math.max(0, opDepthRef.current - 1);
    }
    redraw();
    syncHistory();
  }, [endCompare, redraw, syncHistory]);

  const redo = useCallback(() => {
    if (busyRef.current || toolRef.current === "crop") return;
    const entry = historyRef.current.redo.pop();
    if (!entry) return;
    endCompare();
    historyRef.current.undo.push(entry);
    if (entry.kind === "stroke") {
      strokesRef.current = [...strokesRef.current, entry.stroke];
      replay(layersRef.current, strokesRef.current);
    } else {
      strokesRef.current = applySnapshot(layersRef.current, entry.after);
      opDepthRef.current += 1;
    }
    redraw();
    syncHistory();
  }, [endCompare, redraw, syncHistory]);

  // Answers whether the photo landed on the canvas. It does not when the
  // seller has moved to another photo while this one downloaded: every open is
  // a fresh download, so photo A's bytes can arrive after photo B's -- and
  // painted then, Save would write A's pixels into B's file. Same guard, same
  // reason, as removeBg's.
  const load = useCallback(async () => {
    if (!canvasRef.current || !name) return false;
    const startedOn = photoKey;
    try {
      // Through the bytes route, not /media: a redirect to the bucket (an
      // offloaded photo) or the native shell's cross-origin <img> taints the
      // canvas, and then every tool that reads pixels -- Save included --
      // throws. See lib/photoFile. A photo cut before the studio opened
      // comes with the photo as shot, which goes underneath the cut, so
      // Restore item can bring back what the cut took.
      const { img, kind, shot } = await loadPhotoPair(sessionId, name);
      if (nameRef.current !== startedOn) return false;
      kindRef.current = kind || "";
      // The cut this studio made is gone with the canvas it was on. (Its
      // controls hide themselves for another photo -- lastCut carries the
      // name -- and Revert/Restore say forgetCut themselves.)
      cutRef.current = null;
      // Revert and Restore original load over a stack that is still here.
      releaseLayers(layersRef.current, historyRef.current);
      layersRef.current = (shot && layersFromPair(shot, img)) || layersFrom(img);
      strokesRef.current = [];
      opDepthRef.current = 0;
      historyRef.current = createHistory();
      syncHistory();
      redraw();
      return true;
    } catch (e) {
      if (nameRef.current === startedOn) toast(e.message, { kind: "error" });
      return false;
    }
  }, [sessionId, name, photoKey, redraw, syncHistory, toast]);

  // Land an AI-processed image as the new cutout layer.
  const applyPreview = useCallback(async (dataUrl) => {
    const img = await loadImage(dataUrl);
    commitOperation(img);
  }, [commitOperation]);

  // Where the history's top entry is now: Save reads this against the cut.
  const topEntry = () => {
    const undo = historyRef.current.undo;
    return undo[undo.length - 1] || null;
  };

  // Leaving with edits that were never saved asks first. It never did:
  // Escape, the backdrop, Android's Back and the trips to settings all threw
  // the edits away without a word.
  const confirmDiscard = useCallback(async () => {
    if (!isDirty()) return true;
    return confirm({
      title: "Discard your changes?",
      message: "Your edits to this photo haven't been saved.",
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      danger: true,
    });
  }, [confirm]);

  // Background removal is switched on in Account settings, which is outside
  // the studio: leaving for it asks first when there is anything to lose.
  const leaveForSettings = useCallback(async () => {
    if (busyRef.current || !(await confirmDiscard())) return;
    onClose?.();
    openSettings("bg-removal");
  }, [confirmDiscard, onClose, openSettings]);

  const removeBg = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas || busyRef.current) return;
    // Neither this device nor the cloud can do it for this seller: the
    // server would refuse it (409), so send the seller to the one place that
    // can switch it on instead of to an error -- asking first if leaving
    // would lose edits.
    if (!canCut) {
      toast("Background removal is off — turn it on in Account settings first.",
        { kind: "info" });
      leaveForSettings();
      return;
    }
    // Not before the photo has landed: the blank canvas would be sent off to
    // be cut out, and charged for.
    if (!layersRef.current) return;
    // A close-up of a tag or a stitch has no background: every pixel is the
    // item, and a cutout keeps the label and deletes the garment behind it.
    if (kindRef.current === "detail" && !(await confirm({
      title: "This looks like a close-up",
      message: "Removing the background usually cuts into the item.",
      confirmLabel: "Remove it anyway",
    }))) return;
    const startedOn = photoKey;
    // Which of the two cut it, decided once: a failure is reported as the
    // failure of whoever was asked.
    const onDevice = local.usable;
    endCompare();
    setCutFailure(null);
    setAiBusy(onDevice ? "Removing the background on this device…"
                       : "Removing the background…");
    try {
      if (onDevice) {
        // Unedited: cut the STORED photo, whose source is the photo as shot
        // -- never a composite on white from an earlier cut. Edited (a crop,
        // strokes): cut what the seller is looking at.
        const unedited = !isDirty();
        const blob = unedited ? null : await canvasBlob(canvas);
        // Never the cloud by itself: if this device cannot cut the photo,
        // the seller is told why and offered Photoroom (cloudCut), which
        // sends the photo to another company and costs a token.
        const res = await previewCut({ sessionId, name, blob, allowCloud: false });
        // Committing this now would paint one photo's cutout onto another's
        // canvas -- and Save would then write those pixels into the other
        // photo's file. Staying quiet is right: the seller moved on.
        if (nameRef.current !== startedOn) return;
        await applyPreview(res.image);
        cutRef.current = res.mask ? {
          mask: res.mask, sourceSha: res.sourceSha, provider: res.provider,
          platform: res.platform, fromSource: res.fromSource, blob,
          entry: topEntry(), background: "",
        } : null;
        setLastCut({ name, provider: res.provider, cloud: false, background: "" });
        // No success toast: the canvas already shows the cut-out, as with
        // rotate, crop and auto levels. What the canvas cannot show is said:
        // that a picture was cut to its edge rather than around its subject.
        if (res.art) {
          toast("Cut to the picture's edge, so nothing inside it was removed.",
            { kind: "info" });
        }
        return;
      }
      const blob = await canvasBlob(canvas);
      const res = await studioCall("/api/image/remove-bg", sessionId, name, blob,
                                   MODEL_TIMEOUT_MS);
      if (nameRef.current !== startedOn) return;
      await applyPreview(res.image);
      cutRef.current = null;
      setLastCut({ name, provider: "photoroom", cloud: true, background: "" });
      loadBgRemovalStatus();
    } catch (e) {
      if (nameRef.current !== startedOn) return;
      // A 422 on the device path is the server finding the device's matte
      // unusable -- the device's failure. Without a device engine the
      // request went to Photoroom, so its 422 is Photoroom turning the
      // photo down: calling that this device's failure and offering
      // Photoroom for it would be untrue twice over.
      if (onDevice && (e instanceof LocalCutoutError || e?.status === 422)) {
        // Said where the seller is looking, and kept there until they
        // choose: send it to Photoroom, or keep the photo as it is.
        setCutFailure({ message: e.message || "This device couldn't cut out this photo." });
        if (phone) setTray("cut");
      } else {
        toast(`Remove background failed: ${e.message}`, { kind: "error" });
      }
    } finally {
      setAiBusy(null);
    }
  }, [canCut, local.usable, sessionId, name, photoKey, phone, applyPreview, endCompare,
      toast, confirm, leaveForSettings, loadBgRemovalStatus]);

  // Photoroom's cutout of this photo: "Use Photoroom" after this device
  // could not cut it, or "Enhance" after a device cut. Only ever on the
  // seller's say-so -- it sends the photo to another company and costs a
  // token -- and for a seller who switched cloud removal on.
  const cloudCut = useCallback(async () => {
    if (busyRef.current || !layersRef.current) return;
    if (!canCloud) {
      leaveForSettings();
      return;
    }
    const startedOn = photoKey;
    endCompare();
    setAiBusy("Removing the background with Photoroom…");
    try {
      // The bytes a device cut would have used: the stored photo when
      // nothing has changed (Photoroom then cuts the photo as shot), else
      // what the seller is looking at -- as previewCut's own fallback did.
      const c = cutRef.current;
      let blob = null;
      if (c) blob = c.fromSource ? null : c.blob || null;
      else if (isDirty()) blob = await canvasBlob(canvasRef.current);
      const res = await PhotoroomProvider.removeBackground(blob, {
        sessionId, name, intent: "preview" });
      if (nameRef.current !== startedOn) return;
      await applyPreview(res.image);
      cutRef.current = null;
      setCutFailure(null);
      setLastCut({ name, provider: "photoroom", cloud: true, background: "" });
      loadBgRemovalStatus();
    } catch (e) {
      if (nameRef.current === startedOn) {
        toast(`Photoroom couldn't remove the background: ${e.message}`, { kind: "error" });
      }
    } finally {
      setAiBusy(null);
    }
  }, [canCloud, sessionId, name, photoKey, applyPreview, endCompare, toast,
      leaveForSettings, loadBgRemovalStatus]);

  // The same device cut on another colour: the matte is reused, nothing is
  // cut again. A colour picked while one is being applied is applied after
  // it, so the photo always ends on the last colour chosen.
  const recolour = useCallback(async (background) => {
    if (!cutRef.current) return;
    if (aiBusy === RECOLOURING) { pendingColourRef.current = background; return; }
    if (busyRef.current) return;
    const startedOn = photoKey;
    setAiBusy(RECOLOURING);
    try {
      let next = background;
      while (next && nameRef.current === startedOn) {
        pendingColourRef.current = null;
        const c = cutRef.current;
        const out = await composeMask({ sessionId, name, blob: c.blob, mask: c.mask,
                                        background: next, provider: c.provider,
                                        platform: c.platform });
        if (nameRef.current !== startedOn) return;
        await applyPreview(out.image);
        cutRef.current = { ...c, entry: topEntry(), background: next };
        const landed = next;
        setLastCut((l) => ({ ...(l || {}), background: landed }));
        next = pendingColourRef.current;
      }
    } catch (e) {
      toast(`Couldn't change the background: ${e.message}`, { kind: "error" });
    } finally {
      pendingColourRef.current = null;
      setAiBusy(null);
    }
  }, [aiBusy, sessionId, name, photoKey, applyPreview, toast]);

  // The item on nothing, as a PNG, for the seller to use anywhere.
  const downloadPng = useCallback(async () => {
    const c = cutRef.current;
    if (!c || busyRef.current) return;
    setAiBusy("Preparing the PNG…");
    try {
      const out = await composeMask({ sessionId, name, blob: c.blob, mask: c.mask,
                                      background: "transparent",
                                      provider: c.provider, platform: c.platform });
      // Through saveFile, not an anchor of our own: inside the iPhone and
      // Android apps a download link does nothing at all, and the share
      // sheet ("Save Image", "Save to Files") is how a file leaves the app.
      await saveFile(blobFromDataUrl(out.image),
                     `${String(name).replace(/\.[^.]+$/, "")}-cutout.png`);
    } catch (e) {
      toast(`Couldn't make the PNG: ${e.message}`, { kind: "error" });
    } finally {
      setAiBusy(null);
    }
  }, [sessionId, name, toast]);

  // Auto levels — a percentile contrast/brightness stretch, done right on the
  // canvas so it's instant (no round-trip). Ignores the darkest/lightest 0.5%
  // so a stray highlight or shadow doesn't skew the whole image, then maps the
  // remaining luminance range across the full 0-255 span on every channel (so
  // hues are preserved — it brightens and adds contrast without a color cast).
  // Every upload already gets a bounded version of this on the server
  // (services/images.auto_levels), so on most photos this finds the range
  // already full and says so rather than committing an invisible step.
  const autoLevels = useCallback(() => {
    const layers = layersRef.current;
    if (!layers || busyRef.current) return;
    const canvas = layers.cutout;
    const ctx = canvas.getContext("2d");
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = px.data;
    const hist = new Array(256).fill(0);
    for (let i = 0; i < d.length; i += 4) {
      hist[(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0]++;
    }
    const clip = (d.length / 4) * 0.005;
    let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > clip) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > clip) { hi = v; break; } }
    if (lo <= 2 && hi >= 253) { toast("This photo already uses the full range.", { kind: "info" }); return; }
    if (hi - lo < 8) { toast("This photo is too flat to level.", { kind: "info" }); return; }
    const scale = 255 / (hi - lo);
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) lut[v] = (v - lo) * scale;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]];
    }
    // Into a scratch canvas, then through commitOperation, so this is one
    // undoable step like everything else rather than a change with no way back
    // short of Revert.
    const next = document.createElement("canvas");
    next.width = canvas.width;
    next.height = canvas.height;
    next.getContext("2d").putImageData(px, 0, 0);
    commitOperation(next, { keepStrokes: true });
    release(next);
  }, [commitOperation, toast]);

  // Crop: a rectangle is proposed (the frame, 8 % in), adjusted with its
  // handles or the arrow keys, and applied only by Apply crop. It used to
  // apply the moment a finger lifted, so a 10 px slip cropped a photo to
  // 30x30.
  const startCrop = useCallback(() => {
    const layers = layersRef.current;
    if (!layers || busyRef.current) return;
    endCompare();
    setAspect("free");
    setCrop(seedCrop({ w: layers.width, h: layers.height }, "free"));
    setTool("crop");
  }, [endCompare]);

  const cancelCrop = useCallback(() => {
    setCrop(null);
    setTool((t) => (t === "crop" ? (phone ? "move" : defaultTool(layout)) : t));
    if (phone) setTray((t) => (t === "crop" ? null : t));
  }, [phone, layout]);

  const chooseAspect = useCallback((next) => {
    const layers = layersRef.current;
    if (!layers) return;
    setAspect(next);
    setCrop((r) => r && withAspect(r, next, { w: layers.width, h: layers.height }));
  }, []);

  const applyCrop = useCallback(() => {
    const canvas = canvasRef.current;
    const layers = layersRef.current;
    const rect = crop;
    if (!canvas || !layers || !rect || busyRef.current || cropTooSmall(rect)) return;
    // Crop the COMPOSED image: it is what the seller framed. The layer stack
    // is rebuilt around it (which resets the original to the cropped view —
    // Restore can only reach back to pixels that are still in frame), and the
    // whole thing is one undoable step.
    endCompare();
    compose(layers, canvas);
    const tmp = document.createElement("canvas");
    tmp.width = Math.max(1, Math.round(rect.w));
    tmp.height = Math.max(1, Math.round(rect.h));
    tmp.getContext("2d").drawImage(
      canvas, rect.x, rect.y, rect.w, rect.h, 0, 0, tmp.width, tmp.height);
    commitOperation(tmp, { newFrame: true });
    release(tmp);
    cancelCrop();
  }, [crop, endCompare, commitOperation, cancelCrop]);

  // Rotate 90° clockwise. On the canvas, not through /api/rotate-image: the
  // studio's contract is that nothing is written until Save, and a server
  // rotate would rewrite the file under an edit still in progress. It is one
  // undoable step like crop, and like crop it changes the frame, so the
  // layer stack is rebuilt around the turned picture (see rotateQuarter).
  const rotate = useCallback(() => {
    const canvas = canvasRef.current;
    const layers = layersRef.current;
    if (!canvas || !layers || busyRef.current) return;
    endCompare();
    // Compose fresh: Compare may have painted the original onto the canvas.
    compose(layers, canvas);
    // A crop being set up belongs to the old frame.
    if (toolRef.current === "crop") cancelCrop();
    const turned = rotateQuarter(canvas);
    commitOperation(turned, { newFrame: true });
    release(turned);
  }, [endCompare, cancelCrop, commitOperation]);

  // Load the newly-opened photo onto the canvas. The tool/crop reset that
  // used to head this effect now happens during render (see prevName above);
  // what is left is async work against the canvas and the API, so it has to
  // stay in an effect. (A photo left before it loaded is not painted — see
  // load.)
  //
  // Closing the studio, or moving to another photo, lets go of this one's
  // layer stack and history (see releaseLayers): the dialog stays mounted
  // between photos, so otherwise they outlive the photo they were for.
  useEffect(() => {
    if (!name) return undefined;
    load();
    return () => {
      releaseLayers(layersRef.current, historyRef.current);
      layersRef.current = null;
      strokesRef.current = [];
      opDepthRef.current = 0;
      historyRef.current = createHistory();
      syncHistory();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  // The stage's view: fitted, and on a phone zoomed and panned.
  // While a crop is set up the photo sits a fingertip in from the stage's
  // edges, so a handle on the photo's edge is whole, not half cut off.
  const view = useStudioViewport(stage, photoRef, frame, {
    pad: tool === "crop" ? 28 : phone ? 8 : 0, resetKey: photoKey });
  const zoomable = phone;

  // A point on the screen in canvas pixels, through the canvas's on-screen
  // box -- which includes the zoom, so strokes land under the finger at any
  // magnification.
  const pointOf = (e) => {
    const canvas = canvasRef.current;
    const r = canvas.getBoundingClientRect();
    const kx = r.width ? canvas.width / r.width : 1;
    const ky = r.height ? canvas.height / r.height : 1;
    return [(e.clientX - r.left) * kx, (e.clientY - r.top) * ky];
  };

  // The stroke under the finger is drawn once per frame, however many
  // points arrived since: drawing per pointer event re-composed a
  // full-size photo many times a frame.
  const drawLive = () => {
    rafRef.current = 0;
    const layers = layersRef.current;
    const s = strokeRef.current;
    if (!layers || !s || !canvasRef.current) return;
    replay(layers, [...strokesRef.current, s]);
    compose(layers, canvasRef.current);
  };
  const stopLive = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
  };

  // Put the layers back to the committed strokes: a stroke the finger did
  // not finish (a second finger, a touch the system took back) leaves
  // nothing behind -- it used to stay on the canvas, outside the history,
  // where Undo could not reach it and Save wrote it.
  const abortStroke = () => {
    stopLive();
    const had = painting.current;
    painting.current = false;
    strokeRef.current = null;
    if (had && layersRef.current) {
      replay(layersRef.current, strokesRef.current);
      redraw();
    }
  };

  useStudioPointer(stage, {
    enabled: () => !busyRef.current && !!layersRef.current,
    tool: () => toolRef.current,
    // Touching the photo while comparing ends Compare, and paints nothing.
    tap: () => {
      if (!comparingRef.current) return false;
      endCompare();
      return true;
    },
    strokeStart: (e) => {
      const canvas = canvasRef.current;
      if (!canvas || !layersRef.current) return;
      const r = canvas.getBoundingClientRect();
      const k = r.width ? canvas.width / r.width : 1;
      const mode = brushModeRef.current;
      // The brush is a size on the screen, so zooming in paints finer.
      strokeRef.current = {
        tool: mode,
        radius: ((brushRef.current || 40) * k) / 2,
        points: [pointOf(e)],
        ...(mode === ERASE ? { colour: eraseColourRef.current } : {}),
      };
      painting.current = true;
      if (!rafRef.current) rafRef.current = requestAnimationFrame(drawLive);
    },
    strokeMove: (events) => {
      const s = strokeRef.current;
      if (!s) return;
      for (const ev of events) s.points.push(pointOf(ev));
      if (!rafRef.current) rafRef.current = requestAnimationFrame(drawLive);
    },
    strokeEnd: () => {
      stopLive();
      const s = strokeRef.current;
      painting.current = false;
      strokeRef.current = null;
      if (!s || !s.points.length || !layersRef.current) return;
      strokesRef.current = [...strokesRef.current, s];
      replay(layersRef.current, strokesRef.current);
      redraw();
      pushStroke(historyRef.current, s);
      syncHistory();
    },
    abortStroke,
    pinch: (factor, x, y, dx, dy) => {
      if (!zoomable) return;
      view.zoomAt(x, y, factor);
      view.panBy(dx, dy);
    },
    pan: (dx, dy) => { if (zoomable) view.panBy(dx, dy); },
    gestureEnd: () => view.settle(),
  });

  // "Restore original" — the photo as uploaded, before the pass touched it.
  //
  // The upload has always been on the server, in the session's original/
  // directory, and nothing in the app could reach it. That only became
  // survivable-until-it-wasn't when the background remover started eating
  // photos: handed a photograph of a PICTURE it keeps what the picture
  // depicts and deletes the artwork around it, and a seller's only option for
  // the ruined tiles was to delete them and re-upload photos we already had.
  //
  // Confirmed first, because it throws away editing done since — and the
  // server snapshots the outgoing copy to history, so it is not a one-way
  // door either.
  const restoreOriginal = async () => {
    if (!name || busyRef.current) return;
    if (!(await confirm({
      title: "Restore the original photo?",
      message: "Undoes the background removal and every edit to this photo.",
      confirmLabel: "Restore it",
    }))) return;
    // The photo this was asked for. The file is rewritten whichever photo is
    // open when the answer comes; the canvas is only reloaded if it is still
    // this one's -- forgetting the cut on screen, or repainting, for another
    // photo would throw that photo's edits away.
    const startedOn = photoKey;
    endCompare();
    setRestoring(true);
    try {
      await studioCall("/api/image/restore-original", sessionId, name);
      if (nameRef.current === startedOn) {
        forgetCut();
        setCutFailure(null);
        await load();      // repaint from the file the server just rewrote
      }
      onSaved();
    } catch (e) {
      // The originals are pruned on a timer, so "there is nothing to restore"
      // is a real answer and the server's sentence says so.
      if (nameRef.current === startedOn) toast(e.message, { kind: "error" });
    } finally {
      setRestoring(false);
    }
  };

  // Revert: every edit since the studio opened, gone -- so it asks first.
  const revert = async () => {
    if (busyRef.current || !isDirty()) return;
    if (!(await confirm({
      title: "Reset your edits?",
      message: "Every change since you opened this photo will be undone.",
      confirmLabel: "Reset edits",
      cancelLabel: "Keep editing",
      danger: true,
    }))) return;
    endCompare();
    forgetCut();
    setCutFailure(null);
    if (toolRef.current === "crop") cancelCrop();
    // Held still until the photo is back, as Restore original is. The canvas
    // shows the edits while the photo downloads, and nothing was locked: a
    // Save pressed then wrote the very edits the seller had just reset, and
    // a stroke made then vanished when the photo landed.
    setResetting(true);
    try {
      await load();
    } finally {
      setResetting(false);
    }
  };

  const save = async () => {
    const canvas = canvasRef.current;
    if (busyRef.current) return;
    // Nothing to save until the photo has landed: the canvas is still blank
    // (or the last photo's), and writing it would replace this one's file.
    if (!canvas || !name || !layersRef.current) return;
    // A crop being set up is part of what the seller sees: Save applies it
    // first. Saving without it closed the studio and threw the box away
    // without a word; one too small for eBay stops the Save, saying why.
    if (toolRef.current === "crop" && crop) {
      if (cropTooSmall(crop)) {
        toast(`eBay needs at least ${MIN_LONG_SIDE} px on the longest side: make the crop bigger, or cancel it.`,
          { kind: "error" });
        return;
      }
      applyCrop();
    }
    // Nothing changed: nothing to write. Saving anyway re-encoded the photo,
    // snapshotted it, pushed it to storage again and -- by changing its
    // date -- made the photo as shot and its matte stale, which is what
    // Restore item reaches back to.
    if (!isDirty()) { onClose(); return; }
    // The studio this Save was for. It may land after the seller has moved
    // to another photo (the parent can change the open photo under a Save in
    // flight), and closing then would throw THAT photo's edits away.
    const startedOn = photoKey;
    const done = () => {
      onSaved();
      if (nameRef.current === startedOn) onClose();
    };
    // Compose fresh rather than trusting whatever is on screen — Compare
    // paints the original onto this canvas, and a save while comparing
    // would otherwise write the un-edited photo.
    endCompare();
    compose(layersRef.current, canvas);
    // A device cut of the stored photo that nothing has touched since, on
    // the seller's own colour: saved as a CUT (the matte goes up, the server
    // composites it and keeps the photo as shot and the matte beside it), so
    // it can later be re-coloured, exported transparent, or cut again from
    // the shot. Anything else -- a crop or a stroke after the cut, a colour
    // picked here -- is the seller's own picture, saved as one.
    const c = cutRef.current;
    if (c && c.fromSource && !c.background && topEntry() === c.entry) {
      setSaving(true);
      try {
        await applyMask({ sessionId, name, mask: c.mask, sourceSha: c.sourceSha,
                          provider: c.provider, platform: c.platform,
                          origin: "studio" });
        done();
        return;
      } catch (e) {
        // The photo changed under the cut, or the server would not take the
        // matte: the canvas is still what the seller meant to save.
      } finally {
        setSaving(false);
      }
    }
    setSaving(true);
    try {
      const blob = await canvasBlob(canvas);
      if (!blob) { toast("Couldn't export the edited image.", { kind: "error" }); return; }
      await studioCall("/api/edit-image", sessionId, name, blob);
      done();
    } catch (e) {
      toast(`Save failed: ${e.message}`, { kind: "error" });
    } finally {
      setSaving(false);
    }
  };

  // Every way out comes here: Cancel, the X, Escape, a tap on the backdrop
  // and Android's Back. Nothing leaves while a cut, a Save or a Restore is
  // out. Escape and Back (which arrive with no click) first step back out
  // of what is open -- the crop being set up, then a phone's tray -- and
  // only then leave, asking first if there are edits to lose.
  const requestClose = async (e) => {
    if (busyRef.current) return;
    if (!e) {
      if (toolRef.current === "crop") { cancelCrop(); return; }
      if (phone && trayRef.current) {
        // As tapping the open tab again does: the brush goes with its tray,
        // so the next swipe after Back moves the photo instead of painting
        // a stroke the seller can no longer see the brush for.
        setTray(null);
        if (toolRef.current === "brush") setTool("move");
        return;
      }
    }
    if (await confirmDiscard()) onClose();
  };

  // Undo and redo from the keyboard, anywhere in the studio but a text box.
  const onStudioKey = (e) => {
    if (e.key === "Tab") { wrapTab(e); return; }
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey || e.target?.matches?.("input:not([type=range]), textarea")) return;
    const k = e.key.toLowerCase();
    if (k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((k === "z" && e.shiftKey) || k === "y") { e.preventDefault(); redo(); }
  };

  // The photo from the keyboard, on a phone layout: the arrows move it when
  // zoomed in, + and - zoom, 0 fits it again.
  const onStageKey = (e) => {
    if (!zoomable || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = 48;
    const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
    if (moves[e.key]) { e.preventDefault(); view.panBy(...moves[e.key], { commit: true }); }
    else if (e.key === "+" || e.key === "=") { e.preventDefault(); view.zoomBy(1.5); }
    else if (e.key === "-") { e.preventDefault(); view.zoomBy(1 / 1.5); }
    else if (e.key === "0") { e.preventDefault(); view.fitView(); }
  };

  // The brush's size, shown as a ring on the photo while it is changed.
  const changeBrush = (value) => {
    setBrush(value);
    setRing(true);
    clearTimeout(ringTimer.current);
    ringTimer.current = setTimeout(() => setRing(false), 900);
  };
  useEffect(() => () => clearTimeout(ringTimer.current), []);

  // Choosing a brush. On a phone, choosing the one already chosen puts the
  // photo back under Move.
  const chooseBrush = (mode) => {
    if (busyRef.current) return;
    endCompare();
    if (toolRef.current === "crop") cancelCrop();
    setBrushMode(mode);
    setTool("brush");
  };

  // A phone's rail: each tab opens its tray; Brush arms the brush, Crop
  // starts a crop. The open tab again closes its tray (and puts the photo
  // back under Move).
  const openTray = (which) => {
    if (busyRef.current) return;
    endCompare();
    if (tray === which) {
      setTray(null);
      if (which === "crop") cancelCrop();
      if (toolRef.current === "brush") setTool("move");
      return;
    }
    if (toolRef.current === "crop" && which !== "crop") cancelCrop();
    setTray(which);
    if (which === "brush") setTool("brush");
    else if (which === "crop") startCrop();
    else setTool("move");
  };

  // Focus stays in the studio. The control that has it can go with what it
  // is in -- the rail when the crop tray takes its place, the crop tray or
  // the crop box once a crop is applied or cancelled, a tray put away with
  // Back, a failure notice answered -- and focus then drops to the page
  // behind the studio, where a screen reader starts again from the top. It
  // goes instead to the open tray's first control, else to the tool the lost
  // control belonged to (its `data-focus-home`), else to the photo.
  const rootRef = useRef(null);
  const focusedRef = useRef(null);
  const noteFocus = (e) => { focusedRef.current = e.target; };
  useEffect(() => {
    const had = focusedRef.current;
    const root = rootRef.current;
    if (!had || had.isConnected || !root) return;
    focusedRef.current = null;
    const now = document.activeElement;
    if (now && now !== document.body) return;
    const home = had.closest?.("[data-focus-home]")?.getAttribute("data-focus-home");
    const next = root.querySelector(
      "[data-studio-tray] button:not(:disabled), [data-studio-tray] input:not(:disabled)")
      || (home && root.querySelector(`[data-focus-for="${home}"]:not(:disabled)`))
      || root.querySelector("[data-studio-stage][tabindex]");
    next?.focus();
  });

  // Tab goes round the studio's own controls on a phone. The Dialog's Tab
  // trap counts its X as the first control, and the phone layout hides that
  // X (Cancel is the way out): Tab from the last control went to the hidden
  // X and stayed put, and Shift+Tab from Cancel left the studio for the page
  // behind it.
  const wrapTab = (e) => {
    const root = rootRef.current;
    if (!phone || !root) return;
    // A control the browser would skip (hidden by a class, say) is not an
    // end to wrap from. Where checkVisibility is missing (older WebViews),
    // every control in the DOM counts, as it always did.
    const items = [...root.querySelectorAll(TABBABLE)]
      .filter((el) => el.tabIndex >= 0 && !el.closest('[hidden], [aria-hidden="true"]')
        && el.checkVisibility?.({ visibilityProperty: true }) !== false);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (document.activeElement !== (e.shiftKey ? first : last)) return;
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  };

  const deviceCut = !!(lastCut && lastCut.name === name && !lastCut.cloud);
  const cutting = !!aiBusy && aiBusy.startsWith("Removing the background");
  // A token is charged only where token billing is on: the server charges
  // nothing otherwise, so the studio says nothing about cost then -- as the
  // Account settings card does.
  const cost = tokens?.costs?.image_ai;
  const costLine = !tokens?.enabled ? ""
    : cost ? `It costs ${cost} token${cost === 1 ? "" : "s"}, refunded if it fails.`
      : "It costs a token, refunded if it fails.";
  // Compare shows the photo under the retouching -- the background
  // removal, levels and brushing -- in the current frame: a crop or a turn
  // rebuilds the photo underneath, so it stays cropped or turned.
  const photoState = comparing ? "showing it before retouching: no background removal, levels or brushing"
    : dirty ? "with your unsaved edits" : "as saved";
  const restoreHint = !restorable
    ? "Nothing has been cut away from this photo, so Restore item has nothing to bring back yet."
    : "Paint over anything the cutout took away to bring it back.";
  const cropHint = "Drag the corners or edges, or drag inside the box to move it.";
  const cropKeys = "With a handle selected, the arrow keys move it.";
  const hint = tool === "crop"
    ? `${cropHint} ${cropKeys}`
    : tool === "move"
      ? (phone ? "Pinch to zoom, drag to move. Choose Brush to paint." : "Choose a brush to paint on the photo.")
      : brushMode === RESTORE ? restoreHint : "Paint to erase the background.";

  // This device could not cut the photo. Said where the seller is looking,
  // with what they can do about it -- and the cloud only on their say-so,
  // having said what is sent where and what it costs.
  const failureNotice = cutFailure && (
    <div className="rounded-xl border border-line bg-card p-3">
      <p className="text-15 font-semibold text-ink">This device couldn't remove the background.</p>
      <p className="text-14 text-ink-secondary mt-1">{cutFailure.message}</p>
      {canCloud ? (
        <p className="text-14 text-ink-secondary mt-2">
          Photoroom, our background-removal service, can do it instead. This sends
          the photo to Photoroom. {costLine}
        </p>
      ) : bgRemoval?.available && bgRemoval?.budget_exhausted ? (
        <p className="text-14 text-ink-secondary mt-2">
          Photoroom has done all the background removal it can this month.
        </p>
      ) : bgRemoval?.available ? (
        <p className="text-14 text-ink-secondary mt-2">
          Photoroom, our background-removal service, can do it instead once cloud
          background removal is on in Account settings.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2 mt-3">
        {canCloud && (
          <TrayButton primary icon={Cloud} onClick={cloudCut} disabled={busy}>Use Photoroom</TrayButton>
        )}
        {!canCloud && bgRemoval?.available && !bgRemoval?.budget_exhausted && (
          <TrayButton onClick={leaveForSettings} disabled={busy}>Open Account settings</TrayButton>
        )}
        <TrayButton onClick={() => setCutFailure(null)} disabled={busy}>Keep the photo as it is</TrayButton>
      </div>
    </div>
  );

  const colourPicker = (className) => (
    <label className={cn(className, busy && aiBusy !== RECOLOURING && "opacity-40 pointer-events-none")}>
      <Palette size={phone ? 20 : 16} aria-hidden /> Colour
      <input type="color" className="sr-only text-16" aria-label="Background colour"
        value={lastCut?.background || "#ffffff"}
        onChange={(e) => recolour(e.target.value)} disabled={busy && aiBusy !== RECOLOURING} />
    </label>
  );

  const cropShapes = (chip) => (
    <div role="group" aria-label="Crop shape" className="flex flex-wrap gap-2">
      {ASPECTS.map((a) => (
        <TrayButton key={a.id} pressed={aspect === a.id} onClick={() => chooseAspect(a.id)}
          disabled={busy} className={chip}>
          {a.label}
        </TrayButton>
      ))}
    </div>
  );
  const cropTooSmallNote = crop && cropTooSmall(crop) && (
    <p className="text-14 font-semibold text-error-ink">
      eBay needs at least {MIN_LONG_SIDE} px on the longest side: make the box bigger.
    </p>
  );
  const cropControls = (
    <div className="flex flex-col gap-3">
      {cropShapes()}
      {cropTooSmallNote}
      <div className="flex flex-wrap gap-2">
        <TrayButton onClick={() => setCrop(seedCrop(frame, aspect))} disabled={busy}>Reset</TrayButton>
        <TrayButton onClick={cancelCrop} disabled={busy}>Cancel crop</TrayButton>
        <TrayButton primary icon={Crop} onClick={applyCrop}
          disabled={busy || !crop || cropTooSmall(crop)}>
          Apply crop
        </TrayButton>
      </div>
    </div>
  );

  // The photo: fitted to the stage, and on a phone zoomed and panned by
  // a transform on its box. One canvas, whatever the shape of the studio.
  const stageEl = (
    <div
      ref={setStage}
      data-studio-stage
      tabIndex={zoomable ? 0 : undefined}
      role={zoomable ? "group" : undefined}
      aria-label={zoomable
        ? "Photo. Pinch or use the zoom buttons; with this selected, the arrow keys move the photo and plus and minus zoom."
        : undefined}
      onKeyDown={onStageKey}
      className={cn(
        "relative overflow-hidden touch-none select-none bg-bg-sunken outline-none",
        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue",
        phone ? "flex-1 min-h-0 min-w-0" : "h-[48dvh] min-h-60 rounded-tile border border-line",
        tool === "brush" ? "cursor-crosshair" : zoomable ? "cursor-grab" : "cursor-default",
      )}
    >
      <div
        ref={photoRef} data-photo
        className="absolute origin-center"
        style={{ left: view.fit.x, top: view.fit.y, width: view.fit.w, height: view.fit.h }}
      >
        <canvas ref={setCanvas} role="img" aria-label={`The photo you are editing, ${photoState}`}
          className="block w-full h-full" />
        {tool === "crop" && crop && frame.w > 0 && (
          <CropOverlay rect={crop} frame={frame} aspect={aspect} zoom={view.zoom}
            onChange={setCrop} hintId={hintId} />
        )}
      </div>
      {comparing && (
        <span className="absolute top-3 left-3 rounded-full bg-ink/80 text-bg px-3 py-1 text-13 font-semibold">
          Before retouching
        </span>
      )}
      {ring && (
        <span aria-hidden
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white ring-2 ring-ink/50 pointer-events-none"
          style={{ width: brush, height: brush }} />
      )}
      {cutting && (
        <div aria-hidden className="absolute inset-0 grid place-items-center bg-card/80 p-4">
          <div className="flex flex-col items-center gap-2 text-center max-w-xs">
            <StateIllustration name="processing-background-removal" className="size-28 touch:size-36" />
            <AIStatusInline message={aiBusy} />
          </div>
        </div>
      )}
    </div>
  );

  // What is happening, for a screen reader: the work in progress, or why a
  // cut failed. One region that is always there, so changes are announced.
  const liveRegion = (
    <div className="sr-only" aria-live="polite">
      {aiBusy || (cutFailure ? `This device couldn't remove the background. ${cutFailure.message}` : "")}
    </div>
  );

  // ── The desktop dialog ──────────────────────────────────────────────
  if (!phone) {
    return (
      <Dialog
        open={!!name} onClose={requestClose} title="Photo studio" wide
        // The X stays drawn while the studio is locked, so it looks locked.
        className={cn(busy && "[&>div:first-child>button]:opacity-40 [&>div:first-child>button]:pointer-events-none")}
      >
        <div ref={rootRef} onFocus={noteFocus} onKeyDown={onStudioKey}>
          {/* Wrapped, never scrolled sideways: a scrolling strip of buttons
              hid Redo and Compare past its edge with nothing to say they
              were there, and made the dialog 768 px wide on every phone. */}
          <div className="flex flex-wrap items-center gap-1 p-1.5 mb-2 rounded-[14px] bg-bg-sunken border border-line">
            {offerCut && (
              <Tool icon={Eraser} label="Remove BG" onClick={removeBg} disabled={busy}
                data-focus-for="cut" />
            )}
            {/* After a cut made on this device: the same cut on another
                colour, handed over transparent, or done again by Photoroom. */}
            {deviceCut && (
              <>
                {colourPicker(cn(
                  "inline-flex items-center gap-1.5 h-9 touch:h-12 px-3 rounded-[10px] text-13 font-semibold",
                  "text-ink-secondary hover:bg-card hover:text-ink cursor-pointer shrink-0"))}
                {canSaveFiles() && (
                  <Tool icon={Download} label="PNG" onClick={downloadPng} disabled={busy}
                    aria-label="Save the item on a transparent background as a PNG" />
                )}
                {bgRemoval?.available && (
                  <Tool icon={Cloud} label="Enhance" onClick={cloudCut} disabled={busy}
                    aria-label={canCloud ? "Remove the background again with Photoroom"
                      : "Turn on cloud background removal in Account settings"} />
                )}
              </>
            )}
            <Tool icon={Wand2} label="Auto levels" onClick={autoLevels} disabled={busy} />
            <span className="w-px self-stretch bg-line mx-1 shrink-0" aria-hidden />
            {/* The two brushes. Restore is the one that did not exist: with
                only a white brush, a cutout that ate part of the item was a
                dead end. */}
            <Tool icon={Brush} label="Restore item" active={tool === "brush" && brushMode === RESTORE}
              onClick={() => chooseBrush(RESTORE)} disabled={busy} />
            <Tool icon={Paintbrush} label="Erase BG" active={tool === "brush" && brushMode === ERASE}
              onClick={() => chooseBrush(ERASE)} disabled={busy} />
            <span className="w-px self-stretch bg-line mx-1 shrink-0" aria-hidden />
            <Tool icon={Crop} label="Crop" active={tool === "crop"} data-focus-for="crop"
              onClick={() => (tool === "crop" ? cancelCrop() : startCrop())} disabled={busy} />
            <Tool icon={RotateCw} label="Rotate" onClick={rotate} disabled={busy}
              aria-label="Rotate" title="Rotate 90° clockwise" />
            <span className="w-px self-stretch bg-line mx-1 shrink-0" aria-hidden />
            <Tool icon={Undo2} label="Undo" onClick={undo} disabled={!canUndo || busy || tool === "crop"} />
            <Tool icon={Redo2} label="Redo" onClick={redo} disabled={!canRedo || busy || tool === "crop"} />
            <Tool icon={Eye} label="Compare" active={comparing} disabled={busy}
              onClick={() => setComparing((c) => !c)} />
          </div>
          <p id={hintId} className="text-xs text-ink-secondary mb-3 px-0.5">
            {hint}
          </p>
          {failureNotice && <div className="mb-3" data-focus-home="cut">{failureNotice}</div>}
          {tool === "crop" && <div className="mb-3" data-focus-home="crop">{cropControls}</div>}
          {stageEl}
          <div className="mt-3 min-h-5 text-13" aria-hidden>
            {aiBusy && !cutting && <AIStatusInline message={aiBusy} />}
          </div>
          {liveRegion}
          <div className="flex flex-wrap items-center gap-3 mt-4">
            <label className="flex items-center gap-2.5 text-sm font-semibold text-ink">
              <Paintbrush size={16} className="text-ink-secondary" aria-hidden /> Brush
              <input
                type="range" min="8" max="120" value={brush}
                aria-valuetext={`${brush} pixels across`}
                onChange={(e) => changeBrush(parseInt(e.target.value, 10))}
                className="accent-(--brand-blue) w-36"
              />
            </label>
            <div className="flex flex-wrap items-center justify-end gap-2 w-full sm:w-auto sm:ml-auto">
              <Button variant="ghost" onClick={restoreOriginal} loading={restoring} disabled={busy}
                title="Put back the photo exactly as you uploaded it, before background removal and any edits">
                <History aria-hidden /> Restore original
              </Button>
              <Button variant="ghost" onClick={revert} loading={resetting} disabled={busy || !dirty}
                title="Discard every edit and reload the saved photo">
                <RotateCcw aria-hidden /> Revert
              </Button>
              <Button variant="secondary" onClick={() => requestClose({ type: "click" })} disabled={busy}>
                Cancel
              </Button>
              <Button variant="primary" onClick={save} loading={saving} disabled={busy}>
                Save
              </Button>
            </div>
          </div>
        </div>
      </Dialog>
    );
  }

  // ── A phone ─────────────────────────────────────────────────────────
  const wide = layout === "phone-wide";
  const actions = (
    <>
      <IconAction icon={Undo2} label="Undo" onClick={undo} disabled={!canUndo || busy || tool === "crop"} />
      <IconAction icon={Redo2} label="Redo" onClick={redo} disabled={!canRedo || busy || tool === "crop"} />
      {/* Something to compare: an edit made here, or a cut made before the
          studio opened, whose photo as shot lies under it. */}
      <IconAction icon={Eye} label="Compare with the photo before retouching" pressed={comparing}
        onClick={() => setComparing((c) => !c)} disabled={busy || !(dirty || restorable)} />
      <span className="flex-1" aria-hidden />
      <IconAction icon={ZoomOut} label="Zoom out" onClick={() => view.zoomBy(1 / 1.5)}
        disabled={view.zoom <= 1} />
      <IconAction icon={Maximize} label="Fit photo to screen" onClick={view.fitView}
        disabled={view.zoom <= 1} />
      <IconAction icon={ZoomIn} label="Zoom in" onClick={() => view.zoomBy(1.5)}
        disabled={view.zoom >= 8} />
    </>
  );

  const tabs = [
    offerCut && { id: "cut", icon: Scissors, label: "Cut out" },
    { id: "brush", icon: Brush, label: "Brush" },
    { id: "crop", icon: Crop, label: "Crop" },
    { id: "adjust", icon: SlidersHorizontal, label: "Adjust" },
    { id: "more", icon: Ellipsis, label: "More" },
  ].filter(Boolean);

  const rail = (
    <div role="group" aria-label="Tools"
      className={cn("flex gap-1 p-1 bg-card shrink-0", wide ? "flex-col w-20 border-l border-line overflow-y-auto"
        : "border-t border-line pb-[max(0.25rem,var(--safe-bottom))]")}>
      {tabs.map((t) => (
        <RailTab key={t.id} icon={t.icon} label={t.label} pressed={tray === t.id}
          data-focus-for={t.id} onClick={() => openTray(t.id)} disabled={busy}
          className={wide ? "flex-none min-h-12 py-1 gap-0.5" : undefined} />
      ))}
    </div>
  );

  const trayBody = tray === "cut" ? (
    <div className="flex flex-col gap-3">
      {failureNotice}
      {!cutFailure && (
        <div className="flex flex-wrap gap-2">
          <TrayButton primary icon={Eraser} onClick={removeBg} disabled={busy}>Remove background</TrayButton>
          {deviceCut && colourPicker(
            "min-h-12 px-4 inline-flex items-center gap-2 rounded-xl bg-bg-sunken text-15 font-semibold text-ink cursor-pointer")}
          {deviceCut && canSaveFiles() && (
            <TrayButton icon={Download} onClick={downloadPng} disabled={busy}>Save as PNG</TrayButton>
          )}
          {deviceCut && bgRemoval?.available && (
            <TrayButton icon={Cloud} onClick={cloudCut} disabled={busy}>Use Photoroom</TrayButton>
          )}
        </div>
      )}
      {!cutFailure && deviceCut && bgRemoval?.available && (
        <p className="text-14 text-ink-secondary">
          Use Photoroom sends the photo to Photoroom, our background-removal service. {costLine}
        </p>
      )}
    </div>
  ) : tray === "brush" ? (
    <div className="flex flex-col gap-3">
      <div role="group" aria-label="Brush"
        className={cn("grid gap-2", wide ? "grid-cols-1" : "grid-cols-2 bigtext:grid-cols-1")}>
        <TrayButton icon={Brush} pressed={tool === "brush" && brushMode === RESTORE}
          onClick={() => chooseBrush(RESTORE)} disabled={busy}>Restore item</TrayButton>
        <TrayButton icon={Paintbrush} pressed={tool === "brush" && brushMode === ERASE}
          onClick={() => chooseBrush(ERASE)} disabled={busy}>Erase background</TrayButton>
      </div>
      <label className="flex flex-col gap-1 text-15 font-semibold text-ink">
        <span className="flex items-center justify-between gap-2">
          Brush size <span className="text-14 font-normal text-ink-secondary">{brush} px</span>
        </span>
        <input type="range" min="8" max="120" value={brush}
          aria-valuetext={`${brush} pixels across`}
          onChange={(e) => changeBrush(parseInt(e.target.value, 10))}
          className="w-full h-12 accent-(--brand-blue) cursor-pointer" />
      </label>
      <p id={hintId} className="text-14 text-ink-secondary">{hint}</p>
    </div>
  ) : tray === "crop" ? (
    <div className="flex flex-col gap-3">
      {cropShapes("flex-auto px-3")}
      {cropTooSmallNote}
      <div className={cn("grid gap-2", wide ? "grid-cols-1" : "grid-cols-2")}>
        <TrayButton onClick={cancelCrop} disabled={busy} className="px-2">Cancel crop</TrayButton>
        <TrayButton primary icon={Crop} onClick={applyCrop} className="px-2"
          disabled={busy || !crop || cropTooSmall(crop)}>
          Apply crop
        </TrayButton>
      </div>
      <p id={hintId} className="text-14 text-ink-secondary">
        {cropHint} <span className="sr-only">{cropKeys}</span>
      </p>
    </div>
  ) : tray === "adjust" ? (
    <div className="flex flex-wrap gap-2">
      <TrayButton icon={RotateCw} onClick={rotate} disabled={busy}>Rotate 90°</TrayButton>
      <TrayButton icon={Wand2} onClick={autoLevels} disabled={busy}>Auto levels</TrayButton>
    </div>
  ) : tray === "more" ? (
    <div className="flex flex-col gap-2">
      <TrayButton icon={History} onClick={restoreOriginal} disabled={busy} className="justify-start"
        aria-describedby={`${hintId}-original`}>
        Restore original
      </TrayButton>
      <TrayButton icon={RotateCcw} onClick={revert} disabled={busy || !dirty} className="justify-start"
        aria-describedby={`${hintId}-reset`}>
        Reset edits
      </TrayButton>
      <p id={`${hintId}-original`} className="text-14 text-ink-secondary mt-1">
        Restore original puts back the photo exactly as you uploaded it, before background removal
        and any edits.
      </p>
      <p id={`${hintId}-reset`} className="text-14 text-ink-secondary">
        Reset edits undoes everything since you opened this photo.
      </p>
    </div>
  ) : null;

  // Crop takes the rail's place while the box is set up: Cancel crop and
  // Apply crop are the way on, and the photo keeps the room the rail took.
  const cropping = tray === "crop";
  const trayEl = trayBody && (
    <div data-studio-tray data-focus-home={tray}
      className={cn("bg-card overflow-y-auto overscroll-contain p-3",
        wide ? "w-64 shrink-0 border-l border-line"
          : "shrink-0 max-h-[45%] bigtext:max-h-[60%] border-t border-line",
        cropping && !wide && "pb-[max(0.75rem,var(--safe-bottom))]")}>
      {trayBody}
    </div>
  );

  return (
    <Dialog
      open={!!name} onClose={requestClose} title="Photo studio" wide fullOnMobile
      className={cn(PHONE_PANEL, wide && WIDE_PANEL)}
    >
      <div ref={rootRef} onFocus={noteFocus} className="flex flex-col h-full min-h-0"
        onKeyDown={onStudioKey}>
        {/* Cancel and Save in a bar of their own, so no amount of tools,
            photo or text size can push them off the screen. The dialog's own
            header (its title, for screen readers, and its X) is out of sight
            here: Cancel is the way out. */}
        <div data-studio-bar className={cn(
          "flex items-center gap-1 px-2 shrink-0 border-b border-line bg-card",
          wide ? "min-h-12" : "min-h-14 pt-safe-top",
        )}>
          <Button variant="ghost" onClick={() => requestClose({ type: "click" })} disabled={busy}
            data-studio="cancel">
            Cancel
          </Button>
          {wide ? (
            <div className="flex-1 min-w-0 flex items-center">{actions}</div>
          ) : (
            <p aria-hidden className="flex-1 min-w-0 truncate text-center text-15 font-semibold text-ink">
              Photo studio
            </p>
          )}
          <Button variant="primary" onClick={save} loading={saving} disabled={busy} data-studio="save">
            Save
          </Button>
        </div>
        {!wide && (
          <div data-studio-actions className="flex items-center px-1 shrink-0 border-b border-line bg-card">
            {actions}
          </div>
        )}
        <div className={cn("flex-1 min-h-0 flex", wide ? "flex-row" : "flex-col")}>
          {stageEl}
          {trayEl}
          {!cropping && rail}
        </div>
        {liveRegion}
      </div>
    </Dialog>
  );
}
