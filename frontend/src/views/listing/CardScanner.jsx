import { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight, Camera, Check, ImagePlus, Layers, RotateCcw, Square, Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isPhotoFile, PHOTO_ACCEPT } from "@/lib/api";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toaster";

/* The Card Scanner: an optional shortcut into the ordinary upload, for
   trading cards.

   It walks the seller through each card -- the front, the back, then an
   optional slab label or close-up -- inside a card-shaped framing guide, and
   hands the uploader the photos IN ORDER with the scanner's own account of
   them (lib/cards.scanUpload): which photo is which face of which card. That
   is the whole point of it. A pile of fronts and backs uploaded the usual
   way is sorted by the AI looking at the photos; scanned, it is paired by
   what the seller did, so a front never lands on the wrong card's back and
   two identical slabs are never mistaken for one.

   It is the same camera the uploader's "Take Photos" button opens -- a file
   input with `capture`, which the iOS and Android shells hand to the system
   camera with the permissions they already declare (MOBILE.md) -- so there
   is nothing new to grant. Where the browser can decode barcodes on the
   device (BarcodeDetector: Chrome and Android's webview), a slab's QR code
   or barcode is read here and sent as TEXT; the server only ever parses it
   for a certificate number and never follows a link in it. Where it cannot,
   the server reads the label itself.

   Nothing is required beyond a front: the back can be skipped (one photo
   still identifies a card, with a prompt for more), and the photos are
   advice-checked -- too small, too dark, maybe blurry -- never refused. */

const STEPS = {
  front: {
    name: "Front",
    take: "Take photo of the front",
    tip: "Lay the card flat on a plain surface in good light. Fit the whole card inside the frame — all four corners and edges.",
  },
  back: {
    name: "Back",
    take: "Take photo of the back",
    tip: "Turn the card over and fit the whole back inside the frame. The back tells printings apart and shows the condition.",
  },
  extra: {
    name: "Label or close-up",
    take: "Add a label or close-up photo",
    tip: "Optional. For a graded card, a sharp, straight-on photo of the label helps read the certification number. Otherwise a close-up of a corner, an autograph or a serial number.",
  },
};

const HINTS = {
  small: "This photo is small — move closer so the card fills the frame.",
  dark: "This photo looks dark — find more light and retake it.",
  blur: "This photo may be blurry — hold steady and retake it if the text isn't sharp.",
};

/* What the device can tell about a photo before it is sent: a decoded
   barcode or QR code, and advice. Best-effort throughout -- a browser
   without createImageBitmap, a canvas or BarcodeDetector simply gets none of
   it, and the server reads the photo regardless. */
export async function inspectPhoto(file) {
  const out = { codes: [], hints: [] };
  if (typeof createImageBitmap !== "function") return out;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return out;
  }
  try {
    if (Math.min(bitmap.width, bitmap.height) < 900) out.hints.push("small");
    const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(3, Math.round(bitmap.width * scale));
    const h = Math.max(3, Math.round(bitmap.height * scale));
    const canvas = typeof OffscreenCanvas === "function"
      ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement("canvas"), { width: w, height: h });
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      const lum = new Float32Array(w * h);
      let sum = 0;
      for (let i = 0, p = 0; i < lum.length; i += 1, p += 4) {
        lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        sum += lum[i];
      }
      if (sum / lum.length < 55) out.hints.push("dark");
      // Sharpness: the variance of a Laplacian over the small copy. Low
      // means few hard edges -- a soft photo, or a blank one. Advice only.
      let s = 0;
      let s2 = 0;
      let n = 0;
      for (let y = 1; y < h - 1; y += 1) {
        for (let x = 1; x < w - 1; x += 1) {
          const c = y * w + x;
          const v = 4 * lum[c] - lum[c - 1] - lum[c + 1] - lum[c - w] - lum[c + w];
          s += v; s2 += v * v; n += 1;
        }
      }
      if (n && s2 / n - (s / n) ** 2 < 25) out.hints.push("blur");
    }
  } catch { /* advice is optional */ }
  try {
    if (typeof window !== "undefined" && "BarcodeDetector" in window) {
      const found = await new window.BarcodeDetector().detect(bitmap);
      out.codes = [...new Set((found || []).map((f) => String(f.rawValue || "").trim())
        .filter(Boolean))].slice(0, 4);
    }
  } catch { /* the server reads the label itself */ }
  bitmap.close?.();
  return out;
}

let nextId = 0;

// The most photos the server reads for one card (service.parse_scan).
const PER_CARD = 6;

/** @param open       whether the scanner is up
 *  @param onClose    leave without identifying anything
 *  @param onDone     ({ cards }) -- cards: [{ shots: [{ role, file, codes }] }],
 *                    in the order they were scanned
 *  @param maxPhotos  the most photos one upload takes (a batch's cap) */
export function CardScanner({ open, onClose, onDone, maxPhotos = 250 }) {
  const { toast, confirm } = useToast();
  const cameraRef = useRef(null);
  const libraryRef = useRef(null);
  const [many, setMany] = useState(false);
  const [cards, setCards] = useState([]);       // finished cards
  const [shots, setShots] = useState([]);       // the card being scanned
  const [skippedBack, setSkippedBack] = useState(false);
  const [announce, setAnnounce] = useState("");

  // Every preview is an object URL, and every one the scanner made is its
  // own: they all go when it closes, whichever way (the upload works from
  // the files). Revoked out here rather than inside a state updater, which
  // React may run twice -- see UploadPhase.addFiles.
  const made = useRef(new Set());
  const preview = (file) => {
    const url = URL.createObjectURL(file);
    made.current.add(url);
    return url;
  };
  const revokeAll = () => {
    made.current.forEach((url) => URL.revokeObjectURL(url));
    made.current.clear();
  };
  useEffect(() => {
    const urls = made.current;
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  const has = (role) => shots.some((s) => s.role === role);
  const step = !has("front") ? "front" : !has("back") && !skippedBack ? "back" : "extra";
  const cardNo = cards.length + 1;
  const total = cards.length + (shots.length ? 1 : 0);

  const reset = () => {
    revokeAll();
    setCards([]); setShots([]); setSkippedBack(false); setAnnounce("");
  };

  const close = async () => {
    if (total > 0 && !(await confirm({
      title: "Leave the scanner?",
      message: `The ${total === 1 ? "card" : `${total} cards`} you've scanned will be discarded.`,
      confirmLabel: "Discard", danger: true,
    }))) return;
    reset();
    onClose();
  };

  const capture = (from) => (from === "library" ? libraryRef : cameraRef).current?.click();

  const take = async (fileList) => {
    const file = Array.from(fileList || [])[0];
    if (!file) return;
    if (!isPhotoFile(file)) {
      toast(`${file.name || "That file"} isn't a photo we can use — pick a JPEG, PNG, HEIC or WebP image.`,
        { kind: "warning" });
      return;
    }
    // Which face this is, is the step the scanner is on when the photo
    // arrives -- not a button remembered from earlier, which a picker that
    // fires twice, or a photo that arrives some other way, would
    // misattribute (a second photo replacing the front).
    const role = step;
    const shot = { id: ++nextId, role, file, url: preview(file), codes: [], hints: [] };
    // A front or back taken again replaces the first one; extras add up.
    setShots((cur) => [...cur.filter((s) => role === "extra" || s.role !== role), shot]);
    setAnnounce(role === "front" ? `Card ${cardNo}: front added. Now the back.`
      : role === "back" ? `Card ${cardNo}: back added.`
        : `Card ${cardNo}: extra photo added.`);
    const seen = await inspectPhoto(file);
    if (seen.codes.length || seen.hints.length) {
      setShots((cur) => cur.map((s) => (s.id === shot.id ? { ...s, ...seen } : s)));
    }
  };

  const removeShot = (id) => setShots((cur) => cur.filter((s) => s.id !== id));

  const swapFaces = () => setShots((cur) => cur.map((s) => (
    s.role === "front" ? { ...s, role: "back" } : s.role === "back" ? { ...s, role: "front" } : s)));

  const nextCard = () => {
    if (!has("front")) return;
    setCards((cur) => [...cur, { id: ++nextId, shots }]);
    setShots([]);
    setSkippedBack(false);
    setAnnounce(`Card ${cardNo} saved. Card ${cardNo + 1}: take a photo of the front.`);
  };

  const removeCard = (id) => setCards((cur) => cur.filter((c) => c.id !== id));

  const finish = () => {
    const all = [...cards, ...(has("front") ? [{ shots }] : [])];
    if (!all.length) return;
    onDone({ cards: all.map((c) => ({ shots: c.shots.map(({ role, file, codes }) => ({ role, file, codes })) })) });
    reset();
  };

  const s = STEPS[step];
  const shown = shots.find((x) => x.role === step && step !== "extra");
  // Advice per photo, named by which photo it is about.
  const hints = shots.flatMap((x) => (x.hints || [])
    .map((h) => ({ key: `${x.id}-${h}`, text: `${STEPS[x.role]?.name || "Photo"}: ${HINTS[h]}` })));
  const readyCount = cards.length + (has("front") ? 1 : 0);
  // The ceilings, said before they bite: a batch's photo cap, and the six
  // photos the server reads for one card.
  const photoCount = cards.reduce((n, c) => n + c.shots.length, 0) + shots.length;
  const full = photoCount >= maxPhotos;
  const cardFull = step === "extra" && shots.length >= PER_CARD;
  const canTake = !full && !cardFull;

  return (
    <Dialog open={open} onClose={close} title="Scan cards" wide>
      <input ref={cameraRef} type="file" accept={PHOTO_ACCEPT} capture="environment" hidden
        data-testid="scanner-camera"
        onChange={(e) => { take(e.target.files); e.target.value = ""; }} />
      <input ref={libraryRef} type="file" accept={PHOTO_ACCEPT} hidden
        data-testid="scanner-library"
        onChange={(e) => { take(e.target.files); e.target.value = ""; }} />
      <p className="sr-only" role="status" aria-live="polite">{announce}</p>

      <div className="flex flex-col gap-5">
        {/* One card or a stack. Big, plain buttons rather than a small
            toggle: this is used one-handed with a card in the other hand. */}
        <div role="group" aria-label="How many cards" className="grid grid-cols-2 gap-2">
          {[[false, "One card", Square], [true, "A stack of cards", Layers]].map(([value, label, Icon]) => (
            <button key={label} type="button" aria-pressed={many === value}
              onClick={() => setMany(value)}
              className={cn("h-12 rounded-button border text-[15px] font-semibold cursor-pointer",
                "inline-flex items-center justify-center gap-2 transition-colors duration-150",
                many === value ? "border-blue bg-blue-soft text-blue" : "border-line text-ink-secondary hover:text-ink")}>
              <Icon size={18} aria-hidden /> {label}
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-1">
          <h3 className="text-[18px] font-bold text-ink">
            {many ? `Card ${cardNo} — ${s.name}` : s.name}
          </h3>
          <p className="text-[15px] text-ink-secondary">{s.tip}</p>
        </div>

        {/* The framing guide: a card's proportions (63 × 88 mm), corner
            marks, and the photo inside it once there is one. */}
        <div className="mx-auto w-full max-w-[16rem]">
          <div className="relative aspect-[63/88] rounded-[14px] border-2 border-dashed border-blue/60 bg-bg-sunken overflow-hidden"
            data-testid="scanner-frame">
            {shown ? (
              <img src={shown.url} alt={`${s.name} of card ${cardNo}`} className="absolute inset-0 size-full object-contain" />
            ) : (
              <div className="absolute inset-0 grid place-items-center p-4 text-center text-[14px] text-ink-secondary">
                Whole card inside the frame
              </div>
            )}
            {["top-1.5 left-1.5 border-t-4 border-l-4", "top-1.5 right-1.5 border-t-4 border-r-4",
              "bottom-1.5 left-1.5 border-b-4 border-l-4", "bottom-1.5 right-1.5 border-b-4 border-r-4"]
              .map((pos) => (
                <span key={pos} aria-hidden className={cn("absolute size-6 border-blue rounded-[4px]", pos)} />
              ))}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-2">
          <Button size="lg" variant={step === "extra" ? "secondary" : "primary"} className="sm:flex-1"
            disabled={!canTake} onClick={() => capture("camera")}>
            <Camera aria-hidden /> {s.take}
          </Button>
          <Button size="lg" variant="secondary" className="sm:flex-1" disabled={!canTake}
            onClick={() => capture("library")}>
            <ImagePlus aria-hidden /> Choose a photo
          </Button>
        </div>
        {full && (
          <p className="text-[14px] text-ink-secondary">
            That&apos;s as many photos as one batch takes ({maxPhotos}). Identify these,
            then scan the rest as a second batch.
          </p>
        )}
        {!full && cardFull && (
          <p className="text-[14px] text-ink-secondary">
            {PER_CARD} photos is the most one card takes.
          </p>
        )}
        {step === "back" && (
          <Button size="lg" variant="ghost" onClick={() => { setSkippedBack(true); setAnnounce(`Card ${cardNo}: back skipped.`); }}>
            Skip the back
          </Button>
        )}
        {step === "extra" && skippedBack && !has("back") && (
          <p className="text-[14px] text-ink-secondary">
            No back photo — the card can still be identified, but a back helps tell printings
            apart and judge the condition.{" "}
            <button type="button" className="font-semibold text-blue hover:underline cursor-pointer"
              onClick={() => setSkippedBack(false)}>Add the back</button>
          </p>
        )}

        {hints.length > 0 && (
          <ul className="flex flex-col gap-1 text-[14px] text-warning" aria-label="Photo tips">
            {hints.map((h) => <li key={h.key}>{h.text}</li>)}
          </ul>
        )}

        {/* This card's photos so far, each removable, with a way to swap the
            faces if the back went in first. */}
        {shots.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="text-[14px] font-semibold text-ink">{many ? `Card ${cardNo}` : "This card"}</p>
            <ul className="flex flex-wrap gap-2">
              {shots.map((x) => (
                <li key={x.id} className="relative">
                  <img src={x.url} alt={`${STEPS[x.role]?.name || "Photo"} of card ${cardNo}`}
                    className="h-24 w-[4.3rem] object-cover rounded-[10px] border border-line" />
                  <span className="absolute bottom-1 left-1 rounded-full bg-card/90 px-1.5 text-[11px] font-bold text-ink">
                    {x.role === "front" ? "Front" : x.role === "back" ? "Back" : "Extra"}
                  </span>
                  {x.codes?.length > 0 && (
                    <span className="absolute top-1 left-1 rounded-full bg-green-soft px-1.5 text-[10px] font-bold text-green"
                      title="A code was read off this photo">Code</span>
                  )}
                  <button type="button" aria-label={`Remove the ${x.role === "extra" ? "extra" : x.role} photo`}
                    onClick={() => removeShot(x.id)}
                    className="absolute -top-2 -right-2 grid place-items-center size-8 rounded-full bg-card border border-line text-ink-faint hover:text-error cursor-pointer">
                    <Trash2 size={14} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
            {has("front") && has("back") && (
              <Button size="md" variant="ghost" className="self-start" onClick={swapFaces}>
                <ArrowLeftRight aria-hidden /> Swap front and back
              </Button>
            )}
          </div>
        )}

        {cards.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="text-[14px] font-semibold text-ink">
              {cards.length} card{cards.length === 1 ? "" : "s"} scanned
            </p>
            <ul className="flex flex-wrap gap-2">
              {cards.map((c, i) => (
                <li key={c.id} className="relative">
                  <img src={c.shots[0]?.url} alt={`Card ${i + 1}`}
                    className="h-20 w-14 object-cover rounded-[8px] border border-line" />
                  <span className="absolute bottom-1 left-1 rounded-full bg-card/90 px-1.5 text-[11px] font-bold text-ink">
                    {i + 1}
                  </span>
                  <button type="button" aria-label={`Remove card ${i + 1}`} onClick={() => removeCard(c.id)}
                    className="absolute -top-2 -right-2 grid place-items-center size-8 rounded-full bg-card border border-line text-ink-faint hover:text-error cursor-pointer">
                    <Trash2 size={14} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-2 border-t border-line pt-4">
          {many && (
            <Button size="lg" variant="secondary" className="sm:flex-1" disabled={!has("front")}
              onClick={nextCard}>
              <RotateCcw aria-hidden /> Next card
            </Button>
          )}
          <Button size="lg" variant="primary" className="sm:flex-1" disabled={!readyCount}
            onClick={finish}>
            <Check aria-hidden />
            {readyCount > 1 ? `Identify ${readyCount} cards` : "Identify card"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
