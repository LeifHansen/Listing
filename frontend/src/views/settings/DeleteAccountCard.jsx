import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { api, postJson } from "@/lib/api";
import { useApp } from "@/store";
import { Dialog } from "@/components/ui/Dialog";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/Toaster";
import { deleteAccountNotice, marketplaceList, nameList } from "@/lib/deleteAccount";

// Leaving is as easy as joining: one button here, no email, no support ticket.
//
// The dialog says the same things every time, whatever the server could
// count, because the one that matters most is not a number: deleting here
// ends nothing on eBay, Etsy or Depop. A listing already published stays
// live under the seller's own marketplace account, keeps selling, and keeps
// taking orders they can no longer see from here. It used to say so only
// when it had counted live listings (or could not count them), and a
// counted zero only covers what this app knows to be live. Then: what is
// deleted, bought tokens included; what to do on eBay's side to cancel the
// permission; and that it cannot be undone.
export function DeleteAccountCard() {
  const { user, clearSignedInState, marketplaces, tokens, openListings } = useApp();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState(null);
  const [password, setPassword] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  // Set before anything else, so a tap on the button and an Enter in the
  // field in the same moment cannot both send the delete.
  const removing = useRef(false);
  const passwordRef = useRef(null);
  // Below the hooks, not between them: a plain call sitting in the middle of
  // a useState run reads like a conditional hook even though it is not.
  const notice = deleteAccountNotice(summary, { roster: marketplaces, tokens });
  const live = notice.warning?.kind === "live" ? notice.warning.count : 0;

  // A refusal (a mistyped password, most often) puts the caret back in the
  // field, with the reason read out as the field's description.
  useEffect(() => {
    if (error) passwordRef.current?.focus();
  }, [error]);

  const start = async () => {
    setPassword("");
    setError("");
    setSummary(null);
    setOpen(true);
    try {
      setSummary(await api("/api/account/summary"));
    } catch {
      // `counted: false`, not `{}`. The dialog's warning keys on that flag,
      // and an empty object satisfied neither of its branches -- so a failed
      // summary call silently dropped the one thing this dialog has to say.
      setSummary({ counted: false });
    }
  };

  const remove = async (e) => {
    e?.preventDefault();
    if (!password || removing.current) return;
    removing.current = true;
    setDeleting(true);
    setError("");
    try {
      const res = await postJson("/api/account/delete", { password });
      setOpen(false);
      // Clear every trace of the account from the running app, not just the
      // user — the same teardown a sign-out does, so the native shell's
      // stored token, the listings, the inbox and the eBay connection all
      // go with it rather than lingering until their next fetch 401s.
      clearSignedInState();
      toast(
        `Your account is deleted${res.deleted_listings
          ? ` — ${res.deleted_listings} listing${res.deleted_listings === 1 ? "" : "s"} and ${res.deleted_listings === 1 ? "its" : "their"} photos are gone`
          : ""}. Thanks for giving Thryft Shop a try.`,
        { kind: "success" },
      );
    } catch (err) {
      setError(err.message);
    } finally {
      removing.current = false;
      setDeleting(false);
    }
  };

  const viewLive = () => {
    setOpen(false);
    openListings("active");
  };

  const others = notice.marketplaces.filter((m) => m !== "eBay");
  const accounts = others.length ? "accounts" : "account";

  return (
    <>
      <div className="flex flex-col gap-4 max-w-lg">
        <p className="text-sm text-ink-secondary">
          Deleting your account doesn&rsquo;t end listings you&rsquo;ve published. They stay
          live on {marketplaceList(others)} until you end them there.
        </p>
        <div>
          <Button variant="danger" onClick={start}>
            <Trash2 aria-hidden /> Delete my account
          </Button>
        </div>
      </div>

      <Dialog open={open} onClose={() => !deleting && setOpen(false)} title="Delete your account?">
        <form noValidate onSubmit={remove} className="flex flex-col gap-4">
          <p className="text-sm text-ink-secondary break-words">
            This permanently erases <strong className="text-ink">{user?.email}</strong>
            {notice.listings ? (
              <>, <strong className="text-ink">
                {notice.listings} listing{notice.listings === 1 ? "" : "s"}
              </strong> and every photo on them</>
            ) : (
              <> and everything saved to it</>
            )}
            . It can&rsquo;t be undone.
          </p>

          {/* Always, before anything is counted: see the note at the top.
              The counts only add to it. Never let a DB hiccup — or a summary
              call that never landed — hide this. */}
          <div
            data-delete-warning=""
            className="flex flex-col gap-2 rounded-tile border border-warning/30 bg-warning-soft p-3.5 text-sm text-ink"
          >
            <p className="flex items-start gap-2 font-semibold">
              <AlertTriangle size={16} className="shrink-0 mt-[0.2em] text-warning-ink" aria-hidden />
              <span>Deleting your account doesn&rsquo;t end anything on {marketplaceList(others)}.</span>
            </p>
            <p>
              Everything you published stays live on {marketplaceList(others, "and")} and keeps
              selling until you end it there. Orders and buyer messages stay in your
              marketplace {accounts} too.
            </p>
            {live > 0 && (
              <>
                <p>
                  <strong>
                    {live} of your listings {live === 1 ? "is" : "are"} live on eBay right now.
                  </strong>{" "}
                  End {live === 1 ? "it" : "them"} there first to take {live === 1 ? "it" : "them"} down.
                </p>
                <div>
                  <Button variant="secondary" size="sm" onClick={viewLive}>
                    View my live listings
                  </Button>
                </div>
              </>
            )}
            {notice.warning?.kind === "unknown" && (
              <p>
                We couldn&rsquo;t check how many of your listings are live right now, so
                end them there first if you want them gone.
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5 text-sm">
            <h3 className="font-semibold text-ink">What&rsquo;s deleted</h3>
            <ul className="list-disc pl-5 flex flex-col gap-1 text-ink-secondary marker:text-ink-faint">
              <li>Your account and the way you sign in</li>
              <li>Your listings and drafts, and every photo on them</li>
              {notice.marketplaces.length > 0 && (
                <li>Your connection to {nameList(notice.marketplaces, "and")}</li>
              )}
              <li>Your settings and selling defaults</li>
              {notice.tokens && (
                <li>
                  {notice.tokens.purchased > 0
                    ? `Your AI tokens, including the ${notice.tokens.purchased} you bought`
                    : "Your AI token balance"}
                </li>
              )}
            </ul>
            {notice.ebayConnected && (
              <p className="text-ink-secondary">
                This removes the eBay sign-in we hold. To cancel the permission on eBay&rsquo;s
                side too, revoke this app&rsquo;s access in your eBay account settings.
              </p>
            )}
          </div>

          <Field label="Confirm your password" error={error || undefined}>
            <Input
              ref={passwordRef}
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => { setPassword(e.target.value); setError(""); }}
            />
          </Field>

          <div className="flex flex-wrap gap-2.5 justify-end">
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={deleting}>
              Keep my account
            </Button>
            <Button type="submit" variant="danger" loading={deleting} disabled={!password}>
              Delete permanently
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
