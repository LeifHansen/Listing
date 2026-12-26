import { useMemo } from "react";
import { Bookmark, Trash2 } from "lucide-react";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { Menu } from "@/components/ui/Menu";
import { useNarrowScreen } from "@/components/bulk/useScreen";
import { matchingViewId } from "@/lib/listingFilters";
import { cn } from "@/lib/utils";

/* The seller's saved views, as tabs beside the lifecycle tabs.
 *
 * A saved view is a name for a tab plus filters (plus, now, an order), so it
 * sits where the tabs are, after a divider — the way Shopify's admin keeps
 * saved views in the index's tab strip. That leaves the filter row for the
 * controls that make a cut, and puts the cuts already made where a seller
 * looks to pick a list.
 *
 * A neutral pressed state — blue is the lifecycle tab's — and the delete only
 * on the view that is showing: a row of bookmarks each with its own bin read
 * as a row of things to be careful of.
 *
 * Not on a phone. There the tabs row scrolls sideways and the views came
 * after five lifecycle tabs, off the end of it, with nothing to say they
 * were there. On a phone they are SavedViewsMenu, below, in the filter row:
 * one button that names the view on screen, or says "Views". */
function useViews() {
  const {
    user, savedViews, listingsTab, listingFilters, listingsSort,
    applyListingView, deleteListingView,
  } = useApp();
  const { confirm } = useToast();
  const views = savedViews.items;
  const showingId = useMemo(
    () => matchingViewId(views, listingsTab, listingFilters, listingsSort),
    [views, listingsTab, listingFilters, listingsSort]);

  const askDelete = async (view) => {
    if (await confirm({
      title: `Delete “${view.name}”?`,
      message: "The view is removed from every device. Your listings aren't "
        + "touched — a view is only a saved set of filters.",
      confirmLabel: "Delete view",
      danger: true,
    })) deleteListingView(view.id);
  };

  return { user, views, showingId, apply: applyListingView, askDelete };
}

export function SavedViewTabs() {
  const { user, views, showingId, apply, askDelete } = useViews();
  const narrow = useNarrowScreen();

  if (!user || !views.length || narrow) return null;

  return (
    <>
      <span aria-hidden className="shrink-0 w-px h-6 bg-line mx-1" />
      {views.map((v) => {
        const showing = v.id === showingId;
        return (
          <span key={v.id} className={cn(
            "shrink-0 inline-flex items-center rounded-full border transition-colors duration-150",
            showing
              ? "bg-bg-sunken border-line-strong"
              : "bg-card border-line hover:border-line-strong",
          )}>
            <button
              type="button"
              onClick={() => apply(v)}
              aria-pressed={showing}
              title={`Show “${v.name}”`}
              className={cn(
                "inline-flex items-center gap-1.5 h-9 pl-3 rounded-full touch:h-12 touch:pl-4",
                "text-13 font-semibold cursor-pointer max-w-52",
                showing ? "pr-1.5 rounded-r-none text-ink" : "pr-3.5 text-ink-secondary hover:text-ink",
              )}
            >
              <Bookmark size={13} aria-hidden className="shrink-0" />
              <span className="truncate">{v.name}</span>
            </button>
            {showing && (
              <button
                type="button"
                onClick={() => askDelete(v)}
                aria-label={`Delete the view “${v.name}”`}
                title={`Delete “${v.name}”`}
                className={cn(
                  "grid place-items-center size-9 pr-1 rounded-r-full cursor-pointer touch:size-12",
                  "text-ink-secondary hover:text-error-ink",
                )}
              >
                <Trash2 size={13} aria-hidden />
              </button>
            )}
          </span>
        );
      })}
    </>
  );
}

/* The same views on a phone: one menu in the filter row. The button names
 * the view the screen is showing, or says "Views" when it is showing none
 * of them; the list ticks the one that is on. Deleting is the menu's last
 * entry, for the showing view only -- the same rule as the tabs, and it asks
 * first, the same way. */
export function SavedViewsMenu({ className }) {
  const { user, views, showingId, apply, askDelete } = useViews();
  if (!user || !views.length) return null;
  const showing = views.find((v) => v.id === showingId);
  const items = views.map((v) => ({
    key: v.id,
    label: v.name,
    checked: v.id === showingId,
    onSelect: () => apply(v),
  }));
  if (showing) {
    items.push({
      key: "delete",
      label: `Delete “${showing.name}”…`,
      icon: <Trash2 aria-hidden />,
      danger: true,
      divider: true,
      onSelect: () => askDelete(showing),
    });
  }
  return (
    <Menu
      label={showing ? `View: ${showing.name}` : `Views: ${views.length} saved`}
      size="sm"
      variant={showing ? "soft" : "ghost"}
      align="left"
      className={cn("min-w-0 max-w-full", className)}
      triggerClassName="min-w-0 max-w-full"
      items={items}
    >
      <Bookmark aria-hidden />
      <span className="truncate">{showing ? showing.name : "Views"}</span>
    </Menu>
  );
}
