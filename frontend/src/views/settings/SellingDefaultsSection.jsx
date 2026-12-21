import { useCallback, useState } from "react";
import { CONDITIONS, conditionLabel } from "@/lib/conditions";
import { Field, Input } from "@/components/ui/fields";
import { cn } from "@/lib/utils";
import { useSettings } from "./context";
import { CardSave, PrefsGate, PrefSelect, PrefToggle, SaveForm } from "./PrefControls";
import { useAutosave } from "./useAutosave";
import { SaveStatus } from "./SaveStatus";

/**
 * What every NEW listing starts with: whether it takes offers (and at what
 * limits), whether it is promoted (and at what rate), where the AI prices
 * it, and the condition and quantity it is drafted with. None of these has
 * an account-level home on eBay, which is why they live in this app.
 */
export function SellingDefaultsSection() {
  return (
    <div className="flex flex-col divide-y divide-line">
      <Group title="Offers">
        <PrefsGate height="h-16">
          <BestOfferCard />
        </PrefsGate>
      </Group>
      <Group title="Promoted listings">
        <PrefsGate height="h-16">
          <PromotedListingsCard />
        </PrefsGate>
      </Group>
      <Group title="Pricing strategy">
        <PrefsGate height="h-16">
          <PricingStrategyPicker />
        </PrefsGate>
      </Group>
      <Group title="Listing defaults">
        <PrefsGate height="h-24">
          <ListingDefaultsFields />
        </PrefsGate>
      </Group>
    </div>
  );
}

/* A quiet label over a few controls. These four used to be four SectionHeaders
   — a 36px blue icon tile each — which made the heaviest card on the page
   out of four small groups, in the same vocabulary as the page's own title. */
function Group({ title, children }) {
  return (
    <div className="py-6 first:pt-0 last:pb-0 flex flex-col gap-4">
      <h3 className="text-13 font-bold uppercase tracking-wide text-ink-secondary">{title}</h3>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------- offers

const pct = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** The limits, in the seller's own money on a $50 item. */
function limitsExample(accept, decline) {
  const parts = [];
  if (accept) parts.push(`$${(50 * accept / 100).toFixed(2)} and up is accepted for you`);
  if (decline) parts.push(`under $${(50 * decline / 100).toFixed(2)} is declined for you`);
  if (!parts.length) return "";
  return `On a $50 item: ${parts.join("; ")}.`;
}

function BestOfferCard() {
  const { prefs, savePrefs } = useSettings();
  const on = Boolean(prefs.allow_offers);
  const [accept, setAccept] = useState(prefs.best_offer_auto_accept_pct || "");
  const [decline, setDecline] = useState(prefs.best_offer_auto_decline_pct || "");
  const a = pct(accept);
  const d = pct(decline);
  const inverted = a > 0 && d > 0 && d >= a;
  const outOfRange = a > 100 || d > 100;
  const problem = inverted
    ? "Auto-decline has to be below auto-accept — otherwise every offer would be declined before you saw it."
    : outOfRange ? "A limit is a percentage of the asking price, so 100 is the most it can be." : "";
  const save = useCallback(() => savePrefs({
    best_offer_auto_accept_pct: a, best_offer_auto_decline_pct: d,
  }), [savePrefs, a, d]);

  return (
    <div className="flex flex-col gap-5 max-w-lg">
      <PrefToggle
        k="allow_offers"
        label="Allow offers on new listings"
        note="Fixed-price only, not auctions. Live listings unchanged."
      />
      {on && (
        <SaveForm label="Save offer limits" onSave={save} disabled={Boolean(problem)}
          className="flex flex-col gap-4 pl-14">
          {/* Named by their labels, as shown: a name of other words is one a
              seller using voice control cannot say. Bottom-aligned, because
              on a small phone the two labels wrap to different heights and
              the boxes stood at two levels. */}
          <div className="grid grid-cols-2 items-end gap-4">
            <Field label="Auto-accept at" hint="% of price">
              <Input
                type="number" min="1" max="100" step="1" inputMode="numeric"
                name="best_offer_auto_accept_pct" enterKeyHint="done"
                placeholder="e.g. 90" value={accept}
                onChange={(e) => setAccept(e.target.value)}
              />
            </Field>
            <Field label="Auto-decline below" hint="% of price">
              <Input
                type="number" min="1" max="100" step="1" inputMode="numeric"
                name="best_offer_auto_decline_pct" enterKeyHint="done"
                placeholder="e.g. 60" value={decline}
                onChange={(e) => setDecline(e.target.value)}
              />
            </Field>
          </div>
          {(problem || limitsExample(a, d)) && (
            <p className={cn("text-xs leading-relaxed", problem ? "text-error-ink font-medium" : "text-ink-secondary")}>
              {problem || limitsExample(a, d)}
            </p>
          )}
          <CardSave />
        </SaveForm>
      )}
    </div>
  );
}

// ------------------------------------------------------ promoted listings

function PromotedListingsCard() {
  const { prefs, savePrefs } = useSettings();
  const on = Boolean(prefs.auto_promote);
  const [rate, setRate] = useState(prefs.auto_promote_rate || "");
  const r = pct(rate);
  const problem = r > 100 ? "An ad rate is a percentage of the sale price, so 100 is the most it can be."
    : (r > 0 && r < 2) ? "eBay’s lowest ad rate is 2%." : "";
  const save = useCallback(() => savePrefs({ auto_promote_rate: r }), [savePrefs, r]);
  return (
    <div className="flex flex-col gap-5 max-w-lg">
      <PrefToggle
        k="auto_promote"
        label="Auto-promote new listings"
        note="eBay charges the ad rate only when it sells via the ad."
      />
      {on && (
        <SaveForm label="Save ad rate" onSave={save} disabled={Boolean(problem)}
          className="flex flex-col gap-4 pl-14">
          <Field
            label="Ad rate" hint="% of sale price"
            note="Blank uses eBay’s suggested rate."
          >
            <Input
              type="number" min="2" max="100" step="0.1" inputMode="decimal"
              name="auto_promote_rate" enterKeyHint="done"
              placeholder="eBay’s suggestion" value={rate} className="max-w-44"
              onChange={(e) => setRate(e.target.value)}
            />
          </Field>
          {problem && <p className="text-xs text-error-ink font-medium">{problem}</p>}
          <CardSave />
        </SaveForm>
      )}
    </div>
  );
}

// ------------------------------------------------------- pricing strategy

// Where on the market range the AI prices every draft and comp suggestion.
const PRICING_STRATEGIES = [
  { value: "quick_flip", label: "Quick Flip", blurb: "Priced at the low end of comps to sell fast." },
  { value: "median", label: "Median Pricing", blurb: "Typical middle-of-market price." },
  { value: "long_sale", label: "Long Sale", blurb: "Priced at the high end — patient, maximizes the sale." },
];

function PricingStrategyPicker() {
  const { prefs, savePref } = useSettings();
  const save = useCallback((value) => savePref("pricing_strategy", value), [savePref]);
  // The segmented control saves on tap; the status line under it answers,
  // and its Retry sends the strategy the seller picked.
  const { status, run } = useAutosave(save);
  const [last, setLast] = useState(null);
  const current = PRICING_STRATEGIES.find((s) => s.value === prefs.pricing_strategy);
  const pick = (value) => { setLast(value); run(value).catch(() => {}); };
  return (
    <div className="flex flex-col gap-2 max-w-lg">
      <div role="radiogroup" aria-label="Pricing strategy"
           className="grid grid-cols-3 gap-1 p-1 rounded-button bg-bg-sunken">
        {PRICING_STRATEGIES.map((s) => {
          const active = current?.value === s.value;
          return (
            <button
              key={s.value} type="button" role="radio" aria-checked={active}
              disabled={status.kind === "saving"}
              onClick={() => pick(s.value)}
              className={cn(
                "min-h-10 touch:min-h-12 px-2 py-1.5 leading-tight rounded-[12px] text-13 font-semibold",
                "cursor-pointer transition-colors duration-150",
                active ? "bg-card text-ink shadow-card" : "text-ink-secondary hover:text-ink",
              )}
            >
              {s.label}
            </button>
          );
        })}
      </div>
      <SaveStatus status={status} onRetry={() => last && pick(last)} />
    </div>
  );
}

// ------------------------------------------------------ listing defaults

function ListingDefaultsFields() {
  const { prefs, savePrefs } = useSettings();
  const [quantity, setQuantity] = useState(prefs.quantity || "");
  const save = useCallback(() => savePrefs({ quantity: Number(quantity) || 0 }), [savePrefs, quantity]);
  return (
    <div className="flex flex-col gap-5 max-w-lg">
      <PrefSelect k="condition" label="Condition">
        <option value="">Let the AI decide (from photos)</option>
        {CONDITIONS.map((c) => (
          <option key={c} value={c}>{conditionLabel(c)}</option>
        ))}
      </PrefSelect>
      <SaveForm label="Save quantity" onSave={save}>
        <Field label="Quantity" note="Used only when listing more than one.">
          <div className="flex flex-wrap items-center gap-3">
            <Input
              type="number" min="1" step="1" inputMode="numeric" className="max-w-32"
              name="quantity" enterKeyHint="done"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
            <CardSave />
          </div>
        </Field>
      </SaveForm>
    </div>
  );
}
