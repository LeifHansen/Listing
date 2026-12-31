/* A listing without the AI.
 *
 * The uploader's only button sent the photos to the AI, and a seller who
 * had not agreed (or said no) was asked first and, on a no, stopped there:
 * there was no way to make a listing at all. "Write it myself" uploads the
 * photos marked ai=off -- the server's manual path, never refused for AI and
 * never shown to a model -- saves a blank draft holding them, and only then
 * opens the editor on it.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { forgetAiConsentForTests } from "@/lib/aiConsent";
import { UploadPhase } from "./UploadPhase";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function answer(status, body) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

let root;
let host;
let calls;
let saveFails;

beforeEach(() => {
  localStorage.clear();
  forgetAiConsentForTests();
  calls = [];
  saveFails = false;
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview-${n++}`);
  URL.revokeObjectURL = vi.fn();
  globalThis.createImageBitmap = vi.fn(async () => ({ width: 10, height: 10, close() {} }));
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, body: init.body });
    if (u === "/api/ai-consent") {
      return answer(200, { required: true, granted: false, version: "v1", recipients: [] });
    }
    if (u === "/api/upload") {
      return answer(200, { session_id: "m1", optimized: ["img_000.jpg"],
                           optimize_results: [{ file: "img_000.jpg" }] });
    }
    if (u === "/api/save/m1") {
      return saveFails
        ? answer(503, { detail: "The database is busy." })
        : answer(200, { saved: true });
    }
    if (u === "/api/listings/m1") {
      return answer(200, { id: "m1", status: "draft",
                           listing: { title: "", images: ["img_000.jpg"], condition: "USED_EXCELLENT" } });
    }
    return answer(200, {});
  }));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  forgetAiConsentForTests();
});

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function pickAPhoto() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider>
        <UploadPhase defaultOpen /><Probe onValue={(a) => { app = a; }} />
      </AppProvider></ToastProvider>);
  });
  await settle();
  const input = host.querySelector('input[type="file"]');
  Object.defineProperty(input, "files", { configurable: true, value: [
    new File([new Uint8Array([1, 2, 3])], "p.jpg", { type: "image/jpeg" })] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  return () => app;
}

const button = (label) => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.includes(label));

describe("writing a listing without the AI", () => {
  it("uploads with the AI off, saves the draft, then opens it", async () => {
    const app = await pickAPhoto();
    await act(async () => { button("Write it myself").click(); });
    await settle();

    const upload = calls.find((c) => c.url === "/api/upload");
    expect(upload.body.get("ai")).toBe("off");
    expect(upload.body.get("pipeline")).toBeNull();
    // Nothing about the AI was asked or touched.
    expect(calls.some((c) => c.url === "/api/ai-consent")).toBe(false);
    expect(calls.some((c) => /identify|autofill/.test(c.url))).toBe(false);
    // Saved before it was opened.
    const order = calls.map((c) => c.url)
      .filter((u) => ["/api/upload", "/api/save/m1", "/api/listings/m1"].includes(u));
    expect(order).toEqual(["/api/upload", "/api/save/m1", "/api/listings/m1"]);
    expect(JSON.parse(calls.find((c) => c.url === "/api/save/m1").body))
      .toEqual({ images: ["img_000.jpg"] });
    expect(app().session?.sessionId).toBe("m1");
    expect(app().session?.listing?.images).toEqual(["img_000.jpg"]);
    // Not a fresh AI draft, so the editor runs no AI fill of its own.
    expect(app().session?.confidence).toBeFalsy();
  });

  it("keeps the pile and says so when the draft could not be saved", async () => {
    saveFails = true;
    const app = await pickAPhoto();
    await act(async () => { button("Write it myself").click(); });
    await settle();

    expect(app().session).toBeFalsy();
    expect(document.body.textContent).toContain("the draft wasn't saved");
    // The photo is still there to try again with.
    expect(button("Write it myself")).toBeTruthy();
    expect(host.querySelectorAll("img").length).toBeGreaterThan(0);
  });

  it("is where a seller who says no to the AI is pointed", async () => {
    await pickAPhoto();
    // No one answers the question here, which lib/aiConsent takes as a no.
    await act(async () => { button("Identify with AI").click(); });
    await settle();
    expect(calls.some((c) => c.url === "/api/upload")).toBe(false);
    expect(document.body.textContent).toContain("tap “Write it myself”");
    expect(button("Write it myself")).toBeTruthy();
  });

  it("is offered beside the AI, and says nothing goes to one", async () => {
    await pickAPhoto();
    expect(button("Identify with AI")).toBeTruthy();
    expect(button("Write it myself")).toBeTruthy();
    expect(host.textContent).toContain("Nothing is sent to an AI service");
  });
});
