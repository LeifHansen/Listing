import { Trash2 } from "lucide-react";
import { apiUrl } from "@/lib/platform";

// One item's photos, as a row of thumbs. The paused status carries up to
// eight URLs and the true count, so a pile of twelve shots says so instead of
// quietly showing eight.
//
// Each thumb carries its own delete, because this is the one moment a bad
// shot is free to drop: the photos are optimized and grouped and NOTHING has
// been drafted from them yet, so the blurred one, the one of the floor and
// the receipt that got swept up with the pile cost nothing here and cost a
// draft plus an edit anywhere later. The button is always visible rather than
// on hover — half these sellers are on a phone, where there is no hover and
// an invisible control is no control at all.
//
// On a phone the thumbs are bigger and each delete is a whole fingertip
// (48px), drawn as a smaller disc on the thumb's corner: a 24px bin on a
// 64px photo was a target a thumb scrolling the pile hit by accident, and
// the photo was gone at the tap. It still goes at the tap; the caller holds
// the removal behind an Undo (useRemovals.js).
//
// The last photo is different, and says so where it is. An item with none
// cannot be drafted at all, so the last one either takes the whole item with
// it -- `onDeleteLast`, which asks first -- or, where an item cannot be left
// out (the only item, the single upload), it stays, and the row says why.
export function PhotoRow({ item, deleted, onDelete, onDeleteLast }) {
  const all = item.photos || [];
  const photos = all.filter((src) => !deleted.has(src));
  // What the row is NOT showing. Counted off the item's true total with this
  // row's own deletions taken out, so a twelve-shot item that has just lost
  // one of its visible eight still says "+4 more" — the four it never showed
  // are still there, and only the deleted one is gone.
  const gone = all.length - photos.length;
  const hidden = Math.max(
    0, (item.photo_count || all.length) - gone - photos.length);
  const last = photos.length + hidden <= 1;
  const stuck = last && !onDeleteLast;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 touch:gap-3 flex-wrap">
        {photos.map((src, i) => (
          <div key={src} className="relative shrink-0">
            <img
              src={apiUrl(`${src}?v=1`)}
              alt=""
              loading="lazy"
              className="size-16 touch:size-20 rounded-[10px] object-cover border border-line"
              // Same as the batch screen's cards: a photo the volume has let go
              // must leave a gap, not a broken-image icon over the seller's item.
              onError={(e) => { e.currentTarget.style.display = "none"; }}
            />
            {onDelete && (
              <button
                type="button"
                onClick={() => (last ? onDeleteLast?.(src) : onDelete(src))}
                disabled={stuck}
                aria-label={stuck
                  ? `Remove photo ${i + 1} — not while it's the only one left`
                  : last ? `Remove photo ${i + 1} — the item goes with it`
                    : `Remove photo ${i + 1}`}
                title={stuck ? "Every item needs at least one photo" : undefined}
                className="group absolute -top-1 -left-1 grid place-items-center size-8
                  touch:-top-2 touch:-left-2 touch:size-12 rounded-full cursor-pointer
                  disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-blue"
              >
                <span aria-hidden
                  className="grid place-items-center size-6 touch:size-8 rounded-full
                    bg-card/90 backdrop-blur border border-line text-ink-faint shadow-card
                    transition-colors duration-150 group-hover:text-error-ink
                    group-hover:border-error/40 group-disabled:opacity-35">
                  <Trash2 size={12} className="touch:size-4" aria-hidden />
                </span>
              </button>
            )}
          </div>
        ))}
        {hidden > 0 && (
          <span className="text-xs font-semibold text-ink-faint px-1">
            +{hidden} more
          </span>
        )}
      </div>
      {onDelete && stuck && (
        <p className="text-12 text-ink-faint">
          Every item needs at least one photo, so the only one stays.
        </p>
      )}
    </div>
  );
}
