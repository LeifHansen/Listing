/* Photos go up through uploadForm, which says how far they got and what a
 * failure means for the seller's pile.
 *
 * An upload is a write, but not every failed one is a write that may have
 * landed: the server reads the whole form before it acts on any of it, so a
 * body that stopped part way cannot have made a draft, and the seller can
 * send the same pile again. One whose last byte left before the answer was
 * lost may have — a second send is a second draft and a second charge for
 * the AI. uploadForm tells the two apart (`sent: false` against
 * `unknownOutcome`), keeps everything api() promised (the consent question
 * before photos reach the AI, the native session's bearer token, the
 * server's own sentence for a refusal, the connectivity reports), and ends
 * an upload on silence rather than on the clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { uploadForm } from "./api.js";
import { forgetAiConsentForTests, grantAiConsent } from "./aiConsent.js";
import {
  connectivity, installConnectivity, reportDevice, reportUnreachable,
} from "./connectivity.js";
import { installAppLifecycle } from "./appLifecycle.js";

class FakeXHR {
  static made = [];

  constructor() {
    FakeXHR.made.push(this);
    this.upload = {};
    this.headers = {};
    this.status = 0;
    this.statusText = "";
    this.responseText = "";
    this.aborted = false;
  }

  open(method, url) { this.method = method; this.url = url; }

  setRequestHeader(name, value) { this.headers[name] = value; }

  getResponseHeader() { return null; }

  send(body) { this.body = body; FakeXHR.onSend?.(this); }

  abort() { this.aborted = true; this.onabort?.(); }

  moved(loaded, total) { this.upload.onprogress?.({ loaded, total, lengthComputable: true }); }

  allSent() { this.upload.onload?.(); }

  answer(status, body) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }

  drop() { this.onerror?.(); }
}

const xhr = () => FakeXHR.made.at(-1);
/** Until the request is on the wire: the consent and token checks come first. */
const onTheWire = () => vi.waitFor(() => expect(FakeXHR.made.length).toBeGreaterThan(0));

let visibility;
let uninstall = [];

beforeEach(() => {
  FakeXHR.made = [];
  FakeXHR.onSend = null;
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
  grantAiConsent();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
  uninstall = [installConnectivity(), installAppLifecycle()];
});

afterEach(() => {
  for (const stop of uninstall) stop();
  delete document.visibilityState;
  delete window.navigator.onLine;
  forgetAiConsentForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete window.Capacitor;
});

describe("an upload the server answered", () => {
  it("hands back the answer, and tells the app the server is there", async () => {
    reportUnreachable();
    const seen = [];
    const pending = uploadForm("/api/upload", new FormData(), { onProgress: (p) => seen.push(p) });
    await onTheWire();

    xhr().moved(512, 1024);
    xhr().allSent();
    xhr().answer(200, { session_id: "s1", job_id: "j1" });

    await expect(pending).resolves.toEqual({ session_id: "s1", job_id: "j1" });
    expect(seen.map((p) => p.fraction)).toEqual([0.5, 1]);
    expect(connectivity()).toBe("online");
  });

  it("keeps the server's own sentence for a refusal, with nothing to check", async () => {
    const pending = uploadForm("/api/bulk/upload", new FormData()).catch((e) => e);
    await onTheWire();

    xhr().allSent();
    xhr().answer(413, { detail: "That batch is over 500MB of photos in total." });
    const err = await pending;

    expect(err.message).toBe("That batch is over 500MB of photos in total.");
    expect(err.kind).toBe("http");
    expect(err.status).toBe(413);
    expect(err.unknownOutcome).toBeUndefined();
  });
});

describe("an upload that did not finish leaving", () => {
  it("was not sent, and may be sent again as it is, when it stalled", async () => {
    vi.useFakeTimers();
    const pending = uploadForm("/api/upload", new FormData(), { idleTimeoutMs: 60000 })
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);

    xhr().moved(4096, 10000);
    await vi.advanceTimersByTimeAsync(60001);
    const err = await pending;

    expect(err.kind).toBe("timeout");
    expect(err.sent).toBe(false);
    expect(err.unknownOutcome).toBeUndefined();
    expect(err.bytesSent).toBe(4096);
    expect(err.message).toMatch(/wasn't sent/);
    expect(connectivity()).toBe("unreachable");
  });

  it("was not sent when the connection dropped part way", async () => {
    const pending = uploadForm("/api/upload", new FormData()).catch((e) => e);
    await onTheWire();

    xhr().moved(100, 1000);
    xhr().drop();
    const err = await pending;

    expect(err.kind).toBe("unreachable");
    expect(err.sent).toBe(false);
    expect(err.unknownOutcome).toBeUndefined();
    expect(err.message).toMatch(/wasn't sent/);
  });

  it("was not sent when the seller cancelled it", async () => {
    const ctl = new AbortController();
    const pending = uploadForm("/api/upload", new FormData(), { signal: ctl.signal })
      .catch((e) => e);
    await onTheWire();

    xhr().moved(100, 1000);
    ctl.abort();
    const err = await pending;

    expect(err.kind).toBe("aborted");
    expect(err.sent).toBe(false);
    expect(err.unknownOutcome).toBeUndefined();
    expect(connectivity()).toBe("online");
  });

  it("says the app went to the background, not that the server is gone", async () => {
    FakeXHR.onSend = (request) => {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      queueMicrotask(() => request.drop());
    };

    const err = await uploadForm("/api/upload", new FormData()).catch((e) => e);

    expect(err.interrupted).toBe(true);
    expect(err.sent).toBe(false);
    expect(err.message).toMatch(/background/);
    expect(connectivity()).toBe("online");
  });
});

describe("an upload whose last byte left before the answer was lost", () => {
  it("may have gone through when the connection dropped", async () => {
    const pending = uploadForm("/api/upload", new FormData()).catch((e) => e);
    await onTheWire();

    xhr().moved(1000, 1000);
    xhr().allSent();
    xhr().drop();
    const err = await pending;

    expect(err.unknownOutcome).toBe(true);
    expect(err.sent).toBeUndefined();
    expect(err.message).toMatch(/check before trying again/i);
  });

  it("may have gone through when the answer did not come in time", async () => {
    vi.useFakeTimers();
    const pending = uploadForm("/api/upload", new FormData(), { answerTimeoutMs: 180000 })
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(0);

    xhr().allSent();
    await vi.advanceTimersByTimeAsync(180001);
    const err = await pending;

    expect(err.kind).toBe("timeout");
    expect(err.unknownOutcome).toBe(true);
  });
});

describe("before an upload starts", () => {
  it("asks for the seller's OK before photos go to the AI", async () => {
    forgetAiConsentForTests();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
    // The account has not agreed, and nothing is listening to ask the seller.
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({
      ok: true, status: 200, headers: { get: () => null },
      json: () => Promise.resolve({ required: true, granted: false, version: "v1", recipients: [] }),
    })));

    await expect(uploadForm("/api/upload", new FormData())).rejects.toThrow(/without your OK/);
    expect(FakeXHR.made).toHaveLength(0);
  });

  it("is refused, unsent, when the device has no network", async () => {
    reportDevice(false);

    const err = await uploadForm("/api/upload", new FormData()).catch((e) => e);

    expect(FakeXHR.made).toHaveLength(0);
    expect(err.kind).toBe("offline");
    expect(err.sent).toBe(false);
  });

  it("carries the native shell's session as a bearer token", async () => {
    localStorage.setItem("thryft-installed", "1");
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        SecureStoragePlugin: {
          get: () => Promise.resolve({ value: "native-token" }),
          set: () => Promise.resolve(),
          remove: () => Promise.resolve(),
        },
      },
    };
    vi.resetModules();
    vi.stubEnv("VITE_API_BASE", "https://api.example.test");
    const fresh = await import("./api.js");
    (await import("./aiConsent.js")).grantAiConsent();

    const pending = fresh.uploadForm("/api/upload", new FormData());
    await onTheWire();
    xhr().allSent();
    xhr().answer(200, {});
    await pending;

    expect(xhr().url).toBe("https://api.example.test/api/upload");
    expect(xhr().headers.Authorization).toBe("Bearer native-token");
  });
});
