import { Loader2 } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { dollars, googlePrice, LineFace } from "./AiNotesStep";

/* An approved line, while the AI writes its listing.
 *
 * The review screen does not hand over to another screen when the seller
 * approves it: each line stays where it is and becomes its draft there. This
 * is the line in between — the same thumb, name and price it was approved
 * with, and nothing left on it to press.
 *
 * `row` is one of the job's `drafting_items` ({ gi, key, name, photo, and
 * price when the seller typed one }); `entry` is Google's answer for it.
 * `writing` is off where something else on the screen says what is going on
 * (the uploader's single item, under its own progress mark).
 */
export function WritingLine({ row, entry, writing = true }) {
  const auto = googlePrice(entry);
  const price = dollars(row.price ?? auto?.price);
  const title = (entry?.status === "done" && (entry.identified || "").trim())
    || row.name || `Item ${row.gi + 1}`;
  return (
    <Card className="flex items-center gap-3 px-4 py-3">
      <LineFace index={row.gi} thumb={row.photo} title={title}
        line={writing && (
          <span className="inline-flex items-center gap-1.5">
            <Loader2 size={13} className="animate-spin text-blue shrink-0" aria-hidden />
            Writing the listing…
          </span>
        )} />
      {price && (
        <span className="ml-auto shrink-0 text-right text-[15px] font-bold text-ink">
          {price}
          {row.price === undefined && auto?.ifNew && (
            <span className="block text-[11.5px] font-normal text-ink-faint">if new</span>
          )}
        </span>
      )}
    </Card>
  );
}
