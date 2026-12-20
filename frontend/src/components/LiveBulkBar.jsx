import { useId, useState } from "react";
import { AnimatePresence } from "framer-motion";
import { MoreHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { Menu } from "@/components/ui/Menu";
import { BulkSheetContext } from "@/components/bulk/sheet";
import { useNarrowScreen, useTouchScreen } from "@/components/bulk/useScreen";
import { cn } from "@/lib/utils";

/* The Manage tab's selection bar: arrives with the first tick on a live
 * listing and leaves with the last. It sticks under the app's top chrome
 * (--top-chrome) while the seller scrolls the ticked cards.
 *
 * With eight things a tick can lead to, they cannot all be buttons —
 * Shopify's admin and the crosslisting tools all land on the same answer: the
 * few a seller reaches for every week are on the bar, and the rest sit under
 * "More". One primary (End & relist), the rest bordered.
 *
 * From small screens up: two rows, what is ticked (and the way out) above,
 * the actions below, and an action's panel opening under the bar so the
 * ticks stay in view while the amount is chosen.
 *
 * On a phone the bar is one row -- the tick box with the count, the first
 * two actions, More -- because it is pinned over the cards it acts on, and
 * the two-row bar with a panel open under it took 40-80% of the screen with
 * the keyboard up on top of that (audit MG-16). There More opens a sheet
 * that lists every other action with what it does or why it cannot run, and
 * the clear-the-ticks way out; an action's panel opens in a sheet of its
 * own, where nothing takes focus until the seller taps it.
 *
 * `actions`: [{ key, label, icon, onClick, primary, loading, disabled, title,
 *   place, barLabel, phoneLabel, expanded, danger, divider }], where `place` is
 *     "bar"       — on the bar at every size (the first two on a phone's row);
 *     "bar-wide"  — on the bar from small screens up, under More on a phone;
 *     "more"      — always under More.
 * `title` is a disabled action's reason ("Connect eBay first.") or an
 * enabled one's description. A reason is always said in words on screen —
 * under the buttons, or on the action's row in the phone's More sheet —
 * never only in a tooltip a finger cannot raise (audit MG-14).
 *
 * `panel` is whatever the open action needs before it can run (an amount, a
 * shelf): an element with an `onCancel` prop and the opening action's `key`
 * as its key. */
export function LiveBulkBar(props) {
  const narrow = useNarrowScreen();
  return narrow ? <PhoneBar {...props} /> : <WideBar {...props} />;
}

// The words for an action on the phone's one row, where two have to fit
// beside the count and More on a 320px screen. The full label stays the
// button's name.
const PHONE_LABELS = { relist: "Relist", lower: "Lower…", discount: "Discount…" };
// "End & relist (3)" -> "End & relist"
const bare = (label) => String(label ?? "").replace(/\s*\(\d+\)$/, "");
const phoneLabel = (a) => a.phoneLabel || PHONE_LABELS[a.key] || bare(a.label);
// The heading of an action's sheet: "Lower prices…" -> "Lower prices"
const sheetTitle = (label) => bare(label).replace(/…$/, "");

/* The phone's sheets sit at the foot of the screen, where the thumb is, and
   are never taller than the space between the device's insets (and the
   keyboard): a taller one scrolls inside itself rather than running off the
   top of a 568px screen, where nothing could scroll it back. */
const SHEET = [
  "max-sm:mt-auto max-sm:overflow-y-auto",
  "max-sm:max-h-[calc(100dvh_-_max(1rem,var(--safe-top))_-_max(1rem,var(--safe-bottom))_-_var(--keyboard-inset)_-_1rem)]",
].join(" ");

/* Why the actions that cannot run right now cannot: each reason once, in the
   order of the actions. While a run is going the status line is the reason
   for everything, and none is listed. */
function reasonsOf(actions, running) {
  if (running) return [];
  return [...new Set(actions.filter((a) => a.disabled && a.title).map((a) => a.title))];
}

function RunStatus({ running, className }) {
  return (
    <span className={cn("text-13 text-ink-secondary tabular-nums truncate min-w-0", className)}
      role="status" aria-live="polite">
      {/* A sale action is one eBay request for the lot: no "3 of 10". */}
      {running.single ? `${running.verb}…`
        : `${running.verb} ${Math.min(running.done + 1, running.total)} of ${running.total}`}
      {running.title ? ` · ${running.title}` : ""}
    </span>
  );
}

// The select-all box shows all, some (indeterminate) or none of the shown.
const indeterminate = (count, allSelected) => (el) => {
  if (el) el.indeterminate = count > 0 && !allSelected;
};

function WideBar({
  count, total, allSelected, filtered, onToggleAll, onClear, running,
  actions, panel, busy,
}) {
  const touch = useTouchScreen();
  const id = useId();
  const shown = actions.filter(Boolean);
  const onBar = shown.filter((a) => a.place === "bar" || a.place === "bar-wide");
  const phoneBar = shown.filter((a) => a.place === "bar");
  const reasons = reasonsOf(onBar, running);
  const reasonId = (a) => (a.disabled && reasons.includes(a.title)
    ? `${id}-why-${reasons.indexOf(a.title)}` : undefined);
  const menuItems = [
    ...shown.filter((a) => a.place === "bar-wide").map((a) => ({ ...a, className: "sm:hidden" })),
    ...shown.filter((a) => a.place === "more"),
  ].map((a) => ({
    key: a.key, label: a.label, icon: a.icon, onSelect: a.onClick,
    disabled: a.disabled, danger: a.danger, divider: a.divider,
    title: a.title, className: a.className,
    // A finger cannot raise the tooltip: the reason is written on the row.
    hint: touch && a.disabled && a.title ? a.title : undefined,
  }));
  // More alone in the last half-row of the phone's grid spans it instead.
  const moreSpans = (phoneBar.length + 1) % 2 === 1;

  return (
    <div data-bulk-bar="" className="sticky top-[calc(var(--top-chrome)+0.5rem)] z-20 flex flex-col gap-2
      rounded-card border border-blue/35 bg-blue-soft/90 backdrop-blur px-3 py-2.5 shadow-card">
      <div className="flex items-center gap-2 min-w-0">
        <label className="flex items-center gap-2 text-13 font-semibold text-ink cursor-pointer select-none min-w-0
          touch:min-h-11">
          <input
            type="checkbox"
            checked={allSelected}
            ref={indeterminate(count, allSelected)}
            onChange={onToggleAll}
            className="size-4 touch:size-5 accent-(--brand-blue) cursor-pointer"
          />
          {/* "shown", while a filter is on: Select all reaches what is on
              screen and nothing the seller filtered out. */}
          {filtered ? `Select all ${total} shown` : "Select all"}
          <span className="text-ink-secondary font-medium tabular-nums">
            ({count} of {total})
          </span>
        </label>
        {running && <RunStatus running={running} />}
        <Button variant="ghost" size="sm" className="ml-auto shrink-0" onClick={onClear}>
          <X aria-hidden /> Clear
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-end">
        {onBar.map((a) => (
          <Button key={a.key}
            variant={a.primary ? "primary" : "secondary"} size="sm"
            className={cn("w-full sm:w-auto", a.place === "bar-wide" && "hidden sm:inline-flex")}
            onClick={a.onClick} loading={a.loading} disabled={a.disabled}
            // A disabled button takes no pointer, so its tooltip never shows:
            // the reason is the line under the buttons instead.
            title={a.disabled ? undefined : a.title}
            aria-describedby={reasonId(a)} aria-expanded={a.expanded}>
            {a.icon} {a.barLabel || a.label}
          </Button>
        ))}
        {menuItems.length > 0 && (
          <Menu label="More bulk actions" size="sm" variant="secondary"
            items={menuItems} disabled={busy}
            className={cn("w-full sm:w-auto", moreSpans && "col-span-2 sm:col-span-1")}
            triggerClassName="w-full sm:w-auto">
            <MoreHorizontal aria-hidden /> More
          </Menu>
        )}
      </div>
      {reasons.length > 0 && (
        <p className="text-12 text-ink-secondary sm:text-right">
          {reasons.map((r, i) => (
            <span key={r} id={`${id}-why-${i}`}>{i ? " " : ""}{r}</span>
          ))}
        </p>
      )}
      <AnimatePresence initial={false}>{panel}</AnimatePresence>
    </div>
  );
}

function PhoneBar({
  count, total, allSelected, filtered, onToggleAll, onClear, running,
  actions, panel, busy,
}) {
  const id = useId();
  const [moreOpen, setMoreOpen] = useState(false);
  const shown = actions.filter(Boolean);
  const row = shown.filter((a) => a.place === "bar").slice(0, 2);
  const rest = shown.filter((a) => !row.includes(a));
  const reasons = reasonsOf(row, running);
  const reasonId = (a) => (a.disabled && reasons.includes(a.title)
    ? `${id}-why-${reasons.indexOf(a.title)}` : undefined);
  const opened = panel ? shown.find((a) => a.key === panel.key) : null;
  const choose = (a) => {
    setMoreOpen(false);
    a.onClick?.();
  };

  return (
    <div data-bulk-bar="" className="sticky top-[calc(var(--top-chrome)+0.5rem)] z-20 flex flex-col
      rounded-card border border-blue/35 bg-blue-soft/90 backdrop-blur pl-0 pr-1.5 py-1 shadow-card">
      <div className="flex flex-wrap items-center gap-x-1.5 min-w-0">
        <label className="flex items-center gap-2 min-h-12 pl-3.5 pr-1 shrink-0 text-14 font-semibold
          text-ink cursor-pointer select-none">
          <input
            type="checkbox"
            checked={allSelected}
            ref={indeterminate(count, allSelected)}
            onChange={onToggleAll}
            className="size-5 accent-(--brand-blue) cursor-pointer"
          />
          <span className="sr-only">{filtered ? `Select all ${total} shown,` : "Select all,"}</span>
          {/* The count is what the box is about; "of 12" gives way on the
              narrowest phones, where it would push More off the row. */}
          <span className="tabular-nums">
            {count}<span className="max-[359px]:sr-only"> of {total}</span>
          </span>
        </label>
        {/* At large text sizes More stays beside the count and the two
            actions take a line of their own, wrapping rather than cutting
            their words short. */}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 min-w-0
          bigtext:order-last bigtext:basis-full bigtext:pb-1.5 bigtext:pl-2">
          {running ? <RunStatus running={running} className="px-1" />
            : row.map((a) => (
              <Button key={a.key}
                variant={a.primary ? "primary" : "secondary"} size="sm"
                className="min-w-0 touch:px-3"
                onClick={a.onClick} loading={a.loading} disabled={a.disabled}
                aria-label={phoneLabel(a) === a.label ? undefined : a.label}
                aria-describedby={reasonId(a)} aria-expanded={a.expanded}>
                {phoneLabel(a)}
              </Button>
            ))}
        </div>
        <Button variant="secondary" size="iconSm" className="shrink-0 bigtext:ml-auto"
          aria-label="More bulk actions" aria-haspopup="dialog" aria-expanded={moreOpen}
          disabled={busy} onClick={() => setMoreOpen(true)}>
          <MoreHorizontal aria-hidden />
        </Button>
      </div>
      {reasons.length > 0 && (
        <p className="pl-3.5 pr-2 pb-1.5 text-13 text-ink-secondary">
          {reasons.map((r, i) => (
            <span key={r} id={`${id}-why-${i}`}>{i ? " " : ""}{r}</span>
          ))}
        </p>
      )}

      <Dialog open={moreOpen} onClose={() => setMoreOpen(false)} className={SHEET}
        title={`${count} ticked listing${count === 1 ? "" : "s"}`}>
        <ul className="-mx-2 -mt-1 flex flex-col" data-bulk-more="">
          {rest.map((a) => (
            <SheetRow key={a.key} id={`${id}-${a.key}`} icon={a.icon} label={a.label}
              note={a.title} danger={a.danger} divider={a.divider} disabled={a.disabled}
              onClick={() => choose(a)} />
          ))}
          <SheetRow id={`${id}-clear`} icon={<X aria-hidden />} label="Clear the ticks" divider
            onClick={() => { setMoreOpen(false); onClear(); }} />
        </ul>
      </Dialog>

      {/* The open action's panel, in a sheet: the bar stays one row, and the
          panel's box waits for a tap before a keyboard comes up. Its Cancel,
          the sheet's close button, Escape and the backdrop all cancel it. */}
      <Dialog open={!!panel} onClose={() => panel?.props?.onCancel?.()} className={SHEET}
        title={opened ? sheetTitle(opened.label) : "Ticked listings"}>
        {panel && <BulkSheetContext.Provider value>{panel}</BulkSheetContext.Provider>}
      </Dialog>
    </div>
  );
}

/* One action in the phone's More sheet: its icon and name, and under the
   name what it does or -- when it cannot run -- why not, in words. */
function SheetRow({ id, icon, label, note, danger, divider, disabled, onClick }) {
  return (
    <li className={cn(divider && "mt-1.5 pt-1.5 border-t border-line")}>
      <button type="button" disabled={disabled} onClick={onClick}
        aria-describedby={note ? `${id}-note` : undefined}
        className={cn(
          "w-full min-h-12 flex items-start gap-3 rounded-tile px-3 py-2.5 text-left outline-none",
          "cursor-pointer transition-colors duration-100",
          "hover:bg-bg-sunken focus-visible:bg-bg-sunken focus-visible:ring-2 focus-visible:ring-blue/40",
          "disabled:cursor-default disabled:hover:bg-transparent",
          "[&_svg]:size-5 [&_svg]:shrink-0",
        )}>
        <span className={cn("mt-0.5", danger ? "text-error-ink" : "text-ink-secondary",
          disabled && "opacity-50")}>
          {icon}
        </span>
        <span className="flex-1 min-w-0">
          <span className={cn("block text-15 font-semibold", danger ? "text-error-ink" : "text-ink",
            disabled && "opacity-50")}>
            {label}
          </span>
          {note && (
            <span id={`${id}-note`} className="block mt-0.5 text-13 text-ink-secondary">{note}</span>
          )}
        </span>
      </button>
    </li>
  );
}
