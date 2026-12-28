/* Asking a seller to reconnect eBay once (PB-13).
 *
 * eBay is retiring the Trading API the app publishes, edits and ends
 * listings with. Its replacement needs permissions the app didn't ask for
 * when most sellers connected, and a refreshed token keeps the permissions
 * first granted, so each of them has to connect again once. The server says
 * who (`reconnect_needed` on /api/ebay/status, only once it is asking eBay
 * for the new permissions) and by when (`reconnect_by`, eBay's date).
 *
 * The banner on every screen can be put off for a week on this device; the
 * notice in Settings can't, so a seller who put it off still finds it.
 */
import { readAccountLocal, writeAccountLocal } from "@/lib/localPrefs";

/** How long "Not now" puts the banner off for. */
export const LATER_DAYS = 7;
const LATER_MS = LATER_DAYS * 24 * 60 * 60 * 1000;
// Under the seller's account (lib/localPrefs): one seller's "not now" is not
// another's on a shared phone, and it goes when they sign out.
const LATER_KEY = "ebay-reconnect-later";

/** Whether this seller's eBay connection should be reconnected. */
export function reconnectNeeded(ebay) {
  return !!(ebay?.connected && ebay?.reconnect_needed);
}

/** eBay's date in words: "June 30, 2027". The app sells on eBay's US site,
 *  so in US English; read as a calendar day, whatever the phone's zone. */
export function reconnectDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
  if (!m) return "";
  const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return day.toLocaleDateString("en-US", {
    month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
  });
}

/** Whether this seller put the banner off less than LATER_DAYS ago. */
export function putOff(userId, now = Date.now()) {
  const at = Number(readAccountLocal(userId, LATER_KEY));
  return Number.isFinite(at) && at > 0 && now - at < LATER_MS && at <= now;
}

/** "Not now": put the banner off for LATER_DAYS on this device. False when
 *  the device wouldn't keep it (private mode); it is then put off for this
 *  visit only. */
export function putOffNow(userId, now = Date.now()) {
  return writeAccountLocal(userId, LATER_KEY, String(now));
}
