/* Native-shell awareness.
 *
 * The iOS/Android app bundles THIS web build inside a Capacitor shell (no
 * remote server.url — Apple's guideline 4.2 treats a webview that just loads
 * a website as a "repackaged website"). Bundled, the page's origin is
 * capacitor://localhost, so the API lives on a different origin and every
 * request needs an absolute base.
 *
 * API_BASE is baked in at build time: `npm run native:*` builds with
 * VITE_API_BASE=https://<the server>, while the web deploy builds without it,
 * so the web bundle keeps today's relative URLs exactly.
 */

export const API_BASE = (import.meta.env.VITE_API_BASE || "").replace(/\/+$/, "");

// True inside the Capacitor shell. The native runtime injects window.Capacitor
// into the bundled page; the plain web build never has it.
export function isNative() {
  try {
    return !!window.Capacitor?.isNativePlatform?.();
  } catch (e) {
    return false;
  }
}

// Absolute URL for an app path ("/api/...", "/media/..."). On the web build
// API_BASE is "" and this is the identity function.
export function apiUrl(path) {
  return path && path.startsWith("/") ? API_BASE + path : path;
}

// --- session token (native only) -------------------------------------------
// The web app authenticates with an httponly cookie, which a cross-origin
// fetch from the shell never carries. The auth endpoints already return a
// bearer token for exactly this case; it's kept only in the native build
// (API_BASE set) so the web app keeps its cookie-only posture.
//
// Where the native build keeps it: the iOS Keychain, and on Android a value
// encrypted under an RSA key held in AndroidKeyStore and written to the
// plugin's own SharedPreferences file (`cap_sec`) — both through
// capacitor-secure-storage-plugin, reached via Capacitor's global registry
// rather than an import so the WEB bundle neither grows nor changes.
//
// And nowhere else. localStorage on a phone is an ordinary file inside the
// app container: it travels in device backups (WKWebView storage is part of
// an iOS backup, and the Android template allows backups), the passcode does
// not protect it, and the token in it is 30 days of someone's eBay-connected
// store. This module used to fall back to it whenever the plugin was missing
// or refused a write, so a build made without `cap sync` — or a Keychain
// having a bad day — silently put the credential in the clear, and the app
// went on working, so nothing ever said so.
//
// Now a native session that secure storage cannot hold is kept in MEMORY for
// this launch only, and the seller signs in again next time: an annoyance in
// place of a leak. The degradation is not silent either — see
// sessionPersistence(), which the screens can read and listen to, and the
// one crash-feed report per launch that tells the owner a build shipped
// without its secure store. Only a development build in a desktop browser
// may still keep the token in localStorage: there is nothing to protect
// there, and signing in on every reload would be the price.

const TOKEN_KEY = "thryft-session-token";

function securePlugin() {
  try {
    return isNative() ? window.Capacitor?.Plugins?.SecureStoragePlugin || null : null;
  } catch (e) {
    return null;
  }
}

// `import.meta.env.DEV` is a compile-time constant, so a production build
// reduces this to `false`; and a native shell never qualifies, even in
// development, because a phone is exactly where the clear-text copy leaks.
function insecureStoreAllowed() {
  return import.meta.env.DEV === true && !isNative();
}

function dropClearTextCopy() {
  try { localStorage.removeItem(TOKEN_KEY); } catch (e) { /* storage unavailable: no copy to drop */ }
}

// A plugin call as a promise, whether the plugin returns one, a value, or
// throws before returning anything — so a synchronous throw from a broken
// bridge cannot escape into the sign-in or sign-out that called it.
function attempt(call) {
  return new Promise((resolve) => resolve(call()));
}

// The synchronous answer for the request wrapper. Hydrated by loadToken()
// before the first authenticated call (see tokenReady).
let memoryToken = null;
let readyPromise = null;

function localToken() {
  try { return localStorage.getItem(TOKEN_KEY); } catch (e) { return null; }
}

// --- how the session is kept, said out loud ---------------------------------
// "cookie"   the web build: an httponly cookie the server set.
// "secure"   the native secure store holds it; it survives closing the app.
// "memory"   the native secure store is missing or refused the write: the
//            session lasts until the app closes, and the seller will be
//            asked to sign in again next time.
// "dev"      a development build in a browser, kept in localStorage.
// Read it with sessionPersistence(); hear about a change with
// onSessionPersistence(fn) — e.g. to tell the seller, once, why they will
// have to sign in again.
let persistence = null;
const persistenceListeners = new Set();

export function sessionPersistence() {
  if (!API_BASE) return "cookie";
  if (persistence) return persistence;
  if (insecureStoreAllowed()) return "dev";
  return securePlugin() ? "secure" : "memory";
}

export function onSessionPersistence(fn) {
  persistenceListeners.add(fn);
  return () => persistenceListeners.delete(fn);
}

function setPersistence(next) {
  const before = sessionPersistence();
  persistence = next;
  const now = sessionPersistence();
  if (now === before) return;
  for (const fn of [...persistenceListeners]) {
    try { fn(now); } catch (e) { /* one listener's failure is not the others' */ }
  }
}

// A native build whose secure store is missing or refusing goes on working
// (in memory), so nothing else would ever tell the owner. One report per
// reason per launch, through the crash feed — loaded lazily because
// clientErrors itself imports this module.
const reportedDegradations = new Set();

function reportDegraded(reason) {
  if (!isNative() || reportedDegradations.has(reason)) return;
  reportedDegradations.add(reason);
  import("@/lib/clientErrors")
    .then(({ reportClientError }) => reportClientError("secure-storage", new Error(
      `Secure storage ${reason} on ${nativePlatform()}; the session is kept in memory only.`)))
    .catch(() => { /* the report is a courtesy; the app is already safe */ });
}

// --- a reinstall starts signed out ------------------------------------------
// iOS keeps Keychain items after the app is deleted. Reinstalled inside the
// token's 30 days, the app used to open signed in as whoever used it last —
// on a phone that changed hands, somebody else's store, with nothing to say
// why. localStorage, unlike the Keychain, is deleted with the app, so a
// launch that finds none of this app's own keys there is a fresh install, and
// whatever the Keychain still holds was left by a previous one.
//
// Read once, when this module loads, before anything this launch writes. An
// install that has run before — the marker below, or any key of this app's
// (including the pre-rename "quickflip-" ones) — keeps its session, so the
// update that brings this in signs nobody out. The marker is a device key:
// it holds no seller data and must survive a sign-out.
const INSTALLED_KEY = "thryft-installed";

function readFreshInstall() {
  if (!API_BASE) return false;
  try {
    if (localStorage.getItem(INSTALLED_KEY)) return false;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = String(localStorage.key(i) || "");
      if (key.startsWith("thryft-") || key.startsWith("quickflip-")) return false;
    }
    return true;
  } catch (e) {
    // Storage that cannot be read proves nothing: never purge on a guess.
    return false;
  }
}

const freshInstall = readFreshInstall();

function markInstalled() {
  try { localStorage.setItem(INSTALLED_KEY, "1"); } catch (e) { /* asked again next launch */ }
}

// Make the stored entry unusable: remove it, or, when the store refuses the
// removal, overwrite it with an empty value (which loadToken reads as
// "nothing stored"). Never throws.
function eraseSecureEntry(secure) {
  return attempt(() => secure.remove({ key: TOKEN_KEY }))
    .catch(() => attempt(() => secure.set({ key: TOKEN_KEY, value: "" })))
    .catch(() => {});
}

async function loadToken() {
  const secure = securePlugin();
  if (isNative()) markInstalled();
  if (!secure) {
    if (insecureStoreAllowed()) {
      memoryToken = localToken();
      return;
    }
    // Never read a clear-text token outside a development browser, and do
    // not leave one lying there either: a build from before the Keychain
    // wrote it, and it is the copy a backup would carry off the phone.
    dropClearTextCopy();
    reportDegraded("is missing");
    return;
  }
  if (freshInstall) {
    // Nothing this install wrote can be in there yet.
    await eraseSecureEntry(secure);
    return;
  }
  try {
    const { value } = await attempt(() => secure.get({ key: TOKEN_KEY }));
    if (value) {
      memoryToken = value;
      // Anything left in localStorage from a build that predates this is a
      // copy of the same credential sitting in the clear. Now that the
      // Keychain has it, that copy is pure liability.
      dropClearTextCopy();
      return;
    }
  } catch (e) { /* nothing stored yet — the plugin rejects on a missing key */ }
  // Migrate a token from the old location. Doing this instead of ignoring
  // it is what keeps the upgrade from signing everyone out.
  const legacy = localToken();
  if (!legacy) return;
  memoryToken = legacy;
  // Off the disk BEFORE the Keychain write, not after it. With the removal
  // after the write, a write that was refused left the clear-text copy in
  // place indefinitely — read back and re-tried on every launch, and never
  // deleted.
  dropClearTextCopy();
  try {
    await attempt(() => secure.set({ key: TOKEN_KEY, value: legacy }));
  } catch (e) {
    setPersistence("memory");
    reportDegraded("refused a write");
  }
}

// Resolves once the token has been read out of secure storage. `api()` awaits
// this before every request: it settles once, and without it the first call
// after a cold start would race the (asynchronous) Keychain read and go out
// unauthenticated.
export function tokenReady() {
  if (!API_BASE) return Promise.resolve();
  if (!readyPromise) readyPromise = loadToken();
  return readyPromise;
}

export function storedToken() {
  if (!API_BASE) return null;
  return memoryToken;
}

export function storeToken(token) {
  if (!API_BASE) return Promise.resolve();
  memoryToken = token || null;
  const secure = securePlugin();
  if (secure) {
    // Never leave a copy behind in the clear.
    dropClearTextCopy();
    if (token) {
      // A Keychain WRITE that fails costs this session's persistence, not
      // the session: the in-memory copy is already live, and the next launch
      // simply asks the seller to sign in again — which is now said, not
      // discovered (sessionPersistence).
      return attempt(() => secure.set({ key: TOKEN_KEY, value: token }))
        .then(() => setPersistence("secure"), () => {
          setPersistence("memory");
          reportDegraded("refused a write");
        });
    }
    // A removal is the other way round. The token is a self-contained JWT
    // good for 30 days, and loadToken() reads it back on the next cold
    // start — so a remove that quietly failed means the app reopens signed
    // in as the person who just signed out. On a shared phone that is
    // somebody else's store, and the only symptom is that logging out did
    // not work, discovered on the next launch rather than at the time.
    //
    // So a failed removal falls back to the operation already known to work:
    // overwrite the entry with an empty value. loadToken treats a falsy
    // value as "nothing stored", which turns an unremovable credential into
    // an unusable one. If even that fails there is nothing further to try
    // from here, and it must still not raise into the logout that called it.
    return eraseSecureEntry(secure);
  }
  if (insecureStoreAllowed()) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) { /* private mode — session lasts until the page closes */ }
    return Promise.resolve();
  }
  // No secure store and not a development browser: memory only. The copy a
  // build from before the Keychain may have left is removed on the way.
  dropClearTextCopy();
  if (token) reportDegraded("is missing");
  return Promise.resolve();
}

// The server has said the session `token` carried is over: a 401 from the
// app's own routes, or /api/auth/me answering that nobody is signed in. An
// expired token used to stay in the Keychain for good, sent on every launch
// and with every request after it, because the cold-start answer ("nobody")
// never reached anything that removes it (lib/api.js now calls this).
//
// Only if it is still the token in use: a sign-in that finished while the
// refusal was on its way has stored a new one, and that one is not dead.
export function forgetToken(token) {
  if (!API_BASE || !token || memoryToken !== token) return Promise.resolve();
  return storeToken(null);
}

// "ios", "android", or "web" (the browser, and the tests).
export function nativePlatform() {
  try {
    return isNative() ? window.Capacitor.getPlatform?.() || "web" : "web";
  } catch (e) {
    return "web";
  }
}

// --- external browser -------------------------------------------------------
// Two ways out of the app, for two reasons:
//
// * A page the seller is shown (an eBay listing, Seller Hub, the privacy
//   policy) opens in the in-app browser — Safari's view controller on iOS, a
//   Custom Tab on Android — via the Browser plugin. Closing it is back in the
//   app. Never the app's own webview: on Android a link to an allowed host
//   (*.ebay.com, which the OAuth flow needs) would REPLACE the app.
//
// * A purchase (`{ system: true }`) leaves for the SYSTEM browser. Completing
//   a non-Apple checkout inside the app is a guideline 3.1.1 rejection; a link
//   out is allowed on the US storefront. window.open is that link in the
//   shell: iOS hands it to Safari, and Android to the default browser because
//   the checkout host is not one the webview may load.
//
// Returns false when nothing could open, so the caller says so instead of
// falling back to in-webview navigation — an error message beats a rejected
// binary.

// window.open as the platform made it. The native shell routes app calls to
// window.open through openExternal (see nativeShell.js) and keeps the
// original here, so a purchase can still reach the system browser.
function systemOpen() {
  return window.open?.native || window.open;
}

export async function openExternal(url, { system = false } = {}) {
  const open = systemOpen();
  if (system && isNative()) {
    try {
      // The shell answers window.open with no window even when Safari or the
      // default browser opened, so null is not a failure here; a throw is.
      open.call(window, url, "_blank");
      return true;
    } catch (e) {
      return false;
    }
  }
  if (!system) {
    try {
      const browser = window.Capacitor?.Plugins?.Browser;
      if (browser?.open) {
        await browser.open({ url });
        return true;
      }
    } catch (e) { /* fall through */ }
  }
  try {
    const w = open.call(window, url, "_blank");
    if (w) return true;
  } catch (e) { /* fall through */ }
  return false;
}

// Whether this build may offer token packs. Tokens are digital goods used in
// the app, which the stores normally require to be sold through their own
// billing; the app sells them through Stripe on the web instead.
//   The web: always (billing itself is the server's TOKENS_ENABLED).
//   The apps: only a build made to sell (THRYFT_NATIVE_PURCHASES=1, which the
//        build script turns into VITE_NATIVE_PURCHASES=1; scripts/native-
//        prepare.mjs bundleEnv). iOS may then link out on the US storefront
//        (App Store availability set to the US -- see MOBILE.md); Android only
//        under Play's external-content-links program, which is also what the
//        older VITE_ANDROID_EXTERNAL_PURCHASES=1 build switch says.
// Billing is a server flag; this is decided in the binary so that switching
// billing on cannot change what an approved build shows -- an iOS build
// reviewed with nothing to buy stays that way until a build made to sell is
// reviewed.
export function tokenPurchasesAllowed() {
  const platform = nativePlatform();
  if (platform === "web") return true;
  if (import.meta.env.VITE_NATIVE_PURCHASES === "1") return true;
  return platform === "android" && import.meta.env.VITE_ANDROID_EXTERNAL_PURCHASES === "1";
}
