/**
 * Photo order saves go one at a time, and the last move made is the one
 * that sticks.
 *
 * Each move used to send its own PATCH the moment it was made. On a weak
 * connection two quick moves were two requests in flight, and whichever
 * answered last set the screen: a slow first answer put the photos back in
 * the order from before the second move, while the server kept whichever
 * write landed last -- possibly an older order than the one on screen, so the
 * main photo the seller had just chosen was not the one eBay got. With Move
 * earlier and Move later as buttons in the options dialog, three taps in a
 * second is the normal case, so this is pinned here: one save in flight, the
 * newest waiting move sent after it (the ones in between never), the
 * server's answer taken only when nothing newer is waiting, and a failure
 * going back to the order the server last confirmed.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { useListingForm } from "./useListingForm";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PHOTOS = ["a.jpg", "b.jpg", "c.jpg", "d.jpg"];

function answer(status, body) {
  return {
    ok: status < 400,
    status,
    statusText: status < 400 ? "OK" : "Refused",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

// Every order PATCH waits until the test answers it.
let patches;
function stubFetch() {
  patches = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    if (String(url).includes("/images/order")) {
      return new Promise((resolve) => {
        const images = JSON.parse(opts.body).images;
        patches.push({
          images,
          ok: (body = { images }) => resolve(answer(200, body)),
          refuse: (status, detail) => resolve(answer(status, { detail })),
        });
      });
    }
    return Promise.resolve(answer(200, {}));
  }));
}

function Probe({ onValue }) {
  const app = useApp();
  const form = useListingForm();
  useEffect(() => { onValue({ app, form }); });
  return null;
}

let root;
let host;

async function mountEditor() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let value = null;
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider><Probe onValue={(v) => { value = v; }} /></AppProvider></ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => {
    value.app.setSession({ sessionId: "s1", listing: { images: [...PHOTOS] } });
  });
  return () => value;
}

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });

beforeEach(() => { localStorage.clear(); stubFetch(); });
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

describe("saving the photo order", () => {
  it("keeps one save in flight, and sends only the newest of the moves that waited", async () => {
    const get = await mountEditor();
    act(() => { get().form.reorderImages(["b.jpg", "a.jpg", "c.jpg", "d.jpg"]); });
    act(() => { get().form.reorderImages(["b.jpg", "c.jpg", "a.jpg", "d.jpg"]); });
    act(() => { get().form.reorderImages(["b.jpg", "c.jpg", "d.jpg", "a.jpg"]); });
    await settle();
    // The screen follows every move at once; the server hears one at a time.
    expect(get().form.form.images).toEqual(["b.jpg", "c.jpg", "d.jpg", "a.jpg"]);
    expect(patches.map((p) => p.images)).toEqual([["b.jpg", "a.jpg", "c.jpg", "d.jpg"]]);

    await act(async () => { patches[0].ok(); });
    await settle();
    expect(patches.map((p) => p.images)).toEqual([
      ["b.jpg", "a.jpg", "c.jpg", "d.jpg"],
      ["b.jpg", "c.jpg", "d.jpg", "a.jpg"],
    ]);
    await act(async () => { patches[1].ok(); });
    await settle();
    expect(get().form.form.images).toEqual(["b.jpg", "c.jpg", "d.jpg", "a.jpg"]);
    expect(get().app.session.listing.images).toEqual(["b.jpg", "c.jpg", "d.jpg", "a.jpg"]);
  });

  it("does not let the answer to an older move put that order back on screen", async () => {
    const get = await mountEditor();
    act(() => { get().form.reorderImages(["b.jpg", "a.jpg", "c.jpg", "d.jpg"]); });
    act(() => { get().form.reorderImages(["d.jpg", "b.jpg", "a.jpg", "c.jpg"]); });
    await settle();
    // The first answer says the server kept some other order. Taken as it
    // stands it would put an older order on screen over the newer move,
    // which is still waiting to be sent.
    await act(async () => { patches[0].ok({ images: ["a.jpg", "b.jpg", "c.jpg", "d.jpg"] }); });
    await settle();
    expect(get().form.form.images).toEqual(["d.jpg", "b.jpg", "a.jpg", "c.jpg"]);
    expect(patches.map((p) => p.images)[1]).toEqual(["d.jpg", "b.jpg", "a.jpg", "c.jpg"]);
    await act(async () => { patches[1].ok(); });
    await settle();
    expect(get().form.form.images).toEqual(["d.jpg", "b.jpg", "a.jpg", "c.jpg"]);
  });

  it("goes back to the order the server last confirmed when a save fails, and says why", async () => {
    const get = await mountEditor();
    act(() => { get().form.reorderImages(["b.jpg", "a.jpg", "c.jpg", "d.jpg"]); });
    await settle();
    await act(async () => { patches[0].ok(); });
    await settle();

    act(() => { get().form.reorderImages(["c.jpg", "b.jpg", "a.jpg", "d.jpg"]); });
    act(() => { get().form.reorderImages(["d.jpg", "c.jpg", "b.jpg", "a.jpg"]); });
    await settle();
    await act(async () => {
      patches[1].refuse(409, "This listing's photos changed somewhere else — reopen it and try the reorder again.");
    });
    await settle();
    // Back to the last order the server said it holds -- not to "the order
    // before this move", which was never saved -- and the move that waited
    // behind the failure is not sent on top of it.
    expect(get().form.form.images).toEqual(["b.jpg", "a.jpg", "c.jpg", "d.jpg"]);
    expect(patches).toHaveLength(2);
    expect(document.body.textContent).toContain("Photo order not saved: This listing's photos changed somewhere else");
  });
});
