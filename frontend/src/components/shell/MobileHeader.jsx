import { useEffect, useRef, useState } from "react";
import { ArrowLeft, LogIn, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";
import { useTopBar } from "@/lib/viewport";
import { Button } from "@/components/ui/Button";
import { BRAND_LOGO } from "@/components/BrandMark";
import { NotificationsBell } from "@/components/NotificationsBell";
import { MessagesInbox } from "@/components/MessagesInbox";

/* The name each screen goes by in the phone's app bar -- the same word as
 * its tab wherever a tab leads to it. Home has none: its bar carries the
 * logo, and the greeting underneath is the screen's own heading. */
const TITLES = {
  shop: "Shop Mode",
  new: "List an item",
  list: "List an item",
  manage: "Manage",
  messages: "Messages",
  settings: "Account",
  ebay: "Account",
  admin: "Admin",
};

/** The title the phone's app bar shows for a `view`, or null for the logo. */
export function barTitle(view) {
  return TITLES[view] || null;
}

/* MobileHeader — the phone shell's app bar.
 *
 * One row that cannot overflow, because nothing in it can grow: a title
 * that truncates, and at most three finger-sized icons -- search, messages
 * (when the deployment has them) and notifications. The desktop header's
 * other three controls are not here on purpose:
 *
 *   - "New" is the tab bar's centre button. The same action twice on one
 *     screen is one of them too many, and it was the header's that pushed
 *     the search field down to a 62px pill.
 *   - the token balance and the eBay connection are states, not actions.
 *     They live on the screens that are about them (Account, Home).
 *
 * That row used to be the desktop header squeezed: on a 360px phone with
 * tokens and messaging on it was 26px wider than the screen, which pushes
 * the whole layout wide and puts the tab bar below the visible page.
 *
 * It sticks to the top, under the status bar, so the way to search and the
 * unread counts stay with the seller down a long list -- and so does the
 * search text, which is what says "this list is filtered" once the top of
 * the page has scrolled away.
 *
 * The title is this bar's, not the document's. Every screen keeps its own
 * <h1>; where that h1 says the same words, it is hidden from sight on a
 * phone (`max-desk:sr-only`) and this is what sighted people read instead.
 * Hence aria-hidden here: one heading per screen for a screen reader, not
 * two that say the same thing.
 */
export function MobileHeader({ onSearch }) {
  const { view, user, openAuth, setView, session } = useApp();
  const bar = useRef(null);
  const input = useRef(null);
  useTopBar(bar);
  const [searching, setSearching] = useState(false);
  const [q, setQ] = useState("");

  // Debounced like the desktop header's box, and for the same reason: every
  // change re-filters the seller's whole store.
  useEffect(() => {
    if (!searching) return undefined;
    const t = setTimeout(() => onSearch(q), 300);
    return () => clearTimeout(t);
  }, [q, searching, onSearch]);

  const openSearch = () => {
    setSearching(true);
    // "Search your listings" means the listings, so it goes to Manage --
    // unless an editor is open, which a search must never close.
    if (!session) setView("manage");
  };
  const closeSearch = () => {
    setSearching(false);
    setQ("");
    onSearch("");
  };

  const title = barTitle(view);

  return (
    <header
      ref={bar}
      data-shell="appbar"
      className={cn(
        "desk:hidden immersive:hidden sticky top-safe-top z-40 bleed",
        "flex items-center gap-1 min-h-14 py-1 mb-3",
        "bg-bg/95 backdrop-blur-sm shadow-[0_1px_0_var(--border)]",
      )}
    >
      {searching ? (
        <form
          role="search"
          className="flex flex-1 min-w-0 items-center gap-1 ml-[calc(min(0.5rem,var(--gutter-left)-var(--safe-left))*-1)]"
          // Enter means "I'm done typing": put the keyboard away and leave
          // the filtered list in view. The filter is already applied.
          onSubmit={(e) => { e.preventDefault(); input.current?.blur(); }}
        >
          <Button variant="ghost" size="icon" type="button" onClick={closeSearch}
            aria-label="Close search">
            <ArrowLeft aria-hidden />
          </Button>
          <div className="relative flex-1 min-w-0">
            <input
              ref={input}
              type="search"
              enterKeyHint="search"
              autoComplete="off"
              autoFocus
              value={q}
              placeholder="Search your listings…"
              aria-label="Search your listings"
              onChange={(e) => setQ(e.target.value)}
              className={cn(
                // 16px or more: under that, iOS zooms the page in on focus.
                "w-full h-12 pl-4 pr-12 bg-card border border-line-control rounded-full text-16",
                "placeholder:text-ink-faint focus:border-blue focus:outline-none",
                "focus:ring-2 focus:ring-blue/25",
                "[&::-webkit-search-cancel-button]:appearance-none",
              )}
            />
            {q && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => { setQ(""); input.current?.focus(); }}
                className="absolute right-0 top-0 grid place-items-center size-12 rounded-full text-ink-secondary cursor-pointer"
              >
                <X size={18} aria-hidden />
              </button>
            )}
          </div>
        </form>
      ) : (
        <>
          {title ? (
            <p aria-hidden className="flex-1 min-w-0 truncate font-display font-bold text-bar leading-tight text-ink">
              {title}
            </p>
          ) : (
            <span className="flex-1 min-w-0">
              <img src={BRAND_LOGO} alt="Thryft Shop" className="h-11 w-auto object-contain" />
            </span>
          )}
          {/* The icons' own padding lines their glyphs up with the gutter,
              so the row reaches 8px into it -- except where the gutter IS the
              screen's inset (a phone on its side, the notch's edge): a
              control drawn there is under the sensor housing. */}
          <div className="flex items-center shrink-0 mr-[calc(min(0.5rem,var(--gutter-right)-var(--safe-right))*-1)]">
            {user ? (
              <>
                <Button variant="ghost" size="icon" onClick={openSearch}
                  aria-label="Search your listings">
                  <Search aria-hidden />
                </Button>
                <MessagesInbox direct />
                <NotificationsBell sheet />
              </>
            ) : (
              <Button variant="soft" size="sm" className="mr-2" onClick={() => openAuth()}>
                <LogIn aria-hidden /> Log in
              </Button>
            )}
          </div>
        </>
      )}
    </header>
  );
}
