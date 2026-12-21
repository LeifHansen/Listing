/**
 * Deleting a photo can be undone, and the editor and the server end up
 * holding the same list either way.
 *
 * Two things are protected here. The first is the old regression: the delete
 * was optimistic in the form and nowhere else, so the next drag sent a list
 * the server could not match and came back 409 -- "this listing's photos
 * changed somewhere else" -- about a listing nobody else had touched. The
 * fake server below makes the same check the real one does (an order must be
 * a reshuffle of the photos it holds), so any drift between the two fails.
 *
 * The second is the Undo (D5: a cheap removal that can be taken back gets
 * Undo, not a confirm). The photo leaves the screen at once, but the server
 * is asked to delete it only when the Undo is over: the window passes, the
 * editor closes, or the app leaves the screen. Until then it is still on the
 * server, so an order saved meanwhile carries it where it was, and Undo puts
 * it back without the server having lost anything.
 *
 * One more follows from sending deletes as the editor closes: an answer that
 * comes back after it has closed is said, but never written into the session
 * -- by then that may be another listing's.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { installAppLifecycle } from "@/lib/appLifecycle";
import { useListingForm } from "./useListingForm";
import { UNDO_WINDOW_MS } from "./photoSync";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PHOTOS = ["img_1.jpg", "img_2.jpg", "img_3.jpg"];

function answer(status, body) {
  return Promise.resolve({
    ok: status < 400,
    status,
    statusText: status < 400 ? "OK" : "Refused",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

/** The photo routes, as the server keeps them: an order must be a reshuffle
 *  of the stored list, and a delete takes the name out of it. */
function fakeServer({ failDelete = null } = {}) {
  const server = { order: [...PHOTOS], deletes: [], orders: [], keepalive: [] };
  server.fetch = vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes("/api/delete-image")) {
      const { name } = JSON.parse(opts.body);
      server.deletes.push(name);
      server.keepalive.push(!!opts.keepalive);
      if (failDelete) return answer(failDelete.status, { detail: failDelete.detail });
      server.order = server.order.filter((n) => n !== name);
      return answer(200, { ok: true, images: [...server.order] });
    }
    if (u.includes("/images/order")) {
      const { images } = JSON.parse(opts.body);
      server.orders.push(images);
      const same = images.length === server.order.length
        && [...images].sort().join("|") === [...server.order].sort().join("|");
      if (!same) {
        return answer(409, { detail: "This listing's photos changed somewhere else — reopen it and try the reorder again." });
      }
      server.order = [...images];
      return answer(200, { images: [...server.order] });
    }
    return answer(200, {});
  });
  return server;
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
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { value = v; }} />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => {
    value.app.setSession({ sessionId: "s1", listing: { images: [...PHOTOS] } });
  });
  return () => value;
}

/** The editor as the app mounts it (Workflow): only while a listing is open,
 *  so closing one unmounts it and opening the next mounts a fresh one. */
function Editor({ out }) {
  const form = useListingForm();
  useEffect(() => {
    out.form = form;
    return () => { out.form = null; };
  });
  return null;
}

function Shell({ out }) {
  const app = useApp();
  useEffect(() => { out.app = app; });
  return app.session ? <Editor out={out} /> : null;
}

async function mountShell() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const out = { app: null, form: null };
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Shell out={out} />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return out;
}

/** A fetch whose photo writes are answered only when the test says, with
 *  `status`; everything else is answered at once. */
function heldAnswers(status, detail) {
  const held = { sent: [], answerAll: () => {} };
  const waiting = [];
  held.fetch = vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes("/api/delete-image") || u.includes("/images/order")) {
      held.sent.push([u.includes("delete") ? "delete" : "order", JSON.parse(opts.body)]);
      return new Promise((resolve) => { waiting.push(resolve); });
    }
    return answer(200, {});
  });
  held.answerAll = () => {
    while (waiting.length) waiting.shift()(answer(status, { detail }));
  };
  return held;
}

/** The toast's Undo button, as the seller would press it. */
function undoButton() {
  return [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Undo");
}

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => { root.unmount(); });
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

describe("deleting a photo", () => {
  beforeEach(() => { localStorage.clear(); });

  it("takes it off the screen at once, in the session as well as the form, and offers Undo", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });

    expect(get().form.form.images).toEqual(["img_1.jpg", "img_3.jpg"]);
    expect(get().app.session.listing.images).toEqual(["img_1.jpg", "img_3.jpg"]);
    expect(document.body.textContent).toContain("Photo 2 deleted.");
    expect(undoButton()).toBeTruthy();
    // Nothing is gone from the server yet.
    expect(server.deletes).toEqual([]);
  });

  it("asks the server to delete it only once the Undo window has passed", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    // After the mount: mounting waits on a real timer.
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 1000); });
    expect(server.deletes).toEqual([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg"]);
    expect(server.order).toEqual(["img_1.jpg", "img_3.jpg"]);
    expect(get().form.form.images).toEqual(["img_1.jpg", "img_3.jpg"]);
  });

  it("puts the photo back in its place on Undo, and the server never hears of the delete", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    // After the mount: mounting waits on a real timer.
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    act(() => { undoButton().click(); });
    expect(get().form.form.images).toEqual(PHOTOS);
    expect(get().app.session.listing.images).toEqual(PHOTOS);

    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 2); });
    await settle();
    expect(server.deletes).toEqual([]);
    expect(server.order).toEqual(PHOTOS);
  });

  it("keeps the photo where it was in an order saved while it can still be undone", async () => {
    // The old regression, end to end: delete, then move what remains. The
    // server still holds the deleted photo, so the order sent has to as well
    // -- or it is refused as a listing that "changed somewhere else".
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    // After the mount: mounting waits on a real timer.
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await get().form.reorderImages(["img_3.jpg", "img_1.jpg"]); });
    expect(server.orders).toEqual([["img_3.jpg", "img_1.jpg", "img_2.jpg"]]);
    expect(get().form.form.images).toEqual(["img_3.jpg", "img_1.jpg"]);
    expect(document.body.textContent).not.toContain("Photo order not saved");

    // Undo: it comes back after the photo it followed.
    act(() => { undoButton().click(); });
    expect(get().form.form.images).toEqual(["img_3.jpg", "img_1.jpg", "img_2.jpg"]);

    // And a delete that does go through leaves the next move matching.
    await act(async () => { get().form.deleteImage("img_1.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    await settle();
    await act(async () => { await get().form.reorderImages(["img_2.jpg", "img_3.jpg"]); });
    expect(server.order).toEqual(["img_2.jpg", "img_3.jpg"]);
    expect(document.body.textContent).not.toContain("Photo order not saved");
  });

  it("deletes on the server as soon as the editor closes, with a request that outlives the page", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();

    await act(async () => { get().form.deleteImage("img_3.jpg"); });
    expect(server.deletes).toEqual([]);
    await act(async () => { root.unmount(); });
    root = null;
    await settle();
    expect(server.deletes).toEqual(["img_3.jpg"]);
    expect(server.keepalive).toEqual([true]);
  });

  it("deletes on the server when the app leaves the screen", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const uninstall = installAppLifecycle(window);
    try {
      const get = await mountEditor();
      await act(async () => { get().form.deleteImage("img_1.jpg"); });
      act(() => { window.dispatchEvent(new Event("pagehide")); });
      await settle();
      expect(server.deletes).toEqual(["img_1.jpg"]);
      // The Undo is over: pressing it now says so rather than pretending.
      act(() => { undoButton().click(); });
      expect(document.body.textContent).toContain("Too late to undo");
      expect(get().form.form.images).toEqual(["img_2.jpg", "img_3.jpg"]);
    } finally {
      uninstall();
    }
  });

  it("deletes on the server when another listing is opened", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => {
      get().app.setSession({ sessionId: "s2", listing: { images: ["img_1.jpg", "img_2.jpg"] } });
    });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg"]);
    // The other listing's photo of the same name is not touched.
    expect(get().form.form.images).toEqual(["img_1.jpg", "img_2.jpg"]);
  });

  it("takes which photos are left from the server once the delete is done", async () => {
    // Another tab removed img_1 meanwhile: the server's answer says so.
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    // After the mount: mounting waits on a real timer.
    vi.useFakeTimers();
    server.order = ["img_2.jpg", "img_3.jpg"];

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    await settle();
    expect(get().form.form.images).toEqual(["img_3.jpg"]);
    expect(get().app.session.listing.images).toEqual(["img_3.jpg"]);
  });

  it("puts the photo back, and says so, when the server delete fails", async () => {
    const server = fakeServer({ failDelete: { status: 503, detail: "Couldn't update this listing's photos just now." } });
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    // After the mount: mounting waits on a real timer.
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg"]);
    expect(get().form.form.images).toEqual(PHOTOS);
    expect(get().app.session.listing.images).toEqual(PHOTOS);
    expect(document.body.textContent).toContain("Couldn't delete the photo, so it's still in the listing");
  });

  it("never writes a delete that fails after the editor closed into the listing open now", async () => {
    const server = heldAnswers(403, "You can't change this listing.");
    vi.stubGlobal("fetch", server.fetch);
    const out = await mountShell();
    await act(async () => { out.app.setSession({ sessionId: "s1", listing: { images: [...PHOTOS] } }); });
    await act(async () => { out.form.deleteImage("img_2.jpg"); });

    // Closing the listing sends its held delete...
    await act(async () => { out.app.setSession(null); });
    await settle();
    expect(server.sent).toEqual([["delete", { session_id: "s1", name: "img_2.jpg" }]]);
    // ...and another listing is open by the time it is answered.
    await act(async () => { out.app.setSession({ sessionId: "s2", listing: { images: ["b_1.jpg", "b_2.jpg"] } }); });
    await act(async () => { server.answerAll(); });
    await settle();

    expect(out.app.session.sessionId).toBe("s2");
    expect(out.app.session.listing.images).toEqual(["b_1.jpg", "b_2.jpg"]);
    expect(out.form.form.images).toEqual(["b_1.jpg", "b_2.jpg"]);
    // The seller still hears that it did not happen.
    expect(document.body.textContent).toContain("Couldn't delete the photo");
  });

  it("never writes an order that fails after the editor closed into the listing open now", async () => {
    const server = heldAnswers(409, "This listing's photos changed somewhere else — reopen it and try the reorder again.");
    vi.stubGlobal("fetch", server.fetch);
    const out = await mountShell();
    await act(async () => { out.app.setSession({ sessionId: "s1", listing: { images: [...PHOTOS] } }); });
    await act(async () => { out.form.reorderImages(["img_3.jpg", "img_1.jpg", "img_2.jpg"]); });
    await settle();
    expect(server.sent).toEqual([["order", { images: ["img_3.jpg", "img_1.jpg", "img_2.jpg"] }]]);

    await act(async () => { out.app.setSession(null); });
    await act(async () => { out.app.setSession({ sessionId: "s2", listing: { images: ["b_1.jpg", "b_2.jpg"] } }); });
    await act(async () => { server.answerAll(); });
    await settle();

    expect(out.app.session.listing.images).toEqual(["b_1.jpg", "b_2.jpg"]);
    expect(out.form.form.images).toEqual(["b_1.jpg", "b_2.jpg"]);
    expect(document.body.textContent).toContain("Photo order not saved");
  });

  it("will not delete the last photo", async () => {
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    await act(async () => {
      get().app.setSession({ sessionId: "s3", listing: { images: ["img_9.jpg"] } });
    });
    await act(async () => { get().form.deleteImage("img_9.jpg"); });
    expect(get().form.form.images).toEqual(["img_9.jpg"]);
    expect(document.body.textContent).toContain("A listing needs at least one photo");
  });
});
