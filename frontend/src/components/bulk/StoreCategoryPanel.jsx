import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Select } from "@/components/ui/fields";
import { useStoreCategories } from "@/lib/useStoreCategories";
import { cn } from "@/lib/utils";
import { PanelActions, PanelFrame, useInSheet, useSubmitOnce } from "./sheet";
import { isTouchScreen } from "./useScreen";

/* "Move N listings to [ Vintage Tees ▾ ]" — the shelf a bulk move needs,
 * under the selection bar like the other bulk amounts.
 *
 * Real shelves only: an eBay revise has no way to send a listing back to the
 * store's top level (an empty StoreCategoryID is read as "leave it", and 0
 * means "top level" only on a create), so the choice is never offered.
 *
 * The picker takes focus by itself only with a mouse: on a touch screen a
 * select that focuses itself throws the system picker over the panel before
 * the seller has read what it is for. */
export function StoreCategoryPanel({ count, busy, onSubmit, onCancel }) {
  const { categories, checked, store } = useStoreCategories();
  const [id, setId] = useState("");
  const [touch] = useState(isTouchScreen);
  const sheet = useInSheet();
  const submitOnce = useSubmitOnce(onSubmit);
  const shelf = categories.find((c) => String(c.id) === id);
  const ready = !!shelf;

  let body;
  if (checked === undefined) {
    body = <p className="text-13 text-ink-secondary">Reading your eBay Store’s categories…</p>;
  } else if (checked === false) {
    body = (
      <p className="text-13 text-ink-secondary">
        We couldn’t read your eBay Store’s categories just now — try again in a moment.
      </p>
    );
  } else if (!store || !categories.length) {
    body = (
      <p className="text-13 text-ink-secondary">
        This account has no eBay Store categories.
      </p>
    );
  } else {
    body = (
      <label className="flex flex-wrap items-center gap-2 text-13 font-semibold text-ink">
        Move {count === 1 ? "it" : `all ${count}`} to
        <Select aria-label="Store category" value={id} autoFocus={!sheet && !touch}
          onChange={(e) => setId(e.target.value)}
          className={cn("h-9 w-64 max-w-full text-sm touch:h-12 touch:text-15", sheet && "w-full")}>
          <option value="" disabled>Pick a store category…</option>
          {categories.map((c) => (
            <option key={c.id} value={String(c.id)}>
              {c.level > 1 ? `${" ".repeat(c.level - 1)}${c.name}` : c.name}
            </option>
          ))}
        </Select>
      </label>
    );
  }

  return (
    <PanelFrame>
      {body}
      <PanelActions className={cn(!sheet && "mt-3")}>
        <Button variant="primary" size={sheet ? "md" : "sm"} loading={busy}
          disabled={busy || !ready} onClick={() => submitOnce(shelf)}>
          {ready ? `Move ${count} to “${shelf.name}”` : `Move ${count}`}
        </Button>
        <Button variant="ghost" size={sheet ? "md" : "sm"} disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </PanelActions>
    </PanelFrame>
  );
}
