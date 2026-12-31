/* A session token the server has refused is taken out of the Keychain.
 *
 * In the native shell the session is a bearer token kept in the Keychain
 * (Keystore on Android) and read back at every cold start. When it expired,
 * /api/auth/me answered 200 with `user: null`, the app showed the signed-out
 * screens — and the token stayed where it was, to be sent again on every
 * launch and with every request after it, because nothing that removes it
 * ever heard the answer. A 401 that arrived before the app knew whose
 * session it was went the same way: the store clears only a session it
 * knows about.
 *
 * The request layer is where every answer passes, so it forgets the token
 * there. Only the token that was refused, though: a sign-in that finished
 * while the refusal was on its way has stored a new one, and a mistyped
 * password (a 401 from a password check) says nothing about the session.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/clientErrors", () => ({
  reportClientError: () => {},
  noteRequestId: () => {},
}));

let keychain;

function nativeShell() {
  keychain = new Map([["thryft-session-token", "expired-token"]]);
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => "ios",
    Plugins: {
      SecureStoragePlugin: {
        get: vi.fn(({ key }) => (keychain.has(key)
          ? Promise.resolve({ value: keychain.get(key) })
          : Promise.reject(new Error("Item with given key does not exist")))),
        set: vi.fn(({ key, value }) => { keychain.set(key, value); return Promise.resolve(); }),
        remove: vi.fn(({ key }) => { keychain.delete(key); return Promise.resolve(); }),
      },
    },
  };
}

async function freshModules() {
  vi.resetModules();
  vi.stubEnv("VITE_API_BASE", "https://api.example.test");
  const platform = await import("./platform.js");
  const api = await import("./api.js");
  await platform.tokenReady();
  return { platform, api };
}

function answer(status, body) {
  return Promise.resolve({
    ok: status < 400, status, statusText: "",
    headers: { get: () => null },
    json: () => Promise.resolve(body),
  });
}

/** Lets the fire-and-forget Keychain removal finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  localStorage.clear();
  // An install that has been used before, so this is not a first launch.
  localStorage.setItem("thryft-installed", "1");
  nativeShell();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete window.Capacitor;
});

describe("a cold start with an expired token", () => {
  it("removes the token when the server says nobody is signed in", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(200, { user: null })));
    const { platform, api } = await freshModules();

    await expect(api.api("/api/auth/me")).resolves.toEqual({ user: null });
    await settle();

    expect(platform.storedToken()).toBeNull();
    expect(keychain.has("thryft-session-token")).toBe(false);
  });

  it("does not send the dead token again on the next request", async () => {
    const fetchMock = vi.fn(() => answer(200, { user: null }));
    vi.stubGlobal("fetch", fetchMock);
    const { api } = await freshModules();

    await api.api("/api/auth/me");
    await settle();
    await api.api("/api/listings");

    const [, second] = fetchMock.mock.calls[1];
    expect(second.headers?.Authorization).toBeUndefined();
  });

  it("keeps the token when the server says who is signed in", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(200, { user: { id: "u1" } })));
    const { platform, api } = await freshModules();

    await api.api("/api/auth/me");
    await settle();

    expect(platform.storedToken()).toBe("expired-token");
    expect(keychain.get("thryft-session-token")).toBe("expired-token");
  });

  it("keeps the token when the check itself failed", async () => {
    // A 503 means the server could not look the session up, not that it is
    // over; dropping the token there would sign the seller out for a blip.
    vi.stubGlobal("fetch", vi.fn(() => answer(503, { detail: "Try again." })));
    const { platform, api } = await freshModules();

    await api.api("/api/auth/me").catch(() => {});
    await settle();

    expect(platform.storedToken()).toBe("expired-token");
  });

  it("keeps a token from a sign-in that finished while the answer was on its way", async () => {
    let release;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => {
      release = () => resolve(answer(200, { user: null }));
    })));
    const { platform, api } = await freshModules();

    const pending = api.api("/api/auth/me");
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await platform.storeToken("new-token");
    release();
    await pending;
    await settle();

    expect(platform.storedToken()).toBe("new-token");
    expect(keychain.get("thryft-session-token")).toBe("new-token");
  });
});

describe("a request refused because the session is over", () => {
  it("removes the token that was refused", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(401, { detail: "Sign in again." })));
    const { platform, api } = await freshModules();

    await api.api("/api/listings").catch(() => {});
    await settle();

    expect(platform.storedToken()).toBeNull();
    expect(keychain.has("thryft-session-token")).toBe(false);
  });

  it("keeps it when the 401 was a mistyped password", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(401, { detail: "Wrong password." })));
    const { platform, api } = await freshModules();

    await api.api("/api/account/delete", { method: "POST" }).catch(() => {});
    await settle();

    expect(platform.storedToken()).toBe("expired-token");
  });

  it("leaves alone a request that brought its own credentials", async () => {
    vi.stubGlobal("fetch", vi.fn(() => answer(401, { detail: "No." })));
    const { platform, api } = await freshModules();

    await api.api("/api/listings", { headers: { Authorization: "Bearer other" } })
      .catch(() => {});
    await settle();

    expect(platform.storedToken()).toBe("expired-token");
  });
});
