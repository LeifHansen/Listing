import { Button } from "@/components/ui/Button";
import { StateIllustration } from "@/components/ui/illustrations";
import { runOutcome } from "@/lib/bulkReport";
import { cn } from "@/lib/utils";

/* What a bulk run came to, said where the selection bar was once the run is
 * over and the ticks are gone.
 *
 * `report` is the run's {changed, skipped, failed, results}; `did(n,
 * report)` words the changed ones as the toast does ("Lowered 5 prices by
 * 10%"); `onRetry(ids)`, when given, runs the action again over the failed
 * ones; `onDismiss` puts the card away.
 *
 * The celebration (the state kit's success-bulk-complete) is drawn only for
 * a run that changed every listing it was asked about -- runOutcome's
 * "complete". Anything less says how many went through, then each one that
 * did not and why, every one rather than the toast's three, and offers the
 * failed ones another try. A skipped listing is listed with its reason but
 * not retried: the server said there was nothing to do there. */
export function BulkRunResult({ report, did, onRetry, onDismiss, className }) {
  const outcome = runOutcome(report);
  const results = report?.results || {};
  const failedRows = results.failed || [];
  const skippedRows = results.skipped || [];
  const complete = outcome.kind === "complete";
  const n = outcome.failedIds.length;

  let headline;
  let sub = null;
  if (complete) {
    headline = did(outcome.changed, report);
    sub = outcome.changed === 1 ? "It went through." : `All ${outcome.changed} went through.`;
  } else if (outcome.changed) {
    headline = did(outcome.changed, report);
    sub = `${outcome.changed} of ${outcome.total} went through.`;
  } else if (outcome.failed) {
    headline = outcome.failed === 1 ? "It didn't go through" : `None of the ${outcome.total} went through`;
  } else {
    headline = "Nothing needed changing";
  }

  return (
    <section data-bulk-result={outcome.kind} role="status" aria-live="polite"
      className={cn(
        "flex items-start gap-3 rounded-card border bg-card px-4 py-3 shadow-card",
        complete ? "border-success-ink/40" : outcome.failed ? "border-warning-ink/50" : "border-line",
        className,
      )}>
      {complete && (
        <StateIllustration name="success-bulk-complete" className="w-20 shrink-0 touch:w-16" />
      )}
      <div className="flex-1 min-w-0">
        <p className="text-15 font-semibold text-ink">{headline}</p>
        {sub && <p className="text-13 text-ink-secondary">{sub}</p>}
        {failedRows.length > 0 && (
          <RowList heading={failedRows.length === 1 ? "Didn't go through" : `${failedRows.length} didn't go through`}
            rows={failedRows} tone="text-error-ink" />
        )}
        {skippedRows.length > 0 && (
          <RowList heading={skippedRows.length === 1 ? "Left alone" : `${skippedRows.length} left alone`}
            rows={skippedRows} tone="text-ink-secondary" />
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {onRetry && n > 0 && (
            <Button variant="primary" size="sm" onClick={() => onRetry(outcome.failedIds)}>
              {n === 1 ? "Retry the failed one" : `Retry the ${n} failed`}
            </Button>
          )}
          {onDismiss && (
            <Button variant={onRetry && n > 0 ? "ghost" : "secondary"} size="sm" onClick={onDismiss}>
              {complete ? "Done" : "Dismiss"}
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}

function RowList({ heading, rows, tone }) {
  return (
    <div className="mt-2">
      <p className={cn("text-13 font-semibold", tone)}>{heading}</p>
      <ul className="mt-1 flex flex-col gap-1">
        {rows.map((r, i) => (
          <li key={r.listing_id ?? i} className="text-13 text-ink-secondary break-words">
            <span className="font-semibold text-ink">{r.title || "A listing"}</span>
            {r.message ? `: ${r.message}` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}
