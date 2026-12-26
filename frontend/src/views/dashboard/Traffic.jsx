import { BarChart3, Eye, Heart } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { cn } from "@/lib/utils";

/* Traffic — real eBay numbers for the live listings (Sell Analytics
   views/impressions over 90 days — eBay's longest report — + watchers),
   with the top performer.

   Views/impressions need eBay's Sell Analytics permission: a seller who
   connected before the app asked for it keeps the original grant through
   every token refresh, so the report 401/403s. Say that plainly rather than
   printing a 0 the seller would read as "nobody looked".

   The two controls on the strip were 20px-tall text links — under even the
   24px floor for a target a mouse can manage — and are full-height buttons
   under a finger now, with a 16px label. */
const LINK = cn("inline-flex items-center gap-1 min-w-0 max-w-full min-h-6 touch:min-h-12 touch:text-15",
  "text-blue-ink font-semibold cursor-pointer hover:underline underline-offset-2 text-left");

export function trafficView({ live, metricsById, metricsStatus, ebayConnected, watcherTotal }) {
  const withMetrics = live.filter((i) => metricsById[i.id]);
  const trafficOk = metricsStatus.trafficOk;
  const needsReconnect = ebayConnected && live.length > 0 && metricsStatus.needsReconnect;
  if (!withMetrics.length && !needsReconnect) return null;
  const views = withMetrics.reduce((s, i) => s + (metricsById[i.id].views || 0), 0);
  const impressions = withMetrics.reduce((s, i) => s + (metricsById[i.id].impressions || 0), 0);
  const top = [...withMetrics].sort((a, b) =>
    (metricsById[b.id].views || 0) - (metricsById[a.id].views || 0))[0];
  const topViews = top ? (metricsById[top.id].views || 0) : 0;
  return {
    trafficOk, needsReconnect, views, impressions, top, topViews,
    watchers: withMetrics.length > 0 ? watcherTotal : null,
  };
}

export function Traffic({ view, openListing, openSettings, className }) {
  if (!view) return null;
  const { trafficOk, needsReconnect, views, impressions, top, topViews, watchers } = view;
  return (
    <Card className={cn("py-3.5 px-5 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-13 text-ink-secondary",
      className)}>
      <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
        <BarChart3 size={15} className="text-blue-ink" aria-hidden /> Traffic · 90 days
      </span>
      {trafficOk && (
        <span className="inline-flex items-center gap-1 tabular-nums">
          <Eye size={14} aria-hidden /> {views.toLocaleString()} views
        </span>
      )}
      {trafficOk && impressions > 0 && (
        <span className="tabular-nums">{impressions.toLocaleString()} search impressions</span>
      )}
      {watchers != null && (
        <span className="inline-flex items-center gap-1 tabular-nums">
          <Heart size={14} aria-hidden /> {watchers.toLocaleString()} watchers
        </span>
      )}
      {trafficOk && topViews > 0 && (
        <button type="button" onClick={() => openListing(top.id)} className={LINK}>
          <span className="truncate">
            Top: “{top.listing?.title || top.title || "Untitled"}”
          </span>
          <span className="shrink-0 tabular-nums">({topViews.toLocaleString()})</span>
        </button>
      )}
      {needsReconnect && (
        <button type="button" onClick={() => openSettings("ebay-account")} className={LINK}>
          Reconnect eBay to see them
        </button>
      )}
    </Card>
  );
}
