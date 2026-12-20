import { ArrowUpDown } from "lucide-react";
import { useApp } from "@/store";
import { Menu } from "@/components/ui/Menu";
import { DEFAULT_SORT, SORTS, sortLabel } from "@/lib/listingSort";

/* An order's name with what it means under it. Beside the name, as the
 * menu's own hint, "Buyers waiting first, then newest changes" took the
 * whole row: "Recommended" was drawn 0px wide, and the hint ran past the
 * menu's edge and made a 320px page 370px wide (audit MG-07). Under the
 * name it wraps, whatever the menu does with hints. */
function Hinted({ label, hint }) {
  return (
    <span className="block whitespace-normal">
      {label}{" "}
      <span className="block text-12 font-medium text-ink-secondary">{hint}</span>
    </span>
  );
}

/* The Manage grid's order (lib/listingSort). The button always says which
 * order is on: "Sort: Newest listed" from small screens up, and the order's
 * name beside the sort arrows on a phone, where "Sort:" is the one word the
 * row can spare. It used to be the arrows alone there, with the order only
 * in the button's accessible name -- a phone showed a grid in some order
 * and no way to see which.
 *
 * The button is filled while anything other than the default is on — the
 * same "something is different from usual" signal the Filters button
 * gives. A long name is cut with an ellipsis rather than pushing the row
 * wider than the screen. */
export function SortMenu() {
  const { listingsSort, setListingsSort } = useApp();
  const name = sortLabel(listingsSort);
  return (
    <Menu
      label={`Sort: ${name}`}
      size="sm"
      variant={listingsSort === DEFAULT_SORT ? "ghost" : "soft"}
      className="min-w-0 max-w-full"
      triggerClassName="min-w-0 max-w-full"
      items={SORTS.map((s) => ({
        key: s.id,
        label: s.hint ? <Hinted label={s.label} hint={s.hint} /> : s.label,
        checked: s.id === listingsSort,
        onSelect: () => setListingsSort(s.id),
      }))}
    >
      <ArrowUpDown aria-hidden />
      <span className="truncate" data-sort-name="">
        <span className="hidden sm:inline">Sort: </span>{name}
      </span>
    </Menu>
  );
}
