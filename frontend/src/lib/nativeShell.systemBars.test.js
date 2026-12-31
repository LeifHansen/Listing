/* The system's bars follow the app's theme, not the phone's.
 *
 * The shells draw the page under the status bar and the system picks the
 * colour of the clock and battery icons: by default from the PHONE's light
 * or dark setting. A dark phone with the app on its light theme drew white
 * icons on the cream page (no clock at all), and a light phone with the
 * dark theme the reverse. installSystemBars (lib/nativeShell) tells the
 * bars the app's theme every time it changes, and on the web keeps the
 * theme-color meta on the page's background.
 *
 * The shell is a stand-in window.Capacitor, as in nativeShell.test.js; the
 * colours are checked against the real index.html and styles/tokens.css,
 * which have to agree with each other and with this module.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "..", "index.html"), "utf8");
const tokens = readFileSync(join(here, "..", "styles", "tokens.css"), "utf8");

let uninstall = () => {};

async function fresh() {
  vi.resetModules();
  return import("./nativeShell");
}

function shell(plugins) {
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => "ios", Plugins: plugins };
}

const meta = () => document.querySelector('meta[name="theme-color"]')?.getAttribute("content");
// MutationObserver callbacks run as a microtask after the change.
const observed = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  document.documentElement.className = "";
  document.head.innerHTML = "";
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  delete window.Capacitor;
  document.documentElement.className = "";
});

describe("the bars on the web", () => {
  it("the browser's bar takes the page's colour and follows the theme", async () => {
    const { installSystemBars } = await fresh();
    uninstall = installSystemBars(window);
    expect(meta()).toBe("#f8f3e7");
    document.documentElement.classList.add("dark");
    await observed();
    expect(meta()).toBe("#101a2e");
    document.documentElement.classList.remove("dark");
    await observed();
    expect(meta()).toBe("#f8f3e7");
  });

  it("asks nothing of a native plugin in a browser", async () => {
    const { installSystemBars } = await fresh();
    uninstall = installSystemBars(window);
    document.documentElement.classList.add("dark");
    await observed();
    expect(window.Capacitor).toBeUndefined();
  });
});

describe("the bars in the native shells", () => {
  it("the status bar's icons follow the app's theme: dark icons on light, light icons on dark", async () => {
    const setStyle = vi.fn(() => Promise.resolve());
    shell({ SystemBars: { setStyle } });
    const { installSystemBars } = await fresh();
    uninstall = installSystemBars(window);
    expect(setStyle).toHaveBeenLastCalledWith({ style: "LIGHT" });
    document.documentElement.classList.add("dark");
    await observed();
    expect(setStyle).toHaveBeenLastCalledWith({ style: "DARK" });
    expect(meta()).toBe("#101a2e");
  });

  it("starts on the theme the page opened with", async () => {
    document.documentElement.classList.add("dark");
    const setStyle = vi.fn(() => Promise.resolve());
    shell({ SystemBars: { setStyle } });
    const { installSystemBars } = await fresh();
    uninstall = installSystemBars(window);
    expect(setStyle).toHaveBeenCalledTimes(1);
    expect(setStyle).toHaveBeenCalledWith({ style: "DARK" });
  });

  it("says each theme once, however many other classes come and go", async () => {
    const setStyle = vi.fn(() => Promise.resolve());
    shell({ SystemBars: { setStyle } });
    const { installSystemBars } = await fresh();
    uninstall = installSystemBars(window);
    document.documentElement.classList.add("something-else");
    await observed();
    document.documentElement.classList.remove("something-else");
    await observed();
    expect(setStyle).toHaveBeenCalledTimes(1);
  });

  it("tells an older shell's StatusBar plugin too", async () => {
    const setStyle = vi.fn(() => Promise.resolve());
    shell({ StatusBar: { setStyle } });
    const { installSystemBars } = await fresh();
    uninstall = installSystemBars(window);
    expect(setStyle).toHaveBeenCalledWith({ style: "LIGHT" });
  });

  it("a shell whose plugin is missing or refuses still starts, and keeps following", async () => {
    const refuse = vi.fn(() => Promise.reject(new Error("not implemented")));
    const thrower = vi.fn(() => { throw new Error("no"); });
    shell({ SystemBars: { setStyle: refuse }, StatusBar: { setStyle: thrower } });
    const { installSystemBars } = await fresh();
    expect(() => { uninstall = installSystemBars(window); }).not.toThrow();
    document.documentElement.classList.add("dark");
    await observed();
    expect(refuse).toHaveBeenLastCalledWith({ style: "DARK" });
    expect(meta()).toBe("#101a2e");

    shell({});
    const again = await fresh();
    uninstall();
    expect(() => { uninstall = again.installSystemBars(window); }).not.toThrow();
  });

  it("stops following once uninstalled", async () => {
    const setStyle = vi.fn(() => Promise.resolve());
    shell({ SystemBars: { setStyle } });
    const { installSystemBars } = await fresh();
    installSystemBars(window)();
    document.documentElement.classList.add("dark");
    await observed();
    expect(setStyle).toHaveBeenCalledTimes(1);
  });
});

describe("the colours agree everywhere they are written", () => {
  const bgOf = (block) => block.match(/--bg:\s*(#[0-9a-f]{6})/i)?.[1].toLowerCase();

  it("the page's first paint uses the theme's own background for the browser's bar", () => {
    const light = bgOf(tokens);
    const dark = bgOf(tokens.slice(tokens.search(/\.dark\s*\{/)));
    expect(light).toBe("#f8f3e7");
    expect(dark).toBe("#101a2e");
    expect(html).toContain(`<meta name="theme-color" content="${light}" />`);
    // The pre-paint script switches it for the dark theme, inside its guard.
    const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    expect(inline).toContain(`setAttribute("content", "${dark}")`);
    expect(inline.indexOf(dark)).toBeGreaterThan(inline.indexOf("try"));
  });
});
