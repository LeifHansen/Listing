import { useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { SiteLink } from "@/components/ui/SiteLink";
import { useApp } from "@/store";

/* Who the photos actually go to, in the words the consent has to use, for a
 * server that does not send its own list (one without accounts, or an older
 * one). Read off the server's capability flags rather than written down
 * here: the identify pass runs on Google's Gemini whenever GOOGLE_API_KEY is
 * set (see config.identify_provider), and a consent that names a recipient
 * the photos do not go to -- or leaves out one they do -- is not the
 * permission guideline 5.1.2(i) asks for. Exported for the test. */
export function aiRecipients(health) {
  const out = [];
  if (health?.google_ai_configured) {
    out.push({ name: "Gemini", what: "a third-party AI service" });
  }
  // Anthropic unless the server says it has only Google: the Claude passes
  // (research, refine) run whenever its key is set, and a health read that
  // has not landed yet must not produce a consent naming nobody.
  if (health?.anthropic_configured || !out.length) {
    out.push({ name: "Anthropic", what: "the maker of the Claude AI" });
  }
  return out;
}

/* The list the server sent (services/ai_consent.disclosure): each provider by
 * name, with what it receives. */
function ServerList({ disclosure }) {
  const optional = disclosure.optional || [];
  const marketplaces = disclosure.marketplaces || [];
  return (
    <div className="flex flex-col gap-3 text-base">
      <p className="text-ink">
        To identify your item and write the listing, Thryft Shop sends your
        content to these AI services:
      </p>
      <ul className="flex flex-col gap-2">
        {disclosure.recipients.map((r) => (
          <li key={r.key || r.name} className="rounded-tile border border-line p-3">
            <strong className="text-ink">{r.name}</strong>
            <span className="block text-ink-secondary">{r.receives}</span>
          </li>
        ))}
      </ul>
      {optional.length > 0 && (
        <p className="text-ink-secondary">
          {optional.map((o) => `${o.name}: ${o.receives}`).join(" ")}
        </p>
      )}
      <p className="text-ink-secondary">
        They use it only to make your listing — not for ads.
        {marketplaces.length > 0 && (
          <> Your listing goes to {marketplaces.map((m) => m.name).join(" or ")} only
            when you publish there.</>
        )}{" "}
        You can withdraw this in Account settings at any time; after that,
        nothing more is sent.
      </p>
    </div>
  );
}

function HealthList({ recipients }) {
  return (
    <p className="text-base text-ink-secondary">
      To identify your item and write the listing, your photos are sent to{" "}
      {recipients.map((r, i) => (
        <span key={r.name}>
          {i > 0 && " and "}
          <strong className="text-ink">{r.name}</strong> ({r.what})
        </span>
      ))}. They're used only to create your listing — never for ads, and
      never shared beyond eBay when you publish there.
    </p>
  );
}

/* The AI question, before anything is sent to an AI service.
 *
 * Apple's guideline 5.1.2(i) requires explicit permission BEFORE personal
 * data (photos can show people, homes, addresses) is shared with a
 * third-party AI — disclosure in the privacy policy alone isn't enough.
 * lib/aiConsent raises it ("ai-consent:needed") before the first AI request
 * and whenever the server refuses one because this account has not agreed to
 * the current list; this dialog is its UI.
 *
 * "Agree and continue" is not done until the account's answer is recorded
 * (detail.accept resolves): while it is being sent the button says so, a
 * failure is said here and the question stays, and a list that changed while
 * the seller read it is shown again to agree to. */
export function AiConsentDialog() {
  const { health } = useApp();
  const [pending, setPending] = useState(null); // the event's detail | null
  const [disclosure, setDisclosure] = useState(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const answered = useRef(false);

  useEffect(() => {
    const onNeeded = (e) => {
      // Marked synchronously, inside the dispatch, so lib/aiConsent can tell
      // "the dialog took this" from "nobody was listening". Without it, an
      // ask that reached no one left the upload waiting forever.
      e.detail.shown = true;
      answered.current = false;
      setPending(e.detail);
      setDisclosure(e.detail.disclosure || null);
      setProblem("");
      setNotice("");
      setSending(false);
    };
    window.addEventListener("ai-consent:needed", onNeeded);
    return () => window.removeEventListener("ai-consent:needed", onNeeded);
  }, []);

  const close = () => { setPending(null); setSending(false); };

  const decline = () => {
    if (!pending || sending || answered.current) return;
    answered.current = true;
    pending.decline();
    close();
  };

  const agree = async () => {
    if (!pending || sending || answered.current) return;
    setSending(true);
    setProblem("");
    try {
      const out = await pending.accept();
      if (out?.disclosure) {
        // The list changed while the seller read it: this is the one they
        // would be agreeing to, so it is shown, and asked about, again.
        setDisclosure(out.disclosure);
        setNotice(out.notice || "The list of AI services changed. Please read it again.");
        setSending(false);
        return;
      }
      answered.current = true;
      close();
    } catch (e) {
      setProblem(e?.message
        ? `Your answer wasn't saved: ${e.message}`
        : "Your answer wasn't saved. Check your connection and try again.");
      setSending(false);
    }
  };

  const fromServer = Array.isArray(disclosure?.recipients) && disclosure.recipients.length > 0;

  return (
    <Dialog open={!!pending} onClose={decline} title="Before the AI sees your photos"
      closeOnBackdrop={!sending}>
      <div className="flex flex-col gap-4">
        <Sparkles size={20} className="text-blue-ink" aria-hidden />
        {notice && (
          <p role="status" className="text-base font-semibold text-ink">{notice}</p>
        )}
        {fromServer
          ? <ServerList disclosure={disclosure} />
          : <HealthList recipients={aiRecipients(health)} />}
        <p className="text-base text-ink-secondary">
          More in our{" "}
          <SiteLink path="/privacy-policy" className="text-blue-ink underline">
            privacy policy</SiteLink>. Without AI you can still write a listing
          yourself.
        </p>
        {problem && (
          <p role="alert" className="text-base text-error-ink">{problem}</p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button variant="ghost" onClick={decline} disabled={sending}>Not now</Button>
          <Button variant="primary" onClick={agree} loading={sending}>
            {sending ? "Saving your answer…" : "Agree and continue"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
