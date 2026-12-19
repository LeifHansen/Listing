/* The OS text-size bridge.
 *
 * Like the rest of the native shell this cannot be clicked through in CI, so
 * the rules are pinned against a stand-in for the runtime (window.Capacitor)
 * and for the one thing WebKit does that jsdom does not: resolve
 * `font: -apple-system-body` to the Dynamic Type body size.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let uninstall = () => {};

function shell(platform, plugins = {}) {
  globalThis.window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => platform,
    Plugins: plugins,
  };
}

async function fresh() {
  vi.resetModules();
  return import("./textScale");
}

// WebKit on iOS: the keyword is supported and resolves to `px`.
function dynamicType(px) {
  const realSupports = window.CSS?.supports;
  const realComputed = window.getComputedStyle;
  window.CSS = { ...(window.CSS || {}), supports: (prop, value) =>
    prop === "font" && value === "-apple-system-body" };
  window.getComputedStyle = (el) => (/apple-system-body/.test(el.style?.cssText || "")
    ? { fontSize: `${px}px` } : realComputed.call(window, el));
  return () => {
    window.getComputedStyle = realComputed;
    if (realSupports) window.CSS.supports = realSupports; else delete window.CSS;
  };
}

const root = () => document.documentElement;
const settle = () => new Promise((r) => setTimeout(r, 0));

let restore = () => {};

beforeEach(() => {
  root().removeAttribute("style");
  root().removeAttribute("data-bigtext");
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  restore();
  restore = () => {};
  delete globalThis.window.Capacitor;
});

describe("clampScale", () => {
  it("keeps a sensible scale and rounds it", async () => {
    const { clampScale } = await fresh();
    expect(clampScale(1.176)).toBe(1.18);
    expect(clampScale(1)).toBe(1);
  });

  it("stops at the ends of the honoured range", async () => {
    const { clampScale, MIN_SCALE, MAX_SCALE } = await fresh();
    expect(clampScale(3.12)).toBe(MAX_SCALE);
    expect(clampScale(0.5)).toBe(MIN_SCALE);
  });

  it("reads anything that is not a size as no preference", async () => {
    const { clampScale } = await fresh();
    for (const junk of [undefined, null, "", "big", NaN, 0, -2, Infinity]) {
      expect(clampScale(junk)).toBe(1);
    }
  });
});

describe("applyTextScale", () => {
  it("sets --ts and marks large text for layouts", async () => {
    const { applyTextScale } = await fresh();
    expect(applyTextScale(1.5)).toBe(1.5);
    expect(root().style.getPropertyValue("--ts")).toBe("1.5");
    expect(root().hasAttribute("data-bigtext")).toBe(true);
  });

  it("leaves the element untouched at the default size", async () => {
    const { applyTextScale } = await fresh();
    applyTextScale(1.5);
    applyTextScale(1);
    expect(root().style.getPropertyValue("--ts")).toBe("");
    expect(root().hasAttribute("data-bigtext")).toBe(false);
  });

  it("does not call slightly larger text large", async () => {
    const { applyTextScale } = await fresh();
    applyTextScale(1.12);
    expect(root().style.getPropertyValue("--ts")).toBe("1.12");
    expect(root().hasAttribute("data-bigtext")).toBe(false);
  });
});

describe("on the web", () => {
  it("does nothing: the browser's own zoom is the text-size setting", async () => {
    restore = dynamicType(28);
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    await settle();
    expect(root().style.getPropertyValue("--ts")).toBe("");
  });
});

describe("in the iOS app", () => {
  it("reads Dynamic Type before the first paint", async () => {
    shell("ios");
    restore = dynamicType(23);               // xxxLarge
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    // Synchronously: no await between install and the assertion.
    expect(root().style.getPropertyValue("--ts")).toBe("1.35");
    expect(root().hasAttribute("data-bigtext")).toBe(true);
  });

  it("caps the accessibility sizes at 2x", async () => {
    shell("ios");
    restore = dynamicType(53);               // AX5
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    expect(root().style.getPropertyValue("--ts")).toBe("2");
  });

  it("follows a change made while the app was in the background", async () => {
    shell("ios");
    restore = dynamicType(17);
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    expect(root().style.getPropertyValue("--ts")).toBe("");
    restore();
    restore = dynamicType(28);               // AX1, set from Control Centre
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(root().style.getPropertyValue("--ts")).toBe("1.65");
  });

  it("reports nothing where the keyword is not understood", async () => {
    // Not WebKit: the declaration is dropped and the probe inherits 16px.
    // 16/17 must not be read as a text-size preference. (Stubbed rather than
    // left to jsdom, whose CSS.supports says yes to anything.)
    const real = window.CSS;
    window.CSS = { supports: () => false };
    restore = () => { window.CSS = real; };
    const { appleBodyScale } = await fresh();
    expect(appleBodyScale()).toBe(null);
  });

  it("reports nothing where there is no CSS.supports to ask", async () => {
    const real = window.CSS;
    delete window.CSS;
    restore = () => { window.CSS = real; };
    const { appleBodyScale } = await fresh();
    expect(appleBodyScale()).toBe(null);
  });
});

describe("in the Android app", () => {
  function textZoom(preferred) {
    return {
      getPreferred: vi.fn(async () => ({ value: preferred })),
      set: vi.fn(async () => {}),
    };
  }

  it("takes the font scale over from the webview", async () => {
    const zoom = textZoom(1.5);
    shell("android", { TextZoom: zoom });
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    await settle();
    // The webview is told to stop scaling, and only then does --ts start.
    expect(zoom.set).toHaveBeenCalledWith({ value: 1 });
    expect(root().style.getPropertyValue("--ts")).toBe("1.5");
    expect(root().hasAttribute("data-bigtext")).toBe(true);
  });

  it("does not scale twice when the webview cannot be told to stop", async () => {
    const zoom = textZoom(1.5);
    zoom.set = vi.fn(async () => { throw new Error("no webview"); });
    shell("android", { TextZoom: zoom });
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    await settle();
    expect(root().style.getPropertyValue("--ts")).toBe("");
  });

  it("leaves the webview scaling on its own in a shell without the plugin", async () => {
    shell("android", {});
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    await settle();
    expect(root().style.getPropertyValue("--ts")).toBe("");
  });

  it("reads the setting again when the app comes back", async () => {
    const zoom = textZoom(1);
    let resume = null;
    const app = { addListener: vi.fn((name, fn) => { resume = fn; return { remove() {} }; }) };
    shell("android", { TextZoom: zoom, App: app });
    const { installTextScale } = await fresh();
    uninstall = installTextScale();
    await settle();
    expect(app.addListener).toHaveBeenCalledWith("resume", expect.any(Function));
    zoom.getPreferred = vi.fn(async () => ({ value: 1.3 }));
    await resume();
    expect(root().style.getPropertyValue("--ts")).toBe("1.3");
  });
});
