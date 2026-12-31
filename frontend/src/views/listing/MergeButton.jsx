import { Combine } from "lucide-react";
import { Button } from "@/components/ui/Button";

// Both of the bar's buttons on one line of the narrowest phone.
export const BAR_BUTTON = "max-sm:px-3.5 max-sm:text-sm";

/* Merge, on the batch screen: always there, greyed out until two or more
 * lines are ticked, and lit once they are.
 *
 * One button for both halves of that screen — the lines waiting to be
 * approved (AiNotesStep) and the drafts they turn into (DraftsStrip) — so it
 * looks and behaves the same before and after the AI has written them.
 */
export function MergeButton({ count, onClick, loading, disabled }) {
  const lit = count >= 2;
  return (
    <Button
      variant={lit ? "primary" : "secondary"}
      size="lg"
      className={BAR_BUTTON}
      onClick={onClick}
      disabled={!lit || disabled}
      loading={loading}
      aria-label={lit
        ? `Merge the ${count} ticked items into one listing`
        : "Merge — tick two or more that are the same item"}
    >
      <Combine aria-hidden /> {lit ? `Merge (${count})` : "Merge"}
    </Button>
  );
}
