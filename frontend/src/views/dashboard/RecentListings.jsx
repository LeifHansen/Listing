import { AlertTriangle, ArrowRight, Tags } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card, SectionHeader } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { ListingCardSkeleton } from "@/components/ui/Skeleton";
import { ListingsIllustration } from "@/components/ui/illustrations";
import { ListingCard } from "@/components/ListingCard";
import { isDraft } from "@/lib/listingsView";
import { DraftCategoryEdit } from "@/views/listing/CategoryQuickPick";
import { DraftFormatEdit } from "@/views/listing/FormatQuickPick";
import { DraftPriceEdit } from "@/views/listing/PriceQuickEdit";

/* Recent listings — the desktop's strip of four cards, with the inline
   category, format and price editors on a draft's card. A phone does not
   draw it: four full cards and three editors each were more than half the
   page there, and the List and Manage tabs are one tap away.

   The empty states say what is true and offer only what the screen does not
   already: starting a listing is Home's next-action button, so it is not
   repeated here as a second primary. */
export function RecentListings({
  recent, items, storeView, listingsState, unreachable, signedIn, metricsById,
  openListing, openListings, loadListings, askDelete, rotateListingPhoto,
}) {
  return (
    <section>
      <SectionHeader
        icon={Tags}
        title="Recent listings"
        // Where the strip's contents actually live. All is the whole store,
        // the archive included, so a seller whose every listing has sold
        // lands on their sales there rather than on "No listings yet".
        action={items.length > 0 && (
          <Button variant="ghost" size="sm"
            onClick={() => openListings("all")}>
            View all <ArrowRight aria-hidden />
          </Button>
        )}
      />
      {listingsState.loading && !listingsState.loaded ? (
        <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {[0, 1, 2, 3].map((i) => <ListingCardSkeleton key={i} />)}
        </div>
      ) : recent.length > 0 ? (
        <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-4">
          {recent.map((item) => (
            <div key={item.id} className="flex flex-col">
              <ListingCard className="h-full" item={item} onOpen={openListing} onDelete={askDelete}
                metrics={metricsById[item.id]}
                /* What it is, on the face of it. A draft says the same
                   things in the controls under its card. */
                details={!isDraft(item)}
                /* Rotate a draft's photo from here too — the same control
                   the drafts strip and the listings manager carry. */
                onRotate={isDraft(item) ? rotateListingPhoto : undefined} />
              {/* The category, on the face of the card and one tap from
                  being fixed — the same control the drafts strip and the
                  bulk queue carry. A wrong category is the AI misfire that
                  costs most once it's published (and it decides which
                  conditions eBay will even accept), so it is not something
                  to find only after opening the full editor. */}
              {isDraft(item) && <DraftCategoryEdit item={item} className="mt-1.5" />}
              {/* And how it sells — Buy It Now, auction, or both. Drafts
                  only: eBay does not let a live listing change format. */}
              {isDraft(item) && <DraftFormatEdit item={item} className="mt-1.5" />}
              {/* And what it asks. Whichever number the format above uses,
                  typed here instead of two screens away — with eBay's own
                  comps one tap behind it. */}
              {isDraft(item) && <DraftPriceEdit item={item} className="mt-1.5" />}
            </div>
          ))}
        </div>
      ) : unreachable ? (
        // Nothing could be read, so nothing is claimed — not "No listings
        // yet", and not "Log in", to a seller the app simply cannot reach.
        // The greeting panel above says what happened and offers the retry.
        <Card>
          <p className="text-sm text-ink-secondary">
            Your listings show here as soon as Thryft Shop answers.
          </p>
        </Card>
      ) : storeView.kind === "unavailable" ? (
        // Not the empty state: a read that failed is not evidence that the
        // seller has no listings, and this panel is the first thing they see.
        <Card>
          <p className="text-sm text-ink flex gap-2">
            <AlertTriangle size={16} className="text-warning-ink shrink-0 mt-0.5" aria-hidden />
            <span>{storeView.message}</span>
          </p>
          <Button variant="soft" size="sm" className="mt-3"
            onClick={() => loadListings()}>
            Try again
          </Button>
        </Card>
      ) : items.length > 0 ? (
        // A store whose every listing has sold. Same rule as the failed
        // read above: "No listings yet" is the wrong thing to say to a
        // seller who sold the lot. Point them at the archive their listings
        // actually went to.
        <Card className="p-0">
          <EmptyState
            illustration={ListingsIllustration}
            title="Everything's sold"
            action={
              <Button variant="soft" size="lg" onClick={() => openListings("inactive")}>
                View sales <ArrowRight aria-hidden />
              </Button>
            }
          />
        </Card>
      ) : (
        <Card className="p-0">
          <EmptyState
            illustration={ListingsIllustration}
            title="No listings yet"
            message={signedIn ? undefined : "Log in to keep your listings."}
          />
        </Card>
      )}
    </section>
  );
}
