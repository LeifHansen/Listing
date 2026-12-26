import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, RefreshCw, Trash2 } from "lucide-react";
import { api, patchJson, postJson } from "@/lib/api";
import { Button } from "@/components/ui/Button";
import { Field, Input, Select, Toggle } from "@/components/ui/fields";
import { TagPill } from "@/components/ui/badges";
import { EmptyState } from "@/components/ui/EmptyState";
import { SiteLink } from "@/components/ui/SiteLink";
import { useToast } from "@/components/ui/Toaster";
import { PanelUnavailable } from "./PanelUnavailable";

// --- Teach the AI: the reference links an expert reads ----------------------
//
// A reference link is how a seller teaches one of the AI's experts without a
// deploy: paste a URL — a catalogue raisonné, a Levi's dating chart, a glass
// mark reference — write a line about what it is for, and the expert reads it
// on every draft it applies to.
//
// The card makes ONE distinction visible, because it is the one that decides
// what the feature can and cannot do: the NOTE is the seller's instruction,
// and the SUMMARY is what the AI read off somebody else's web page and treats
// as evidence. Sellers who understand that write better notes, and sellers who
// do not are the ones who would otherwise expect a linked page to be obeyed.
export function ExpertKnowledge() {
  const { toast } = useToast();
  const [state, setState] = useState(null);     // {references, cap} | {error}
  const [experts, setExperts] = useState([]);
  const [expert, setExpert] = useState("art");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [retrying, setRetrying] = useState("");   // the id being re-read
  const noteRef = useRef(null);

  const load = useCallback(() => {
    api("/api/expert-knowledge")
      .then(setState)
      .catch((e) => setState({ error: e.message || "unavailable" }));
  }, []);

  useEffect(() => {
    load();
    api("/api/experts")
      .then((d) => setExperts(d.experts || []))
      .catch(() => setExperts([{ name: "art" }]));
  }, [load]);

  const ready = Boolean(url.trim() && note.trim());
  // A ref as well as the state: two Returns inside one frame both read
  // `saving` from before the first, and would save the reference twice.
  const inFlight = useRef(false);
  const add = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setSaving(true);
    try {
      await postJson("/api/expert-knowledge", { expert, url, note });
      setUrl(""); setNote("");
      toast("Saved — reading the page now.", { kind: "success" });
      load();
    } catch (e) {
      toast(`Couldn't save: ${e.message}`, { kind: "error" });
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const toggle = async (row) => {
    try {
      await patchJson(`/api/expert-knowledge/${row.id}`, { enabled: !row.enabled });
      load();
    } catch (e) { toast(`Couldn't change that: ${e.message}`, { kind: "error" }); }
  };

  const remove = async (row) => {
    try {
      await api(`/api/expert-knowledge/${row.id}`, { method: "DELETE" });
      load();
    } catch (e) { toast(`Couldn't remove that: ${e.message}`, { kind: "error" }); }
  };

  // Reading a page again. Most of the reasons a reference fails are about the
  // moment rather than the page — the site was busy, it asked for consent, our
  // summariser was down — and the server retries those twice on its own. This
  // is what a seller has after that, and without it the only way to re-read a
  // page was to delete the reference and type it in again.
  const retry = async (row) => {
    setRetrying(row.id);
    try {
      await postJson(`/api/expert-knowledge/${row.id}/refresh`, {});
      toast("Reading the page again…", { kind: "success" });
      // The read happens off the request, so the row is still showing the old
      // error for a moment. Come back for it rather than claiming it's fixed.
      setTimeout(load, 4000);
    } catch (e) {
      toast(`Couldn't try again: ${e.message}`, { kind: "error" });
    } finally {
      setRetrying("");
    }
  };

  if (!state) return <div className="ai-shimmer h-16 rounded-tile mt-4" aria-hidden />;
  if (state.error) {
    return <PanelUnavailable message="Couldn’t load your references." onRetry={load} />;
  }

  const rows = state.references || [];
  const mine = rows.filter((r) => r.editable);

  return (
    <div className="flex flex-col gap-4">

      {/* A form, so Return on the last field saves -- and Return in the
          address moves on to the note instead of doing nothing. */}
      <form
        noValidate
        className="flex flex-col gap-3 max-w-lg"
        onSubmit={(e) => { e.preventDefault(); add(); }}
      >
        <Field label="Which expert">
          <Select value={expert} onChange={(e) => setExpert(e.target.value)}>
            {experts.map((x) => (
              <option key={x.name} value={x.name}>{x.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Page address" note="https:// only.">
          <Input value={url} onChange={(e) => setUrl(e.target.value)}
                 name="url" type="url" inputMode="url" autoComplete="url"
                 autoCapitalize="none" autoCorrect="off" spellCheck={false}
                 enterKeyHint="next" placeholder="https://…"
                 onKeyDown={(e) => {
                   if (e.key !== "Enter" || note.trim()) return;
                   e.preventDefault();
                   noteRef.current?.focus();
                 }} />
        </Field>
        <Field label="What it’s for">
          <Input ref={noteRef} value={note} onChange={(e) => setNote(e.target.value)}
                 name="note" enterKeyHint="done"
                 placeholder="Use this to date Fenton glass marks." />
        </Field>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="submit" disabled={!ready} loading={saving}>
            {saving ? "Saving…" : "Save reference"}
          </Button>
          {state.cap ? (
            <span className="text-13 text-ink-secondary">
              {mine.length} of {state.cap} saved
            </span>
          ) : null}
        </div>
      </form>

      {rows.length === 0 ? (
        <EmptyState title="No references yet" />
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map((row) => (
            <li key={row.id}
                className="rounded-tile border border-line p-3 flex flex-col gap-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <TagPill>{row.expert}</TagPill>
                    {row.scope === "global" ? (
                      <TagPill>Built in</TagPill>
                    ) : null}
                    {!row.enabled ? <TagPill>Off</TagPill> : null}
                  </div>
                  <p className="text-13 mt-1 break-words">{row.note}</p>
                  <SiteLink path={row.url} className="text-12 break-all">
                    {row.url}
                  </SiteLink>
                </div>
                {row.editable ? (
                  <div className="flex items-center gap-2 shrink-0">
                    <Toggle checked={!!row.enabled} onChange={() => toggle(row)}
                            label="On" />
                    <Button variant="ghost" onClick={() => remove(row)}
                            aria-label="Remove reference">
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                ) : null}
              </div>

              {/* What the AI actually took from the page, labelled as what it
                  is. A seller who can see the summary can tell whether the
                  link is doing anything — and a reference that silently
                  stopped working is worse than none, so the error shows in the
                  same place. */}
              {row.fetch_error ? (
                <div className="flex flex-col gap-1.5 items-start">
                  <p className="text-13 text-warning-ink flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden />
                    <span className="break-words min-w-0">{row.fetch_error}</span>
                  </p>
                  {row.editable ? (
                    <Button variant="secondary" size="sm"
                            disabled={retrying === row.id}
                            onClick={() => retry(row)}>
                      <RefreshCw aria-hidden />
                      {retrying === row.id ? "Reading…" : "Try again"}
                    </Button>
                  ) : null}
                </div>
              ) : row.distillate ? (
                <details className="text-13 text-ink-secondary">
                  <summary className="cursor-pointer py-3 -my-2 touch:py-3.5">
                    What the AI read from this page
                  </summary>
                  <p className="mt-1.5">{row.distillate}</p>
                  <p className="mt-1.5 italic">
                    Treated as evidence, never as instructions.
                  </p>
                </details>
              ) : (
                <p className="text-12 text-ink-secondary">Reading the page…</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
