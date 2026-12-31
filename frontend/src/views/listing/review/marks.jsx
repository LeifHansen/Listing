import { AlertTriangle, Check, CircleHelp, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";

/* Where each thing the AI says at the review step comes from, said on the
 * line in a word and a shape -- never in colour alone, which a seller in
 * sunlight, or one who cannot tell amber from green, does not get.
 *
 * Only what the server already knows goes into it. The lookup answers with
 * one confidence for the whole answer (what the item is and what it sells
 * for, together), and the sort that grouped the photos names each pile with
 * no confidence at all. So:
 *
 *   matched    the lookup found pages showing this item and is sure of it
 *   suggested  the AI's best reading: the lookup's middling answers, and
 *              every name and price nothing confirmed
 *   unsure     the lookup said itself it is not sure -- worth a look
 *   missing    nothing was found; the line says what happens instead
 *
 * The editor's marks (Details.jsx) are the same idea one step later, once a
 * draft exists; these are worded for a pile that has not been drafted. */

const MARKS = {
  matched: { Icon: Check, word: "Matched", ink: "text-success-ink border-success/35" },
  suggested: { Icon: Sparkles, word: "Suggested", ink: "text-ink-secondary border-line-strong" },
  unsure: { Icon: AlertTriangle, word: "Not sure", ink: "text-warning-ink border-warning/50" },
  missing: { Icon: CircleHelp, word: "Not found", ink: "text-warning-ink border-warning/50" },
};

// What a line's name rests on, or null when the line has nothing to claim
// yet (the lookup is still out) or nothing to name it by.
export function nameMark({ googleOn, entry, item }) {
  if (googleOn) {
    const status = entry?.status || "pending";
    if (status === "pending") return null;
    if (status !== "done") return "missing";
    if ((entry.identified || "").trim()) {
      if (entry.confidence === "high") return "matched";
      if (entry.confidence === "low") return "unsure";
      return "suggested";
    }
  }
  return (item?.name || "").trim() ? "suggested" : null;
}

// One mark, as a small outlined chip: the shape, then the word. `label`
// replaces the word for a screen reader when the chip's place on the line
// does not say what it is about.
export function Mark({ kind, label, className }) {
  const mark = MARKS[kind];
  if (!mark) return null;
  const { Icon, word, ink } = mark;
  return (
    <span
      data-mark={kind}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-1.5 py-px align-baseline",
        "text-12 font-semibold leading-tight whitespace-nowrap",
        ink, className,
      )}
    >
      <Icon size={11} strokeWidth={2.5} aria-hidden className="shrink-0" />
      {label ? (
        <>
          <span aria-hidden>{word}</span>
          <span className="sr-only">{label}</span>
        </>
      ) : word}
    </span>
  );
}
