import {
  BadgeDollarSign, BellRing, CheckCircle2, ChevronRight, FileText, MessageSquare,
  ShoppingBag,
} from "lucide-react";
import { Card, SectionHeader } from "@/components/ui/Card";
import { blockerLabels } from "@/views/listing/blockers";
import { missingDetails } from "@/lib/dashboardNext";
import { cn } from "@/lib/utils";

/* What is waiting on the seller, below the one thing to do first: the drafts
   eBay would refuse as they stand, then the buyers — an offer or a bid on a
   live listing, an unread message when buyer messages are switched on — and
   the finds saved from Shop Mode. Only what is there: a row with nothing
   behind it is not drawn, and with no rows the section is not drawn.

   Every row is one button the width of the card, at least 56px tall, that
   goes where the thing can be dealt with. */

const TONE = {
  draft: "bg-yellow-soft text-warning-ink",
  ready: "bg-green-soft text-success-ink",
  buyer: "bg-green-soft text-success-ink",
  message: "bg-blue-soft text-blue-ink",
  find: "bg-red-soft text-error-ink",
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The rows, in order. Pure, so the order and the wording are testable
 * without the store.
 *
 * `next` is the primary action (lib/dashboardNext): a draft it already names,
 * and the "all drafts" row when it already IS that, are left out rather than
 * offered twice.
 */
export function needsYouRows({
  next = null, needing = [], ready = [], waiting = [], offers = 0, bidListings = 0,
  unread = 0, finds = 0, limit = 3,
}) {
  const rows = [];
  const named = next?.go?.to === "listing" ? next.go.id : null;
  const drafts = needing.filter((d) => d.id !== named);
  for (const d of drafts.slice(0, limit)) {
    rows.push({
      key: `draft-${d.id}`, tone: "draft", icon: FileText,
      title: (d.listing?.title || d.title || "").trim() || "Untitled draft",
      sub: `Missing: ${blockerLabels(missingDetails(d))}`,
      go: { to: "listing", id: d.id },
    });
  }
  if (drafts.length > limit && next?.kind !== "drafts") {
    rows.push({
      key: "drafts-all", tone: "draft", icon: FileText,
      title: `All ${plural(needing.length, "draft")} that need a detail`,
      go: { to: "drafts" },
    });
  }
  const readyLeft = ready.filter((d) => d.id !== named);
  if (readyLeft.length && !(next?.kind === "drafts" && !needing.length)) {
    rows.push({
      key: "drafts-ready", tone: "ready", icon: CheckCircle2,
      title: `${plural(readyLeft.length, "draft")} ready to list`,
      sub: "Nothing missing. Check them over and publish.",
      go: { to: "drafts" },
    });
  }
  if (waiting.length) {
    const parts = [];
    if (offers) parts.push(`${plural(offers, "offer")} to answer`);
    if (bidListings) parts.push(`bids on ${plural(bidListings, "auction")}`);
    rows.push({
      key: "buyers", tone: "buyer", icon: BadgeDollarSign,
      title: `Buyers waiting on ${plural(waiting.length, "listing")}`,
      sub: parts.join(" · "),
      go: { to: "active" },
    });
  }
  if (unread > 0) {
    rows.push({
      key: "messages", tone: "message", icon: MessageSquare,
      title: `${plural(unread, "unread message")}`,
      sub: "From buyers on eBay",
      go: { to: "messages" },
    });
  }
  if (finds > 0) {
    rows.push({
      key: "finds", tone: "find", icon: ShoppingBag,
      title: `${plural(finds, "find")} to list`,
      sub: "Saved from Shop Mode",
      go: { to: "finds" },
    });
  }
  return rows;
}

export function NeedsYou({ rows, onGo, className }) {
  if (!rows.length) return null;
  return (
    <section className={className}>
      <SectionHeader icon={BellRing} title="Needs you" className="mb-3" />
      <Card className="p-0 divide-y divide-line overflow-hidden">
        {rows.map((row) => (
          <button
            key={row.key}
            type="button"
            onClick={() => onGo(row.go)}
            className={cn(
              "w-full min-h-14 flex items-center gap-3.5 px-4 py-3 text-left cursor-pointer",
              "hover:bg-bg-sunken/60 transition-colors",
            )}
          >
            <span className={cn("grid place-items-center size-10 rounded-[13px] shrink-0",
              TONE[row.tone])}>
              <row.icon size={19} strokeWidth={2} aria-hidden />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-15 font-semibold text-ink line-clamp-2 break-words">{row.title}</span>
              {row.sub && (
                <span className="block mt-0.5 text-14 text-ink-secondary">{row.sub}</span>
              )}
            </span>
            <ChevronRight size={18} className="shrink-0 text-ink-faint" aria-hidden />
          </button>
        ))}
      </Card>
    </section>
  );
}
