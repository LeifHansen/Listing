import { useId, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { PanelActions, PanelFrame, useInSheet, useSubmitOnce } from "@/components/bulk/sheet";
import { isTouchScreen } from "@/components/bulk/useScreen";
import { cn } from "@/lib/utils";

/* "Lower every price by [ 10 ]%" — the amount a bulk action needs before it
 * can run, with its own submit. Rendered in normal flow under the control
 * that opened it rather than as a floating panel: the cards these sit in
 * clip overflow, so anything absolutely positioned gets cut off. On a phone
 * the Manage tab's selection bar puts it in a sheet instead
 * (components/bulk/sheet.jsx).
 *
 * `amount` describes the number: { unit, initial, min, max, step, label,
 * submit(count, value, total), note }. `count` is how many listings this
 * run reaches and `total` how many were asked for; when they differ the
 * panel says so next to the button that spends it, rather than only in the
 * toast that arrives once it is too late to plan.
 *
 * The box takes focus by itself only with a mouse. On a touch screen a
 * field that focuses itself opens the keyboard over the panel before the
 * seller has read it (audit MG-16), so there the box waits to be tapped, and
 * the minus and plus beside it change the number without a keyboard at all
 * -- the usual change is a step or two from the suggested amount. */
export function BulkAmountPanel({ amount, count, total = count, busy, onSubmit, onCancel,
                                  className }) {
  const { unit, initial, min, max, step = 1, label, submit, note } = amount;
  const sheet = useInSheet();
  const [value, setValue] = useState(initial);
  // Asked once, when the panel opens: whether to take focus is a decision
  // about this opening, not something to revisit on every render.
  const [touch] = useState(isTouchScreen);
  const id = useId();
  const valid = Number(value) >= min && Number(value) <= max;
  const submitOnce = useSubmitOnce(onSubmit);
  const apply = () => { if (valid) submitOnce(Number(value)); };

  // A step from what is in the box, kept inside the allowed range. An empty
  // or unreadable box steps from the suggested amount.
  const nudge = (dir) => {
    const n = Number(value);
    const from = value === "" || !Number.isFinite(n) ? initial : n;
    setValue(Math.min(max, Math.max(min, Math.round((from + dir * step) / step) * step)));
  };
  const steppers = sheet || touch;
  const described = [note && `${id}-note`, count < total && `${id}-covers`,
    !valid && `${id}-error`].filter(Boolean).join(" ");

  return (
    <PanelFrame className={className}>
      <div className={cn("flex flex-wrap items-center gap-2", sheet && "gap-3")}>
        <label htmlFor={id} className={cn("text-13 font-semibold text-ink", sheet && "w-full")}>
          {label}
        </label>
        <span className="inline-flex items-center gap-2">
          {steppers && (
            <Button variant="secondary" size="iconSm" aria-label="Decrease"
              disabled={busy || Number(value) <= min} onClick={() => nudge(-1)}>
              <Minus aria-hidden />
            </Button>
          )}
          <input
            id={id}
            type="number" inputMode="decimal"
            min={min} max={max} step={step} value={value}
            autoFocus={!sheet && !touch}
            aria-describedby={described || undefined}
            aria-invalid={!valid || undefined}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") apply();
              if (e.key === "Escape") onCancel();
            }}
            className={cn(
              "w-20 rounded-lg border bg-bg px-2 py-1 text-sm font-bold tabular-nums text-ink",
              "touch:w-24 touch:h-12 touch:text-15 touch:text-center",
              "focus:outline-none focus:ring-2 focus:ring-blue/40",
              valid ? "border-line-control" : "border-error-ink",
            )}
          />
          <span className="text-ink-secondary font-semibold">{unit}</span>
          {steppers && (
            <Button variant="secondary" size="iconSm" aria-label="Increase"
              disabled={busy || Number(value) >= max} onClick={() => nudge(1)}>
              <Plus aria-hidden />
            </Button>
          )}
        </span>
      </div>
      {note && (
        <p id={`${id}-note`} className={cn("text-12 text-ink-secondary", !sheet && "mt-2")}>{note}</p>
      )}
      {count < total && (
        <p id={`${id}-covers`} className={cn("text-12 text-ink-secondary", !sheet && "mt-1")}>
          Covers {count} of {total} — run it again for the rest.
        </p>
      )}
      {!valid && (
        <p id={`${id}-error`} role="alert"
          className={cn("text-12 font-semibold text-error-ink", !sheet && "mt-1")}>
          Enter a number between {min} and {max}.
        </p>
      )}
      <PanelActions className={cn(!sheet && "mt-3")}>
        <Button variant="primary" size={sheet ? "md" : "sm"} loading={busy}
          disabled={busy || !valid} onClick={apply}>
          {submit(count, value, total)}
        </Button>
        <Button variant="ghost" size={sheet ? "md" : "sm"} disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </PanelActions>
    </PanelFrame>
  );
}
