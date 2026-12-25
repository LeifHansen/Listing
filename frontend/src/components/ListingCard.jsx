import { Fragment, memo, useCallback, useState } from "react";
import { motion } from "framer-motion";
import {
  ImageOff, ArrowRight, Trash2, Eye, Heart, RotateCcw, RotateCw, Loader2,
  SkipForward, Undo2, Clock, AlertTriangle, Ban, HandCoins, Gavel, Pencil,
  ChevronDown, Copy, Split, MoreHorizontal, RefreshCcw,
} from "lucide-react";
import { cn, formatMoney, mediaUrl, timeUntil } from "@/lib/utils";
import { auctionEndLabel, useAuctionCountdown } from "@/lib/auctionClock";
import {
  ConfidenceChip, FormatBadge, OriginBadge, PriceBadge, StatusBadge,
} from "@/components/ui/badges";
import { cardFacts } from "@/lib/cardFacts";
import { hasSalePrice, saleDiscount, salePrice } from "@/lib/sales";
import { askingPrice, formatSummary, isAuctionFormat } from "@/lib/listingFormat";
import { useOptimisticTurn } from "@/views/listing/useOptimisticTurn";
import { quickEditPanelId } from "@/views/listing/QuickEdit";
import { Menu } from "@/components/ui/Menu";
import { buyerWaiting, isDraft, isLive, keptWhenEnded } from "@/lib/listingsView";
import { effectiveState, salePriceFor, saleWhen } from "@/lib/saleEvents";

// Views / watchers on a live listing — eBay's traffic, where we have it. The
// icons carry it to the eye; the words after each number carry it to a
// screen reader, which a tooltip never reached (and a tooltip is all a
// phone ever had: there is no hover to show it).
function MetricsRow({ views, watchers, className }) {
  if (views == null && watchers == null) return null;
  return (
    <div className={cn(
      "flex items-center gap-3.5 text-12 font-medium text-ink-secondary", className)}>
      {views != null && (
        <span className="inline-flex items-center gap-1" title="Views (last 90 days)">
          <Eye size={13} aria-hidden /> {views}
          <span className="sr-only">{views === 1 ? " view" : " views"} in the last 90 days</span>
        </span>
      )}
      {watchers != null && (
        <span className="inline-flex items-center gap-1" title="Watchers">
          <Heart size={13} aria-hidden /> {watchers}
          <span className="sr-only">{watchers === 1 ? " watcher" : " watchers"}</span>
        </span>
      )}
    </div>
  );
}

// Cross-posting chips: where else this listing lives (Etsy, Depop, ...).
// eBay stays implied by the origin/status badges for an eBay-only seller;
// once another marketplace is connected (`showEbay`) it gets a chip too, so
// a card reads "eBay ✓ · Etsy ✓" side by side rather than leaving eBay to be
// inferred from the badge.
function marketplaceEntries(listing, status, showEbay) {
  const entries = Object.entries(listing.marketplaces || {})
    .filter(([key, st]) => key !== "ebay" && st && (st.status || st.error));
  if (showEbay) {
    const ebay = (listing.marketplaces || {}).ebay;
    if (ebay && (ebay.status || ebay.error)) {
      entries.unshift(["ebay", ebay]);
    } else if (listing.ebay_listing_id && (status === "published" || status === "live")) {
      entries.unshift(["ebay", { status: "published" }]);
    }
  }
  return entries;
}

const marketLabel = (key) => (key === "ebay" ? "eBay" : key.charAt(0).toUpperCase() + key.slice(1));

function MarketplaceChips({ listing, status = "", showEbay = false }) {
  const others = marketplaceEntries(listing, status, showEbay);
  if (!others.length) return null;
  const label = marketLabel;
  // The one thing a seller cannot see from the pill: a revise from here
  // replaces the whole Etsy copy, so an edit made on etsy.com does not
  // survive the next "Update". Said on the pill until the revise merges.
  const note = (key, st) => (key === "etsy" && st.status === "published" && !st.error
    ? " — updates from here replace the Etsy copy"
    : "");
  return (
    <>
      {others.map(([key, st]) => (
        <span
          key={key}
          title={st.error ? `${label(key)}: ${st.error}` : `${label(key)}: ${st.status}${note(key, st)}`}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-11 font-bold",
            st.error
              ? "bg-warning-soft border-warning/40 text-warning-ink"
              : st.status === "published"
                ? "bg-success-soft border-success/30 text-success-ink"
                : "bg-bg-sunken border-line text-ink-secondary",
          )}
        >
          {label(key)} {st.error ? "!" : st.status === "published" ? "✓" : st.status}
        </span>
      ))}
    </>
  );
}

// Live for 60+ days: old listings sink in eBay search, so relisting fresh is
// worth surfacing on the card itself. The chip says the fact ("Live 60+
// days") rather than a verdict only its tooltip explained: a phone has no
// hover, and "stale" alone told a seller nothing they could act on. What to
// do about it is the card menu's "End and relist…" on a phone, and the
// tooltip's advice on a desktop.
function StaleChip({ className }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-yellow-soft border border-warning/30",
        "px-2 py-0.5 text-11 font-bold text-warning-ink", className)}
      title="Live for 60+ days — old listings sink in eBay search. Open it and relist fresh for a placement boost."
    >
      <Clock size={11} aria-hidden /> Live 60+ days
    </span>
  );
}

// A buyer is waiting on an answer.
//
// A pending Best Offer is the only thing on a live card that EXPIRES: eBay
// gives an offer 48 hours, after which it lapses whether or not the seller
// ever saw it. Views, watchers and a stale date all keep until the next time
// the grid is opened; money on the table does not. So this is the one chip
// drawn filled rather than tinted — on a grid of twenty live listings it has
// to be the thing the eye lands on first.
//
// The app reads offers; it does not answer them. Accepting, countering and
// declining all happen in eBay's own flow, so the tooltip sends the seller
// there rather than implying a control here that doesn't exist.
function OfferChip({ count, top, currency, expiresAt, className }) {
  const money = formatMoney(top, currency || "USD");
  const soon = timeUntil(expiresAt);
  // With exactly one offer the AMOUNT is the fact worth reading and the count
  // says nothing ("1 offer" of what?). With more than one, the count is what
  // changes what the seller does next, and the money shown is the best of
  // them. Either way the chip stays short enough to sit on a photo.
  const label = count === 1
    ? (money ? `Offer ${money}` : "1 offer")
    : (money ? `${count} offers · ${money}` : `${count} offers`);
  const worth = count === 1
    ? (money ? `A buyer offered ${money}.` : "A buyer has made an offer.")
    : (money
      ? `${count} buyers have made offers, the highest ${money}.`
      : `${count} buyers have made offers.`);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-blue border border-blue",
        "px-2 py-0.5 text-11 font-bold text-on-accent tabular-nums", className)}
      title={`${worth} Accept, counter or decline it in eBay — `
        + (soon ? `the first one expires ${soon}.` : "offers expire after 48 hours.")}
    >
      <HandCoins size={11} aria-hidden /> {label}
    </span>
  );
}

// A live auction, on one chip.
//
// It used to be three, and a clock. The status said "Live on eBay", the
// format said "Auction" under a gavel, the bids said "6 bids · $17.50" under
// another, and the countdown sat on a line of its own. Every one was true
// and together they said one thing three times over: a listing taking bids
// is live, is an auction, and is on eBay, because nothing else here runs
// one. Asked for as one clean field, so this is the whole of what a live
// auction says about itself:
//
//     Auction · 6 bids · $17.50 · 2d 4h left
//
// Left to right in the order a seller wants it — what it is, what it is
// worth, how long that is still true for — and never repeating itself. "No
// bids" when eBay has counted none; nothing about bids at all before eBay
// has been asked, on the same absent-is-unknown terms as the watchers beside
// it; the clock only once eBay has reported a deadline, counting itself down
// from there (lib/auctionClock). Past the deadline the chip stays, reading
// "Auction ended" with the bids it closed on, until the next sweep of eBay
// says whether it sold — a chip that vanished would leave the card looking
// like the auction never happened.
//
// Its colour is the one thing here that is not words, and it keeps the
// rules the separate chips had. Filled green while a bid is on it, the same
// green as the card's glow, so the chip is what names the colour. Soft
// green otherwise: the status badge's own "live". Amber inside the final
// hour, when the clock starts counting seconds — that is where the bidding
// lands, and a grid of twenty auctions should pick out the one that is
// happening rather than shout about all of them. Grey once it is over.
function AuctionChip({ bids, bidsKnown, high, currency, endsAt, className }) {
  const left = useAuctionCountdown(endsAt);
  const money = bids > 0 ? formatMoney(high, currency || "USD") : "";
  const parts = [left && left.ended ? "Auction ended" : "Auction"];
  if (bids > 0) {
    parts.push(`${bids} ${bids === 1 ? "bid" : "bids"}` + (money ? ` · ${money}` : ""));
  } else if (bidsKnown) {
    parts.push("No bids");
  }
  if (left && !left.ended) parts.push(`${left.text} left`);

  // The tooltip carries what the chip has no room for: the exact end time,
  // in the reader's own timezone, and what happens then.
  const worth = bids > 0
    ? (bids === 1
      ? (money ? `A buyer has bid ${money} on this auction.` : "A buyer has bid on this auction.")
      : (money ? `${bids} bids on this auction — the high bid is ${money}.` : `${bids} bids on this auction.`))
    : (bidsKnown ? "No bids yet." : "");
  const when = auctionEndLabel(endsAt);
  const timing = !left
    ? ("Live on eBay. It sells to the highest bidder when it ends — the next "
       + "sync with eBay brings its bids and its deadline.")
    : left.ended
      ? `This auction ended ${when}. The next sync with eBay will say whether it sold.`
      : `This auction ends ${when} — it sells to the highest bidder then.`;
  const tone = left && left.ended
    ? "bg-bg-sunken border-line text-ink-faint"
    : left && left.endingSoon
      ? "bg-yellow-soft border-warning/25 text-warning-ink"
      : bids > 0
        ? "bg-success-solid border-success-solid text-on-accent"
        : "bg-green-soft border-green/25 text-success-ink";
  return (
    <span
      className={cn(
        // max-w-full so a narrow tile wraps the chip's words rather than
        // running it off the photo's edge; the gavel holds its place.
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 max-w-full",
        "text-11 font-bold tabular-nums", tone, className)}
      title={[worth, timing].filter(Boolean).join(" ")}
    >
      <Gavel size={11} className="shrink-0" aria-hidden />
      <span>{parts.join(" · ")}</span>
    </span>
  );
}

// What the amber card means, in words — for the tooltip and the accessible
// name, so the state is never carried by colour alone.
const NEEDS_INFO_LABEL =
  "Needs info before it can go on eBay — open it to finish the listing.";

// The amber card's own chip. Colour reads at a glance across a grid; this is
// what says the same thing to a screen reader, to anyone who can't separate
// amber from cream, and to the seller who wants it named rather than implied.
function NeedsInfoChip({ className, title }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-card border border-warning/50",
        "px-2 py-0.5 text-11 font-bold text-warning-ink", className)}
      title={title || NEEDS_INFO_LABEL}
    >
      <AlertTriangle size={11} aria-hidden /> needs info
    </span>
  );
}

// What a phone cannot hover for. On a desktop these are the chips' tooltips;
// a phone has no hover, so below the desktop shell they are lines of their
// own on the card: why a marketplace turned the listing down (the chip only
// says "Etsy !"), and that an offer is answered in eBay, and when it lapses.
// Only when there is something to say: most cards draw nothing here.
function PhoneNotes({ listing, status, showEbay, offers, expiresAt, className }) {
  const refused = marketplaceEntries(listing, status, showEbay).filter(([, st]) => st.error);
  if (!refused.length && !(offers > 0)) return null;
  const soon = timeUntil(expiresAt);
  // One line on a 320px row where it can be: one offer is "within 5h"; with
  // several, which one runs out first needs saying.
  const offerNote = !soon ? " — offers lapse after 48 hours"
    : offers === 1 ? ` within ${soon.replace(/^in /, "")}`
      : ` — the first expires ${soon}`;
  return (
    <span className={cn("flex flex-col gap-0.5 desk:hidden", className)}>
      {offers > 0 && (
        <span className="text-12 font-semibold text-blue-ink">
          {offers === 1 ? "Answer it in eBay" : "Answer them in eBay"}
          {offerNote}
        </span>
      )}
      {refused.map(([key, st]) => (
        <span key={key} className="text-12 font-medium text-warning-ink line-clamp-2">
          {marketLabel(key)}: {st.error}
        </span>
      ))}
    </span>
  );
}

// A live listing in one of the seller's eBay sales (lib/saleEvents): while the
// sale runs, the asking price struck through beside what buyers pay now, and
// how long that lasts; before it starts, when it will. The figure is worked
// out here from the sale's percentage — eBay rounds its own (the tooltip says
// "about"), and the listing's price itself never changes: the sale is eBay's,
// not an edit.
function SaleLine({ sale, listing: l, className }) {
  const state = effectiveState(sale);
  if (state === "ended") return null;
  const pct = sale.percent_off;
  const running = state === "running";
  const title = `In “${sale.name}”${pct != null ? ` — ${pct}% off` : ""}, ${saleWhen(sale)}.`
    + (running && pct != null ? " Buyers see about this price, with yours struck through." : "");
  return (
    <p className={cn("flex flex-wrap items-center gap-1.5 text-12 font-semibold text-ink-secondary", className)}
      title={title}>
      {running && pct != null && l.price > 0 && (
        <span className="line-through text-ink-faint tabular-nums">
          {formatMoney(l.price, l.currency)}
        </span>
      )}
      <span className={cn("rounded-full px-1.5 py-0.5 text-11 font-bold tabular-nums",
        running ? "bg-success-soft text-success-ink" : "bg-blue-soft text-blue-ink")}>
        {pct != null ? `−${Math.round(pct)}%` : "Sale"} · {saleWhen(sale)}
      </span>
    </p>
  );
}

// What it actually went for. An accepted offer settles BELOW the asking price
// and eBay never moves the listing's own price, so a sold card showing `price`
// was showing what was asked. The ask stays visible, struck through, with how
// far under it landed — plus the profit where a cost basis was recorded.
function SoldLines({ listing: l, soldFor, knownSale, discount, className }) {
  const paid = l.purchase_price;
  if (!discount && !(paid != null && soldFor > 0)) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1", className)}>
      {discount && (
        <p className="flex items-center gap-1.5 text-12 font-semibold text-ink-secondary"
          title={`Sold for ${formatMoney(soldFor, l.currency)} — ${formatMoney(discount.amount, l.currency)} (${discount.percent}%) under the ${formatMoney(l.price, l.currency)} asking price.`}>
          <span className="line-through text-ink-faint tabular-nums">
            {formatMoney(l.price, l.currency)}
          </span>
          <span className="rounded-full bg-blue-soft px-1.5 py-0.5 text-11 font-bold text-blue-ink tabular-nums">
            −{discount.percent}%
          </span>
        </p>
      )}
      {/* Profit framework: a sold item with a recorded cost basis shows what
          it made (sale price − what you paid, before fees). */}
      {paid != null && soldFor > 0 && (
        <p className="text-12 font-semibold"
          title={`Sold ${knownSale ? "" : "~"}${formatMoney(soldFor, l.currency)} − paid ${formatMoney(paid, l.currency)}, before fees & shipping`}>
          <span className={soldFor - Number(paid) >= 0 ? "text-success-ink" : "text-warning-ink"}>
            {soldFor - Number(paid) >= 0 ? "+" : "−"}
            {formatMoney(Math.abs(soldFor - Number(paid)), l.currency)} profit
          </span>
        </p>
      )}
    </div>
  );
}

// What the listing is, one fact a line (lib/cardFacts). Spans, not a <dl>: the
// whole tile is one button, and a button may only hold phrasing content. Each
// value stays on its own line, with all of it in the tooltip, so nine facts
// are nine lines whatever a seller typed into them.
function FactRows({ item }) {
  const rows = cardFacts(item);
  if (!rows.length) return null;
  return (
    <span className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px] leading-4">
      {rows.map(({ label, value, title }, i) => (
        <Fragment key={i}>
          <span className="text-ink-faint">{label}</span>
          <span className="font-medium text-ink-secondary truncate" title={title || value}>
            {value}
          </span>
        </Fragment>
      ))}
    </span>
  );
}

// The one-line "what happens if you click this" for the card's status.
// Sold says "View sale", never "Relist": it opens as an archive of a finished
// sale, and selling another one is a fresh listing (the archive's own "Relist
// as new listing"). Promising a relist here is what made a sold item look
// publishable.
const CTA = {
  unlisted: "Finish & list", published: "Edit live", live: "Edit live",
  ended: "Relist", sold: "View sale",
};

function CtaHint({ status, className }) {
  const text = CTA[status];
  if (!text) return null;
  return (
    <span className={cn("inline-flex items-center gap-1 text-xs font-semibold text-blue-ink", className)}>
      {text} <ArrowRight size={13} aria-hidden />
    </span>
  );
}

// The turn a rotate shows ahead of the server, as inline style on the box
// around the card's photo. A quarter turn swaps the photo's width and
// height, and in the 4:3 tile that means the box has to be re-cut before it
// is turned: object-cover crops the picture to the box it sits in, and the
// box that turns INTO a 4:3 frame is a 3:4 one — 75% wide, 133% tall,
// centred (the translate is in the box's own units: 1/6 of its width right,
// 1/8 of its height up). Cut that way, what is on screen after the turn is
// exactly the crop the re-encoded file gets: the same scale and the same
// centre, only from the file the server now holds, so the swap when it
// loads moves no pixel. The list row's thumbnail is square, so there the
// box already is its own turned self and only the rotation is needed. A
// half turn (two taps before the first has loaded) keeps the frame's shape
// either way.
function turnStyle(spin, square) {
  if (!spin) return undefined;
  const transform = `rotate(${spin}deg)`;
  if (square || (spin / 90) % 2 === 0) return { transform };
  return {
    width: "75%", height: "133.333%",
    transform: `translate(16.667%, -12.5%) ${transform}`,
  };
}

// The round icon button every card control is drawn as, at rest. Each one
// adds its own hover colour: blue for the working controls, red for the two
// that take a listing away (End and Delete).
const ROUND_BUTTON = cn(
  "grid place-items-center size-8 rounded-full cursor-pointer",
  "bg-card/85 backdrop-blur border border-line shadow-card text-ink-faint",
);
const HOVER_BLUE = "hover:text-blue-ink hover:border-blue/40 transition-colors";
const HOVER_RED = "hover:text-error-ink hover:border-error/40 transition-colors";

// Each row of the card's menu is a whole finger tall on a touch screen.
const MENU_ROW = "touch:[&>button]:min-h-12";
// The open menu is as wide as its longest row and never under 14rem, and at
// the phone's largest text sizes both grow past a small screen, off its left
// edge (the menu hangs left from the ⋯ at the card's right). Never wider
// than the screen less a margin: the rows then truncate, where they ran off
// the screen. Menu's own placement is the design system's (MG-08); this is
// the card's side of it, and does nothing should the list move out of this
// element.
const PHONE_MENU = "[&>ul]:min-w-[min(14rem,calc(100vw-2.5rem))] [&>ul]:max-w-[calc(100vw-2.5rem)]";

// ListingCard — one saved listing, as a grid tile (`layout="grid"`, the
// default) or as a compact row (`layout="list"`). Click opens it in the
// workflow; when onDelete is provided, a trash button removes it. The delete
// control is a sibling of the card button (not nested) so it stays valid,
// focusable HTML — in list layout it sits beside the row instead of over it.
// `metrics` (optional) shows eBay views/watchers for a live listing, and
// lights the card green when it carries a bid or a pending offer.
// `selectable` puts a checkbox on the card: ticking it reports through
// `onSelect(id)` and shows through `selected`, which is what powers the bulk
// actions in Drafts (publish / merge / delete selected). It is a tick box,
// not a mode — the card goes on opening when the card is clicked.
// `onRotate(id, name)` puts a rotate button on the photo: one tap turns the
// listing's main photo 90° clockwise on the server, so a photo that is
// visibly sideways on the grid is fixed there rather than in the full editor.
// It resolves with the rotated file's version and rejects if the turn did
// not happen. Callers pass it for drafts: the corner it takes on the tile is
// the origin badge's once a listing has been on eBay, and a live listing's
// photos are already eBay's copy anyway.
// `needsInfo` paints the whole card amber: this listing will not reach eBay
// until something on it is filled in. See the cardClass comment below.
// `onQuickEdit(id)` puts a "Quick edit" toggle on the card — a strip along the
// bottom of a grid tile, a button among a list row's controls — and
// `quickEditOpen` says whether its panel is showing. The card only carries the
// toggle: the panel (views/listing/QuickEdit) is the caller's to place, under
// the card, where the grid can make room for it without stretching the cards
// beside it.
// `sale` is the eBay sale this listing is in, or undefined (store
// saleByListing): a struck-through price and a chip while it runs.
// `onRelist(item)` (live listings) is "End and relist…" — the bulk bar's End &
// relist for this one listing. It is only offered from the card's menu,
// which is the phone's: on a desktop it stays a tick and the bulk bar.
// Below the desktop shell the card's round buttons give way to that menu: one
// ⋯ that holds the card's next step first, every working action by name, and
// the ones that take a listing away last, after a rule, in red — each still
// through the same handler and so the same confirm. The round buttons stay in
// the document, hidden by CSS, which is where a desktop and the tests find
// them.
// `meta` is one short muted line under the title — the fact the grid is
// currently ordered by when the card does not otherwise show it ("Listed
// Mar 12" under a date sort; lib/listingSort.sortMeta). A string, so the memo
// below still holds.
// `details` lists what the item is on the tile: category, condition, the
// specifics that matter, stock, and when it was listed (lib/cardFacts). For
// the dashboard's strip, where a live card is stretched to the height of the
// drafts beside it; the Manage grid is for scanning forty and leaves it off.
// memo'd, and it earns it: the app context holds the 60s notification poll, so
// every unread-count refresh re-rendered the whole tree -- one framer-motion
// card per listing, reconciled once a minute for a bell badge, and once every
// 1.5s while a bulk batch polls. The props are primitives plus callbacks the
// parents already keep stable.
export const ListingCard = memo(function ListingCard({
  item, onOpen, onDelete, onEnd, ending, onStartOver, startingOver, onSkip, skipped,
  onDuplicate, onSplit, onRotate, onRelist, stale, metrics, needsInfo, needsInfoWhy, selectable,
  selected, onSelect, onQuickEdit, quickEditOpen = false,
  showEbayChip = false, meta = "", details = false, sale,
  layout = "grid", className,
}) {
  const list = layout === "list";
  const l = item.listing || {};
  const draft = isDraft(item);
  // No "N to review" chip here any more. It counted the item specifics the
  // AI had inferred rather than read, and every one of them was already on
  // the draft and already publishable — so the number named no work, only a
  // round trip to tick it away. A draft arrives filled in; what the seller
  // does with it is publish it or change it.
  // How sure the AI was of what this IS when it drafted it (see
  // badges.ConfidenceChip). Drafts only: once a listing is live the seller
  // has stood behind it, and the AI's doubts about the first draft are not
  // a fact about the listing that is selling.
  const confidence = draft ? l.ai_confidence : "";
  const live = isLive(item);
  const hasMetrics = live && metrics
    && (metrics.views != null || metrics.watchers != null);
  // Buyers waiting on an answer. Live listings only — an offer on anything
  // else is settled history. `> 0` is deliberately the whole test: the count
  // is ABSENT, not zero, when eBay couldn't be asked (see services/metrics),
  // so a missing number draws nothing rather than "no offers".
  const offers = live && metrics && metrics.offers > 0 ? metrics.offers : 0;
  // Bids on an auction, on the same terms: live only, and absent-is-unknown.
  const bids = live && metrics && metrics.bids > 0 ? metrics.bids : 0;
  // When that auction stops taking them, from the same read — so the same
  // rule again: live only, and a card with no answer shows no clock rather
  // than a deadline it made up. eBay reports this for auctions and nothing
  // else (backend/services/ebay_trading._auction_ends_at), which is what
  // keeps a Buy It Now from counting down to its own renewal date.
  const endsAt = (live && metrics && metrics.ends_at) || "";
  // Whether eBay has COUNTED the bids, as opposed to not having been asked:
  // the chip says "No bids" for the first and nothing for the second.
  const bidsKnown = live && !!metrics && metrics.bids != null;
  // A live auction carries everything the status, format and bid chips said
  // on one chip, with its clock (see AuctionChip). Its format is the usual
  // sign; a bid count or a deadline is proof enough on its own, since eBay
  // reports either for auctions and nothing else.
  const liveAuction = live
    && (isAuctionFormat(l.listing_format) || bids > 0 || !!endsAt);
  // What that chip reads off the overlay -- which a live auction can be
  // drawn without, before eBay has been asked.
  const overlay = metrics || {};
  // Either one lights the card: a buyer has put money on this listing. The
  // same test decides its place in the grid (lib/listingsView.orderListings),
  // so the card that glows is always the card that was lifted.
  const lit = buyerWaiting(item, metrics);
  // Version thumbnails by updated_at so a rotate/clean-up busts the hour-long
  // /media cache the moment the listing is touched — without killing caching.
  const ver = Date.parse(item.updated_at || "") || undefined;
  // The photo this card shows, when the listing has one on the server.
  // Listings imported from eBay have no local files — their photos are
  // eBay-hosted absolute URLs, used as-is (and cannot be rotated from here).
  const photoName = (l.images && l.images[0]) || null;
  // A rotate from this card rewrites that file, and the card must never ask
  // for it again by a version it has already shown: a browser reuses an
  // image it has loaded in this page for an identical URL without asking, so
  // the old `?v=` would paint the old orientation over a file that is turned.
  // The server's bump of updated_at is the version every card gets
  // eventually, but it lands in the background, and the listings refetch a
  // rotate triggers can come back BEFORE it — with the updated_at the card
  // already had. So the card keeps the rotated file's own version, taken from
  // the server's answer, for as long as updated_at is the one it was rotated
  // under. The moment updated_at moves on (that bump, or any later edit),
  // the record is authoritative again and the override is let go.
  const [turned, setTurned] = useState(null);   // { version, at: updated_at }
  const photoVersion = turned && turned.at === (item.updated_at || "")
    ? turned.version : ver;
  const thumb = photoName
    ? mediaUrl(item.id, photoName, photoVersion)
    : (l.image_urls && l.image_urls[0]) || null;
  // One tap, one quarter turn, shown before the server has answered and
  // held until the rotated file is the one on screen — see useOptimisticTurn.
  const rotatePhoto = useCallback(async () => {
    const version = await onRotate(item.id, photoName);
    setTurned({
      // A version the server did not send is still a version this photo has
      // never been asked for: later than anything the card has shown.
      version: Number.isFinite(version)
        ? version : Math.max(Date.now(), (photoVersion || 0) + 1),
      at: item.updated_at || "",
    });
  }, [onRotate, item.id, item.updated_at, photoName, photoVersion]);
  const turn = useOptimisticTurn({
    version: photoVersion,
    onRotate: onRotate && photoName ? rotatePhoto : undefined,
  });
  const inventory = item.status === "unlisted";
  // A sold listing is shown at what the buyer PAID (l.sold_price) whenever
  // eBay reported it; without that we fall back to the asking price and mark
  // the badge approximate rather than quietly claiming it as the take.
  const sold = item.status === "sold";
  const soldFor = sold ? salePrice(l) : null;
  const knownSale = hasSalePrice(l);
  const discount = sold ? saleDiscount(l) : null;
  const fromEbay = (l.source || "") === "ebay";
  // eBay's own watch count rides along on imported listings, so those cards
  // aren't blank while the metrics endpoint only covers app-created ones.
  const watchers = hasMetrics ? metrics.watchers : (fromEbay ? l.watch_count : null);
  // An image that 404s (e.g. an older photo lost from ephemeral storage) shows
  // the placeholder instead of a blank tile. Reset when the src changes: thumb
  // is versioned by updated_at, so a rotate or a re-upload is a NEW url, and
  // without this the card stayed stuck on the placeholder for the rest of its
  // life -- most visible during the first store sync, when /media is still
  // being written and a miss is expected.
  const [imgFailed, setImgFailed] = useState(false);
  const [failedFor, setFailedFor] = useState(thumb);
  if (thumb !== failedFor) { setFailedFor(thumb); setImgFailed(false); }
  // Origin — created here vs. imported from eBay — only where the distinction
  // matters (the listing exists on eBay). Hover for exactly what each allows.
  const showOrigin = live || item.status === "ended" || item.status === "sold";

  // The turn goes on a box around the <img>, not on the <img>: the image
  // animates its own transform for the hover zoom, and a turn coming off
  // through that transition would show the rotated file spinning back.
  const photo = thumb && !imgFailed ? (
    <span className="block size-full" style={turnStyle(turn.spin, list)}>
      <img
        src={thumb}
        alt=""
        loading="lazy"
        className={cn("size-full object-cover transition-transform duration-200",
          !list && "group-hover:scale-[1.03]")}
        onLoad={turn.settle}
        onError={(e) => { turn.settle(e); setImgFailed(true); }}
      />
    </span>
  ) : (
    <div className="grid place-items-center size-full text-ink-faint">
      <ImageOff size={list ? 20 : 28} aria-hidden />
    </div>
  );

  // What this listing is asking, in whichever field its format keeps it.
  // A plain auction has no `price` at all -- an imported one arrives with it
  // null -- so every auction in the store used to show "no price yet" beside
  // a starting bid it was never asked for. See lib/listingFormat.askingPrice.
  const asking = askingPrice(l);
  // On sale right now: the card leads with what a buyer pays. Fixed-price
  // only — an auction is never in a sale (eBay's sales are for Buy It Now).
  const onSale = live && sale && effectiveState(sale) === "running"
    && !isAuctionFormat(l.listing_format) ? salePriceFor(l.price, sale.percent_off) : null;
  // The chip is silent on Buy It Now (see badges.FormatBadge), so this is
  // "does this listing sell in a way the price alone doesn't explain".
  const showFormat = isAuctionFormat(l.listing_format);
  const price = (
    <PriceBadge
      value={sold ? soldFor : onSale ?? asking.amount}
      currency={l.currency}
      prefix={sold ? undefined : asking.prefix}
      approx={inventory || (sold && !knownSale)}
      title={sold
        ? (knownSale
          ? "What this actually sold for"
          : "eBay hasn't reported what this sold for — showing the asking price")
        // Only where the number needs explaining. A Buy It Now price is the
        // price; spelling that out on every card in the store is a tooltip
        // nobody needed and one more thing to read wrong.
        : showFormat
          ? formatSummary(l, (v) => formatMoney(v, l.currency || "USD"))
          : undefined}
    />
  );

  // Rotate: turn the photo the card is showing, right here. Only where there
  // is a photo of the listing's own to turn and it is actually on screen (a
  // turn applied to the placeholder is a turn applied blind). In the grid it
  // sits on the photo itself, in the corner a draft leaves free; in a list
  // row the thumbnail is too small to carry it, so it joins the row's
  // controls beside the skip and start-over buttons.
  const rotatable = !!onRotate && !!photoName && !!thumb && !imgFailed;
  const rotateButton = rotatable && (
    <button
      type="button"
      onClick={turn.rotate}
      disabled={turn.rotating}
      aria-label="Rotate photo 90°"
      title="Rotate the photo 90° clockwise"
      className={cn(
        ROUND_BUTTON, HOVER_BLUE,
        turn.rotating && "cursor-wait text-blue-ink",
        !list && "absolute bottom-3 right-3 pointer-events-auto",
      )}
    >
      {turn.rotating
        ? <Loader2 size={15} className="animate-spin" aria-hidden />
        : <RotateCw size={15} aria-hidden />}
    </button>
  );

  // Quick edit: the fields a seller changes most, opened under the card (see
  // QuickEdit). A toggle, not a mode: it says whether the panel is open, and
  // the card itself goes on opening the full editor when it is clicked. Named
  // for the listing it belongs to, since a grid holds forty of them.
  const name = l.title || item.title || "this listing";
  const quickEditProps = onQuickEdit && {
    type: "button",
    onClick: (e) => { e.stopPropagation(); onQuickEdit(item.id); },
    "aria-expanded": !!quickEditOpen,
    "aria-controls": quickEditOpen ? quickEditPanelId(item.id) : undefined,
    "aria-label": `Quick edit: ${name}`,
    // Where the panel sends focus back to when it closes (QuickEdit).
    "data-quick-edit-toggle": item.id,
    title: quickEditOpen
      ? "Close quick edit"
      : "Quick edit — change the title, price and more without opening it",
  };
  // In a list row it is one of the row's controls, labelled where there is
  // room for the word and an icon where there is not.
  const quickEditButton = list && quickEditProps && (
    <button
      {...quickEditProps}
      className={cn(
        "inline-flex items-center justify-center gap-1.5 h-8 rounded-full cursor-pointer",
        "w-8 sm:w-auto sm:px-3 text-12 font-semibold",
        "backdrop-blur border shadow-card transition-colors",
        quickEditOpen
          ? "bg-blue border-blue text-on-accent"
          : "bg-card/85 border-line text-ink-secondary hover:text-blue-ink hover:border-blue/40",
      )}
    >
      <Pencil size={14} aria-hidden />
      <span className="hidden sm:inline">Quick edit</span>
    </button>
  );

  // Split: two items drafted as one (the uploader's bulk toggle left off).
  // Drafts with photos enough to divide only.
  const splittable = !!onSplit && draft && (l.images || []).length >= 2;
  const actions = (onDelete || onEnd || onStartOver || onSkip || onDuplicate
    || splittable || (list && rotatable) || quickEditButton) && (
    <>
      {quickEditButton}
      {list && rotateButton}
      {splittable && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onSplit(item); }}
          aria-label="Split into two listings"
          title="Split — two items in one draft? Move the other item's photos to a new draft the AI writes"
          className={cn(ROUND_BUTTON, HOVER_BLUE)}
        >
          <Split size={15} aria-hidden />
        </button>
      )}
      {/* Duplicate: "sell similar". A brand-new draft copied from this one,
          photos included, with nothing of this listing's life on eBay. On
          draft and live cards alike -- the second of the same thing turns
          up whether or not the first has sold. */}
      {onDuplicate && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onDuplicate(item.id); }}
          aria-label="Duplicate this listing"
          title="Duplicate — start a new draft with this listing's details and photos"
          className={cn(ROUND_BUTTON, HOVER_BLUE)}
        >
          <Copy size={15} aria-hidden />
        </button>
      )}
      {/* Skip: set this draft aside. It stays in Drafts, but the queue
          after a publish stops offering it as the next one to work on. */}
      {onSkip && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onSkip(item); }}
          aria-pressed={!!skipped}
          aria-label={skipped ? "Un-skip this draft" : "Skip this draft"}
          title={skipped
            ? "Skipped — won't be offered as the next draft. Click to undo."
            : "Skip — set aside so it isn't offered as the next draft"}
          className={cn(
            "grid place-items-center size-8 rounded-full cursor-pointer",
            "backdrop-blur border shadow-card transition-colors",
            skipped
              ? "bg-blue border-blue text-on-accent"
              : "bg-card/85 border-line text-ink-faint hover:text-blue-ink hover:border-blue/40",
          )}
        >
          {skipped ? <Undo2 size={15} aria-hidden /> : <SkipForward size={15} aria-hidden />}
        </button>
      )}
      {/* Start over: re-run the AI on this listing's own photos, replacing
          the drafted content. Drafts only — it would overwrite a live
          listing's copy with a fresh guess. */}
      {onStartOver && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onStartOver(item); }}
          disabled={startingOver}
          aria-label="Start over — re-run the AI on these photos"
          title="Start over — re-run the AI on these photos"
          className={cn(ROUND_BUTTON, HOVER_BLUE, startingOver && "cursor-wait text-blue-ink")}
        >
          {startingOver
            ? <Loader2 size={15} className="animate-spin" aria-hidden />
            : <RotateCcw size={15} aria-hidden />}
        </button>
      )}
      {/* A LIVE listing's card action is End, never Delete: the listing is a
          real thing on eBay, and the button has to take it off eBay before
          anything happens to the card. What happens next depends on whose
          work the record holds — kept under Inactive for a month, or removed
          on the spot when it is only the sync's copy of an eBay listing — so
          the tooltip and the dialog behind it say which. Delete stays for
          drafts and finds, which were never on eBay at all. */}
      {onEnd ? (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onEnd(item); }}
          disabled={ending}
          aria-label="End listing on eBay"
          title={keptWhenEnded(item)
            ? "End this listing on eBay — it moves to Inactive, where you can relist it"
            : "End this listing on eBay — its card is removed from here too"}
          className={cn(ROUND_BUTTON, HOVER_RED, ending && "cursor-wait text-error-ink")}
        >
          {ending
            ? <Loader2 size={15} className="animate-spin" aria-hidden />
            : <Ban size={15} aria-hidden />}
        </button>
      ) : onDelete && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onDelete(item); }}
          aria-label="Delete listing"
          title="Delete listing"
          className={cn(ROUND_BUTTON, HOVER_RED)}
        >
          <Trash2 size={15} aria-hidden />
        </button>
      )}
    </>
  );

  // The phone's menu (see the comment above the component). Built from the
  // same props as the round buttons, so it can never offer what the desktop
  // row would not, apart from End and relist, which is the menu's own.
  const menuItems = [
    onOpen && {
      key: "open", label: CTA[item.status] || (draft ? "Edit draft" : "Open"),
      icon: <ArrowRight aria-hidden />, onSelect: () => onOpen(item.id),
    },
    list && onQuickEdit && {
      key: "quick-edit", label: quickEditOpen ? "Close quick edit" : "Quick edit",
      icon: <Pencil aria-hidden />, onSelect: () => onQuickEdit(item.id),
    },
    rotatable && {
      key: "rotate", label: "Rotate photo 90°", icon: <RotateCw aria-hidden />,
      onSelect: () => turn.rotate(), disabled: turn.rotating,
    },
    splittable && {
      key: "split", label: "Split into two listings…", icon: <Split aria-hidden />,
      onSelect: () => onSplit(item),
    },
    onDuplicate && {
      key: "duplicate", label: "Duplicate as a new draft", icon: <Copy aria-hidden />,
      onSelect: () => onDuplicate(item.id),
    },
    onSkip && {
      key: "skip", label: skipped ? "Un-skip this draft" : "Skip this draft",
      icon: skipped ? <Undo2 aria-hidden /> : <SkipForward aria-hidden />,
      onSelect: () => onSkip(item),
    },
    onStartOver && {
      key: "start-over", label: "Start over with the AI", icon: <RotateCcw aria-hidden />,
      onSelect: () => onStartOver(item), disabled: startingOver,
    },
    onRelist && {
      key: "relist", label: "End and relist…", icon: <RefreshCcw aria-hidden />,
      onSelect: () => onRelist(item), danger: true, divider: true, disabled: ending,
    },
    onEnd ? {
      key: "end", label: "End listing on eBay…", icon: <Ban aria-hidden />,
      onSelect: () => onEnd(item), danger: true, divider: !onRelist, disabled: ending,
    } : onDelete && {
      key: "delete", label: "Delete listing…", icon: <Trash2 aria-hidden />,
      onSelect: () => onDelete(item), danger: true, divider: true,
    },
  ].filter(Boolean).map((entry) => ({ ...entry, className: MENU_ROW }));
  // Opening the listing alone is what tapping the card does: no menu for it.
  const hasMenu = menuItems.some((entry) => entry.key !== "open");

  const cardClass = cn(
    // h-full fills whatever height the caller gave the card, so a grid that
    // passes `className="h-full"` gets a row of cards that line up even when
    // one carries an extra line (a sold card's discount and profit rows).
    // Callers that put their own controls UNDER the card (the drafts strip)
    // leave it alone and keep a card sized to its own content.
    "w-full h-full text-left bg-card rounded-card border shadow-card overflow-hidden",
    "flex cursor-pointer",
    // A phone's row keeps its photo at the top, where the tick sits on its
    // corner; a desktop row centres it as it always has.
    list ? "flex-row items-center max-desk:items-start gap-3 p-2.5 sm:p-3" : "flex-col",
    selected ? "border-blue ring-2 ring-blue/60" : "border-line",
    // A listing eBay won't take, or has already refused, over something the
    // seller has to fill in. The warning line under the card says WHICH
    // field, but that line is one small row among many on a grid of twenty
    // cards -- easy to publish straight past, and easy to miss entirely when
    // the refusal came from a toast that has since gone. The card itself
    // carries the state instead: amber card, amber edge, readable across the
    // whole grid at a glance. Warning, not error -- nothing is broken and
    // nothing is lost; the listing needs updating before it can be posted.
    // (cn is tailwind-merge, so this wins over bg-card/border-line above.)
    needsInfo && "bg-warning-soft border-warning/45",
    // A buyer has acted on this listing — a bid on the auction, or an offer
    // waiting for an answer. The card is lit from behind in green: a ring
    // and a soft halo (tokens.css --glow-buyer), which is what makes it the
    // card the eye lands on in a grid of twenty, on top of the grid lifting
    // it to the front. The chip on the photo says which and how much; the
    // colour is never the whole message. Below the amber above on purpose:
    // a live listing cannot need info, so the two never meet, but if they
    // ever did the money on the table is the thing to see.
    lit && "card-buyer-glow border-green/60",
    // A skipped draft stays fully usable — just visibly set aside.
    skipped && "opacity-60",
  );

  const motionProps = {
    type: "button",
    onClick: () => onOpen?.(item.id),
    // What a list moves the focus to when it brings this card on screen
    // (the grid's "Show more").
    "data-listing-open": "",
    // Colour alone is never the whole message: it can't be read by a screen
    // reader and it isn't there for anyone who can't tell amber from cream.
    // The same fact reaches the accessible name and the hover tooltip.
    title: needsInfo ? (needsInfoWhy || NEEDS_INFO_LABEL) : undefined,
    // The glow lives in box-shadow, and so does the hover lift, so the lit
    // card has to carry both: the hover swaps the halo for a wider one
    // rather than replacing it with a plain shadow, and `animate` names the
    // resting value so the card returns to its glow — or loses it the moment
    // the bid or the offer is gone from the next read — instead of holding
    // whatever the last hover left behind.
    animate: { boxShadow: lit ? "var(--glow-buyer)" : "var(--shadow-card)" },
    whileHover: {
      y: -2,
      boxShadow: lit ? "var(--glow-buyer-hover)" : "var(--shadow-card-hover)",
    },
    whileTap: { scale: 0.985 },
    transition: { duration: 0.18, ease: "easeOut" },
    className: cardClass,
  };

  // List layout: one scannable row per listing. Everything the tile stacks —
  // status, origin, warnings, traffic — moves onto a single wrapping badge
  // line, and the price/CTA pair sits at the end of the row where the eye
  // lands after the title.
  const body = list ? (
    <motion.button {...motionProps}>
      <span className="relative size-16 sm:size-20 shrink-0 overflow-hidden rounded-tile bg-bg-sunken">
        {photo}
      </span>
      <span className="min-w-0 flex-1 flex flex-col gap-1.5">
        <span className="font-semibold text-sm text-ink line-clamp-2">
          {l.title || item.title || "(untitled)"}
        </span>
        {/* The row has the width the tile does not: where the listing sits in
            the seller's own Store, beside whatever the grid is sorted by. */}
        {(meta || l.store_category_name) && (
          <span className="text-12 text-ink-faint truncate">
            {[meta, l.store_category_name].filter(Boolean).join(" · ")}
          </span>
        )}
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* A live auction is one chip: status, format, bids and clock. Any
              other listing keeps its status, and — beside it, because it
              changes how the price beside it is read — its format: "Bid
              $0.99" on an auction is an opening bid, not a 99-cent item. */}
          {liveAuction ? (
            <AuctionChip bids={bids} bidsKnown={bidsKnown} high={overlay.high_bid}
              currency={overlay.bid_currency || l.currency} endsAt={endsAt} />
          ) : (
            <>
              {/* On a phone's row an offer says "live on eBay" by itself:
                  only a live eBay listing takes one, and the line under the
                  chips says to answer it there. Same reasoning as the
                  auction's single chip above, and the line it saves is the
                  difference between one listing on a small screen and two. */}
              <StatusBadge status={item.status}
                className={offers > 0 && live ? "max-desk:hidden" : undefined} />
              {showFormat && <FormatBadge listing={l} />}
            </>
          )}
          {/* Ahead of origin, staleness and traffic: those describe the
              listing, this one is a person waiting on the seller. */}
          {offers > 0 && (
            <OfferChip count={offers} top={metrics.top_offer}
              currency={metrics.offer_currency || l.currency}
              expiresAt={metrics.offer_expires_at} />
          )}
          {/* Not on a phone's row: it is one more chip on a line that wraps
              there, and what it means (which edits each kind allows) was
              only ever in its tooltip. The tile keeps it on its photo. */}
          {showOrigin && <OriginBadge item={item} className="max-desk:hidden" />}
          {stale && <StaleChip />}
          {needsInfo && <NeedsInfoChip title={needsInfoWhy} />}
          {/* After the blockers: they say what to fix, this says how far to
              trust the rest. */}
          {confidence && <ConfidenceChip level={confidence} />}
          <MarketplaceChips listing={l} status={item.status} showEbay={showEbayChip} />
          {/* A little tighter on a phone, where it shares one line with an
              offer at 320px instead of taking a line of its own. */}
          {(hasMetrics || watchers != null) && (
            <MetricsRow views={hasMetrics ? metrics.views : null} watchers={watchers}
              className="max-desk:gap-2.5" />
          )}
        </span>
        <PhoneNotes listing={l} status={item.status} showEbay={showEbayChip}
          offers={offers} expiresAt={metrics?.offer_expires_at} />
        {sold && (
          <SoldLines listing={l} soldFor={soldFor} knownSale={knownSale} discount={discount} />
        )}
        {live && sale && <SaleLine sale={sale} listing={l} />}
        {/* Phone: the price/CTA column would squeeze the badge line into one
            chip per row, so it folds into the content instead — wrapping
            rather than clipping, the next step at its end, and room at its
            right for the card's ⋯, which sits on this line (see below). */}
        <span className={cn(
          "flex desk:hidden flex-wrap items-center gap-x-2.5 gap-y-1 min-h-9",
          hasMenu && "pr-10")}>
          {price}
          <CtaHint status={item.status} className="whitespace-nowrap ml-auto" />
        </span>
      </span>
      <span className="hidden desk:flex shrink-0 flex-col items-end gap-1.5 pl-1">
        {price}
        <CtaHint status={item.status} className="whitespace-nowrap" />
      </span>
    </motion.button>
  ) : (
    <motion.button {...motionProps}>
      <div className="aspect-[4/3] bg-bg-sunken relative overflow-hidden">
        {photo}
        {/* The status and, when a buyer is waiting, the offer — one wrapping
            row so the offer chip never lands under the delete/end buttons in
            the opposite corner (which is what the pr-* allowance is for).
            The bottom-left corner keeps stale/needs-info: a live listing can
            be all three at once. */}
        <div className={cn(
          "absolute top-3 left-3 right-3 flex flex-wrap items-start gap-1.5 pr-16",
          // The tick sits in this corner (see the checkbox below), so the
          // badges start after it rather than under it -- after its whole
          // 48px tap area on a phone.
          selectable && "pl-8 max-desk:pl-10",
        )}>
          {liveAuction ? (
            <AuctionChip bids={bids} bidsKnown={bidsKnown} high={overlay.high_bid}
              currency={overlay.bid_currency || l.currency} endsAt={endsAt}
              className="shadow-card" />
          ) : (
            <>
              <StatusBadge status={item.status} className="shadow-card" />
              {showFormat && <FormatBadge listing={l} className="shadow-card bg-card/95" />}
            </>
          )}
          {offers > 0 && (
            <OfferChip count={offers} top={metrics.top_offer}
              currency={metrics.offer_currency || l.currency}
              expiresAt={metrics.offer_expires_at} className="shadow-card" />
          )}
        </div>
        {stale && <StaleChip className="absolute bottom-3 left-3 shadow-card" />}
        {needsInfo && (
          <NeedsInfoChip title={needsInfoWhy}
            className="absolute bottom-3 left-3 shadow-card" />
        )}
        {showOrigin && (
          <OriginBadge item={item}
            className="absolute bottom-3 right-3 [&>span]:shadow-card [&>span]:bg-card/95 [&>span]:border [&>span]:border-line" />
        )}
      </div>
      <div className="p-4 flex flex-col gap-2 flex-1">
        <p className="font-semibold text-sm text-ink line-clamp-2">
          {l.title || item.title || "(untitled)"}
        </p>
        {meta && <p className="text-12 text-ink-faint -mt-1">{meta}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 empty:hidden">
          {(hasMetrics || watchers != null) && (
            <MetricsRow views={hasMetrics ? metrics.views : null} watchers={watchers} />
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
          {/* In the body, not on the photo: the photo's corners already
              hold the status and the needs-info / review chip, and on a
              phone-width tile a third would sit on top of one of them. */}
          {confidence && <ConfidenceChip level={confidence} />}
          <MarketplaceChips listing={l} status={item.status} showEbay={showEbayChip} />
        </div>
        <PhoneNotes listing={l} status={item.status} showEbay={showEbayChip}
          offers={offers} expiresAt={metrics?.offer_expires_at} />
        {details && <FactRows item={item} />}
        {sold && (
          <SoldLines listing={l} soldFor={soldFor} knownSale={knownSale} discount={discount}
            className="flex-col items-start" />
        )}
        {live && sale && <SaleLine sale={sale} listing={l} />}
        <div className="mt-auto flex items-center justify-between gap-2">
          {price}
          <CtaHint status={item.status} />
        </div>
      </div>
      {/* Room at the foot of the tile for the Quick edit strip, which is
          laid over it from outside the button (see below). */}
      {onQuickEdit && <span aria-hidden className="block h-10 touch:h-12 shrink-0" />}
    </motion.button>
  );

  return (
    <div className={cn("relative group", list && "flex items-center gap-2", className)}>
      {body}
      {/* The photo's own control — rotate, in its bottom-right corner. A
          sibling of the card button like every other control here (a button
          inside a button is invalid HTML and drops out of the tab order),
          laid over the card in a box the exact shape of the photo — the
          card's width, inside its border, at the photo's 4:3 — so
          "bottom-right of the photo" is a place the wrapper can name without
          knowing how tall the photo is. The box itself lets clicks through to
          the card; the control takes its own back. */}
      {!list && rotateButton && (
        <div className="absolute inset-x-px top-px aspect-[4/3] z-10 pointer-events-none max-desk:hidden">
          {rotateButton}
        </div>
      )}
      {/* The Quick edit strip along the tile's foot: part of the card to the
          eye, a sibling of the card button to the document, like every other
          control here. It sits over the room the button leaves for it, so
          nothing on the card is ever under it. */}
      {!list && quickEditProps && (
        <button
          {...quickEditProps}
          className={cn(
            "absolute inset-x-px bottom-px z-10 h-10 touch:h-12 flex items-center gap-1.5 px-4",
            "rounded-b-[calc(var(--radius-card)-1px)] border-t border-line/70",
            "text-12 font-semibold cursor-pointer transition-colors duration-150",
            quickEditOpen
              ? "text-blue-ink bg-blue-soft/60"
              : "text-ink-secondary hover:text-blue-ink hover:bg-bg-sunken/70",
          )}
        >
          <Pencil size={13} aria-hidden />
          Quick edit
          <ChevronDown size={15} aria-hidden
            className={cn("ml-auto transition-transform duration-150",
              quickEditOpen && "rotate-180")} />
        </button>
      )}
      {/* The tick that puts this listing into a bulk action. Standing, not a
          mode: it is on the card from the moment the grid offers bulk
          actions, so picking three drafts to merge costs three clicks rather
          than a button press, three clicks and a way back out. A sibling of
          the card button (never nested — a button inside a button is invalid
          HTML and drops out of the tab order), so ticking and opening are
          separate actions and neither is ever an accident: the checkbox
          ticks, the card opens. Opposite corner from the card's own buttons,
          which it shares the tile with. */}
      {/* On a phone the label is the 48px tap area, laid over the photo's
          corner (the tile's, and the row's, whose photo sits at its top
          there), with the chip drawn in the middle of it. A desktop keeps
          the chip it had: on the tile's corner, or before the row. */}
      {selectable && (
        <label
          title="Select this listing for a bulk action"
          className={cn(
            "z-10 flex items-center justify-center cursor-pointer",
            list
              ? "shrink-0 order-first pl-0.5 max-desk:absolute max-desk:top-0 max-desk:left-0 max-desk:size-12 max-desk:pl-0"
              : "absolute top-2.5 left-2.5 max-desk:top-0 max-desk:left-0 max-desk:size-12",
          )}
        >
          <span className={cn(
            "flex items-center rounded-md",
            list
              ? "max-desk:p-1 max-desk:bg-card/90 max-desk:backdrop-blur max-desk:border max-desk:border-line max-desk:shadow-card"
              : "p-1 bg-card/90 backdrop-blur border border-line shadow-card",
          )}>
            <input
              type="checkbox"
              checked={!!selected}
              onChange={() => onSelect?.(item.id)}
              aria-label={`Select "${l.title || item.title || "this listing"}"`}
              className="size-4 touch:size-5 accent-(--brand-blue) cursor-pointer"
            />
          </span>
        </label>
      )}
      {actions && (
        <div className={cn(
          "z-10 flex items-center gap-1.5 max-desk:hidden",
          list ? "shrink-0" : "absolute top-3 right-3",
        )}>
          {actions}
        </div>
      )}
      {/* The phone's ⋯: on the tile, over the photo's top-right corner, where
          the round buttons were; on a row, at the end of its price line, as
          far from the tick and the title as the row allows. No z-index of
          its own, so the open menu stacks over the cards after this one. */}
      {hasMenu && (
        <div className={cn("absolute desk:hidden",
          list ? "bottom-1.5 right-1.5" : "top-1.5 right-1.5")}>
          <Menu label={`More actions: ${name}`} items={menuItems} size="iconSm"
            className={PHONE_MENU}
            triggerClassName={cn("touch:size-9",
              list ? "rounded-full"
                : "rounded-full bg-card/85 backdrop-blur border border-line shadow-card")}>
            <MoreHorizontal aria-hidden />
          </Menu>
        </div>
      )}
    </div>
  );
});
