/* The edges of the screen: one system, measured here, read everywhere.
 *
 * Four things eat into the bottom of a phone screen — the home indicator or
 * Android's navigation bar, the app's own tab bar, a sticky action bar (the
 * publish bar), and the on-screen keyboard — and each part of the app used to
 * make its own allowance for the ones it knew about. A sticky footer that
 * knew about the home indicator but not the tab bar sat underneath it; a
 * toast that knew about neither sat under both.
 *
 * Now there is one set of numbers, kept as CSS variables on <html>
 * (declared with their defaults in styles/tokens.css):
 *
 *   --safe-top/right/bottom/left   the device's own insets. Pure CSS (env()).
 *   --keyboard-inset               how much of the bottom of the page the
 *                                  keyboard is covering. Set here.
 *   --tabbar-space                 how far up from the bottom edge the tab
 *                                  bar reaches, safe area included; 0 when
 *                                  there is no tab bar (desktop) or the
 *                                  keyboard is up. Measured from the bar.
 *   --actionbar-space              the height of whatever sticky action bar
 *                                  is on screen; 0 when none. Measured.
 *   --bottom-chrome                the larger of tab bar and keyboard: where
 *                                  "the bottom" is for anything pinned there.
 *   --topbar-space                 the height of the phone's app bar; 0 on a
 *                                  desktop and in a full-screen flow.
 *   --top-chrome                   status bar plus app bar: where "the top"
 *                                  is for anything that sticks there.
 *
 * and four ways to use them, as Tailwind spacing names:
 *
 *   bottom-chrome                  pin a sticky bar on top of the chrome
 *   pb-chrome-all                  pad a scrolling page so its last line
 *                                  clears the chrome AND the action bar
 *   top-header, scroll-mt-header   stick a bar under the status bar and the
 *                                  app bar
 *   pt-safe-top, pb-safe-bottom…   the bare device insets
 *
 * A component never adds these up for itself. It pins to `bottom-chrome`,
 * registers itself with useActionBar() if it is a sticky bar, and the page
 * underneath gets out of its way.
 *
 * The keyboard. There are two ways a webview makes room for one, and which
 * you get depends on the platform, its version and the shell's settings:
 *
 *   - it lays the keyboard OVER the page (iOS by default): the layout does
 *     not change at all, only the visual viewport shrinks, and anything
 *     pinned to the bottom is simply covered. --keyboard-inset is the
 *     covered height, and `bottom-chrome` lifts pinned bars above it.
 *   - it RESIZES the page (Android's adjustResize): the layout itself gets
 *     shorter, pinned bars ride up on their own, and the inset is 0.
 *
 * Either way <html> carries data-keyboard="open" while it is up, which is
 * what hides the tab bar: five tabs between the keyboard and the field being
 * typed in are in the way of both.
 */
import { useEffect } from "react";

// The layout viewport has to lose at least this much height, with a field
// focused, to be called a keyboard. A phone keyboard is 250px or more; a
// browser's collapsing address bar, the other thing that changes the height,
// is under 100.
const RESIZE_MEANS_KEYBOARD = 120;
// The visual viewport has to end at least this far above the layout's bottom,
// and be at least this much shorter than its width alone explains. The iOS
// accessory bar alone produces small differences; a zoomed-in view (pinch-zoom,
// or a page wider than the screen, which a phone's browser fits by widening
// the layout) is shorter in proportion to how much narrower it is.
const OVERLAP_MEANS_KEYBOARD = 60;

const TYPED_INTO = /^(INPUT|TEXTAREA|SELECT)$/;
const NOT_TYPED_INTO = /^(button|checkbox|radio|range|file|color|submit|reset|image)$/i;

/** Would focusing this element bring up a keyboard? */
export function summonsKeyboard(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (!TYPED_INTO.test(el.tagName || "")) return false;
  if (el.tagName === "SELECT") return false;
  return !NOT_TYPED_INTO.test(el.getAttribute?.("type") || "");
}

/** What the keyboard is doing, from the numbers a browser gives.
 *
 *  `layoutHeight` and `layoutWidth` are window.innerHeight and innerWidth;
 *  `baseline` the tallest the layout has been at this width; `visual` the
 *  visualViewport ({height, offsetTop, width}) or null; `typing` whether a
 *  field is focused. Pure, so the two models above can be tested without a
 *  phone. */
export function keyboardState({ layoutHeight, layoutWidth, baseline, visual, typing }) {
  const overlap = visual
    ? Math.max(0, Math.round(layoutHeight - visual.height - visual.offsetTop))
    : 0;
  // A view narrower than the layout is zoomed in on it, and shorter by the
  // same proportion without any keyboard. At 200% text on a 320px phone a
  // word too long for its card widens the layout to 358px, and the 68px
  // that cost was taken for a keyboard: the tab bar went, on Home.
  const zoom = visual?.width > 0 && layoutWidth > 0 ? layoutWidth / visual.width : 1;
  const unexplained = visual ? layoutHeight / zoom - visual.height : 0;
  if (overlap >= OVERLAP_MEANS_KEYBOARD && unexplained >= OVERLAP_MEANS_KEYBOARD) {
    return { open: true, inset: overlap };
  }
  const lost = baseline - layoutHeight;
  if (typing && lost >= RESIZE_MEANS_KEYBOARD) return { open: true, inset: 0 };
  return { open: false, inset: 0 };
}

/** Start measuring. Call once, before the first render. Returns an
 *  uninstaller (for tests). Harmless on a desktop: the numbers stay 0. */
export function installViewport(win = window) {
  const doc = win.document;
  const root = doc.documentElement;
  const visual = win.visualViewport || null;
  let baseline = win.innerHeight;
  let width = win.innerWidth;
  // The Keyboard plugin, where the shell has it, announces the keyboard
  // before the viewport has moved. null = no announcement to go on.
  let announced = null;
  let frame = 0;

  const apply = () => {
    frame = 0;
    const layoutHeight = win.innerHeight;
    // A rotation changes what "full height" means; start again.
    if (win.innerWidth !== width) {
      width = win.innerWidth;
      baseline = layoutHeight;
    }
    const typing = summonsKeyboard(doc.activeElement);
    // The height with nothing focused IS the keyboard-less height, whatever
    // it was before (a desktop window dragged shorter is not a keyboard).
    // With a field focused it can only be corrected upwards.
    if (!typing || layoutHeight > baseline) baseline = layoutHeight;
    const state = keyboardState({ layoutHeight, layoutWidth: win.innerWidth, baseline, visual, typing });
    const open = announced == null ? state.open : announced || state.open;
    root.style.setProperty("--keyboard-inset", `${state.inset}px`);
    if (open) root.setAttribute("data-keyboard", "open");
    else root.removeAttribute("data-keyboard");
  };
  const measure = () => {
    if (frame) return;
    frame = win.requestAnimationFrame ? win.requestAnimationFrame(apply) : win.setTimeout(apply, 0);
  };
  const willShow = () => { announced = true; measure(); };
  const didHide = () => { announced = null; measure(); };
  const willHide = () => { announced = false; measure(); };

  visual?.addEventListener("resize", measure);
  visual?.addEventListener("scroll", measure);
  win.addEventListener("resize", measure);
  win.addEventListener("orientationchange", measure);
  doc.addEventListener("focusin", measure);
  doc.addEventListener("focusout", measure);
  win.addEventListener("keyboardWillShow", willShow);
  win.addEventListener("keyboardDidShow", willShow);
  win.addEventListener("keyboardWillHide", willHide);
  win.addEventListener("keyboardDidHide", didHide);
  apply();

  return () => {
    if (frame) (win.cancelAnimationFrame || win.clearTimeout)(frame);
    visual?.removeEventListener("resize", measure);
    visual?.removeEventListener("scroll", measure);
    win.removeEventListener("resize", measure);
    win.removeEventListener("orientationchange", measure);
    doc.removeEventListener("focusin", measure);
    doc.removeEventListener("focusout", measure);
    win.removeEventListener("keyboardWillShow", willShow);
    win.removeEventListener("keyboardDidShow", willShow);
    win.removeEventListener("keyboardWillHide", willHide);
    win.removeEventListener("keyboardDidHide", didHide);
    root.style.removeProperty("--keyboard-inset");
    root.removeAttribute("data-keyboard");
  };
}

// --- chrome that reports its own size ---------------------------------------
//
// The tab bar and the sticky action bars are the only two things that know
// how tall they are: their text follows the type scale, the tab bar sits on
// the device's safe area, and an action bar grows a second row when its
// buttons wrap. So they measure themselves and publish the number, and
// nothing else has to guess.

const bars = new Map();     // variable name -> Map(element -> px)

function publish(name) {
  const sizes = bars.get(name);
  let max = 0;
  if (sizes) for (const px of sizes.values()) max = Math.max(max, px);
  const root = document.documentElement;
  if (max > 0) root.style.setProperty(name, `${max}px`);
  else root.style.removeProperty(name);
}

function report(name, el, measure) {
  if (!bars.has(name)) bars.set(name, new Map());
  const sizes = bars.get(name);
  const update = () => {
    const px = Math.max(0, Math.round(measure(el)));
    if (sizes.get(el) === px) return;
    sizes.set(el, px);
    publish(name);
  };
  update();
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
  observer?.observe(el);
  window.addEventListener("resize", update);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", update);
    sizes.delete(el);
    publish(name);
  };
}

// Hidden (display: none, as the tab bar is on a desktop) measures as nothing.
const shown = (el) => el.getClientRects().length > 0;

/** For the tab bar: publish how far up from the bottom edge it reaches. */
export function useTabBar(ref) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    return report("--tabbar-measured", el, (node) => (shown(node)
      ? window.innerHeight - node.getBoundingClientRect().top : 0));
  }, [ref]);
}

/** For the phone's app bar: publish its height, so bars that stick to the
 *  top of a page stick underneath it. */
export function useTopBar(ref) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    return report("--topbar-measured", el, (node) => (shown(node)
      ? node.getBoundingClientRect().height : 0));
  }, [ref]);
}

// How many full-screen flows are open right now. More than one screen can
// ask (the shell for the editor, a screen for its own flow), and the first to
// close must not bring the bars back over one that is still open.
let immersiveFlows = 0;

/** A full-screen flow is open: on a phone the tab bar and the app bar step
 *  aside (`immersive:` in styles/tokens.css) and give their space back. One
 *  flag on <html>, so it is the stylesheet that decides what "aside" means
 *  in each shell -- the desktop's sidebar ignores it. The flag stays while
 *  any flow that asked for it is open. */
export function useImmersive(active) {
  useEffect(() => {
    if (!active) return undefined;
    const root = document.documentElement;
    immersiveFlows += 1;
    root.setAttribute("data-nav", "hidden");
    return () => {
      immersiveFlows = Math.max(0, immersiveFlows - 1);
      if (immersiveFlows === 0) root.removeAttribute("data-nav");
    };
  }, [active]);
}

/** For a sticky action bar pinned with `bottom-chrome`: publish its height,
 *  so the page underneath pads itself clear. Two bars on screen at once
 *  publish the taller. */
export function useActionBar(ref, active = true) {
  useEffect(() => {
    const el = ref.current;
    if (!el || !active) return undefined;
    return report("--actionbar-space", el, (node) => (shown(node)
      ? node.getBoundingClientRect().height : 0));
  }, [ref, active]);
}
