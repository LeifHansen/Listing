import { useEffect, useRef, useState } from "react";
import { AlertTriangle, FolderTree, Pencil } from "lucide-react";
import { patchJson, postJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { CategorySuggestList } from "./CategorySuggestList";
import {
  dismissDraftPatch, draftPatchFailures, trackDraftPatch, useDraftWork,
} from "./draftPatches";

/* Compact category display + changer for draft cards (the drafts grid, the
   dashboard's recent strip, the listings manager). A wrong AI category pick
   is easy to miss on a card that only shows
   title and price, and expensive once published — so the category sits on
   the card face, one tap from being fixed. Suggestions come from the same
   /api/category-suggestions endpoint as the editor's picker; choosing one
   hands {category_id, category_suggestion} to the parent, which owns
   persistence. */
function CategoryQuickPick({ listing, onPick, saving }) {
  const l = listing || {};
  const [open, setOpen] = useState(false);
  const [sugg, setSugg] = useState(null); // null | {loading} | {items} | {error}
  const lineRef = useRef(null);
  const listRef = useRef(null);

  // The keyboard follows the swap. The line is a button that leaves the
  // screen when it is pressed, and the matches leave when one is picked; the
  // focus used to go with them, to the page, so a keyboard or a screen
  // reader was dropped at the top of the screen (ED-05's complaint about the
  // editor, here on the card a blocker opens this from). Into the list when
  // it opens, so Escape and Tab start there; back to the line when it folds,
  // once the line takes focus again (it is off while a pick saves) and only
  // if nothing else has taken the focus by then.
  const wasOpen = useRef(false);
  const returning = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      listRef.current?.querySelector("button")?.focus({ preventScroll: true });
    }
    if (!open && wasOpen.current) returning.current = true;
    wasOpen.current = open;
    if (returning.current && !open && !saving) {
      returning.current = false;
      const at = document.activeElement;
      if (!at || at === document.body) lineRef.current?.focus({ preventScroll: true });
    }
  }, [open, saving]);

  const path = (l.category_suggestion || "").trim();
  const id = String(l.category_id ?? "").trim();
  // The leaf name reads better than a full "A > B > C" path at card width.
  const leaf = categoryLeaf(path);
  const label = leaf || (id ? `Category #${id}` : "No category — tap to pick");
  const missing = !id;

  const load = async () => {
    setOpen(true);
    setSugg({ loading: true });
    // Brand + title only — NOT the saved category text: that text is exactly
    // what's in doubt when someone reaches for this control, and feeding it
    // back in steers the search toward the same wrong branch.
    const query = [l.brand, l.title].filter(Boolean).join(" ").trim() || path;
    if (!query) {
      setSugg({ error: "Add a title first — category matches run on it." });
      return;
    }
    try {
      const res = await postJson("/api/category-suggestions", { query, limit: 5 });
      setSugg({ items: res.suggestions || [] });
    } catch (e) {
      setSugg({ error: `Couldn't fetch categories: ${e.message}` });
    }
  };

  const choose = (c) => {
    setOpen(false);
    onPick({
      category_id: String(c.category_id),
      category_suggestion: c.path || c.category_name,
    });
  };

  if (!open) {
    return (
      <button
        ref={lineRef}
        type="button"
        onClick={load}
        disabled={saving}
        aria-label={`Category: ${label} — change`}
        title={(path || label) + (id ? ` (#${id})` : "") + " — tap to change"}
        data-draft-field="category"
        className={cn(
          "w-full flex items-center gap-1.5 text-left text-13 rounded-input",
          // A finger's 48px on a phone; the 28px line it always was with a
          // mouse.
          "px-1 py-1 touch:min-h-12 touch:px-2 cursor-pointer transition-colors duration-150",
          "hover:bg-bg-sunken disabled:opacity-60",
          missing ? "text-warning-ink font-semibold" : "text-ink-secondary",
        )}
      >
        <FolderTree size={14} aria-hidden
          className={cn("shrink-0", missing ? "text-warning-ink" : "text-ink-faint")} />
        <span className="min-w-0 truncate">{saving ? "Saving…" : label}</span>
        <Pencil size={12} className="ml-auto shrink-0 text-ink-faint" aria-hidden />
      </button>
    );
  }

  // The list itself is shared with the editor's Category section
  // (CategorySuggestList), so a category picked on a card looks exactly
  // like one picked in the editor.
  return (
    <div ref={listRef}>
      <CategorySuggestList
        sugg={sugg}
        currentId={id}
        onChoose={choose}
        onClose={() => setOpen(false)}
        emptyText="No matches — edit the title in Review & List and try again."
      />
    </div>
  );
}


/* How a control on a draft card writes the SAVED draft — the category here,
   the format (DraftFormatEdit) and the price (DraftPriceEdit) beside it.

   The patch names the fields that changed and leaves everything else as
   stored: the copy a card holds is a summary from the last /api/listings
   load, and writing the whole of it back overwrites anything edited since
   (see main.patch_listing). Then the cache is refreshed, because the card
   reads what just changed — its Publish gate (no price, or an auction with
   no starting bid, is blocked) and the condition list that hangs off the
   category. `what` names the field in a sentence: "the category".

   Every PATCH goes through draftPatches, which is what a publish from the
   card waits on: a price typed on the card and committed by the very tap
   that publishes is saved BEFORE the publish reads the draft, and one the
   server refused stops the publish instead of going live without it.

   A refused edit is not a toast any more. A toast was gone in seconds while
   the box went on showing the number the server never took, so the card
   looked saved and the publish that followed used the old price. It is
   `failed` now, drawn under the control by UnsavedEdits with a Retry, and
   `save` resolves { ok } so a control that keeps its own text (the price
   box) can put the saved value back. */
export function useDraftPatch(item, what) {
  const { loadListings } = useApp();
  const [saving, setSaving] = useState(false);
  useDraftWork();
  const save = (patch, shown) => {
    setSaving(true);
    return trackDraftPatch(item.id, { patch, what, shown },
      () => patchJson(`/api/listings/${item.id}`, patch))
      .then(async (out) => {
        if (out.ok) await loadListings({ quiet: true });
        setSaving(false);
        return out;
      });
  };
  // A card has four of these controls, each with its own `what`; each shows
  // only the edits it made.
  const failed = draftPatchFailures(item.id).filter((f) => f.what === what);
  const retry = (f) => save(f.patch, f.shown);
  const dismiss = (f) => dismissDraftPatch(item.id, f.fields);
  return { saving, save, failed, retry, dismiss };
}

/* What a refused quick edit looks like, under the control it came from:
   what was not saved, the server's reason as words, and the two ways on —
   send it again, or let it go and keep what is saved. An alert, because the
   seller has just moved on to the next thing and this is news. */
export function UnsavedEdits({ failed, onRetry, onDismiss, saving, className }) {
  if (!failed || !failed.length) return null;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {failed.map((f) => (
        <div key={f.fields} role="alert"
          className="rounded-input border border-error/45 bg-error-soft px-2.5 py-2">
          <p className="flex items-start gap-1.5 text-13 font-semibold text-ink">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-error-ink" aria-hidden />
            <span className="min-w-0">Not saved: {f.shown}</span>
          </p>
          <p className="mt-0.5 text-12 leading-snug text-ink-secondary">{f.message}</p>
          <div className="mt-1.5 flex flex-wrap gap-3">
            <Button size="sm" variant="secondary" loading={saving}
              onClick={() => onRetry(f)}>
              Retry
            </Button>
            <Button size="sm" variant="ghost" disabled={saving}
              onClick={() => onDismiss(f)}>
              Discard
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** A category path as the seller reads it on the card: its last step. */
export const categoryLeaf = (path) => String(path || "").split(">")
  .map((s) => s.trim()).filter(Boolean).pop() || "";

/* The same control, wired to a SAVED listing — display, pick, patch, refresh.

   A wrong category is the AI misfire that costs most once it is published,
   and it is invisible on a card that shows a title and a price. So it sits on
   the face of every draft card there is: the drafts grid (which is also how
   a bulk batch is reviewed), the dashboard's recent cards and the listings
   manager. One component, so they cannot drift.
*/
export function DraftCategoryEdit({ item, className }) {
  const { saving, save, failed, retry, dismiss } = useDraftPatch(item, "the category");
  const pick = (patch) => save(patch,
    `category “${categoryLeaf(patch.category_suggestion) || `#${patch.category_id}`}”`);
  return (
    <div className={className}>
      <CategoryQuickPick listing={item.listing} onPick={pick} saving={saving} />
      <UnsavedEdits failed={failed} onRetry={retry} onDismiss={dismiss}
        saving={saving} className="mt-1.5" />
    </div>
  );
}
