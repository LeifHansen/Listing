import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, BadgeCheck, Check, Combine, Copy } from "lucide-react";
import { cn } from "@/lib/utils";
import { postJson } from "@/lib/api";
import { isSingleCard } from "@/lib/cards";
import { useToast } from "@/components/ui/Toaster";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";

/* The batch screen's card review: every single trading card the batch
   drafted, in one list, with what each still needs.

   It renders nothing for a batch without cards, so the batch screen is
   unchanged for everything else. For one with cards it asks the server
   (POST /api/cards/review, read-only) and offers three things:

     - CONFIRM: tick the cards whose identification is right and confirm
       them in one go. A card whose PSA record disagrees with its photos is
       never confirmed this way -- that is a decision for its own panel --
       and an ungraded card's condition is not confirmed here either: that
       one is looked at card by card.
     - COPIES: drafts the server thinks are copies of one printing in one
       condition can become ONE listing with a quantity, if the seller says
       so. Slabs and serial-numbered cards are never offered: two PSA 10s of
       the same card are two items with two certificates.
     - SHOT TWICE: two drafts that are the same physical card (one
       certificate number, one serial) -- usually the same slab scanned
       twice -- are pointed out, never merged or deleted for the seller. */
export function CardBatchReview({ drafts, onOpen, onChanged }) {
  const ids = useMemo(() => (drafts || [])
    .filter((d) => isSingleCard(d.listing?.card)).map((d) => String(d.id)), [drafts]);
  if (!ids.length) return null;
  return <ReviewBody ids={ids} onOpen={onOpen} onChanged={onChanged} />;
}

function ReviewBody({ ids, onOpen, onChanged }) {
  const { toast, confirm } = useToast();
  const [review, setReview] = useState(null);
  const [error, setError] = useState("");
  const [ticked, setTicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const key = ids.join(",");

  useEffect(() => {
    let live = true;
    postJson("/api/cards/review", { session_ids: key.split(",") })
      .then((r) => { if (live) { setReview(r); setError(""); } })
      .catch((e) => { if (live) setError(e.message || "Couldn't load the cards."); });
    return () => { live = false; };
  }, [key, refresh]);

  if (error && !review) {
    return (
      <Card className="py-3.5 border-warning/40">
        <p className="text-sm text-ink">Couldn&apos;t load the card review: {error}</p>
      </Card>
    );
  }
  if (!review || !(review.cards || []).length) return null;

  const cards = review.cards;
  const byId = new Map(cards.map((c) => [c.session_id, c]));
  const name = (sid) => byId.get(sid)?.title || "Untitled card";
  // What can be confirmed in bulk: not yet confirmed, and no disagreement
  // with a certificate record waiting on the seller.
  const confirmable = cards.filter((c) => !c.confirmed
    && !(c.problems || []).some((p) => p.startsWith("The PSA record")));
  const tickedNow = confirmable.filter((c) => ticked.has(c.session_id));
  const needs = cards.filter((c) => (c.problems || []).length > 0).length;
  const verified = cards.filter((c) => c.verified).length;

  const reload = () => { setTicked(new Set()); setRefresh((n) => n + 1); onChanged?.(); };

  const confirmTicked = async () => {
    if (!tickedNow.length || busy) return;
    setBusy(true);
    try {
      const r = await postJson("/api/cards/confirm",
        { session_ids: tickedNow.map((c) => c.session_id) });
      const done = (r.confirmed || []).length;
      const skipped = r.skipped || [];
      toast(`${done} card${done === 1 ? "" : "s"} confirmed`
        + (skipped.length ? ` — ${skipped.length} skipped: ${skipped[0].reason}` : "."),
      { kind: skipped.length ? "warning" : "success" });
      reload();
    } catch (e) {
      toast(`Couldn't confirm the cards: ${e.message}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const combine = async (group) => {
    if (busy) return;
    if (!(await confirm({
      title: `List ${group.length} copies as one listing?`,
      message: `"${name(group[0])}" stays, with a quantity of ${group.length}; the other `
        + `${group.length - 1} draft${group.length === 2 ? " is" : "s are"} deleted. `
        + "Only do this if they really are the same card in the same condition.",
      confirmLabel: "Combine",
    }))) return;
    setBusy(true);
    try {
      const r = await postJson("/api/cards/combine", { session_ids: group });
      toast(`Combined into one listing with a quantity of ${r.quantity}.`, { kind: "success" });
      reload();
    } catch (e) {
      toast(`Couldn't combine them: ${e.message}`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  const toggle = (sid) => setTicked((cur) => {
    const next = new Set(cur);
    if (!next.delete(sid)) next.add(sid);
    return next;
  });
  const allTicked = confirmable.length > 0 && tickedNow.length === confirmable.length;

  return (
    <Card className="flex flex-col gap-4" aria-label="Cards in this batch" role="region">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1 min-w-[13rem]">
          <h2 className="font-bold text-[16px] text-ink">
            {cards.length} card{cards.length === 1 ? "" : "s"} in this batch
          </h2>
          <p className="text-[13px] text-ink-secondary">
            {verified} matched to a PSA record · {needs} need{needs === 1 ? "s" : ""} a look
          </p>
        </div>
        {confirmable.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <Button size="md" variant="ghost" disabled={busy}
              onClick={() => setTicked(allTicked ? new Set()
                : new Set(confirmable.map((c) => c.session_id)))}>
              {allTicked ? "Untick all" : "Tick all"}
            </Button>
            <Button size="md" variant="primary" disabled={!tickedNow.length || busy}
              onClick={confirmTicked}>
              <Check aria-hidden /> Confirm {tickedNow.length || ""} ticked
            </Button>
          </div>
        )}
      </div>

      {(review.shot_twice || []).map((group) => (
        <div key={`twice-${group.join("-")}`}
          className="rounded-tile border border-warning/40 bg-warning-soft p-3 flex flex-col gap-2">
          <p className="text-sm text-ink flex items-start gap-2">
            <Copy size={16} aria-hidden className="text-warning shrink-0 mt-0.5" />
            <span>
              <strong>The same card, drafted {group.length} times</strong> — the same
              certification or serial number. Keep one and delete the other
              {group.length > 2 ? "s" : ""} from the grid below.
            </span>
          </p>
          <div className="flex flex-wrap gap-2">
            {group.map((sid) => (
              <Button key={sid} size="md" variant="secondary" onClick={() => onOpen?.(sid)}>
                Open “{name(sid).slice(0, 40)}”
              </Button>
            ))}
          </div>
        </div>
      ))}

      {(review.copies || []).map((group) => (
        <div key={`copies-${group.join("-")}`}
          className="rounded-tile border border-line p-3 flex flex-col gap-2">
          <p className="text-sm text-ink flex items-start gap-2">
            <Combine size={16} aria-hidden className="text-blue shrink-0 mt-0.5" />
            <span>
              <strong>{group.length} copies of “{name(group[0]).slice(0, 60)}”</strong> in the
              same condition. They can be one listing with a quantity of {group.length}.
            </span>
          </p>
          <Button size="md" variant="secondary" className="self-start" disabled={busy}
            onClick={() => combine(group)}>
            List as one, quantity {group.length}
          </Button>
        </div>
      ))}

      <ul className="flex flex-col divide-y divide-line">
        {cards.map((c) => {
          const can = confirmable.includes(c);
          const problems = c.problems || [];
          return (
            <li key={c.session_id} className="py-3 flex items-start gap-3">
              <input type="checkbox" className="size-5 mt-1 accent-blue shrink-0"
                aria-label={`Confirm ${c.title || "this card"}`}
                checked={ticked.has(c.session_id) && can} disabled={!can || busy}
                onChange={() => toggle(c.session_id)} />
              <div className="flex-1 min-w-0 flex flex-col gap-1">
                <p className="text-[14px] font-semibold text-ink truncate">{c.title || "Untitled card"}</p>
                <p className="text-[13px] text-ink-secondary flex flex-wrap items-center gap-x-2 gap-y-1">
                  {c.verified ? (
                    <span className="inline-flex items-center gap-1 text-success font-semibold">
                      <BadgeCheck size={14} aria-hidden /> PSA certification record matched
                    </span>
                  ) : c.kind === "graded" ? (
                    <span>{[c.grader, c.grade].filter(Boolean).join(" ")} — read from the label, not verified</span>
                  ) : (
                    <span>Ungraded</span>
                  )}
                  {c.confirmed && <span className="text-ink">· Confirmed</span>}
                </p>
                {problems.length > 0 && (
                  <ul className="flex flex-col gap-0.5">
                    {problems.map((p) => (
                      <li key={p} className={cn("text-[13px] text-warning flex items-center gap-1.5")}>
                        <AlertTriangle size={13} aria-hidden /> {p}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <Button size="md" variant="ghost" onClick={() => onOpen?.(c.session_id)}
                aria-label={`Open ${c.title || "this card"}`}>
                Open
              </Button>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
