import {
  ArrowLeft, ArrowRight, Loader2, Pencil, Star, Trash2, Undo2,
} from "lucide-react";
import { cn, mediaUrl } from "@/lib/utils";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";

/* PhotoOptionsDialog — what can be done to one photo without dragging it.
 *
 * The grid reorders by carrying a photo, and that is a gesture some sellers
 * cannot make: a screen reader on a phone has no drag and no arrow keys, and
 * a press-and-hold is hard for a hand that shakes (WCAG 2.5.7). Every move
 * the drag can make is here as a button -- Make main photo, Move earlier,
 * Move later -- next to Edit and Delete, so the tile needs no more buttons
 * than the one that opens this.
 *
 * It stays open across moves, so "Move later" three times is three taps, and
 * says where the photo went in a line of its own: while a dialog is open the
 * page behind it is inert, so the grid's own announcement cannot be heard.
 * A button that does not apply (Move earlier on the first photo) is marked
 * aria-disabled rather than disabled, because a disabled button drops the
 * focus that was on it -- the seller who just pressed Move earlier into
 * first place would find themselves nowhere.
 */

function Action({ icon: Icon, children, off = false, busy = false, danger = false, onClick }) {
  return (
    <Button
      variant={danger ? "danger" : "secondary"}
      aria-disabled={off || undefined}
      aria-busy={busy || undefined}
      onClick={() => { if (!off && !busy) onClick(); }}
      className={cn(
        "w-full justify-start",
        "aria-disabled:opacity-50 aria-disabled:shadow-none aria-disabled:cursor-default",
      )}
    >
      {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Icon aria-hidden />}
      {children}
    </Button>
  );
}

export function PhotoOptionsDialog({
  open, onClose, sessionId, name, version, index, total, cut = false,
  status, restoring = false, onMove, onEdit, onDelete, onUseAsShot,
}) {
  const n = index + 1;
  const first = index === 0;
  const last = index >= total - 1;
  return (
    <Dialog open={open} onClose={onClose} title={`Photo ${n} of ${total}`}>
      <div className="flex items-center gap-3 mb-4">
        {name && (
          <img
            src={`${mediaUrl(sessionId, name)}?v=${version}`}
            alt=""
            className="size-16 shrink-0 rounded-tile border border-line object-cover bg-bg-sunken"
          />
        )}
        <p className="text-13 text-ink-secondary min-w-0">
          {first
            ? "This is the main photo: the one eBay shows first."
            : "The first photo is the main one: the one eBay shows first."}
          {cut && " Its background was removed on this device."}
        </p>
      </div>
      <div className="flex flex-col gap-2">
        <Action icon={Star} off={first} onClick={() => onMove(0)}>
          Make main photo
        </Action>
        <Action icon={ArrowLeft} off={first} onClick={() => onMove(index - 1)}>
          Move earlier
        </Action>
        <Action icon={ArrowRight} off={last} onClick={() => onMove(index + 1)}>
          Move later
        </Action>
        <Action icon={Pencil} onClick={onEdit}>Edit photo</Action>
        {cut && (
          <Action icon={Undo2} busy={restoring} onClick={onUseAsShot}>
            Use the photo as shot
          </Action>
        )}
        <Action icon={Trash2} danger onClick={onDelete}>Delete photo</Action>
      </div>
      <p role="status" aria-atomic="true" className="mt-3 min-h-5 text-13 text-ink-secondary">
        {status}
      </p>
    </Dialog>
  );
}
