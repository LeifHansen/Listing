import { cn } from "@/lib/utils";

// BrandProgress — the chunky, logo-colored progress bar for long-running jobs
// (bulk batches). The fill flows through the logo palette — coral → gold →
// teal → cornflower — with a shine on its leading edge, and the percentage
// rides the bar itself. Animation lives in tokens.css (.brand-progress-fill).
//
// `label` names the bar for a screen reader ("Publishing 6 drafts"); without
// one the caption does, if it is text, and failing that "Progress" -- a bar
// with a value and no name is read as a bare number (DS-18).
export function BrandProgress({ value, caption, label, className }) {
  const pct = Math.max(0, Math.min(100, Math.round(value ?? 0)));
  // The fill IS the number, drawn: at 0 the track is empty. It used to floor
  // itself at 6% so the bar would "read alive" from the first paint, and the
  // seller read that as progress that had not happened — a label saying 0%
  // over a fill that plainly was not. Once there is progress the fill is never
  // narrower than the track is high (the same length on both), so 1% is a
  // round bead at the start of the track rather than a squashed sliver.
  // The % label sits inside the fill once there's room; before that it rides
  // just past the fill's leading edge, in ink on the track — anchored to the
  // fill itself so it follows the real edge, bead and all.
  //
  // The track and the bead are measured in the label's own em (the track
  // sets the label's size), with the old 24px as their floor: a fixed h-6
  // kept its 24px at 200% text while the label inside it doubled, and cut
  // the top and bottom off "50%" and its pill.
  const labelInside = pct >= 16;
  return (
    <div className={className}>
      <div
        role="progressbar"
        aria-label={label || (typeof caption === "string" ? caption : null) || "Progress"}
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        className="relative h-[max(1.5rem,1.7em)] text-xs rounded-full bg-bg-sunken border border-line-strong overflow-hidden"
      >
        <div
          className={cn(
            "brand-progress-fill absolute inset-y-0 left-0 rounded-full transition-[width] duration-700 ease-out",
            pct > 0 && "min-w-[max(1.5rem,1.7em)]",
          )}
          style={{ width: `${pct}%` }}
        >
          {labelInside ? (
            // On a pill of its own, in the page's colours: white with a
            // shadow was 2:1 over the gold stop of the gradient, and which
            // stop is under the number changes as the bar fills.
            <span className="absolute inset-y-0 right-2.5 my-auto h-fit inline-flex items-center rounded-full bg-bg/85 px-1.5 font-display text-xs font-bold leading-tight tabular-nums text-ink">
              {pct}%
            </span>
          ) : (
            <span className="absolute inset-y-0 left-full inline-flex items-center pl-2.5 font-display text-xs font-bold tabular-nums text-ink whitespace-nowrap">
              {pct}%
            </span>
          )}
        </div>
      </div>
      {caption && (
        <p className={cn("mt-2 text-13 text-ink-secondary tabular-nums text-center")}>
          {caption}
        </p>
      )}
    </div>
  );
}
