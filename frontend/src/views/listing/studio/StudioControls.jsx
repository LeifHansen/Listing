import { cn } from "@/lib/utils";

/* The pieces the studio is drawn from on a phone: the rail along the
   bottom (or down the side), the icon row over the photo, and the buttons
   in the tray a rail tab opens. Every one is at least 48 px each way, and
   every one has a name a screen reader can say. */

/** One tab of the tool rail: an icon over a label that is always shown. */
export function RailTab({ icon: Icon, label, pressed, className, ...props }) {
  return (
    <button
      type="button"
      aria-pressed={!!pressed}
      className={cn(
        "flex-1 min-w-0 min-h-14 px-1 py-1.5 flex flex-col items-center justify-center gap-1",
        "rounded-xl cursor-pointer transition-colors duration-150",
        "text-12 font-semibold leading-tight text-center [overflow-wrap:anywhere]",
        "disabled:opacity-40 disabled:pointer-events-none",
        pressed ? "bg-bg-sunken text-ink" : "text-ink-secondary hover:text-ink",
        className,
      )}
      {...props}
    >
      <Icon size={22} aria-hidden className="shrink-0" />
      <span className="min-w-0">{label}</span>
    </button>
  );
}

/** A round 48 px icon button, named for screen readers. */
export function IconAction({ icon: Icon, label, pressed, className, ...props }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed === undefined ? undefined : !!pressed}
      className={cn(
        "size-12 shrink-0 grid place-items-center rounded-full cursor-pointer",
        "transition-colors duration-150 disabled:opacity-40 disabled:pointer-events-none",
        pressed ? "bg-ink text-bg" : "text-ink hover:bg-bg-sunken",
        className,
      )}
      {...props}
    >
      <Icon size={22} aria-hidden />
    </button>
  );
}

/** A labelled button in a tray. At large text the label carries it alone:
    the icon's width is what pushed "Erase background" onto two lines. */
export function TrayButton({ icon: Icon, children, primary, pressed, className, ...props }) {
  return (
    <button
      type="button"
      aria-pressed={pressed === undefined ? undefined : !!pressed}
      className={cn(
        "min-h-12 px-4 inline-flex items-center justify-center gap-2 rounded-xl",
        "text-15 font-semibold cursor-pointer transition-colors duration-150",
        "disabled:opacity-40 disabled:pointer-events-none",
        primary
          ? "bg-blue text-on-accent hover:bg-blue-strong"
          : pressed
            ? "bg-ink text-bg"
            : "bg-bg-sunken text-ink hover:bg-line",
        className,
      )}
      {...props}
    >
      {Icon && <Icon size={20} aria-hidden className="shrink-0 bigtext:hidden" />}
      <span className="min-w-0">{children}</span>
    </button>
  );
}
