import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * One row of the Account screen: an icon, a title, one line of state, and
 * whatever it opens to.
 *
 * Two kinds, one look:
 *
 *   - a folded row (the default) is closed everywhere until it is pressed,
 *     and a closed row unmounts its children, so the reads they make (the
 *     Etsy options, the AI references) stop costing every visit. These are
 *     the settings a seller touches at setup and rarely after.
 *   - `openOnDesk`: a whole section -- Selling defaults, Shipping, Returns &
 *     payment, the eBay account. On a phone it is a row like the others, so
 *     the screen is a short list instead of five screens of forms; on a
 *     desktop, where there is room, it is open with its title above it, as
 *     it always was. Its content stays mounted either way (a phone only
 *     hides it), because the desktop needs it on screen and the screen's own
 *     data is loaded once for all of them.
 *
 * A deep link into a row opens it: before first paint via `defaultOpen`,
 * or on arrival via `expand`.
 */
export function Disclosure({ id, icon: Icon, title, summary, defaultOpen = false,
                             expand = false, openOnDesk = false, children }) {
  const [open, setOpen] = useState(defaultOpen || expand);
  // `expand` is a deep link arriving after mount. React's documented
  // "adjust state when a prop changes" pattern: react to the transition
  // during render, so the row is committed open rather than opening a
  // frame later. A seller who then folds it keeps it folded.
  const [prevExpand, setPrevExpand] = useState(expand);
  if (expand !== prevExpand) {
    setPrevExpand(expand);
    if (expand) setOpen(true);
  }
  const panelId = `settings-${id}-panel`;
  const titleId = `settings-${id}-title`;
  return (
    <section
      id={`settings-${id}`}
      aria-labelledby={titleId}
      // The page itself keeps a scrolled-to row clear of the phone's bars
      // (scroll-padding on <html>); on a desktop the sticky jump nav is the
      // only thing above it.
      className="desk:scroll-mt-16 border-t border-line first:border-t-0"
    >
      {/* The heading is for a screen reader's list of headings; the row
          inside it looks like every other row (rows.jsx), not like a
          heading, so the button takes back the body face and weight the
          <h3> would hand down. Both lines wrap rather than run under the
          chevron or end in "…": at 200% text a summary on one line said
          "Offers, pri…". */}
      <h3 className={cn("m-0", openOnDesk && "desk:hidden")}>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={open || openOnDesk ? panelId : undefined}
          className="w-full flex items-center gap-3 min-h-14 py-3 text-left cursor-pointer group font-sans font-normal"
        >
          {Icon && (
            <span className="grid place-items-center size-10 rounded-[12px] bg-blue-soft text-blue-ink shrink-0">
              <Icon size={19} strokeWidth={2} aria-hidden />
            </span>
          )}
          <span className="flex-1 min-w-0">
            <span id={titleId} className="block font-bold text-15 text-ink break-words">{title}</span>
            {summary && (
              <span className="block text-13 text-ink-secondary break-words">{summary}</span>
            )}
          </span>
          <motion.span
            animate={{ rotate: open ? 180 : 0 }}
            transition={{ duration: 0.2 }}
            className="text-ink-secondary group-hover:text-ink shrink-0"
          >
            <ChevronDown size={20} aria-hidden />
          </motion.span>
        </button>
      </h3>
      {openOnDesk ? (
        <>
          {/* The same title as the row's, for the desktop, where there is
              no row: one of the two is always display:none. */}
          <h3 className="max-desk:hidden pt-5 pb-3 text-15 font-bold text-ink">{title}</h3>
          <div id={panelId} className={cn("pb-6 max-desk:pt-1", !open && "max-desk:hidden")}>
            {children}
          </div>
        </>
      ) : (
        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              id={panelId}
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.22, ease: "easeOut" }}
              className="overflow-hidden"
            >
              <div className="pb-6 pt-1">{children}</div>
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </section>
  );
}
