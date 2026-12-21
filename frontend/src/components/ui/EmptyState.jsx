import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { StateIllustration } from "./illustrations";

// EmptyState — cute illustration + helpful explanation + one primary action.
//
// The drawing is either a component (`illustration`, the original line
// drawings) or a name from the mascot state kit (`art="empty-inventory"`,
// see illustrations.STATE_ART). Either way it is decoration: the heading and
// the message say what happened and what to do next.
export function EmptyState({ illustration: Illo, art, title, message, action, className }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: "easeOut" }}
      className={cn("flex flex-col items-center text-center gap-3 py-12 px-6", className)}
    >
      {art
        ? <StateIllustration name={art} className="mb-1" />
        : Illo && <Illo className="mb-1" />}
      <h3 className="text-lg font-bold text-ink">{title}</h3>
      {message && <p className="text-sm text-ink-secondary max-w-sm text-balance">{message}</p>}
      {action && <div className="mt-2">{action}</div>}
    </motion.div>
  );
}
