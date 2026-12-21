import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import {
  Rocket, CheckCircle2, AlertTriangle, ArrowRight, Eye, Info, ListChecks,
  RefreshCw, ExternalLink, Ban, Sparkles, X,
} from "lucide-react";
import { postJson } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { blockerHeadline, marketNames } from "./blockers";
import {
  MarketTargetChips, outcomeUnknown, UNCONFIRMED_PUBLISH, usePublishTargets,
} from "./publishShared";
import { Button } from "@/components/ui/Button";
import { endedGraceDays, keptWhenEnded } from "@/lib/listingsView";

// An issue is blocking unless it says otherwise. Preflight marks its advice
// with level "warn" (and, on newer servers, blocking:false); an eBay
// rejection carries neither, and every one of those stopped the publish.
const isBlocking = (it) => it.blocking !== false && it.level !== "warn";

// Where each "Fix" button goes, said on the button. "Fix this" made the
// seller guess what would open; "Open Shipping" doesn't.
const FIX_LABEL = {
  shipping: "Open Shipping", weight: "Open Shipping", photos: "Open Photos",
  title: "Edit title", description: "Edit description",
  specifics: "Open Item specifics", condition: "Open Condition",
  category: "Pick a category", price: "Edit price",
  policies: "Open Settings", location: "Open Settings",
  card: "Open Card details",
};

// One issue: what's wrong, and a button that does something about it.
//
//  * `action` — a fix the server has already checked with eBay ("it takes
//    this listing on “Priority Mail”"), done in one press: change the field
//    and publish. It leads, because it is the answer.
//  * a jump to the section the issue names, labelled with where it goes.
//    `generic` and `account` issues get none — no section answers to them,
//    and a button that scrolls nowhere is worse than no button.
//  * the explanation (`fix`, and `why` where the server sent one) waits
//    behind "How to fix" — "Why?" when the button already IS the fix. Two
//    of eBay's refusals with their paragraphs open were a wall of text over
//    the listing.
function IssueRow({ it, onFix, onAction }) {
  const [open, setOpen] = useState(false);
  const jumps = it.target && it.target !== "generic" && it.target !== "account";
  const action = onAction && it.action?.kind === "use_policy" && it.action.field
    ? it.action : null;
  const more = it.fix || it.why;
  return (
    <li className="text-sm">
      <p className="font-semibold text-ink">{it.title}</p>
      {open && it.fix && <p className="text-ink-secondary mt-0.5">{it.fix}</p>}
      {open && it.why && <p className="text-xs text-ink-secondary mt-1">{it.why}</p>}
      {(action || jumps || more) && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          {action && (
            <Button variant="primary" size="sm" className="whitespace-normal text-left h-auto min-h-9 py-1.5"
              onClick={() => onAction(action)}>
              <Rocket aria-hidden /> {action.label}
            </Button>
          )}
          {jumps && (
            <Button variant={action ? "ghost" : "soft"} size="sm" onClick={() => onFix(it.target)}>
              {action ? "Pick another" : (FIX_LABEL[it.target] || "Fix this")} <ArrowRight aria-hidden />
            </Button>
          )}
          {more && (
            <button type="button" onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="text-13 font-semibold text-blue-ink cursor-pointer hover:underline">
              {open ? "Hide" : (action ? "Why?" : "How to fix")}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/* What the panel lists, out of what the server sent.

   eBay's error 240 comes back as a PLACEHOLDER issue ("eBay refused this
   listing and wouldn't say why") followed by whatever the diagnosis found.
   Once the diagnosis has named the cause the placeholder is simply untrue —
   we DO know why — and it was the second, longer half of a two-item list
   telling the seller to go and check their eBay account over a listing eBay
   had already said it would take on another shipping policy. It stays in
   the data (the bulk run and the error feed read it); it leaves the screen. */
export function visibleIssues(issues) {
  const list = issues || [];
  const named = list.some((i) => !i.placeholder && isBlocking(i));
  return named ? list.filter((i) => !i.placeholder) : list;
}

/* The fix-it list, in two groups that must never be mixed.

   The blocking group is the answer to "why isn't this on eBay?" — nothing
   else belongs in it. Suggestions (a missing description, anything the
   server sends as a warning) come after, under their own heading, and are
   hidden entirely while something is still blocking: a seller who can't
   publish should not have to read past advice to find the reason. */
//
// `bare` drops the "Blocking" heading where a headline above already says
// the listing didn't go.
function IssueList({ issues, onFix, onAction, bare = false }) {
  const shown = visibleIssues(issues);
  const blocking = shown.filter(isBlocking);
  const advice = shown.filter((it) => !isBlocking(it));
  return (
    <>
      {blocking.length > 0 && (
        <>
          {!bare && (
            <p className="mt-3 text-12 font-bold uppercase tracking-wide text-warning-ink">
              {blocking.length === 1 ? "Blocking this listing" : `Blocking this listing (${blocking.length})`}
            </p>
          )}
          <ul className="mt-2 flex flex-col gap-3">
            {blocking.map((it, i) => <IssueRow key={i} it={it} onFix={onFix} onAction={onAction} />)}
          </ul>
        </>
      )}
      {advice.length > 0 && blocking.length === 0 && (
        <>
          <p className="mt-3 text-12 font-bold uppercase tracking-wide text-ink-faint">
            Optional
          </p>
          <ul className="mt-2 flex flex-col gap-3">
            {advice.map((it, i) => <IssueRow key={i} it={it} onFix={onFix} onAction={onAction} />)}
          </ul>
        </>
      )}
    </>
  );
}

// One row per marketplace after a multi-marketplace publish: ok/fail icon,
// the marketplace's own message, a "View on X" link when it's live, and each
// marketplace's fix-it issues with the same jump buttons the eBay panel has.
function MultiResultPanel({ r, onFix }) {
  const { marketplaces } = useApp();
  const labelFor = (key) =>
    (marketplaces.find((m) => m.key === key) || {}).label || key;
  const entries = Object.entries(r.results || {});
  const anyFail = entries.some(([, res]) => !res.ok);
  return (
    <div className={cn(
      "rounded-tile border p-4",
      anyFail ? "bg-warning-soft border-warning/30"
        : "bg-success-soft border-success/25",
    )}>
      <p className="font-bold text-sm text-ink flex items-center gap-2">
        {anyFail
          ? <AlertTriangle size={17} className="text-warning-ink" aria-hidden />
          : <CheckCircle2 size={17} className="text-success-ink" aria-hidden />}
        {r.message || "Done!"}
      </p>
      <ul className="mt-3 flex flex-col gap-3.5">
        {entries.map(([key, res]) => (
          <li key={key} className="text-sm">
            <p className="font-semibold text-ink flex items-center gap-1.5">
              {res.ok
                ? <CheckCircle2 size={15} className="text-success-ink" aria-hidden />
                : <AlertTriangle size={15} className="text-warning-ink" aria-hidden />}
              {labelFor(key)}
              {res.dry_run && (
                <span className="text-xs font-medium text-ink-faint">dry run</span>
              )}
            </p>
            {res.outcome_unknown && (
              <p className="text-ink font-semibold mt-0.5">
                Not confirmed — check {labelFor(key)} before trying again.
              </p>
            )}
            {res.message && (
              <p className="text-ink-secondary mt-0.5">{res.message}</p>
            )}
            {res.ok && res.url && (
              <a
                href={res.url} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 mt-1 text-13 font-semibold text-blue-ink hover:underline"
              >
                View on {labelFor(key)} <ExternalLink size={12} aria-hidden />
              </a>
            )}
            {!res.outcome_unknown && (res.issues || []).length > 0 && (
              <IssueList issues={res.issues} onFix={onFix} />
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* "Ask eBay why" — for the one rejection eBay refuses to explain.
 *
 * Error 240 means either "this account is held" or "eBay dislikes the words
 * in this listing", and says which about as often as never. The server can
 * settle it by re-putting the listing through eBay's own dry-run call twice,
 * once with plain wording — but only on the failure path, and only when the
 * account APIs came up empty. This is the same diagnosis on demand, with
 * eBay's answers shown verbatim so they can be quoted to eBay support. */
function AskEbayWhy({ w }) {
  const [state, setState] = useState(null); // null | {loading} | {data} | {error}
  const ask = async () => {
    setState({ loading: true });
    try {
      setState({ data: await postJson("/api/ebay/diagnose-block", {
        session_id: w.sessionId, listing: w.collect(), mode: "live" }) });
    } catch (e) {
      setState({ error: e.message });
    }
  };
  const d = state?.data;
  return (
    <div className="mt-3">
      <Button variant="soft" size="sm" onClick={ask} disabled={state?.loading}>
        <ListChecks aria-hidden />
        {state?.loading ? "Asking eBay…" : "Ask eBay why"}
      </Button>
      {state?.error && (
        <p className="mt-2 text-sm text-ink-secondary">
          Couldn't ask eBay: {state.error}
        </p>
      )}
      {d && (
        <div className="mt-3 text-sm text-ink">
          <p className="font-semibold">{d.verdict || "eBay gave no verdict."}</p>
          <details className="mt-2">
            <summary className="cursor-pointer text-xs font-semibold text-ink-secondary">
              Everything eBay said (for eBay Customer Service)
            </summary>
            <pre className="mt-2 text-xs bg-bg-sunken rounded-[10px] p-3 overflow-x-auto max-h-72 whitespace-pre-wrap">
              {JSON.stringify(d, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
}

/* What the last publish, save, check or dry run came back with, in a
 * panel that rides above the bar.
 *
 * It was the Publish card, the last of ten, at the bottom of the form: the
 * one place a refusal was explained, and the one place a seller had to
 * scroll to find. The bar is pinned, so the answer to "why isn't this on
 * eBay?" is pinned with it now, with the Fix buttons that jump to the
 * section eBay named. Closable: once read, it is in the way. */
function ResultPanel({ w, onFix, onAction }) {
  const r = w.publishResult;
  const dismiss = w.dismissPublishResult;
  // Esc closes it, the way every other panel and dialog in the app closes.
  useEffect(() => {
    if (!r || !dismiss) return undefined;
    const onKey = (e) => { if (e.key === "Escape") dismiss(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [r, dismiss]);
  if (!r) return null;
  const multiOk = r.multi && Object.values(r.results || {}).every((res) => res.ok);
  // A "Check again" that settled the doubt without finding the listing:
  // eBay doesn't have it (Publish is the next step) or nothing was waiting.
  // Information, not a warning and not a success -- nothing went live.
  const cleared = !r.multi && r.checked && !r.error && !r.published;
  const publishedOk = !cleared && !r.error && !r.multi
    && (r.published || r.draft || r.ebay_draft || r.dry_run || r.preflight);
  // A write whose answer never came back. The server sends it with
  // `error: true` and an issue beside `outcome_unknown` (ebay_provider
  // _refused/_not_sent), so it is asked about BEFORE `error`: read as a
  // refusal it said "eBay didn't take this listing" and, on the bar,
  // "publish again" -- the one answer that can make a second live listing.
  const unknown = !r.multi && outcomeUnknown(r);
  // Neither done nor refused: above all the unknown above, where "we can't
  // tell — check eBay first" is the whole message and the only thing
  // standing between the seller and a duplicate.
  const undecided = !r.multi && !cleared && (unknown || (!r.error && !publishedOk));
  const tone = cleared ? "info"
    : (r.error && !multiOk) || undecided ? "warn" : "ok";
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      role="region"
      aria-label="Publish result"
      data-publish-result
      className={cn(
        "relative rounded-card border-2 backdrop-blur shadow-float p-4 pr-11 bg-card/95",
        "max-h-[45dvh] overflow-y-auto",
        tone === "warn" ? "border-warning/50"
          : tone === "info" ? "border-line-strong" : "border-success/45",
      )}
    >
      {/* A real button, not a faint glyph: it was a 16px grey X in the
          corner, and a seller looking straight at the panel asked how to
          close it. Esc works too (above). */}
      <button
        type="button"
        onClick={dismiss}
        aria-label="Close the publish result"
        title="Close (Esc)"
        className="hit-48 absolute top-2.5 right-2.5 grid place-items-center size-9 rounded-full cursor-pointer border border-line bg-card text-ink-secondary shadow-card hover:text-ink hover:border-line-strong"
      >
        <X size={18} aria-hidden />
      </button>

      {r.multi && <MultiResultPanel r={r} onFix={onFix} />}

      {publishedOk && (
        <div className="flex gap-3">
          <CheckCircle2 size={20} className="text-success-ink shrink-0 mt-0.5" aria-hidden />
          <div className="text-sm text-ink min-w-0">
            {/* Live publishes swap to the PublishedScreen; this covers draft
                saves, dry runs, and preflight results. */}
            <p className="font-semibold">{r.message || "Done!"}</p>
            {r.dry_run && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs font-semibold text-ink-secondary inline-flex items-center gap-1">
                  <Eye size={12} aria-hidden /> View the exact eBay API payload
                </summary>
                <pre className="mt-2 text-xs bg-bg-sunken rounded-[10px] p-3 overflow-x-auto max-h-72">
                  {JSON.stringify(r.payload, null, 2)}
                </pre>
                {r.export_path && (
                  <p className="text-xs text-ink-faint mt-1.5">Saved to {r.export_path}</p>
                )}
              </details>
            )}
          </div>
        </div>
      )}

      {/* role=status around both lines: a Check again replaces them in
          place, and the new answer is read out rather than left silent. */}
      {(undecided || unknown) && (
        <div role="status">
          {undecided && (
            <p className="font-bold text-sm text-ink flex items-start gap-2">
              <AlertTriangle size={17} className="text-warning-ink shrink-0 mt-0.5" aria-hidden />
              {/* After a Check again eBay did answer -- "not yet", or "can't
                  say" -- so "didn't answer in time" would no longer be true. */}
              {unknown ? (r.checked ? "Still not confirmed" : UNCONFIRMED_PUBLISH)
                : (r.message || "This didn't go live.")}
            </p>
          )}
          {unknown && r.message && r.message !== UNCONFIRMED_PUBLISH && (
            <p className="mt-1.5 text-sm text-ink-secondary">{r.message}</p>
          )}
        </div>
      )}
      {/* What a "Check again" (the bar's primary button while eBay is in
          doubt) found when it was not the listing: role=status, so the answer
          is read out when it replaces the warning. */}
      {cleared && (
        <p role="status" className="text-sm text-ink flex items-start gap-2">
          <Info size={17} className="text-blue-ink shrink-0 mt-0.5" aria-hidden />
          <span className="min-w-0">{r.message || "Nothing is waiting on eBay."}</span>
        </p>
      )}

      {r.error && !r.multi && !unknown && (() => {
        // With issues to list, the headline is just the outcome. eBay's own
        // sentence for a refusal is its error 240 boilerplate — "the title
        // and/or description may contain improper words, or the listing or
        // seller may be in violation of eBay policy" — which blames the words
        // on a listing it would take, words and all, on another shipping
        // policy. It is kept, verbatim, under "eBay's exact message": the
        // refusal's own `message` when the server sent no `detail`, which is
        // every refusal from a create.
        //
        // A preflight is the app's own checklist, not eBay's answer, so it
        // keeps its own message and its "Blocking" heading.
        const refusal = !r.preflight && (r.issues || []).length > 0;
        const headline = refusal
          ? (w.isLive ? "eBay didn't take the update" : "eBay didn't take this listing")
          : (r.message || "eBay couldn't publish this yet");
        const exact = typeof r.detail === "string" ? r.detail
          : r.detail ? JSON.stringify(r.detail, null, 2)
            : refusal && r.message && r.message !== headline ? r.message : "";
        const shown = visibleIssues(r.issues);
        return (
          <div>
            <p className="font-bold text-sm text-ink flex items-center gap-2">
              <AlertTriangle size={17} className="text-warning-ink shrink-0" aria-hidden />
              {headline}
            </p>
            {r.issues?.length > 0 && (
              <div className={refusal ? "mt-3" : undefined}>
                <IssueList issues={r.issues} onFix={onFix} onAction={onAction} bare={refusal} />
              </div>
            )}
            {shown.some((i) => i.target === "account") && (
              <AskEbayWhy w={w} />
            )}
            {exact && (
              <details className="mt-3">
                <summary className="cursor-pointer text-xs font-semibold text-ink-secondary w-fit">
                  eBay's exact message
                </summary>
                <pre className="mt-2 text-xs bg-bg-sunken rounded-[10px] p-3 overflow-x-auto max-h-60 whitespace-pre-wrap">
                  {exact}
                </pre>
              </details>
            )}
          </div>
        );
      })()}
    </motion.div>
  );
}

// Where this publish goes: one toggle chip per connected marketplace. The
// chips themselves are MarketTargetChips in publishShared — the drafts grid
// already renders that exact component, and this file used to carry a
// byte-identical second copy. Both read the same remembered selection — one
// value, shared, so a divergence between them could only ever be a bug.
function MarketplaceChips({ w }) {
  const { otherConnected } = usePublishTargets();
  if (!w.chipTargets) return null;
  return (
    <MarketTargetChips
      selected={w.marketTargets}
      toggle={w.toggleMarketTarget}
      otherConnected={otherConnected}
    />
  );
}

/* "Ask AI" — the refine prompt, in the bar.
 *
 * It was a bar of its own under the page title, and the first thing on
 * the page was a box asking what to change about a listing nobody had read
 * yet. It is a button now, and the prompt opens when it is pressed. The
 * input stays MOUNTED while closed (hidden, not unrendered): it is how the
 * app's own tests recognise the editor, and a mounted input keeps whatever
 * was half-typed when the seller closed it. */
function AskAI({ w, open, onClose }) {
  const [prompt, setPrompt] = useState("");
  const apply = async () => {
    const ok = await w.refine(prompt);
    if (ok) { setPrompt(""); onClose(); }
  };
  return (
    <div className={cn("flex items-center gap-2.5", !open && "hidden")} data-ask-ai>
      <Sparkles size={17} className="text-blue-ink shrink-0" aria-hidden />
      <input
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") apply();
          if (e.key === "Escape") onClose();
        }}
        placeholder='Ask AI to change anything — "make the title punchier, price at $45"'
        aria-label="Refine listing with AI"
        className="flex-1 min-w-0 h-10 bg-bg-sunken rounded-input border border-line px-3 text-14 placeholder:text-ink-faint focus:border-blue focus:outline-none focus:ring-2 focus:ring-blue/25"
      />
      <Button variant="primary" size="sm" onClick={apply} disabled={!prompt.trim()}>
        Apply
      </Button>
    </div>
  );
}

// PublishBar — the primary action, pinned to the bottom of the workflow so
// Publish is always one tap away instead of stranded at the end of a long
// form. For a LIVE listing the actions flip to revise mode: Update Live
// Listing + End listing (on a published offer any eBay save goes straight to
// the live listing, so a "draft" would mislead).
//
// What the bar reports is ONE thing: what is stopping this listing from
// reaching eBay. It used to count "fields left to finish" off the per-card
// completion map, which swept in anything merely unfinished — so a seller
// chasing that number could tidy every card the bar named and still be told
// the listing wasn't ready. Now it lists w.blockers and nothing else: every
// chip is a field eBay itself refuses the listing over, each carrying its own
// label and jump target, and an empty list means Publish will go through.
//
// Delete, Check and Save to eBay drafts live in the header's ⋯ menu now
// (LISTING_REDESIGN.md, "Sticky bar"): the bar holds the two things a
// seller does on every listing, Done and Publish, plus Ask AI.
export function PublishBar({ w }) {
  const { canPublishLive, setSession, openListings, openSettings,
    health, listingsState, activeBulk } = useApp();
  const { confirm } = useToast();
  const [askOpen, setAskOpen] = useState(false);
  const blockers = w.blockers;
  const ready = blockers.length === 0;
  // Never name a count without SAYING WHICH — these chips name each blocking
  // field and clicking one scrolls straight to it.
  const jumpTo = (target) => {
    w.setFixTarget(null);
    requestAnimationFrame(() => w.setFixTarget(target));
  };
  const onFix = (target) => {
    // The fix lives on Settings: land on the card that holds it.
    if (target === "location") { openSettings("shipping"); return; }
    if (target === "policies") { openSettings("returns-payment"); return; }
    jumpTo(target);
  };
  // A fix eBay has already said yes to — "it goes through on “Priority
  // Mail”" — done in the one press: the field changes on the form AND the
  // publish goes out with it, so there is nothing left to find or retype.
  const onAction = (action) => {
    if (action?.kind !== "use_policy" || !action.field) return;
    w.publish("live", { [action.field]: action.value });
  };
  // The last press came back refused. "Ready to publish" under a panel
  // saying eBay refused it was the bar and the panel contradicting each
  // other on one screen — the bar checks the fields, eBay checked the rest.
  // Not after an unconfirmed publish, though: that is no refusal, and "fix
  // what's above, then publish again" is the wrong thing to say about it.
  const lastUnknown = !!w.publishResult && outcomeUnknown(w.publishResult);
  // The record says an eBay create of this listing is in doubt, though no
  // result in memory says so: the editor was opened after a reload, on
  // another device, or after the panel was closed. Unless a check in this
  // visit has just settled it.
  const settledHere = !!w.publishResult?.checked && !lastUnknown;
  const recordDoubt = !settledHere && !w.publishResult?.published && !!w.publishDoubt;
  // While eBay is in doubt the next step is to ask, not to publish: the
  // server would send nothing anyway, and a Publish button beside "check
  // first" says the opposite of the sentence next to it.
  const ebayTargeted = !w.chipTargets || w.chipTargets.includes("ebay");
  const askFirst = (lastUnknown || recordDoubt) && ebayTargeted && !!w.checkAgain;
  const lastRefused = !lastUnknown && !!(w.publishResult?.error && !w.publishResult?.preflight
    && !w.publishResult?.multi && (w.publishResult?.issues || []).length);
  const doubt = lastRefused || lastUnknown || recordDoubt;

  // A draft is saved on the way out, not discarded: autosave has been
  // sending edits all along (useListingForm) and this sends the rest, so
  // there is nothing to confirm. The question stays for a live listing --
  // its edits go to eBay with Update, never by a timer -- and for a draft
  // whose last save failed, where "discarded" is true again.
  //
  // Where Done lands: back on the batch when the draft was opened out of
  // one (clearing the session alone brings the queue back -- it is still
  // in memory), else the drafts; a live listing goes back to Manage.
  const askCancel = async () => {
    const mustConfirm = w.isLive || w.saveStatus === "off" || w.saveStatus === "error";
    if (mustConfirm) {
      if (!(await confirm({
        title: "Close without saving?",
        message: w.isLive
          ? "Changes you made here since the last update are discarded — the live listing stays as it is on eBay."
          : "Changes since the last save are discarded — the listing stays in Drafts exactly as last saved.",
        confirmLabel: "Close",
      }))) return;
      w.discardUnsaved();   // as the dialog just promised
    } else {
      await w.flushSave();
    }
    setSession(null);
    if (activeBulk && !w.isLive) return;
    openListings(w.isLive ? "active" : "drafts");
  };

  const askEnd = async () => {
    // Which of the two endings this is — kept under Inactive for the grace
    // period, or removed on the spot because the record is only a copy of an
    // eBay listing. The server decides; this reads the same rule so the
    // dialog can say which before the call is made. The record is looked up
    // in the store because `keptWhenEnded` asks about the ROW (its id, its
    // local photos), not about the form being edited.
    const item = listingsState.items.find((i) => i.id === w.sessionId)
      || { id: w.sessionId };
    const kept = keptWhenEnded(item);
    const days = endedGraceDays(health);
    if (await confirm({
      title: "End this listing on eBay?",
      message: kept
        ? "It comes off eBay immediately and moves to Inactive, where you can "
          + `relist it. We clear it out after ${days} days.`
        : "It comes off eBay immediately, and this listing is removed from "
          + "the app — it's a copy of your eBay listing, so there's nothing "
          + "of yours in it to keep.",
      confirmLabel: kept ? "End listing" : "End & remove",
      danger: true,
    })) w.endListing();
  };

  // The headline names the obstacle, not the workload: "1 field left to
  // finish" reads like a chore list and says nothing about consequence. A
  // listing that's already live gets its own wording — it plainly IS on eBay,
  // so the thing at risk is the update, not the listing.
  // Named for the marketplaces this publish is going to, never "eBay" by
  // habit: with Etsy among the chips the list includes Etsy's own asks.
  const n = blockers.length;
  const many = n === 1 ? "1 field" : `${n} fields`;
  const names = marketNames(w.chipTargets);
  const status = w.isLive
    ? {
        head: ready ? "Live on eBay" : blockerHeadline(blockers, w.chipTargets),
        // Only drawn when ready; a blocked bar shows the blocker chips.
        sub: "Edits update the live listing.",
      }
    : askFirst
      // Ahead of the blockers: a listing that may already be live is not
      // "kept off eBay" by a field, and the next step is the same either way.
      ? {
          head: "Not confirmed yet",
          sub: (lastUnknown ? w.publishResult?.state : w.publishDoubt) === "pending"
            ? "This is still being sent to eBay. Check again in a minute."
            : recordDoubt
              ? "Its last publish was never confirmed. Check again to ask eBay before publishing."
              : `Check your ${names} listings, or check again here, before publishing again.`,
        }
    : {
        head: ready ? (lastUnknown || recordDoubt ? "Not confirmed yet"
          : lastRefused ? `Not on ${names} yet` : "Ready to publish")
          : `${many} ${n === 1 ? "is" : "are"} keeping this off ${names}`,
        // Nothing to add to "Ready to publish" when the button beside it
        // does what it says; a dry run is the one case where it doesn't, and
        // a refusal above is the other.
        sub: ready && lastUnknown ? `Check your ${names} listings before publishing again.`
          : ready && lastRefused ? "Fix what's above, then publish again."
          : canPublishLive ? "" : "Dry run — connect eBay to publish for real.",
      };

  const targetCount = (w.chipTargets || []).length;
  const liveLabel = targetCount > 1
    ? `Publish to ${targetCount} marketplaces`
    : canPublishLive ? "Publish Live" : "Publish";

  return (
    // Pinned to `--bottom-chrome`, the one number for "where the bottom of
    // the screen is" (styles/tokens.css, lib/viewport.js): the home
    // indicator, plus the tab bar on the screens that show it. This used to
    // be `6rem + the safe area`, a figure measured by hand against the tab
    // bar and re-measured each time the bar changed (bottom-20, then 5rem,
    // then 6rem -- each one found by a tap on "Publish Live" starting a NEW
    // listing instead). The bar reports its own height now. `npm run reach`
    // is still the check.
    //
    // `keyboard:static`: while the seller is typing, the bar goes back to
    // its place at the end of the form instead of floating over the field
    // being typed in -- on a phone it and the keyboard together left a
    // third of the screen for the form.
    <div
      data-publish-bar
      className="sticky bottom-[calc(var(--bottom-chrome)+0.75rem)] keyboard:static z-30 pt-1 flex flex-col gap-2"
    >
      <ResultPanel w={w} onFix={onFix} onAction={onAction} />
      <div className={cn(
        "rounded-card border-2 backdrop-blur shadow-float p-3.5 sm:p-4 bg-card/95",
        "flex flex-col gap-3",
        ready && !doubt ? "border-success/45" : "border-warning/50",
      )}>
        <MarketplaceChips w={w} />
        <AskAI w={w} open={askOpen} onClose={() => setAskOpen(false)} />
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <span className="flex items-center gap-3 min-w-0 flex-1">
          <span className={cn(
            "grid place-items-center size-10 rounded-full shrink-0",
            ready && !doubt ? "bg-success-soft text-success-ink" : "bg-warning-soft text-warning-ink",
          )}>
            {ready && !doubt
              ? <CheckCircle2 size={20} aria-hidden />
              : <AlertTriangle size={20} aria-hidden />}
          </span>
          <span className="min-w-0">
            <span className="block text-15 sm:text-base font-bold text-ink leading-tight truncate">
              {status.head}
            </span>
            {ready || askFirst ? (
              status.sub && (
                <span className="block text-13 text-ink-secondary leading-snug mt-0.5">
                  {status.sub}
                </span>
              )
            ) : (
              <span className="flex flex-wrap items-center gap-1.5 mt-1">
                {blockers.map((b) => (
                  <button
                    key={b.key}
                    type="button"
                    onClick={() => jumpTo(b.target)}
                    title={b.why}
                    className="inline-flex items-center gap-1 rounded-full bg-warning-soft border border-warning/40 px-2.5 py-0.5 text-12 font-bold text-warning-ink cursor-pointer hover:border-warning transition-colors"
                  >
                    {b.label} <ArrowRight size={11} aria-hidden />
                  </button>
                ))}
              </span>
            )}
          </span>
        </span>
        {/* flex-wrap, and shrink-0 only from sm up. Every child is a Button,
            and Button's base class is whitespace-nowrap, so with nowrap +
            shrink-0 this row could not give way anywhere: at 375px five
            buttons measured 582px inside a 311px card, which put "Save Draft"
            54px past the right edge and "Publish Live" entirely off-screen.
            The app's primary action was unreachable on every phone size Apple
            sells, and the page scrolled sideways instead of saying so. */}
        <span className="flex flex-wrap items-center justify-end gap-2.5 w-full sm:w-auto sm:shrink-0">
          <Button variant="ghost" size="md" onClick={() => setAskOpen((o) => !o)}
            aria-expanded={askOpen} aria-label="Ask AI to change the listing">
            <Sparkles aria-hidden className="text-blue-ink" /> <span className="hidden sm:inline">Ask AI</span>
          </Button>
          {w.isLive ? (
            <>
              <Button variant="ghost" size="md" onClick={askCancel} aria-label="Cancel editing">
                Cancel
              </Button>
              <Button variant="secondary" size="lg" onClick={askEnd}>
                <Ban aria-hidden /> End
              </Button>
              <Button variant="primary" size="lg" className="flex-1 sm:flex-none" onClick={() => w.publish("live")}>
                <RefreshCw aria-hidden /> Update Live Listing
              </Button>
            </>
          ) : (
            <>
              {/* "Done", not "Cancel": on a draft this saves what is left
                  and closes -- nothing is cancelled. (The live bar keeps
                  Cancel: there, leaving really does drop the edits.) */}
              <Button variant="secondary" size="lg" onClick={askCancel} aria-label="Done editing">
                Done
              </Button>
              {askFirst ? (
                <Button variant="primary" size="lg" className="flex-1 sm:flex-none"
                  onClick={w.checkAgain} loading={w.checking} disabled={w.checking}>
                  <RefreshCw aria-hidden /> Check again
                </Button>
              ) : (
                <Button variant="primary" size="lg" className="flex-1 sm:flex-none" onClick={() => w.publish("live")}>
                  <Rocket aria-hidden /> {liveLabel}
                </Button>
              )}
            </>
          )}
        </span>
        </div>
      </div>
    </div>
  );
}
