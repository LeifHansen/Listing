import { useEffect, useState } from "react";
import {
  Download, LayoutGrid, Loader2, MoreHorizontal, RefreshCw, Rows3, Tags,
} from "lucide-react";
import { motion } from "framer-motion";
import { useApp } from "@/store";
import { useToast } from "@/components/ui/Toaster";
import { Button } from "@/components/ui/Button";
import { Menu } from "@/components/ui/Menu";
import { PageHeader } from "@/components/ui/PageHeader";
import { Segmented } from "@/components/ui/Segmented";
import { canSaveFiles, exportListingsCsv } from "@/lib/listingExport";
import { openSaleEvents } from "@/lib/saleEvents";
import { ListingsView, useListingsLayout } from "./ListingsView";
import { SalesView } from "./sales/SalesView";
import { Workflow } from "./NewListing";

/* The Manage screen: everything the seller already has, and nothing about
   making a new one. It is the second half of what the old Sell tab was --
   the listings manager, which used to live below an upload box and a drafts
   grid and so started halfway down a page nobody had scrolled.

   Thin on purpose. The manager owns its own tabs, filters and controls
   (ListingsView); this adds the page header — with the two actions that are
   about the whole store rather than the open tab, in its action slot — and
   the one rule the split needed: an open listing renders HERE rather than
   sending the seller to the List tab. Tapping a live listing on Manage and
   being dropped onto the photo uploader would be a worse answer than the
   merged screen ever gave.

   On a phone the header row goes: the app bar already says "Manage", and the
   two whole-store actions join the layout choice in one ⋯ at the end of the
   Listings / Sales row, which is a finger tall. That is a row of chrome less
   above the first card (MG-12). A desktop keeps the header exactly as it
   was. */
export function ManageView({ search = "" }) {
  const {
    session, user, ebay, manageSection, setManageSection, saleEvents, loadSaleEvents,
  } = useApp();
  const [layout, chooseLayout] = useListingsLayout();
  // The sales are read when Manage opens, not only when Sales does: the
  // listing cards show which of them are on sale, and the bulk bar offers
  // "Add to sale…" from the Listings side.
  useEffect(() => {
    if (user && ebay.connected) loadSaleEvents({ quiet: true });
  }, [user, ebay.connected, loadSaleEvents]);

  // Same gate NewListing uses, for the same reason: a session IS the editor.
  // Both tabs render it so a listing opens, and closes, where you already are.
  // (The layout hook is called before this return, with every other hook.)
  if (session) return <Workflow />;

  const active = openSaleEvents(saleEvents.items).length;
  const section = user ? manageSection : "listings";

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22, ease: "easeOut" }}
      className="flex flex-col gap-3 desk:gap-4"
    >
      <PageHeader icon={Tags} title="Manage" className="max-desk:sr-only"
        action={<div className="contents max-desk:hidden"><ManageActions /></div>} />
      {/* Listings, or the seller's eBay sales (discounts). One screen, two
          halves, rather than a seventh nav item: a sale is something done TO
          listings, and the two are a tap apart. */}
      {/* Wraps rather than overflows: at the largest text sizes on a small
          phone the switch and the ⋯ do not fit side by side, and the ⋯ (its
          ml-auto) then takes its own line at the right edge. */}
      {user && (
        <div className="flex flex-wrap items-center gap-2">
          <Segmented size="md" label="Manage" value={section} onChange={setManageSection}
            className="self-start touch:[&>button]:h-12 touch:[&>button]:px-5"
            options={[
              { id: "listings", label: "Listings" },
              { id: "sales", label: "Sales", count: active,
                title: "Your eBay sales — a percentage off, for a few days" },
            ]} />
          <ManageMenu section={section} layout={layout} onLayout={chooseLayout} />
        </div>
      )}
      {section === "sales" ? <SalesView /> : <ListingsView search={search} />}
    </motion.div>
  );
}

/* The whole-store actions, in the header where whole-page controls go. They
   used to have a row of their own above the tabs, right-aligned, floating
   away from the thing they were about. Both ignore the open tab — the sync
   reads the seller's eBay store and the export writes every listing on the
   account — which is exactly why they belong up here and not beside the tab
   pills. */
function useManageActions() {
  const { user, ebay, listingsState, storeSync, syncStore } = useApp();
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);

  // Manual re-run of the store mirror (the mirror itself runs at app load).
  const importFromEbay = async () => {
    const r = await syncStore({ force: true });
    if (!r) return;
    if (r.error) {
      toast(`Couldn't sync with eBay: ${r.error}`, { kind: "error" });
      return;
    }
    // eBay stopped the pass part-way, so the counts describe a fraction of
    // the store. Saying "synced 400 listings" here — or worse, "everything's
    // already in sync" when nothing got through — reports a store that was
    // never read as one that was.
    if (r.rateLimited) {
      const wait = r.retryAfter
        ? ` Try again in about ${r.retryAfter} second${r.retryAfter === 1 ? "" : "s"}.`
        : " Try again shortly.";
      toast(
        `eBay limited how fast we could read your store, so this sync is `
        + `incomplete — ${r.imported || 0} new and ${r.updated || 0} updated so `
        + `far.${wait}`,
        { kind: "warning" });
      return;
    }
    const fresh = r.imported || 0;
    // Duplicates from before the sync matched on eBay's item id: the sync
    // folds each pair back onto the listing this app created.
    const gone = r.deduped
      ? ` ${r.deduped} duplicate${r.deduped === 1 ? "" : "s"} merged.` : "";
    // Cards this sync took OFF the screen: ended listings that ran out of
    // road — the store's mirrors of eBay's unsold ones, and any of the
    // seller's own past the grace period. Named rather than left to be
    // noticed, because a grid that quietly shrinks is the same event as one
    // that lost something — and "everything's already in sync" would be
    // untrue on a run that removed five of them.
    const cleared = r.removed
      ? ` ${r.removed} ended listing${r.removed === 1 ? "" : "s"} removed.` : "";
    toast(
      fresh || r.updated || r.deduped || r.removed
        ? `Synced ${r.found} eBay listing${r.found === 1 ? "" : "s"} — ${fresh} new, ${r.updated} updated.${gone}${cleared}`
        : "Everything's already in sync with eBay.",
      { kind: "success" },
    );
    if (r.failed) {
      toast(`${r.failed} listing${r.failed === 1 ? "" : "s"} couldn't be read from eBay.`,
        { kind: "warning" });
    }
  };

  // Download the whole store as a spreadsheet — every listing on the account,
  // with a link to every photo. Deliberately NOT the open tab and not the
  // page the grid has loaded: the file is a backup, an inventory count, the
  // thing an accountant asks for, and all three want everything.
  const exportCsv = async () => {
    setExporting(true);
    try {
      const { how, filename, total, exported } = await exportListingsCsv();
      // The seller dismissed the iOS share sheet. That is a decision, not a
      // failure, and saying "exported" about a file they declined to keep
      // would be telling them something that did not happen.
      if (how === null) return;
      if (exported != null && total != null && exported < total) {
        toast(
          `Exported the first ${exported} of ${total} listings to ${filename} — `
          + "that's as much as one download carries. Get in touch if you need "
          + "the rest.",
          { kind: "warning" });
        return;
      }
      toast(
        total != null
          ? `Exported ${total} listing${total === 1 ? "" : "s"} to ${filename}.`
          : `Exported your listings to ${filename}.`,
        { kind: "success" });
    } catch (e) {
      toast(`Couldn't export your listings: ${e.message}`, { kind: "error" });
    } finally {
      setExporting(false);
    }
  };

  return {
    user,
    canSync: ebay.connected,
    syncing: storeSync.syncing,
    importFromEbay,
    // Offered once there is something to put in the file. Keyed off the
    // whole store rather than the open tab: the export ignores the tabs, so
    // a seller on an empty Inactive tab must not be told there is nothing to
    // export when their store is full. Left out where a file cannot leave
    // the app at all (the Android app's WebView has no share sheet to hand
    // it to): the button would report an export that never reached the
    // phone.
    canExport: listingsState.items.length > 0 && canSaveFiles(),
    exporting,
    exportCsv,
  };
}

function ManageActions() {
  const { user, canSync, syncing, importFromEbay, canExport, exporting, exportCsv } =
    useManageActions();
  if (!user) return null;
  return (
    <>
      {canSync && (
        <Button variant="soft" size="sm" onClick={importFromEbay} loading={syncing}>
          <RefreshCw aria-hidden /> Sync with eBay
        </Button>
      )}
      {canExport && (
        <Button variant="ghost" size="iconSm" onClick={exportCsv} loading={exporting}
          aria-label="Export CSV"
          title="Download every listing on your account as a CSV spreadsheet">
          {!exporting && <Download aria-hidden />}
        </Button>
      )}
    </>
  );
}

/* The ⋯'s name says what is behind it, and only that: a screen reader hears
   it before the menu opens, and the Sales half has no layout to pick, nor a
   seller without eBay anything to sync. ["sync", "export"] → "Sync and
   export". */
function menuName(parts) {
  const words = parts.filter(Boolean);
  const said = words.length > 1
    ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`
    : words[0] || "";
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/* The phone's ⋯ on the Listings / Sales row: the header's two whole-store
   actions, and the layout choice that sat at the end of the tabs row on a
   desktop (the dense list is a phone's default until the seller picks).
   While a sync or an export runs, the row says so in words beside it, since
   the spinner it had lived on the header's button. */
function ManageMenu({ section, layout, onLayout }) {
  const { user, canSync, syncing, importFromEbay, canExport, exporting, exportCsv } =
    useManageActions();
  if (!user) return null;
  const row = "touch:[&>button]:min-h-12";
  const items = [
    canSync && {
      key: "sync", label: syncing ? "Syncing with eBay…" : "Sync with eBay",
      icon: <RefreshCw aria-hidden />, onSelect: importFromEbay, disabled: syncing,
    },
    canExport && {
      key: "export", label: exporting ? "Exporting…" : "Export CSV",
      icon: <Download aria-hidden />, onSelect: exportCsv, disabled: exporting,
    },
    section === "listings" && {
      key: "list", label: "Show as a list", icon: <Rows3 aria-hidden />,
      checked: layout === "list", onSelect: () => onLayout("list"), divider: true,
    },
    section === "listings" && {
      key: "grid", label: "Show as a grid", icon: <LayoutGrid aria-hidden />,
      checked: layout === "grid", onSelect: () => onLayout("grid"),
    },
  ].filter(Boolean).map((item) => ({ ...item, className: row }));
  if (!items.length) return null;
  return (
    <div className="desk:hidden ml-auto flex items-center gap-2 min-w-0">
      <span role="status" className="text-13 text-ink-secondary inline-flex items-center gap-1.5 min-w-0">
        {(syncing || exporting) && (
          <>
            <Loader2 size={14} className="animate-spin shrink-0" aria-hidden />
            <span className="truncate">{syncing ? "Syncing with eBay…" : "Exporting…"}</span>
          </>
        )}
      </span>
      {/* Never wider than the screen at the largest text sizes (see the
          card's menu in ListingCard, which has the same edge to keep). */}
      <Menu label={menuName([canSync && "sync", canExport && "export",
        section === "listings" && "layout"])} items={items} size="icon"
        className="[&>ul]:min-w-[min(14rem,calc(100vw-2.5rem))] [&>ul]:max-w-[calc(100vw-2.5rem)]">
        <MoreHorizontal aria-hidden />
      </Menu>
    </div>
  );
}
