/* Crosspost to Etsy — the listings a seller ticked in the manager, onto
   their Etsy shop.

   Four steps, and the order is the point. PICK says which of the ticked
   listings can go and why the rest can't. DEFAULTS asks the three things
   Etsy wants that eBay never did, once for the whole batch, because they
   are a policy attestation rather than a field: Etsy takes handmade,
   vintage (20+ years) and craft supplies, and nothing else. REVIEW shows
   what each listing will actually become — the tidied title, the category
   and where it was found, the age read off the item's own details — with
   what Etsy would still refuse it over. RUN sends them one at a time,
   behind a progress bar with a Stop.

   Drafts by default: a listing that goes live on Etsy is charged a listing
   fee, and a seller crossposting a store for the first time should see
   what arrived before paying for two hundred of them.

   On a phone it is the whole screen (fullOnMobile), each step says which it
   is and where it sits, what Etsy still wants from a listing is written
   out rather than kept in a tooltip, the checkboxes are rows a thumb can
   hit with their words as their labels, and the step's buttons stay pinned
   to the bottom of the screen however long the list above them is. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, ArrowRightLeft, CheckCircle2, ExternalLink, Loader2, Sparkles,
} from "lucide-react";
import { api, pollJob, postJson } from "@/lib/api";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select } from "@/components/ui/fields";
import { cn } from "@/lib/utils";
import { candidates, tally } from "@/lib/crosspost";
import { ETSY_VINTAGE_YEARS } from "@/views/listing/blockers";
import { WHEN_MADE_OPTIONS, WHO_MADE_OPTIONS } from "@/views/listing/cards";

const STEPS = ["pick", "defaults", "review", "run"];
const STEP_NAMES = {
  pick: "Listings", defaults: "Etsy's questions", review: "Review", run: "Send",
};
const STEP_TITLES = {
  pick: "Which listings can go",
  defaults: "What Etsy needs to know",
  review: "What each listing will become",
  run: "Sending to Etsy",
};

// How they go, and what that costs: said on the choice itself, not only
// in the footer.
const MODES = [
  ["draft", "Etsy drafts", "Nothing is charged until you publish them on Etsy."],
  ["live", "Live on Etsy", "Etsy charges its listing fee for each one."],
];

// What the run reports per listing, in the seller's words.
const OUTCOME = {
  published: { tone: "success", label: "Live on Etsy" },
  draft: { tone: "success", label: "Draft created on Etsy" },
  refused: { tone: "warning", label: "Etsy refused it" },
  unknown: { tone: "warning", label: "Check your Etsy drafts" },
  skipped: { tone: "muted", label: "Skipped" },
  queued: { tone: "muted", label: "Waiting" },
  done: { tone: "success", label: "Sent" },
};

function Row({ children, className }) {
  return (
    <li className={cn("relative py-3 flex flex-wrap items-start gap-3", className)}>{children}</li>
  );
}

// What Etsy still wants from a listing, and how to give it, in words. These
// were chips with the "how" in a tooltip, which a finger never opens.
function Wants({ items }) {
  return (
    <ul className="mt-1.5 flex flex-col gap-1.5">
      {items.map((b) => (
        <li key={b.key} className="flex items-start gap-2 text-14">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-ink" aria-hidden />
          <span>
            <span className="font-semibold text-ink">{b.label}</span>
            {b.why && <span className="text-ink-secondary"> — {b.why}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

// A checkbox a thumb can hit: the whole row, words included, is its label,
// at least 48px tall and reaching past the box on every side.
function CheckRow({ checked, onChange, children, className }) {
  return (
    <label className={cn(
      "-mx-3 flex min-h-12 cursor-pointer items-start gap-3 rounded-button px-3 py-3",
      "text-15 text-ink hover:bg-bg-sunken",
      className,
    )}>
      <input type="checkbox" checked={checked} onChange={onChange}
        className="size-6 shrink-0 cursor-pointer accent-blue" />
      <span className="min-w-0 pt-px">{children}</span>
    </label>
  );
}

export function CrosspostWizard({ items, onClose }) {
  const { etsyOptions, openListing, invalidateListings } = useApp();
  const { toast } = useToast();
  const etsySettings = etsyOptions && !etsyOptions.error ? etsyOptions : null;
  const selected = (etsySettings && etsySettings.selected) || {};

  const [step, setStep] = useState("pick");
  const [mode, setMode] = useState("draft");
  const [attested, setAttested] = useState(false);
  const [defaults, setDefaults] = useState({
    who_made: "someone_else", when_made: "", is_supply: false,
    shipping_profile_id: "", return_policy_id: "", readiness_state_id: "",
  });
  const [rows, setRows] = useState(null);
  const [aiCalls, setAiCalls] = useState(0);
  const [skippedRows, setSkippedRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);   // {current, total, items}
  const [jobId, setJobId] = useState("");

  // A new step starts at its own heading: in view, and where a screen reader
  // picks up. (Not on opening: the dialog puts the focus where it starts.)
  const headingRef = useRef(null);
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    const h = headingRef.current;
    h?.scrollIntoView?.({ block: "start" });
    h?.focus?.({ preventScroll: true });
  }, [step]);

  const picked = useMemo(() => candidates(items, { etsySettings }), [items, etsySettings]);
  const goable = picked.filter((r) => !r.skip);
  const t = tally(picked);

  const setDefault = (key, value) => setDefaults((d) => ({ ...d, [key]: value }));
  const setRow = (id, patch) => setRows((list) => list.map(
    (r) => (r.id === id ? { ...r, ...patch } : r)));

  const loadReview = useCallback(async () => {
    setBusy(true);
    try {
      const body = await postJson("/api/crosspost/etsy/review", {
        listing_ids: goable.map((r) => r.item.id),
        defaults, mode,
      });
      setRows((body.rows || []).map((r) => ({ ...r, skip: false })));
      setSkippedRows(body.skipped || []);
      setAiCalls(body.ai_calls || 0);
      setStep("review");
    } catch (e) {
      toast(`Couldn't work out what Etsy needs: ${e.message}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  }, [goable, defaults, mode, toast]);

  const suggestFor = async (row) => {
    setRow(row.id, { suggesting: true });
    try {
      const res = await postJson(`/api/etsy/suggest-taxonomy/${row.id}`,
        { listing: { title: row.etsy_title || row.title } });
      setRow(row.id, {
        taxonomy: { id: res.taxonomy_id, path: res.path, source: res.source || "ai" },
      });
    } catch (e) {
      toast(`Suggestion failed: ${e.message}`, { kind: "error" });
    } finally {
      setRow(row.id, { suggesting: false });
    }
  };

  // What still stops a row, against the row as it stands: `ready` and
  // `blockers` are the server's verdict at review time, and a category
  // chosen here since (Suggest, or the box) answers the one about it.
  const blockersOf = (r) => (r.blockers || []).filter(
    (b) => !(b.target === "etsy_taxonomy" && r.taxonomy?.id));
  const sendable = (rows || []).filter(
    (r) => !r.skip && r.taxonomy?.id && (r.ready || !blockersOf(r).length));

  const run = async () => {
    setBusy(true);
    setStep("run");
    try {
      const started = await postJson("/api/crosspost/etsy/start", {
        mode,
        items: sendable.map((r) => ({
          id: r.id,
          etsy: { ...(r.etsy || {}), taxonomy_id: r.taxonomy.id },
          title_override: r.etsy_title !== r.title ? r.etsy_title : "",
        })),
      });
      setJobId(started.job_id);
      setProgress({ current: 0, total: sendable.length, items: [] });
      await pollJob(started.job_id, {
        onUpdate: (j) => setProgress({
          current: j.current || 0, total: j.total_items || sendable.length,
          items: j.items || [], done: !!j.done, cancelled: !!j.cancelled,
        }),
      });
      invalidateListings();
    } catch (e) {
      toast(`The crosspost stopped: ${e.message}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    if (!jobId) return;
    // The server marks the job stopped straight away, so the poller settles
    // on its next tick whether or not this answers.
    try { await api(`/api/bulk/cancel/${jobId}`, { method: "POST" }); }
    catch (e) { toast(`Couldn't stop it: ${e.message}`, { kind: "error" }); }
  };

  const body = {
    // ---- 1. which of the ticked listings can go ------------------------
    pick: (
      <>
        <ul className="flex flex-col divide-y divide-line" aria-label="Listings to crosspost">
          {picked.map(({ item, skip, blockers, ready }) => (
            <Row key={item.id}>
              <div className="min-w-0 flex-1">
                <p className="text-16 font-semibold text-ink truncate">
                  {item.listing?.title || item.title || "Untitled"}
                </p>
                {skip ? (
                  <p className="text-14 text-ink-secondary mt-0.5" data-skip>{skip}</p>
                ) : ready ? (
                  <p className="text-14 text-success-ink mt-0.5 flex items-center gap-1.5" data-ready>
                    <CheckCircle2 className="size-4" aria-hidden /> Ready for Etsy
                  </p>
                ) : <Wants items={blockers} />}
              </div>
              {!skip && (
                <Button variant="soft" size="sm"
                  onClick={() => { onClose(); openListing(item.id); }}>
                  <ExternalLink aria-hidden /> Open
                </Button>
              )}
            </Row>
          ))}
        </ul>
      </>
    ),

    // ---- 2. the answers Etsy wants, once for the batch -----------------
    defaults: (
      <div className="flex flex-col gap-5">
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Who made these?">
            <Select value={defaults.who_made}
              onChange={(e) => setDefault("who_made", e.target.value)}>
              {WHO_MADE_OPTIONS.map(([v, label]) => (
                <option key={v} value={v}>{label}</option>
              ))}
            </Select>
          </Field>
          <Field label="When were they made?">
            <Select value={defaults.when_made}
              onChange={(e) => setDefault("when_made", e.target.value)}>
              <option value="">— read it from each listing —</option>
              {WHEN_MADE_OPTIONS.map(([v, label]) => (
                <option key={v} value={v}>{label}</option>
              ))}
            </Select>
          </Field>
        </div>
        <CheckRow checked={!!defaults.is_supply}
          onChange={(e) => setDefault("is_supply", e.target.checked)}>
          These are craft supplies (not finished items)
        </CheckRow>
        <div className="grid sm:grid-cols-3 gap-4">
          <Field label="Shipping profile">
            <Select value={defaults.shipping_profile_id}
              onChange={(e) => setDefault("shipping_profile_id", e.target.value)}>
              <option value="">
                {selected.shipping_profile_id ? "Settings default" : "— none —"}
              </option>
              {((etsySettings && etsySettings.shipping_profiles) || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Return policy">
            <Select value={defaults.return_policy_id}
              onChange={(e) => setDefault("return_policy_id", e.target.value)}>
              <option value="">
                {selected.return_policy_id ? "Settings default" : "— none —"}
              </option>
              {((etsySettings && etsySettings.return_policies) || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Processing time">
            <Select value={defaults.readiness_state_id}
              onChange={(e) => setDefault("readiness_state_id", e.target.value)}>
              <option value="">
                {selected.readiness_state_id ? "Settings default" : "— none —"}
              </option>
              {((etsySettings && etsySettings.readiness_states) || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </Select>
          </Field>
        </div>
        <fieldset className="min-w-0">
          <legend className="mb-2 text-15 font-semibold text-ink">Publish as</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {MODES.map(([value, label, note]) => (
              <button key={value} type="button" onClick={() => setMode(value)}
                aria-pressed={mode === value}
                className={cn(
                  "flex min-h-12 items-start gap-3 rounded-card border px-4 py-3 text-left",
                  "cursor-pointer transition-colors",
                  mode === value
                    ? "border-blue bg-blue-soft"
                    : "border-line-control bg-card hover:bg-bg-sunken")}>
                {/* Chosen by shape as well as colour: a filled ring. */}
                <span aria-hidden className={cn(
                  "mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border-2",
                  mode === value ? "border-blue-ink" : "border-line-control")}>
                  {mode === value && <span className="size-2.5 rounded-full bg-blue" />}
                </span>
                <span className="min-w-0">
                  <span className="block text-15 font-semibold text-ink">{label}</span>
                  <span className="block text-14 text-ink-secondary">{note}</span>
                </span>
              </button>
            ))}
          </div>
        </fieldset>
        <CheckRow checked={attested} onChange={(e) => setAttested(e.target.checked)}>
          These items are handmade by me, vintage ({ETSY_VINTAGE_YEARS}+ years old),
          or craft supplies — the only things Etsy allows.
        </CheckRow>
      </div>
    ),

    // ---- 3. what each listing will become ------------------------------
    review: (
      <div className="flex flex-col gap-3">
        <ul className="flex flex-col divide-y divide-line">
          {(rows || []).map((row) => (
            <Row key={row.id}>
              {/* A line of its own on a phone, and Skip on the next: side by
                  side, the title box was squeezed to a sliver at 320px. */}
              <div className={cn("min-w-0 flex-1 flex flex-col gap-2 max-sm:basis-full",
                row.skip && "opacity-60")}>
                <label className="flex flex-col gap-1">
                  <span className="text-14 font-semibold text-ink-secondary">Etsy title</span>
                  <Input value={row.etsy_title || ""} aria-label={`Etsy title for ${row.title}`}
                    onChange={(e) => setRow(row.id, { etsy_title: e.target.value })} />
                </label>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-14 font-semibold text-ink-secondary">Etsy category</span>
                    <Input className="max-w-32" type="number" min="0" inputMode="numeric"
                      aria-label={`Etsy category for ${row.title}`}
                      value={row.taxonomy?.id || ""}
                      onChange={(e) => setRow(row.id, {
                        taxonomy: { ...row.taxonomy, id: parseInt(e.target.value, 10) || 0,
                          path: "", source: "seller" } })} />
                  </label>
                  <Button variant="secondary" size="sm" loading={!!row.suggesting}
                    onClick={() => suggestFor(row)}>
                    <Sparkles aria-hidden /> Suggest
                  </Button>
                </div>
                <p className="text-14 text-ink-secondary">
                  {row.taxonomy?.path || "No category yet."}
                </p>
                <p className="text-13 text-ink-secondary">
                  {row.who_made === "i_did" ? "I made it" : "Someone else made it"}
                  {row.when_made ? ` · ${row.when_made.replace(/_/g, "–")}` : ""}
                  {row.when_made_source === "details" ? " (from its details)" : ""}
                  {row.tags?.length ? ` · ${row.tags.length} tags` : ""}
                  {row.materials?.length ? ` · ${row.materials.join(", ")}` : ""}
                </p>
                {row.policy_flag && (
                  <p className="text-14 text-warning-ink flex items-start gap-2">
                    <AlertTriangle className="size-4 shrink-0 mt-0.5" aria-hidden />
                    Etsy doesn't allow resale of items under {ETSY_VINTAGE_YEARS} years
                    old unless you made them.
                  </p>
                )}
                {!row.ready && <Wants items={blockersOf(row).map((b) => ({
                  key: b.target, label: b.title, why: b.fix }))} />}
              </div>
              <CheckRow className="max-sm:basis-full" checked={!!row.skip}
                onChange={(e) => setRow(row.id, { skip: e.target.checked })}>
                Skip<span className="sr-only"> {row.title}</span>
              </CheckRow>
            </Row>
          ))}
        </ul>
        <p className="text-14 text-ink" data-review-tally>
          {sendable.length} ready to send
          {aiCalls > 0 ? ` · the AI picked ${aiCalls} categor${aiCalls === 1 ? "y" : "ies"}` : ""}
          {skippedRows.length ? ` · ${skippedRows.length} skipped` : ""}
        </p>
      </div>
    ),

    // ---- 4. the run ----------------------------------------------------
    run: (
      <div className="flex flex-col gap-3">
        <p role="status" className="text-15 text-ink flex items-center gap-2" data-progress>
          {busy && <Loader2 className="size-4 animate-spin motion-reduce:animate-none text-blue-ink" aria-hidden />}
          {progress
            ? `${progress.current} of ${progress.total} sent`
            : "Starting…"}
        </p>
        <ul className="flex flex-col divide-y divide-line">
          {((progress && progress.items) || []).map((row) => {
            const meta = OUTCOME[row.status] || OUTCOME.queued;
            return (
              <Row key={row.id}>
                <div className="min-w-0 flex-1">
                  <p className="text-16 font-semibold text-ink truncate">{row.title}</p>
                  <p className={cn("text-14 mt-0.5",
                    meta.tone === "success" ? "text-success-ink"
                      : meta.tone === "warning" ? "text-warning-ink" : "text-ink-secondary")}>
                    {meta.label}{row.message ? ` — ${row.message}` : ""}
                  </p>
                </div>
                {row.url && (
                  <a href={row.url} target="_blank" rel="noreferrer"
                    className="-mx-2 inline-flex min-h-11 touch:min-h-12 items-center gap-1.5 px-2 text-15 font-semibold text-blue-ink hover:underline">
                    View on Etsy
                    <ExternalLink className="size-4" aria-hidden />
                    <span className="sr-only">(opens Etsy)</span>
                  </a>
                )}
              </Row>
            );
          })}
        </ul>
        <p className="text-14 text-ink-secondary">
          Sold on Etsy? End it here too — that doesn&apos;t sync yet.
        </p>
      </div>
    ),
  }[step];

  // Each step's line -- what pressing its button will do: how many, and
  // what it costs -- and its buttons.
  const footer = {
    pick: {
      note: `${t.ready} ready · ${t.needing} need something · ${t.skipped} skipped`,
      actions: (
        <>
          <Button variant="secondary" onClick={onClose}>Close</Button>
          <Button variant="primary" disabled={!goable.length}
            onClick={() => setStep("defaults")}>
            <ArrowRightLeft aria-hidden /> Continue ({goable.length})
          </Button>
        </>
      ),
    },
    // What it costs, beside the button, rather than in the picker's
    // tooltip: a listing fee per listing is the one thing a seller
    // crossposting a whole store must not find out after.
    defaults: {
      note: mode === "live"
        ? `Etsy charges its listing fee for each one that goes live — that's ${goable.length} listing${goable.length === 1 ? "" : "s"}.`
        : "Etsy drafts — no fee until you publish them.",
      actions: (
        <>
          <Button variant="secondary" onClick={() => setStep("pick")}>Back</Button>
          <Button variant="primary" disabled={!attested || busy} loading={busy}
            onClick={loadReview}>
            Review {goable.length}
          </Button>
        </>
      ),
    },
    review: {
      note: mode === "live"
        ? "Publishing live — Etsy charges its listing fee per listing."
        : "Sending as Etsy drafts.",
      actions: (
        <>
          <Button variant="secondary" onClick={() => setStep("defaults")}>Back</Button>
          <Button variant="primary" disabled={!sendable.length || busy} onClick={run}>
            <ArrowRightLeft aria-hidden /> Crosspost {sendable.length}
          </Button>
        </>
      ),
    },
    run: {
      note: progress?.cancelled ? "Stopped." : busy ? "Sending one at a time…" : "Finished.",
      actions: (
        <>
          {busy && <Button variant="danger" onClick={stop}>Stop</Button>}
          <Button variant="secondary" onClick={onClose}>
            {busy ? "Close" : "Done"}
          </Button>
        </>
      ),
    },
  }[step];

  return (
    <Dialog open onClose={onClose} title="Crosspost to Etsy" wide fullOnMobile>
      <ol aria-label="Steps" className="mb-3 flex flex-wrap items-center gap-x-1 gap-y-1 text-13">
        {STEPS.map((id, i) => (
          <li key={id} aria-current={step === id ? "step" : undefined}
            className={cn("flex items-center gap-1",
              step === id ? "font-bold text-blue-ink" : "text-ink-secondary")}>
            {i > 0 && <span aria-hidden className="mx-1 text-ink-secondary">›</span>}
            {i + 1}. {STEP_NAMES[id]}
          </li>
        ))}
      </ol>
      <h3 ref={headingRef} tabIndex={-1}
        className="mb-3 scroll-mt-24 text-lg font-bold text-ink outline-none">
        {STEP_TITLES[step]}
      </h3>
      {body}
      {/* At 200% text on a phone the step's line reads here, at the end of
          the step, and the pinned row below keeps only its buttons, one
          above the other: side by side they ran off a 320px screen, and
          with the line beside them the row took half of it. */}
      <p className="mt-4 hidden text-14 text-ink tabular-nums max-sm:bigtext:block">
        {footer.note}
      </p>
      {/* The step's buttons, pinned to the bottom of the screen on a phone
          however long the list above them runs. Sticky inside the dialog's
          own scroller, which is above the tab bar and the rest of the
          shell's chrome, so the dialog's edge is the edge. */}
      <div className={cn(
        "mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4",
        "max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:-mx-4 max-sm:bg-card max-sm:px-4",
        "max-sm:pb-[max(0.75rem,var(--safe-bottom))] max-sm:bigtext:pt-3",
      )}>
        <p className="text-14 text-ink tabular-nums max-sm:bigtext:hidden"
          data-tally={step === "pick" ? "" : undefined}>
          {footer.note}
        </p>
        <div className={cn("flex items-center gap-2",
          "max-sm:bigtext:w-full max-sm:bigtext:flex-col max-sm:bigtext:items-stretch")}>
          {footer.actions}
        </div>
      </div>
    </Dialog>
  );
}
