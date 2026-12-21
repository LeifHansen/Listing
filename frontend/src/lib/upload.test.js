/* The upload transport says how much has gone, and ends only on silence.
 *
 * A pile of photos used to leave in one fetch() with no progress, no way to
 * stop it, and a five-minute wall-clock deadline that arrived part way
 * through a slow upload and threw away everything already sent, however
 * steadily it was moving. sendWithProgress reports the bytes as they leave,
 * stops only when nothing has moved for the inactivity deadline, waits a
 * separate deadline for the answer once the last byte is out, and says which
 * of those ended it — because a body that never finished leaving cannot have
 * been acted on, and one that did may have been.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendWithProgress } from "./upload.js";

class FakeXHR {
  static made = [];

  constructor() {
    FakeXHR.made.push(this);
    this.upload = {};
    this.headers = {};
    this.status = 0;
    this.statusText = "";
    this.responseText = "";
    this.replyHeaders = {};
    this.aborted = false;
  }

  open(method, url) { this.method = method; this.url = url; }

  setRequestHeader(name, value) { this.headers[name] = value; }

  getResponseHeader(name) { return this.replyHeaders[name.toLowerCase()] ?? null; }

  send(body) { this.body = body; }

  abort() { this.aborted = true; this.onabort?.(); }

  // What the network does, driven by the test.
  moved(loaded, total) { this.upload.onprogress?.({ loaded, total, lengthComputable: true }); }

  allSent() { this.upload.onload?.(); }

  answer(status, body, headers = {}) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.replyHeaders = headers;
    this.onload?.();
  }

  drop() { this.onerror?.(); }
}

const xhr = () => FakeXHR.made.at(-1);

beforeEach(() => {
  FakeXHR.made = [];
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("an upload on its way", () => {
  it("sends the method, headers and body it was given", async () => {
    const body = new FormData();
    const pending = sendWithProgress("https://api.example.test/api/upload", {
      body, headers: { Authorization: "Bearer t" },
    });

    expect(xhr().method).toBe("POST");
    expect(xhr().url).toBe("https://api.example.test/api/upload");
    expect(xhr().headers).toEqual({ Authorization: "Bearer t" });
    expect(xhr().body).toBe(body);
    xhr().answer(200, { ok: 1 });
    await pending;
  });

  it("reports the bytes as they leave, and when the whole body is out", async () => {
    const seen = [];
    const pending = sendWithProgress("/api/upload", { onProgress: (p) => seen.push(p) });

    xhr().moved(100, 1000);
    xhr().moved(600, 1000);
    xhr().allSent();
    xhr().answer(200, { job_id: "j1" }, { "x-request-id": "r1" });
    const reply = await pending;

    expect(seen).toEqual([
      { loaded: 100, total: 1000, fraction: 0.1, sent: false },
      { loaded: 600, total: 1000, fraction: 0.6, sent: false },
      { loaded: 1000, total: 1000, fraction: 1, sent: true },
    ]);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.text)).toEqual({ job_id: "j1" });
    expect(reply.header("X-Request-Id")).toBe("r1");
  });

  it("is never cut off by the clock while bytes keep moving", async () => {
    vi.useFakeTimers();
    const pending = sendWithProgress("/api/upload", { idleTimeoutMs: 1000 });

    for (let sent = 1; sent <= 20; sent += 1) {
      await vi.advanceTimersByTimeAsync(900);
      xhr().moved(sent * 100, 2000);
    }
    xhr().allSent();
    xhr().answer(200, {});

    await expect(pending).resolves.toMatchObject({ status: 200 });
    expect(xhr().aborted).toBe(false);
  });
});

describe("an upload that ends without an answer", () => {
  it("is stopped when nothing has moved for the inactivity deadline", async () => {
    vi.useFakeTimers();
    const pending = sendWithProgress("/api/upload", { idleTimeoutMs: 1000 }).catch((e) => e);

    xhr().moved(300, 1000);
    await vi.advanceTimersByTimeAsync(1001);
    const err = await pending;

    expect(xhr().aborted).toBe(true);
    expect(err.why).toBe("idle");
    expect(err.bodySent).toBe(false);
    expect(err.bytesSent).toBe(300);
  });

  it("waits for the answer only as long as it was told, once the last byte is out", async () => {
    vi.useFakeTimers();
    const pending = sendWithProgress("/api/upload", {
      idleTimeoutMs: 1000, answerTimeoutMs: 5000,
    }).catch((e) => e);

    xhr().moved(1000, 1000);
    xhr().allSent();
    // The server is writing the photos: no bytes move, and that is not a stall.
    await vi.advanceTimersByTimeAsync(4000);
    expect(xhr().aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1001);
    const err = await pending;

    expect(err.why).toBe("answer");
    expect(err.bodySent).toBe(true);
  });

  it("says the connection failed, and how far it got", async () => {
    const pending = sendWithProgress("/api/upload").catch((e) => e);

    xhr().moved(250, 1000);
    xhr().drop();
    const err = await pending;

    expect(err.why).toBe("network");
    expect(err.bytesSent).toBe(250);
    expect(err.bodySent).toBe(false);
  });

  it("ends when the caller cancels, and lets go of the signal", async () => {
    const ctl = new AbortController();
    const remove = vi.spyOn(ctl.signal, "removeEventListener");
    const pending = sendWithProgress("/api/upload", { signal: ctl.signal }).catch((e) => e);

    ctl.abort();
    const err = await pending;

    expect(xhr().aborted).toBe(true);
    expect(err.why).toBe("aborted");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("never starts when it was cancelled before it began", async () => {
    const ctl = new AbortController();
    ctl.abort();

    const err = await sendWithProgress("/api/upload", { signal: ctl.signal }).catch((e) => e);

    expect(FakeXHR.made).toHaveLength(0);
    expect(err.why).toBe("aborted");
    expect(err.bodySent).toBe(false);
  });
});
