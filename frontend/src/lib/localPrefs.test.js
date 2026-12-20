import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  readLocal, writeLocal, clearLocal, accountKey, readAccountLocal,
  writeAccountLocal, clearAccountLocal, forgetAccount, forgetOtherAccounts,
  forgetUnscopedAccountData,
} from "./localPrefs";

describe("localPrefs", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.unstubAllGlobals());

  it("reads what it wrote", () => {
    writeLocal("theme", "dark");
    expect(readLocal("theme")).toBe("dark");
    expect(localStorage.getItem("thryft-theme")).toBe("dark");
  });

  it("still finds a value stored under the old name", () => {
    localStorage.setItem("quickflip-theme", "dark");
    expect(readLocal("theme")).toBe("dark");
  });

  it("carries the old value forward and drops the old key", () => {
    localStorage.setItem("quickflip-bulk", '{"jobId":"job-1"}');
    expect(readLocal("bulk")).toBe('{"jobId":"job-1"}');
    expect(localStorage.getItem("thryft-bulk")).toBe('{"jobId":"job-1"}');
    expect(localStorage.getItem("quickflip-bulk")).toBe(null);
  });

  it("prefers the current key when both exist", () => {
    localStorage.setItem("quickflip-theme", "light");
    localStorage.setItem("thryft-theme", "dark");
    expect(readLocal("theme")).toBe("dark");
  });

  it("a write removes the stale legacy copy so the migration finishes", () => {
    localStorage.setItem("quickflip-theme", "light");
    writeLocal("theme", "dark");
    expect(localStorage.getItem("quickflip-theme")).toBe(null);
  });

  it("clears both names", () => {
    localStorage.setItem("quickflip-bulk", "a");
    localStorage.setItem("thryft-bulk", "b");
    clearLocal("bulk");
    expect(readLocal("bulk")).toBe(null);
  });

  it("answers null when storage throws, instead of throwing", () => {
    /* Safari with site data blocked, and an iOS WKWebView without storage —
       this app ships to iOS. */
    vi.stubGlobal("localStorage", {
      getItem() { throw new DOMException("denied"); },
      setItem() { throw new DOMException("denied"); },
      removeItem() { throw new DOMException("denied"); },
    });
    expect(readLocal("theme")).toBe(null);
    expect(() => writeLocal("theme", "dark")).not.toThrow();
    expect(() => clearLocal("theme")).not.toThrow();
  });

  it("still answers from the old key when the forward write is refused", () => {
    const store = { "quickflip-theme": "dark" };
    vi.stubGlobal("localStorage", {
      getItem: (k) => (k in store ? store[k] : null),
      setItem() { throw new DOMException("read-only"); },
      removeItem() { throw new DOMException("read-only"); },
    });
    expect(readLocal("theme")).toBe("dark");
  });
});

/* A seller's own values are kept under their account, so that one prefix is
 * everything of theirs: a sign-out sweeps it, and a different seller signing
 * in on the same phone sweeps everyone else's. The device's preferences (the
 * theme, grid or list) are not a seller's and must survive both. */
describe("account-scoped values", () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps one seller's value apart from another's under the same name", () => {
    writeAccountLocal(7, "bulk", '{"jobId":"a"}');
    writeAccountLocal(8, "bulk", '{"jobId":"b"}');
    expect(readAccountLocal(7, "bulk")).toBe('{"jobId":"a"}');
    expect(readAccountLocal(8, "bulk")).toBe('{"jobId":"b"}');
    expect(localStorage.getItem("thryft-u:7:bulk")).toBe('{"jobId":"a"}');
    expect(accountKey(7, "bulk")).toBe("thryft-u:7:bulk");
  });

  it("refuses to read or write without an account, rather than share one key", () => {
    expect(writeAccountLocal(null, "bulk", "x")).toBe(false);
    expect(writeAccountLocal("", "bulk", "x")).toBe(false);
    expect(readAccountLocal(undefined, "bulk")).toBe(null);
    expect(localStorage.length).toBe(0);
  });

  it("clears one name for one seller and nothing else", () => {
    writeAccountLocal(7, "bulk", "a");
    writeAccountLocal(7, "resume", "r");
    writeAccountLocal(8, "bulk", "b");
    clearAccountLocal(7, "bulk");
    expect(readAccountLocal(7, "bulk")).toBe(null);
    expect(readAccountLocal(7, "resume")).toBe("r");
    expect(readAccountLocal(8, "bulk")).toBe("b");
  });

  it("forgets everything of one seller's, in both storages, and keeps the device's", () => {
    writeAccountLocal(7, "bulk", "a");
    writeAccountLocal(7, "resume", "r");
    sessionStorage.setItem("thryft-u:7:draft", "d");
    writeAccountLocal(8, "bulk", "b");
    writeLocal("theme", "dark");
    forgetAccount(7);
    expect(readAccountLocal(7, "bulk")).toBe(null);
    expect(readAccountLocal(7, "resume")).toBe(null);
    expect(sessionStorage.getItem("thryft-u:7:draft")).toBe(null);
    expect(readAccountLocal(8, "bulk")).toBe("b");
    expect(readLocal("theme")).toBe("dark");
  });

  it("does not take seller 17's keys when it forgets seller 1", () => {
    // The prefix ends at the colon, so one id is never a prefix of another.
    writeAccountLocal(1, "bulk", "one");
    writeAccountLocal(17, "bulk", "seventeen");
    forgetAccount(1);
    expect(readAccountLocal(17, "bulk")).toBe("seventeen");
  });

  it("forgets every other seller's keys when one is confirmed, and keeps theirs", () => {
    writeAccountLocal(7, "bulk", "a");
    writeAccountLocal(8, "bulk", "b");
    writeAccountLocal(9, "resume", "c");
    sessionStorage.setItem("thryft-u:9:draft", "d");
    writeLocal("listings-layout", "list");
    forgetOtherAccounts(8);
    expect(readAccountLocal(8, "bulk")).toBe("b");
    expect(readAccountLocal(7, "bulk")).toBe(null);
    expect(readAccountLocal(9, "resume")).toBe(null);
    expect(sessionStorage.getItem("thryft-u:9:draft")).toBe(null);
    expect(readLocal("listings-layout")).toBe("list");
  });

  it("drops the seller data still kept under device keys, under either name", () => {
    localStorage.setItem("thryft-ask", '{"jobId":"q"}');
    localStorage.setItem("quickflip-bulk", '{"jobId":"old"}');
    localStorage.setItem("thryft-publish-marketplaces", '["ebay"]');
    writeLocal("theme", "dark");
    forgetUnscopedAccountData();
    expect(localStorage.getItem("thryft-ask")).toBe(null);
    expect(localStorage.getItem("quickflip-bulk")).toBe(null);
    expect(localStorage.getItem("thryft-publish-marketplaces")).toBe(null);
    expect(readLocal("theme")).toBe("dark");
  });

  it("never throws when storage refuses", () => {
    vi.stubGlobal("localStorage", {
      get length() { throw new DOMException("denied"); },
      key() { throw new DOMException("denied"); },
      getItem() { throw new DOMException("denied"); },
      setItem() { throw new DOMException("denied"); },
      removeItem() { throw new DOMException("denied"); },
    });
    expect(writeAccountLocal(7, "bulk", "a")).toBe(false);
    expect(readAccountLocal(7, "bulk")).toBe(null);
    expect(() => clearAccountLocal(7, "bulk")).not.toThrow();
    expect(() => forgetAccount(7)).not.toThrow();
    expect(() => forgetOtherAccounts(7)).not.toThrow();
    expect(() => forgetUnscopedAccountData()).not.toThrow();
  });
});
