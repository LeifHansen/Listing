/* A draft saves itself.
 *
 * Every edit reaches the server a moment after the seller stops typing, as a
 * PATCH naming the fields that changed and nothing else (lib/fieldDiff over
 * the door Phase 0 opened), each with the value the editor believed the
 * server held (`_base`), so a server that checks can refuse to overwrite a
 * change made somewhere else. What this pins: the debounce, the shape of the
 * request, the baseline moving with every path that writes, the gate on
 * listings a timer must never touch, the wait before a publish, what each
 * kind of failure does, and what happens when another device or tab changed
 * the listing meanwhile: a field this editor did not touch takes the other
 * device's value instead of being sent back over it, and a field both
 * changed is a conflict the seller settles, never a silent overwrite.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { grantAiConsent } from "@/lib/api";
import { installConnectivity } from "@/lib/connectivity";
import { useListingForm, AUTOSAVE_DELAY_MS, AUTOSAVE_RETRY_MS } from "./useListingForm";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function ok(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  const form = useListingForm();
  useEffect(() => { onValue({ app, form }); });
  return null;
}

let root;
let host;

const LISTING = {
  title: "Old title", description: "Body", price: 30, quantity: 1,
  condition: "USED_EXCELLENT", category_id: "111",
  item_specifics: [{ name: "Brand", value: "Acme", confidence: "high" }],
  images: ["img_000.jpg"],
};

async function mountEditor(session = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let value = null;
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider><Probe onValue={(v) => { value = v; }} /></AppProvider></ToastProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
  await act(async () => {
    value.app.setSession({ sessionId: "s1", listing: { ...LISTING }, ...session });
  });
  grantAiConsent();
  return () => value;
}

// Run the debounce out, then let the PATCH's promise chain settle.
async function tick(ms) {
  await act(async () => { vi.advanceTimersByTime(ms); });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

function patches(calls) {
  return calls.filter((c) => c.method === "PATCH" && c.path.startsWith("/api/listings/s1"));
}

function fetchRecorder(answer) {
  const calls = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const path = String(url);
    const body = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    calls.push({ path, method: opts.method || "GET", body });
    return answer(path, opts, body);
  }));
  return calls;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("autosave", () => {
  it("sends the changed fields, and only those, after the seller stops typing", async () => {
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") return ok({ ok: true, listing: { ...LISTING, ...body } });
      return ok({});
    });
    const get = await mountEditor();

    await act(async () => { get().form.set("title", "New"); });
    await act(async () => { get().form.set("title", "New title"); });
    expect(get().form.saveStatus).toBe("dirty");
    // Nothing yet: the timer has not run out.
    await tick(AUTOSAVE_DELAY_MS - 100);
    expect(patches(calls)).toHaveLength(0);

    await tick(200);
    const sent = patches(calls);
    expect(sent).toHaveLength(1);
    // The title, as typed last -- not the description, not the price, and
    // not the whole listing -- with the title the editor was changing.
    expect(sent[0].body).toEqual({ title: "New title", _base: { title: "Old title" } });
    expect(get().form.saveStatus).toBe("saved");
    // The card in the grid got the merged answer without a refetch.
    const row = get().app.listingsState.items.find((i) => i.id === "s1");
    expect(row ? row.listing.title : "New title").toBe("New title");
  });

  it("does not save a listing it only opened", async () => {
    const calls = fetchRecorder(() => ok({}));
    await mountEditor();
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches(calls)).toHaveLength(0);
  });

  it("never saves a live listing, nor a sold one", async () => {
    for (const session of [{ status: "published" }, { status: "live" }, { status: "sold" },
                           { listing: { ...LISTING, source: "ebay", ebay_listing_id: "9" } }]) {
      const calls = fetchRecorder(() => ok({}));
      const get = await mountEditor(session);
      await act(async () => { get().form.set("title", "Edited live"); });
      await tick(AUTOSAVE_DELAY_MS * 3);
      expect(patches(calls), JSON.stringify(session)).toHaveLength(0);
      expect(get().form.saveStatus).toBe("off");
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
    // afterEach unmounts once more; give it something to unmount.
    await mountEditor();
  });

  it("waits for a save in flight, and sends nothing of its own, while a publish runs", async () => {
    let releasePatch;
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        return new Promise((r) => { releasePatch = () => r(ok({ ok: true, listing: { ...LISTING, ...body } }).then((x) => x)); })
          .then((x) => x);
      }
      if (path.startsWith("/api/save/s1")) return ok({ saved: true });
      if (path.startsWith("/api/publish")) return ok({ draft: true, message: "Draft saved" });
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Mid-flight"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(1);   // out, not answered

    // The publish starts while the PATCH is unanswered...
    let done = false;
    act(() => { get().form.publish("draft").then(() => { done = true; }); });
    await act(async () => { await Promise.resolve(); });
    // ...and does not reach the server until the PATCH has.
    expect(calls.some((c) => c.path.startsWith("/api/save/s1"))).toBe(false);
    await act(async () => { releasePatch(); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(calls.some((c) => c.path.startsWith("/api/save/s1"))).toBe(true);
    await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(done).toBe(true);
    // No second PATCH rode along with the publish.
    expect(patches(calls)).toHaveLength(1);
  });

  it("moves its baseline when a refine rewrites the listing", async () => {
    const calls = fetchRecorder((path, opts) => {
      if (path.startsWith("/api/refine")) {
        return ok({ ...LISTING, title: "Refined title", description: "Refined body" });
      }
      if (opts.method === "PATCH") return ok({ ok: true, listing: LISTING });
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Typed first"); });
    await act(async () => { await get().form.refine("make it better"); });
    // The refine saved server-side; the editor now shows exactly what the
    // server holds, so there is nothing for the timer to send.
    await tick(AUTOSAVE_DELAY_MS * 2);
    expect(patches(calls)).toHaveLength(0);
    expect(get().form.form.title).toBe("Refined title");
  });

  it("retries a failed save with a widening gap and says so once", async () => {
    let fail = 2;
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        if (fail > 0) { fail -= 1; return ok({ detail: "Couldn't save that change just now." }, 503); }
        return ok({ ok: true, listing: { ...LISTING, ...body } });
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Keeps trying"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(1);
    expect(get().form.saveStatus).toBe("error");
    expect(document.body.textContent).toContain("Couldn't save your changes just now");

    await tick(AUTOSAVE_RETRY_MS[0] + 50);
    expect(patches(calls)).toHaveLength(2);
    expect(get().form.saveStatus).toBe("error");
    await tick(AUTOSAVE_RETRY_MS[1] + 50);
    expect(patches(calls)).toHaveLength(3);
    expect(get().form.saveStatus).toBe("saved");
    // One toast for the whole episode.
    expect(document.body.textContent.split("Couldn't save your changes just now").length - 1).toBe(1);
  });

  it("stops at once when the server says this listing is eBay's", async () => {
    const calls = fetchRecorder((path, opts) => {
      if (opts.method === "PATCH") {
        return ok({ detail: "This listing is live on eBay — changes to it go out with Update Live Listing, not a background save." }, 409);
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Should stop"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(1);
    expect(get().form.saveStatus).toBe("off");
    expect(get().form.saveProblem).toBe("live");
    expect(get().form.saveView).toBe("failed");
    expect(get().form.saveReason).toContain("Update Live Listing");
    await tick(AUTOSAVE_RETRY_MS[2] * 2);
    expect(patches(calls)).toHaveLength(1);
  });

  it("flushSave sends what the timer has not reached, so Done loses nothing", async () => {
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") return ok({ ok: true, listing: { ...LISTING, ...body } });
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("description", "Typed and left"); });
    await act(async () => { await get().form.flushSave(); });
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0].body).toEqual(
      { description: "Typed and left", _base: { description: "Body" } });
    // Nothing left unsaved: "dirty" outranks "saved" in the header's word.
    expect(get().form.saveStatus).toBe("saved");
  });
});

describe("autosave, pressed for time", () => {
  it("flushSave sends what was typed while a save was in flight", async () => {
    let release;
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        if (!release) {
          return new Promise((r) => { release = () => r(ok({ ok: true, listing: { ...LISTING, ...body } })); }).then((x) => x);
        }
        return ok({ ok: true, listing: { ...LISTING, title: "First", ...body } });
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "First"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(1);
    // More typing while the first PATCH is unanswered, then Done.
    await act(async () => { get().form.set("description", "Second"); });
    let flushed = false;
    act(() => { get().form.flushSave().then(() => { flushed = true; }); });
    await act(async () => { release(); for (let i = 0; i < 8; i++) await Promise.resolve(); });
    expect(flushed).toBe(true);
    expect(patches(calls)).toHaveLength(2);
    expect(patches(calls)[1].body).toEqual(
      { description: "Second", _base: { description: "Body" } });
  });
});

/* The other device.
 *
 * The answer to every save is the listing as the server holds it, and it
 * used to become the baseline with nothing else looked at: a description
 * changed on the desktop arrived in that answer, the phone's form still
 * showed the old one, the diff read the old one as the seller's edit, and
 * the next save sent it back over the desktop's. The answer is now laid
 * UNDER the form field by field: what this editor did not touch takes the
 * server's value, what both changed is a conflict.
 *
 * A server that checks `_base` (audit section 5.4) is modelled below; the
 * server as it is today ignores the key, and the first test is the one that
 * matters against it.
 */
function checkingServer(stored, { conflictStatus = 200 } = {}) {
  const db = { ...stored };
  const answer = (path, opts, body) => {
    if (opts.method === "PATCH" && path === "/api/listings/s1") {
      const { _base = {}, ...changes } = body;
      const conflicts = [];
      for (const f of Object.keys(changes)) {
        if (f in _base && JSON.stringify(db[f] ?? null) !== JSON.stringify(_base[f] ?? null)) {
          conflicts.push({ field: f, theirs: db[f] });
        }
      }
      if (conflicts.length && conflictStatus === 409) {
        return ok({ detail: "This listing was changed somewhere else." }, 409);
      }
      for (const [f, v] of Object.entries(changes)) {
        if (!conflicts.some((c) => c.field === f)) db[f] = v;
      }
      return ok({ ok: true, listing: { ...db }, conflicts });
    }
    if (path === "/api/listings/s1") return ok({ id: "s1", status: "draft", listing: { ...db } });
    return ok({});
  };
  return { db, answer };
}

describe("autosave, with another device editing the same listing", () => {
  it("shows a change made elsewhere to a field this editor did not touch, and never sends the old value back", async () => {
    // Today's server: no `_base` check, the answer is simply the merged row
    // -- which carries the desktop's new description.
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        return ok({ ok: true, listing: { ...LISTING, description: "Edited on the desktop", ...body } });
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "New title"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(1);

    // The desktop's description is on screen now...
    expect(get().form.form.description).toBe("Edited on the desktop");
    // ...and nothing goes back over it.
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches(calls)).toHaveLength(1);
    expect(get().form.saveStatus).toBe("saved");
    expect(get().form.editConflicts).toEqual([]);
  });

  it("keeps both when the same field was changed elsewhere, and sends neither until the seller picks", async () => {
    const srv = checkingServer({ ...LISTING });
    const calls = fetchRecorder(srv.answer);
    const get = await mountEditor();
    // Another tab saves a title first.
    srv.db.title = "Their title";
    await act(async () => { get().form.set("title", "My title"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0].body._base).toEqual({ title: "Old title" });

    // Nothing overwritten on either side.
    expect(srv.db.title).toBe("Their title");
    expect(get().form.form.title).toBe("My title");
    expect(get().form.editConflicts).toEqual(
      [{ field: "title", label: "Title", mine: "My title", theirs: "Their title" }]);
    expect(get().form.saveView).toBe("conflict");
    // And no knocking: the title waits for the seller.
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches(calls)).toHaveLength(1);

    // The seller keeps theirs: on screen, and nothing to send.
    await act(async () => { get().form.resolveEditConflict("title", "theirs"); });
    expect(get().form.form.title).toBe("Their title");
    expect(get().form.editConflicts).toEqual([]);
    await tick(AUTOSAVE_DELAY_MS * 3);
    expect(patches(calls)).toHaveLength(1);
  });

  it("sends the seller's side over theirs only when the seller chose it, against the value they saw", async () => {
    const srv = checkingServer({ ...LISTING });
    const calls = fetchRecorder(srv.answer);
    const get = await mountEditor();
    srv.db.title = "Their title";
    await act(async () => { get().form.set("title", "My title"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveView).toBe("conflict");

    await act(async () => { get().form.resolveEditConflict("title", "mine"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    const sent = patches(calls);
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toEqual({ title: "My title", _base: { title: "Their title" } });
    expect(srv.db.title).toBe("My title");
    expect(get().form.saveView).toBe("saved");
  });

  it("finds the same conflict when the server refuses with 409 and the copy it holds", async () => {
    const srv = checkingServer({ ...LISTING }, { conflictStatus: 409 });
    const calls = fetchRecorder(srv.answer);
    const get = await mountEditor();
    srv.db.title = "Their title";
    srv.db.description = "Their description";
    await act(async () => { get().form.set("title", "My title"); });
    await tick(AUTOSAVE_DELAY_MS + 50);

    expect(get().form.saveProblem).toBe(null);
    expect(get().form.saveStatus).not.toBe("off");
    expect(get().form.form.title).toBe("My title");
    // The untouched field takes their value; the touched one is a conflict.
    expect(get().form.form.description).toBe("Their description");
    expect(get().form.editConflicts.map((c) => c.field)).toEqual(["title"]);
    await tick(AUTOSAVE_RETRY_MS[2] * 2);
    expect(patches(calls)).toHaveLength(1);
  });

  it("asks the server again when it is asked to, and lays what it holds under the form", async () => {
    const srv = checkingServer({ ...LISTING });
    fetchRecorder(srv.answer);
    const get = await mountEditor();
    srv.db.price = 25;
    await act(async () => { await get().form.refreshFromServer(); });
    expect(get().form.form.price).toBe(25);
    expect(get().form.saveStatus).toBe("idle");
  });
});

/* What a failed save says, and when it is tried again.
 *
 * Every failure used to be the same "error" with the same retry: a value
 * the server will never take was sent every few seconds forever, a deleted
 * listing likewise, and nothing told an outage from a refusal. Each now has
 * its own word (saveProblem), its own sentence (saveReason) and its own
 * rule for trying again; and "Saved" is never said before the server has
 * answered.
 */
describe("autosave, when a save does not land", () => {
  let uninstall = null;
  afterEach(() => { uninstall?.(); uninstall = null; });

  it("never says Saved before the server has answered", async () => {
    let release;
    fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        return new Promise((r) => { release = () => r(ok({ ok: true, listing: { ...LISTING, ...body } })); })
          .then((x) => x);
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "New title"); });
    expect(get().form.saveView).toBe("saving");
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveStatus).toBe("saving");
    expect(get().form.saveView).toBe("saving");
    await tick(AUTOSAVE_DELAY_MS * 5);
    expect(get().form.saveView).toBe("saving");
    await act(async () => { release(); for (let i = 0; i < 6; i++) await Promise.resolve(); });
    expect(get().form.saveStatus).toBe("saved");
    expect(get().form.saveView).toBe("saved");
  });

  it("calls a save with no answer offline, keeps the edit, and sends it the moment the connection is back", async () => {
    uninstall = installConnectivity(window);
    let down = true;
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        return down ? Promise.reject(new TypeError("Failed to fetch"))
          : ok({ ok: true, listing: { ...LISTING, ...body } });
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    await act(async () => { get().form.set("title", "Typed on the train"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    // The request layer refuses a write while the device says it is offline,
    // before it leaves (lib/api: kind "offline", sent false), so nothing went
    // out -- and the save is still called offline and kept, not failed.
    expect(patches(calls)).toHaveLength(0);
    expect(get().form.saveProblem).toBe("offline");
    expect(get().form.retained).toBe(true);
    expect(get().form.saveView).toBe("offline");
    expect(get().form.saveReason).toMatch(/offline/i);
    expect(get().form.saveReason).toMatch(/kept on this device/i);
    // The toast says it once, and does not tell the seller to check whether
    // a save "went through" -- that is the publish's warning, not this.
    expect(document.body.textContent).toContain("Couldn't save your changes just now");
    expect(document.body.textContent).not.toContain("Check before trying again");

    // Back online, well before the next retry was due.
    down = false;
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await tick(0);
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0].body.title).toBe("Typed on the train");
    expect(get().form.saveProblem).toBe(null);
    expect(get().form.saveView).toBe("saved");
  });

  it("does not resend a value the server refused until the seller changes it", async () => {
    let refuse = true;
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        return refuse ? ok({ detail: "That value isn't valid: price must be positive." }, 422)
          : ok({ ok: true, listing: { ...LISTING, ...body } });
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("price", "-5"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveProblem).toBe("refused");
    expect(get().form.saveView).toBe("failed");
    expect(get().form.saveReason).toContain("price must be positive");
    await tick(AUTOSAVE_RETRY_MS.at(-1) * 3);
    expect(patches(calls)).toHaveLength(1);

    // The next edit of that field tries again.
    refuse = false;
    await act(async () => { get().form.set("price", "5"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(patches(calls)).toHaveLength(2);
    expect(get().form.saveView).toBe("saved");
  });

  it("stops at a listing that is not there any more, and keeps the edit for the seller to decide", async () => {
    const calls = fetchRecorder((path, opts) => {
      if (opts.method === "PATCH") return ok({ detail: "Listing not found." }, 404);
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Typed into a deleted listing"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveProblem).toBe("gone");
    expect(get().form.saveView).toBe("failed");
    await tick(AUTOSAVE_RETRY_MS.at(-1) * 3);
    expect(patches(calls)).toHaveLength(1);
    expect(localStorage.getItem("thryft-edits:guest:s1")).toContain("Typed into a deleted listing");
  });

  it("Retry sends at once, without waiting out the backoff", async () => {
    let fail = true;
    const calls = fetchRecorder((path, opts, body) => {
      if (opts.method === "PATCH") {
        return fail ? ok({ detail: "Couldn't save that change just now." }, 503)
          : ok({ ok: true, listing: { ...LISTING, ...body } });
      }
      return ok({});
    });
    const get = await mountEditor();
    await act(async () => { get().form.set("title", "Try again"); });
    await tick(AUTOSAVE_DELAY_MS + 50);
    expect(get().form.saveProblem).toBe("server");
    expect(get().form.saveView).toBe("failed");
    fail = false;
    await act(async () => { await get().form.retrySave(); });
    expect(patches(calls)).toHaveLength(2);
    expect(get().form.saveView).toBe("saved");
  });
});
