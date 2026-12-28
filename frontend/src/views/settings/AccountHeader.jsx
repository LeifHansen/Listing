import { AlertTriangle, CheckCircle2, ChevronRight, Circle, Coins, Link2 } from "lucide-react";
import { startConnect } from "@/lib/api";
import { reconnectDate, reconnectNeeded } from "@/lib/ebayReconnect";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { useToast } from "@/components/ui/Toaster";

/** The eBay connection in words. `check` is this screen's own read of it:
 *  "checking" until that answers, "failed" if it could not. Nothing is
 *  called "not connected" on the strength of the empty state the app starts
 *  with. */
export function ebayStatus(ebay, check = "ok") {
  if (reconnectNeeded(ebay)) {
    const by = reconnectDate(ebay.reconnect_by);
    return { tone: "warn", words: `${ebay.username ? `Connected as ${ebay.username}. ` : ""}`
      + `Reconnect${by ? ` before ${by}` : ""} to keep listing.` };
  }
  if (ebay?.connected) {
    return ebay.username
      ? { tone: "ok", words: `Connected as ${ebay.username}` }
      : { tone: "warn", words: "Connected. Reconnect to confirm which account." };
  }
  if (check === "checking") return { tone: "muted", words: "Checking…" };
  if (check === "failed") return { tone: "muted", words: "Couldn't check just now" };
  if (ebay?.oauth_ready) return { tone: "muted", words: "Not connected", canConnect: true };
  return { tone: "muted", words: "Connecting eBay isn't available right now" };
}

/** Any other marketplace's connection in words (Etsy, Depop). */
export function marketplaceStatus(m) {
  if (m.connected && m.needs_reconnect) return { tone: "warn", words: "Needs reconnecting" };
  if (m.connected) {
    return { tone: "ok", words: m.username ? `Connected as ${m.username}` : "Connected" };
  }
  if (m.access_pending) return { tone: "muted", words: `Waiting for ${m.label} to approve your shop` };
  if (m.coming_soon) return { tone: "muted", words: "Coming soon" };
  if (m.oauth_ready) return { tone: "muted", words: "Not connected" };
  return { tone: "muted", words: `Connecting ${m.label} isn't available right now` };
}

const TONE_ICON = {
  ok: <CheckCircle2 size={18} className="text-success-ink" aria-hidden />,
  warn: <AlertTriangle size={18} className="text-warning-ink" aria-hidden />,
  muted: <Circle size={18} className="text-ink-faint" aria-hidden />,
};

/**
 * The top of the Account tab: who is signed in, where they sell and how
 * each of those connections stands, and the AI token balance.
 *
 * The email used to be in a tooltip on the Profile row, a hover a finger
 * cannot make; the eBay connection was a section three screens down. They
 * are the first thing on the screen now, in words. Other marketplaces are
 * named here only once they are connected or waiting on the marketplace:
 * the Cross-posting row below lists the rest.
 */
export function AccountHeader({ ebayCheck = "ok" }) {
  const { user, ebay, marketplaces, tokens, setTokensOpen } = useApp();
  const { toast } = useToast();
  if (!user) return null;
  const name = (user.display_name || "").trim();
  const initial = (name || user.email || "?").trim().charAt(0).toUpperCase();
  const ebayNow = ebayStatus(ebay, ebayCheck);
  const others = (marketplaces || []).filter((m) => m.key !== "ebay"
    && (m.connected || m.access_pending));
  const connect = () => startConnect("/api/ebay/connect").catch((e) =>
    toast(`Couldn't open the connect screen: ${e.message}`, { kind: "error" }));
  const total = tokens?.total ?? 0;
  const low = total <= 5;

  return (
    <Card className="min-w-0 px-4 py-4 sm:px-6 sm:py-5" role="region" aria-label="Your account">
      <div className="flex items-center gap-3.5">
        <span
          aria-hidden
          className="grid place-items-center size-12 rounded-full bg-blue-soft text-blue-ink font-bold text-xl shrink-0"
        >
          {initial}
        </span>
        <div className="min-w-0 flex-1">
          {name ? (
            <>
              <p className="text-17 font-bold text-ink leading-tight break-words">{name}</p>
              <p className="text-15 text-ink-secondary break-all select-text">{user.email}</p>
            </>
          ) : (
            <>
              <p className="text-13 text-ink-secondary">Signed in as</p>
              <p className="text-17 font-bold text-ink leading-tight break-all select-text">{user.email}</p>
            </>
          )}
        </div>
      </div>

      <ul aria-label="Marketplaces" className="mt-3 flex flex-col">
        <MarketRow label="eBay" status={ebayNow}
          action={ebayNow.canConnect && (
            <Button variant="primary" size="sm" onClick={connect}>
              <Link2 aria-hidden /> Connect
            </Button>
          )} />
        {others.map((m) => (
          <MarketRow key={m.key} label={m.label} status={marketplaceStatus(m)} />
        ))}
      </ul>

      {/* The token balance, in the phone shell. The desktop top bar carries it
          as a button; the phone's app bar has no room for a number that is a
          state rather than an action, so it lives here, on the screen about
          the account it belongs to. Nothing at all where tokens are off. */}
      {tokens?.enabled && (
        <button
          type="button"
          onClick={() => setTokensOpen(true)}
          className="desk:hidden w-full flex items-center gap-3 min-h-14 mt-1 pt-3 border-t border-line text-left cursor-pointer"
        >
          <Coins size={20} aria-hidden className={low ? "text-warning-ink" : "text-blue-ink"} />
          <span className="flex-1 min-w-0">
            <span className="block font-semibold text-15 text-ink">AI tokens: {total}</span>
            {/* Running low reads as a warning before it becomes a wall -- in
                words as well as in colour. */}
            {low && <span className="block text-13 text-warning-ink">Running low</span>}
          </span>
          <ChevronRight size={18} aria-hidden className="text-ink-secondary shrink-0" />
        </button>
      )}
    </Card>
  );
}

function MarketRow({ label, status, action }) {
  return (
    <li className="flex items-center gap-3 min-h-12 py-2 border-t border-line">
      <span className="shrink-0">{TONE_ICON[status.tone]}</span>
      <span className="flex-1 min-w-0">
        <span className="block text-15 font-semibold text-ink">{label}</span>
        <span className={cn("block text-13 break-words",
          status.tone === "warn" ? "text-warning-ink" : "text-ink-secondary")}>
          {status.words}
        </span>
      </span>
      {action || null}
    </li>
  );
}
