import { Card } from "@/components/ui/Card";
import { cn } from "@/lib/utils";

/**
 * One group of the Account screen: its title, then a card of rows. On a
 * desktop the title sits to the left of the card, as Settings always had it;
 * on a phone the title is a heading over the card, and the card is a list.
 *
 * The id is what the desktop jump nav scrolls to (`settings-<id>`).
 */
export function SettingsSection({ id, title, description, children, className, cardClassName }) {
  return (
    <section
      id={`settings-${id}`}
      aria-labelledby={`settings-${id}-title`}
      className={cn(
        "desk:scroll-mt-16 grid gap-2.5 md:grid-cols-[minmax(0,180px)_1fr] md:gap-8",
        className,
      )}
    >
      <div className="min-w-0 md:pt-1">
        <h2 id={`settings-${id}-title`} className="text-17 font-bold leading-tight text-ink">
          {title}
        </h2>
        {description && (
          <p className="text-sm text-ink-secondary mt-1 text-balance">{description}</p>
        )}
      </div>
      <Card className={cn("min-w-0", cardClassName)}>{children}</Card>
    </section>
  );
}

/** The card padding for a group whose card is a list of rows. */
export const ROWS_CARD = "px-4 py-1 sm:px-6";
