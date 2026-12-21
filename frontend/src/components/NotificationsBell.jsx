import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Bell, PartyPopper } from "lucide-react";
import { cn, timeAgo } from "@/lib/utils";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { useBackButton } from "@/lib/back";

// The list itself, shared by the desktop dropdown and the phone's sheet.
function NotificationList({ notifications, onPick, className }) {
  const { items } = notifications;
  if (items.length === 0) {
    // "Nothing yet" is a claim about the seller's SALES, on the
    // surface they check to find out whether they owe a buyer a
    // parcel. A read that failed underneath a 200 must not make it.
    return (
      <p className="px-4 py-8 text-center text-13 text-ink-secondary">
        {notifications.checked === false
          ? "Couldn’t load notifications — trying again shortly."
          : "Nothing yet."}
      </p>
    );
  }
  // The whole row is the button. It used to be the title and body only, a
  // box as tall as two lines of small text with the time and the icon
  // outside it: on a phone, a tap on either half missed.
  return (
    <ul className={cn("divide-y divide-line", className)}>
      {items.map((n) => (
        <li key={n.id}>
          <button
            type="button"
            className={cn(
              "flex w-full min-h-14 gap-3 px-4 py-3 text-left cursor-pointer transition-colors",
              "hover:bg-bg-sunken/60 focus-visible:outline-none focus-visible:bg-bg-sunken",
              !n.read && "bg-blue-soft/40",
            )}
            onClick={() => onPick(n)}
          >
            <span aria-hidden className={cn(
              "grid place-items-center size-9 rounded-[12px] shrink-0 mt-0.5",
              n.kind === "sold" ? "bg-green-soft text-success-ink" : "bg-blue-soft text-blue-ink",
            )}>
              <PartyPopper size={17} aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold text-13 text-ink truncate bigtext:whitespace-normal">
                {n.title}
              </span>
              <span className="block text-12 text-ink-secondary leading-snug mt-0.5">
                {n.body}
              </span>
              <span className="block mt-1.5 text-11 text-ink-faint"
                title={n.created_at || undefined}>
                {timeAgo(n.created_at)}
              </span>
            </span>
            {!n.read && (
              <span aria-hidden className="size-2 rounded-full bg-blue shrink-0 mt-2" />
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

// NotificationsBell — the bell: unread badge and the list behind it; tapping
// a notification opens its listing. Hidden until the user is signed in
// (notifications are per-account).
//
// Two presentations of one list. On the desktop header it is a dropdown
// under the bell. On a phone (`sheet`) it is a full-screen dialog: the
// dropdown is 352px wide and hangs from a button that is not at the screen's
// edge, so on every phone its left third -- the heading and the first words
// of each row -- was off the side of the screen, where nothing scrolls to.
// A dialog also gets Back, Escape and the focus handling for free.
export function NotificationsBell({ sheet = false }) {
  const {
    user, notifications, loadNotifications, markNotificationsRead,
    openListing,
  } = useApp();
  const [open, setOpen] = useState(false);
  const panelRef = useRef(null);

  // Close on outside click / Escape. (The dialog does its own.)
  useEffect(() => {
    if (!open || sheet) return undefined;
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
  }, [open, sheet]);

  // Back puts the desktop dropdown away before it changes the screen under
  // it (the panel used to stay open over the previous screen). Above the
  // editor's own Back (10), like a menu. The phone's sheet is a dialog, and
  // Back already closes dialogs first.
  useBackButton(() => {
    if (!open || sheet) return false;
    setOpen(false);
    return true;
  }, 20);

  if (!user) return null;
  const { unread } = notifications;

  const toggle = () => {
    setOpen((o) => !o);
    if (!open) loadNotifications();
  };
  const pick = (n) => {
    markNotificationsRead([n.id]);
    if (n.listing_id) { openListing(n.listing_id); setOpen(false); }
  };
  const markAll = unread > 0 && (
    <Button variant="ghost" size="sm" className="text-blue-ink"
      onClick={() => markNotificationsRead()}>
      Mark all read
    </Button>
  );

  return (
    <div className="relative" ref={panelRef}>
      <Button
        variant="ghost"
        size="icon"
        onClick={toggle}
        aria-label={unread ? `Notifications — ${unread} unread` : "Notifications"}
        aria-expanded={open}
        aria-haspopup={sheet ? "dialog" : undefined}
        className={cn(unread > 0 && "text-ink")}
      >
        <Bell aria-hidden />
        {unread > 0 && (
          // Drawn from data-count, not written as text: the capped "9+" is
          // not what the button is called (its name carries the real
          // number), and visible text that is missing from a control's name
          // is what trips up someone operating the phone by voice.
          <span
            aria-hidden
            data-count={unread > 9 ? "9+" : unread}
            className="absolute top-1.5 right-1.5 grid place-items-center min-w-[18px] h-[18px] px-1 rounded-full bg-error-solid text-on-accent font-display text-11 font-bold tabular-nums after:content-[attr(data-count)]"
          />
        )}
      </Button>

      {sheet ? (
        <Dialog open={open} onClose={() => setOpen(false)} title="Notifications" fullOnMobile>
          {markAll && <div className="flex justify-end -mt-2 mb-1">{markAll}</div>}
          <NotificationList notifications={notifications} onPick={pick} className="-mx-4" />
        </Dialog>
      ) : (
        <AnimatePresence>
          {open && (
            <motion.div
              initial={{ opacity: 0, y: 6, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 4, scale: 0.98 }}
              transition={{ duration: 0.15, ease: "easeOut" }}
              className={cn(
                "absolute right-0 top-full mt-2 z-[45] w-[22rem] max-w-[calc(100vw-2rem)]",
                "bg-card border border-line rounded-card shadow-pop overflow-hidden",
              )}
            >
              <div className="flex items-center justify-between gap-2 pl-4 pr-2 py-1.5 min-h-12 border-b border-line">
                <span className="font-bold text-sm text-ink">Notifications</span>
                {markAll}
              </div>
              <NotificationList notifications={notifications} onPick={pick}
                className="max-h-[24rem] overflow-y-auto" />
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </div>
  );
}
