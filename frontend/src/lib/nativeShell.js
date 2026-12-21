/* What the app does differently inside the native shell — and only there.
 *
 * The web build runs in a browser, which already knows what a link in a new
 * tab is. The Capacitor shell is one webview with no such thing, so this
 * file supplies it. Every piece is a no-op on the web.
 *
 * Links. A link that opens a new tab (target="_blank") or leaves for another
 * site, and any window.open from app code, goes to the in-app browser through
 * openExternal. In the webview itself it would do the wrong thing: on Android
 * a link to *.ebay.com — a host the webview must be allowed for eBay's sign-in
 * — loads in place and REPLACES the app, with nothing to come back to. A
 * click a component already handled (SiteLink calls preventDefault) is left
 * alone, and eBay's sign-in is a location change, not a link, so it still
 * runs in the webview as the OAuth flow needs.
 *
 * Back (Android). The hardware button arrives as a Capacitor event, not a
 * popstate, so it is handed to the same chain the browser's Back runs (an
 * open dialog, the screen's own back, the previous screen — see lib/back).
 * With nowhere left to go, the app goes to the background, as Android apps
 * do — never quit from the middle of a screen.
 *
 * The system's bars (installSystemBars, which also runs on the web). The
 * shells draw the page under the status bar, and the clock and battery are
 * drawn in whatever colour the SYSTEM thinks fits: by default the phone's
 * own light or dark setting. A seller with a dark phone who picked the
 * light theme in the app got white status icons on a cream page — no clock
 * at all — and the reverse in the other case. So the bars follow the app's
 * theme instead, every time it changes. On the web the same colour goes in
 * the theme-color meta, which tints Android Chrome's address bar and an
 * installed web app's status bar.
 */
import { isNative, nativePlatform, openExternal } from "@/lib/platform";
import { handleBack } from "@/lib/back";

/** The absolute http(s) URL a link leaves the app for, or null when the
 *  link stays inside it. */
export function leavingUrl(href, { target = "", origin }) {
  let url;
  try {
    url = new URL(href, origin);
  } catch (e) {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (target === "_blank" || url.origin !== origin) return url.href;
  return null;
}

/** Wire the shell's behaviour into the page. Call once, before the first
 *  render. Returns an uninstaller (for tests). */
export function installNativeShell(win = window) {
  if (!isNative()) return () => {};
  const doc = win.document;
  const origin = win.location.origin;

  const onClick = (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const link = e.target?.closest?.("a[href]");
    if (!link) return;
    const url = leavingUrl(link.getAttribute("href"), { target: link.target, origin });
    if (!url) return;
    e.preventDefault();
    openExternal(url);
  };
  doc.addEventListener("click", onClick);

  const original = win.open;
  const routed = (href, ...rest) => {
    const url = href && leavingUrl(String(href), { target: "_blank", origin });
    if (!url) return original.call(win, href, ...rest);
    openExternal(url);
    return null;
  };
  // openExternal({ system: true }) still needs the real one for a purchase.
  routed.native = original;
  win.open = routed;

  let listener = null;
  const app = win.Capacitor?.Plugins?.App;
  if (nativePlatform() === "android" && app?.addListener) {
    listener = Promise.resolve(app.addListener("backButton", () => {
      if (!handleBack(doc)) app.minimizeApp?.();
    })).catch(() => null);
  }

  return () => {
    doc.removeEventListener("click", onClick);
    win.open = original;
    listener?.then((l) => l?.remove?.());
  };
}

// The page's own background in each theme (styles/tokens.css, --bg), for
// a document whose stylesheet has not loaded yet.
const PAGE = { light: "#f8f3e7", dark: "#101a2e" };

/** Keep the system's bars on the app's theme: the theme-color meta on the
 *  web and in the shells, and the bars' content style in the shells (dark
 *  icons on the light theme, light icons on the dark one). Follows the
 *  `dark` class on <html>, which is the theme. Call once, before the first
 *  render. Returns an uninstaller (for tests). */
export function installSystemBars(win = window) {
  const doc = win.document;
  const root = doc.documentElement;
  let shown = null;
  const apply = () => {
    const dark = root.classList.contains("dark");
    if (dark === shown) return;
    shown = dark;
    let colour = "";
    try {
      colour = win.getComputedStyle(root).getPropertyValue("--bg").trim();
    } catch (e) { /* no styles yet: the constant below */ }
    let meta = doc.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = doc.createElement("meta");
      meta.setAttribute("name", "theme-color");
      doc.head.appendChild(meta);
    }
    meta.setAttribute("content", colour || (dark ? PAGE.dark : PAGE.light));
    if (!isNative()) return;
    // "DARK" is light content for a dark background (Capacitor's naming).
    const style = dark ? "DARK" : "LIGHT";
    const plugins = win.Capacitor?.Plugins || {};
    // SystemBars is Capacitor 8's own; StatusBar is the older plugin, used
    // if a build ever carries it. Neither may refuse the app its start.
    for (const bars of [plugins.SystemBars, plugins.StatusBar]) {
      try {
        Promise.resolve(bars?.setStyle?.({ style })).catch(() => {});
      } catch (e) { /* the system's default stays */ }
    }
  };
  apply();
  const Observer = win.MutationObserver;
  if (!Observer) return () => {};
  const watch = new Observer(apply);
  watch.observe(root, { attributes: true, attributeFilter: ["class"] });
  return () => watch.disconnect();
}
