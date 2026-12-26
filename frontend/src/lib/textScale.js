/* The phone's text-size setting, handed to the stylesheet.
 *
 * Someone who has set "Larger Text" on an iPhone, or moved Android's font
 * size slider, has told the system how large text needs to be for them to
 * read it. A native app honours that without being asked. A web page inside a
 * webview does not: iOS ignores Dynamic Type for web content entirely, and
 * Android scales the page's text behind its back, with no way for a layout to
 * know it happened.
 *
 * So the type scale (styles/tokens.css) multiplies every size by one CSS
 * variable, --ts, and this file is what sets it:
 *
 *   iOS      WebKit resolves `font: -apple-system-body` to the Dynamic Type
 *            body size — 17px at the default setting, 14 at the smallest, 53
 *            at the largest accessibility size. Measured against 17, that is
 *            the scale. No plugin, and synchronous, so it is in place before
 *            the first paint.
 *
 *   Android  The font scale comes from the TextZoom plugin. The webview has
 *            already applied that same scale to the page by the time this
 *            runs, so it is told to stop (zoom back to 100%) in the same
 *            breath as --ts takes over — the text ends up the size it was,
 *            but now the stylesheet knows. Without the plugin (a shell built
 *            before it was added) nothing changes: the webview goes on
 *            scaling on its own, as it always has.
 *
 *   Web      Nothing. Browsers have their own zoom and their own default
 *            size, and every size here is in rem so both already work.
 *
 * Text grows; nothing else does. A 390pt-wide screen keeps 390pt of layout,
 * so a seller at 200% gets large type on a screen that still fits its
 * controls, rather than a desktop page squeezed into a third of the width.
 *
 * Past BIG_TEXT_FROM the root element also carries `data-bigtext`, which the
 * `bigtext:` variant reads. That is for the handful of places where larger
 * type needs a different LAYOUT rather than just more room: a row of three
 * buttons that has to become a column, a label that has to be allowed to
 * wrap.
 */
import { isNative, nativePlatform } from "@/lib/platform";

// The range honoured. iOS goes to 3.1x at its largest accessibility size and
// nothing with a tab bar is usable there; 2x is what WCAG 1.4.4 asks for and
// what Android's own slider stops at.
export const MIN_SCALE = 0.85;
export const MAX_SCALE = 2;
// From here on, layouts are told (data-bigtext). iOS's largest ordinary size
// is 1.35x; everything above is an accessibility size.
export const BIG_TEXT_FROM = 1.3;

// Dynamic Type's body size at the default ("Large") setting.
const APPLE_BODY_DEFAULT_PX = 17;

/** A usable scale from whatever a platform reported: a number in the
 *  honoured range, or 1 for anything that is not a number at all. */
export function clampScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(n * 100) / 100));
}

/** iOS: the Dynamic Type scale, or null where it cannot be read.
 *
 *  The support check is the point of it. An engine that does not know the
 *  keyword drops the declaration, the probe inherits the page's 16px, and
 *  16/17 would be reported as a text-size preference nobody set. */
export function appleBodyScale(win = window) {
  try {
    if (!win.CSS?.supports?.("font", "-apple-system-body")) return null;
    const doc = win.document;
    const probe = doc.createElement("span");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = "font:-apple-system-body;position:absolute;"
      + "visibility:hidden;pointer-events:none";
    doc.documentElement.appendChild(probe);
    const px = parseFloat(win.getComputedStyle(probe).fontSize);
    probe.remove();
    return px > 0 ? px / APPLE_BODY_DEFAULT_PX : null;
  } catch (e) {
    return null;
  }
}

/** Put a scale on the page. Returns the scale actually applied. */
export function applyTextScale(value, doc = document) {
  const scale = clampScale(value);
  const root = doc.documentElement;
  // No inline style at the default: the stylesheet's own `--ts: 1` stands,
  // and the web build's <html> is byte-for-byte what it always was.
  if (scale === 1) root.style.removeProperty("--ts");
  else root.style.setProperty("--ts", String(scale));
  root.toggleAttribute("data-bigtext", scale >= BIG_TEXT_FROM);
  return scale;
}

/** Start following the system's text size. Call once, before the first
 *  render. A no-op on the web. Returns an uninstaller (for tests). */
export function installTextScale(win = window) {
  if (!isNative()) return () => {};
  const doc = win.document;
  const platform = nativePlatform();
  let stopped = false;

  const read = async () => {
    if (platform === "ios") {
      const scale = appleBodyScale(win);
      if (scale != null) applyTextScale(scale, doc);
      return;
    }
    const zoom = win.Capacitor?.Plugins?.TextZoom;
    if (!zoom?.getPreferred || !zoom?.set) return;
    try {
      const { value } = await zoom.getPreferred();
      // Order matters: only once the webview has agreed to stop scaling may
      // the stylesheet start, or the text is scaled twice.
      await zoom.set({ value: 1 });
      if (!stopped) applyTextScale(value, doc);
    } catch (e) { /* the webview keeps scaling on its own */ }
  };

  read();

  // The setting can change while the app is in the background: Control
  // Centre on iOS has a text-size slider one swipe away. Read it again every
  // time the app comes back.
  const onVisible = () => {
    if (doc.visibilityState === "visible") read();
  };
  doc.addEventListener("visibilitychange", onVisible);
  let listener = null;
  const app = win.Capacitor?.Plugins?.App;
  if (app?.addListener) {
    listener = Promise.resolve(app.addListener("resume", read)).catch(() => null);
  }

  return () => {
    stopped = true;
    doc.removeEventListener("visibilitychange", onVisible);
    listener?.then((l) => l?.remove?.());
  };
}
