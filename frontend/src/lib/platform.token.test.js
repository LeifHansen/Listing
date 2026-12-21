/* Logging out has to take the credential with it, on the native build too.
 *
 * On the web the session is an httponly cookie the server sets and clears;
 * this module keeps no token there at all. In the Capacitor shell it lives in
 * the **Keychain**, and `storeToken(null)` asks the plugin to remove it
 * fire-and-forget:
 *
 *     Promise.resolve(done).catch(() => {});
 *
 * The comment above that line explains the trade for a WRITE — "a Keychain
 * write that fails costs this session's persistence, not the session" — and it
 * is right. The same line also handles the REMOVE, where the trade is the
 * other way round: a removal that fails leaves a valid 30-day JWT in the
 * Keychain, `loadToken()` reads it back on the next cold start, and the app
 * opens signed in as the person who just signed out. On a shared phone that is
 * somebody else's store, and the only symptom is that logging out did not
 * work — discovered by reopening the app, not at the time.
 *
 * The fallback is the operation already known to work: overwrite the key with
 * an empty value. `loadToken` already treats a falsy value as "nothing
 * stored", so an unremovable entry becomes an unusable one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY_PATTERN = /token/i;
const CLEAR_TEXT_KEY = "thryft-session-token";

// What the crash feed was told. Hoisted so the module platform.js loads
// lazily is this stand-in however many fresh copies of platform.js a test
// imports.
const reports = vi.hoisted(() => []);
vi.mock("@/lib/clientErrors", () => ({
  reportClientError: (kind, error) => { reports.push({ kind, message: error.message }); },
}));

function nativeShell(plugin, platform = "ios") {
  globalThis.window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => platform,
    Plugins: plugin ? { SecureStoragePlugin: plugin } : {},
  };
}

async function freshPlatform() {
  vi.resetModules();
  vi.stubEnv("VITE_API_BASE", "https://api.example.test");
  return import("./platform");
}

beforeEach(() => {
  localStorage.clear();
  reports.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete globalThis.window.Capacitor;
});

describe("signing out of the native shell", () => {
  let calls;
  let plugin;

  beforeEach(() => {
    // An install that has been used: someone signed in on it before.
    localStorage.setItem("thryft-installed", "1");
    calls = [];
    plugin = {
      set: vi.fn((a) => { calls.push(["set", a]); return Promise.resolve(); }),
      get: vi.fn(() => Promise.resolve({ value: "old-token" })),
      remove: vi.fn((a) => { calls.push(["remove", a]); return Promise.resolve(); }),
    };
  });

  it("removes the stored credential", async () => {
    nativeShell(plugin);
    const platform = await freshPlatform();
    await platform.storeToken(null);
    expect(plugin.remove).toHaveBeenCalled();
    expect(plugin.remove.mock.calls[0][0].key).toMatch(KEY_PATTERN);
  });

  it("blanks the entry when the Keychain refuses to remove it", async () => {
    plugin.remove = vi.fn(() => Promise.reject(new Error("keychain error -25300")));
    nativeShell(plugin);
    const platform = await freshPlatform();

    await platform.storeToken(null);

    const blanked = plugin.set.mock.calls.find(([a]) => !a.value);
    expect(blanked, "a removal that failed left the credential readable").toBeTruthy();
    expect(blanked[0].key).toMatch(KEY_PATTERN);
  });

  it("does not blank anything when the removal worked", async () => {
    nativeShell(plugin);
    const platform = await freshPlatform();
    await platform.storeToken(null);
    expect(plugin.set).not.toHaveBeenCalled();
  });

  it("still refuses to raise into the caller", async () => {
    // Logging out must not fail because the Keychain is unhappy; the
    // in-memory copy is already gone by then either way.
    plugin.remove = vi.fn(() => Promise.reject(new Error("boom")));
    plugin.set = vi.fn(() => Promise.reject(new Error("also boom")));
    nativeShell(plugin);
    const platform = await freshPlatform();

    await expect(platform.storeToken(null)).resolves.toBeUndefined();
    expect(platform.storedToken()).toBe(null);
  });

  it("still stores a token on sign-in", async () => {
    nativeShell(plugin);
    const platform = await freshPlatform();
    await platform.storeToken("fresh-token");
    expect(plugin.set).toHaveBeenCalled();
    expect(plugin.set.mock.calls[0][0].value).toBe("fresh-token");
    expect(platform.storedToken()).toBe("fresh-token");
  });

  it("leaves a blanked entry unusable on the next cold start", async () => {
    // The whole point, from the other end: what the next launch reads.
    nativeShell({
      ...plugin,
      get: vi.fn(() => Promise.resolve({ value: "" })),
    });
    const platform = await freshPlatform();
    await platform.tokenReady();
    expect(platform.storedToken()).toBe(null);
  });
});

/* The token never sits in the clear on a phone.
 *
 * localStorage inside the shell is an ordinary file in the app container: it
 * travels in device backups and the passcode does not protect it, and the
 * token is 30 days of the seller's eBay-connected store. platform.js used to
 * fall back to it whenever the secure-storage plugin was missing (a build
 * made without `cap sync`) or refused a write, and kept a legacy copy there
 * when moving it into the Keychain failed — silently, because the app went on
 * working. The rule now: secure storage or memory for this launch, never
 * localStorage, and say so.
 *
 * These run with `import.meta.env.DEV === true` (vitest's default), which is
 * the point: even a development build may not do this inside the shell.
 */
for (const platform of ["ios", "android"]) {
  describe(`the session token on ${platform}`, () => {
    it("is kept in memory only when the secure store is missing", async () => {
      nativeShell(null, platform);
      const p = await freshPlatform();

      await p.storeToken("fresh-token");

      expect(p.storedToken()).toBe("fresh-token");
      expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
    });

    it("is never read back from the clear when the secure store is missing, and the copy is deleted", async () => {
      localStorage.setItem(CLEAR_TEXT_KEY, "old-clear-text-token");
      nativeShell(null, platform);
      const p = await freshPlatform();

      await p.tokenReady();

      expect(p.storedToken()).toBe(null);
      expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
    });

    it("moves a token left by an older build into the secure store and deletes the clear copy", async () => {
      localStorage.setItem(CLEAR_TEXT_KEY, "legacy-token");
      const plugin = {
        get: vi.fn(() => Promise.reject(new Error("Item with given key does not exist"))),
        set: vi.fn(() => Promise.resolve()),
        remove: vi.fn(() => Promise.resolve()),
      };
      nativeShell(plugin, platform);
      const p = await freshPlatform();

      await p.tokenReady();

      expect(plugin.set).toHaveBeenCalledWith({ key: CLEAR_TEXT_KEY, value: "legacy-token" });
      expect(p.storedToken()).toBe("legacy-token");
      expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
    });

    it("deletes the clear copy even when the secure store refuses to take it", async () => {
      localStorage.setItem(CLEAR_TEXT_KEY, "legacy-token");
      let onDiskDuringWrite;
      nativeShell({
        get: vi.fn(() => Promise.reject(new Error("Item with given key does not exist"))),
        set: vi.fn(() => {
          onDiskDuringWrite = localStorage.getItem(CLEAR_TEXT_KEY);
          return Promise.reject(new Error("errSecInteractionNotAllowed"));
        }),
        remove: vi.fn(() => Promise.resolve()),
      }, platform);
      const p = await freshPlatform();

      await p.tokenReady();

      // Still signed in for this launch, from memory...
      expect(p.storedToken()).toBe("legacy-token");
      // ...and the clear copy was gone before the write was even tried.
      expect(onDiskDuringWrite).toBe(null);
      expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
    });

    it("stays in memory, not in the clear, when the secure store refuses a sign-in's write", async () => {
      nativeShell({
        get: vi.fn(() => Promise.resolve({ value: "" })),
        set: vi.fn(() => Promise.reject(new Error("Keystore unavailable"))),
        remove: vi.fn(() => Promise.resolve()),
      }, platform);
      const p = await freshPlatform();

      await p.storeToken("fresh-token");

      expect(p.storedToken()).toBe("fresh-token");
      expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
    });

    it("survives a bridge that throws instead of rejecting", async () => {
      nativeShell({
        get: vi.fn(() => { throw new Error("plugin not implemented"); }),
        set: vi.fn(() => { throw new Error("plugin not implemented"); }),
        remove: vi.fn(() => { throw new Error("plugin not implemented"); }),
      }, platform);
      const p = await freshPlatform();

      await expect(p.tokenReady()).resolves.toBeUndefined();
      await expect(p.storeToken("fresh-token")).resolves.toBeUndefined();
      await expect(p.storeToken(null)).resolves.toBeUndefined();
      expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
    });
  });
}

describe("a browser build that talks to a remote server", () => {
  it("may keep the token in localStorage while it is a development build", async () => {
    vi.stubEnv("DEV", true);
    const p = await freshPlatform();

    await p.storeToken("dev-token");

    expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe("dev-token");
    expect(p.sessionPersistence()).toBe("dev");
  });

  it("may not once it is a production build", async () => {
    vi.stubEnv("DEV", false);
    const p = await freshPlatform();

    await p.storeToken("prod-token");

    expect(p.storedToken()).toBe("prod-token");
    expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
  });

  it("does not read one back once it is a production build", async () => {
    localStorage.setItem(CLEAR_TEXT_KEY, "left-over");
    vi.stubEnv("DEV", false);
    const p = await freshPlatform();

    await p.tokenReady();

    expect(p.storedToken()).toBe(null);
    expect(localStorage.getItem(CLEAR_TEXT_KEY)).toBe(null);
  });
});

/* A session that will not survive closing the app is said, not discovered.
 *
 * Keeping the token in memory is the safe answer to a missing or refusing
 * secure store, and its cost is that the seller signs in again on the next
 * launch. Without a way to know, that looks like the app forgetting them at
 * random. sessionPersistence() is the answer a screen can show, and
 * onSessionPersistence() the moment it changes; the owner hears about a
 * native build without its secure store through the crash feed, once.
 */
describe("how the session is kept", () => {
  it("is the cookie on the web build, where no token is held", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_API_BASE", "");
    const p = await import("./platform");

    expect(p.sessionPersistence()).toBe("cookie");
  });

  it("is the secure store when the plugin is there and takes the write", async () => {
    nativeShell({
      get: vi.fn(() => Promise.resolve({ value: "" })),
      set: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
    });
    const p = await freshPlatform();

    await p.storeToken("fresh-token");

    expect(p.sessionPersistence()).toBe("secure");
  });

  it("is memory, said before anyone signs in, when the secure store is missing", async () => {
    nativeShell(null, "android");
    const p = await freshPlatform();

    expect(p.sessionPersistence()).toBe("memory");
  });

  it("turns to memory when the secure store refuses the write, and tells whoever listens", async () => {
    nativeShell({
      get: vi.fn(() => Promise.resolve({ value: "" })),
      set: vi.fn(() => Promise.reject(new Error("errSecInteractionNotAllowed"))),
      remove: vi.fn(() => Promise.resolve()),
    });
    const p = await freshPlatform();
    const heard = [];
    p.onSessionPersistence((state) => heard.push(state));

    await p.storeToken("fresh-token");

    expect(p.sessionPersistence()).toBe("memory");
    expect(heard).toEqual(["memory"]);
  });

  it("tells the owner once that a native build has no secure store", async () => {
    nativeShell(null, "android");
    const p = await freshPlatform();

    await p.tokenReady();
    await p.storeToken("fresh-token");
    await p.storeToken("another-token");
    await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0));

    expect(reports).toHaveLength(1);
    expect(reports[0].kind).toBe("secure-storage");
    expect(reports[0].message).toMatch(/android/);
    // The report names the failure, never the credential.
    expect(reports[0].message).not.toMatch(/fresh-token|another-token/);
  });
});

/* A reinstall starts signed out.
 *
 * iOS keeps Keychain items after the app is deleted, so a reinstall inside
 * the token's 30 days opened signed in as whoever used the phone last: on a
 * phone that changed hands, somebody else's store. localStorage goes with
 * the app, so a launch that finds none of the app's own keys there is a
 * fresh install, and the Keychain's entry belongs to a previous one. An
 * install that has run before must keep its session, including the first
 * launch of the update that brings this in.
 */
describe("the first launch of an install", () => {
  function keychainHolding(value) {
    return {
      get: vi.fn(() => Promise.resolve({ value })),
      set: vi.fn(() => Promise.resolve()),
      remove: vi.fn(() => Promise.resolve()),
    };
  }

  for (const platform of ["ios", "android"]) {
    it(`forgets what the secure store kept from a previous install on ${platform}`, async () => {
      const plugin = keychainHolding("previous-owner-token");
      nativeShell(plugin, platform);
      const p = await freshPlatform();

      await p.tokenReady();

      expect(p.storedToken()).toBe(null);
      expect(plugin.remove).toHaveBeenCalledWith({ key: CLEAR_TEXT_KEY });
    });
  }

  it("blanks the entry when the store refuses to remove it", async () => {
    const plugin = keychainHolding("previous-owner-token");
    plugin.remove = vi.fn(() => Promise.reject(new Error("keychain error -25300")));
    nativeShell(plugin);
    const p = await freshPlatform();

    await p.tokenReady();

    expect(p.storedToken()).toBe(null);
    expect(plugin.set).toHaveBeenCalledWith({ key: CLEAR_TEXT_KEY, value: "" });
  });

  it("keeps the session of an install that has run before", async () => {
    localStorage.setItem("thryft-installed", "1");
    const plugin = keychainHolding("my-token");
    nativeShell(plugin);
    const p = await freshPlatform();

    await p.tokenReady();

    expect(p.storedToken()).toBe("my-token");
    expect(plugin.remove).not.toHaveBeenCalled();
  });

  it("keeps the session of an install updating from a build that had no marker", async () => {
    localStorage.setItem("thryft-theme", "dark");
    const plugin = keychainHolding("my-token");
    nativeShell(plugin);
    const p = await freshPlatform();

    await p.tokenReady();

    expect(p.storedToken()).toBe("my-token");
    expect(plugin.remove).not.toHaveBeenCalled();
    expect(localStorage.getItem("thryft-installed")).toBeTruthy();
  });

  it("is not mistaken for a fresh install on the next launch", async () => {
    nativeShell(keychainHolding(""));
    const first = await freshPlatform();
    await first.tokenReady();
    await first.storeToken("new-sign-in");

    const plugin = keychainHolding("new-sign-in");
    nativeShell(plugin);
    const next = await freshPlatform();
    await next.tokenReady();

    expect(next.storedToken()).toBe("new-sign-in");
    expect(plugin.remove).not.toHaveBeenCalled();
  });
});
