/**
 * The Card Scanner, through the real uploader.
 *
 * What matters is what reaches the server: the photos in the order they were
 * taken, and the `card_scan` field saying which photo is which face of which
 * card -- one card to /api/upload, a stack to /api/bulk/upload -- with no
 * background removal (a cutout can take a card's corner with it). And that
 * the flow is usable one-handed: the framing instruction is on screen,
 * every control has a name, the big ones are big, the back can be skipped,
 * and leaving with cards scanned asks first.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { UploadPhase } from "./UploadPhase";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function ok(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

let root;
let host;
let sent;

function recordUploads({ fail = false } = {}) {
  sent = [];
  vi.stubGlobal("fetch", vi.fn((url, opts) => {
    const u = String(url);
    if (u.includes("/api/upload") || u.includes("/api/bulk/upload")) {
      sent.push({ url: u, form: opts.body });
      if (fail) {
        return Promise.resolve({ ok: false, status: 500, headers: { get: () => "application/json" },
          json: () => Promise.resolve({ detail: "The server is busy." }),
          text: () => Promise.resolve('{"detail":"The server is busy."}') });
      }
      return ok({ session_id: "s1", job_id: "j1" });
    }
    if (u.includes("/api/bulk/status/")) {
      return ok({ id: "j1", done: true, phase: "done", items: [],
        result: { listing: { images: [] }, confidence: "medium" } });
    }
    return ok({});
  }));
}

async function mountUploader() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><UploadPhase defaultOpen /></AppProvider></ToastProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const dialog = () => document.body.querySelector('[role="dialog"]');
const buttons = () => [...document.body.querySelectorAll("button")];
const button = (label) => buttons().find((b) => b.textContent.trim().includes(label)
  || b.getAttribute("aria-label") === label);

async function press(label) {
  const b = button(label);
  expect(b, `no button "${label}"`).toBeTruthy();
  expect(b.disabled, `"${label}" is disabled`).toBe(false);
  await act(async () => { b.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

let shot = 0;
/** The camera hands the scanner one photo. */
async function photograph() {
  const input = document.body.querySelector('[data-testid="scanner-camera"]');
  const file = new File([new Uint8Array([shot])], `card-${shot++}.jpg`, { type: "image/jpeg" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return file;
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("thryft-ai-consent", "yes");
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:scan-${n++}`);
  URL.revokeObjectURL = vi.fn();
  // A decodable photo too small to resize, as the other uploader tests use:
  // the upload sends the original file.
  globalThis.createImageBitmap = vi.fn(async () => ({ width: 10, height: 10, close() {} }));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the card scanner", () => {
  it("is a shortcut beside the ordinary camera, not a mode anyone has to pick", async () => {
    recordUploads();
    await mountUploader();
    expect(button("Take Photos")).toBeTruthy();
    expect(button("Browse Files")).toBeTruthy();
    expect(button("Scan cards")).toBeTruthy();
    expect(dialog()).toBeNull();
    await press("Scan cards");
    expect(dialog()).not.toBeNull();
    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(dialog().textContent).toContain("Fit the whole card inside the frame — all four corners and edges.");
  });

  it("sends one card as one listing, front then back, paired, with nothing cut out", async () => {
    recordUploads();
    await mountUploader();
    await press("Scan cards");
    expect(button("Identify card").disabled).toBe(true);    // nothing to identify yet
    const front = await photograph();
    expect(dialog().textContent).toContain("Take photo of the back");
    const back = await photograph();
    // The device's advice is shown and refuses nothing.
    expect(dialog().textContent).toContain("Front: This photo is small");
    await press("Identify card");
    await settle();

    const upload = sent.find((s) => s.url.includes("/api/upload"));
    expect(upload, "no upload was sent").toBeTruthy();
    expect(upload.form.getAll("files").map((f) => f.name)).toEqual([front.name, back.name]);
    expect(JSON.parse(upload.form.get("card_scan"))).toEqual({
      cards: [{ photos: [0, 1], roles: ["front", "back"] }], codes: {} });
    expect(upload.form.get("remove_bg")).toBe("false");
    expect(upload.form.get("cutout")).toBeNull();
    expect(upload.form.get("pipeline")).toBe("true");
    expect(dialog()).toBeNull();
  });

  it("sends a stack as a batch, one card after another, a skipped back and all", async () => {
    recordUploads();
    await mountUploader();
    await press("Scan cards");
    await press("A stack of cards");
    expect(button("A stack of cards").getAttribute("aria-pressed")).toBe("true");
    await photograph();
    await photograph();
    await press("Next card");
    expect(dialog().textContent).toContain("Card 2 — Front");
    await photograph();
    await press("Skip the back");
    expect(dialog().textContent).toContain("No back photo");
    await press("Next card");
    await photograph();
    await photograph();
    // The faces went in the wrong way round: swapped, not retaken.
    await press("Swap front and back");
    await press("Identify 3 cards");
    await settle();

    const batch = sent.find((s) => s.url.includes("/api/bulk/upload"));
    expect(batch, "no batch was sent").toBeTruthy();
    expect(batch.form.getAll("files")).toHaveLength(5);
    expect(JSON.parse(batch.form.get("card_scan"))).toEqual({
      cards: [
        { photos: [0, 1], roles: ["front", "back"] },
        { photos: [2], roles: ["front"] },
        { photos: [3, 4], roles: ["back", "front"] },
      ],
      codes: {},
    });
    expect(batch.form.get("remove_bg")).toBe("false");
    expect(sent.some((s) => s.url.includes("/api/upload"))).toBe(false);
  });

  it("drops a card or a photo the seller takes back", async () => {
    recordUploads();
    await mountUploader();
    await press("Scan cards");
    await press("A stack of cards");
    await photograph();
    await press("Next card");
    await photograph();
    await photograph();
    await press("Remove the back photo");
    expect(dialog().textContent).toContain("Take photo of the back");
    await press("Remove card 1");
    await press("Identify card");
    await settle();
    const upload = sent.find((s) => s.url.includes("/api/upload"));
    expect(JSON.parse(upload.form.get("card_scan")).cards).toEqual([{ photos: [0], roles: ["front"] }]);
  });

  it("asks before throwing scanned cards away, and keeps them if the seller says no", async () => {
    recordUploads();
    await mountUploader();
    await press("Scan cards");
    await photograph();
    await act(async () => { dialog().querySelector('button[aria-label="Close"]').click(); });
    await settle();
    expect(document.body.textContent).toContain("Leave the scanner?");
    await press("Cancel");
    expect(dialog().textContent).toContain("Take photo of the back");
    expect(sent).toHaveLength(0);
  });

  it("hands a failed upload's photos back to the pile with their pairing", async () => {
    recordUploads({ fail: true });
    await mountUploader();
    await press("Scan cards");
    await photograph();
    await photograph();
    await press("Identify card");
    await settle();
    expect(sent).toHaveLength(1);
    // The two photos are in the pile now, and retrying sends the pairing again.
    expect(host.textContent).toContain("2 photos");
    recordUploads();
    await press("Identify with AI");
    await settle();
    const retry = sent.find((s) => s.url.includes("/api/upload"));
    expect(JSON.parse(retry.form.get("card_scan")).cards)
      .toEqual([{ photos: [0, 1], roles: ["front", "back"] }]);
  });

  it("has a name on every control, and big targets for the hand holding the phone", async () => {
    recordUploads();
    await mountUploader();
    await press("Scan cards");
    await photograph();
    for (const b of dialog().querySelectorAll("button")) {
      const name = (b.getAttribute("aria-label") || b.textContent).trim();
      expect(name, b.outerHTML.slice(0, 120)).not.toBe("");
    }
    for (const label of ["Take photo of the back", "Choose a photo", "Skip the back", "Identify card",
      "One card", "A stack of cards"]) {
      expect(button(label).className, label).toMatch(/\bh-12\b/);
    }
    // Every photo on screen says what it is.
    for (const img of dialog().querySelectorAll("img")) {
      expect(img.getAttribute("alt")).toMatch(/card 1/i);
    }
    // Step changes are announced, not only drawn.
    expect(dialog().querySelector('[role="status"]').textContent).toContain("front added");
  });
});
