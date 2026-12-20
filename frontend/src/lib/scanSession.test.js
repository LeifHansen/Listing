/* The trip a seller builds in Shop Mode, and who gets to see it.
 *
 * Scans used to live in the screen's own state, so a tab switch or a reload
 * threw them away and the seller paid (in signal, and in AI tokens) to scan
 * the same item again. lib/scanSession keeps them, and these tests hold what
 * it promises: the trip comes back after a reload; it is the signed-in
 * account's and nobody else's (D4: kept through a session expiry, purged
 * when a different account signs in); only text and a small thumbnail are
 * written to the device (D9), bounded in count, age and size, with pictures
 * given up before scans when storage is short; and a scan that is no longer
 * the one on screen cannot write its answer into someone else's trip. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRIP_LIMIT, TRIP_PREFIX, TRIP_TTL_MS, endAttempt, getScanSession,
  isCurrentAttempt, patchAttempt, patchEntry, putEntry, removeEntry,
  resetScanSessionForTests, setShelf, setTripAccount, startAttempt,
  thumbnailOf,
} from "@/lib/scanSession";

const THUMB = `data:image/jpeg;base64,${"A".repeat(4000)}`;

const scan = (id, over = {}) => ({
  id, at: Date.now(), state: "done", title: `Item ${id}`, brand: "Pyrex",
  condition: "used_good", category_id: "870", currency: "USD", confidence: "high",
  priced: "checked", price: null, paid: null, thumb: THUMB, image: "img_000.jpg",
  ...over,
});

const stored = (account) => {
  const raw = localStorage.getItem(`${TRIP_PREFIX}${account}`);
  return raw ? JSON.parse(raw) : null;
};

/** A reload: memory gone, the device's storage left as it was. */
const reload = () => resetScanSessionForTests();

beforeEach(() => {
  localStorage.clear();
  resetScanSessionForTests({ storage: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a trip", () => {
  it("comes back after a reload, with the scan that was on screen", () => {
    setTripAccount(7);
    putEntry(scan("s1"));
    putEntry(scan("s2"), { show: true });
    reload();
    setTripAccount(7);
    const trip = getScanSession();
    expect(trip.entries.map((e) => e.id)).toEqual(["s2", "s1"]);
    expect(trip.current).toBe("s2");
  });

  it("keeps what the seller typed and whether the find was saved", () => {
    setTripAccount(7);
    putEntry(scan("s1"));
    patchEntry("s1", { paid: 8, state: "saved" });
    reload();
    setTripAccount(7);
    expect(getScanSession().entries[0]).toMatchObject({ paid: 8, state: "saved" });
  });

  it("keeps the last shelf scan too", () => {
    setTripAccount(7);
    setShelf({ items: [{ name: "a brass lamp", confidence: "medium", reason: "signed base",
                         location: "top shelf" }] });
    reload();
    setTripAccount(7);
    expect(getScanSession().shelf.items[0].name).toBe("a brass lamp");
  });

  it("forgets a scan the seller removed", () => {
    setTripAccount(7);
    putEntry(scan("s1"), { show: true });
    removeEntry("s1");
    expect(getScanSession().current).toBeNull();
    reload();
    setTripAccount(7);
    expect(getScanSession().entries).toEqual([]);
  });
});

describe("whose trip it is", () => {
  it("another account signing in does not see the last seller's scans, and they are purged", () => {
    setTripAccount(7);
    putEntry(scan("mine"));
    setTripAccount(null);          // signed out
    expect(getScanSession().entries).toEqual([]);
    setTripAccount(8);             // someone else signs in on this phone
    expect(getScanSession().entries).toEqual([]);
    expect(stored(7)).toBeNull();
  });

  it("the same account signing back in after an expiry finds its trip", () => {
    setTripAccount(7);
    putEntry(scan("mine"));
    setTripAccount(null);
    setTripAccount(7);
    expect(getScanSession().entries.map((e) => e.id)).toEqual(["mine"]);
  });

  it("scans made signed out join the account that signs in", () => {
    setTripAccount(null);
    putEntry(scan("anon1"), { show: true });
    setTripAccount(7);
    expect(getScanSession().entries.map((e) => e.id)).toEqual(["anon1"]);
    expect(getScanSession().current).toBe("anon1");
    expect(stored("anon")).toBeNull();
    expect(stored(7).entries[0].id).toBe("anon1");
  });

  it("a scan waiting on a sign-in carries on into the account", () => {
    setTripAccount(null);
    const { attempt } = startAttempt({ kind: "item", stage: "failed", file: null });
    setTripAccount(7);
    expect(isCurrentAttempt(attempt)).toBe(true);
  });

  it("a scan that belonged to an account that signed out cannot write into the next trip", () => {
    setTripAccount(7);
    const { attempt, signal } = startAttempt({ kind: "item", stage: "identifying" });
    setTripAccount(null);
    expect(signal.aborted).toBe(true);
    expect(patchAttempt(attempt, { stage: "pricing" })).toBe(false);
    expect(getScanSession().live).toBeNull();
  });
});

describe("what is written to the device", () => {
  it("is text and a thumbnail: never the listing record or the photo", () => {
    setTripAccount(7);
    putEntry({ ...scan("s1"), listing: { description: "A long description" },
               file: new Blob(["x"]) });
    reload();
    setTripAccount(7);
    const kept = getScanSession().entries[0];
    expect(kept.listing).toBeUndefined();
    expect(kept.file).toBeUndefined();
    expect(kept.thumb).toBe(THUMB);
  });

  it("is ten scans at most, newest kept", () => {
    setTripAccount(7);
    for (let i = 0; i < TRIP_LIMIT + 3; i++) putEntry(scan(`s${i}`, { at: Date.now() - (100 - i) }));
    expect(stored(7).entries).toHaveLength(TRIP_LIMIT);
    expect(stored(7).entries[0].id).toBe(`s${TRIP_LIMIT + 2}`);
  });

  it("is a day old at most", () => {
    setTripAccount(7);
    putEntry(scan("old", { at: Date.now() - TRIP_TTL_MS - 1000 }));
    putEntry(scan("new"));
    reload();
    setTripAccount(7);
    expect(getScanSession().entries.map((e) => e.id)).toEqual(["new"]);
  });

  it("gives up pictures before it gives up scans when storage is full", () => {
    setTripAccount(7);
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function setItem(k, v) {
      if (String(v).includes("data:image/")) {
        throw new DOMException("full", "QuotaExceededError");
      }
      return real.call(this, k, v);
    });
    putEntry(scan("s1"));
    putEntry(scan("s2"));
    const kept = stored(7).entries;
    expect(kept.map((e) => e.id)).toEqual(["s2", "s1"]);
    expect(kept.every((e) => e.thumb === null)).toBe(true);
  });

  it("storage that refuses everything still keeps the trip for this session", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    setTripAccount(7);
    putEntry(scan("s1"));
    expect(getScanSession().entries.map((e) => e.id)).toEqual(["s1"]);
  });

  it("reads back only what it wrote", () => {
    localStorage.setItem(`${TRIP_PREFIX}7`, JSON.stringify({
      v: 1, current: "s1",
      entries: [{ ...scan("s1"), thumb: "javascript:alert(1)", state: "weird", extra: "x" }],
    }));
    setTripAccount(7);
    const e = getScanSession().entries[0];
    expect(e.thumb).toBeNull();
    expect(e.state).toBe("done");
    expect(e.extra).toBeUndefined();
  });
});

describe("the scan in progress", () => {
  it("lets go of its photo when it ends", () => {
    URL.revokeObjectURL = vi.fn();
    setTripAccount(7);
    const { attempt } = startAttempt({ kind: "item", preview: "blob:one", stage: "uploading" });
    endAttempt(attempt);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:one");
    expect(getScanSession().live).toBeNull();
  });

  it("a newer scan replaces it, and the older one can no longer write", () => {
    URL.revokeObjectURL = vi.fn();
    setTripAccount(7);
    const first = startAttempt({ kind: "item", preview: "blob:one", stage: "uploading" });
    const second = startAttempt({ kind: "item", preview: "blob:two", stage: "uploading" });
    expect(first.signal.aborted).toBe(true);
    expect(patchAttempt(first.attempt, { stage: "pricing" })).toBe(false);
    expect(patchAttempt(second.attempt, { stage: "identifying" })).toBe(true);
    expect(getScanSession().live.stage).toBe("identifying");
  });
});

describe("a thumbnail", () => {
  it("is a small JPEG when the browser can draw one", async () => {
    globalThis.createImageBitmap = vi.fn(async () => ({ width: 40, height: 20, close() {} }));
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,AAAA");
    expect(await thumbnailOf(new Blob(["x"], { type: "image/jpeg" })))
      .toBe("data:image/jpeg;base64,AAAA");
  });

  it("is nothing, quietly, when the photo cannot be decoded", async () => {
    globalThis.createImageBitmap = vi.fn(async () => { throw new Error("HEIC"); });
    expect(await thumbnailOf(new Blob(["x"]))).toBeNull();
  });

  it("is nothing when it would be too large to keep", async () => {
    globalThis.createImageBitmap = vi.fn(async () => ({ width: 40, height: 40, close() {} }));
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue(`data:image/png;base64,${"A".repeat(50000)}`);
    expect(await thumbnailOf(new Blob(["x"]))).toBeNull();
  });
});
