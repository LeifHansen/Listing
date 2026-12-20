import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import { parseTypedPrice } from "./prices";

// One line's price, in a box the seller can type over. It shows the price
// the line will go out at — the seller's, once they have typed one, the
// lookup's until then — and says under it which, in words: "Suggested" for
// the lookup's number (it is read off what similar items sold for, not off
// the item), "Not sure" when the lookup said so itself, "if new" when it only
// found a shop price, and nothing found says where the price will come from
// instead. A typed price can be put back to the suggested one.
//
// On a phone the box is a fingertip tall and its input fills it, and Reset is
// a whole target of its own under it: the 13px link it was sat in the
// middle of a line a thumb could not hit without hitting the box above.
export function PriceBox({ index, inputId, typed, auto, unsure, found, locked, onChange }) {
  const parsed = parseTypedPrice(typed);
  const invalid = Number.isNaN(parsed);
  const edited = parsed !== undefined && !invalid
    && (!auto || Math.abs(parsed - auto.price) >= 0.005);
  const autoText = auto ? auto.price.toFixed(2) : "";
  const noteId = `${inputId}-note`;

  let note = null;
  if (invalid) {
    note = <span className="text-12 font-semibold text-error-ink">Not a price</span>;
  } else if (edited) {
    note = (
      <span className="flex items-center text-12 text-ink-secondary">
        Your price
        {auto && (
          <>
            <span aria-hidden className="px-1">·</span>
            <button type="button" onClick={() => onChange(undefined)}
              aria-label={`Reset item ${index + 1} to the suggested price`}
              className="font-semibold text-blue-ink cursor-pointer hover:underline
                touch:min-h-12 touch:px-3 touch:-mr-3">
              Reset
            </button>
          </>
        )}
      </span>
    );
  } else if (auto && unsure) {
    note = (
      <span className="inline-flex items-center gap-1 text-12 font-semibold text-warning-ink">
        <AlertTriangle size={11} strokeWidth={2.5} aria-hidden />
        Not sure
      </span>
    );
  } else if (auto?.ifNew) {
    note = <span className="text-12 text-ink-secondary">Suggested · if new</span>;
  } else if (auto) {
    note = <span className="text-12 text-ink-secondary">Suggested</span>;
  } else if (found) {
    // Asked and answered, with no price in the answer.
    note = <span className="text-12 text-ink-faint">From similar eBay listings</span>;
  }

  return (
    <div className="flex flex-col items-end gap-0.5">
      {/* The whole box is the input's label, so a tap on its edge or on the
          "$" lands in the field rather than beside it. */}
      <label htmlFor={inputId} className={cn(
        "flex items-center gap-0.5 h-9 w-[6.75rem] touch:h-12 touch:w-[7.5rem]",
        "rounded-[10px] border bg-card px-2.5 cursor-text",
        "focus-within:ring-2 focus-within:ring-blue/30 focus-within:border-blue",
        invalid ? "border-error" : "border-line-control",
        locked && "opacity-60",
      )}>
        <span className="text-sm font-semibold text-ink-faint" aria-hidden>$</span>
        <input
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          enterKeyHint="done"
          value={typed !== undefined ? typed : autoText}
          placeholder={autoText || "Auto"}
          disabled={locked}
          aria-invalid={invalid || undefined}
          aria-describedby={note ? noteId : undefined}
          onChange={(e) => onChange(e.target.value)}
          className="min-w-0 w-full h-full bg-transparent text-right text-15 font-bold
            text-ink outline-none placeholder:font-semibold placeholder:text-ink-faint"
        />
        <span className="sr-only">{`Price for item ${index + 1}`}</span>
      </label>
      {note && <span id={noteId} className="contents">{note}</span>}
    </div>
  );
}
