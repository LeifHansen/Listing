import { CheckCircle2, Loader2, MessageSquareText, X } from "lucide-react";
import { cn } from "@/lib/utils";

// "A bulk batch is processing" — the tap-to-return banner shown while a batch
// runs in the background. Two places need it and they differ only in where
// the tap goes: the app shell sends you to the Sell tab, the Sell screen
// itself (where the queue was replaced by the lists) swaps the queue back in.
// It lived as two copies that had to be kept in sync by hand.
//
// `done` is the finished batch. The banner used to key off "a batch exists"
// alone, so a batch that had already finished kept claiming to be processing —
// spinner and all — on every screen until the seller reopened the queue and
// exited it. A finished batch says so, drops the spinner, and can be dismissed
// on the spot.
// `awaiting` is the batch that has stopped to ask the seller what its items
// are (the guidance step). It matters more than the other two: a batch that
// is working will finish on its own, and one that is waiting will wait
// forever. A seller who walked off this screen has to be told the batch needs
// them, and told it in a way that reads as their turn rather than the
// machine's — hence the amber and the verb.
export function BulkBanner({ done = false, awaiting = false, onReview, onDismiss }) {
  return (
    // The padding is the row button's, not the banner's: the whole strip is
    // the tap target (it was the 21px line of text in the middle of it).
    <div data-banner="bulk" className={cn(
      "mb-4 w-full flex items-center gap-1 rounded-card border text-sm text-ink",
      done ? "bg-success-soft border-success/30"
        : awaiting ? "bg-warning-soft border-warning/40"
          : "bg-blue-soft border-blue/30",
    )}>
      <button
        type="button"
        onClick={onReview}
        className="flex-1 min-w-0 min-h-12 flex items-center gap-3 p-4 text-left cursor-pointer rounded-card"
      >
        {done
          ? <CheckCircle2 size={17} className="text-success-ink shrink-0" aria-hidden />
          : awaiting
            ? <MessageSquareText size={17} className="text-warning-ink shrink-0" aria-hidden />
            : <Loader2 size={17} className="text-blue-ink shrink-0 animate-spin" aria-hidden />}
        <span className="flex-1 min-w-0">
          {done ? (
            <>
              <strong className="font-semibold">Your bulk batch finished.</strong>
            </>
          ) : awaiting ? (
            <>
              <strong className="font-semibold">Your batch is waiting on you.</strong>
            </>
          ) : (
            <>
              <strong className="font-semibold">A bulk batch is processing.</strong>
            </>
          )}
        </span>
        <span className={cn("font-semibold shrink-0",
          done ? "text-success-ink" : awaiting ? "text-warning-ink" : "text-blue-ink")}>
          {awaiting ? "Finish →" : "Review →"}
        </span>
      </button>
      {done && onDismiss && (
        // Drawn small so the sentence keeps the row; `hit-48` takes a
        // finger's 48px around it on a touch screen (it was a 28px target).
        // The grown area reaches 10px to its left, into the 16px of padding
        // that ends the row's own button: none of that button's words.
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          title="Dismiss"
          className="hit-48 shrink-0 grid place-items-center size-7 mr-3 rounded-full text-ink-secondary
                     hover:text-ink hover:bg-black/5 cursor-pointer transition-colors"
        >
          <X size={15} aria-hidden />
        </button>
      )}
    </div>
  );
}
