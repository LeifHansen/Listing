/* The photo studio as its tests meet it: mounted in jsdom the way the
   listing editor mounts it (one long-lived instance whose photo changes),
   a photo that loads, a fetch that answers by route, and the lookups and
   finger helpers the tests share. Test-only; nothing in the app imports it.

   The store and the device cutout hook are mocked by each test file itself
   (vi.mock is hoisted per file), so each says what world it runs in. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";

import { ToastProvider } from "@/components/ui/Toaster";
import { ImageEditor } from "../ImageEditor";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Every photo "loads" on the next tick, at FakeImage.size (100x80 unless
    a test needs a photo big enough to crop). */
export class FakeImage {
  static size = [100, 80];
  set src(v) {
    this._src = v;
    [this.naturalWidth, this.naturalHeight] = FakeImage.size;
    setTimeout(() => this.onload?.(), 0);
  }
  get src() { return this._src; }
}

/** A phone, as matchMedia answers it: narrow (or on its side) and touch. */
export function stubPhone(shape = "phone") {
  vi.stubGlobal("matchMedia", (query) => ({
    matches: query.includes("pointer: coarse")
      ? (shape === "phone-wide" || !query.includes("orientation"))
      : query.includes("max-width") && shape === "phone",
    addEventListener() {}, removeEventListener() {},
  }));
}

export function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

/** A request that waits until the test answers it. */
export function held() {
  let answer;
  const promise = new Promise((resolve) => { answer = resolve; });
  return { promise, answer: (body = {}) => answer(json(body)) };
}

/** Stubs Image, the canvas encoder and fetch. `route(url, init)` may
    return a response promise; anything it leaves unanswered gets {}. */
export function stubWorld(route = () => null) {
  vi.stubGlobal("Image", FakeImage);
  // jsdom has no canvas encoder; any canvas exports as one small file.
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    function toBlob(done, type) { done(new Blob(["x"], { type: type || "image/png" })); });
  const fetch = vi.fn((url, init) => route(String(url), init) || json({}));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/** Requests that change something on the server (anything but a GET). */
export function writes(fetch) {
  return fetch.mock.calls
    .filter(([url, init]) => String(url).includes("/api/") && (init?.method || "GET") !== "GET")
    .map(([url]) => String(url));
}

export const settle = (ms = 5) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

/** Settle until `ready()` holds (a reply that lands goes through a photo
    load and a few promise hops), for at most about two seconds. */
export async function until(ready) {
  for (let i = 0; i < 100 && !ready(); i++) await settle(20);
}

export function mountStudio() {
  let root = null;
  let host = null;
  return {
    async render(props) {
      if (!root) {
        host = document.createElement("div");
        document.body.appendChild(host);
        root = createRoot(host);
      }
      await act(async () => {
        root.render(
          <ToastProvider>
            <ImageEditor sessionId="s1" onSaved={() => {}} onClose={() => {}} {...props} />
          </ToastProvider>,
        );
      });
      await settle();
    },
    async unmount() {
      if (root) await act(async () => { root.unmount(); });
      host?.remove();
      root = null;
      host = null;
    },
  };
}

/** The studio (the first dialog open; a confirm opens over it). */
export const studio = () => document.body.querySelector('[role="dialog"]');

/** A button anywhere in the open dialogs, by its text or its name. */
export function button(label) {
  return [...document.body.querySelectorAll('[role="dialog"] button')].find(
    (b) => (b.textContent || "").trim() === label || b.getAttribute("aria-label") === label);
}

export const canvas = () => studio().querySelector("canvas");

export async function click(label) {
  const b = button(label);
  if (!b) throw new Error(`No button "${label}" in the studio`);
  await act(async () => { b.click(); });
  await settle();
}

export async function pressEscape() {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
}

/* Pointers on the photo, as the browser sends them: each finger (or the
   mouse) is its own pointer, with its own id. */
export const stage = () => studio().querySelector("[data-studio-stage]");

function pointer(type, id, [x, y] = [0, 0], target = null) {
  const e = new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: id, clientX: x, clientY: y,
    pointerType: "touch", isPrimary: id === 1, button: 0,
  });
  act(() => { (target || stage()).dispatchEvent(e); });
}

export const finger = {
  down: (id, at = [10, 10], target) => pointer("pointerdown", id, at, target),
  move: (id, at = [20, 20], target) => pointer("pointermove", id, at, target),
  up: (id, at, target) => pointer("pointerup", id, at, target),
  cancel: (id, at, target) => pointer("pointercancel", id, at, target),
};

/** One whole brush stroke with one finger. */
export function stroke(from = [10, 10], to = [30, 30]) {
  finger.down(1, from);
  finger.move(1, to);
  finger.up(1, to);
}
