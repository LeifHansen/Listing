/* The device's record of edits the server has not acknowledged.
 *
 * Until this existed, an edit lived in the editor's memory and nowhere else
 * until the server answered: a reload, a crash, or the phone killing the
 * app in the background took it, and an edit typed with no connection was
 * gone the moment the editor closed. What this pins: the record survives a
 * reload, holds listing text and numbers only, belongs to one account and
 * is never shown to another, leaves the device on an explicit sign-out and
 * stays through an expired session, does not outlive 30 days, is bounded,
 * and never claims to have written what the browser refused to store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  adoptSession, clearAll, clearJournalFor, getEdit, GUEST, JOURNAL_TTL_MS,
  journalHolds, journalWorks, markGone, markTold, MAX_ENTRIES_PER_ACCOUNT, MAX_ENTRY_CHARS,
  onJournalChange, pendingFor, purgeExpired, putEdit, removeEdit, resumeAccount,
} from "./editJournal";

const EDIT = { base: { title: "Old title" }, mine: { title: "New title" }, title: "Old title" };

beforeEach(() => {
  clearAll();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  clearAll();
});

describe("the edit journal", () => {
  it("still has an edit after the app is loaded again", async () => {
    expect(putEdit("u1", "s1", EDIT)).toBe(true);
    // A reload is a fresh copy of every module over the same storage.
    vi.resetModules();
    const fresh = await import("./editJournal");
    const entry = fresh.getEdit("u1", "s1");
    expect(entry.mine).toEqual({ title: "New title" });
    expect(entry.base).toEqual({ title: "Old title" });
    expect(entry.listing).toBe("s1");
    expect(entry.account).toBe("u1");
  });

  it("keeps the autosaved fields only: no photos, videos or server state", () => {
    putEdit("u1", "s1", {
      base: { title: "a", images: ["img_000.jpg"] },
      mine: { title: "b", price: 12, images: ["img_001.jpg"], videos: [{ name: "v" }],
              status: "published", ebay_listing_id: "9", marketplaces: { ebay: {} } },
    });
    const entry = getEdit("u1", "s1");
    expect(entry.mine).toEqual({ title: "b", price: 12 });
    expect(entry.base).toEqual({ title: "a" });
    const raw = localStorage.getItem("thryft-edits:u1:s1");
    expect(raw).toContain("\"title\":\"b\"");
    expect(raw).not.toContain("img_0");
    expect(raw).not.toContain("published");
  });

  it("never hands one account's edits to another", () => {
    putEdit("u1", "s1", EDIT);
    expect(getEdit("u2", "s1")).toBe(null);
    expect(pendingFor("u2")).toEqual([]);
    expect(pendingFor("u1")).toHaveLength(1);
  });

  it("takes the last account's edits off the device when a different one signs in", () => {
    putEdit("u1", "s1", EDIT);
    putEdit(GUEST, "s9", EDIT);
    putEdit("u2", "s2", EDIT);
    adoptSession("u2");
    expect(getEdit("u1", "s1")).toBe(null);
    expect(getEdit(GUEST, "s9")).toBe(null);
    expect(getEdit("u2", "s2")).not.toBe(null);
  });

  it("keeps an account's edits when that same account signs back in", () => {
    putEdit("u1", "s1", EDIT);
    adoptSession("u1");
    expect(getEdit("u1", "s1").mine).toEqual({ title: "New title" });
  });

  it("forgets an account's edits on an explicit sign-out, and writes none for it until it signs in", () => {
    putEdit("u1", "s1", EDIT);
    putEdit("u2", "s2", EDIT);
    clearJournalFor("u1");
    expect(getEdit("u1", "s1")).toBe(null);
    expect(getEdit("u2", "s2")).not.toBe(null);
    // The editor closing because of the sign-out tries to write its last edit.
    expect(putEdit("u1", "s1", EDIT)).toBe(false);
    expect(getEdit("u1", "s1")).toBe(null);
    resumeAccount("u1");
    expect(putEdit("u1", "s1", EDIT)).toBe(true);
  });

  it("drops an edit older than 30 days", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
    putEdit("u1", "s1", EDIT);
    putEdit("u1", "s2", EDIT);
    vi.setSystemTime(new Date(Date.now() + JOURNAL_TTL_MS - 1000));
    expect(getEdit("u1", "s1")).not.toBe(null);
    vi.setSystemTime(new Date(Date.now() + 2000));
    expect(getEdit("u1", "s1")).toBe(null);
    purgeExpired();
    expect(pendingFor("u1")).toEqual([]);
    expect(Object.keys(localStorage).filter((k) => k.startsWith("thryft-edits:"))).toEqual([]);
  });

  it("removes the entry when nothing is left unsent", () => {
    putEdit("u1", "s1", EDIT);
    expect(putEdit("u1", "s1", { base: {}, mine: {} })).toBe(true);
    expect(getEdit("u1", "s1")).toBe(null);
    putEdit("u1", "s1", EDIT);
    removeEdit("u1", "s1");
    expect(getEdit("u1", "s1")).toBe(null);
  });

  it("does not claim a write the browser refused, and still knows the edit in this page", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    expect(journalWorks()).toBe(false);
    expect(putEdit("u1", "s1", EDIT)).toBe(false);
    // Not on disk, so a reload would not have it -- but this page does.
    expect(getEdit("u1", "s1").mine).toEqual({ title: "New title" });
    expect(localStorage.getItem("thryft-edits:u1:s1")).toBe(null);
  });

  it("tells whoever is listening when an edit stops being kept on the device, and when it is again", () => {
    const heard = vi.fn();
    const stop = onJournalChange(heard);
    expect(putEdit("u1", "s1", EDIT)).toBe(true);
    expect(journalHolds("u1", "s1")).toBe(true);
    expect(heard).not.toHaveBeenCalled();

    const refuse = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    expect(putEdit("u1", "s1", { ...EDIT, mine: { title: "Newer" } })).toBe(false);
    expect(journalHolds("u1", "s1")).toBe(false);
    expect(heard).toHaveBeenCalledTimes(1);
    // Other listings are not affected by this one's refusal.
    expect(journalHolds("u1", "s2")).toBe(true);

    refuse.mockRestore();
    expect(putEdit("u1", "s1", { ...EDIT, mine: { title: "Newest" } })).toBe(true);
    expect(journalHolds("u1", "s1")).toBe(true);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });

  it("refuses an entry too large to be an edit, and drops the older copy it would contradict", () => {
    putEdit("u1", "s1", EDIT);
    const huge = "x".repeat(MAX_ENTRY_CHARS + 10);
    expect(putEdit("u1", "s1", { base: { description: "" }, mine: { description: huge } }))
      .toBe(false);
    expect(localStorage.getItem("thryft-edits:u1:s1")).toBe(null);
  });

  it("holds unsent edits to a bounded number of listings per account", () => {
    for (let i = 0; i < MAX_ENTRIES_PER_ACCOUNT; i += 1) {
      expect(putEdit("u1", `s${i}`, EDIT)).toBe(true);
    }
    expect(putEdit("u1", "one-too-many", EDIT)).toBe(false);
    // An entry already kept can still be rewritten.
    expect(putEdit("u1", "s0", EDIT)).toBe(true);
    // And another account is not crowded out.
    expect(putEdit("u2", "s0", EDIT)).toBe(true);
  });

  it("drops a torn entry instead of trusting it", () => {
    localStorage.setItem("thryft-edits:u1:s1", "{\"v\":1,\"at\":");
    expect(getEdit("u1", "s1")).toBe(null);
    expect(localStorage.getItem("thryft-edits:u1:s1")).toBe(null);
  });

  it("lists an account's unsent edits newest first", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
    putEdit("u1", "older", EDIT);
    vi.setSystemTime(new Date("2026-11-01T11:00:00Z"));
    putEdit("u1", "newer", EDIT);
    expect(pendingFor("u1").map((e) => e.listing)).toEqual(["newer", "older"]);
  });

  it("keeps an edit to a listing that no longer exists, marked, rather than dropping it unseen", () => {
    putEdit("u1", "s1", EDIT);
    markGone("u1", "s1");
    const entry = getEdit("u1", "s1");
    expect(entry.gone).toBe(true);
    expect(entry.mine).toEqual({ title: "New title" });
  });

  it("remembers what the seller was told about an entry until the next edit to it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-01T10:00:00Z"));
    putEdit("u1", "s1", EDIT);
    const at = getEdit("u1", "s1").at;
    vi.setSystemTime(new Date("2026-11-01T10:05:00Z"));
    markTold("u1", "s1", "conflict");
    // A note, not an edit: the time the edit was made stays.
    expect(getEdit("u1", "s1")).toMatchObject({ told: "conflict", at, mine: { title: "New title" } });
    putEdit("u1", "s1", { ...EDIT, mine: { title: "Newer title" } });
    expect(getEdit("u1", "s1").told).toBeUndefined();
  });
});
