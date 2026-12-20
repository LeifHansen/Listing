import { Gavel, Sparkles } from "lucide-react";
import { cn, formatMoney } from "@/lib/utils";
import {
  formatChipLabel, formatSummary, isAuctionFormat, listingFormat,
} from "@/lib/listingFormat";
import { Explained } from "./fields";

/* The chips. Each says what it means in words -- a status, "Auction",
 * "AI: low" -- never by its colour alone, and at 13-14px on a phone (the
 * type scale's phone step: text-xs is 14, text-11 is 13).
 *
 * A chip that needs more than its words to be understood takes `detail`
 * (TagPill, PriceBadge) or `explain` (the chips that know their own
 * explanation): it then becomes a button that opens the explanation on a
 * press, which a finger can do and a `title` never could. Not on a chip
 * inside something that is already a button, such as a listing card --
 * see fields.Explained. Without them a chip is the plain label it was. */

export function TagPill({ children, tone = "neutral", className, title, detail }) {
  const tones = {
    neutral: "bg-bg-sunken text-ink-secondary",
    blue: "bg-blue-soft text-blue-ink",
    green: "bg-green-soft text-success-ink",
    yellow: "bg-yellow-soft text-warning-ink",
    red: "bg-red-soft text-error-ink",
  };
  const pill = (
    <span
      title={detail ? undefined : title}
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-display text-xs font-semibold",
        tones[tone] || tones.neutral,
        !detail && className,
      )}
    >
      {children}
    </span>
  );
  return detail ? <Explained text={detail} className={className}>{pill}</Explained> : pill;
}

// `prefix` names the number when it is not a plain asking price -- "Bid" on
// an auction, whose money field is the opening bid and not what the item
// costs. Without it an auction starting at $0.99 sits in a grid of Buy It Now
// prices looking like a $0.99 item (see lib/listingFormat.askingPrice).
//
// The prefix is told from the price by its size and capitals, not by being
// fainter: at 75% opacity it was 2.2:1 on the green wash.
export function PriceBadge({
  value, currency = "USD", approx = false, prefix, className, title, detail,
}) {
  const text = formatMoney(value, currency);
  if (!text) {
    return <TagPill className={className} title={title} detail={detail}>no price yet</TagPill>;
  }
  const badge = (
    <span
      title={detail ? undefined : title}
      className={cn(
        "inline-flex items-baseline gap-0.5 rounded-full bg-green-soft px-2.5 py-0.5",
        "font-display text-13 font-bold text-success-ink tabular-nums",
        !detail && className,
      )}
    >
      {prefix && (
        <span className="mr-0.5 text-11 font-semibold uppercase tracking-wide">
          {prefix}
        </span>
      )}
      {approx && <span className="font-semibold">≈</span>}
      {text}
    </span>
  );
  return detail ? <Explained text={detail} className={className}>{badge}</Explained> : badge;
}

// How this listing sells, when that is not the obvious answer.
//
// Buy It Now draws NOTHING: it is the default and by far the common case, and
// a chip on every card in the store would be noise that teaches the eye to
// skip the row the auctions need it to read. The two auction formats say so,
// and the tooltip carries the numbers the chip has no room for -- opening
// bid, Buy It Now, how long it runs. With `explain` a press opens them.
export function FormatBadge({ listing, className, explain = false }) {
  const fmt = listingFormat(listing);
  if (!isAuctionFormat(fmt)) return null;
  const l = listing || {};
  const summary = formatSummary(l, (v) => formatMoney(v, l.currency || "USD"));
  const chip = (
    <span
      title={explain ? undefined : summary}
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-blue-soft border border-blue/25",
        "px-2 py-0.5 text-11 font-bold text-blue-ink", !explain && className,
      )}
    >
      <Gavel size={11} aria-hidden />
      {formatChipLabel(fmt)}
    </span>
  );
  return explain ? <Explained text={summary} className={className}>{chip}</Explained> : chip;
}

const STATUS_META = {
  published: { label: "Live on eBay", tone: "green" },
  live: { label: "Live on eBay", tone: "green" },
  draft: { label: "Draft", tone: "blue" },
  dry_run: { label: "Dry run", tone: "yellow" },
  unlisted: { label: "Unlisted find", tone: "yellow" },
  ended: { label: "Ended", tone: "neutral" },
  sold: { label: "Sold", tone: "green" },
};

export function StatusBadge({ status, className }) {
  const meta = STATUS_META[status] || { label: status || "—", tone: "neutral" };
  return <TagPill tone={meta.tone} className={className}>{meta.label}</TagPill>;
}

// ---------------------------------------------------------------------------
// Listing origin — created here vs. published on eBay and imported — and what
// that means for editing. The record id is the reliable tell: imported
// listings are stored as "ebay-<itemId>", app-created ones as session ids.
// (`listing.source === "ebay"` alone can't distinguish them: app listings
// published through the Trading API set that too.)
// ---------------------------------------------------------------------------

function originOf(item) {
  if (String(item.id || "").startsWith("ebay-")) return "imported";
  return "app";
}

const ORIGIN_META = {
  app: {
    label: "Thryft",
    tone: "blue",
    tip: "Created with Thryft Shop. Fully editable here and in eBay Seller Hub — no restrictions.",
  },
  imported: {
    label: "eBay import",
    tone: "neutral",
    tip: "Published on eBay, mirrored here. Fully editable from this app — edited photos upload as fresh copies to eBay. Two limits: the format (auction vs Buy It Now) can't be changed after publishing, and listings with variations aren't supported yet.",
  },
};

// The eBay wordmark, per-letter brand colors — instantly readable as "this
// lives on eBay" without spelling it out. One image to a screen reader,
// called eBay, rather than four letters read one by one.
function EbayMark({ className }) {
  return (
    <span role="img" aria-label="eBay"
      /* font-sans is explicit: this sits inside a TagPill, which is font-display,
         and the wordmark must not inherit Fredoka (no italic, no 800). */
      className={cn("font-sans font-extrabold italic tracking-tight leading-none select-none", className)}>
      <span style={{ color: "#E53238" }}>e</span>
      <span style={{ color: "#0064D2" }}>b</span>
      <span style={{ color: "#F5AF02" }}>a</span>
      <span style={{ color: "#86B817" }}>y</span>
    </span>
  );
}

// One origin chip, used on cards and in the legend. A mouse gets the rules
// on hover; with `explain`, a press opens them. Imported listings show the
// eBay mark instead of a text label.
function OriginChip({ kind, className, explain = false }) {
  const meta = ORIGIN_META[kind] || ORIGIN_META.app;
  const pill = (
    <TagPill tone={meta.tone}>
      {kind === "imported" ? <EbayMark className="text-12" /> : meta.label}
    </TagPill>
  );
  if (explain) return <Explained text={meta.tip} className={className}>{pill}</Explained>;
  return <span title={meta.tip} className={cn("cursor-help", className)}>{pill}</span>;
}

export function OriginBadge({ item, className, explain }) {
  return <OriginChip kind={originOf(item)} className={className} explain={explain} />;
}

// The editor header's verdict. It says what the level means on a press (the
// same words as the card chip's), and it says nothing at all for a level it
// does not know: an empty or unexpected value used to read "medium", which
// is a claim the AI never made.
export function ConfidenceBadge({ level, className }) {
  const meta = CONFIDENCE_CHIP[level];
  if (!meta) return null;
  const tone = { low: "red", medium: "yellow", high: "green" }[level];
  return (
    <Explained text={meta.tip} className={className}>
      <TagPill tone={tone}>AI confidence: {level}</TagPill>
    </Explained>
  );
}

// ConfidenceChip — the same verdict as ConfidenceBadge, sized for a card.
//
// This is how sure the AI was of what the item IS when it drafted the
// listing: the identify pass's overall confidence, stamped onto the draft
// itself (listing.ai_confidence) so it survives the trip through the store.
// It used to reach only the editor's header, on the session, and was gone
// the moment the draft was saved — so a grid of forty bulk drafts all looked
// equally sure, and the one drafted from photos that settled nothing looked
// exactly like the ones read off a label.
//
// A different fact from the per-specific ✓/⚠ flags (ReviewChip): those say
// which FIELDS want a glance; this says whether the title, the brand and the
// price — the three a wrong answer costs most on — were read or guessed. The
// tooltip spells that out, because the word alone reads as a grade on the
// draft rather than a pointer to what to check. Draws nothing for a listing
// the AI never drafted (an import, a relist, a stub) — "" is not "medium".
const CONFIDENCE_CHIP = {
  high: {
    cls: "bg-green-soft border-green/30 text-success-ink",
    tip: "The AI was sure what this is — the title, brand and price were read off the photos.",
  },
  medium: {
    cls: "bg-yellow-soft border-warning/30 text-warning-ink",
    tip: "The AI drafted this with some guesswork — give the title, brand and price a glance before publishing.",
  },
  low: {
    cls: "bg-red-soft border-error/40 text-error-ink",
    tip: "The AI couldn't pin this item down from the photos — check the title, brand and price before publishing.",
  },
};

//
// On a card, which is itself a button, it keeps the tooltip; with `explain`
// (anywhere that is not inside a button) a press opens the same words.
export function ConfidenceChip({ level, className, explain = false }) {
  const meta = CONFIDENCE_CHIP[level];
  if (!meta) return null;
  const chip = (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-11 font-bold",
        meta.cls, !explain && className,
      )}
      title={explain ? undefined : `AI confidence: ${level} — ${meta.tip}`}
    >
      <Sparkles size={11} aria-hidden /> AI: {level}
    </span>
  );
  return explain ? <Explained text={meta.tip} className={className}>{chip}</Explained> : chip;
}
