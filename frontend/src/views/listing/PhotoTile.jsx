import { MoreHorizontal, Scissors, Trash2 } from "lucide-react";
import { cn, mediaUrl } from "@/lib/utils";

/* PhotoTile — one uploaded photo as a rounded card.
 *
 * The photo is the tile: tap it to open the studio, drag it (press and hold,
 * on a phone) to put it somewhere else in the order, arrow keys to move it
 * when focused. Laid over it are two small corner buttons and nothing else:
 * the bin, and "⋯", which opens the photo's options (Make main photo, Move
 * earlier, Move later, Edit, Delete -- PhotoOptionsDialog). The previous
 * tile carried rotate, "Main", ‹ › and a hover Edit as well, and on a phone
 * the six of them covered the picture they were about; but with the bin
 * alone, a finger that could not drag (a screen reader's, or one that
 * cannot hold still) had no way to reorder at all.
 *
 * The two corner buttons are drawn small and take a 48px tap (`hit-48`).
 * That only works if the tile does not clip them, so the rounding and the
 * clip are on the photo, not on the tile: a grown tap area that reaches past
 * the photo's edge still belongs to its button. They are solid chips, not
 * glass: a bin drawn on whatever the photo happens to be behind it is a bin
 * that disappears on a grey jumper.
 *
 * The drag itself lives in useDragReorder, owned by the grid; this tile just
 * takes the handlers it is given. The first photo is the eBay gallery shot,
 * and a ring plus the "Main" badge is how the grid says so.
 */

// The corner buttons: 28px drawn for a mouse (the desktop grid's tiles are
// about 75px, and two bigger chips met in the middle), 36px under a finger
// with a 48px tap. Icon in ink-secondary on the card colour is over 6:1 in
// both themes, whatever the photo is.
const chip = cn(
  "hit-48 absolute top-1 z-10 grid place-items-center size-7 touch:size-9 rounded-full",
  "bg-card border border-line-control text-ink-secondary shadow-card cursor-pointer",
  "transition-colors duration-150 hover:text-ink",
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-blue",
);

export function PhotoTile({
  sessionId, name, version, index, total, onDelete, onEdit, onOptions,
  dragProps, lifted, wasDrag, cut = false,
}) {
  const isMain = index === 0;
  const n = index + 1;
  const label = `Photo ${n} of ${total}${isMain ? ", the main photo" : ""}`
    + `${cut ? ", background removed" : ""}. `
    + `Enter to edit${total > 1 ? ", arrow keys to move" : ""}`;

  return (
    <div
      {...dragProps}
      data-photo-tile
      className={cn(
        "relative aspect-square select-none transition-opacity duration-150",
        // The slot a lifted photo came from: the ghost under the finger is
        // the photo, this is where it will land if nothing else is chosen.
        lifted && "opacity-30",
      )}
    >
      <button
        type="button"
        onClick={(e) => {
          // The release that ends a drag is also a click; it is not an ask
          // to open the studio.
          if (wasDrag?.()) { e.preventDefault(); return; }
          onEdit?.();
        }}
        aria-label={label}
        className={cn(
          "block size-full rounded-tile overflow-hidden border bg-bg-sunken cursor-pointer",
          "focus:outline-none focus-visible:ring-2 focus-visible:ring-blue focus-visible:ring-inset",
          "[-webkit-touch-callout:none]",
          isMain ? "border-blue/60 ring-1 ring-blue/30" : "border-line",
          lifted && "border-dashed border-blue",
        )}
      >
        <img
          src={`${mediaUrl(sessionId, name)}?v=${version}`}
          alt=""
          // A listing may carry up to MAX_PHOTOS (24) of these, and the Photos
          // card mounts them all at once. Without this the editor opens by
          // fetching and decoding every one, on a phone, before the seller
          // has scrolled to the second row.
          loading="lazy"
          draggable={false}
          className="size-full object-cover pointer-events-none [-webkit-touch-callout:none]"
        />
      </button>
      {/* Delete — always visible, no hover needed (works on touch). Marked so
          a press on it never starts a drag. It can be undone: the editor's
          delete offers Undo rather than asking first. */}
      <button
        type="button"
        data-no-drag
        onClick={onDelete}
        aria-label={`Delete photo ${n}`}
        title="Delete photo"
        className={cn(chip, "left-1 hover:text-error-ink")}
      >
        <Trash2 size={15} aria-hidden />
      </button>
      {/* Everything else that can be done to this photo without dragging it. */}
      <button
        type="button"
        data-no-drag
        onClick={onOptions}
        aria-label={`Options for photo ${n}`}
        aria-haspopup="dialog"
        title="Move, make main, edit or delete"
        className={cn(chip, "right-1")}
      >
        <MoreHorizontal size={17} aria-hidden />
      </button>
      {isMain && (
        <span className="absolute bottom-1.5 left-1.5 z-10 px-2.5 py-0.5 rounded-full
          bg-blue text-on-accent font-display text-12 font-bold shadow-card
          pointer-events-none">
          Main
        </span>
      )}
      {/* A photo the queue cut out on this device. A cutout is judged by eye
          and nowhere else, so the grid says which ones to look at; the name
          of the photo button says it too, and the options offer the photo as
          shot. */}
      {cut && (
        <span
          aria-hidden
          title="Background removed"
          className="absolute bottom-1.5 right-1.5 z-10 grid place-items-center size-6 rounded-full
            bg-card border border-line-control text-ink-secondary shadow-card pointer-events-none"
        >
          <Scissors size={13} />
        </span>
      )}
    </div>
  );
}
