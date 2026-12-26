/* A menu row's name with a note under it, given to the menu as the row's
 * label.
 *
 * The menu on this branch draws an item's `hint` beside its name, and a
 * long hint takes the row: "Recommended" in Sort and "Remove from sale" in
 * the selection bar's More (its reason, on a touch screen) were drawn 0-2px
 * wide, and Sort's hint pushed a 320px page to 370px (audit MG-07). Under
 * the name the note wraps, whatever the menu does with hints -- a menu that
 * stacks hints itself draws this the same way. */
export function StackedLabel({ label, note }) {
  return (
    <span className="block whitespace-normal">
      {label}{" "}
      <span className="block text-12 font-medium text-ink-secondary">{note}</span>
    </span>
  );
}
