/**
 * Has the seller agreed to their content being sent to the AI providers?
 *
 * Apple's guideline 5.1.2(i) — and plain courtesy — require an explicit yes
 * before the FIRST transmission, and lib/api gates every photo-bearing call on
 * this one answer so a new upload flow is covered without remembering to add a
 * check.
 *
 * WHERE THE ANSWER LIVES. On a server with accounts, on the ACCOUNT: the
 * server records each agreement and withdrawal (GET/POST /api/ai-consent,
 * POST /api/ai-consent/revoke), and every AI route refuses with 428
 * `ai_consent_required` until the account has agreed to the current list of
 * providers. The list and its version come from the server, so the dialog
 * names exactly who receives what, and a provider added later asks everyone
 * again. lib/api installs the server half here (setConsentServer) and, on a
 * 428, asks with the disclosure the refusal carried and sends the request
 * once more.
 *
 * The device keeps a note of a yes as well ("thryft-ai-consent"). It is only
 * a hint that saves a round trip before an upload: the server's refusal is
 * the authority, so a note left by another account on the same phone costs
 * one refused request and the question, never a transmission. A server with
 * no accounts (local development, self-hosting) has nobody to record against;
 * there the note is the whole of it, as it always was.
 *
 * Split out of lib/api so it can be tested on its own: the interesting cases
 * are all about a browser that will not cooperate, and reproducing those means
 * replacing localStorage — which is awkward to do around a module that also
 * owns fetch, timeouts and the token gate.
 *
 * The rule this module exists to hold: a browser that will not let us remember
 * a yes has not given one. `hasAiConsent` used to answer TRUE when the read
 * threw, and localStorage throws in ordinary places — Safari with site data
 * blocked, an iOS WKWebView configured without storage, any browser set to
 * refuse it. This app ships to iOS. In every one of those the dialog never
 * appeared and the first upload sent the photos anyway, which is the one
 * outcome the choke point exists to prevent.
 *
 * A yes given in such a browser is still a real yes, so it is kept in memory
 * for the session: the seller is asked once, not once per upload. It is
 * deliberately not persisted anywhere else — a consent that outlives the
 * browser's own storage settings is a consent nobody can withdraw.
 */

const AI_CONSENT_KEY = "thryft-ai-consent";

// What a refused request says when the seller said no (or could not be
// asked). `code` lets a screen tell it from a network failure.
const DECLINED = "Photos aren't analyzed without your OK — you can agree any "
  + "time in Account settings.";
export const AI_CONSENT_DECLINED = "ai_consent_declined";

// This session's answer, for a browser that cannot keep one. Never read as a
// substitute for a stored "yes" — only as a supplement to it.
let granted = false;

// The server half: { status(), grant(version), revoke() }, each a promise of
// the server's answer. Installed by lib/api; absent in a test of this module
// alone, which is then the device-only behaviour.
let server = null;

// One question at a time: two uploads started together share one dialog
// rather than the second replacing the first and leaving it unanswered.
let asking = null;

function store() {
  // Reading `localStorage` at all can throw (not just its methods), and it is
  // simply absent in some embedded webviews.
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch (e) {
    return null;
  }
}

export function setConsentServer(adapter) {
  server = adapter || null;
}

export function hasAiConsent() {
  if (granted) return true;
  try {
    return store()?.getItem(AI_CONSENT_KEY) === "yes";
  } catch (e) {
    // Unreadable. Not evidence of a yes — see the module note.
    return false;
  }
}

export function grantAiConsent() {
  granted = true;
  try {
    store()?.setItem(AI_CONSENT_KEY, "yes");
  } catch (e) {
    // Nowhere to keep it past this tab. The in-memory flag above still means
    // the seller is asked once per session rather than once per upload.
  }
}

/** Forget the device's note of a yes: the seller withdrew, the server said
 * this account has not agreed, or a different seller signed in. */
export function forgetAiConsent() {
  granted = false;
  try {
    store()?.removeItem(AI_CONSENT_KEY);
  } catch (e) {
    // Nothing kept, or nothing we can reach: either way no yes is read back.
  }
}

function declined() {
  const err = new Error(DECLINED);
  err.code = AI_CONSENT_DECLINED;
  return err;
}

// Where this account stands, from the server, as the GET answers it. A
// server that predates the route (404) does not record consent: the device
// note is the whole of it there, as it was.
async function standing() {
  if (!server) return null;
  try {
    return await server.status();
  } catch (e) {
    if (e?.status === 404) return null;
    throw e;
  }
}

/**
 * Raise the dialog and wait for the verdict.
 *
 * `disclosure` is the server's: { version, recipients:[{key,name,receives}],
 * optional, marketplaces } (null on a server that does not send one, when
 * the dialog falls back to what /api/health says). `record` sends the
 * agreement to the server and resolves with the server's new standing, or
 * rejects; null when there is nothing to record.
 *
 * The dialog lives in the app shell and listens for "ai-consent:needed".
 * `detail.accept()` returns a promise: { done: true } once the yes is kept,
 * or { disclosure, notice } when the server's list changed while the seller
 * was reading it (409) — the dialog then shows the new list and asks again.
 * It rejects when the yes could not be recorded; the dialog says so and
 * stays open, because a yes the server did not keep is not one.
 *
 * If the ask cannot be DELIVERED, this rejects. Two ways that happens:
 *
 *   * nothing is listening. dispatchEvent does not throw for that — it
 *     returns normally — so the promise was never settled either way and the
 *     upload hung forever. The dialog marks the event synchronously
 *     (listeners run inside the dispatch), so "did anyone take this?" is
 *     answerable.
 *   * raising the event throws (no CustomEvent, no window). A browser we
 *     could not ask has not agreed.
 *
 * Rejecting is not bricking the app. It refuses one request with a reason,
 * which is exactly what a decline already does.
 */
function askSeller(disclosure, record) {
  return new Promise((resolve, reject) => {
    let current = disclosure;
    const detail = {
      shown: false,
      disclosure: current,
      accept: async () => {
        if (!record) {
          grantAiConsent();
          resolve();
          return { done: true };
        }
        try {
          await record(current?.version);
        } catch (e) {
          if (e?.status === 409 && e.consent) {
            current = e.consent;
            detail.disclosure = current;
            return { disclosure: current, notice: e.message };
          }
          throw e;
        }
        grantAiConsent();
        resolve();
        return { done: true };
      },
      decline: () => reject(declined()),
    };
    try {
      window.dispatchEvent(new CustomEvent("ai-consent:needed", { detail }));
    } catch (e) {
      reject(declined());       // could not even raise the ask. Not a yes.
      return;
    }
    // Raised, but did the dialog take it? Listeners run inside the dispatch,
    // so by here the answer is already recorded.
    if (!detail.shown) reject(declined());
  });
}

async function settle({ disclosure, refused }) {
  // A refusal from the server is the authority over the device's note: this
  // account has not agreed (or agreed to a shorter list), whatever the note
  // says.
  if (refused) forgetAiConsent();
  else if (hasAiConsent()) return;
  let st = refused && disclosure
    ? { ...disclosure, required: true, granted: false }
    : await standing();
  if (refused && !st) {
    // A 428 from a server whose GET we could not use: still ask, with
    // whatever the refusal carried, and record nothing we cannot send.
    st = { required: false };
  }
  if (st?.required && st.needs_login) {
    // Nobody signed in: the server answers the request itself with a sign-in
    // prompt, and the question is the account's to answer once it exists.
    return;
  }
  if (st?.required && st.granted) {
    grantAiConsent();
    return;
  }
  const shown = st && Array.isArray(st.recipients) ? st : null;
  const record = st?.required && server ? (version) => server.grant(version) : null;
  await askSeller(shown, record);
}

/**
 * Resolve once the seller has agreed (now, or previously); reject otherwise.
 *
 * With no options: before a request that sends photos. A yes this device
 * already holds is enough to try; otherwise the account's standing is read
 * and, if it has not agreed, the seller is asked.
 *
 * `{ refused: true, disclosure }`: after the server refused a request with
 * 428. The device's note is set aside and the seller is asked with the list
 * the refusal carried.
 */
export function ensureAiConsent({ disclosure = null, refused = false } = {}) {
  if (!refused && hasAiConsent()) return Promise.resolve();
  if (asking) return asking;
  asking = settle({ disclosure, refused }).finally(() => { asking = null; });
  return asking;
}

/** The account's standing, for Account settings: the server's answer to GET
 * /api/ai-consent, or null on a server that does not record consent. */
export function aiConsentStanding() {
  return standing();
}

/** Account settings' "Allow": ask now, as an upload would after a refusal. */
export function allowAi() {
  return ensureAiConsent({ refused: true });
}

/** Withdraw: recorded on the account first, then the device's note goes. On
 * a server without accounts only the note goes, which is the whole of it
 * there. Resolves with the server's new standing (or null). */
export async function withdrawAiConsent() {
  let out = null;
  if (server) {
    try {
      out = await server.revoke();
    } catch (e) {
      if (e?.status !== 404) throw e;
    }
  }
  forgetAiConsent();
  return out;
}

/** Test seam: forget the in-memory answer between cases. */
export function forgetAiConsentForTests() {
  granted = false;
  asking = null;
}
