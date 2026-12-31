/* Why a Shop Mode scan did not finish, in words for someone in a shop.
 *
 * lib/api turns every failure into a complete sentence, and those sentences
 * are right for the screens they were written for. They are wrong here. A
 * dropped upload used to reach the seller as "Scan error: The connection
 * dropped before we heard back, so we can't tell whether it went through.
 * Check before trying again, so you don't end up doing it twice." -- advice
 * for a publish, with nothing to check and no way to try again, because the
 * photo had already been thrown away. A server with no AI key set answered
 * "No vision backend is configured (set GOOGLE_API_KEY or
 * ANTHROPIC_API_KEY)", which is the operator's problem, written for the
 * operator, shown to a seller.
 *
 * So the scan reads the failure itself and picks its own sentence:
 *
 *   - What happened, in the seller's terms (no signal, too slow, not
 *     available right now, sign in, out of tokens, the photo could not be
 *     read), never a status code or a server's configuration.
 *   - That the photo is kept, wherever that is true: the scan keeps it until
 *     an answer lands (ShopMode), so "try again" never means "take it again".
 *   - Whether trying again is the fix at all. An unreadable photo needs a new
 *     photo; a busy server needs a minute; a missing sign-in needs a sign-in.
 *   - A timeout is not a "nothing found". The server may have identified the
 *     item and the answer is what got lost, so an identify that ended without
 *     an answer is CHECKED for on the server before it is run again
 *     (`checkFirst`): the scan is a charged AI call, and the seller should not
 *     pay twice for one photo.
 *
 * The request layer is being taught to label its failures (`err.kind`:
 * offline, unreachable, timeout, aborted, http); this reads that label first
 * and falls back to what lib/api throws today (an Error whose `cause` is the
 * fetch's AbortError or TypeError, or one with `status`). Pure: the caller
 * passes in what it knows about the network and the seller's consent. */

const PHOTO = { item: "photo", shelf: "video" };

function lostAnswer(err) {
  if (!err || err.status != null) return null;
  const kind = err.kind;
  if (kind === "timeout" || kind === "unreachable" || kind === "offline" || kind === "aborted") {
    return kind;
  }
  // lib/api keeps the fetch's own error as the cause. A bare TypeError with
  // no cause is a bug in the code, not the network, and is not read as one.
  const cause = err.cause?.name;
  if (cause === "AbortError" || cause === "TimeoutError"
      || err.name === "AbortError" || err.name === "TimeoutError") return "timeout";
  if (cause === "TypeError") return "unreachable";
  return null;
}

function codeOf(err) {
  if (!err) return "";
  const code = err.code || err.detail?.code || err.body?.code;
  return typeof code === "string" ? code : "";
}

/**
 * Classify a failed scan.
 *
 * `stage`         where it stopped: "upload" | "identify" | "frames" | "shelf"
 * `what`          "item" or "shelf" (says "photo" or "video")
 * `connectivity`  lib/connectivity's answer when it failed
 * `consented`     whether the seller has said yes to photo analysis
 * `stopped`       the seller pressed Stop
 *
 * Returns { kind, title, message, retry, action, checkFirst, art }.
 */
export function describeScanFailure(err, { stage = "identify", what = "item",
                                           connectivity = "online", consented = true,
                                           stopped = false } = {}) {
  const thing = PHOTO[what] || "photo";
  const status = err?.status ?? null;
  const code = codeOf(err);
  const lost = lostAnswer(err);
  const afterUpload = stage === "identify";
  const kept = `Your ${thing} is kept here.`;

  const out = (kind, title, message, extra = {}) => ({
    kind, title, message, retry: true, action: null,
    // The photo went up and identify was asked: if the answer is what got
    // lost, the server may have the result already.
    checkFirst: afterUpload && status == null && err != null
      && !["consent", "signin"].includes(kind),
    art: null,
    ...extra,
  });

  if (stopped) {
    return out("stopped", "Scan stopped",
      `${kept} Try again whenever you're ready.`);
  }
  if (connectivity === "offline" || lost === "offline") {
    return out("offline", "You're offline",
      afterUpload
        ? `${kept} The connection went before the answer came back. Try again when you have signal.`
        : `${kept} It hasn't been sent. Try again when you have signal.`,
      { art: "offline" });
  }
  if (status === 401 || code === "login_required") {
    return out("signin", `Sign in to scan`,
      `Scans are saved to your account. ${kept} Sign in and it goes straight on.`,
      { action: "signin" });
  }
  if (status === 428 || code === "ai_consent_required" || code === "ai_consent_declined"
      || (!consented && status == null && !lost)) {
    return out("consent", "Photos aren't analyzed without your OK",
      `Shop Mode needs your OK before it sends a ${thing} to be identified. ${kept} Try again to see the question.`);
  }
  if (status === 402) {
    // Two different 402s: the seller's own token balance (lib/api has already
    // asked the shell to open the token dialog, and the sentence is written
    // for the seller), and the server's AI account running dry, which is not
    // the seller's to fix.
    if (/token/i.test(String(err?.message || ""))) {
      return out("tokens", "You're out of AI tokens", String(err.message));
    }
    return out("unavailable", "Scanning isn't available right now",
      `It isn't something you can fix from your phone. ${kept} Try again later.`);
  }
  if (status === 429 || code === "ai_rate_limited") {
    return out("busy", "Too many scans at once",
      `Give it a minute, then try again. ${kept}`);
  }
  if (status === 413 || (status === 400 && /too large/i.test(String(err?.message || "")))) {
    return out("toolarge", `That ${thing} is too large to send`,
      what === "shelf" ? "Try a shorter clip." : "Try another photo, or a screenshot of this one.",
      { retry: false });
  }
  const unreadable = status === 415 || status === 422
    || (stage === "identify" && status === 404)
    || ((stage === "shelf" || stage === "frames") && status === 400
        && !/configured|api[_ ]?key/i.test(String(err?.message || "")));
  if (unreadable) {
    return out("unreadable", `We couldn't read that ${thing}`,
      what === "shelf"
        ? "Try filming again: a slow pan, in good light."
        : "Try another photo: the item on its own, in good light.",
      { retry: false });
  }
  if (status === 400 || status === 503 || code === "ai_paused") {
    // A 400 from the scan routes is the server's configuration (no AI key,
    // credentials refused) and a 503 is the AI being paused or unreachable
    // from the server: neither is the seller's to fix, and neither message
    // is written for them.
    return out("unavailable", "Scanning isn't available right now",
      `It isn't something you can fix from your phone. ${kept} Try again later.`);
  }
  if (status != null && status >= 500) {
    return out("server", "Something went wrong on our side",
      `${kept} Try again in a moment.`, { art: "connection-error" });
  }
  if (lost === "timeout" || lost === "aborted") {
    return out("timeout", "That took too long",
      afterUpload
        ? `This isn't a “nothing found”: we stopped waiting before the answer came. ${kept} Trying again checks for the answer first.`
        : `This isn't a “nothing found”: we stopped waiting before it was sent. ${kept} Try again when the signal is better.`,
      { art: "connection-error" });
  }
  if (lost === "unreachable" || connectivity === "unreachable") {
    return out("unreachable", "The connection dropped",
      afterUpload
        ? `Your ${thing} got through, but the answer didn't make it back. ${kept} Trying again checks for it first, so it isn't scanned twice.`
        : `${kept} Try again when the signal is better.`,
      { art: "connection-error" });
  }
  if (stage === "frames") {
    return out("unreadable", "We couldn't read that video",
      "Try a shorter clip, filmed with the phone's own camera.", { retry: false });
  }
  return out("unknown", "The scan didn't finish", `${kept} Try again.`,
    { art: "connection-error" });
}

/**
 * Why saving a scanned find (to Finds, or to start a listing) did not land.
 * /api/inventory/add is safe to repeat: it promotes the scan's own record,
 * so a second try cannot add the item twice, and the sentences say so.
 *
 * Returns { kind, message, action }.
 */
export function describeSaveFailure(err, { connectivity = "online" } = {}) {
  const status = err?.status ?? null;
  const lost = lostAnswer(err);
  if (connectivity === "offline" || lost === "offline") {
    return { kind: "offline", action: null,
             message: "You're offline, so it hasn't been saved. Try again when you have signal." };
  }
  if (status === 401 || codeOf(err) === "login_required") {
    return { kind: "signin", action: "signin", message: "Sign in to save it to your account." };
  }
  if (status === 404) {
    return { kind: "gone", action: null,
             message: "This scan is no longer on the server. Scan the item again to save it." };
  }
  if (status == null && lost) {
    return { kind: "unknown", action: null,
             message: "We couldn't confirm it was saved. Trying again is safe: it won't be added twice." };
  }
  // The server's own sentence: this route writes them for the seller
  // ("Couldn't save that to your inventory just now. Try again in a
  // moment."), and lib/api has already made it a complete one.
  return { kind: "refused", action: null,
           message: String(err?.message || "That didn't save. Try again.") };
}
