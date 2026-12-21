import { useState } from "react";
import {
  BookOpen, Copy, Eraser, ExternalLink, FileText, Info, KeyRound, Link2, LogOut, Mail, Moon,
  ShieldCheck, Sparkles, UserRound,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { postJson } from "@/lib/api";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Toggle } from "@/components/ui/fields";
import { SiteLink } from "@/components/ui/SiteLink";
import { useToast } from "@/components/ui/Toaster";
import { useLocalCutout } from "@/lib/bgRemoval/useLocalCutout";
import { SUPPORT_EMAIL, supportMailto } from "@/lib/support";
import { Disclosure } from "./Disclosure";
import { ProfileCard } from "./ProfileCard";
import { BackgroundRemovalCard } from "./BackgroundRemovalCard";
import { MarketplaceConnections } from "./MarketplaceConnections";
import { ExpertKnowledge } from "./ExpertKnowledge";
import { AiConsentCard } from "./AiConsentCard";
import { ChangePasswordCard } from "./ChangePasswordCard";

/* The rows of the Account screen that are not whole sections: the folded
 * ones (closed until pressed), the links out to the policies, and the
 * buttons that act straight away (Log out). They share one shape -- a
 * 56px row, an icon tile, a title and a line of state -- so a group reads
 * as one list whatever each row does when it is pressed. */

const ROW = cn(
  "w-full flex items-center gap-3 min-h-14 py-3 text-left cursor-pointer group",
  "border-t border-line first:border-t-0",
  "disabled:cursor-default disabled:opacity-60",
);

export function RowIcon({ icon: Icon, danger = false }) {
  return (
    <span
      className={cn(
        "grid place-items-center size-10 rounded-[12px] shrink-0",
        danger ? "bg-error-soft text-error-ink" : "bg-blue-soft text-blue-ink",
      )}
    >
      <Icon size={19} strokeWidth={2} aria-hidden />
    </span>
  );
}

function RowText({ title, summary }) {
  return (
    <span className="flex-1 min-w-0">
      <span className="block font-bold text-15 text-ink break-words">{title}</span>
      {summary && <span className="block text-13 text-ink-secondary break-words">{summary}</span>}
    </span>
  );
}

/** A row that does its one thing when pressed. */
export function ActionRow({ icon, title, summary, onClick, disabled, busy }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled || busy}
      aria-busy={busy || undefined} className={ROW}>
      <RowIcon icon={icon} />
      <RowText title={title} summary={summary} />
    </button>
  );
}

/** A row that opens one of the pages the server renders (the policies). */
export function LinkRow({ icon, title, summary, path }) {
  return (
    <SiteLink path={path} className={ROW}>
      <RowIcon icon={icon} />
      <RowText title={title} summary={summary} />
      <ExternalLink size={18} aria-hidden className="text-ink-secondary group-hover:text-ink shrink-0" />
    </SiteLink>
  );
}

// --- folded rows -------------------------------------------------------------

export function ProfileRow({ openRow }) {
  const { user } = useApp();
  return (
    <Disclosure
      id="profile" icon={UserRound} title="Profile"
      summary={user?.display_name ? `Shown as ${user.display_name}` : "Display name and eBay sync"}
      defaultOpen={openRow === "profile"} expand={openRow === "profile"}
    >
      <ProfileCard />
    </Disclosure>
  );
}

export function BackgroundRemovalRow({ openRow }) {
  const { bgRemoval } = useApp();
  // This device can take backgrounds off by itself (free, no switch).
  const local = useLocalCutout();
  const onDevice = local.status !== "off" && local.status !== "unknown";
  if (!bgRemoval?.available && !onDevice) return null;
  return (
    <Disclosure
      id="bg-removal" icon={Eraser} title="Background removal"
      summary={local.ready ? "On this device · free" : bgRemoval.active ? "On" : "Off"}
      defaultOpen={openRow === "bg-removal"} expand={openRow === "bg-removal"}
    >
      <BackgroundRemovalCard />
    </Disclosure>
  );
}

export function CrossPostingRow({ openRow }) {
  const { marketplaces } = useApp();
  const others = (marketplaces || []).filter((m) => m.key !== "ebay");
  if (!others.length) return null;
  const connected = others.filter((m) => m.connected).map((m) => m.label);
  return (
    <Disclosure
      id="marketplaces" icon={Link2} title="Cross-posting marketplaces"
      summary={connected.length ? `Connected: ${connected.join(", ")}` : "None connected"}
      defaultOpen={openRow === "marketplaces"} expand={openRow === "marketplaces"}
    >
      <MarketplaceConnections />
    </Disclosure>
  );
}

export function TeachAiRow({ openRow }) {
  return (
    <Disclosure
      id="teach-ai" icon={BookOpen} title="Teach the AI"
      summary="Reference pages for the AI"
      defaultOpen={openRow === "teach-ai"} expand={openRow === "teach-ai"}
    >
      <ExpertKnowledge />
    </Disclosure>
  );
}

// The account's OK for AI: who receives what, and Allow or Withdraw. The
// server's own refusal sends sellers here ("Open Thryft Shop's Account
// settings to allow AI drafting"). Folded, so the standing is read only
// when the row is opened.
export function AiPrivacyRow({ openRow }) {
  return (
    <Disclosure
      id="ai-privacy" icon={Sparkles} title="AI & privacy"
      summary="Who the AI services are, and your OK"
      defaultOpen={openRow === "ai-privacy"} expand={openRow === "ai-privacy"}
    >
      <AiConsentCard />
    </Disclosure>
  );
}

// Dark mode used to live only in the desktop sidebar, which the phone shell
// never shows. Here it reaches every device, signed in or not.
export function AppearanceRow({ openRow }) {
  const { dark, toggleDark } = useApp();
  return (
    <Disclosure
      id="appearance" icon={Moon} title="Appearance"
      summary={dark ? "Dark" : "Light"}
      defaultOpen={openRow === "appearance"} expand={openRow === "appearance"}
    >
      <Toggle checked={Boolean(dark)} onChange={() => toggleDark()} label="Dark mode" />
    </Disclosure>
  );
}

// --- help and legal ----------------------------------------------------------

// The address in words as well as behind a button: on a phone with no mail
// account set up, a mailto: link does nothing at all, and the seller still
// needs somewhere to write to.
export function HelpRow({ openRow }) {
  const { toast } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(SUPPORT_EMAIL);
      toast("Support address copied.", { kind: "success" });
    } catch {
      toast(`Couldn't copy it. The address is ${SUPPORT_EMAIL}.`, { kind: "warning" });
    }
  };
  return (
    <Disclosure
      id="help" icon={Mail} title="Help & support" summary={SUPPORT_EMAIL}
      defaultOpen={openRow === "help"} expand={openRow === "help"}
    >
      <div className="flex flex-col gap-3 max-w-lg">
        <p className="text-sm text-ink-secondary">
          A question, or something not working? Email us.
        </p>
        <p className="text-15 font-semibold text-ink break-all select-all">{SUPPORT_EMAIL}</p>
        <div className="flex flex-wrap gap-2.5">
          <a
            href={supportMailto("Thryft Shop help")}
            className={cn(
              "inline-flex items-center justify-center gap-2 h-11 touch:h-12 px-5 rounded-full",
              "bg-blue text-on-accent font-semibold text-sm shadow-card hover:bg-blue-strong",
              "bigtext:h-auto bigtext:min-h-12 bigtext:py-2",
            )}
          >
            <Mail size={17} aria-hidden /> Email support
          </a>
          <Button variant="secondary" onClick={copy}>
            <Copy aria-hidden /> Copy address
          </Button>
        </div>
      </div>
    </Disclosure>
  );
}

// These are the only way to reach the policies from inside the native app,
// which has no address bar -- which Apple requires and is just good manners.
export function LegalRows() {
  return (
    <>
      <LinkRow icon={ShieldCheck} title="Privacy policy" path="/privacy-policy" />
      <LinkRow icon={FileText} title="Terms of service" path="/terms" />
      <LinkRow icon={Info} title="About Thryft Shop" path="/about" />
    </>
  );
}

// --- signing in --------------------------------------------------------------

export function SignInRows() {
  const { logout, user } = useApp();
  const { toast, confirm } = useToast();
  const [signingOutAll, setSigningOutAll] = useState(false);
  const everywhere = async () => {
    if (!(await confirm({
      title: "Sign out everywhere?",
      message: "Signs out every device, including this one. Nothing else changes.",
      confirmLabel: "Sign out everywhere",
    }))) return;
    setSigningOutAll(true);
    try {
      const r = await postJson("/api/auth/logout-everywhere", {});
      toast(r.message, { kind: "success" });
      // Locally too. The server has already cancelled this token, so
      // leaving the app looking signed in would just fail the next
      // request with no explanation.
      logout();
    } catch (e) {
      // Never a shrug: if the revocation did not commit, the other
      // sessions are still live and the seller has to know that.
      toast(`Couldn't sign out everywhere: ${e.message}`, { kind: "error" });
    } finally {
      setSigningOutAll(false);
    }
  };
  return (
    <>
      {/* Above Log out: the one row here that keeps this device signed in. */}
      <Disclosure id="password" icon={KeyRound} title="Change password"
        summary="Signs your other devices out">
        <ChangePasswordCard />
      </Disclosure>
      <ActionRow
        icon={LogOut} title="Log out"
        summary={user?.email ? `Sign ${user.email} out of this device` : "Sign out of this device"}
        onClick={() => logout()}
      />
      {/* Signing out of a browser does not cancel the token it was using:
          the session token is self-contained and good for 30 days, so a
          borrowed phone, a machine left signed in, or a token out of a
          backup keeps working. This is the control that ends them. */}
      <ActionRow
        icon={ShieldCheck} title="Sign out everywhere"
        summary="Every device, including this one"
        onClick={everywhere} busy={signingOutAll}
      />
    </>
  );
}
