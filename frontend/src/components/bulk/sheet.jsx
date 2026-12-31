import { createContext, useContext, useRef } from "react";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";

/* Where a bulk action's panel is drawn, and the two things every panel does
 * the same way.
 *
 * Under the selection bar, from small screens up: the panel opens in the
 * page, so the ticked cards stay in view while the amount is chosen. On a
 * phone the bar is pinned to the top of the screen, and a panel opened
 * inside it grew the bar to 40-80% of the screen with the keyboard up as
 * well (audit MG-16) -- so there LiveBulkBar puts the panel in a sheet of
 * its own and says so through this context. A panel in a sheet drops its
 * own box and animation (the sheet is the box) and lays its buttons out for
 * a thumb. */
export const BulkSheetContext = createContext(false);

export const useInSheet = () => useContext(BulkSheetContext);

/* A Dialog's `className` for the Manage tools' sheets on a phone (the bulk
 * bar's More and panels, the sale, merge and split dialogs): the card sits
 * at the foot of the screen, where the thumb is, and is never taller than
 * the space between the device's insets and above the keyboard. A taller one
 * scrolls inside itself. Without the cap a card taller than a 568px screen
 * was centred past its top edge, where nothing could scroll it back, and its
 * title and first choices could not be reached.
 *
 * It asks nothing of Dialog it does not already do from small screens up:
 * `mt-auto` lines the card up at the bottom (where a phone sheet sits
 * anyway), and the cap is never taller than the screen. */
export const PHONE_SHEET = [
  "max-sm:mt-auto max-sm:overflow-y-auto",
  "max-sm:max-h-[calc(100dvh_-_max(1rem,var(--safe-top))_-_max(1rem,var(--safe-bottom))_-_var(--keyboard-inset)_-_1rem)]",
].join(" ");

/* The panel's frame: a sunken box that opens in place under the bar, or
   nothing extra inside a sheet. */
export function PanelFrame({ children, className }) {
  const sheet = useInSheet();
  if (sheet) return <div className={cn("flex flex-col gap-4", className)}>{children}</div>;
  return (
    <motion.div
      initial={{ height: 0, opacity: 0 }}
      animate={{ height: "auto", opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className="overflow-hidden"
    >
      <div className={cn("rounded-[13px] border border-line bg-bg-sunken p-3.5", className)}>
        {children}
      </div>
    </motion.div>
  );
}

/* The buttons at the foot of a panel: a row under the bar, and in a sheet a
   column of full-width buttons, the main one first -- its label says what
   it will do ("Put 12 on sale at 20% off") and must not be cut to fit
   beside Cancel on a 320px screen, and it is where the thumb lands. */
export function PanelActions({ children, className }) {
  const sheet = useInSheet();
  return (
    <div className={cn(
      sheet ? "flex flex-col items-stretch gap-2 [&>*]:w-full"
        : "flex flex-wrap items-center gap-2",
      className,
    )}>
      {children}
    </div>
  );
}

/* A submit that runs once per press, not once per tap of a double tap.
 *
 * The press closes the panel, and a closing panel stays on screen for the
 * length of its exit -- long enough for the second half of a double tap to
 * land on the same button and start the same run twice. A second press
 * within a second is the same press. Not a disabled flag: if the run did
 * not start (the bar was busy), the button has to work again. */
export function useSubmitOnce(submit) {
  const last = useRef(0);
  return (...args) => {
    const now = Date.now();
    if (now - last.current < 1000) return;
    last.current = now;
    submit(...args);
  };
}
