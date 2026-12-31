import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { MessageCircle, Store } from "lucide-react";
import { cn, timeAgo } from "@/lib/utils";
import { useApp } from "@/store";
import { useBackButton } from "@/lib/back";
import { Button } from "@/components/ui/Button";

// Initials for the avatar disc. eBay usernames are the only name we get, so
// the first two characters are the most identity available.
function initials(name) {
  const s = (name || "").replace(/[^a-z0-9]/gi, "");
  return (s.slice(0, 2) || "??").toUpperCase();
}

// How many are waiting, in words: "1 new", "3 new", "9+ new".
export function unreadWords(unread) {
  if (typeof unread !== "number") return unread ? "New" : "";
  if (!(unread > 0)) return "";
  return `${unread > 9 ? "9+" : unread} new`;
}

// One conversation row: who, what they said, when, and whether it's waiting.
// Waiting is said in words and in shape -- a "2 new" pill and a bold name --
// not by a blue dot alone, which said nothing to anyone who couldn't tell
// the blue from the grey.
export function ConversationRow({ conversation: c, active, showSource, onClick }) {
  const waiting = unreadWords(c.unread);
  return (
    <button
      type="button"
      onClick={onClick}
      data-conversation={c.id}
      aria-current={active ? "true" : undefined}
      className={cn(
        "relative flex gap-3 w-full text-left px-4 py-3 touch:py-3.5 cursor-pointer",
        "transition-colors duration-150",
        active ? "bg-blue-soft" : "hover:bg-bg-sunken",
      )}
    >
      <span
        aria-hidden
        className="grid place-items-center size-11 shrink-0 rounded-full bg-blue-soft text-blue-ink font-display font-bold text-14"
      >
        {initials(c.counterparty)}
      </span>
      <span className="min-w-0 flex-1">
        {/* At large OS text sizes the name gets a line of its own: beside
            the "new" pill and the time it was squeezed to nothing. */}
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn(
            "min-w-0 truncate text-16 text-ink",
            "bigtext:basis-full bigtext:whitespace-normal bigtext:break-words",
            waiting ? "font-bold" : "font-semibold",
          )}>
            {c.counterparty || "Unknown buyer"}
          </span>
          {waiting && (
            <span className="shrink-0 rounded-full bg-blue px-2 py-0.5 text-12 font-bold text-on-accent">
              {waiting}
            </span>
          )}
          {c.last_at && (
            <time dateTime={c.last_at} className="ml-auto shrink-0 text-13 text-ink-secondary">
              {timeAgo(c.last_at)}
            </time>
          )}
        </span>
        <span className={cn(
          "block text-14 leading-snug line-clamp-2 mt-0.5",
          waiting ? "text-ink" : "text-ink-secondary",
        )}>
          {c.snippet || "No messages yet"}
        </span>
        {/* eBay threads are per-buyer PER ITEM, so without the listing one
            buyer asking about two things reads as two identical rows. */}
        {c.title && (
          <span className="block truncate text-13 text-ink-secondary mt-1">
            {c.title}
          </span>
        )}
        {showSource && c.marketplace_label && (
          <span className="inline-flex items-center gap-1 mt-1 text-13 font-semibold text-ink-secondary">
            <Store className="size-3.5" aria-hidden /> {c.marketplace_label}
          </span>
        )}
      </span>
    </button>
  );
}

// What to say when there is nothing to show — the reason matters more than
// the emptiness. "Reconnect eBay" is actionable; "no messages" isn't.
export function inboxEmptyCopy(messages) {
  const { reason, message, sources } = messages;
  if (reason === "not_connected" || reason === "disabled") {
    return message || "Connect eBay to see buyer messages here.";
  }
  if (reason === "needs_reconnect") {
    return message || "Reconnect in Settings to grant message access.";
  }
  if (reason === "error") {
    return message || "Couldn't reach eBay just now.";
  }
  const live = (sources || []).filter((s) => s.available).length;
  return live
    ? "No buyer messages yet."
    : "Connect eBay to see buyer messages here.";
}

// MessagesInbox — the TopBar inbox: unread badge, recent conversations, and a
// way into the full Messages screen. Person-to-person only; the bell next door
// is where the app's own alerts live.
//
// Hidden entirely when messaging is off. A permanently dead icon is worse
// than no icon, and `messaging_enabled` rides /api/ebay/status, which loads at
// boot — so it never flashes in and back out.
//
// `direct` is the phone's version: the icon goes straight to the Messages
// screen. The dropdown is a preview of that screen, sized for a desktop; on a
// phone it opened two-thirds off the side, and the screen itself is one tap
// away either way.
export function MessagesInbox({ direct = false }) {
  const {
    user, ebay, messages, loadMessages, openMessages, openSettings, view,
    activeConversationId,
  } = useApp();
  const [open, setOpen] = useState(false);
  const panelRef = useRef(null);
  const newsRef = useRef(null);
  const heard = useRef(null);

  // Back closes the preview before it leaves the screen (the menus' level).
  useBackButton(() => {
    if (!open) return false;
    setOpen(false);
    return true;
  }, 20);

  // A buyer's new message, said politely wherever the seller is in the app:
  // the badge alone is a number changing in a corner. Not the count already
  // waiting when the app opens -- that is not news -- and not one in the
  // conversation the seller is reading, which says it there.
  const unreadNow = messages.unread || 0;
  const loaded = !!messages.loaded;
  const newestWaiting = (messages.conversations || [])
    .filter((c) => c.unread > 0)
    .sort((a, b) => (Date.parse(b.last_at) || 0) - (Date.parse(a.last_at) || 0))[0];
  const newsFrom = newestWaiting?.counterparty || "";
  const reading = view === "messages" && !!newestWaiting
    && newestWaiting.id === activeConversationId;
  useEffect(() => {
    const before = heard.current;
    heard.current = loaded ? unreadNow : null;
    if (before == null || !loaded || unreadNow <= before || reading || !newsRef.current) return;
    newsRef.current.textContent = newsFrom
      ? `New message from ${newsFrom}.`
      : "New message from a buyer.";
  }, [unreadNow, loaded, newsFrom, reading]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (panelRef.current && !panelRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!user || !ebay.messaging_enabled) return null;
  const { conversations, unread, sources } = messages;
  const multi = (sources || []).filter((s) => s.available).length > 1;

  const toggle = () => {
    if (direct) { openMessages(); return; }
    setOpen((o) => !o);
    if (!open) loadMessages();
  };

  return (
    <div className="relative" ref={panelRef}>
      <p ref={newsRef} role="status" className="sr-only" />
      <Button
        variant="ghost"
        size="icon"
        onClick={toggle}
        aria-label={unread ? `Messages — ${unread} unread` : "Messages"}
        aria-expanded={direct ? undefined : open}
        className={cn(unread > 0 && "text-ink")}
      >
        <MessageCircle aria-hidden />
        {unread > 0 && (
          // Blue, not the bell's red: red here means "act now, an item sold",
          // and two red badges side by side are indistinguishable anyway.
          <span
            aria-hidden
            className="absolute top-1.5 right-1.5 grid place-items-center min-w-[18px] h-[18px] px-1 rounded-full bg-blue text-on-accent font-display text-11 font-bold tabular-nums"
          >
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </Button>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            role="region"
            aria-label="Recent messages"
            className={cn(
              "absolute right-0 top-full mt-2 z-[45] w-[22rem] max-w-[calc(100vw-2rem)]",
              "bg-card border border-line rounded-card shadow-pop overflow-hidden",
            )}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-line">
              <span className="font-bold text-15 text-ink">Messages</span>
              <span className="text-12 text-ink-secondary">From buyers</span>
            </div>

            {conversations.length === 0 ? (
              <div className="px-4 py-8 text-center">
                <p className="text-14 text-ink-secondary">
                  {inboxEmptyCopy(messages)}
                </p>
                {(messages.reason === "not_connected" || messages.reason === "needs_reconnect") && (
                  // Straight to the eBay connection, not the top of Settings.
                  <Button variant="soft" size="sm" className="mt-3"
                    onClick={() => { setOpen(false); openSettings("ebay-account"); }}>
                    {messages.reason === "needs_reconnect" ? "Reconnect eBay" : "Connect eBay"}
                  </Button>
                )}
              </div>
            ) : (
              <ul className="max-h-[24rem] overflow-y-auto divide-y divide-line">
                {conversations.slice(0, 8).map((c) => (
                  <li key={c.id}>
                    <ConversationRow
                      conversation={c}
                      showSource={multi}
                      onClick={() => { setOpen(false); openMessages(c.id); }}
                    />
                  </li>
                ))}
              </ul>
            )}

            <div className="border-t border-line p-2">
              <Button variant="ghost" size="sm" className="w-full justify-center"
                onClick={() => { setOpen(false); openMessages(); }}>
                See all messages
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
