import { ArrowRight, Receipt } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card, SectionHeader } from "@/components/ui/Card";
import { timeAgo } from "@/lib/utils";

/* The last few sales, newest first, each saying in words what its amount is
   — "Sold for £45.00" when eBay reported what the buyer paid, "Listed at
   £45.00 — sale price not in yet" when only the asking price is known. The
   Sold total above is a sum; this is what it was made of, and the way to
   the rest of the archive. Drawn only when there is a dated sale to show. */
export function RecentSales({ sales, onViewAll, className }) {
  if (!sales.length) return null;
  return (
    <section className={className}>
      <SectionHeader
        icon={Receipt}
        title="Recent sales"
        className="mb-3"
        action={(
          <Button variant="ghost" size="sm" onClick={onViewAll} className="shrink-0 touch:text-15">
            View sales <ArrowRight aria-hidden />
          </Button>
        )}
      />
      <Card className="p-0 overflow-hidden">
        <ul className="divide-y divide-line">
          {sales.map((s) => (
            <li key={s.id} className="flex items-start gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-15 font-semibold text-ink truncate">{s.title}</span>
                <span className="block mt-0.5 text-14 text-ink-secondary">{s.words}</span>
              </span>
              <time dateTime={s.soldAt} className="shrink-0 mt-0.5 text-14 text-ink-secondary tabular-nums">
                {timeAgo(s.soldAt)}
              </time>
            </li>
          ))}
        </ul>
      </Card>
    </section>
  );
}
