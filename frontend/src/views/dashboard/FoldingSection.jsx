import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { readOpenSections, rememberSection } from "./sectionMemory";

/* A section of Home that a phone shows folded: one row that says what is in
   it, and opens on a tap.

   Insights and Suggestions are worth having and not worth scrolling past
   every morning, so on a phone they start folded. Opening one is the seller
   saying they want it there, so it is remembered — per account
   (./sectionMemory), so a phone handed to somebody else does not open the
   last seller's choices for them.

   The row is a real disclosure: a button inside the section's heading, with
   `aria-expanded` and the region it controls, so a screen reader hears
   "Suggestions, 3, collapsed, button" and can find it by heading. Folded
   content is not drawn at all — a folded section costs the phone nothing. */
export function FoldingSection({ id, title, icon: Icon, count, summary, children, className }) {
  const { user } = useApp();
  const uid = user?.id ?? null;
  const [state, setState] = useState(() => ({ uid, open: !!readOpenSections(uid)[id] }));
  // Another account (or a sign-in): its own choice, read afresh. Adjusted
  // during render rather than in an effect, so the previous seller's open
  // sections are never drawn for a frame under the next one's name.
  if (state.uid !== uid) setState({ uid, open: !!readOpenSections(uid)[id] });
  const open = state.uid === uid ? state.open : false;
  const regionId = useId();

  const toggle = () => {
    const next = !open;
    setState({ uid, open: next });
    rememberSection(uid, id, next);
  };

  return (
    <section className={className}>
      <h2 className="m-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? regionId : undefined}
          onClick={toggle}
          className={cn(
            "w-full min-h-16 flex items-center gap-3 px-4 py-3 text-left cursor-pointer",
            "bg-card border border-line rounded-card shadow-card",
            "hover:border-line-strong transition-colors",
          )}
        >
          {Icon && (
            <span className="grid place-items-center size-10 rounded-[12px] bg-blue-soft text-blue-ink shrink-0">
              <Icon size={19} strokeWidth={2} aria-hidden />
            </span>
          )}
          <span className="flex-1 min-w-0">
            {/* Wraps, so at a large text size on a small phone the count goes
                under the name instead of out past the card's edge. */}
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 break-words text-17 font-bold leading-tight text-ink">{title}</span>
              {count > 0 && (
                <span className="grid place-items-center font-display tabular-nums text-15 font-bold rounded-full bg-bg-sunken px-2 min-w-7 h-7 text-ink-secondary">
                  {count}
                </span>
              )}
            </span>
            {summary && (
              <span className="block mt-0.5 text-14 text-ink-secondary">{summary}</span>
            )}
          </span>
          <ChevronDown size={20} aria-hidden
            className={cn("shrink-0 text-ink-secondary transition-transform duration-200",
              open && "rotate-180")} />
        </button>
      </h2>
      {open && (
        <div id={regionId} className="mt-3">
          {children}
        </div>
      )}
    </section>
  );
}
