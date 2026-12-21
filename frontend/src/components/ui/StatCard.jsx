import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/Skeleton";

// StatCard — one glanceable number with an icon chip. With `onClick` it
// becomes a real button (the dashboard tiles jump to the matching view).
//
// Two places for a control that belongs to the number, and neither of them
// inside the tile's button — nesting an interactive element in a button is
// invalid HTML and the inner control stops being clickable:
//
//   `footer`  under the number, on its own row (Home's sold-range picker).
//   `action`  beside the label, in the same row, wrapping under it when the
//             tile is too narrow for both (the admin overview's range).
//
// `action` used to sit in the tile's top-right corner, absolutely placed,
// with the label row padded to keep clear of it. The padding was a guess at
// the control's width: at 320 to 390px wide the picker sat on top of the
// "Sold" label, and the picker itself was an 81x27 control in 11px text that
// iOS zooms the page to read. A row that flows cannot overlap.
//
// `loading` draws the number and its line as placeholders. A tile counted
// off a store that has not answered yet has no number to show, and a zero in
// its place would be read as one.
const TONES = {
  blue: "bg-blue-soft text-blue-ink",
  green: "bg-green-soft text-success-ink",
  yellow: "bg-yellow-soft text-warning-ink",
  red: "bg-red-soft text-error-ink",
};

const SURFACE = "bg-card rounded-card border border-line shadow-card";
const LIFT = { y: -2, boxShadow: "var(--shadow-card-hover)" };

export function StatCard({
  icon: Icon, label, value, sub, tone = "blue", className, onClick, action,
  footer, loading = false,
}) {
  const below = footer ?? (onClick ? action : null);
  const beside = onClick ? null : action;

  const body = (
    <>
      <div className={cn("flex items-center gap-3", beside && "flex-wrap")}>
        <span className={cn("grid place-items-center size-10 rounded-[13px] shrink-0",
          TONES[tone] || TONES.blue)}>
          <Icon size={19} strokeWidth={2} aria-hidden />
        </span>
        <span className={cn("font-display text-13 font-semibold text-ink-secondary min-w-0",
          beside && "flex-1")}>
          {label}
        </span>
        {beside && <span className="shrink-0">{beside}</span>}
      </div>
      {loading ? (
        <>
          <Skeleton className="mt-3 h-7 w-20" />
          <Skeleton className="mt-2 h-3.5 w-3/4" />
          <span className="sr-only">Loading</span>
        </>
      ) : (
        <>
          <p className="font-display mt-3 text-28 leading-none font-bold text-ink tabular-nums break-words">
            {value}
          </p>
          {sub && <p className="mt-1.5 text-xs text-ink-faint">{sub}</p>}
        </>
      )}
    </>
  );

  // One surface: the tile itself is the button, or a plain block. A button
  // centres what it holds, so in a row of tiles stretched to the tallest one
  // (the sold tile, with its picker) the others' icons and numbers floated
  // down from the top; `flex flex-col` stacks them from the top instead.
  if (!below) {
    const Comp = onClick ? motion.button : motion.div;
    return (
      <Comp
        type={onClick ? "button" : undefined}
        onClick={onClick}
        whileHover={LIFT}
        whileTap={onClick ? { scale: 0.98 } : undefined}
        transition={{ duration: 0.18, ease: "easeOut" }}
        className={cn(SURFACE, "p-5 flex flex-col",
          onClick && "text-left w-full cursor-pointer", className)}
      >
        {body}
      </Comp>
    );
  }

  // A tile with a control under it: the surface is the wrapper, the button
  // is the part above the control, and the control is the button's sibling.
  return (
    <motion.div
      whileHover={LIFT}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className={cn(SURFACE, "flex flex-col", className)}
    >
      {onClick ? (
        <button type="button" onClick={onClick}
          className="flex flex-col text-left w-full cursor-pointer p-5 pb-3 rounded-t-card flex-1">
          {body}
        </button>
      ) : (
        <div className="p-5 pb-3 flex-1">{body}</div>
      )}
      <div className="px-5 pb-4">{below}</div>
    </motion.div>
  );
}
