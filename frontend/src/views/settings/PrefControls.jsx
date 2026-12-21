import { createContext, useCallback, useContext, useRef, useState } from "react";
import { Field, Select, Toggle } from "@/components/ui/fields";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { useSettings } from "./context";
import { useAutosave } from "./useAutosave";
import { SaveStatus } from "./SaveStatus";
import { DEFAULTS_UNAVAILABLE, PanelUnavailable } from "./PanelUnavailable";

/**
 * The controls for the account's new-listing defaults (`prefs`).
 *
 * Every one of them sits behind PrefsGate, which is the three-state rule
 * of this screen: a read still loading shows a shimmer, a read that failed
 * shows the warning and a retry, and ONLY an answered read shows controls.
 * A switch rendered after a failed read is a statement about the account
 * made on the strength of having failed to find out.
 */
export function PrefsGate({ height = "h-10", children }) {
  const { prefs, prefsError, loadPrefs } = useSettings();
  if (prefsError) {
    return <PanelUnavailable message={DEFAULTS_UNAVAILABLE} onRetry={loadPrefs} />;
  }
  if (prefs === null) return <Skeleton className={`${height} rounded-tile`} />;
  return children;
}

/** A switch that saves itself. Off is sent as a real 0: the server merges,
 * and a key dropped instead of sent would leave the last "on" standing. */
export function PrefToggle({ k, label, note }) {
  const { prefs, savePref } = useSettings();
  const save = useCallback((on) => savePref(k, on ? 1 : 0), [k, savePref]);
  const { status, run } = useAutosave(save);
  // Optimistic while the save is in flight; a failure snaps back to the
  // saved value, with the reason beside the switch. Retry sends the value
  // the seller asked for -- not the one the switch snapped back to, which
  // would "save" the old setting and say Saved.
  const [pending, setPending] = useState(null);
  const [last, setLast] = useState(null);
  const checked = pending ?? Boolean(prefs?.[k]);
  const change = (on) => {
    setLast(on);
    setPending(on);
    run(on).catch(() => {}).finally(() => setPending(null));
  };
  return (
    <div className="flex flex-col gap-1.5">
      <Toggle
        checked={checked}
        onChange={change}
        label={label}
        note={note}
        disabled={status.kind === "saving"}
      />
      <SaveStatus status={status} onRetry={() => last !== null && change(last)} className="pl-14" />
    </div>
  );
}

/** A select that saves itself. Not optimistic: it is disabled while the
 * answer is on its way, which a select reads naturally. */
export function PrefSelect({ k, label, note, children }) {
  const { prefs, savePref } = useSettings();
  const save = useCallback((value) => savePref(k, value), [k, savePref]);
  const { status, run } = useAutosave(save);
  const [last, setLast] = useState(null);
  const change = (value) => {
    setLast(value);
    run(value).catch(() => {});
  };
  // The status sits after the Field, not inside it: a Field is a <label>,
  // and a Retry button inside a label is a second control in it.
  return (
    <div className="flex flex-col gap-1.5">
      <Field label={label} note={note}>
        <Select
          value={prefs?.[k] ?? ""}
          disabled={status.kind === "saving"}
          onChange={(e) => change(e.target.value)}
        >
          {children}
        </Select>
      </Field>
      <SaveStatus status={status} onRetry={() => last !== null && change(last)} />
    </div>
  );
}

/**
 * A card of typed fields saved by one button (offer limits, the ad rate,
 * quantity, the ship-from ZIP). `onSave` returns the promise; the status
 * beside the button says how it went.
 *
 * It is a form, so Return in any of its fields saves exactly as the button
 * does -- on a phone keyboard that key is the obvious way to say "done", and
 * it used to do nothing. A disabled card (a limit the server would refuse)
 * or one already saving ignores both. The button is also the retry: the
 * status says what went wrong and the button is right beside it.
 */
export function SaveForm({ label, onSave, disabled = false, className, children }) {
  const { status, run } = useAutosave(onSave);
  // A ref, not the status: two presses inside one frame both see the status
  // from before the first one, and would send the card twice.
  const inFlight = useRef(false);
  const submit = (e) => {
    e.preventDefault();
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    run().catch(() => {}).finally(() => { inFlight.current = false; });
  };
  return (
    <form noValidate className={className} onSubmit={submit}>
      <SaveFormContext.Provider value={{ label, disabled, status }}>
        {children}
      </SaveFormContext.Provider>
    </form>
  );
}

const SaveFormContext = createContext(null);

/**
 * The Save button of the SaveForm it sits in, and the status beside it.
 * Named by card ("Save offer limits") rather than a bare "Save", so the
 * smoke test can tell them apart and prove none is offered for defaults
 * that could not be read.
 */
export function CardSave({ className }) {
  const { label, disabled, status } = useContext(SaveFormContext);
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className || ""}`}>
      <Button
        type="submit"
        variant="primary"
        size="sm"
        disabled={disabled}
        loading={status.kind === "saving"}
      >
        {label}
      </Button>
      <SaveStatus status={status} />
    </div>
  );
}
