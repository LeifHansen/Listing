import { useState } from "react";
import {
  AlertTriangle, BadgeCheck, Check, ExternalLink, Info, RefreshCw, ShieldAlert,
} from "lucide-react";
import { cn, formatMoney } from "@/lib/utils";
import { postJson } from "@/lib/api";
import { charmPrice } from "@/lib/charmPrice";
import { AUCTION, normalizeFormat } from "@/lib/listingFormat";
import {
  CARD_FLAGS, RAW_CONDITIONS, certView, compsView, fieldLabel, gradeLine,
  isSingleCard, openConflicts, safeLink,
} from "@/lib/cards";
import { useToast } from "@/components/ui/Toaster";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select } from "@/components/ui/fields";
import { Section } from "./Section";

/* The card panel: what the card pass found about a trading card, and the
   seller's say over it.

   It renders only for a single card (graded or raw) -- every other listing
   gets nothing here, so the editor is unchanged for everything that is not
   a card. What it shows is the server's card record (listing.card), which no
   client can write: every change goes through POST /api/cards/facts as a
   FACT the seller states (a corrected field, which side of a disagreement is
   right, a certification number typed off the label, a candidate picked, a
   raw condition confirmed), and the server merges the record again and
   answers with the listing rewritten from it -- which the editor adopts.

   Three things it is careful about:

     - "PSA certification record matched" is said only when the server says
       `verified` (lib/cards.certView). A grade read off a label, a record
       that disagrees with the photos, a lookup that could not run: each is
       named for what it is.
     - Nothing here changes the price on its own. The comps offer a figure;
       the seller presses the button or does not.
     - Reference pictures from a catalogue are for comparing printings. The
       listing always shows the seller's own photos. */
export function CardPanel({ w }) {
  const card = w.form.card;
  if (!isSingleCard(card)) return null;
  // Keyed on the listing: the panel's typed-in boxes belong to one card.
  return <CardPanelBody key={w.sessionId} w={w} card={card} />;
}

const TONE = {
  success: { box: "border-success/40 bg-green-soft", icon: BadgeCheck, iconClass: "text-success" },
  warning: { box: "border-warning/40 bg-warning-soft", icon: AlertTriangle, iconClass: "text-warning" },
  error: { box: "border-error/40 bg-red-soft", icon: ShieldAlert, iconClass: "text-error" },
  neutral: { box: "border-line bg-bg-sunken", icon: Info, iconClass: "text-ink-secondary" },
};

// What each photo problem asks of the seller, in their words.
const PHOTO_ASKS = {
  back_missing: "Add a photo of the back — buyers and the condition both need it.",
  label_unreadable: "Add a sharp, straight-on photo of the slab label so its number can be read.",
  glare: "Reshoot at a slight angle so light doesn't wash out the card or label.",
  blur: "Reshoot in focus so the card's text can be read.",
  cropped: "Reshoot with the whole card in frame — all four corners and edges.",
  too_far: "Move closer so the card fills most of the photo.",
};

// The identity fields the panel lets a seller correct, by card type.
function fieldsFor(card) {
  const base = ["subject", "year", "manufacturer", "set", "card_number", "parallel"];
  const more = card.category === "tcg" ? ["game", "language", "rarity"]
    : card.category === "sports" ? ["team", "serial_number"]
      : ["serial_number"];
  const graded = card.kind === "graded" ? ["grader", "grade"] : [];
  return [...base, ...more, ...graded];
}

function identityLine(card) {
  // "1986 Fleer", not "1986 Fleer Fleer": a set is often named for its maker.
  const maker = (card.manufacturer || "").trim();
  const set = (card.set || "").trim();
  const named = maker && set.toLowerCase().includes(maker.toLowerCase()) ? set
    : [maker, set].filter(Boolean).join(" ");
  const bits = [card.year, named].filter(Boolean).join(" ");
  return [bits, card.subject, card.card_number && `#${card.card_number}`,
    card.parallel, gradeLine(card)].filter(Boolean).join(" · ");
}

function CardPanelBody({ w, card }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(null);   // which action is in flight
  const conflicts = openConflicts(card);
  const view = certView(card);
  const tone = TONE[view?.tone] || TONE.neutral;
  const ToneIcon = tone.icon;

  // One fact, sent; the listing the server rewrites from it, adopted.
  // Returns whether it landed, so a form can keep what was typed when not.
  const send = async (facts, what) => {
    if (busy) return false;
    setBusy(what);
    try {
      const r = await postJson("/api/cards/facts",
        { session_id: w.sessionId, listing: w.collect(), facts });
      w.adoptListing(r.listing);
      return true;
    } catch (e) {
      toast(`Couldn't update the card: ${e.message}`, { kind: "error" });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const recheckComps = async () => {
    if (busy) return;
    setBusy("comps");
    try {
      const r = await postJson("/api/cards/comps",
        { session_id: w.sessionId, listing: w.collect() });
      w.setCardRecord(r.card);
    } catch (e) {
      toast(`Couldn't check the market: ${e.message}`, { kind: "error" });
    } finally {
      setBusy(null);
    }
  };

  const population = card.verified && card.cert?.population != null
    ? `PSA population at this grade: ${card.cert.population.toLocaleString("en-US")}`
      + (card.cert.population_higher != null
        ? ` · ${card.cert.population_higher.toLocaleString("en-US")} graded higher` : "")
    : "";

  return (
    <Section
      id="card" title="Card details"
      hint="What the card scan found — from the certification record, the card's printed details and catalogues. Correct anything that's wrong; your answers are kept when the listing is redone."
      state={w.completion.card}
      flagged={w.fixTarget === "card"}
    >
      <div className="flex flex-col gap-5">
        {/* What the certificate says, in one block that cannot be misread:
            green only for a record the server verified. */}
        <div className={cn("rounded-tile border p-4 flex gap-3", tone.box)}
          role="status" aria-live="polite" data-card-status={view?.tone}>
          <ToneIcon size={22} aria-hidden className={cn("shrink-0 mt-0.5", tone.iconClass)} />
          <div className="min-w-0 flex flex-col gap-1">
            <p className="font-bold text-[15px] text-ink">{view?.headline}</p>
            {identityLine(card) && (
              <p className="text-[14px] text-ink">{identityLine(card)}</p>
            )}
            {card.cert_number && card.kind === "graded" && (
              <p className="text-[13px] text-ink-secondary">
                Certification number {card.cert_number}
              </p>
            )}
            {population && <p className="text-[13px] text-ink-secondary">{population}</p>}
            {view?.detail && <p className="text-[13px] text-ink-secondary">{view.detail}</p>}
          </div>
        </div>

        {conflicts.length > 0 && (
          <ConflictList conflicts={conflicts} busy={busy} send={send} />
        )}

        {card.kind === "graded" ? (
          <CertEntry card={card} busy={busy} send={send} />
        ) : (
          <SlabEntry busy={busy} send={send} />
        )}

        {card.kind === "raw" && <RawCondition card={card} busy={busy} send={send} />}

        {!card.verified && (card.candidates || []).length > 0 && (
          <Candidates card={card} busy={busy} send={send} />
        )}

        <Corrections key={card.updated_at || "card"} card={card} busy={busy} send={send} />

        <PhotoAsks card={card} />

        <Comps card={card} w={w} busy={busy} onRecheck={recheckComps} />

        <Sources card={card} />
      </div>
    </Section>
  );
}

/* A record and the photos disagree. The seller says which is right -- or
   fixes the certification number, which is usually the real answer: one
   misread digit is somebody else's card. Nothing is verified until the
   record is chosen and agrees. */
function ConflictList({ conflicts, busy, send }) {
  return (
    <div className="rounded-tile border border-warning/40 p-4 flex flex-col gap-3"
      role="group" aria-label="The PSA record and your photos disagree">
      <p className="font-bold text-[15px] text-ink flex items-center gap-2">
        <AlertTriangle size={18} aria-hidden className="text-warning" />
        The PSA record and your photos disagree
      </p>
      <p className="text-[13px] text-ink-secondary">
        Check the certification number on the label first — one misread digit
        brings up somebody else&apos;s card. If the number is right, say which is
        correct. This holds the listing until it&apos;s settled.
      </p>
      <ul className="flex flex-col gap-3">
        {conflicts.map((c) => (
          <li key={c.field} className="flex flex-col gap-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
            <p className="text-[14px] font-semibold text-ink">{fieldLabel(c.field)}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[14px]">
              <dt className="text-ink-secondary">Your photos</dt>
              <dd className="text-ink">{c.photo || "Couldn't be read"}</dd>
              <dt className="text-ink-secondary">PSA record</dt>
              <dd className="text-ink">{c.record || "Not in the record"}</dd>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button size="md" variant="secondary" disabled={!!busy}
                onClick={() => send({ resolutions: { [c.field]: "record" } }, `resolve:${c.field}`)}>
                The PSA record is right
              </Button>
              <Button size="md" variant="secondary" disabled={!!busy}
                onClick={() => send({ resolutions: { [c.field]: "photo" } }, `resolve:${c.field}`)}>
                My photos are right
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* The certification number, typed off the label. For PSA it is looked up
   (server side -- the browser never talks to PSA); for another grader it is
   recorded as read, and the panel says it is not verified. */
function CertEntry({ card, busy, send }) {
  const [cert, setCert] = useState(card.cert_number || "");
  const grader = card.grader || "PSA";
  const isPsa = grader === "PSA";
  const changed = cert.trim() && cert.trim() !== (card.cert_number || "");
  const submit = (e) => {
    e.preventDefault();
    if (!cert.trim() || busy) return;
    send({ cert_number: cert.trim(), ...(card.grader ? {} : { fields: { grader: "PSA" } }) },
      "cert");
  };
  return (
    <form onSubmit={submit} className="flex flex-col sm:flex-row sm:items-end gap-3">
      <Field label={`${grader} certification number`} className="sm:flex-1"
        help={isPsa
          ? "Printed on the slab's label. It's checked against PSA's record on our server."
          : `Printed on the slab's label. There's no ${grader} verification connected, so it's listed as read from the label.`}>
        <Input value={cert} inputMode="numeric" autoComplete="off"
          onChange={(e) => setCert(e.target.value)} placeholder="e.g. 12345678" />
      </Field>
      <Button type="submit" size="lg" variant={changed ? "primary" : "secondary"}
        disabled={!cert.trim() || !!busy} loading={busy === "cert"}>
        {isPsa ? "Check with PSA" : "Save number"}
      </Button>
    </form>
  );
}

/* An ungraded card that is actually in a PSA slab (the read missed the
   label): one number turns it into a graded card and looks it up. */
function SlabEntry({ busy, send }) {
  const [open, setOpen] = useState(false);
  const [cert, setCert] = useState("");
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)}
        className="self-start text-[14px] font-semibold text-blue hover:underline cursor-pointer min-h-11">
        Is this card in a PSA slab? Enter its certification number
      </button>
    );
  }
  const submit = async (e) => {
    e.preventDefault();
    if (!cert.trim() || busy) return;
    const ok = await send({ cert_number: cert.trim(), fields: { kind: "graded", grader: "PSA" } },
      "cert");
    if (ok) setOpen(false);
  };
  return (
    <form onSubmit={submit} className="flex flex-col sm:flex-row sm:items-end gap-3">
      <Field label="PSA certification number" className="sm:flex-1"
        help="Printed on the slab's label. It's checked against PSA's record on our server.">
        <Input value={cert} inputMode="numeric" autoComplete="off" autoFocus
          onChange={(e) => setCert(e.target.value)} placeholder="e.g. 12345678" />
      </Field>
      <Button type="submit" size="lg" variant="primary" disabled={!cert.trim() || !!busy}
        loading={busy === "cert"}>
        Check with PSA
      </Button>
    </form>
  );
}

/* An ungraded card's condition. The proposal is never higher than the
   photos can show (conditions.conservative_bucket), and it is the seller's
   to confirm -- a raw card is never given a grade. */
function RawCondition({ card, busy, send }) {
  const [pick, setPick] = useState(card.raw_condition || "");
  const confirmed = card.condition_confirmed;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col sm:flex-row sm:items-end gap-3">
        <Field label="Card condition (ungraded)" className="sm:flex-1"
          help="eBay's condition words for an ungraded card. We suggest one from the photos — never higher than they can show — and you confirm it.">
          <Select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="" disabled>Pick the card's condition</option>
            {RAW_CONDITIONS.map((c) => <option key={c} value={c}>{c}</option>)}
          </Select>
        </Field>
        <Button size="lg" variant={confirmed && pick === card.raw_condition ? "secondary" : "primary"}
          disabled={!pick || !!busy || (confirmed && pick === card.raw_condition)}
          loading={busy === "condition"}
          onClick={() => send({ raw_condition: pick, condition_confirmed: true }, "condition")}>
          <Check aria-hidden />
          {confirmed && pick === card.raw_condition ? "Condition confirmed" : "Confirm condition"}
        </Button>
      </div>
      {card.condition_notes && (
        <p className="text-[13px] text-ink-secondary">From the photos: {card.condition_notes}</p>
      )}
      {!confirmed && (
        <p className="text-[13px] text-ink-secondary">
          Look at the corners, edges, surface and centering before you confirm.
          An ungraded card is never listed with a grade.
        </p>
      )}
    </div>
  );
}

/* Printings the card could be, with what tells them apart. A catalogue's
   picture is for comparing -- the listing shows the seller's own photos. */
function Candidates({ card, busy, send }) {
  return (
    <div className="flex flex-col gap-3" role="group" aria-label="Cards it could be">
      <p className="font-semibold text-[14px] text-ink">
        {card.confidence === "low" ? "Which of these is it?" : "Close matches"}
      </p>
      <ul className="flex flex-col gap-2">
        {card.candidates.map((c, i) => {
          const pic = safeLink(c.reference_image);
          const name = c.title || [c.year, c.set, c.subject, c.card_number && `#${c.card_number}`]
            .filter(Boolean).join(" ");
          return (
            <li key={`${c.reference_id || name}-${i}`}
              className="flex items-center gap-3 rounded-tile border border-line p-3">
              {pic ? (
                <img src={pic} alt={`Catalogue picture of ${name}, for comparison only`}
                  loading="lazy" referrerPolicy="no-referrer"
                  className="w-14 h-20 object-contain rounded bg-bg-sunken shrink-0" />
              ) : null}
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-semibold text-ink">{name}</p>
                {c.parallel && <p className="text-[13px] text-ink-secondary">{c.parallel}</p>}
                {c.distinguishing && (
                  <p className="text-[13px] text-ink-secondary">{c.distinguishing}</p>
                )}
                {c.source && (
                  <p className="text-[12px] text-ink-faint">
                    From {c.source}{c.confidence ? ` · ${c.confidence} confidence` : ""}
                  </p>
                )}
              </div>
              <Button size="md" variant="secondary" disabled={!!busy}
                aria-label={`This is my card: ${name}`}
                onClick={() => send({ candidate: i }, `candidate:${i}`)}>
                This one
              </Button>
            </li>
          );
        })}
      </ul>
      <p className="text-[12px] text-ink-faint">
        Reference pictures are for comparison only — your listing shows your own photos.
      </p>
    </div>
  );
}

/* The card's details, correctable. Only what changed is sent, and a field
   emptied takes that correction back. Confirming says "this is the card" --
   the one answer a low-confidence match needs before it can be listed. */
function Corrections({ card, busy, send }) {
  const names = fieldsFor(card);
  const start = Object.fromEntries(names.map((n) => [n, card[n] || ""]));
  const flagStart = Object.fromEntries(CARD_FLAGS.map(([k]) => [k, !!card[k]]));
  const [values, setValues] = useState(start);
  const [flags, setFlags] = useState(flagStart);
  const [open, setOpen] = useState(card.confidence === "low" && !card.confirmed);
  const changed = Object.fromEntries(
    names.filter((n) => (values[n] || "").trim() !== (start[n] || "").trim())
      .map((n) => [n, (values[n] || "").trim()]));
  const flagsChanged = Object.fromEntries(
    CARD_FLAGS.map(([k]) => k).filter((k) => flags[k] !== flagStart[k]).map((k) => [k, flags[k]]));
  const dirty = Object.keys(changed).length + Object.keys(flagsChanged).length > 0;

  const save = (e) => {
    e.preventDefault();
    if (!dirty || busy) return;
    send({
      ...(Object.keys(changed).length ? { fields: changed } : {}),
      ...(Object.keys(flagsChanged).length ? { flags: flagsChanged } : {}),
    }, "fields");
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {card.confirmed ? (
          <p className="text-[14px] text-ink flex items-center gap-1.5">
            <Check size={16} aria-hidden className="text-success" /> You confirmed this card.
          </p>
        ) : (
          <Button size="lg" variant="primary" disabled={!!busy || dirty}
            title={dirty ? "Save your corrections first" : undefined}
            loading={busy === "confirm"}
            onClick={() => send({ confirmed: true }, "confirm")}>
            <Check aria-hidden /> This is the right card
          </Button>
        )}
        <Button size="lg" variant="ghost" aria-expanded={open}
          onClick={() => setOpen((o) => !o)}>
          {open ? "Hide the details" : "Correct the details"}
        </Button>
      </div>
      {open && (
        <form onSubmit={save} className="flex flex-col gap-4" aria-label="Card details">
          <div className="grid sm:grid-cols-2 gap-3">
            {names.map((n) => (
              <Field key={n} label={fieldLabel(n)}>
                <Input value={values[n]} autoComplete="off"
                  onChange={(e) => setValues((v) => ({ ...v, [n]: e.target.value }))} />
              </Field>
            ))}
          </div>
          <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
            <legend className="text-[13px] font-semibold text-ink mb-1">What&apos;s special about it</legend>
            {CARD_FLAGS.map(([k, label]) => (
              <label key={k} className="flex items-center gap-2 text-[14px] text-ink min-h-11 cursor-pointer">
                <input type="checkbox" className="size-5 accent-blue" checked={flags[k]}
                  onChange={(e) => setFlags((f) => ({ ...f, [k]: e.target.checked }))} />
                {label}
              </label>
            ))}
          </fieldset>
          <p className="text-[12px] text-ink-faint">
            Card numbers are kept exactly as printed — letters, leading zeros and all.
          </p>
          <Button type="submit" size="lg" variant="primary" className="self-start"
            disabled={!dirty || !!busy} loading={busy === "fields"}>
            Save corrections
          </Button>
        </form>
      )}
    </div>
  );
}

function PhotoAsks({ card }) {
  const asks = [...new Set((card.photo_issues || []).map((i) => PHOTO_ASKS[i]).filter(Boolean))];
  if (!asks.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="font-semibold text-[14px] text-ink">Better photos would help</p>
      <ul className="list-disc pl-5 text-[13px] text-ink-secondary flex flex-col gap-1">
        {asks.map((a) => <li key={a}>{a}</li>)}
      </ul>
    </div>
  );
}

/* The card's market. Sold prices for this exact card and grade first, live
   asking prices second, a catalogue's and the AI's estimates apart -- four
   different claims, labelled, never blended. PSA's record has no prices. */
function Comps({ card, w, busy, onRecheck }) {
  const v = compsView(card.comps);
  const currency = w.form.currency || "USD";
  const money = (n) => formatMoney(n, currency);
  const auction = normalizeFormat(w.form.listing_format) === AUCTION;
  const use = () => {
    const price = charmPrice(v.estimate);
    if (price !== null) w.set("price", price.toFixed(2));
  };
  return (
    <div className="flex flex-col gap-3" aria-label="Market for this card" role="group">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold text-[14px] text-ink flex-1 min-w-[12rem]">
          {v ? v.label : "Market for this card"}
        </p>
        <Button size="md" variant="ghost" disabled={!!busy} loading={busy === "comps"}
          onClick={onRecheck}>
          <RefreshCw aria-hidden /> {v ? "Check again" : "Check the market"}
        </Button>
      </div>
      {v && v.estimate != null && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-[15px] text-ink">
            <strong>{money(v.estimate)}</strong>
            {v.basis === "sold" || v.basis === "active" ? " median" : ""}
            {v.low != null && v.high != null && v.low !== v.high
              && ` · ${money(v.low)}–${money(v.high)}`}
            {v.count > 0 && (v.basis === "sold" ? ` · ${v.count} sold`
              : ` · ${v.count} listing${v.count === 1 ? "" : "s"}`)}
          </p>
          {!auction && (
            <Button size="md" variant="soft" onClick={use}>
              Use {money(charmPrice(v.estimate))} as the price
            </Button>
          )}
        </div>
      )}
      {v && (v.basis === "sold" || v.basis === "active") && v.catalogEstimate != null && (
        <p className="text-[13px] text-ink-secondary">
          Catalogue estimate{v.catalogSource ? ` (${v.catalogSource})` : ""}: {money(v.catalogEstimate)}
        </p>
      )}
      {v && v.excluded > 0 && (
        <p className="text-[13px] text-ink-secondary">
          {v.excluded} listing{v.excluded === 1 ? "" : "s"} left out as a different card,
          grade, printing or a lot.
        </p>
      )}
      {v?.note && <p className="text-[13px] text-ink-secondary">{v.note}</p>}
      {v && v.sample.length > 0 && (
        <ul className="flex flex-col divide-y divide-line border-y border-line">
          {v.sample.slice(0, 8).map((s, i) => (
            <li key={`${s.url || s.title}-${i}`} className="py-2 flex items-center gap-3 text-[13px]">
              <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold",
                s.kind === "sold" ? "bg-green-soft text-green" : "bg-bg-sunken text-ink-secondary")}>
                {s.kind === "sold" ? "Sold" : "Asking"}
              </span>
              <span className="flex-1 min-w-0 truncate text-ink">
                {s.url ? (
                  <a href={s.url} target="_blank" rel="noopener noreferrer"
                    className="hover:underline">{s.title || "eBay listing"}</a>
                ) : (s.title || "eBay listing")}
              </span>
              {s.date && <span className="shrink-0 text-ink-faint">{String(s.date).slice(0, 10)}</span>}
              <span className="shrink-0 font-semibold text-ink">{money(s.price)}</span>
            </li>
          ))}
        </ul>
      )}
      {v?.searchUrl && (
        <a href={v.searchUrl} target="_blank" rel="noopener noreferrer"
          className="self-start text-[13px] font-semibold text-blue hover:underline inline-flex items-center gap-1">
          See the search on eBay <ExternalLink size={13} aria-hidden />
        </a>
      )}
      {v?.checkedAt && (
        <p className="text-[12px] text-ink-faint">
          Checked {new Date(v.checkedAt).toLocaleDateString()}. PSA&apos;s record carries no sale prices.
        </p>
      )}
    </div>
  );
}

function Sources({ card }) {
  const sources = (card.sources || []).filter((s) => s.label);
  if (!sources.length) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="text-[12px] font-semibold text-ink-secondary">Where this came from</p>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ink-secondary">
        {sources.map((s, i) => {
          const url = safeLink(s.url);
          return (
            <li key={`${s.kind}-${i}`}>
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer"
                  className="hover:underline inline-flex items-center gap-1">
                  {s.label} <ExternalLink size={11} aria-hidden />
                </a>
              ) : s.label}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
