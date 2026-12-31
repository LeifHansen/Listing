import { Suspense, useEffect, useState } from "react";
import { motion } from "framer-motion";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useImmersive } from "@/lib/viewport";
import { useScrollMemory } from "@/lib/scrollMemory";
import { AppProvider, useApp, EDITOR_VIEWS } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { Sidebar, BottomNav } from "@/components/shell/Sidebar";
import { TopBar } from "@/components/shell/TopBar";
import { MobileHeader } from "@/components/shell/MobileHeader";
import { useReopenListing } from "@/components/shell/useReopenListing";
import { AuthDialog } from "@/components/AuthDialog";
import { PasswordResetDialog } from "@/components/PasswordResetDialog";
import { BulkBanner } from "@/components/BulkBanner";
import { CutoutQueueBanner } from "@/components/CutoutQueueBanner";
import { OfflineBanner } from "@/components/OfflineBanner";
import { EbayReconnectBanner } from "@/components/EbayReconnect";
import { TokensDialog } from "@/components/TokensDialog";
import { AiConsentDialog } from "@/components/AiConsentDialog";
import { Dashboard } from "@/views/Dashboard";
import { AdminView } from "@/views/AdminView";
import { lazyRoute, preloadWhenIdle, RouteBoundary, RouteLoading } from "@/lib/lazyRoute";

// Home is in the app's first file: it is the landing screen and the screen
// any unknown view falls back to. Admin is too, because it is 2 kB (its
// panels load on their own). The other screens are files of their own,
// fetched in the background once the app is idle (see Main), so the editor,
// the manager and Settings are no longer parsed before Home can draw. See
// lib/lazyRoute for why a fetched screen never flashes or remounts.
export const ROUTES = {
  NewListing: lazyRoute(() => import("@/views/NewListing"), (m) => m.NewListing),
  ManageView: lazyRoute(() => import("@/views/ManageView"), (m) => m.ManageView),
  ShopMode: lazyRoute(() => import("@/views/ShopMode"), (m) => m.ShopMode),
  SettingsView: lazyRoute(() => import("@/views/SettingsView"), (m) => m.SettingsView),
  // The buyer inbox is behind a deployment flag that is off by default, and
  // its way in only appears once eBay messaging is switched on: it is not
  // fetched ahead of time.
  MessagesView: lazyRoute(() => import("@/views/MessagesView"), (m) => m.MessagesView),
};
const { NewListing, ManageView, ShopMode, SettingsView, MessagesView } = ROUTES;
// What is fetched as soon as the app is idle: every tab's screen.
const TAB_ROUTES = [NewListing, ManageView, SettingsView, ShopMode];

// Every screen the nav can reach. A `view` that is not in here renders the
// dashboard rather than nothing: the main area used to be a chain of
// `{view === "x" && <X/>}` with no final else, so any value nobody had
// thought of — a role revoked mid-session, a state written by an older
// build — produced a page with the nav bar on it and NOTHING underneath.
// That is indistinguishable from a crash to the person looking at it, and
// unlike a crash it never reports itself.
const VIEWS = {
  dashboard: Dashboard,
  // The two halves of what "Sell" used to be. `new` is List -- the upload box
  // and the drafts it produces -- and keeps that id because it has always
  // meant "start a listing". `manage` is the listings manager. "list" is
  // spelled out as well so the id someone reaches for reads as the tab.
  new: NewListing,
  list: NewListing,
  manage: ManageView,
  shop: ShopMode,
  messages: MessagesView,
  settings: SettingsView,
  // "ebay" was a separate account mirror; it's part of Settings now, so old
  // links and bookmarks land there instead of a blank page.
  ebay: SettingsView,
  admin: AdminView,
};

/** The screen a `view` renders — Home for anything unrecognised.
 *
 * Exported so the fallback can be asserted on: it is a branch that only runs
 * once something else has already gone wrong, which is exactly the kind that
 * rots unnoticed. Returns the ELEMENT rather than the component so the
 * lookup stays out of a component body, where the React lint (rightly, in
 * general) refuses a capitalised local rendered as a tag.
 */
export function screenFor(view, isSuperadmin, props = {}) {
  // A role revoked mid-session: the nav entry is already gone and the server
  // 404s the data anyway, so fall back to Home rather than to a screen that
  // cannot load.
  const Component = (view === "admin" && !isSuperadmin
    ? Dashboard : VIEWS[view]) || Dashboard;
  return <Component {...props} />;
}

/** What "Try again" fetches for a screen that failed: its file, when it
 *  has one of its own, as a fetch the seller is waiting for (so a deploy
 *  that replaced it reloads the app, see lib/staleBuild); nothing to fetch
 *  for the screens in the first file. */
function retryFor(view) {
  const Component = VIEWS[view];
  return Component?.load || (() => Promise.resolve());
}

// The amber strip above the screen when the server is missing a key.
function SetupWarning({ children }) {
  return (
    <div className="mb-4 rounded-card bg-warning-soft border border-warning/30 p-4 text-sm text-ink flex gap-2.5">
      <AlertTriangle size={17} className="text-warning-ink shrink-0 mt-0.5" aria-hidden />
      <span>{children}</span>
    </div>
  );
}

function Main() {
  const {
    view, setView, openSettings, health, activeBulk, clearBulk, isSuperadmin, session,
    listingsTab, manageSection,
  } = useApp();
  // Back — the browser's button or Android's — is not handled here. Once no
  // dialog or open listing took it, it goes to the previous screen, which
  // the store keeps in the browser's own history (see lib/back).
  const [search, setSearch] = useState("");
  const editing = EDITOR_VIEWS.includes(view) && !!session;

  // Where each screen is scrolled to (lib/scrollMemory). A screen tapped to
  // starts at the top — leaving a long list for the short dashboard used to
  // land in the empty space past its end — and the editor always opens at
  // its first field. A screen Back put up, and the list a listing was
  // opened from once it closes, go back where they were. A screen is the
  // view plus what shows on it: Manage's section and tab, or the listing.
  useScrollMemory(view, {
    sub: view === "manage" ? `${manageSection}:${listingsTab}` : "",
    listing: editing ? String(session.sessionId ?? "new") : null,
  });
  // The listing that was open before a reload or a restart, open again for
  // the same account (see the hook).
  useReopenListing();
  // The tabs' screens, fetched once Home has drawn and the app is quiet (or
  // at the first touch), so a tap normally finds its screen already here.
  useEffect(() => preloadWhenIdle(TAB_ROUTES), []);

  // A listing open in the editor is a full-screen flow on a phone: the tab
  // bar and the app bar step aside (`immersive:` in styles/tokens.css) and
  // the editor's own header, which sticks to the top, carries the way back.
  // With both bars and the publish bar on screen the form had 61% of an
  // iPhone and 35% of an Android phone with its keyboard up. The desktop
  // shell ignores the flag: its sidebar stays.
  useImmersive(editing);

  return (
    <div className="mx-auto flex max-w-[1600px] min-h-dvh">
      {/* The strip under the status bar, notch or Dynamic Island. The native
          shells draw the page underneath them (Capacitor, contentInset
          "never"), so without this a scrolled page shows through the clock.
          The top of the page is padded by the same inset, below; on the
          plain web both are 0 and neither changes anything. */}
      <div aria-hidden className="fixed inset-x-0 top-0 z-40 h-[var(--safe-top)] bg-bg pointer-events-none" />
      <Sidebar />
      {/* The page column. Its side margins and its allowance for whatever
          is pinned to the bottom of the screen both come from the layout
          variables (styles/tokens.css): nothing here knows how tall the tab
          bar is. */}
      <div className={cn(
        "flex-1 min-w-0 page-gutter pt-safe-top",
        "pb-[calc(var(--bottom-chrome)+var(--actionbar-space)+1.5rem)] desk:pb-10",
      )}>
        <MobileHeader onSearch={setSearch} />
        <TopBar onSearch={setSearch} onManageEbay={() => openSettings("ebay-account")} />

        {/* No connection, or no answer from the server: one quiet strip,
            first under the app bar and in the page's flow, so it covers
            nothing (see the component for what it may and may not say). */}
        <OfflineBanner />
        {/* eBay is retiring the connection the app lists through: a seller
            connected before its replacement's permissions were asked for
            reconnects once. Not over an open listing. */}
        {!editing && <EbayReconnectBanner />}
        <CutoutQueueBanner />
        {activeBulk && view !== "new" && (
          <BulkBanner
            done={!!activeBulk.done}
            awaiting={!!activeBulk.awaiting}
            onReview={() => setView("new")}
            onDismiss={clearBulk}
          />
        )}

        {/* Two backends now, so "the AI isn't configured" has two meanings and
            they need different sentences. Identification runs on Gemini where
            GOOGLE_API_KEY is set; refine and the specifics fills are Claude's
            either way. A server with only a Google key identifies photos
            perfectly well, and nagging it for ANTHROPIC_API_KEY sent an
            operator to add a key they did not need. */}
        {health._loaded && !health.anthropic_configured && !health.google_ai_configured && (
          <SetupWarning>
            The AI isn't configured on the server yet (missing GOOGLE_API_KEY
            and ANTHROPIC_API_KEY) — photo identification won't work until
            one of them is set.
          </SetupWarning>
        )}

        {health._loaded && !health.anthropic_configured && health.google_ai_configured && (
          <SetupWarning>
            Photo identification is running on Gemini, but ANTHROPIC_API_KEY
            isn't set — refine and the item-specifics fills won't work until
            it is.
          </SetupWarning>
        )}

        {/* No AnimatePresence, and no exit animation, deliberately.
            `mode="wait"` holds the INCOMING screen unmounted until the
            outgoing one finishes animating away — so anything that stops
            that exit from completing (the webview backgrounded mid-tap, a
            second tap while the first is still running, a frame loop the OS
            suspended) leaves the main area with nothing in it at all, and
            leaves it that way. There is no amount of waiting that fixes it
            and nothing on screen that explains it: the nav bar is still
            there, because it lives outside this element, so the app looks
            alive and empty.

            A screen is worth more than the 180ms it fades in over. Keyed by
            `view`, this still remounts and fades in on every change — it
            just mounts FIRST and animates second, which is the order that
            cannot strand the seller on a blank page. */}
        <motion.main
          key={view}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
        >
          {/* A screen whose file is already here (fetched while the app was
              idle) mounts on the commit that asks for it. One tapped before
              its file arrived shows a loading status, with words in it, for
              the moment that takes; one whose file cannot be fetched shows
              Try again in place of the screen, with the bars still there. */}
          <RouteBoundary retry={retryFor(view)}>
            <Suspense fallback={<RouteLoading />}>
              {screenFor(view, isSuperadmin, { search })}
            </Suspense>
          </RouteBoundary>
        </motion.main>
      </div>
      <BottomNav />
      <AuthDialog />
      <PasswordResetDialog />
      <TokensDialog />
      <AiConsentDialog />
    </div>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <AppProvider>
        <Main />
      </AppProvider>
    </ToastProvider>
  );
}
