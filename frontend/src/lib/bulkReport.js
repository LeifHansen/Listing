/* What a bulk run says about the listings it left alone.
 *
 * "• Nike hoodie: Nobody is watching that listing yet." — one line per
 * listing a run skipped or could not finish, in the server's own words. A
 * count on its own ("1 skipped") is a button that did something and will not
 * say what: the seller pressed it, read "1 skipped", and had no way to find
 * out what was wrong. Three at most, and the rest counted, which is what a
 * toast has room for. Shared by every screen that reports a bulk job — the
 * dashboard's suggestion groups and the Manage tab's ticked actions. */
export const reasonLines = (rows) => {
  const lines = rows.slice(0, 3).map(
    (r) => `• ${r.title || "A listing"}: ${r.message}`);
  const more = rows.length - lines.length;
  if (more > 0) lines.push(`• …and ${more} more`);
  return lines;
};

/* How a finished run went, from its report {changed, skipped, failed,
 * results}: the one place that decides whether a run may be called done.
 *
 *   "complete"  every listing it was asked about changed, none failed and
 *               none was left alone -- the only outcome that may celebrate;
 *   "partial"   some changed, and some failed or were left alone;
 *   "failed"    none changed, and some failed;
 *   "nothing"   none changed and none failed (all left alone, or nothing
 *               was asked).
 *
 * `failedIds` are the listings worth another try: the failed ones. A
 * skipped one is the server saying there is nothing to do there ("Nobody is
 * watching that listing yet"), and trying again would say the same. */
export function runOutcome(res = {}) {
  const changed = res.changed || 0;
  const failed = res.failed || 0;
  const skipped = res.skipped || 0;
  const failedIds = (res.results?.failed || [])
    .map((r) => r.listing_id).filter((id) => id != null);
  let kind = "nothing";
  if (changed && !failed && !skipped) kind = "complete";
  else if (changed) kind = "partial";
  else if (failed) kind = "failed";
  return { kind, changed, failed, skipped, total: changed + failed + skipped, failedIds };
}
