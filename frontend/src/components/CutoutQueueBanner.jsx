import { useSyncExternalStore } from "react";
import { Loader2, Scissors, X } from "lucide-react";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { StateIllustration } from "@/components/ui/illustrations";

const NOTHING = () => () => {};
const IDLE = { running: false, total: 0, done: 0, failed: 0, finished: false,
               notStarted: 0, kept: [], firstCut: null, stopped: false, message: "" };

const photos = (n) => (n === 1 ? "1 photo" : `${n} photos`);

// The reasons are written to stand alone ("No item was found in this photo —
// it was kept as shot."); in a line that already says "kept as shot" the
// tail is said twice.
const bare = (reason) => String(reason || "")
  .replace(/\s*—\s*(it|the photo) was kept as shot\.?$/i, "").replace(/\.$/, "");

/** What a finished run says: a headline, and a line per thing that did not
 *  go to plan. "Done" is never said about a photo that was not cut. */
export function cutoutSummary(state) {
  const cut = state.done || 0;
  const kept = state.kept || [];
  const left = state.notStarted || 0;
  let headline;
  if (cut) headline = `Background${cut === 1 ? "" : "s"} removed from ${photos(cut)}.`;
  else if (state.stopped) headline = "Stopped before any background was removed.";
  else headline = "No backgrounds were removed.";
  const lines = [];
  if (kept.length) {
    const reasons = [...new Set(kept.map((k) => bare(k.reason)).filter(Boolean))];
    lines.push(`${photos(kept.length)} kept as shot${reasons.length
      ? `: ${reasons.slice(0, 2).join("; ")}${reasons.length > 2 ? "; and more" : ""}` : ""}.`);
  }
  if (left && state.stopped) {
    lines.push(`Stopped with ${photos(left)} not started. They stay as shot and wait for next time.`);
  } else if (left) {
    lines.push(`${state.message ? `${state.message} ` : ""}${photos(left)} will wait until it can.`);
  }
  return { headline, lines };
}

// "Taking backgrounds off on this device" -- the device queue
// (lib/bgRemoval/queue), shown above the page while it runs and, once it
// has ended, until the seller dismisses what it did.
//
// While it runs: how far it has got, and Stop. The photos it has not
// reached are safe as shot, so the seller can keep working, stop it, or
// close the app: what is left waits for next time.
//
// When it ends: how many photos it cut, which it kept as shot and why, and
// how many it never started. A cutout is judged by eye and nowhere else, so
// this is what sends the seller to look (Review opens the listing, where
// the cut photos carry a mark); the banner used to vanish the moment the run
// was over, with its failures counted and never shown.
export function CutoutQueueBanner() {
  const { cutoutQueue, openListing } = useApp();
  const state = useSyncExternalStore(
    cutoutQueue?.subscribe || NOTHING,
    () => cutoutQueue?.getState?.() || IDLE,
    () => IDLE,
  );
  if (!cutoutQueue) return null;

  if (state.running && state.total) {
    const at = Math.min(state.done + state.failed + 1, state.total);
    const pct = Math.round(((state.done + state.failed) / state.total) * 100);
    return (
      <div
        className="mb-4 w-full flex items-center gap-3 rounded-card border p-3 sm:p-4 bg-blue-soft border-blue/30"
        role="status" data-testid="cutout-queue-banner"
      >
        <StateIllustration name="processing-background-removal" className="w-12 max-[22rem]:hidden" />
        <div className="flex-1 min-w-0">
          <p className="flex items-center gap-2 text-14 font-semibold text-ink">
            <Loader2 size={16} className="text-blue-ink shrink-0 animate-spin" aria-hidden />
            Removing backgrounds — {at} of {state.total}
          </p>
          <div className="mt-2 h-1.5 rounded-full bg-card overflow-hidden" aria-hidden>
            <div className="h-full rounded-full bg-blue transition-[width] duration-500" style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-1.5 text-13 text-ink-secondary">
            On this device. Photos not reached yet stay as shot.
          </p>
        </div>
        <Button
          size="sm" variant="secondary" className="shrink-0"
          onClick={() => cutoutQueue.stop()}
          aria-label="Stop removing backgrounds on this device"
        >
          <X aria-hidden /> Stop
        </Button>
      </div>
    );
  }

  if (!state.finished || !(state.done || state.failed || state.notStarted)) return null;
  const { headline, lines } = cutoutSummary(state);
  const review = state.firstCut;
  return (
    <div
      className="mb-4 w-full flex flex-wrap items-start gap-3 rounded-card border p-3 sm:p-4 bg-card border-line-strong"
      role="status" data-testid="cutout-queue-banner"
    >
      <Scissors size={18} className="mt-0.5 shrink-0 text-ink-secondary" aria-hidden />
      <div className="flex-1 min-w-[12rem]">
        <p className="text-14 font-semibold text-ink">{headline}</p>
        {lines.map((line) => (
          <p key={line} className="mt-0.5 text-13 text-ink-secondary">{line}</p>
        ))}
        {review && (
          <p className="mt-0.5 text-13 text-ink-secondary">
            Check them before you publish: a cutout can take part of the item with it.
          </p>
        )}
      </div>
      <div className="flex items-center gap-3 shrink-0 ml-auto">
        {review && openListing && (
          <Button
            size="sm" variant="soft"
            onClick={() => { cutoutQueue.dismiss(); openListing(review.session_id); }}
          >
            Review
          </Button>
        )}
        <Button
          size="iconSm" variant="ghost" aria-label="Dismiss"
          onClick={() => cutoutQueue.dismiss()}
        >
          <X size={18} aria-hidden />
        </Button>
      </div>
    </div>
  );
}
