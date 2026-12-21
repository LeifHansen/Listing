import { useId } from "react";
import { cn } from "@/lib/utils";

/* A row of mutually exclusive choices in one pill — "All · eBay · Etsy", or
 * "Listings · Sales".
 *
 * The chosen one is filled with the ink colour, not blue: blue is the
 * lifecycle tabs', and a second blue row made two kinds of tab look like
 * one. It used to be a sunken grey that differed from the card by 1.2:1, so
 * which one was chosen was a guess; a filled pill against an empty one says
 * it by shape and by a contrast no one has to squint at.
 *
 * Each choice is a finger's size on a touch screen (48px, or 44 drawn and 48
 * taken for the small one), and at a large text size the row wraps rather
 * than running off the screen (so the outer pill's corners are a fixed
 * 28px, round on one row and still round on two, not a stadium).
 *
 * `options`: [{ id, label, count, title }]. `count` (optional) is a small
 * number after the label. `title` is what a mouse gets on hover; a screen
 * reader gets it as the choice's description. */
export function Segmented({ options, value, onChange, label, size = "sm", className }) {
  const id = useId();
  return (
    <div role="group" aria-label={label}
      className={cn(
        "inline-flex flex-wrap items-center gap-0.5 max-w-full rounded-[1.75rem] border border-line",
        "bg-card p-0.5 shrink-0",
        className)}>
      {options.map((o) => {
        const chosen = value === o.id;
        const describedBy = o.title ? `${id}-${o.id}` : undefined;
        return (
          <button
            key={o.id}
            type="button"
            onClick={() => onChange(o.id)}
            aria-pressed={chosen}
            aria-describedby={describedBy}
            title={o.title}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-full font-semibold",
              "text-center leading-tight cursor-pointer transition-colors duration-150",
              size === "md"
                ? "min-h-9 px-4 py-1 text-14 touch:min-h-12 touch:min-w-12"
                : "min-h-8 px-3 py-1 text-12 hit-48 touch:min-h-11 touch:min-w-12",
              chosen ? "bg-ink text-bg" : "text-ink-secondary hover:bg-bg-sunken hover:text-ink",
            )}
          >
            {o.label}
            {o.count != null && o.count > 0 && (
              <span className="font-display tabular-nums text-11 font-bold rounded-full bg-blue text-on-accent px-1.5 min-w-5 min-h-5 grid place-items-center">
                {o.count}
              </span>
            )}
          </button>
        );
      })}
      {/* Out of the buttons, so a button's text is still only its label. */}
      {options.filter((o) => o.title).map((o) => (
        <span key={o.id} id={`${id}-${o.id}`} hidden>{o.title}</span>
      ))}
    </div>
  );
}
