import { Select } from "@/components/ui/fields";
import { readLocal, writeLocal } from "@/lib/localPrefs";
import { DEFAULT_SOLD_RANGE, SOLD_RANGES } from "@/lib/sales";

// The sold tile's window. Remembered across visits — a seller who thinks in
// months shouldn't have to re-pick every morning. A device setting, like the
// theme: it is about how this screen reads, not about anybody's store.
const SOLD_RANGE_KEY = "sold-range";   // see lib/localPrefs

export function readSoldRange() {
  try {
    const saved = readLocal(SOLD_RANGE_KEY);
    if (SOLD_RANGES.some((r) => r.id === saved)) return saved;
  } catch (e) { /* private mode — the default is fine */ }
  return DEFAULT_SOLD_RANGE;
}

export function writeSoldRange(id) {
  writeLocal(SOLD_RANGE_KEY, id);
}

// Under the Sold number, on its own row, in words: "In the last [7 days]".
//
// It was a pill in the tile's corner: 81x27 at 11px, laid over the "Sold"
// label on every phone up to 390px wide, and small enough that iOS zooms the
// whole page to read it when it is tapped. It is the app's own field select
// now — 48px tall and 16px text on a phone, the 3:1 outline every field has
// — and it sits under the tile's button as its sibling, never inside it.
export function SoldRangePicker({ value, onChange }) {
  return (
    <label className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
      <span className="text-14 text-ink-secondary">In the last</span>
      <Select
        value={value}
        aria-label="Time range for the sold total"
        onChange={(e) => onChange(e.target.value)}
        className="w-auto min-w-32 rounded-full font-semibold cursor-pointer"
      >
        {SOLD_RANGES.map((r) => (
          <option key={r.id} value={r.id}>{r.label}</option>
        ))}
      </Select>
    </label>
  );
}
