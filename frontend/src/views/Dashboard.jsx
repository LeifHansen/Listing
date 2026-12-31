import { useCallback, useMemo, useState } from "react";
import { motion } from "framer-motion";
import {
  BarChart3, Coins, DollarSign, FileText, Lightbulb, Rocket, Store,
} from "lucide-react";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { Card, SectionHeader } from "@/components/ui/Card";
import { StatCard } from "@/components/ui/StatCard";
import { DuplicateListings } from "@/components/DuplicateListings";
import { WelcomeIllustration } from "@/components/ui/illustrations";
import { useConnectivity } from "@/lib/connectivity";
import { formatMoney } from "@/lib/utils";
import { DEFAULT_CURRENCY } from "@/lib/sales";
import { listingsView, recentListings, storeTotal } from "@/lib/listingsView";
import { draftsNeedingDetail, nextAction } from "@/lib/dashboardNext";
import { useDeskShell } from "@/views/dashboard/useDeskShell";
import { MirrorStatus } from "@/views/dashboard/MirrorStatus";
import { NextActionCard, NextActionInline } from "@/views/dashboard/NextAction";
import { NeedsYou, needsYouRows } from "@/views/dashboard/NeedsYou";
import { FoldingSection } from "@/views/dashboard/FoldingSection";
import { RecentSales } from "@/views/dashboard/RecentSales";
import { RecentListings } from "@/views/dashboard/RecentListings";
import { Traffic, trafficView } from "@/views/dashboard/Traffic";
import { SoldRangePicker, readSoldRange, writeSoldRange } from "@/views/dashboard/SoldRange";
import {
  SuggestionGroups, groupLabel, suggestionCount, useSuggestions,
} from "@/views/dashboard/Suggestions";
import {
  liveSub, recentSales, soldSub, storeNumbers,
} from "@/views/dashboard/numbers";

/* Home.

   Organised around what the seller should do next: one primary action chosen
   by lib/dashboardNext from the state of their store, then what is waiting on
   them (drafts eBay would refuse, buyers), then the store's numbers, then the
   analytics and the suggestions. On a phone that is one column in that order,
   with the analytics and suggestions folded (remembered per account); on the
   desktop it is the layout Home always had, with the next action in the
   greeting panel and the "Needs you" and recent-sales blocks added when they
   have something in them.

   Every number is one the server gave: a store still loading draws
   placeholders, a store that could not be read says so and offers the read
   again, and a server that cannot be reached at all is said in those words —
   never as a signed-out Home full of zeros. */

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return "Burning the midnight oil";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

const stagger = {
  hidden: {},
  show: { transition: { staggerChildren: 0.05 } },
};
const rise = {
  hidden: { opacity: 0, y: 10 },
  show: { opacity: 1, y: 0, transition: { duration: 0.25, ease: "easeOut" } },
};

// Two tiles to a row once each has room for its number at the seller's own
// text size, one above the other before that — so a total never runs out of
// its tile at 320px wide or at 200% text.
const TILE_GRID = "grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,calc(18rem*var(--ts))),1fr))]";

export function Dashboard() {
  const app = useApp();
  const {
    user, openAuth, listingsState, loadListings, loadAuth, startNew, openListing,
    setView, openSettings, openListings, openMessages, session, deleteListing,
    rotateListingPhoto, metricsById, metricsStatus, ebay, messages, activeBulk,
    bulkRetry, storeSync,
  } = app;
  // "checking" | "ready" | "unreachable" — what the store knows about the
  // server (CP-06). Absent from a store that predates it, in which case the
  // signals below stand in for it.
  const authStatus = app.authStatus;
  const { confirm } = useToast();
  const desk = useDeskShell();
  const net = useConnectivity();

  const items = listingsState.items;
  const storeView = listingsView({ ...listingsState, user, count: items.length });

  // Nothing can be read: the store says the server is unreachable, or the
  // device is offline with nothing loaded, or a read failed while nobody is
  // signed in — which, with a server that answers, is never an error (a
  // signed-out visitor gets an empty answer), so it is the server that did
  // not answer. Only with nothing on screen: a store that loaded earlier is
  // still the seller's store, and the shell's banner says the rest.
  const unreachable = !items.length && (
    authStatus === "unreachable"
    || (net !== "online" && (!!listingsState.error || !listingsState.loaded))
    || (!user && !!listingsState.error));
  const listings = !listingsState.loaded || (authStatus === "checking" && !items.length)
    ? "loading"
    : storeView.kind === "unavailable" ? "unavailable" : "ready";
  const signedOut = !user && !unreachable && listingsState.loaded
    && (authStatus === undefined || authStatus === "ready");

  const next = nextAction({
    items, listings, session, activeBulk, bulkRetry,
    reachable: !unreachable, importing: !!storeSync?.syncing,
  });
  // Said in the words of what actually happened: no network on this device
  // is a different sentence from a server that is not answering.
  const offline = net === "offline";
  const shownNext = next.kind === "unreachable" && offline
    ? { ...next, title: "You’re offline",
        detail: "Home fills in again as soon as you’re back online." }
    : next.kind === "unavailable" && storeView.message
      ? { ...next, detail: storeView.message }
      : next;
  const art = offline ? "offline" : "connection-error";

  const [soldRangeId, setSoldRangeId] = useState(readSoldRange);
  const pickSoldRange = (id) => {
    setSoldRangeId(id);
    writeSoldRange(id);
  };
  const n = useMemo(() => storeNumbers(items, metricsById, soldRangeId),
    [items, metricsById, soldRangeId]);
  const sales = useMemo(() => recentSales(items), [items]);
  const needing = useMemo(() => draftsNeedingDetail(items), [items]);
  const ready = useMemo(() => {
    const short = new Set(needing);
    return n.drafts.filter((d) => !short.has(d));
  }, [n, needing]);
  // The same test the app bar's inbox makes: messages are switched on and
  // somebody is signed in.
  const messagingOn = !!(user && ebay.messaging_enabled);
  const rows = listings === "ready" && !unreachable
    ? needsYouRows({
      next, needing, ready, waiting: n.waiting, offers: n.offers,
      bidListings: n.bidListings, unread: messagingOn ? messages?.unread || 0 : 0,
      finds: n.inventory.length,
    })
    : [];
  const traffic = trafficView({
    live: n.live, metricsById, metricsStatus, ebayConnected: ebay.connected,
    watcherTotal: n.watcherTotal,
  });

  const suggestions = useSuggestions({ unreachable });

  const retry = useCallback(() => {
    if (unreachable && loadAuth) loadAuth();
    loadListings();
  }, [unreachable, loadAuth, loadListings]);

  const go = useCallback((target) => {
    switch (target?.to) {
      case "uploader": startNew(); break;
      // The List tab shows a running batch, and the listing open in the
      // editor, before anything else.
      case "batch":
      case "editor": setView("new"); break;
      case "listing": openListing(target.id); break;
      case "drafts":
      case "active":
      case "finds": openListings(target.to); break;
      case "messages": openMessages(); break;
      case "retry": retry(); break;
      default: break;
    }
  }, [startNew, setView, openListing, openListings, openMessages, retry]);
  const goNext = useCallback((action) => go(action.go), [go]);

  // Stable, for the memo'd ListingCard (see the same handler in ListingsView).
  const askDelete = useCallback(async (item) => {
    const name = item.listing?.title || item.title || "this listing";
    if (await confirm({
      title: "Delete this listing?",
      message: `"${name}" will be permanently removed. This can't be undone.`,
      confirmLabel: "Delete",
      danger: true,
    })) deleteListing(item.id);
  }, [confirm, deleteListing]);

  const name = user ? (user.display_name || user.email?.split("@")[0] || "") : "";
  const hello = `${greeting()}${name ? `, ${name}` : ""}`;

  // The tiles: placeholders while the store is arriving, a dash and "we
  // couldn't check" when it could not be read (lib/listingsView.storeTotal),
  // and the server's own zero only when it answered with one.
  const tileKind = unreachable ? "unavailable" : storeView.kind;
  const tilesLoading = listings === "loading" && !unreachable;
  const soldValue = n.sales.mixedCurrency
    // A dash for a total that spans currencies, the same answer this tile
    // gives for one it could not measure -- because a mixed sum is not a
    // figure the seller can act on whatever symbol goes in front.
    ? "—"
    : formatMoney(n.sales.total, n.sales.currency || DEFAULT_CURRENCY) || "$0.00";
  const liveTile = (
    <StatCard icon={Coins} tone="green" label="Active on eBay" loading={tilesLoading}
      {...storeTotal(tileKind, n.live.length, liveSub(n))}
      onClick={() => openListings("active")} />
  );
  const draftsTile = (
    <StatCard icon={FileText} tone="yellow" label="Drafts in progress" loading={tilesLoading}
      {...storeTotal(tileKind, n.drafts.length, n.inventory.length
        ? `+ ${n.inventory.length} unlisted find${n.inventory.length === 1 ? "" : "s"} from Shop Mode`
        : "open one to finish & publish")}
      onClick={() => openListings("drafts")} />
  );
  const soldTile = (
    <StatCard icon={DollarSign} tone="blue" label="Sold" loading={tilesLoading}
      {...storeTotal(tileKind, soldValue, soldSub(n.sales, n.relistable))}
      footer={<SoldRangePicker value={soldRangeId} onChange={pickSoldRange} />}
      onClick={() => openListings("inactive")} />
  );
  const todayTile = (
    <StatCard icon={Rocket} tone="red" label="Listed today" loading={tilesLoading}
      {...storeTotal(tileKind, n.todays.length,
        n.todays.length ? "keep the streak going" : "photos in, listing out — ~30s")}
      onClick={startNew} />
  );

  // Possible duplicates — leftovers of the publish race the app now
  // prevents. It costs money and risks eBay's duplicate-listing policy, so it
  // sits with what needs the seller; the card hides itself when there is
  // nothing to report. Only for a signed-in seller the server can be asked
  // about: signed out, its request was a 401 on every launch.
  const duplicates = user && !unreachable && authStatus !== "checking" ? (
    <DuplicateListings onChanged={() => {
      loadListings({ quiet: true });
      suggestions.refreshInsights();
    }} />
  ) : null;

  const recentSalesBlock = (
    <RecentSales sales={sales} onViewAll={() => openListings("inactive")} />
  );

  if (!desk) {
    const showStore = !unreachable && !(listings === "ready" && !items.length);
    const groups = suggestions.groups;
    const insightsSummary = listings !== "ready" ? null : [
      traffic?.trafficOk ? `${traffic.views.toLocaleString()} views` : null,
      `${n.drafts.length} draft${n.drafts.length === 1 ? "" : "s"}`,
      `${n.todays.length} listed today`,
    ].filter(Boolean).join(" · ");
    return (
      <div className="flex flex-col gap-5">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-22 font-bold leading-tight text-ink break-words">{hello}</h1>
            <MirrorStatus className="mt-1" />
          </div>
          {/* At a large text size the greeting needs the width more than the
              mascot does; the logo in the app bar still carries the brand. */}
          <WelcomeIllustration className="size-16 -mt-1 -mr-1 bigtext:hidden" />
        </header>

        <NextActionCard next={shownNext} onGo={goNext} onLogin={() => openAuth()}
          signedOut={signedOut} art={art} />

        <NeedsYou rows={rows} onGo={go} />

        {duplicates}

        {showStore && (
          <section>
            <SectionHeader icon={Store} title="Your store" className="mb-3" />
            <div className={TILE_GRID}>
              {liveTile}
              {soldTile}
            </div>
          </section>
        )}

        {recentSalesBlock}

        {showStore && items.length > 0 && (
          <FoldingSection id="insights" title="Insights" icon={BarChart3}
            summary={insightsSummary}>
            <div className="flex flex-col gap-3">
              <Traffic view={traffic} openListing={openListing} openSettings={openSettings} />
              <div className={TILE_GRID}>
                {draftsTile}
                {todayTile}
              </div>
            </div>
          </FoldingSection>
        )}

        {groups.length > 0 && (
          <FoldingSection id="suggestions" title="Suggestions" icon={Lightbulb}
            count={suggestionCount(groups)}
            summary={groups.map(groupLabel).join(" · ")}>
            <SuggestionGroups suggestions={suggestions} openListing={openListing} />
          </FoldingSection>
        )}
      </div>
    );
  }

  const todays = n.todays.length;
  const draftCount = n.drafts.length;
  return (
    <motion.div variants={stagger} initial="hidden" animate="show" className="flex flex-col gap-6">
      {/* Greeting, with the next action where "Continue" / "Create a listing" always was */}
      <motion.div variants={rise}>
        <Card className="relative overflow-hidden p-7 sm:p-8">
          <div className="flex flex-wrap items-start gap-6 justify-between">
            <div className="min-w-0">
              <h1 className="text-2xl sm:text-28 font-bold text-ink">
                {hello}<span aria-hidden> 👋</span>
              </h1>
              {listings === "ready" && (
                <p className="mt-1.5 text-15 text-ink-secondary">
                  {todays > 0
                    ? <>You've created <strong className="text-ink">{todays}</strong> listing{todays === 1 ? "" : "s"} today.</>
                    : "Ready to flip something today?"}
                  {draftCount > 0 && <> {draftCount} draft{draftCount === 1 ? "" : "s"} waiting.</>}
                </p>
              )}
              <MirrorStatus className="mt-2" />
              <NextActionInline next={shownNext} onGo={goNext} onLogin={() => openAuth()}
                signedOut={signedOut} />
            </div>
            <div className="hidden lg:block shrink-0 -my-2">
              <WelcomeIllustration />
            </div>
          </div>
        </Card>
      </motion.div>

      {rows.length > 0 && (
        <motion.div variants={rise}>
          <NeedsYou rows={rows} onGo={go} />
        </motion.div>
      )}

      {/* Your store, mirrored — the tiles are the seller's REAL numbers and
          each one jumps to the matching view. */}
      <motion.div variants={rise} className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {liveTile}
        {draftsTile}
        {soldTile}
        {todayTile}
      </motion.div>

      {sales.length > 0 && <motion.div variants={rise}>{recentSalesBlock}</motion.div>}

      {traffic && (
        <motion.div variants={rise}>
          <Traffic view={traffic} openListing={openListing} openSettings={openSettings} />
        </motion.div>
      )}

      {duplicates && <motion.div variants={rise}>{duplicates}</motion.div>}

      {suggestions.groups.length > 0 && (
        <motion.div variants={rise}>
          <SectionHeader icon={Lightbulb} title="Suggested actions" />
          <SuggestionGroups suggestions={suggestions} openListing={openListing} />
        </motion.div>
      )}

      <motion.div variants={rise}>
        <RecentListings
          recent={recentListings(items, metricsById)}
          items={items} storeView={storeView} listingsState={listingsState}
          unreachable={unreachable} signedIn={!!user} metricsById={metricsById}
          openListing={openListing} openListings={openListings}
          loadListings={loadListings} askDelete={askDelete}
          rotateListingPhoto={rotateListingPhoto} />
      </motion.div>
    </motion.div>
  );
}
