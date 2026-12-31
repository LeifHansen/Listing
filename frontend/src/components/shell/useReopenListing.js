/* The listing that was open when the page went away, open again.
 *
 * A phone takes the app's page away more often than a seller notices: iOS
 * reloads a web process it killed for memory (typically while the camera
 * was in front), Android restarts an activity the system destroyed, and a
 * seller on the web pulls to refresh. Each time the app used to come back on
 * Home with the listing they were halfway through closed, and they had to
 * find it again among the rest.
 *
 * lib/back remembers which listing was open on which screen, and whose it
 * was (in the history entry, and in the shells on the device). This puts it
 * back, once the account and its listings are known:
 *
 *   - only for the SAME account. The device and the browser outlive a
 *     sign-out; another seller's listing is never opened, not even briefly;
 *   - only while the seller is still on the screen it was open on and has
 *     opened nothing else — a tap made before the listings arrived wins;
 *   - silently skipped when the listing is no longer among theirs (deleted
 *     since), rather than greeting them with "Couldn't open listing".
 *
 * Opening it goes through the store, so it is exactly the listing as the
 * server has it now: anything typed and not yet sent is the save engine's to
 * bring back (its edit journal), not this. Where the store offers
 * restoreListing(id, { account }) it is used: that opens quietly (no
 * "Couldn't open listing" for one deleted from another device since), only
 * once the server has confirmed this same seller, and not over a listing
 * opened in the meantime. A store without it gets openListing(id).
 */
import { useEffect, useRef } from "react";
import { useApp, EDITOR_VIEWS } from "@/store";
import { noteOpenListing, takeListingOnArrival } from "@/lib/back";

export function useReopenListing() {
  const { view, session, user, listingsState, openListing, restoreListing } = useApp();
  const onEditorScreen = EDITOR_VIEWS.includes(view);
  const openId = onEditorScreen && session ? session.sessionId ?? null : null;
  const userId = user?.id ?? null;

  // Tell the history which listing is open on this screen, and whose. Only
  // the editor's screens speak: leaving one for Settings with the listing
  // still open behind it says nothing, so Back to it still names it.
  useEffect(() => {
    if (!onEditorScreen) return;
    noteOpenListing(view, openId != null && userId != null ? { id: openId, user: userId } : null);
  }, [onEditorScreen, view, openId, userId]);

  // undefined: not asked yet; null: nothing to reopen (or done with it).
  const wanted = useRef(undefined);
  useEffect(() => {
    if (wanted.current === undefined) {
      const listing = takeListingOnArrival();
      wanted.current = listing ? { ...listing, view } : null;
    }
    const want = wanted.current;
    if (!want || !user) return; // nothing to do, or the account is not known yet
    const done = () => { wanted.current = null; };
    if (String(user.id) !== String(want.user)) return done();
    if (session || view !== want.view) return done();
    const { loaded, authed, error, items, truncated } = listingsState;
    if (!loaded || !authed) return; // this account's listings are not in yet
    done();
    const known = (items || []).some((i) => String(i.id) === String(want.id));
    // Not on the page the server sent: gone, unless the page is only the
    // newest part of a bigger store (then the server is asked; if it is
    // gone after all, restoreListing says nothing and a plain openListing
    // says it could not open it).
    if (!known && (error || !truncated)) return;
    if (restoreListing) restoreListing(want.id, { account: want.user });
    else openListing(want.id);
  }, [view, session, user, listingsState, openListing, restoreListing]);
}
