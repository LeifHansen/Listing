/* The device queue: one photo at a time, out of the seller's way.
 *
 * What an upload asked this device to cut is worked through serially, as
 * each photo comes back cut the screen hears about it, and the photo open in
 * the studio waits its turn at the back. A photo the device could not cut is
 * given up on WITH its reason (so it is not offered forever); a device that
 * cannot cut at all ends the run and leaves the rest pending for one that
 * can. Stop cancels the photo in hand and lets go of the rest; sign-out
 * forgets everything.
 *
 * And it says what it did: which photos it cut and which it kept as shot
 * (the grid marks the cut ones), and, once a run ends, a summary that stays
 * until it is dismissed. Stop used to leave the photo in hand being cut and
 * SAVED with the answer dropped on the floor, so the tile showed the photo
 * as shot over a server copy that was the cutout.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cutPhoto = vi.fn();
vi.mock("./service", () => ({
  checkLocal: vi.fn(async () => ({ status: "ready" })),
  localUsable: () => true,
  cutPhoto: (...a) => cutPhoto(...a),
}));

import { createCutoutQueue } from "./queue";
import { LocalCutoutError } from "./errors";

let posts;
let pending;

function respond(body) {
  return Promise.resolve({ ok: true, status: 200, headers: { get: () => "application/json" },
                           json: () => Promise.resolve(body), text: () => Promise.resolve("") });
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(q) {
  for (let i = 0; i < 50 && q.getState().running; i++) await tick();
}

beforeEach(() => {
  posts = [];
  pending = [];
  cutPhoto.mockReset();
  cutPhoto.mockImplementation(async ({ name }) => ({ version: 1, updated_at: `t-${name}` }));
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes("/api/cutout/pending")) return respond({ photos: pending });
    posts.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
    return respond({ ok: true });
  }));
});

afterEach(() => vi.unstubAllGlobals());

const photo = (name, sid = "s1") => ({ session_id: sid, name, kind: "item" });

describe("the device queue", () => {
  it("works through what waits, in order, telling the screen as it goes", async () => {
    const done = [];
    const finished = vi.fn();
    const q = createCutoutQueue({ onPhotoDone: (p, saved) => done.push([p.name, saved.updated_at]),
                                  onFinished: finished });
    pending = [photo("img_000.jpg"), photo("img_001.jpg")];
    await q.refresh();
    await settle(q);
    expect(cutPhoto.mock.calls.map((c) => c[0].name)).toEqual(["img_000.jpg", "img_001.jpg"]);
    expect(cutPhoto.mock.calls[0][0].origin).toBe("queue");
    expect(done).toEqual([["img_000.jpg", "t-img_000.jpg"], ["img_001.jpg", "t-img_001.jpg"]]);
    expect(finished).toHaveBeenCalledTimes(1);
    expect(q.getState()).toMatchObject({ running: false, done: 2, total: 2 });
  });

  it("asks the seller's switch, at the time, whether the cloud may help", async () => {
    let allowed = false;
    const q = createCutoutQueue({ cloudAllowed: () => allowed });
    q.add([photo("img_000.jpg")]);
    await settle(q);
    allowed = true;
    q.add([photo("img_001.jpg")]);
    await settle(q);
    expect(cutPhoto.mock.calls.map((c) => c[0].allowCloud)).toEqual([false, true]);
  });

  it("leaves the photo open in the studio until last", async () => {
    const q = createCutoutQueue();
    q.setEditing("s1", "img_000.jpg");
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await tick();
    expect(cutPhoto.mock.calls[0][0].name).toBe("img_001.jpg");
    q.setEditing(null, null);
    await new Promise((r) => setTimeout(r, 2100));
    await settle(q);
    expect(cutPhoto.mock.calls.map((c) => c[0].name)).toEqual(["img_001.jpg", "img_000.jpg"]);
  }, 5000);

  it("gives up on one photo with its reason, and goes on", async () => {
    cutPhoto.mockImplementationOnce(async () => { throw new LocalCutoutError("nothing_found"); });
    const q = createCutoutQueue();
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await settle(q);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toContain("/api/cutout/skip");
    expect(posts[0].body).toMatchObject({ session_id: "s1", name: "img_000.jpg" });
    expect(posts[0].body.reason).toMatch(/No item was found/);
    expect(q.getState()).toMatchObject({ done: 1, failed: 1 });
  });

  it("waits for a model that is not on the device yet, giving up on nothing", async () => {
    // The phone was off Wi-Fi when the pile came in. That is about the
    // phone, not about any photo: the pile stays pending for the next time
    // the app opens, by when the model has usually arrived.
    cutPhoto.mockImplementation(async () => { throw new LocalCutoutError("model_not_downloaded"); });
    const q = createCutoutQueue({ cloudAllowed: () => false });
    q.add([photo("img_000.jpg"), photo("img_001.jpg"), photo("img_002.jpg")]);
    await settle(q);
    expect(cutPhoto).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(0);
    expect(q.getState()).toMatchObject({ running: false, failed: 0 });
    expect(q.getState().message).toMatch(/hasn't downloaded/);
  });

  it("gives up on nothing when the device could not try and the cloud is down", async () => {
    // The seller allows the cloud, the cloud is out of images, and this
    // phone's model has not arrived. It used to give up on every photo in
    // the pile, one after another, though the phone could cut them all a
    // few minutes later.
    cutPhoto.mockImplementation(async () => {
      throw Object.assign(new Error("Background removal is unavailable right now."),
                          { status: 503, deviceCode: "model_not_downloaded" });
    });
    const q = createCutoutQueue({ cloudAllowed: () => true });
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await settle(q);
    expect(cutPhoto).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(0);
    expect(q.getState()).toMatchObject({ running: false, failed: 0 });
  });

  it("still goes on past a photo the cloud itself refused, on a device that can't cut", async () => {
    // An older iPhone, cloud allowed: a close-up the cloud will not cut is
    // about that photo. The next one goes to the cloud as usual.
    cutPhoto.mockImplementationOnce(async () => {
      throw Object.assign(new Error("This is a close-up — it was kept as shot."),
                          { status: 422, deviceCode: "os_version" });
    });
    const q = createCutoutQueue({ cloudAllowed: () => true });
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await settle(q);
    expect(cutPhoto).toHaveBeenCalledTimes(2);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ name: "img_000.jpg" });
    expect(q.getState()).toMatchObject({ done: 1, failed: 1 });
  });

  it("stops at a device that cannot cut at all, leaving the rest waiting", async () => {
    cutPhoto.mockImplementation(async () => { throw new LocalCutoutError("unsupported"); });
    const q = createCutoutQueue({ cloudAllowed: () => false });
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await settle(q);
    expect(cutPhoto).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(0);   // nothing given up on: still pending server-side
  });

  it("does not take the same photo twice", async () => {
    const q = createCutoutQueue();
    pending = [photo("img_000.jpg")];
    q.add([photo("img_000.jpg")]);
    await q.refresh();
    await settle(q);
    expect(cutPhoto).toHaveBeenCalledTimes(1);
  });

  it("cancels the photo in hand on Stop, and starts no other", async () => {
    let signal;
    cutPhoto.mockImplementation((args) => {
      signal = args.signal;
      return new Promise((resolve, reject) => {
        args.signal.addEventListener("abort", () => reject(new LocalCutoutError("cancelled")));
      });
    });
    const done = vi.fn();
    const q = createCutoutQueue({ onPhotoDone: done });
    q.add([photo("img_000.jpg"), photo("img_001.jpg"), photo("img_002.jpg")]);
    await tick();
    expect(signal.aborted).toBe(false);
    q.stop();
    expect(signal.aborted).toBe(true);
    await tick();
    expect(done).not.toHaveBeenCalled();
    expect(cutPhoto).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(0);   // nothing given up on: all three wait
    // The two never reached, and the one cancelled in hand, wait for next time.
    expect(q.getState()).toMatchObject({
      running: false, stopped: true, finished: true, done: 0, notStarted: 3,
    });
  });

  it("still tells the screen about a photo whose cutout was saved as Stop was pressed", async () => {
    // The save had gone out: the server holds the cutout, so the tile must
    // stop showing the photo as shot.
    let release;
    cutPhoto.mockImplementation(() => new Promise((r) => { release = r; }));
    const done = vi.fn();
    const q = createCutoutQueue({ onPhotoDone: done });
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await tick();
    q.stop();
    release({ version: 1, provider: "ios" });
    await tick();
    expect(done).toHaveBeenCalledTimes(1);
    expect(done.mock.calls[0][0].name).toBe("img_000.jpg");
    expect(cutPhoto).toHaveBeenCalledTimes(1);
    expect(q.getState()).toMatchObject({ running: false, stopped: true, done: 1, notStarted: 1 });
    expect(q.outcomeOf("s1", "img_000.jpg")).toMatchObject({ state: "cut", provider: "ios" });
  });

  it("forgets everything on sign-out, a save that comes back afterwards included", async () => {
    let release;
    cutPhoto.mockImplementation(() => new Promise((r) => { release = r; }));
    const done = vi.fn();
    const q = createCutoutQueue({ onPhotoDone: done });
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await tick();
    q.reset();
    release({ version: 1 });
    await tick();
    expect(done).not.toHaveBeenCalled();
    expect(q.getState()).toMatchObject({ running: false, total: 0, done: 0, finished: false, outcomes: {} });
  });

  it("keeps an honest summary of the run until it is dismissed", async () => {
    cutPhoto.mockImplementation(async ({ name }) => {
      if (name === "img_001.jpg") throw new LocalCutoutError("nothing_found");
      return { version: 1, provider: "ios" };
    });
    const q = createCutoutQueue({ cloudAllowed: () => false });
    q.add([photo("img_000.jpg"), photo("img_001.jpg"), photo("img_002.jpg")]);
    await settle(q);
    expect(q.getState()).toMatchObject({
      running: false, finished: true, stopped: false, done: 2, failed: 1, notStarted: 0,
      firstCut: { name: "img_000.jpg" },
    });
    expect(q.getState().kept).toEqual([
      { session_id: "s1", name: "img_001.jpg", reason: "No item was found in this photo — it was kept as shot." },
    ]);
    // What the grid reads: which were cut, which were kept and why.
    expect(q.outcomeOf("s1", "img_000.jpg")).toMatchObject({ state: "cut" });
    expect(q.outcomeOf("s1", "img_001.jpg")).toMatchObject({ state: "kept" });
    expect(q.outcomeOf("s1", "img_009.jpg")).toBeUndefined();

    q.dismiss();
    expect(q.getState().finished).toBe(false);
    // Dismissing the summary is not forgetting what was cut.
    expect(q.outcomeOf("s1", "img_000.jpg")).toMatchObject({ state: "cut" });
    q.noteRestored("s1", "img_000.jpg");
    expect(q.outcomeOf("s1", "img_000.jpg")).toBeUndefined();
  });

  it("ends the run with the reason, and the count left waiting, when the device cannot cut", async () => {
    cutPhoto.mockImplementation(async () => { throw new LocalCutoutError("model_unavailable"); });
    const q = createCutoutQueue({ cloudAllowed: () => false });
    q.add([photo("img_000.jpg"), photo("img_001.jpg")]);
    await settle(q);
    expect(q.getState()).toMatchObject({
      running: false, finished: true, done: 0, failed: 0, notStarted: 2,
      message: "The background remover is still downloading on this device.",
    });
  });

  it("waits while the app is in the background", async () => {
    const q = createCutoutQueue();
    q.setPaused(true);
    q.add([photo("img_000.jpg")]);
    await tick();
    expect(cutPhoto).not.toHaveBeenCalled();
    q.setPaused(false);
    await settle(q);
    expect(cutPhoto).toHaveBeenCalledTimes(1);
  });
});
