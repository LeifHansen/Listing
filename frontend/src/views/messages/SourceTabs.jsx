import { cn } from "@/lib/utils";

// The marketplace toggle. One inbox, many marketplaces — this is how a seller
// narrows it to one, and how the app stays honest about the ones it can't do
// yet ("Depop · soon") instead of pretending they aren't marketplaces at all.
// Why one can't be used yet is written out under the row: it used to be a
// tooltip, which a finger never sees.
//
// Hidden entirely when only one source can actually deliver messages: a filter
// with a single option is furniture.
export function SourceTabs({ sources, value, onChange, unreadBySource }) {
  const live = (sources || []).filter((s) => s.available);
  const pending = (sources || []).filter((s) => !s.available && s.supported);
  if (live.length < 2) return null;

  const tab = (key, label, count, disabled) => (
    <button
      key={key || "all"}
      type="button"
      disabled={disabled}
      onClick={() => onChange(key)}
      aria-pressed={value === key}
      className={cn(
        "inline-flex items-center gap-2 min-h-11 touch:min-h-12 px-4 rounded-full",
        "text-14 font-semibold transition-colors duration-150",
        disabled
          ? "text-ink-secondary border border-dashed border-line-control cursor-not-allowed"
          : value === key
            ? "bg-blue text-on-accent cursor-pointer"
            : "text-ink-secondary border border-line-control hover:bg-bg-sunken cursor-pointer",
      )}
    >
      {label}
      {count > 0 && (
        <span className={cn(
          "grid place-items-center min-w-6 h-6 px-1.5 rounded-full text-12 font-bold tabular-nums",
          value === key ? "bg-white/25 text-on-accent" : "bg-blue text-on-accent",
        )}>
          {count > 9 ? "9+" : count}
          <span className="sr-only"> unread</span>
        </span>
      )}
    </button>
  );

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative flex items-center gap-2 flex-wrap" role="group"
        aria-label="Filter by marketplace">
        {tab("", "All", 0, false)}
        {live.map((s) => tab(s.key, s.label, unreadBySource?.[s.key] || 0, false))}
        {pending.map((s) => tab(s.key, `${s.label} · soon`, 0, true))}
      </div>
      {pending.map((s) => (
        <p key={s.key} className="text-13 text-ink-secondary">
          {s.label}: {s.message || "not connected for messages yet."}
        </p>
      ))}
    </div>
  );
}
