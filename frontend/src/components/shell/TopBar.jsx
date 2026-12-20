import { useEffect, useState } from "react";
import { Search, Plus, Link2, CheckCircle2, Coins } from "lucide-react";
import { cn } from "@/lib/utils";
import { startConnect } from "@/lib/api";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { NotificationsBell } from "@/components/NotificationsBell";
import { MessagesInbox } from "@/components/MessagesInbox";
import { useToast } from "@/components/ui/Toaster";

// TopBar — the desktop shell's header: search, eBay connection state, Quick
// Add. The phone shell has its own (MobileHeader); this row needs about
// 700px beside the sidebar to hold what is in it, which is why the line
// between the two shells is `desk` (1024px) and not 768.
export function TopBar({ onSearch, onManageEbay }) {
  const {
    user, openAuth, ebay, startNew, setView, session, tokens, setTokensOpen,
  } = useApp();
  const { toast } = useToast();
  const [q, setQ] = useState("");

  // Debounced, the same 300ms AdminUsers already uses for its own box.
  // `search` is Main's state and is handed to whichever screen is mounted,
  // and both screens that read it re-filter and re-sort the seller's WHOLE
  // store on every render (drafts and listings, plus the eBay-blocker check
  // for every draft card). Calling onSearch per keystroke made typing
  // "vintage" seven of those passes on the app's busiest screen, on a phone.
  // The box itself stays uncontrolled-feeling — `q` updates immediately, so
  // the characters appear as fast as they are typed; only the filtering
  // waits for a pause.
  useEffect(() => {
    const t = setTimeout(() => onSearch(q), 300);
    return () => clearTimeout(t);
  }, [q, onSearch]);

  const connectEbay = () => {
    if (!user) { openAuth(); return; }
    if (ebay.connected) { onManageEbay(); return; }
    if (!ebay.oauth_ready) {
      toast("eBay isn't configured on the server yet (needs EBAY_CLIENT_ID / SECRET / RUNAME).", { kind: "warning" });
      return;
    }
    startConnect("/api/ebay/connect")
      .catch((e) => toast(`Couldn't open the eBay connect screen: ${e.message}`,
        { kind: "error" }));
  };

  return (
    <header className="hidden desk:flex items-center gap-3 py-4">
      <div className="relative flex-1 min-w-40 max-w-md">
        <Search
          size={17}
          aria-hidden
          className="absolute left-4 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none"
        />
        <input
          type="search"
          value={q}
          placeholder="Search your listings…"
          aria-label="Search your listings"
          onChange={(e) => setQ(e.target.value)}
          // "Search your listings" means the listings, so it goes to Manage.
          // (The same `search` reaches List too, where it narrows the drafts
          // grid — this is only about where a seller who starts typing from
          // Home or Settings should land.) Never close an open editor out
          // from under them; the filter applies once they close it.
          onFocus={() => { if (!session) setView("manage"); }}
          className={cn(
            "w-full h-11 touch:h-12 pl-11 pr-4 bg-card border border-line-control rounded-full text-15",
            "placeholder:text-ink-faint shadow-card transition-all duration-150",
            "hover:border-ink-secondary focus:border-blue focus:outline-none focus:ring-2 focus:ring-blue/25",
          )}
        />
      </div>

      {/* min-w-0: without it the row's floor is the full width of
          everything in it, and with tokens and messaging on and a long
          eBay name it ran 88px off the side of a 1024px window. With it,
          only the eBay name gives way (truncated, below); every other
          control keeps its size. */}
      <div className="ml-auto flex min-w-0 items-center gap-2">
        <MessagesInbox />
        <NotificationsBell />
        {tokens.enabled && (
          <Button
            variant="soft"
            size="md"
            onClick={() => setTokensOpen(true)}
            aria-label={`AI tokens: ${user ? (tokens.total ?? 0) : "log in to see balance"}`}
            className={cn(
              // Running low reads as a warning before it becomes a wall.
              user && (tokens.total ?? 0) <= 5 && "bg-warning-soft text-warning-ink",
            )}
          >
            <Coins aria-hidden />
            {user ? (tokens.total ?? 0) : "Tokens"}
          </Button>
        )}
        <Button
          variant={ebay.connected ? "soft" : "secondary"}
          size="md"
          onClick={connectEbay}
          className={cn("min-w-0", ebay.connected && "bg-green-soft text-success-ink")}
        >
          {ebay.connected ? <CheckCircle2 aria-hidden /> : <Link2 aria-hidden />}
          {/* A long eBay username is cut short rather than pushing the row
              off the side of a 1024px window. */}
          <span className="truncate max-w-[14rem]">
            {ebay.connected ? (ebay.username ? `eBay: ${ebay.username}` : "eBay connected") : "Connect eBay"}
          </span>
        </Button>
        <Button variant="primary" size="md" onClick={startNew}>
          <Plus aria-hidden /> New Listing
        </Button>
      </div>
    </header>
  );
}
