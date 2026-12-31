import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toaster";
import {
  aiConsentStanding, allowAi, hasAiConsent, withdrawAiConsent,
} from "@/lib/aiConsent";

function day(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? ""
    : d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

/* Where this account stands on AI, and the two things a seller can do about
 * it: allow it (the same question an upload asks) or withdraw it.
 *
 * Read from the server each time the row is opened (GET /api/ai-consent):
 * the account's record is the answer, not this device's note, so a yes
 * given on another phone shows here and a withdrawal here stops every
 * device. Nothing is said to have changed until the server has recorded it.
 * On a server that keeps no record (no accounts) the device's note is the
 * whole of it, and that is what is shown. */
export function AiConsentCard() {
  const { toast, confirm } = useToast();
  const [standing, setStanding] = useState(undefined); // undefined: loading
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  const read = useCallback(async () => {
    setProblem("");
    try {
      setStanding(await aiConsentStanding());
    } catch (e) {
      setStanding(undefined);
      setProblem(e?.message || "Couldn't read your AI settings just now.");
    }
  }, []);

  useEffect(() => {
    let live = true;
    aiConsentStanding().then(
      (s) => { if (live) setStanding(s); },
      (e) => { if (live) setProblem(e?.message || "Couldn't read your AI settings just now."); },
    );
    return () => { live = false; };
  }, []);

  const allow = async () => {
    setBusy(true);
    try {
      await allowAi();
      await read();
      toast("AI drafting is on for your account.", { kind: "success" });
    } catch (e) {
      // A "Not now" in the dialog is an answer, not a failure: say nothing.
      if (e?.code !== "ai_consent_declined") {
        toast(`Couldn't turn on AI drafting: ${e.message}`, { kind: "error" });
      }
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async () => {
    if (!(await confirm({
      title: "Withdraw your OK for AI?",
      message: "From now on nothing is sent to the AI services. Identifying "
        + "photos, AI drafts and AI pricing stop until you allow them again. "
        + "Your listings stay as they are, and you can still write listings "
        + "yourself.",
      confirmLabel: "Withdraw",
    }))) return;
    setBusy(true);
    try {
      const after = await withdrawAiConsent();
      setStanding(after);
      toast("Withdrawn. Nothing more is sent to the AI services.", { kind: "success" });
    } catch (e) {
      // Not recorded, so not withdrawn: the account still allows it.
      toast(`Couldn't withdraw it: ${e.message} Nothing has changed.`, { kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  if (problem) {
    return (
      <div className="flex flex-col gap-3 pb-4 text-base">
        <p role="alert" className="text-error-ink">{problem}</p>
        <div><Button variant="secondary" onClick={read}>Try again</Button></div>
      </div>
    );
  }
  if (standing === undefined) {
    return <p className="pb-4 text-base text-ink-secondary" role="status">Checking your AI settings…</p>;
  }

  // A server that records nothing: this device's answer is the setting.
  const recorded = !!standing?.required;
  const on = recorded ? !!standing.granted : hasAiConsent();
  const recipients = Array.isArray(standing?.recipients) ? standing.recipients : [];

  let state;
  if (on) {
    state = recorded && standing.granted_at
      ? `On. You allowed it on ${day(standing.granted_at)}.`
      : "On.";
  } else if (recorded && standing.stale) {
    state = "Off. The list of AI services changed since you agreed, so it stays off "
      + "until you agree to the new list.";
  } else if (recorded && standing.revoked_at) {
    state = `Off. You withdrew it on ${day(standing.revoked_at)}.`;
  } else {
    state = "Off. You haven't allowed it yet.";
  }

  return (
    <div className="flex flex-col gap-3 pb-4 text-base">
      <p className="text-ink"><strong>AI drafting:</strong> {state}</p>
      {recipients.length > 0 && (
        <div>
          <p className="text-ink-secondary">When it's on, your content goes to:</p>
          <ul className="mt-1 flex flex-col gap-1.5">
            {recipients.map((r) => (
              <li key={r.key || r.name} className="text-ink-secondary">
                <strong className="text-ink">{r.name}</strong> — {r.receives}
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-ink-secondary">
        Without it you can still write and publish listings yourself.
      </p>
      <div className="flex flex-wrap gap-2">
        {on
          ? <Button variant="secondary" onClick={withdraw} loading={busy}>Withdraw AI permission</Button>
          : <Button variant="primary" onClick={allow} loading={busy}>Allow AI drafting</Button>}
      </div>
    </div>
  );
}
