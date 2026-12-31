import { motion } from "framer-motion";
import {
  ArrowLeft, ExternalLink, PackageCheck, RefreshCw, Save, Tag, X,
} from "lucide-react";
import { useApp } from "@/store";
import { cn, formatMoney, mediaUrl } from "@/lib/utils";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Field, InfoTip, Input } from "@/components/ui/fields";
import { TagPill } from "@/components/ui/badges";
import { LoadingOverlay } from "@/components/ui/AIStatus";
import { hasSalePrice, saleDiscount, saleProceeds, soldUnits } from "@/lib/sales";

/* SoldArchive — what the editor becomes once a listing has sold.
 *
 * A sold listing is a RECORD, not a draft. It is the app's only memory of
 * what one finished sale was, and eBay's item is over: there is nothing left
 * to edit onto it and nothing left to publish. Opening it in the full
 * workflow was the bug — a finished sale sat there reading "Ready to
 * publish", one tap from re-listing the thing that already sold.
 *
 * So this view is read-only about the ITEM, and keeps exactly two actions:
 *
 *  - the sale's own numbers (what it went for, what it cost) stay editable,
 *    because they are what the profit total is made of and eBay does not
 *    always report a sale amount;
 *  - "Relist as new listing" copies this listing into a fresh draft — the
 *    honest way to sell another one, leaving this record untouched.
 */

const dateLong = (iso) => {
  const t = Date.parse(iso || "");
  if (Number.isNaN(t)) return null;
  try {
    return new Date(t).toLocaleDateString(undefined, {
      year: "numeric", month: "long", day: "numeric",
    });
  } catch (e) {
    return new Date(t).toDateString();
  }
};

// One "label / value" cell in the sale summary.
function Fact({ label, value, tone, hint }) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0">
      <span className="text-12 font-semibold text-ink-secondary inline-flex items-center gap-1">
        {label}{hint && <InfoTip text={hint} />}
      </span>
      <span className={cn(
        "font-display text-lg font-bold tabular-nums truncate",
        tone === "success" ? "text-success-ink"
          : tone === "warning" ? "text-warning-ink" : "text-ink",
      )}>
        {value}
      </span>
    </div>
  );
}

// The photos as they were — no studio, no delete, no reorder. They may well
// be gone: selling purges a session's images to reclaim storage, and only
// eBay-hosted ones (imported listings) survive.
function ArchivePhotos({ sessionId, listing }) {
  const local = (listing.images || []).map((n) => mediaUrl(sessionId, n));
  const shots = local.length ? local : (listing.image_urls || []);
  if (!shots.length) {
    return (
      <p className="text-13 text-ink-secondary">
        Photos released after the sale — eBay still has them.
      </p>
    );
  }
  return (
    <div className="flex gap-2.5 overflow-x-auto pb-1">
      {shots.map((src, i) => (
        <img
          key={src}
          src={src}
          alt={`${listing.title || "Sold item"} — photo ${i + 1}`}
          loading="lazy"
          className="size-24 sm:size-28 rounded-tile object-cover border border-line shrink-0 bg-bg-sunken"
        />
      ))}
    </div>
  );
}

// What the record is: sold on eBay, when, and that it is kept as it was.
// Said, not hidden in a tooltip a finger cannot raise. One line beside the
// desktop title; on a phone the note takes its own line rather than
// wrapping to start with a stray "·".
function SoldLine({ soldOn, stacked = false, className }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1", className)}>
      <TagPill tone="green">
        <PackageCheck size={12} aria-hidden /> Sold on eBay
      </TagPill>
      {soldOn && <span className="text-13 text-ink-secondary">{soldOn}</span>}
      {stacked
        ? <span className="basis-full text-13 text-ink-secondary">Kept as it was when it sold.</span>
        : <span className="text-13 text-ink-secondary">· kept as it was when it sold</span>}
    </div>
  );
}

export function SoldArchive({ w }) {
  const { setSession, setView, openListings } = useApp();
  // The form is seeded from the stored record, so it already carries the
  // sale's own fields (sold_at, sold_quantity, view_url) alongside the two
  // money inputs below.
  const listing = w.form;
  const currency = w.form.currency || "USD";
  // What the buyer PAID, which is not the asking price: an accepted offer,
  // an auction close or a markdown all settle below it. Where eBay never
  // reported one, the ask stands in and every number here says "approx".
  const record = {
    ...listing,
    sold_price: w.form.sold_price === "" ? null : Number(w.form.sold_price),
    price: w.form.price === "" ? null : Number(w.form.price),
    purchase_price: w.form.purchase_price === "" ? null : Number(w.form.purchase_price),
  };
  const units = soldUnits(record);
  const known = hasSalePrice(record);
  const discount = saleDiscount(record);
  const proceeds = saleProceeds(record);
  const cost = record.purchase_price;
  const profit = (proceeds != null && cost != null) ? proceeds - cost * units : null;
  const soldOn = dateLong(listing.sold_at);
  const itemUrl = listing.view_url
    || (w.ebayListingId ? `https://www.ebay.com/itm/${w.ebayListingId}` : "");
  const exit = () => { setSession(null); setView("dashboard"); };

  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: "easeOut" }}
      className="flex flex-col gap-4"
      data-sold-archive=""
    >
      {w.aiBusy && <LoadingOverlay messages={w.aiBusy} />}

      {/* The record's header. On a phone it sticks under the status bar
          (flow-header) and is the only way back, so it is one short row:
          Back, the title, Exit. What the record is -- sold on eBay, when,
          kept as it was -- reads just under it and scrolls away with the
          page. All four stacked in the sticky row took 240px of a 568px
          screen and squeezed the title to two words a line. The desktop
          shell keeps the row it always had. */}
      <div className="flow-header flex items-center gap-2 desk:flex-wrap desk:gap-3">
        <Button variant="ghost" size="icon" className="desk:hidden"
          onClick={() => openListings("inactive")} aria-label="Back to sold listings">
          <ArrowLeft aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="text-lg sm:text-xl desk:text-2xl font-bold text-ink max-desk:line-clamp-2 max-desk:break-words desk:truncate">
            {listing.title || "Sold listing"}
          </h1>
          <SoldLine soldOn={soldOn} className="mt-1 max-desk:hidden" />
        </div>
        <div className="flex items-center gap-2 max-desk:hidden">
          <Button variant="ghost" onClick={() => openListings("inactive")}>
            <ArrowLeft aria-hidden /> Sold
          </Button>
          {/* Named by its words: a different spoken name ("Close this
              listing") is a button voice control cannot find by saying
              what it reads. */}
          <Button variant="ghost" onClick={exit}>
            <X aria-hidden /> Exit
          </Button>
        </div>
        <Button variant="ghost" size="icon" className="desk:hidden" onClick={exit}
          aria-label="Close this listing">
          <X aria-hidden />
        </Button>
      </div>
      <SoldLine soldOn={soldOn} stacked className="-mt-1 desk:hidden" />

      {/* What the sale was. */}
      <Card className="flex flex-col gap-5">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Fact
            label={units > 1 ? `Sold for (×${units})` : "Sold for"}
            value={(known ? "" : "≈ ") + (formatMoney(proceeds, currency) || "—")}
            tone="success"
            hint={known
              ? "What the buyer actually paid, as eBay reported it."
              : "eBay hasn't reported what this went for — showing the asking price. Correct it below and the profit total follows."}
          />
          <Fact label="Asking price" value={formatMoney(record.price, currency) || "—"}
            hint={discount
              ? `It went ${formatMoney(discount.amount, currency)} (${discount.percent}%) under the ask.`
              : "The price the listing carried."} />
          <Fact label="You paid" value={formatMoney(cost, currency) || "—"}
            hint="What the item cost you. Without it there's no profit to work out." />
          <Fact
            label="Profit"
            value={profit == null
              ? "—"
              : `${profit >= 0 ? "+" : "−"}${formatMoney(Math.abs(profit), currency)}`}
            tone={profit == null ? undefined : (profit >= 0 ? "success" : "warning")}
            hint="Sale minus what you paid, before eBay fees and shipping."
          />
        </div>

        {itemUrl && (
          <a
            href={itemUrl} target="_blank" rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 min-h-9 touch:min-h-12 px-3 -mx-3 rounded-button text-13 font-semibold text-blue-ink hover:underline hover:bg-bg-sunken w-fit"
          >
            View the sold listing on eBay <ExternalLink size={13} aria-hidden />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        )}
      </Card>

      {/* The two numbers a finished sale can still have wrong — and the only
          fields this view lets through. Everything else describes an item
          that is gone. */}
      <Card className="flex flex-col gap-4">
        <div>
          <h2 className="font-bold text-ink inline-flex items-center gap-2">
            <Tag size={16} className="text-blue-ink" aria-hidden /> Sale figures
          </h2>
        </div>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field
            label={`Sold for (${currency})`}
            help="Per item, before shipping."
          >
            <Input
              type="number" step="0.01" min="0" inputMode="decimal"
              placeholder={record.price != null ? String(record.price) : "0.00"}
              value={w.form.sold_price}
              onChange={(e) => w.set("sold_price", e.target.value)}
            />
          </Field>
          <Field
            label={`You paid (${currency})`}
            help="Per item."
          >
            <Input
              type="number" step="0.01" min="0" inputMode="decimal"
              placeholder="optional"
              value={w.form.purchase_price}
              onChange={(e) => w.set("purchase_price", e.target.value)}
            />
          </Field>
        </div>
        <div>
          <Button variant="secondary" onClick={w.saveSaleFigures}>
            <Save aria-hidden /> Save sale figures
          </Button>
        </div>
      </Card>

      {/* The item, as it was listed. Read-only on purpose. */}
      <Card className="flex flex-col gap-4">
        <h2 className="font-bold text-ink">How it was listed</h2>
        <ArchivePhotos sessionId={w.sessionId} listing={listing} />
        {listing.brand && (
          <p className="text-sm text-ink-secondary">
            <strong className="text-ink">Brand:</strong> {listing.brand}
          </p>
        )}
        {listing.description && (
          <p className="text-sm text-ink-secondary whitespace-pre-wrap line-clamp-6">
            {listing.description}
          </p>
        )}
        {(listing.item_specifics || []).some((s) => (s.value || "").trim()) && (
          <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-1.5 text-13">
            {listing.item_specifics.filter((s) => (s.value || "").trim()).map((s) => (
              <div key={s.name} className="flex gap-2 min-w-0">
                <dt className="text-ink-secondary shrink-0">{s.name}</dt>
                <dd className="text-ink font-medium truncate">{s.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </Card>

      {/* Got another one? That's a NEW listing — the sold record stays put. */}
      {/* Clear of the bottom of the screen the way the publish bar is
          (PublishBar.jsx explains `--bottom-chrome`): at a hand-measured
          offset the tab bar's raised centre button once sat over "Relist as
          new listing", so a tap there started a new listing instead. */}
      <div className="sticky bottom-[calc(var(--bottom-chrome)+0.75rem)] z-30 pt-1">
        <div className="rounded-card border-2 border-success/45 backdrop-blur shadow-float p-3.5 sm:p-4 bg-card/95 flex flex-col gap-3 sm:flex-row sm:items-center">
          <span className="flex items-center gap-3 min-w-0 flex-1">
            <span className="grid place-items-center size-10 rounded-full shrink-0 bg-success-soft text-success-ink">
              <PackageCheck size={20} aria-hidden />
            </span>
            <span className="min-w-0">
              <span className="block text-15 sm:text-base font-bold text-ink leading-tight">
                This one's sold
              </span>
            </span>
          </span>
          <Button variant="primary" size="lg" className="shrink-0" onClick={w.relist}>
            <RefreshCw aria-hidden /> Relist as new listing
          </Button>
        </div>
      </div>
    </motion.div>
  );
}
