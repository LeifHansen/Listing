import { CalendarClock, ExternalLink, Lock, Pencil, CircleStop, ListFilter } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/utils";
import { effectiveState, saleProgress, saleRange, saleWhen } from "@/lib/saleEvents";

const STATE_STYLE = {
  running: "bg-success-soft text-success-ink",
  scheduled: "bg-blue-soft text-blue-ink",
  draft: "bg-bg-sunken text-ink-secondary",
  paused: "bg-warning-soft text-warning-ink",
  ended: "bg-bg-sunken text-ink-secondary",
};
const STATE_LABEL = {
  running: "Running", scheduled: "Scheduled", draft: "Draft in Seller Hub",
  paused: "Paused", ended: "Ended",
};

/* One sale: how much off, when, how many listings, and where it was made.
 * A sale this app can't edit says so on the card, with the reason and a
 * way to Seller Hub, rather than offering buttons that would be refused.
 *
 * On a phone (audit MG-18, MG-14): every word at 12px or more before the
 * phone's step up, the name wraps to two lines instead of hiding the rest
 * in a tooltip a finger cannot raise (the desktop keeps its one line and
 * the hover), why a sale is managed in Seller Hub is written on the card,
 * and the actions are finger-sized, with the one that ends the sale set
 * apart from Edit at the far end of the row. */
export function SaleCard({ event, onViewListings, onEdit, onEnd, busy }) {
  const state = effectiveState(event);
  const live = state === "running";
  const progress = live ? saleProgress(event) : 0;
  const pct = event.percent_off;
  return (
    // An ended sale is set back by its grey tile, its Ended pill and no
    // shadow, not by fading the card: at 75% opacity its dates, counts and
    // pill fell under a readable contrast.
    <article className={cn(
      "rounded-card border border-line bg-card p-4 flex flex-col gap-3",
      state === "ended" ? "shadow-none" : "shadow-card",
    )}>
      <header className="flex items-start gap-3">
        <div className={cn(
          "shrink-0 grid place-items-center rounded-tile font-display font-bold tabular-nums",
          "size-14 text-19 leading-none",
          state === "ended" ? "bg-bg-sunken text-ink-secondary" : "bg-blue-soft text-blue-ink",
        )}>
          {pct != null ? `${Math.round(pct)}%` : "—"}
          <span className="text-12 font-semibold -mt-2">{pct != null ? "off" : "varies"}</span>
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold text-15 text-ink max-desk:line-clamp-2 max-desk:break-words desk:truncate"
            title={event.name}>
            {event.name || "Untitled sale"}
          </h3>
          <p className="text-13 text-ink-secondary flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={cn("rounded-full px-2 py-0.5 text-12 font-bold", STATE_STYLE[state])}>
              {STATE_LABEL[state]}
            </span>
            <span className="inline-flex items-center gap-1">
              <CalendarClock size={12} aria-hidden /> {saleRange(event)}
            </span>
            {state !== "ended" && <span>· {saleWhen(event)}</span>}
          </p>
        </div>
      </header>

      {live && (
        <div className="h-1.5 rounded-full bg-bg-sunken overflow-hidden" aria-hidden>
          <div className="h-full bg-success rounded-full" style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}

      <p className="text-13 text-ink-secondary flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-semibold text-ink tabular-nums">
          {event.count == null ? "Listings picked by rule"
            : `${event.count} listing${event.count === 1 ? "" : "s"}`}
        </span>
        <span>· {event.source === "app" ? "Made here" : "From Seller Hub"}</span>
      </p>
      {!event.editable && event.read_only_reason && state !== "ended" && (
        <p className="flex items-start gap-1.5 rounded-tile bg-bg-sunken px-3 py-2 text-13 text-ink-secondary">
          <Lock size={14} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            <span className="font-semibold text-ink">Managed in Seller Hub · {event.read_only_reason}.</span>{" "}
            This app keeps sales to one percentage off a list of listings; this one
            is set up another way, so it is shown here and changed in Seller Hub.
          </span>
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 touch:gap-3">
        {event.count > 0 && state !== "ended" && (
          <Button variant="soft" size="sm" onClick={() => onViewListings(event)}>
            <ListFilter aria-hidden /> View listings
          </Button>
        )}
        {event.editable && (
          <Button variant="ghost" size="sm" onClick={() => onEdit(event)} disabled={busy}>
            <Pencil aria-hidden /> Edit
          </Button>
        )}
        {event.editable && (
          <Button variant="ghost" size="sm" onClick={() => onEnd(event)} disabled={busy}
            className="text-error-ink hover:text-error-ink touch:ml-auto">
            <CircleStop aria-hidden /> {state === "running" ? "End sale" : "Cancel sale"}
          </Button>
        )}
        {!event.editable && state !== "ended" && event.seller_hub_url && (
          <a href={event.seller_hub_url} target="_blank" rel="noreferrer"
            className="inline-flex items-center gap-1.5 min-h-9 touch:min-h-12 px-3 -mx-1 rounded-button
              text-13 font-semibold text-blue-ink hover:underline hover:bg-bg-sunken">
            Open in Seller Hub <ExternalLink size={13} aria-hidden />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        )}
      </div>
    </article>
  );
}
