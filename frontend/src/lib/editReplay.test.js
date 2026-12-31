/* What the device kept is sent once the app is back -- and only where it
 * overwrites nothing.
 *
 * An edit the server never acknowledged stays in lib/editJournal. For a
 * listing the seller opens, the editor lays it back itself; for every other
 * listing (the one being edited when the phone killed the app) nothing
 * would ever send it, and the seller's text sat on the device until it
 * expired. What this pins: a kept edit goes out with the value it was made
 * over and is forgotten once acknowledged; a field changed elsewhere since
 * is never written over; a live listing is never written to; a listing
 * that is gone is said, not silently dropped -- and only when the server
 * says so to the account that kept the edit, since it answers 404 to a
 * signed-out or different account too; an account that signs out while
 * its edits are out is spoken of to nobody; the seller is told once, not
 * on every return to the app; and a dead connection ends the run with
 * everything kept.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { adoptSession, clearJournalFor, getEdit, putEdit } from "./editJournal";
import { replayMessage, replayPendingEdits } from "./editReplay";

function answer(body, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300, status,
    statusText: "",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

let calls = [];
function serve(handler) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url, opts = {}) => {
    const path = String(url);
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ path, method, body });
    return handler({ path, method, body });
  }));
}

const draft = (listing) => answer({ id: "s1", status: "draft", listing });
const patches = () => calls.filter((c) => c.method === "PATCH");

function keep(listing, base, mine, title = "Wool coat", account = "u1") {
  expect(putEdit(account, listing, { base, mine, title })).toBe(true);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("replaying what the device kept", () => {
  it("sends a kept edit with the value it was made over, and forgets it once the server has it", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    serve(({ method, body }) => (method === "PATCH"
      ? answer({ ok: true, listing: { title: body.title } })
      : draft({ title: "Old title", description: "Body" })));
    const told = [];

    const result = await replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });

    expect(patches().map((c) => [c.path, c.body])).toEqual([
      ["/api/listings/s1", { title: "New title", _base: { title: "Old title" } }],
    ]);
    expect(getEdit("u1", "s1")).toBe(null);
    expect(result.sent).toBe(1);
    expect(told).toEqual([expect.objectContaining({ kind: "sent", listing: "s1", fields: ["title"] })]);
    expect(replayMessage(told[0])).toBe(
      "Changes to “Wool coat” that hadn't reached the server are saved now.");
  });

  it("never writes over a field the server changed since, and sends the rest", async () => {
    keep("s1", { title: "Old title", description: "Body" },
      { title: "New title", description: "Typed on the bus" });
    serve(({ method }) => (method === "PATCH"
      ? answer({ ok: true })
      : draft({ title: "Old title", description: "Fixed on the desktop" })));
    const told = [];

    const result = await replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });

    expect(patches().map((c) => c.body)).toEqual([
      { title: "New title", _base: { title: "Old title" } },
    ]);
    // Kept, as typed and with what it was typed over, for the editor to
    // show as a conflict when the listing is opened.
    expect(getEdit("u1", "s1")).toMatchObject({
      mine: { description: "Typed on the bus" }, base: { description: "Body" },
    });
    expect(result.conflicts).toBe(1);
    expect(told).toEqual([expect.objectContaining({
      kind: "conflict", fields: ["description"], sent: ["title"] })]);
    expect(replayMessage(told[0])).toContain("“Wool coat” was also changed somewhere else");
  });

  it("tells about a conflict once, not every time the app comes back, until there is a new edit", async () => {
    keep("s1", { description: "Body" }, { description: "Typed on the bus" });
    serve(() => draft({ description: "Fixed on the desktop" }));
    const told = [];
    const tell = (e) => told.push(e);

    await replayPendingEdits({ account: "u1", tell });
    await replayPendingEdits({ account: "u1", tell });
    expect(told.map((e) => e.kind)).toEqual(["conflict"]);
    expect(patches()).toHaveLength(0);

    keep("s1", { description: "Body" }, { description: "Typed again" });
    await replayPendingEdits({ account: "u1", tell });
    expect(told.map((e) => e.kind)).toEqual(["conflict", "conflict"]);
  });

  it("forgets a field the server already holds, without sending it", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    serve(() => draft({ title: "New title" }));

    await replayPendingEdits({ account: "u1" });

    expect(patches()).toHaveLength(0);
    expect(getEdit("u1", "s1")).toBe(null);
  });

  it("never writes to a listing that is live, and keeps what was typed for the editor to offer", async () => {
    keep("s1", { price: 30 }, { price: 25 });
    serve(() => answer({ id: "s1", status: "published", listing: { price: 30 } }));
    const told = [];
    const tell = (e) => told.push(e);

    const result = await replayPendingEdits({ account: "u1", tell });
    await replayPendingEdits({ account: "u1", tell });

    expect(patches()).toHaveLength(0);
    expect(getEdit("u1", "s1")).toMatchObject({ live: true, mine: { price: 25 } });
    expect(result.live).toBe(1);
    expect(told.map((e) => e.kind)).toEqual(["live"]);
    expect(replayMessage(told[0])).toContain("is live, so the changes kept on this device");
  });

  it("keeps an edit whose listing is gone, marked, and says so once", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    // The same seller is still signed in, so the 404 means what it says.
    serve(({ path }) => (path === "/api/auth/me"
      ? answer({ user: { id: "u1" } })
      : answer({ detail: "Listing not found." }, 404)));
    const told = [];
    const tell = (e) => told.push(e);

    const result = await replayPendingEdits({ account: "u1", tell });
    expect(result.gone).toBe(1);
    expect(getEdit("u1", "s1")).toMatchObject({ gone: true, mine: { title: "New title" } });
    expect(told).toHaveLength(1);
    expect(replayMessage(told[0])).toBe(
      "“Wool coat” isn't on the server any more, so the changes kept on this device for it "
      + "can't be saved.");

    // Not asked about again; the seller's answer is what removes it.
    const before = calls.length;
    await replayPendingEdits({ account: "u1", tell });
    expect(calls.length).toBe(before);
    expect(told).toHaveLength(1);
    told[0].discard();
    expect(getEdit("u1", "s1")).toBe(null);
  });

  it("leaves the listing an editor has open to that editor", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    serve(() => draft({ title: "Old title" }));

    await replayPendingEdits({ account: "u1", isOpen: (id) => id === "s1" });

    expect(calls).toHaveLength(0);
    expect(getEdit("u1", "s1")).not.toBe(null);
  });

  it("stops at the first request that gets no answer, and keeps everything", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    keep("s2", { title: "Old" }, { title: "New" });
    serve(() => { throw new TypeError("Failed to fetch"); });

    const result = await replayPendingEdits({ account: "u1" });

    expect(calls).toHaveLength(1);
    expect(result.waiting).toBe(1);
    expect(getEdit("u1", "s1")).not.toBe(null);
    expect(getEdit("u1", "s2")).not.toBe(null);
  });

  it("keeps the edit of a listing the server failed on and goes on to the next", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    keep("s2", { title: "Old" }, { title: "New" });
    serve(({ path, method }) => {
      if (path === "/api/listings/s2" && method === "GET") {
        return answer({ detail: "Something went wrong on our side." }, 503);
      }
      if (method === "PATCH") return answer({ ok: true });
      return draft({ title: "Old title" });
    });
    const told = [];

    const result = await replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });

    expect(getEdit("u1", "s1")).toBe(null);
    expect(getEdit("u1", "s2")).toMatchObject({ mine: { title: "New" } });
    expect(result).toMatchObject({ sent: 1, waiting: 1 });
    // A failing server is not the seller's to act on; it is retried.
    expect(told.map((e) => e.kind)).toEqual(["sent"]);
  });

  it("keeps an edit the server refuses, with the server's reason, told once", async () => {
    keep("s1", { title: "Old title" }, { title: "x".repeat(90) });
    serve(({ method }) => (method === "PATCH"
      ? answer({ detail: "Titles can be at most 80 characters." }, 422)
      : draft({ title: "Old title" })));
    const told = [];
    const tell = (e) => told.push(e);

    await replayPendingEdits({ account: "u1", tell });
    await replayPendingEdits({ account: "u1", tell });

    expect(getEdit("u1", "s1")).not.toBe(null);
    expect(told.map((e) => e.kind)).toEqual(["failed"]);
    expect(replayMessage(told[0])).toBe(
      "Changes to “Wool coat” couldn't be saved. Titles can be at most 80 characters.");
  });

  it("keeps the edit when the listing went live between the read and the save", async () => {
    keep("s1", { price: 30 }, { price: 25 });
    let reads = 0;
    serve(({ method }) => {
      if (method === "PATCH") return answer({ detail: "This listing is live." }, 409);
      reads += 1;
      return answer({ id: "s1", status: reads === 1 ? "draft" : "published", listing: { price: 30 } });
    });
    const told = [];

    await replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });

    expect(getEdit("u1", "s1")).toMatchObject({ live: true, mine: { price: 25 } });
    expect(told.map((e) => e.kind)).toEqual(["live"]);
  });

  it("keeps a value typed over while the save was out", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    serve(({ method }) => {
      if (method === "PATCH") {
        // An editor opened meanwhile and the seller kept typing.
        putEdit("u1", "s1", { base: { title: "Old title" }, mine: { title: "Newer title" } });
        return answer({ ok: true });
      }
      return draft({ title: "Old title" });
    });

    await replayPendingEdits({ account: "u1" });

    expect(getEdit("u1", "s1")).toMatchObject({ mine: { title: "Newer title" } });
  });

  it("only touches the signed-in account's edits", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" }, "Wool coat", "u1");
    keep("s9", { title: "Theirs" }, { title: "Theirs, edited" }, "Lamp", "u2");
    serve(({ method }) => (method === "PATCH" ? answer({ ok: true }) : draft({ title: "Old title" })));

    await replayPendingEdits({ uid: "u1" });

    expect(calls.every((c) => c.path === "/api/listings/s1")).toBe(true);
    expect(getEdit("u2", "s9")).not.toBe(null);
  });

  it("runs one replay at a time, and once more for calls made during it", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    // The first request hangs and then fails, as one sent into a dead
    // connection does; every request after it is answered.
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    serve(async ({ method }) => {
      if (calls.length === 1) {
        await held;
        throw new TypeError("Failed to fetch");
      }
      return method === "PATCH" ? answer({ ok: true }) : draft({ title: "Old title" });
    });

    const first = replayPendingEdits({ account: "u1" });
    // The connection comes back while the first run is still waiting.
    const second = replayPendingEdits({ account: "u1" });
    const third = replayPendingEdits({ account: "u1" });
    expect(third).toBe(second);
    letGo();

    expect((await first).waiting).toBe(1);
    expect((await second).sent).toBe(1);
    expect(getEdit("u1", "s1")).toBe(null);
    expect(patches()).toHaveLength(1);
  });

  it("runs the replay after the current one for the account that asked last", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" }, "Wool coat", "u1");
    keep("s9", { title: "Old" }, { title: "New" }, "Lamp", "u2");
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    serve(async ({ method }) => {
      if (calls.length === 1) {
        await held;
        throw new TypeError("Failed to fetch");
      }
      return method === "PATCH" ? answer({ ok: true }) : draft({ title: "Old" });
    });

    const first = replayPendingEdits({ account: "u1" });
    // The app came back to the screen while u1's run was out...
    replayPendingEdits({ account: "u1" });
    // ...and then u1 signed out and u2 signed in on the same phone.
    adoptSession("u2");
    const theirs = replayPendingEdits({ account: "u2" });
    letGo();
    await first;
    await theirs;

    // u2's kept edit went now, not at the next return of the app.
    expect(patches().map((c) => c.path)).toEqual(["/api/listings/s9"]);
    expect(getEdit("u2", "s9")).toBe(null);
  });

  it("calls a listing gone only when the server says so to the account that kept the edit", async () => {
    // The server answers 404 for a listing that is gone, for another
    // account's, and for every listing once the session has expired or was
    // signed out from another device. Only the first is a reason to tell
    // the seller their listing has gone -- the others are a sign-in away
    // from saving, and a seller told "gone" may throw the edit away.
    keep("s1", { title: "Old title" }, { title: "New title" });
    let me = { user: null };
    serve(({ path }) => (path === "/api/auth/me"
      ? answer(me)
      : answer({ detail: "Listing not found." }, 404)));
    const told = [];
    const tell = (e) => told.push(e);

    // Signed out from another device: nothing said, nothing marked.
    expect(await replayPendingEdits({ account: "u1", tell })).toMatchObject({ gone: 0, waiting: 1 });
    // Another seller now signed in on this device: the same.
    me = { user: { id: "u2" } };
    expect(await replayPendingEdits({ account: "u1", tell })).toMatchObject({ gone: 0, waiting: 1 });
    expect(told).toEqual([]);
    expect(getEdit("u1", "s1").gone).toBeFalsy();
    expect(getEdit("u1", "s1").mine).toEqual({ title: "New title" });

    // The seller who kept it, still signed in: it really has gone.
    me = { user: { id: "u1" } };
    expect((await replayPendingEdits({ account: "u1", tell })).gone).toBe(1);
    expect(told.map((e) => e.kind)).toEqual(["gone"]);
  });

  it("tells nobody about the edits of an account that signed out while they were being read", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" }, "Wool coat");
    keep("s2", { title: "Old" }, { title: "New" }, "Lamp");
    let reached;
    const out = new Promise((r) => { reached = r; });
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    serve(async ({ path }) => {
      if (path === "/api/auth/me") return answer({ user: null });
      reached();
      await held;
      // Signed out: the server answers as it does a stranger.
      return answer({ detail: "Listing not found." }, 404);
    });
    const told = [];

    const running = replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });
    await out;
    clearJournalFor("u1");
    letGo();
    await running;

    // Whoever holds the device now hears nothing of "Wool coat" or "Lamp",
    // and nothing is written back for the account that left.
    expect(told).toEqual([]);
    expect(calls.filter((c) => c.path.startsWith("/api/listings/"))).toHaveLength(1);
    expect(getEdit("u1", "s1")).toBe(null);
    expect(getEdit("u1", "s2")).toBe(null);
  });

  it("says nothing of a save that landed after another seller signed in on the device", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    let reached;
    const out = new Promise((r) => { reached = r; });
    let letGo;
    const held = new Promise((r) => { letGo = r; });
    serve(async ({ method, body }) => {
      if (method !== "PATCH") return draft({ title: "Old title" });
      reached();
      await held;
      return answer({ ok: true, listing: { title: body.title } });
    });
    const told = [];

    const running = replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });
    await out;
    adoptSession("u2");
    letGo();
    await running;

    expect(told).toEqual([]);
    expect(getEdit("u1", "s1")).toBe(null);
  });

  it("says nothing it cannot know when a refused save cannot be checked", async () => {
    // 409 is "went live" or "a field moved"; which one, only the listing
    // says. Without it, nothing is told and everything is kept.
    keep("s1", { title: "Old title" }, { title: "New title" });
    let reads = 0;
    serve(({ method }) => {
      if (method === "PATCH") return answer({ detail: "Conflict." }, 409);
      reads += 1;
      if (reads > 1) throw new TypeError("Failed to fetch");
      return draft({ title: "Old title" });
    });
    const told = [];

    const result = await replayPendingEdits({ account: "u1", tell: (e) => told.push(e) });

    expect(told).toEqual([]);
    expect(result).toMatchObject({ conflicts: 0, waiting: 1 });
    expect(getEdit("u1", "s1")).toMatchObject({ mine: { title: "New title" } });
    expect(getEdit("u1", "s1").told).toBeUndefined();
  });

  it("does nothing without an account", async () => {
    keep("s1", { title: "Old title" }, { title: "New title" });
    serve(() => draft({ title: "Old title" }));
    expect(await replayPendingEdits({})).toEqual(
      { sent: 0, conflicts: 0, live: 0, gone: 0, waiting: 0 });
    expect(calls).toHaveLength(0);
  });
});
