import { CheckCircle2, Loader2, RefreshCw, Store } from "lucide-react";
import { useApp } from "@/store";
import { storeMirrorView } from "@/lib/storeMirror";
import { cn } from "@/lib/utils";

// One line of truth about the mirror: syncing / synced / not connected. Lives
// under the greeting so "is this my real store?" is answered before anything
// else.
//
// Every state that asks something of the seller is a real control, at least
// 44px tall (48 under a finger): the eBay prompt was a 13px line of text in a
// warning colour that read at 2.26:1, and "retry from Listings" sent the
// seller to a screen that no longer has that name to find a button that was
// one tap away here. The partial-mirror explanation was a `title` tooltip,
// which nothing with a touch screen can open; it is on the line now.
const LINE = "inline-flex items-center gap-1.5 text-14 font-medium";
const BUTTON = cn(LINE, "min-h-11 touch:min-h-12 -my-1 font-semibold text-blue-ink",
  "cursor-pointer hover:underline underline-offset-2 text-left");

export function MirrorStatus({ className }) {
  const { user, ebay, storeSync, openSettings, syncStore } = useApp();
  const mirror = storeMirrorView({
    user, connected: ebay.connected, ...storeSync,
  });
  if (mirror.kind === "hidden") return null;
  if (mirror.kind === "not-connected") {
    return (
      <div className={className}>
        <button type="button" onClick={() => openSettings("ebay-account")} className={BUTTON}>
          <Store size={16} className="shrink-0" aria-hidden />
          Connect eBay to see your store here
        </button>
      </div>
    );
  }
  if (mirror.kind === "syncing") {
    // A store of any size takes minutes (one eBay call per listing), so the
    // line carries the count the background job reports — a bare spinner with
    // no end in sight reads as broken. One count, because it is one pass:
    // each listing is fetched and written down as a single unit.
    const p = storeSync.progress;
    const detail = p && p.total
      ? ` ${Math.min(p.done, p.total)} of ${p.total} listings`
      : "";
    return (
      <div className={className}>
        <span className={cn(LINE, "text-ink-secondary")} role="status">
          <Loader2 size={16} className="animate-spin shrink-0" aria-hidden />
          {`Syncing your eBay store…${detail}`}
        </span>
      </div>
    );
  }
  if (mirror.kind === "error") {
    return (
      <div className={cn("flex flex-wrap items-center gap-x-3", className)}>
        <span className={cn(LINE, "text-ink-secondary")}>
          <RefreshCw size={16} className="shrink-0 text-warning-ink" aria-hidden />
          Store sync hit a snag.
        </span>
        {syncStore && (
          <button type="button" onClick={() => syncStore({ force: true })} className={BUTTON}>
            Try again
          </button>
        )}
      </div>
    );
  }
  // A partial pass is not a failure and must not read as one — the records
  // below are real, they are just not all of them and not all freshly
  // checked. Same icon in a quieter colour, and the certainty removed from
  // the line. See lib/storeMirror.
  return (
    <div className={className}>
      <p className={cn(LINE, "text-ink-secondary")}>
        <CheckCircle2 size={16}
          className={cn("shrink-0", mirror.kind === "partial" ? "text-ink-faint" : "text-success-ink")}
          aria-hidden />
        {mirror.text}
      </p>
      {mirror.kind === "partial" && (
        <p className="mt-0.5 text-13 text-ink-secondary">
          Big stores are re-checked a batch at a time, so some of this may not
          have been checked recently.
        </p>
      )}
    </div>
  );
}
