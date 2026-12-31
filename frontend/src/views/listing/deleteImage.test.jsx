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
 * Two more follow from sending deletes as the editor closes. An answer that
 * comes back after it has closed is said, but never written into the session
 * -- by then that may be another listing's. And a delete that may have
 * happened (its answer lost, or the server failing part way) is asked once
 * more, and is never reported as "still in the listing".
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
 *  of the stored list, and a delete takes the name out of it (and answers
 *  the same way for a name already gone, as the real route does). `lose`:
 *  how many delete answers are lost on the way back, after the server has
 *  done the delete -- what a phone between networks sees. */
function fakeServer({ failDelete = null, lose = 0 } = {}) {
  const server = { order: [...PHOTOS], deletes: [], orders: [], keepalive: [] };
  server.fetch = vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes("/api/delete-image")) {
      const { name } = JSON.parse(opts.body);
      server.deletes.push(name);
      server.keepalive.push(!!opts.keepalive);
      if (failDelete) return answer(failDelete.status, { detail: failDelete.detail });
      server.order = server.order.filter((n) => n !== name);
      if (server.deletes.length <= lose) return Promise.reject(new TypeError("Failed to fetch"));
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
function Editor({ onForm }) {
  const form = useListingForm();
  useEffect(() => {
    onForm(form);
    return () => onForm(null);
  });
  return null;
}

function Shell({ onApp, onForm }) {
  const app = useApp();
  useEffect(() => { onApp(app); });
  return app.session ? <Editor onForm={onForm} /> : null;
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
          <Shell onApp={(app) => { out.app = app; }} onForm={(form) => { out.form = form; }} />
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

  it("deletes on the server as soon as a publish, a save or an AI pass starts", async () => {
    // Each of them works from the listing as it is now, and a photo held for
    // Undo is not in it: it is deleted then, not half a minute later.
    const server = fakeServer();
    let finishRefine = () => {};
    vi.stubGlobal("fetch", vi.fn((url, opts) => (String(url).includes("/api/refine")
      ? new Promise((resolve) => { finishRefine = () => resolve(answer(503, { detail: "Busy." })); })
      : server.fetch(url, opts))));
    const get = await mountEditor();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    expect(server.deletes).toEqual([]);
    await act(async () => { get().form.refine("Make the title shorter"); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg"]);
    await act(async () => { finishRefine(); });
    await settle();
  });

  it("deletes on the server as soon as the photos change under it", async () => {
    // Photos added meanwhile are saved with the whole listing, without the
    // held photo: the list its Undo would have put it back into is gone.
    const server = fakeServer();
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { get().form.set("images", ["img_1.jpg", "img_3.jpg", "img_4.jpg"]); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg"]);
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

  it("puts the photo back, and says so, when the server refuses the delete", async () => {
    // A refusal is answered before the server changes anything, so the
    // photo is still in the listing -- and asking again would only be
    // refused again.
    const server = fakeServer({ failDelete: { status: 429, detail: "Too many requests at once — wait a moment and try again." } });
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

  it("asks once more when a delete's answer is lost, and takes the second answer", async () => {
    // Done on the server, the answer lost: asking again is safe (the route
    // answers a photo already gone like any other delete), and it is the
    // only way to find out.
    const server = fakeServer({ lose: 1 });
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg", "img_2.jpg"]);
    expect(get().form.form.images).toEqual(["img_1.jpg", "img_3.jpg"]);
    expect(get().app.session.listing.images).toEqual(["img_1.jpg", "img_3.jpg"]);
    expect(document.body.textContent).not.toContain("Couldn't");
  });

  it("never says the photo is still in the listing when no answer came back", async () => {
    // The server did delete it; neither answer arrived. The photo comes back
    // on screen (deleting it again settles it either way), and the seller is
    // told what is actually known.
    const server = fakeServer({ lose: 2 });
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg", "img_2.jpg"]);
    expect(server.order).toEqual(["img_1.jpg", "img_3.jpg"]);
    expect(get().form.form.images).toEqual(PHOTOS);
    expect(document.body.textContent).not.toContain("still in the listing");
    expect(document.body.textContent).toContain("Couldn't confirm the photo was deleted");
    expect(document.body.textContent).toContain("delete it again");
  });

  it("asks once more when the server fails part way, and says it could not confirm", async () => {
    // The route takes the photo out of the listing before it removes the
    // file, so a 500 may come from a delete that half happened.
    const server = fakeServer({ failDelete: { status: 500, detail: "We couldn't delete that photo just now. Try again in a moment." } });
    vi.stubGlobal("fetch", server.fetch);
    const get = await mountEditor();
    vi.useFakeTimers();

    await act(async () => { get().form.deleteImage("img_2.jpg"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS); });
    await settle();
    expect(server.deletes).toEqual(["img_2.jpg", "img_2.jpg"]);
    expect(get().form.form.images).toEqual(PHOTOS);
    expect(document.body.textContent).not.toContain("still in the listing");
    expect(document.body.textContent).toContain(
      "Couldn't confirm the photo was deleted: We couldn't delete that photo just now.");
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
