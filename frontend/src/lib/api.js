/* The request layer: every call the app makes to its server goes through here.
 *
 * WHAT A FAILURE SAYS. Every request that fails — in api(), postJson(),
 * patchJson(), uploadForm() and pollJob()'s status reads — throws an error
 * with a sentence for the seller as its `message` and, beside it, what the
 * code needs to decide what to do next:
 *
 *   err.kind            "offline"      the device has no network
 *                       "unreachable"  the device has one, but no answer came
 *                       "timeout"      our own deadline ended the wait
 *                       "aborted"      the caller's signal (name AbortError)
 *                       "http"         the server answered with an error;
 *                                      err.status is its status, and the
 *                                      server's own sentence is the message
 *   err.unknownOutcome  true when a WRITE may have gone through although no
 *                       answer came (lost, timed out, cancelled after it was
 *                       sent, cut off by a suspension). Check before trying
 *                       again. Only ever set, never false.
 *   err.sent            false when the request cannot have reached the server
 *                       whole (refused offline before it left, cancelled
 *                       first, an upload whose body did not finish). It can be
 *                       sent again exactly as it was.
 *   err.interrupted     true when the app was off screen while it was in
 *                       flight: the OS suspending the app, not the server.
 *   err.retryAfterMs    the server's Retry-After, when it sent one.
 *   err.bytesSent       uploadForm only: how much of the body had left.
 *   err.stalled         pollJob only: it stopped waiting on a job that stopped
 *                       moving (kind "timeout", unknownOutcome).
 *
 * Older callers that read only `message` and `status` see what they always
 * did; nothing here removes a field. Two failures are not requests and carry
 * no kind: a job that failed on the server (pollJob throws the job's own
 * error) and a seller who said no to the AI-consent question. One request
 * failure has none either: an answer with a success status whose body is not
 * JSON (a hotel wifi's sign-in page, say) is thrown as the parser's own
 * SyntaxError, as api.timeout.test pins — and it has already counted as an
 * answer for lib/connectivity.
 *
 * WHAT THE APP HEARS. This layer is what feeds lib/connectivity: any answer
 * at all, an error status included, reports the server reachable; a request
 * that ended with no answer reports it unreachable — except one the app
 * cancelled, one made while the device has no network, and one the OS cut
 * off by suspending the app. A request is refused before it leaves while the
 * device says it has no network.
 *
 * NOTHING IS SENT TWICE BY ITSELF. api(path, { retry }) asks a READ again
 * (GET/HEAD/OPTIONS) after no answer, a suspension or a 429/502/503/504,
 * with doubling backoff and jitter, never past a half-minute Retry-After:
 * `retry: true` is two more tries, a number is that many (at most five). A
 * write is never repeated whatever the caller passes, and neither is a
 * timeout, which has already made the seller wait the whole deadline.
 *
 * api(path, opts)          fetch options, plus timeoutMs (default 90 s, 0 for
 *                          none), signal, retry, and as: "response" for the
 *                          raw Response
 * postJson / patchJson     JSON bodies, same options
 * uploadForm(path, body, { onProgress, signal, method = "POST",
 *                          idleTimeoutMs = 60 s, answerTimeoutMs = 180 s })
 *                          A FormData body with byte progress. onProgress
 *                          gets { loaded, total, fraction, sent } as bytes
 *                          leave; `sent` turns true once the whole body is
 *                          out and the server is working on it. No wall-clock
 *                          deadline: it ends when nothing has moved for
 *                          idleTimeoutMs, or when the answer takes longer than
 *                          answerTimeoutMs after the last byte. Same consent
 *                          gate, bearer token and error mapping as api().
 * pollJob(jobId, { intervalMs, timeoutMs, onUpdate, stopWhen, signal,
 *                  stalledMessage })
 *                          Waits on a server job. Does not ask while the app
 *                          is off screen or offline, asks at once on the way
 *                          back, and does not count that time against the
 *                          job. STALLED_MESSAGE is its default sentence;
 *                          IDENTIFY_STALLED_MESSAGE is the identify flows'.
 * downscaleAllForUpload(files, { onProgress, signal, limit })
 *                          Prepares a pile for upload. onProgress gets
 *                          { done, total } at the start and after each photo;
 *                          a number in place of the options is `limit`, as it
 *                          always was. As many photos at once as the device's
 *                          memory and cores allow (decodeBudget), costed from
 *                          each photo's header (headerPixels).
 * startConnect(path)       a marketplace OAuth connect (native: ticket and
 *                          shell=ios|android, see connectUrl)
 */
import {
  ensureAiConsent, grantAiConsent, hasAiConsent, setConsentServer,
} from "@/lib/aiConsent";
import {
  API_BASE, apiUrl, forgetToken, isNative, nativePlatform, storedToken,
  tokenPurchasesAllowed, tokenReady,
} from "@/lib/platform";
import { noteRequestId } from "@/lib/clientErrors";
import {
  connectivity, onConnectivityChange, reportReachable, reportUnreachable,
} from "@/lib/connectivity";
import { backgroundCount, isBackground, onForeground } from "@/lib/appLifecycle";
import { sendWithProgress } from "@/lib/upload";
import {
  decodeAppliesOrientation, drawOriented, fileHead, isJpeg, jpegOrientation,
  orientedSize,
} from "@/lib/photoOrientation";

// Kick off an OAuth connect flow (eBay/Etsy/Depop). On the web it's a plain
// same-origin navigation, exactly as before. In the native shell the
// navigation is cross-origin and carries neither the Bearer header nor a
// cookie, so it first mints a 60-second single-purpose ticket and rides that;
// native=1 tells the callback to steer the webview back into the app.
//
// shell= says WHICH app. The two shells serve their pages from different
// origins (iOS capacitor://localhost, Android https://localhost), and a
// server that sends every native flow back to one configured origin leaves
// one of the two platforms on "heading back to the app…" with a button that
// does nothing. A server that reads this must map it to an origin from a
// fixed list and never echo it, or it becomes a redirect target. One that
// tells the shells apart another way (the webview's user agent, say) is
// unaffected: to it this is one more parameter it does not read.
export async function startConnect(path) {
  if (!API_BASE) {
    window.location.href = path;
    return;
  }
  const { ticket } = await postJson("/api/auth/connect-ticket", {});
  window.location.href = connectUrl(path, ticket);
}

// Where a native connect flow starts: the server's address for `path`, with
// the ticket and the shell it came from.
export function connectUrl(path, ticket) {
  return apiUrl(`${path}?ticket=${encodeURIComponent(ticket)}&native=1`
    + `&shell=${encodeURIComponent(nativePlatform())}`);
}

// Paths that transmit the user's photos onward to the AI provider. Apple's
// guideline 5.1.2(i) (and plain courtesy) requires explicit consent before
// the FIRST such transmission, so these calls gate on ensureAiConsent().
// One choke point here beats a check in every upload flow — but only for the
// routes it names, so a new one has to be added here. Not every photo the AI
// reads arrived through an upload on this device: "Finish all" (and the
// capped enrich before it) reads each listing's own photos -- an imported
// eBay listing's included, which the server fetches from eBay -- and a split
// rewrites both drafts from theirs, a draft that may have been made on
// another phone. (The specifics fill and the guidance step's bulk/notes
// routes only ever follow an identify or upload in this tab, which asked.)
//
// "Add photos" (upload-more) is not on the list: its photo pass never shows
// a photo to any model (the server's job runs outside every drafting
// context), so asking first was a question about nothing -- and on a draft
// written without the AI, a question the seller had already answered no to.
const AI_PHOTO_RE = new RegExp("^/api/(upload(?![\\w-])|bulk/upload|shelf-scan"
  + "|identify|listings/(finish-all|enrich|[^/]+/split))");

// The server's words for "no AI on this upload" (services/ai_guard
// _MANUAL_WORDS) and for a yes (main._truthy). A plain /api/upload marked
// ai=off is the manual path: never refused for AI, never shown to a model.
const MANUAL_WORDS = new Set(["off", "false", "0", "no", "manual", "none"]);
const YES_WORDS = new Set(["1", "true", "yes", "on"]);

function formWord(body, name) {
  return String(body.get(name) ?? "").trim().toLowerCase();
}

// Whether this request would send the seller's photos to an AI service.
// The manual upload is the one exception on a listed route: asking a seller
// who chose to write the listing themselves would make "no" a dead end.
function sendsPhotosToAi(path, body) {
  if (!AI_PHOTO_RE.test(path)) return false;
  const form = typeof FormData !== "undefined" && body instanceof FormData;
  const manual = form && /^\/api\/upload(\?|$)/.test(path)
    && MANUAL_WORDS.has(formWord(body, "ai"))
    && !YES_WORDS.has(formWord(body, "pipeline"));
  return !manual;
}

// Endpoints that CHECK A PASSWORD. Their 401 means "wrong password", not
// "your session is gone", and the two must not be confused: signing the
// seller out on a mistyped password would close the dialog they are in the
// middle of, which is exactly what the delete-account journey caught when
// this list held only the two auth routes.
//
// A password check is the only 401 in the app that is not about the session,
// so the list is the set of routes that take one — sign-in, sign-up, and the
// re-authentication that guards account deletion.
const PASSWORD_CHECK_RE =
  /^\/api\/(auth\/(login|signup|password\/change)|account\/delete)/;

// The one route that answers "nobody is signed in" with a 200: an expired,
// garbled or revoked token reads as `{ user: null }` there, not as a 401.
const SESSION_CHECK_RE = /^\/api\/auth\/me(?:[?#]|$)/;

// The answer itself lives in lib/aiConsent, so the "a browser that cannot
// remember a yes has not given one" rule can be tested without standing up
// this module's fetch, timeout and token machinery. Re-exported because
// callers already import it from here.
export { grantAiConsent, hasAiConsent };

// How long any one request may take before the client stops waiting. Photo
// work on a shared machine is the slow case: an inference queued behind a
// bulk batch, plus the upload itself. Callers with longer work (uploads,
// bulk) pass their own opts.timeoutMs, and 0 disables it.
const DEFAULT_TIMEOUT_MS = 90000;
// Uploads move real bytes: a bulk batch over a phone connection takes
// minutes and is not stuck.
export const UPLOAD_TIMEOUT_MS = 300000;
// Calls that wait on background removal (the photo studio's Remove BG). One
// Photoroom cutout answers in a few seconds, but the server retries a rate
// limit or a network blip with backoff (BG_API_TRIES attempts of up to
// BG_API_TIMEOUT each), and the client has to outlast those retries: giving
// up first tells the seller it failed while the server is still finishing,
// and the photo they then save is the untouched original.
export const MODEL_TIMEOUT_MS = 150000;

// Methods that are safe to repeat. A timeout on one of these tells the seller
// nothing was lost, because repeating it cannot do the work twice. Anything
// else may already have changed something on a marketplace.
//
// A missing method is a GET (fetch's own default), which is why the default
// is the safe side rather than the cautious one.
const REPEATABLE = new Set(["GET", "HEAD", "OPTIONS"]);

export function isRepeatable(method) {
  return REPEATABLE.has(String(method || "GET").toUpperCase());
}

// How long a publish may take before the client stops waiting.
//
// Publishing waits on eBay, not on us, and the server's own budget for one
// says how long that is: the Trading create is capped at 45s (and eBay
// ingests every photo in the listing inside that call), with the calls
// around it — token refresh, business policies, the ship-from lookup, the
// inventory-location ensure, promotion — capped at 30s each. A publish that
// is genuinely still working can therefore run into the minutes.
//
// The 90s default cut those off, and cutting one off does not stop it: the
// server finished into a closed socket, the listing went live, and the
// seller was told it had failed. On a bulk run that is the seven-item batch
// this constant was written for, where the two slowest items came back as
// failures and were the two most likely to be live. 45 + 5x30, rounded up.
export const PUBLISH_TIMEOUT_MS = 240000;

// The out-of-tokens sentence without its "— or buy a token pack…" clause.
export function withoutPurchasePrompt(detail) {
  return String(detail).replace(/\s*[—-]+\s*or buy\b[^.]*\./i, ".");
}

// --- what a failed request is -------------------------------------------------
// Every request failure carries a `kind` (see the top of this file) beside
// the sentence, because the sentence is for the seller and the kind is for
// the code that has to decide what to do: an offline write that was never
// sent can be sent again as it is; a write whose answer was lost must not be.
function requestError(message, {
  kind, status, unknownOutcome, sent, interrupted, name, cause,
} = {}) {
  const err = new Error(message, cause ? { cause } : undefined);
  if (name) err.name = name;
  err.kind = kind;
  if (status != null) err.status = status;
  // Only ever set, never set to false: callers (and publishTimeout.test)
  // read a refusal as "no flag at all".
  if (unknownOutcome) err.unknownOutcome = true;
  if (sent === false) err.sent = false;
  if (interrupted) err.interrupted = true;
  return err;
}

// The sentences, in one place, worded by method. A read can always be asked
// again; a write that may have landed must be checked first — "try again"
// said to someone whose publish or label purchase may already have gone
// through is how they pay twice.
const SAY = {
  offlineRead: "You're offline. Connect to the internet and try again.",
  offlineUnsent: "You're offline, so that wasn't sent. Connect to the internet "
    + "and try again.",
  offlineLostWrite: "Your connection dropped before we heard back, so we can't "
    + "tell whether it went through. Check before trying again, so you don't "
    + "end up doing it twice.",
  unreachableRead: "We couldn't reach Thryft Shop. Your connection may be "
    + "weak, or the server may be restarting — try again in a moment.",
  lostWrite: "The connection dropped before we heard back, so we can't tell "
    + "whether it went through. Check before trying again, so you don't end "
    + "up doing it twice.",
  timeoutRead: (s) => `That took longer than ${s}s and was given up on. `
    + "Nothing was lost — try again.",
  timeoutWrite: (s) => `That took longer than ${s}s, so we stopped waiting — `
    + "but it may still have gone through. Check before trying again, so you "
    + "don't end up doing it twice.",
  interruptedRead: "Thryft Shop was in the background, so that didn't finish. "
    + "Try again.",
  interruptedWrite: "Thryft Shop went to the background before we heard back, "
    + "so we can't tell whether it went through. Check before trying again, so "
    + "you don't end up doing it twice.",
  cancelled: "Cancelled.",
  cancelledWrite: "Cancelled before we heard back, so it may still have gone "
    + "through. Check before trying again.",
  // An upload whose body did not finish leaving: the server reads a whole
  // form before it acts on any of it, so these can say "it wasn't sent".
  uploadStalled: (s) => `The upload stalled — nothing moved for ${s}s — so we `
    + "stopped it. It wasn't sent; try again.",
  uploadDropped: "The connection dropped before the upload finished, so it "
    + "wasn't sent. Try again.",
  uploadOffline: "You went offline before the upload finished, so it wasn't "
    + "sent. Connect to the internet and try again.",
  uploadInterrupted: "Thryft Shop went to the background before the upload "
    + "finished, so it wasn't sent. Try again.",
};

// Refused before anything is sent when the device says it has no network —
// the one case where "it wasn't sent" is known rather than hoped, and a write
// can be offered again exactly as it was.
function offlineRefusal(method) {
  return requestError(isRepeatable(method) ? SAY.offlineRead : SAY.offlineUnsent,
                      { kind: "offline", sent: false });
}

function cancelled(method, { sent = true, cause } = {}) {
  const write = !isRepeatable(method);
  return requestError(write && sent ? SAY.cancelledWrite : SAY.cancelled, {
    kind: "aborted", name: "AbortError", unknownOutcome: write && sent,
    sent, cause,
  });
}

// A request that ended without an answer: before its headers came, or part
// way through its body. `why` is "timeout" when our own deadline ended it;
// anything else is the connection.
//
// What a timeout MEANS depends on the method, and saying the wrong thing is
// worse than saying nothing. Giving up on a request is not the same as the
// server giving up on it: a publish, a promotion, a policy creation or a
// delete may already have reached eBay and succeeded — the response is what
// got lost, not the work. So a write is flagged unknownOutcome, and the
// browser cannot tell a request that never left from one whose reply was
// lost either, so a dropped connection is treated the same way.
//
// It is also what lib/connectivity hears: no answer means the server could
// not be reached — unless the device has no network (that is already known),
// or the app was off screen, when the likeliest cause is the OS suspending
// it, and saying "can't reach the server" on the way back would be false.
function lostAnswer(cause, { method, timeoutMs, why, interrupted }) {
  const write = !isRepeatable(method);
  const offline = connectivity() === "offline";
  if (!interrupted && !offline) reportUnreachable();
  const flags = { unknownOutcome: write, interrupted, cause };
  if (interrupted) {
    return requestError(write ? SAY.interruptedWrite : SAY.interruptedRead, {
      ...flags, kind: why === "timeout" ? "timeout" : offline ? "offline" : "unreachable",
    });
  }
  if (why === "timeout") {
    const seconds = Math.round(timeoutMs / 1000);
    return requestError(
      write ? SAY.timeoutWrite(seconds) : SAY.timeoutRead(seconds),
      { ...flags, kind: "timeout" });
  }
  if (offline) {
    return requestError(write ? SAY.offlineLostWrite : SAY.offlineRead,
                        { ...flags, kind: "offline" });
  }
  return requestError(write ? SAY.lostWrite : SAY.unreachableRead,
                      { ...flags, kind: "unreachable" });
}

// The session token for this request, unless the caller brought its own
// Authorization. Returns the token it put on, so the answer can be read
// against it (see forgetToken).
function withBearer(opts) {
  const token = storedToken();
  if (!token || (opts.headers && opts.headers.Authorization)) {
    return { opts, sentToken: null };
  }
  return {
    opts: { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } },
    sentToken: token,
  };
}

// An answer arrived (fetch resolved, or an upload's XHR loaded): everything
// that follows is the same whichever transport carried it. `res` is a fetch
// Response or anything with its shape.
async function readAnswer(res, { path, opts, method, sentToken, lost }) {
  // Any answer at all, an error status included: the server is there.
  reportReachable();
  // The reference this request was served under. Kept so that a crash a
  // moment later can name the request that preceded it, which is the only
  // way a client-side stack joins to anything on the server.
  try { noteRequestId(res.headers.get("x-request-id")); } catch (e) {}
  if (!res.ok) {
    // `served` stays false when the body carried no `detail` of its own — a
    // proxy's HTML error page, a gateway timeout — and that is the only case
    // where the status code goes in the message, because there it is the
    // only information available.
    let detail = res.statusText;
    let served = false;
    let answer = null;
    try {
      answer = await res.json();
      const sent = answer?.detail;
      if (sent) { detail = sent; served = true; }
    } catch (e) { /* non-JSON error body */ }
    // Out of AI tokens (402 mentioning tokens — distinct from the unrelated
    // 402 the server maps Anthropic-credit exhaustion to): let the app shell
    // open the buy-tokens dialog on top of whatever toast the caller shows.
    if (res.status === 402 && /token/i.test(String(detail))) {
      // A build that may not sell tokens must not tell the seller to buy
      // them either (see tokenPurchasesAllowed): keep when the free ones
      // come back, drop the invitation (services/tokens.insufficient_message).
      if (!tokenPurchasesAllowed()) detail = withoutPurchasePrompt(detail);
      try { window.dispatchEvent(new CustomEvent("tokens:needed", { detail })); } catch (e) {}
    }
    // The session is gone: expired, or cancelled from another device by the
    // "Sign out everywhere" this branch added. Nothing in the client used to
    // read this, so the cached account stayed on screen above a store that
    // would not load, with no prompt to sign in and nothing saying why. The
    // revocation worked; the app never noticed.
    //
    // An event rather than a store import, for the reason the 402 above uses
    // one: this is the choke point every request goes through and it must not
    // depend on React. The caller's own error path still runs -- this only
    // adds the one conclusion no single caller is in a position to draw.
    //
    // Password checks are exempt: their 401 is a mistyped password, which the
    // form itself says better, and signing someone out over one would close
    // the dialog they are in the middle of. See PASSWORD_CHECK_RE.
    if (res.status === 401 && !PASSWORD_CHECK_RE.test(path)) {
      // And the token that was refused is forgotten here, whoever is
      // listening: the store's handler only clears a session it knows about,
      // so a token that died before the app learned whose it was stayed in
      // the Keychain and went out with every request after it.
      if (sentToken) forgetToken(sentToken);
      try { window.dispatchEvent(new CustomEvent("auth:expired", { detail })); } catch (e) {}
    }
    // The sentence the server wrote IS the message. Prefixing the status was
    // right when `detail` was a raw exception string and the number was the
    // only thing in it worth reading; P2-07 turned those into sentences
    // written for the seller, and this went on dressing each one up. On the
    // most ordinary failure there is, it produced: "We couldn’t load your
    // listings ((503) We couldn’t load your listings just now.). This doesn’t
    // mean you don’t have any" — the same sentence twice, wrapped around a
    // number nobody can act on. The status stays on `err.status`, which is
    // where the code that branches on it already looks.
    const err = requestError(served ? detail : `(${res.status}) ${detail}`,
                             { kind: "http", status: res.status });
    // What the server's refusal is, for code that branches on it (the AI
    // gate's login_required / ai_paused / ai_consent_required /
    // ai_rate_limited), and the AI disclosure a consent refusal carries.
    if (answer && typeof answer.code === "string") err.code = answer.code;
    if (answer?.consent && typeof answer.consent === "object") err.consent = answer.consent;
    const wait = retryAfterMs(res);
    if (wait != null) err.retryAfterMs = wait;
    throw err;
  }
  // `as: "response"` hands back the Response itself, for a caller that wants
  // the BYTES and the headers rather than a parsed object — the CSV export is
  // the only one today. Everything above it is the same either way (the
  // deadline, the bearer token, the 401 and 402 handling, the request id the
  // next crash is joined by), and a second copy of this wrapper that differed
  // only in its last line is how those stop being the same.
  if (opts.as === "response") return res;
  let body;
  try {
    body = await res.json();
  } catch (e) {
    // The deadline, or the connection dropping, part way through the body.
    // Anything else (a body that is not JSON) is thrown as it is.
    if (e?.name === "AbortError" || e?.name === "TypeError") throw lost(e);
    throw e;
  }
  // A cold start with an expired token: /api/auth/me says nobody, the app
  // shows the signed-out screens, and the dead token used to stay behind to
  // be sent again on every launch.
  if (sentToken && body && body.user === null && SESSION_CHECK_RE.test(path)) {
    forgetToken(sentToken);
  }
  return body;
}

// Retry-After, in milliseconds, when the server sent one (seconds or an HTTP
// date); null otherwise.
function retryAfterMs(res) {
  let raw;
  try { raw = res.headers.get("retry-after"); } catch (e) { return null; }
  if (raw == null || raw === "") return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

// One request on the wire, with its deadline. A fresh controller every time,
// so whose abort it was — the deadline's or the caller's — is always known:
// a caller's signal used to be folded into the deadline and every cancel
// came back worded as "that took longer than 90s".
async function sendOnce(path, opts, { method, sentToken }) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ctl = new AbortController();
  let why = null;
  const timer = timeoutMs > 0
    ? setTimeout(() => { why = why || "timeout"; ctl.abort(); }, timeoutMs)
    : null;
  const onCallerAbort = () => { why = why || "aborted"; ctl.abort(); };
  opts.signal?.addEventListener?.("abort", onCallerAbort, { once: true });
  const departuresAtStart = backgroundCount();
  const awayAtStart = isBackground();
  const done = () => {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener?.("abort", onCallerAbort);
  };
  const lost = (e) => {
    if (why === "aborted") return cancelled(method, { cause: e });
    return lostAnswer(e, {
      method, timeoutMs, why,
      interrupted: awayAtStart || isBackground()
        || backgroundCount() !== departuresAtStart,
    });
  };
  try {
    let res;
    try {
      res = await fetch(apiUrl(path), { ...opts, signal: ctl.signal });
    } catch (e) {
      throw lost(e);
    }
    // The deadline runs until the body is read, not just the headers: fetch
    // resolves once the headers are in, and a body that stalls after them (a
    // few MB of listings on a phone between networks) would otherwise be read
    // with no deadline at all -- the stuck spinner the deadline exists to
    // prevent.
    return await readAnswer(res, { path, opts, method, sentToken, lost });
  } finally {
    done();
  }
}

// How many more times a read may be asked (opts.retry), and whether this
// failure is one worth asking again about: no answer from a device that has
// a network, a suspension that cut the request off, or the server saying it
// is briefly unable. Never a write, whatever the caller passes — a write
// that may have landed is the seller's to check, not ours to repeat — and
// never a timeout, which has already made the seller wait the whole deadline.
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_MAX = 5;
const RETRY_WAIT_CAP_MS = 30000;

function retriesFor(method, retry) {
  if (!retry || !isRepeatable(method)) return 0;
  if (retry === true) return 2;
  return Math.max(0, Math.min(RETRY_MAX, Math.floor(Number(retry)) || 0));
}

function worthAskingAgain(e) {
  if (e?.kind === "aborted" || e?.kind === "offline") return false;
  if (e?.interrupted) return true;
  if (e?.kind === "unreachable") return true;
  return e?.kind === "http" && RETRY_STATUSES.has(e.status);
}

// Exponential, with full-width jitter so a server that comes back after a
// restart is not met by every phone at the same instant: 0.5x to 1.5x of
// 500 ms, 1 s, 2 s, ... capped at 8 s, or the server's own Retry-After when
// that is longer.
export function retryDelayMs(attempt, err, random = Math.random) {
  const base = Math.min(8000, 500 * 2 ** Math.max(0, attempt - 1));
  const jittered = base / 2 + random() * base;
  return err?.retryAfterMs != null ? Math.max(err.retryAfterMs, jittered) : jittered;
}

function pause(ms, signal, method) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelled(method, { sent: false })); return; }
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelled(method, { sent: false }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

// The server refused an AI request because this account has not agreed to
// the current list of AI providers (services/ai_guard, 428). Refused before
// any work, so asking the seller and sending the same request again is safe.
function consentRefusal(e) {
  return e?.status === 428 && e.code === "ai_consent_required";
}

// Ask, then send it once more. A decline rejects with lib/aiConsent's own
// error; a second refusal is thrown as it is (never a loop of questions).
async function askingOnRefusal(send) {
  try {
    return await send();
  } catch (e) {
    if (!consentRefusal(e)) throw e;
    await ensureAiConsent({ refused: true, disclosure: e.consent || null });
    return send();
  }
}

export function api(path, opts = {}) {
  return askingOnRefusal(() => apiOnce(path, opts));
}

async function apiOnce(path, opts = {}) {
  const method = String(opts.method || "GET").toUpperCase();
  // Asked first so nothing — not the consent question, not the token read —
  // stands between a cancelled or offline request and saying so.
  if (opts.signal?.aborted) throw cancelled(method, { sent: false });
  if (connectivity() === "offline") throw offlineRefusal(method);
  if (sendsPhotosToAi(path, opts.body)) await ensureAiConsent();
  // Native shell: same-origin cookies never travel, so authenticate with the
  // stored bearer token instead (no-op on the web build). tokenReady settles
  // once — reading the Keychain is asynchronous, and without waiting for it
  // the first call after a cold start would go out unauthenticated.
  await tokenReady();
  const bearer = withBearer(opts);
  const sendOpts = bearer.opts;
  const extra = retriesFor(method, opts.retry);
  for (let attempt = 1; ; attempt += 1) {
    // Again, right before sending: the consent question can sit on screen
    // for as long as the seller likes, and the network can go meanwhile.
    if (sendOpts.signal?.aborted) throw cancelled(method, { sent: false });
    if (connectivity() === "offline") throw offlineRefusal(method);
    try {
      return await sendOnce(path, sendOpts, { method, sentToken: bearer.sentToken });
    } catch (e) {
      if (attempt > extra || !worthAskingAgain(e)) throw e;
      const wait = retryDelayMs(attempt, e);
      if (wait > RETRY_WAIT_CAP_MS) throw e;
      await pause(wait, sendOpts.signal, method);
    }
  }
}

// --- uploads ------------------------------------------------------------------
// A body large enough that the seller should see it go: photos. See the top
// of this file for the contract, and lib/upload.js for the transport.
//
// No wall-clock deadline: a 200-photo batch on a slow uplink takes as long as
// it takes, and the old five-minute one threw away everything sent so far
// however steadily it was moving. Instead the upload ends when no byte has
// moved for UPLOAD_IDLE_TIMEOUT_MS, and once the last byte is out the server
// has UPLOAD_ANSWER_TIMEOUT_MS to answer (it writes every photo to disk
// before it does — on the order of a gigabyte for the largest batch).
export const UPLOAD_IDLE_TIMEOUT_MS = 60000;
export const UPLOAD_ANSWER_TIMEOUT_MS = 180000;

function answerFrom(reply) {
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    statusText: reply.statusText,
    headers: { get: (name) => reply.header(name) },
    json: async () => JSON.parse(reply.text),
  };
}

function uploadLost(e, { method, idleTimeoutMs, answerTimeoutMs, interrupted }) {
  const whole = !!e?.bodySent;
  let err;
  if (e?.why === "aborted") {
    err = cancelled(method, { sent: whole, cause: e });
  } else if (whole) {
    // The server has the whole request, so this is the lost answer of any
    // write: it may have gone through.
    err = lostAnswer(e, {
      method, timeoutMs: answerTimeoutMs,
      why: e?.why === "answer" ? "timeout" : null, interrupted,
    });
  } else {
    const offline = connectivity() === "offline";
    if (!interrupted && !offline) reportUnreachable();
    const kind = e?.why === "idle" ? "timeout" : offline ? "offline" : "unreachable";
    let message = offline ? SAY.uploadOffline : SAY.uploadDropped;
    if (e?.why === "idle") message = SAY.uploadStalled(Math.round(idleTimeoutMs / 1000));
    if (interrupted) message = SAY.uploadInterrupted;
    err = requestError(message, { kind, sent: false, interrupted, cause: e });
  }
  err.bytesSent = e?.bytesSent ?? 0;
  return err;
}

export function uploadForm(path, body, options = {}) {
  return askingOnRefusal(() => uploadOnce(path, body, options));
}

async function uploadOnce(path, body, {
  method = "POST", headers, signal, onProgress,
  idleTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS, answerTimeoutMs = UPLOAD_ANSWER_TIMEOUT_MS,
} = {}) {
  const verb = String(method).toUpperCase();
  // The same way in as api(): a cancel or no network says so before anything
  // else, photos go to the AI only with the seller's OK, and the native
  // shell's session rides as a bearer token once the Keychain has been read.
  if (signal?.aborted) throw cancelled(verb, { sent: false });
  if (connectivity() === "offline") throw offlineRefusal(verb);
  if (sendsPhotosToAi(path, body)) await ensureAiConsent();
  await tokenReady();
  if (signal?.aborted) throw cancelled(verb, { sent: false });
  if (connectivity() === "offline") throw offlineRefusal(verb);
  const bearer = withBearer({ headers });
  const departuresAtStart = backgroundCount();
  const awayAtStart = isBackground();
  let reply;
  try {
    reply = await sendWithProgress(apiUrl(path), {
      method: verb, body, headers: bearer.opts.headers, signal,
      idleTimeoutMs, answerTimeoutMs, onProgress,
    });
  } catch (e) {
    throw uploadLost(e, {
      method: verb, idleTimeoutMs, answerTimeoutMs,
      interrupted: awayAtStart || isBackground()
        || backgroundCount() !== departuresAtStart,
    });
  }
  return readAnswer(answerFrom(reply), {
    path, opts: {}, method: verb, sentToken: bearer.sentToken, lost: (e) => e,
  });
}

// `opts` reaches api() untouched, which is how a caller with genuinely long
// work (a publish; see PUBLISH_TIMEOUT_MS) gives its own request a deadline
// that matches it instead of inheriting the 90s default.
export function postJson(path, body, opts = {}) {
  return api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...opts,
  });
}

// The account's AI agreement lives on the server (lib/aiConsent). Its three
// requests go through api() like any other; none of them is an AI route, so
// none can be refused for want of the agreement it is recording.
const CONSENT_TIMEOUT_MS = 20000;
function consentNote() {
  return {
    platform: nativePlatform(),
    build: String(import.meta.env.VITE_BUILD_SHA || "").slice(0, 40),
  };
}
setConsentServer({
  status: () => api("/api/ai-consent", { timeoutMs: CONSENT_TIMEOUT_MS }),
  grant: (version) => postJson("/api/ai-consent", { version, ...consentNote() },
                               { timeoutMs: CONSENT_TIMEOUT_MS }),
  revoke: () => postJson("/api/ai-consent/revoke", consentNote(),
                         { timeoutMs: CONSENT_TIMEOUT_MS }),
});

// PATCH sends only what changed. Use it wherever a control changes one field
// on a record the caller is holding a possibly-stale copy of — spreading that
// copy into a full save is how an edit made somewhere else gets overwritten.
export function patchJson(path, body) {
  return api(path, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Poll a background job (see /api/bulk/status) until it finishes, then resolve
// with its `result` (or throw its `error`). Used so slow AI steps run as a job
// the client polls instead of a single long request that a gateway or the
// browser would time out ("server taking too long to respond"). If we give up
// waiting, the server keeps working and saves the draft anyway.
// No answer at all (a dropped connection, a timeout), a server error or a
// rate limit: worth asking again. Anything else is the server's answer.
function transientFailure(e) {
  return e?.status == null || e.status >= 500 || e.status === 429;
}

// What a poll that stopped waiting says, by default. It is shared by every
// job the app watches (end and relist, price drops, offers, crossposts, a
// store import, adding photos), so it names none of them; a caller with
// something better to say passes `stalledMessage`.
export const STALLED_MESSAGE = "This is taking longer than usual, so we've "
  + "stopped waiting. It may still finish — check again in a minute before "
  + "starting it over.";
// The identify flows' own version, for them to pass as `stalledMessage`.
export const IDENTIFY_STALLED_MESSAGE = "The AI is taking longer than usual. "
  + "Your photos are still here — tap Identify with AI to try again, or check "
  + "Drafts in a moment; it may have finished.";
// A job the server had been reporting on and then no longer knows. It keeps
// only the most recent jobs in memory, finished ones evicted first, so a
// phone that slept through the end of its job can come back to a 404 for
// work that is done.
const LOST_TRACK_MESSAGE = "We lost track of this while it was running. It "
  + "may have finished — check before starting it again.";

// A gap this much longer than a timer asked for means the page was frozen
// under it (a locked phone that sent no visibility event first).
const FROZEN_SLACK_MS = 5000;
// After a read that failed, the wait doubles from the poll's own interval up
// to this, with jitter either side of it.
const POLL_BACKOFF_CAP_MS = 8000;

export function pollBackoffMs(intervalMs, failures, random = Math.random) {
  const cap = Math.max(intervalMs, POLL_BACKOFF_CAP_MS);
  const base = Math.min(cap, intervalMs * 2 ** Math.max(0, failures - 1));
  return base / 2 + random() * base;
}

function stopListening(stops) {
  for (const stop of stops.splice(0)) {
    try { stop(); } catch (e) { /* nothing to undo */ }
  }
}

// Resolves when the app is on screen and the device has a network — at once
// if it already is. A poll waits here rather than ask a question nobody can
// hear the answer to (and on Android, where a hidden webview's timers keep
// running, rather than spend the battery asking).
function whenActive(signal) {
  const active = () => !isBackground() && connectivity() !== "offline";
  if (active()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const stops = [];
    const check = () => { if (active()) { stopListening(stops); resolve(); } };
    stops.push(onForeground(check), onConnectivityChange(check));
    if (signal) {
      const onAbort = () => {
        stopListening(stops);
        reject(cancelled("GET", { sent: false }));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      stops.push(() => signal.removeEventListener("abort", onAbort));
    }
  });
}

// The pause between two reads. It ends early when the app comes back on
// screen, so a poll that was waiting when the phone locked asks the moment
// it is unlocked instead of finishing its nap first.
function nap(ms, signal) {
  return new Promise((resolve, reject) => {
    const stops = [];
    const timer = setTimeout(() => { stopListening(stops); resolve(); }, ms);
    stops.push(() => clearTimeout(timer));
    stops.push(onForeground(() => { stopListening(stops); resolve(); }));
    if (signal) {
      const onAbort = () => {
        stopListening(stops);
        reject(cancelled("GET", { sent: false }));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      stops.push(() => signal.removeEventListener("abort", onAbort));
    }
  });
}

export async function pollJob(jobId, {
  intervalMs = 1500, timeoutMs = 240000, onUpdate, stopWhen, signal,
  stalledMessage = STALLED_MESSAGE,
} = {}) {
  // `stopWhen(status)` (optional) is the other way out of this loop: it
  // resolves with the RAW STATUS instead of a result, for a job that has
  // stopped mid-chain on purpose and is waiting for something only the seller
  // can give it (the guidance step — phase "awaiting_notes"). Without it the
  // per-stage deadline below would declare that job stuck after four minutes
  // of a seller thinking, and the caller would never see the question. Only a
  // caller that passes it can be handed a non-result, so every existing call
  // site keeps its return type exactly.
  // The timeout is per STAGE, not per job: the server heartbeats each phase
  // change (optimizing -> identifying -> category -> specifics -> maker), and
  // the deadline resets whenever the job visibly advances. A job is only
  // declared stuck after timeoutMs with NO progress — a legitimately long
  // multi-stage chain used to blow a fixed 240s budget while the server was
  // still working. `onUpdate(status)` (optional) sees every raw status so
  // callers can render live stage progress.
  //
  // And only time the app could SEE counts. A phone locked for five minutes
  // used to come back to a deadline that had run out while nothing was
  // running, so the first read after the unlock — the one most likely to
  // fail, on a radio still waking up — ended the wait with "Network error"
  // although the next read would have returned the finished job. Now the
  // poll waits while the app is off screen or the device has no network,
  // asks at once on the way back, and starts the stage deadline again from
  // there; a read the suspension cut off is asked again, not reported.
  //
  // `signal` (optional) stops the wait; it then rejects with kind "aborted".
  let deadline = Date.now() + timeoutMs;
  let lastSeen = "";
  let answered = false;  // the server has reported on this job at least once
  let resumed = false;   // the app was away, frozen or offline while waiting
  let departures = backgroundCount();
  let failures = 0;
  const cameBack = () => {
    resumed = true;
    departures = backgroundCount();
    deadline = Date.now() + timeoutMs;
  };
  const napFor = async (ms) => {
    const started = Date.now();
    await nap(ms, signal);
    if (Date.now() - started > ms + FROZEN_SLACK_MS) cameBack();
  };
  for (;;) {
    if (signal?.aborted) throw cancelled("GET", { sent: false });
    if (isBackground() || connectivity() === "offline") {
      await whenActive(signal);
      cameBack();
    }
    if (backgroundCount() !== departures) cameBack();
    const askedAt = Date.now();
    let j;
    try {
      j = await api(`/api/bulk/status/${jobId}`, { signal });
    } catch (e) {
      if (e?.kind === "aborted") throw e;
      // Cut off by a suspension, or by a freeze long past the read's own
      // deadline: says nothing about the job or the server. Ask again — the
      // top of the loop waits for the app to be back first.
      if (e?.interrupted || backgroundCount() !== departures
          || Date.now() - askedAt > DEFAULT_TIMEOUT_MS + FROZEN_SLACK_MS) {
        cameBack();
        continue;
      }
      // A job the server was reporting on, or one we were away from, that it
      // no longer knows: it may well have finished (see LOST_TRACK_MESSAGE).
      // A first read that 404s is an id the server never had, and says so.
      if (e?.status === 404 && (answered || resumed)) {
        throw requestError(LOST_TRACK_MESSAGE, {
          kind: "http", status: 404, unknownOutcome: true, cause: e,
        });
      }
      // A status read that failed is not a job that failed: the work goes on
      // on the server either way. A phone changing networks, or the minute a
      // deploy restarts the machine, used to end the wait with "Couldn't …"
      // while the job carried on. So a dropped connection or a server error
      // is asked again until the same stage deadline; an answer the server
      // gave on purpose (no such job, the session is gone) ends it. Each
      // failure waits a little longer than the last, so a server on its way
      // back up is not met by every phone at once.
      if (!transientFailure(e) || Date.now() > deadline) throw e;
      failures += 1;
      await napFor(pollBackoffMs(intervalMs, failures));
      continue;
    }
    answered = true;
    failures = 0;
    if (onUpdate) {
      try { onUpdate(j); } catch { /* display-only */ }
    }
    if (j.done) {
      if (j.error) throw new Error(j.error);
      return j.result;
    }
    if (stopWhen && stopWhen(j)) return j;
    const seen = `${j.phase || ""}|${j.beat || ""}|${j.current || ""}`;
    if (seen !== lastSeen) {
      lastSeen = seen;
      deadline = Date.now() + timeoutMs;
    }
    if (Date.now() > deadline) {
      const err = requestError(stalledMessage, { kind: "timeout", unknownOutcome: true });
      err.stalled = true;
      throw err;
    }
    await napFor(intervalMs);
  }
}

// Phone photos are often 5-12MB; the server only needs ~1600px. Re-encoding
// in the browser before upload cuts transfer time ~10x. Formats the browser
// can't decode (e.g. HEIC) fall through and upload as-is — the server
// handles them. So does a photo whose orientation this browser cannot be
// trusted with; see downscaleForUpload.
const MAX_UPLOAD_SIDE = 2000;
// What goes UNDER a photo that has transparency, and why there has to be
// something: a canvas starts fully transparent, and toBlob("image/jpeg")
// composites whatever it cannot store onto SOLID BLACK — the HTML spec says
// so. So every photo with an alpha channel (a PNG cut-out, an iPhone "lift
// subject" shot, a transparent screenshot, anything exported by another
// photo tool) came out of this re-encode with a black background, and it was
// black BEFORE the server ever saw it. The pipeline has a function for
// exactly this (services/images._flatten) and it never got the chance: there
// was no alpha left to composite by the time the file arrived. This is the
// same colour that function uses, so a photo that is downscaled here and one
// that is small enough to skip it land on the same backdrop. That function
// flattens onto pure WHITE now (the light grey this used to match went with
// the old pipeline), and a cut-out that arrives here must land on the same
// white every server-made cutout ships on.
const CANVAS_COLOR = "#ffffff";  // services/images.WHITE (255, 255, 255)
// One decode, whichever way this browser offers it: createImageBitmap
// asked to apply the camera's Orientation tag where the options bag is
// understood, and an <img> otherwise, which is drawn to a canvas the way it
// is displayed. Resolves with the decoded image at the size it came out —
// which is the photo's own size in a browser that applied the tag, and the
// sensor's in one that did not. The probe below is decoded through this
// same function, so what it says is true of the path a real photo takes.
// `close` lets the decoded pixels go; it may be called more than once.
function once(fn) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

async function decodePhoto(blob) {
  try {
    const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
    return { source: bmp, width: bmp.width, height: bmp.height,
             close: once(() => bmp.close?.()) };
  } catch (e) {
    const el = await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode failed")); };
      img.src = url;
    });
    // Dropping the source is what lets the browser release the decoded
    // pixels now rather than whenever the element is collected.
    return { source: el, width: el.naturalWidth, height: el.naturalHeight,
             close: once(() => el.removeAttribute?.("src")) };
  }
}

// `appliesTag` is what the browser's decode does with the camera's
// Orientation tag — true, false, or null for a browser that could not be
// asked — per photoOrientation.decodeAppliesOrientation. downscaleAllForUpload
// asks once for the pile; a lone call asks for itself.
//
// This is what keeps a phone photo upright. A canvas keeps pixels and drops
// the tag, so a browser that decoded the photo WITHOUT applying it — and
// browsers have differed on that, across engines and versions, behind an
// option that has been renamed once — used to send the sensor's sideways
// frame with nothing left to say so, and every item in the batch came out
// lying on its side. Now: a browser that applies the tag decodes an upright
// photo and the re-encode is what it always was; one that leaves it alone
// has the tag read off the JPEG's own bytes and applied by hand while
// drawing; and one nothing is known about sends the photo exactly as it is,
// tag and all, for the server to turn — which it does for every format it
// reads (services/images._load).
export async function downscaleForUpload(file, appliesTag) {
  try {
    const applies = appliesTag === undefined
      ? await decodeAppliesOrientation(decodePhoto) : appliesTag;
    if (applies === null) return file;
    let orientation = 1;
    if (applies === false) {
      // Only a JPEG carries a tag this can read. Anything else goes as it
      // is rather than re-encoded on a guess.
      const head = await fileHead(file);
      if (!isJpeg(head)) return file;
      orientation = jpegOrientation(head);
    }
    const photo = await decodePhoto(file);
    let canvas = null;
    try {
      const [w, h] = orientedSize(photo.width, photo.height, orientation);
      const scale = Math.min(1, MAX_UPLOAD_SIDE / Math.max(w, h));
      // Small enough to send as it is — with its tag on, so the server turns
      // it whatever this browser would have done.
      if (scale >= 1 && file.size < 2 * 1024 * 1024) return file;
      canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = CANVAS_COLOR;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      drawOriented(ctx, photo.source, orientation, canvas.width, canvas.height);
      // The full-size decode is done with as soon as it is drawn.
      photo.close();
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.9));
      if (!blob) return file;
      const name = (file.name || "photo").replace(/\.\w+$/, "") + ".jpg";
      return new File([blob], name, { type: "image/jpeg" });
    } finally {
      // Released here, on every way out, rather than left to the collector:
      // a decode is up to 192 MB at 48MP, and iOS counts canvas memory
      // against a fixed allowance that a pile of photos runs out of long
      // before anything gets collected. A canvas gives its pixels back when
      // it is sized to nothing.
      photo.close();
      if (canvas) { canvas.width = 0; canvas.height = 0; }
    }
  } catch (e) {
    return file; // never block the upload on a client-side optimization
  }
}

// How many pixels a photo will decode to, read off the start of its file:
// JPEG (the frame header), PNG (IHDR), GIF, BMP, WebP (VP8, VP8L, VP8X) and
// HEIC/AVIF (the largest 'ispe' box: an iPhone HEIC is a grid of tiles,
// each with its own). null when the bytes do not say.
export function headerPixels(buffer) {
  const v = new DataView(buffer);
  const n = v.byteLength;
  const u16 = (o, le = false) => (o + 2 <= n ? v.getUint16(o, le) : 0);
  const u32 = (o, le = false) => (o + 4 <= n ? v.getUint32(o, le) : 0);
  const u24 = (o) => (o + 3 <= n ? v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getUint8(o + 2) << 16) : 0);
  const area = (w, h) => (w > 0 && h > 0 ? w * h : null);
  if (u16(0) === 0xffd8) {
    let o = 2;
    while (o + 9 <= n) {
      if (v.getUint8(o) !== 0xff) return null;
      const marker = v.getUint8(o + 1);
      if (marker === 0xff) { o += 1; continue; }
      // SOF0-SOF15, less the three markers in that range that are not frames.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return area(u16(o + 7), u16(o + 5));
      }
      if (marker === 0xda || marker === 0xd9) return null;
      o += 2 + u16(o + 2);
    }
    return null;
  }
  if (u32(0) === 0x89504e47 && u32(12) === 0x49484452) return area(u32(16), u32(20));
  if (u32(0) === 0x47494638) return area(u16(6, true), u16(8, true));
  if (u16(0) === 0x424d && n >= 26) {
    return area(Math.abs(v.getInt32(18, true)), Math.abs(v.getInt32(22, true)));
  }
  if (u32(0) === 0x52494646 && u32(8) === 0x57454250) {
    const chunk = u32(12);
    if (chunk === 0x56503820) return area(u16(26, true) & 0x3fff, u16(28, true) & 0x3fff);
    if (chunk === 0x5650384c) {
      const bits = u32(21, true);
      return area((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === 0x56503858) return area(u24(24) + 1, u24(27) + 1);
    return null;
  }
  if (u32(4) === 0x66747970) {
    let best = 0;
    for (let o = 0; o + 16 <= n; o += 1) {
      if (u32(o) === 0x69737065) best = Math.max(best, u32(o + 8) * u32(o + 12));
    }
    return best || null;
  }
  return null;
}

const MB = 1024 * 1024;
// What one photo in hand costs besides its decode: the canvas it is drawn
// on, at most MAX_UPLOAD_SIDE square.
const CANVAS_BYTES = MAX_UPLOAD_SIDE * MAX_UPLOAD_SIDE * 4;

function coarsePointer() {
  try {
    return !!globalThis.matchMedia?.("(pointer: coarse)")?.matches;
  } catch (e) {
    return false;
  }
}

// How much decoded photo this device is given to hold at once while a pile
// is prepared, and how many photos it works on side by side.
//
// A decoded photo costs width x height x 4 bytes: 48 MB at 12MP, 192 MB at
// 48MP. Four at once — what this always did — is near 800 MB of 48MP
// decodes before the canvases, and a webview's content process on an older
// phone is killed well below that, taking the whole pile with it. The
// allowance follows the memory the browser reports (Chrome's
// navigator.deviceMemory, in GB, capped at 8); a phone that does not say
// (Safari, iOS webviews) gets the cautious figure and a desktop that does
// not say the old one. Never more photos at once than there are cores to
// spare, and never more than four.
export function decodeBudget(nav = globalThis.navigator) {
  const memoryGb = Number(nav?.deviceMemory);
  const phone = isNative() || coarsePointer();
  let bytes;
  if (Number.isFinite(memoryGb) && memoryGb > 0) {
    bytes = Math.min(768 * MB, Math.max(128 * MB, memoryGb * 64 * MB));
  } else {
    bytes = phone ? 256 * MB : 768 * MB;
  }
  const cores = Number(nav?.hardwareConcurrency);
  const slots = Number.isFinite(cores) && cores > 0
    ? Math.min(4, Math.max(1, cores - 1)) : 2;
  return { bytes, slots };
}

// The first `bytes` of a file: Blob.arrayBuffer where the browser has it,
// FileReader where it does not.
function readHead(file, bytes) {
  const part = file.slice(0, bytes);
  return typeof part.arrayBuffer === "function" ? part.arrayBuffer() : fileHead(file, bytes);
}

// What preparing `file` will hold at its peak: its decode, read off the
// header where it can be, plus the canvas. A header that does not say is
// costed from the file's size at eight pixels a byte, which is more than
// any camera's JPEG or HEIC decodes to — erring toward fewer at once.
async function decodeCost(file) {
  let pixels = null;
  try {
    pixels = headerPixels(await readHead(file, 64 * 1024));
  } catch (e) { /* unreadable head: cost it by size */ }
  if (!pixels) pixels = Math.max(1, file.size || 0) * 8;
  return pixels * 4 + CANVAS_BYTES;
}

// Downscale a whole pile before upload, a few photos at a time. Decoding is
// the expensive part — each in-flight photo holds a full-resolution bitmap —
// so kicking off 250 at once (a full bulk batch) freezes the tab and can
// crash it on phones. Order is preserved.
//
// downscaleAllForUpload(files, { onProgress, signal, limit })
//   onProgress({ done, total })  after each photo, and once at the start
//   signal                       stops starting new photos; rejects with
//                                kind "aborted"
//   limit                        the most at once (a number in place of the
//                                options does the same, as it always did)
// How many run at once follows decodeBudget(): a photo starts when a slot is
// free and its decode fits in what is left of the allowance — and one always
// runs, however large, so a single 100MP photo is not stuck behind itself.
export async function downscaleAllForUpload(files, options = {}) {
  const { onProgress, signal, limit } = typeof options === "number"
    ? { limit: options } : (options || {});
  const out = new Array(files.length);
  if (!files.length) return out;
  const total = files.length;
  let done = 0;
  // Set once the caller has been told it was cancelled. The photos already
  // in hand still finish, but their progress is no longer this caller's
  // news: it may be showing the next pile by then.
  let over = false;
  const report = () => {
    if (!onProgress || over) return;
    try { onProgress({ done, total }); } catch (e) { /* display-only */ }
  };
  const stopped = () => {
    over = true;
    return cancelled("POST", { sent: false });
  };
  if (signal?.aborted) throw stopped();
  report();
  // What this browser's decode does with the camera's tag, asked once for
  // the whole pile rather than once per photo.
  const appliesTag = await decodeAppliesOrientation(decodePhoto);
  const budget = decodeBudget();
  const slots = Math.max(1, Math.min(budget.slots, limit ?? budget.slots));
  const running = new Set();
  let held = 0;
  for (let i = 0; i < total; i += 1) {
    if (signal?.aborted) throw stopped();
    const cost = await decodeCost(files[i]);
    while (running.size >= slots || (running.size > 0 && held + cost > budget.bytes)) {
      await Promise.race(running);
    }
    if (signal?.aborted) throw stopped();
    held += cost;
    const task = downscaleForUpload(files[i], appliesTag)
      .catch(() => files[i])
      .then((file) => { out[i] = file; })
      .finally(() => {
        running.delete(task);
        held -= cost;
        done += 1;
        report();
      });
    running.add(task);
  }
  await Promise.all(running);
  if (signal?.aborted) throw stopped();
  return out;
}

// HEIC/HEIF often arrive with an empty MIME type (Chrome, Windows), so accept
// by extension too — the server decodes anything Pillow can.
//
// This list mirrors services/images._EXTS, and it has to: a file the server
// would have decoded happily but this list does not name is dropped HERE,
// before anything is uploaded, and the seller is left looking at a screen
// where their photo simply did not appear. It was missing .avif (which
// current Android phones produce), .jfif and .jpe — `jpe?g` matches jpg and
// jpeg, never jpe.
const IMAGE_EXT_RE =
  /\.(jpe|jpeg|jpg|jfif|png|webp|bmp|gif|tiff?|heic|heif|hif|avif)$/i;

// What the file pickers advertise. One string, because two pickers that
// disagree about what they accept are two different bugs waiting: this is on
// the uploader's Browse Files and on the editor's Add photos alike.
//
// The extensions are here for the phones. iOS hands over the ORIGINAL HEIC
// when a page says it takes one (and transcodes to JPEG when it does not),
// and Chrome on Windows gives HEIC an empty MIME type, so `image/*` alone
// leaves both looking like files this app cannot open.
export const PHOTO_ACCEPT = "image/*,.heic,.heif,.hif,.avif";

// Is this something the uploader should take? A picked file counts as a photo
// when the browser says it is one, or when its name says so — the two
// disagree constantly on phones, where HEIC arrives with an empty type.
//
// It is deliberately NOT "anything the browser handed us". A file picker can
// return a folder, a PDF or a video, and those reach the server as an upload
// that fails there instead of here, which is a worse place to find out.
export function isPhotoFile(file) {
  return (file?.type || "").toLowerCase().startsWith("image/")
    || IMAGE_EXT_RE.test(file?.name || "");
}

// A LISTING video, which is a different thing from the clip Shop Mode samples
// frames out of below. eBay takes exactly one per listing and only MP4
// (MPEG-4 Part 10 / AVC) — not .mov, not .webm, not a YouTube link — so the
// picker says so rather than letting the server be the one to refuse.
//
// The extension rides alongside the MIME type for the same reason it does on
// PHOTO_ACCEPT: a file dragged in from a phone or an odd desktop can arrive
// with an empty type, and a MIME-only filter throws away a perfectly good
// video. The server re-checks the file's own ftyp brand either way — a .mov
// renamed to .mp4 is the common way to fail eBay's rule, and no client-side
// check can see that.
export const VIDEO_ACCEPT = "video/mp4,.mp4";

export function isVideoFile(file) {
  return (file?.type || "").toLowerCase() === "video/mp4"
    || /\.mp4$/i.test(file?.name || "");
}

// Sample up to `maxFrames` evenly-spaced JPEG frames from a recorded video,
// scaled down so the upload stays small. Runs entirely in the browser.
export async function extractFrames(file, maxFrames = 6) {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true; video.playsInline = true; video.preload = "auto"; video.src = url;
  try {
    await new Promise((res, rej) => {
      video.onloadedmetadata = () => res();
      video.onerror = () => rej(new Error("Couldn't read that video."));
    });
    const dur = (isFinite(video.duration) && video.duration > 0) ? video.duration : 0;
    const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
    const scale = Math.min(1, 1024 / Math.max(vw, vh));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vw * scale));
    canvas.height = Math.max(1, Math.round(vh * scale));
    const ctx = canvas.getContext("2d");
    const grab = (t) => new Promise((res) => {
      let done = false;
      const finish = (b) => {
        if (!done) { done = true; video.removeEventListener("seeked", onSeeked); res(b); }
      };
      const onSeeked = () => {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((b) => finish(b), "image/jpeg", 0.85);
      };
      video.addEventListener("seeked", onSeeked);
      setTimeout(() => finish(null), 4000); // don't hang if 'seeked' never fires
      video.currentTime = t;
    });
    const frames = [];
    if (dur) {
      const n = Math.max(1, maxFrames);
      for (let i = 0; i < n; i++) {
        const t = Math.min(dur - 0.05, (dur * (i + 0.5)) / n);
        const b = await grab(Math.max(0, t));
        if (b) frames.push(b);
      }
    } else {
      const b = await grab(0);
      if (b) frames.push(b);
    }
    return frames;
  } finally {
    URL.revokeObjectURL(url);
  }
}
