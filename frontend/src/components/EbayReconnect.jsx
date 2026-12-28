/* "Reconnect eBay once": the banner on every screen, and the notice in
 * Settings (lib/ebayReconnect says who is asked and why).
 *
 * Both start the same connect flow as Connect eBay. What they must make
 * plain, in this order: what happens if the seller does nothing (their
 * listings stop publishing, editing and ending after eBay's date), that
 * reconnecting changes nothing on their listings, and which eBay account to
 * sign in to. eBay connects whichever account the browser is signed in to,
 * and a different one moves the store's listings out of reach (the
 * "linked to another account" notice).
 *
 * The banner sits in the page's flow under the app bar, like the offline
 * strip, so it covers nothing. "Not now" puts it off for a week on this
 * device. It isn't shown over an open listing: the editor is a full-screen
 * flow on a phone. The Settings notice has no "Not now".
 */
import { useId, useState } from "react";
import { Link2, RefreshCw } from "lucide-react";
import { startConnect } from "@/lib/api";
import { LATER_DAYS, putOff, putOffNow, reconnectDate, reconnectNeeded } from "@/lib/ebayReconnect";
import { useApp } from "@/store";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toaster";

function useReconnect() {
  const { toast } = useToast();
  return () => startConnect("/api/ebay/connect").catch((e) =>
    toast(`Couldn't open the eBay connect screen: ${e.message}`, { kind: "error" }));
}

function Words({ ebay, titleId }) {
  const by = reconnectDate(ebay.reconnect_by);
  // At least 12rem wide: beside the buttons on a wide screen, and above them
  // on a phone, where they wrap to a row of their own.
  return (
    <div className="min-w-[12rem] flex-1">
      <p id={titleId} className="text-14 font-semibold text-ink">
        Reconnect eBay to keep listing
      </p>
      <p className="mt-0.5 text-13 text-ink-secondary">
        eBay is retiring the connection Thryft Shop uses to publish, edit and
        end your listings. Reconnect once{by ? ` before ${by}` : ""} so they
        keep working. Nothing on your listings changes.
      </p>
      {ebay.username && (
        <p className="mt-0.5 text-13 text-ink-secondary">
          When eBay asks, sign in as <strong className="text-ink break-words">{ebay.username}</strong>.
        </p>
      )}
    </div>
  );
}

/** The banner under the app bar. */
export function EbayReconnectBanner() {
  const { user, ebay } = useApp();
  const reconnect = useReconnect();
  const titleId = useId();
  // Put off for this visit, for the account it was put off for: a device
  // that won't store "not now" still hides it until the next visit.
  const [laterFor, setLaterFor] = useState(null);
  const uid = user?.id;
  if (!uid || !reconnectNeeded(ebay)) return null;
  if (laterFor === uid || putOff(uid)) return null;

  const later = () => {
    putOffNow(uid);
    setLaterFor(uid);
  };

  return (
    <section
      aria-labelledby={titleId}
      data-banner="ebay-reconnect"
      className="mb-4 flex flex-wrap items-start gap-x-3 gap-y-2.5 rounded-card border border-warning/30 bg-warning-soft p-3 sm:p-4"
    >
      <RefreshCw aria-hidden className="mt-0.5 size-[1.2em] shrink-0 text-warning-ink" />
      <Words ebay={ebay} titleId={titleId} />
      {/* Wraps too: at a large text size the two buttons are wider than a
          phone side by side. */}
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={later}
          aria-label={`Not now — remind me in ${LATER_DAYS} days`}>
          Not now
        </Button>
        <Button size="sm" variant="primary" onClick={reconnect}>
          <Link2 aria-hidden /> Reconnect eBay
        </Button>
      </div>
    </section>
  );
}

/** The same ask in Settings' eBay section, with no "Not now". */
export function EbayReconnectNotice() {
  const { ebay } = useApp();
  const reconnect = useReconnect();
  const titleId = useId();
  if (!reconnectNeeded(ebay)) return null;
  return (
    <section
      aria-labelledby={titleId}
      data-notice="ebay-reconnect"
      className="flex gap-3 rounded-tile border border-warning/30 bg-warning-soft p-4"
    >
      <RefreshCw aria-hidden className="mt-0.5 size-[1.2em] shrink-0 text-warning-ink" />
      <div className="min-w-0 flex-1">
        <Words ebay={ebay} titleId={titleId} />
        <Button variant="primary" className="mt-2.5" onClick={reconnect}>
          <Link2 aria-hidden /> Reconnect eBay
        </Button>
      </div>
    </section>
  );
}
