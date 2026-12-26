import { AlertCircle, CheckCircle2, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/Button";

/**
 * The answer beside a control that saves itself: Saving… / Saved /
 * Couldn’t save, with a Retry button that sends the seller's change again.
 *
 * The words sit in a live region so a screen reader hears what a sighted
 * seller sees; the Retry button sits outside it, so the announcement is the
 * sentence and not "Couldn't save … Retry, button". "Saved" is only ever
 * said after the server answered (useAutosave), and a request whose answer
 * never came back is not called a failure it may not have been: the seller
 * is told it may not have saved, and Retry sends the same value again,
 * which is safe either way.
 *
 * No onRetry means the control's own button is the retry (CardSave: the
 * "Save ZIP" button stays right beside this line).
 */
export function SaveStatus({ status, onRetry, className }) {
  const kind = status?.kind || "idle";
  const failed = kind === "error";
  return (
    <span className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)}>
      <span role="status" aria-live="polite" className="inline-flex items-center gap-1.5 text-13 min-h-5">
        {kind === "saving" && (
          <span className="inline-flex items-center gap-1.5 text-ink-secondary">
            <Loader2 size={14} className="animate-spin" aria-hidden /> Saving…
          </span>
        )}
        {kind === "saved" && (
          <span className="inline-flex items-center gap-1.5 text-success-ink font-semibold">
            <CheckCircle2 size={14} aria-hidden /> Saved
          </span>
        )}
        {failed && (
          <span className="inline-flex items-start gap-1.5 text-error-ink">
            <AlertCircle size={14} className="shrink-0 mt-0.5" aria-hidden />
            <span className="break-words min-w-0">
              {status.unknown
                ? "The connection dropped, so this may not have saved."
                : `Couldn’t save${status.message ? ` — ${status.message}` : "."}`}
            </span>
          </span>
        )}
      </span>
      {failed && onRetry && (
        <Button variant="secondary" size="sm" onClick={onRetry}>Retry</Button>
      )}
    </span>
  );
}
