/* Connecting a marketplace from the app tells the server which app it is.
 *
 * The iOS shell serves its pages from capacitor://localhost and the Android
 * shell from https://localhost, but the server sent every native connect
 * flow back to one configured origin. On the platform that origin was not,
 * the seller finished eBay's sign-in and was left on "All done — heading
 * back to the app…" with a button that did nothing. Saying which shell the
 * request came from lets the server pick the right way home without
 * guessing (a server that reads it must map the value to a fixed origin
 * and never echo it back).
 *
 * jsdom cannot navigate, so this reads the address startConnect sends the
 * webview to rather than watching it go there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

async function connectUrlOn(platform) {
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => platform,
    Plugins: {},
  };
  vi.resetModules();
  vi.stubEnv("VITE_API_BASE", "https://api.example.test");
  const { connectUrl } = await import("./api.js");
  return new URL(connectUrl("/api/ebay/connect", "t 1"));
}

afterEach(() => {
  vi.unstubAllEnvs();
  delete window.Capacitor;
});

describe("starting a marketplace connect in the app", () => {
  it.each(["ios", "android"])("says the %s shell, beside the ticket", async (platform) => {
    const url = await connectUrlOn(platform);

    expect(url.origin).toBe("https://api.example.test");
    expect(url.pathname).toBe("/api/ebay/connect");
    expect(url.searchParams.get("ticket")).toBe("t 1");
    expect(url.searchParams.get("native")).toBe("1");
    expect(url.searchParams.get("shell")).toBe(platform);
  });
});
