import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  BookmarkPlus, ChevronDown, SlidersHorizontal, X,
} from "lucide-react";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Popover } from "@/components/ui/Popover";
import { CategoryChecklist } from "@/components/CategoryChecklist";
import { SortMenu } from "@/components/SortMenu";
import { SavedViewsMenu } from "@/components/SavedViewTabs";
import { useNarrowScreen } from "@/components/bulk/useScreen";
import { Field, Input, Toggle } from "@/components/ui/fields";
import { CONDITIONS, conditionLabel } from "@/lib/conditions";
import { FORMAT_CHIP_LABELS } from "@/lib/listingFormat";
import {
  AGE_CHOICES, FORMAT_CHOICES, INTEREST_CHOICES, MAX_SAVED_VIEWS, PHOTO_CHOICES,
  SALE_CHOICES, VIEW_NAME_MAX, activeFilterCount, clearFilter, filterChips, isEmptyFilters,
} from "@/lib/listingFilters";
import { optionNamer } from "@/lib/categoryOptions";
import { cn } from "@/lib/utils";

/* The filter bar over the listings grid, and the saved views beside it.
 *
 * Every decision this makes about WHICH listings survive lives in
 * lib/listingFilters — this file is the controls and nothing else, so the
 * grid, its count and its empty state cannot end up disagreeing about what
 * is showing.
 *
 * Three rows, each of which earns its space or isn't drawn:
 *
 *   1. The Filters button (badged with how many dimensions are narrowing),
 *      the two category quick-pickers (from small screens up — on a phone
 *      they live in the filters), the Sort menu, on a phone the saved views,
 *      and at the right end whatever the caller passes as `trailing` (the
 *      Manage tab puts its where-it-lives control there, so every control
 *      that shapes the list is on one line). The row WRAPS rather than
 *      scrolling sideways: a popover opened from a scrolling row is clipped
 *      by it.
 *   2. The filters themselves, when they are open.
 *   3. The chips for what's on, "Save view", and "Showing N of M".
 *
 * Row 2 is drawn two ways. From small screens up it is a panel in the page,
 * under the button. On a phone it is a sheet over the whole screen: as a
 * panel it was 1,400-1,700px of form pushed in above the grid, with "Clear
 * all" at the bottom of it and nothing saying how many listings matched
 * until the seller scrolled back up. The sheet keeps the groups apart, and
 * pins the two answers a seller is looking for -- how many listings this
 * leaves, and the way back to all of them -- at the bottom, where the thumb
 * is. The filters still apply as they are tapped, as they do in the panel:
 * the count on the button that closes the sheet is the grid it closes onto.
 *
 * The saved views sit with the lifecycle tabs (SavedViewTabs) from small
 * screens up: a view is a list to pick, which is what that row is for. On a
 * phone that row scrolls sideways and the views were off its end, out of
 * sight, so there they are a menu in row 1 instead.
 *
 * Row 3 is the one that has to exist. A filtered grid and an unfiltered one
 * look identical — fewer cards is also what an outage, a failed sync and a
 * deleted batch look like — so a cut list always says, on screen, that it was
 * cut and by what. The tab badges above deliberately keep counting the whole
 * tab: a tab badge is a claim about the tab, not about the filter, and moving
 * it would leave no number anywhere saying how big the store really is.
 */

/* One toggleable value in a multi-select row. `aria-pressed` rather than a
   checkbox because these behave as a set of switches with one label between
   them, and the pressed ones are the filter. Finger-sized under `touch:`:
   drawn at 44px, taking taps across 48. */
function ChipToggle({ on, onClick, children, title }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      title={title}
      className={cn(
        "shrink-0 inline-flex items-center gap-1 h-8 px-3 rounded-full text-13",
        "touch:h-11 touch:px-4 hit-48 bigtext:h-auto bigtext:min-h-11 bigtext:py-2",
        "font-semibold cursor-pointer transition-colors duration-150 border",
        on
          ? "bg-blue text-on-accent border-blue"
          : "bg-card text-ink-secondary border-line-control hover:text-ink hover:border-line-strong",
      )}
    >
      {children}
    </button>
  );
}

/* A labelled group of choices. The label names the group for a screen
   reader too: "Format, group" before "Auction, toggle button". */
function ChipRow({ label, note, children }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={`${id}-label`}
      aria-describedby={note ? `${id}-note` : undefined}
      className="flex flex-col gap-1.5 min-w-0">
      <span id={`${id}-label`} className="text-13 font-semibold text-ink">{label}</span>
      <div className="flex flex-wrap items-center gap-1.5 touch:gap-2">{children}</div>
      {note && (
        <span id={`${id}-note`} className="text-13 leading-snug text-ink-secondary">{note}</span>
      )}
    </div>
  );
}

/* "Store category ▾" with a count of what is ticked, opening the checklist.
   From small screens up only: on a phone the same list is a section of the
   filters, where it has the width to be read. */
function CategoryPicker({ label, options, selected, onToggle, onClear }) {
  const n = selected.length;
  return (
    <Popover
      label={label}
      className="hidden sm:inline-flex"
      buttonProps={{ variant: n ? "soft" : "ghost", size: "sm" }}
      trigger={(
        <>
          {label}
          {n > 0 && (
            <span className="font-display tabular-nums text-11 font-bold rounded-full bg-blue text-on-accent px-1.5 min-w-5 h-5 grid place-items-center">
              {n}
            </span>
          )}
          <ChevronDown aria-hidden />
        </>
      )}
    >
      <CategoryChecklist label={label} options={options} selected={selected}
        onToggle={onToggle} onClear={onClear} />
    </Popover>
  );
}

// The words under "Has watchers". They used to be the chip's `title`, which
// a finger cannot reach -- and they are the difference between this chip and
// "Offers or bids".
const WATCHERS_NOTE = "Watchers: listings eBay says somebody is watching — the ones Send offers reaches.";

/* `storeOptions` / `ebayOptions` are the category choices for the list the
   filters sit over (lib/categoryOptions), counted before the filters so the
   menus don't empty as things are ticked. `showStore` is false for a seller
   with no Store shelves and no listing on one — a picker with only "No store
   category" in it is a question with one answer. */
export function ListingFilters({
  shown, total, hasListings = true, trailing = null,
  storeOptions = [], ebayOptions = [], showStore = false, saleEvents = [],
}) {
  const {
    listingFilters: filters, setListingFilters, clearListingFilters,
    savedViews, saveListingView, user,
  } = useApp();
  const narrow = useNarrowScreen();

  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const nameBox = useRef(null);
  const fullId = useId();

  const count = activeFilterCount(filters);
  const names = useMemo(() => ({
    storeCategory: optionNamer(storeOptions),
    ebayCategory: optionNamer(ebayOptions),
    sale: optionNamer(saleEvents),
  }), [storeOptions, ebayOptions, saleEvents]);
  const chips = filterChips(filters, names);
  const empty = isEmptyFilters(filters);

  // A filter cleared from under an open name box leaves nothing worth saving,
  // so the box goes with it. Derived rather than an effect that puts `naming`
  // back: there is one source of truth for "is there a question to name", and
  // a second copy of it in state is a second copy that can be wrong.
  const showNameBox = naming && !empty;

  // The name box is the only thing the Save press was for; land in it.
  useEffect(() => { if (showNameBox) nameBox.current?.focus(); }, [showNameBox]);

  const set = (patch) => setListingFilters((cur) => ({ ...cur, ...patch }));
  const toggleIn = (key, value) => setListingFilters((cur) => ({
    ...cur,
    [key]: cur[key].includes(value)
      ? cur[key].filter((v) => v !== value)
      : [...cur[key], value],
  }));

  const submitName = async (e) => {
    e.preventDefault();
    setSaving(true);
    // The store toasts both refusals and the success — this only has to put
    // the box away when the view actually landed.
    const res = await saveListingView(name);
    setSaving(false);
    if (res?.ok) {
      setNaming(false);
      setName("");
    }
  };

  const views = savedViews.items;
  // On a phone the saved views are a menu in the first row (see above).
  const viewsMenu = narrow && user && views.length > 0 ? <SavedViewsMenu /> : null;

  // Nothing here belongs to a signed-out visitor: the views are account data
  // and the grid below is the sign-in prompt. Nor to an empty store — there
  // is nothing to narrow or order — unless a filter is already on, in which
  // case the controls are exactly what is needed to get back out.
  if (!user) return null;
  if (!hasListings && empty) {
    return trailing || viewsMenu
      ? <div className="flex flex-wrap items-center justify-end gap-2">{viewsMenu}{trailing}</div>
      : null;
  }

  // How many more views can be saved — said beside the button that would
  // fail, in words, rather than in a tooltip a finger cannot open.
  const full = views.length >= MAX_SAVED_VIEWS;
  const hasEbayCategories = ebayOptions.length > 1;

  // The text boxes: the app's own field size on a phone (48px, 16px text --
  // under 16px iOS zooms the page when one is focused), and the compact
  // panel's 40px with a mouse.
  const boxClass = narrow ? undefined : "h-10 text-sm touch:h-12 touch:text-15";

  const controls = (
    <>
      {(showStore || hasEbayCategories) && (
        <div className="grid sm:grid-cols-2 gap-4">
          {showStore && (
            <ChipRow label="Store category">
              <div className="w-full">
                <CategoryChecklist label="Store category" options={storeOptions}
                  selected={filters.storeCategory} limit={12}
                  onToggle={(id) => toggleIn("storeCategory", id)}
                  onClear={() => set({ storeCategory: [] })} />
              </div>
            </ChipRow>
          )}
          {hasEbayCategories && (
            <ChipRow label="eBay category">
              <div className="w-full">
                <CategoryChecklist label="eBay category" options={ebayOptions}
                  selected={filters.ebayCategory} limit={12}
                  onToggle={(id) => toggleIn("ebayCategory", id)}
                  onClear={() => set({ ebayCategory: [] })} />
              </div>
            </ChipRow>
          )}
        </div>
      )}

      <ChipRow label="Format">
        {FORMAT_CHOICES.map((f) => (
          <ChipToggle key={f} on={filters.format.includes(f)}
            onClick={() => toggleIn("format", f)}>
            {FORMAT_CHIP_LABELS[f]}
          </ChipToggle>
        ))}
      </ChipRow>

      <ChipRow label="Condition">
        {CONDITIONS.map((c) => (
          <ChipToggle key={c} on={filters.condition.includes(c)}
            onClick={() => toggleIn("condition", c)}>
            {conditionLabel(c)}
          </ChipToggle>
        ))}
      </ChipRow>

      <div className={cn("grid gap-3", narrow ? "grid-cols-2" : "sm:grid-cols-2 lg:grid-cols-4")}>
        <Field label="Brand" hint="contains" className={cn(narrow && "col-span-2")}>
          <Input value={filters.brand} placeholder="Nike" className={boxClass}
            onChange={(e) => set({ brand: e.target.value })} />
        </Field>
        <Field label="Category name" hint="contains" className={cn(narrow && "col-span-2")}>
          <Input value={filters.category} placeholder="Shirts" className={boxClass}
            onChange={(e) => set({ category: e.target.value })} />
        </Field>
        <Field label="Price from">
          <Input value={filters.priceMin} inputMode="decimal" placeholder="0"
            className={boxClass}
            onChange={(e) => set({ priceMin: e.target.value })} />
        </Field>
        <Field label="Price to">
          <Input value={filters.priceMax} inputMode="decimal" placeholder="Any"
            className={boxClass}
            onChange={(e) => set({ priceMax: e.target.value })} />
        </Field>
      </div>

      {(saleEvents.length > 0 || filters.sale) && (
        <ChipRow label="eBay sale">
          {SALE_CHOICES.map(([id, label]) => (
            <ChipToggle key={id || "any"} on={filters.sale === id}
              onClick={() => set({ sale: id })}>
              {label}
            </ChipToggle>
          ))}
          {filters.sale.startsWith("event:") && (
            <ChipToggle on onClick={() => set({ sale: "" })}>
              In: {names.sale(filters.sale.slice(6)) || "a sale"}
            </ChipToggle>
          )}
        </ChipRow>
      )}

      <ChipRow label="Buyer interest" note={narrow ? WATCHERS_NOTE : undefined}>
        {INTEREST_CHOICES.map(([id, label]) => (
          <ChipToggle key={id || "any"} on={filters.interest === id}
            onClick={() => set({ interest: id })}
            title={id === "watchers" && !narrow ? WATCHERS_NOTE : undefined}>
            {label}
          </ChipToggle>
        ))}
      </ChipRow>

      <ChipRow label="Photos">
        {PHOTO_CHOICES.map(([id, label]) => (
          <ChipToggle key={id} on={filters.photos === id}
            onClick={() => set({ photos: id })}>
            {label}
          </ChipToggle>
        ))}
      </ChipRow>

      <ChipRow label="Listed">
        {AGE_CHOICES.map(([id, label]) => (
          <ChipToggle key={id || "any"} on={filters.within === id}
            onClick={() => set({ within: id })}>
            {label}
          </ChipToggle>
        ))}
      </ChipRow>

      <Toggle
        checked={filters.needsWork}
        onChange={(on) => set({ needsWork: on })}
        label="Only listings that still need work"
        note="Missing a price, a category or photos."
      />
    </>
  );

  // What the sheet's main button says: the grid it closes onto.
  const showLabel = total == null ? "Done"
    : `Show ${shown} listing${shown === 1 ? "" : "s"}`;

  return (
    <div data-filter-bar="" className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant={count ? "soft" : "ghost"}
          size="sm"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-haspopup={narrow ? "dialog" : undefined}
        >
          <SlidersHorizontal aria-hidden /> Filters
          {count > 0 && (
            <span className={cn(
              "font-display tabular-nums text-11 font-bold rounded-full",
              "bg-blue text-on-accent px-1.5 min-w-5 h-5 grid place-items-center",
            )}>
              {count}
            </span>
          )}
        </Button>

        {showStore && (
          <CategoryPicker label="Store category" options={storeOptions}
            selected={filters.storeCategory}
            onToggle={(id) => toggleIn("storeCategory", id)}
            onClear={() => set({ storeCategory: [] })} />
        )}
        {hasEbayCategories && (
          <CategoryPicker label="eBay category" options={ebayOptions}
            selected={filters.ebayCategory}
            onToggle={(id) => toggleIn("ebayCategory", id)}
            onClear={() => set({ ebayCategory: [] })} />
        )}

        {/* From small screens up the order and the marketplace sit together
            at the row's right end. On a phone each is its own item, so the
            row wraps one control at a time instead of dropping the pair
            onto a line of its own at the far side. */}
        {narrow ? (
          <>
            <SortMenu />
            {viewsMenu}
            {trailing}
          </>
        ) : (
          <div className="ml-auto flex items-center gap-2">
            <SortMenu />
            {trailing}
          </div>
        )}
      </div>

      {!narrow && (
        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18 }}
              className="overflow-hidden"
            >
              <div className="rounded-card border border-line bg-card p-4 flex flex-col gap-4">
                {controls}
                <div className="flex justify-end pt-1">
                  <Button variant="ghost" size="sm" onClick={clearListingFilters}
                    disabled={empty}>
                    Clear all
                  </Button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      )}

      {narrow && (
        <Dialog open={open} onClose={() => setOpen(false)} title="Filters" fullOnMobile>
          {/* Its own card background, edge to edge: where a dialog's panel
              stops at the height of the screen and lets a long body run on
              past it, the groups must not be drawn over the page. */}
          <div className="flex flex-col gap-6 bg-card -mx-4 px-4">{controls}</div>
          {/* The two answers, pinned where the thumb is. The footer is part
              of the sheet's body rather than Dialog's own footer slot, so it
              stays put while the groups above it scroll under it. */}
          <div data-sheet-footer="" className={cn(
            "max-sm:sticky max-sm:bottom-0 z-10 -mx-4 mt-6 px-4 pt-3",
            "pb-[max(0.75rem,var(--safe-bottom))] -mb-5",
            "flex items-center gap-3 border-t border-line bg-card",
          )}>
            <Button variant="secondary" className="flex-1 min-w-0" onClick={clearListingFilters}
              disabled={empty}>
              {empty ? "No filters on" : `Clear all (${count})`}
            </Button>
            <Button variant="primary" className="flex-[1.4] min-w-0"
              onClick={() => setOpen(false)}>
              {showLabel}
            </Button>
          </div>
        </Dialog>
      )}

      {chips.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 touch:gap-x-3 touch:gap-y-2 text-12">
          {chips.map((c) => (
            <span key={c.key} className={cn(
              "inline-flex items-center gap-1 rounded-full bg-blue-soft text-blue-ink",
              "pl-2.5 pr-1 py-0.5 font-display text-xs font-semibold max-w-64 min-w-0",
              "touch:min-h-11 touch:pl-3.5 touch:text-13",
            )}>
              <span className="truncate">{c.label}</span>
              <button
                type="button"
                onClick={() => setListingFilters(clearFilter(filters, c.key))}
                aria-label={`Clear filter: ${c.label}`}
                className={cn(
                  "grid place-items-center size-5 shrink-0 rounded-full cursor-pointer hit-48",
                  "touch:size-9 text-blue-ink hover:bg-blue/15",
                )}
              >
                <X size={12} aria-hidden className="touch:size-4" />
              </button>
            </span>
          ))}
          <button type="button" onClick={clearListingFilters}
            className={cn(
              "text-ink-secondary hover:text-ink underline underline-offset-2 cursor-pointer",
              "hit-48 touch:min-h-11 touch:px-1 touch:text-13",
            )}>
            Clear all
          </button>
          {/* The count the tab badge above cannot give: that badge is the
              whole tab, this is what survived. Without it a filtered grid is
              indistinguishable from a store that lost something. */}
          {total != null && (
            <span className="text-ink-secondary tabular-nums touch:text-13">
              · Showing {shown} of {total}
            </span>
          )}

          {/* Offered only once there is a question to name — here, beside the
              chips that ARE the question. Saving a bare tab would make a pill
              that does nothing when pressed. */}
          {!showNameBox && (
            <span className="ml-auto inline-flex flex-wrap items-center justify-end gap-x-2">
              {full && (
                <span id={fullId} className="text-12 text-ink-secondary">
                  {MAX_SAVED_VIEWS} views saved — delete one to make room.
                </span>
              )}
              <Button variant="ghost" size="sm"
                onClick={() => setNaming(true)}
                disabled={full}
                aria-describedby={full ? fullId : undefined}>
                <BookmarkPlus aria-hidden /> Save view
              </Button>
            </span>
          )}
        </div>
      )}

      {showNameBox && (
        <form onSubmit={submitName} className="flex flex-wrap items-center gap-2">
          <Input
            ref={nameBox}
            value={name}
            maxLength={VIEW_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name this view"
            aria-label="Name this view"
            className={cn("w-48 max-w-full", !narrow && "h-9 text-sm touch:h-12 touch:text-15")}
          />
          <Button type="submit" variant="primary" size="sm" loading={saving}>
            Save
          </Button>
          <Button variant="ghost" size="sm"
            onClick={() => { setNaming(false); setName(""); }}>
            Cancel
          </Button>
        </form>
      )}
    </div>
  );
}
