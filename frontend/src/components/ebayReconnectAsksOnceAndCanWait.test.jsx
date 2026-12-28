/**
 * A seller connected before eBay's newer APIs' permissions were asked for is
 * asked to reconnect once (PB-13), and can put it off.
 *
 * eBay is retiring the Trading API the app lists through on June 30, 2027.
 * Its replacement needs permissions a token refresh can't add, so the server
 * marks each connection made without them (`reconnect_needed`, with eBay's
 * date in `reconnect_by`), once it is asking eBay for them.
 *
 * What this pins: the banner shows only for a connected seller the server
 * marks, says what happens if they do nothing and which account to sign in
 * as, and starts the same connect flow as Connect eBay. "Not now" puts it off
 * for a week, for that seller only; the Settings notice can't be put off.
 *
 * Rendered with react-dom + act, matching the other component tests.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const app = vi.hoisted(() => ({ current: null }));
vi.mock("@/store", () => ({ useApp: () => app.current }));
const connect = vi.hoisted(() => ({ calls: [], fail: null }));
vi.mock("@/lib/api", () => ({
  startConnect: vi.fn(async (path) => {
    connect.calls.push(path);
    if (connect.fail) throw new Error(connect.fail);
  }),
}));

import { EbayReconnectBanner, EbayReconnectNotice } from "./EbayReconnect";
import {
  LATER_DAYS, putOff, putOffNow, reconnectDate, reconnectNeeded,
} from "@/lib/ebayReconnect";
import { ebayStatus } from "@/views/settings/AccountHeader";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2027, 0, 15, 12);

const marked = (over = {}) => ({
  connected: true, username: "vintage_finds", reconnect_needed: true,
  reconnect_by: "2027-06-30", ...over,
});

let root;
let host;
function mount(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(<ToastProvider>{node}</ToastProvider>); });
}
function unmount() {
  act(() => root?.unmount());
  host?.remove();
  root = null;
}
const banner = () => host.querySelector('[data-banner="ebay-reconnect"]');
const notice = () => host.querySelector('[data-notice="ebay-reconnect"]');
const button = (text) => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.trim().includes(text));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  localStorage.clear();
  connect.calls = [];
  connect.fail = null;
  app.current = { user: { id: "u1" }, ebay: marked() };
});
afterEach(() => {
  unmount();
  vi.useRealTimers();
});

describe("who is asked", () => {
  it("a connected seller the server marks", () => {
    expect(reconnectNeeded(marked())).toBe(true);
    expect(reconnectNeeded(marked({ reconnect_needed: false }))).toBe(false);
    // Not connected is Connect eBay's job, not this one's.
    expect(reconnectNeeded(marked({ connected: false }))).toBe(false);
    expect(reconnectNeeded(undefined)).toBe(false);
  });

  it("shows nothing to a seller who isn't marked, or who is signed out", () => {
    app.current = { user: { id: "u1" }, ebay: marked({ reconnect_needed: false }) };
    mount(<EbayReconnectBanner />);
    expect(banner()).toBeNull();
    unmount();
    app.current = { user: null, ebay: marked() };
    mount(<EbayReconnectBanner />);
    expect(banner()).toBeNull();
  });
});

describe("what the banner says", () => {
  it("names eBay's date, that listings don't change, and the account to sign in as", () => {
    mount(<EbayReconnectBanner />);
    const text = banner().textContent;
    expect(text).toContain("Reconnect eBay to keep listing");
    expect(text).toContain("before June 30, 2027");
    expect(text).toContain("Nothing on your listings changes.");
    expect(text).toContain("sign in as vintage_finds");
    // A region named by its title, so a screen reader can find and skip it.
    const title = host.querySelector(`#${CSS.escape(banner().getAttribute("aria-labelledby"))}`);
    expect(title.textContent).toBe("Reconnect eBay to keep listing");
  });

  it("leaves the account line out when the app doesn't know the name", () => {
    app.current = { user: { id: "u1" }, ebay: marked({ username: "" }) };
    mount(<EbayReconnectBanner />);
    expect(banner().textContent).not.toContain("sign in as");
  });

  it("reads the date as a calendar day in any time zone", () => {
    expect(reconnectDate("2027-06-30")).toBe("June 30, 2027");
    expect(reconnectDate("")).toBe("");
    expect(reconnectDate("soon")).toBe("");
  });
});

describe("reconnecting", () => {
  it("starts the same connect flow as Connect eBay", async () => {
    mount(<EbayReconnectBanner />);
    await act(async () => { button("Reconnect eBay").click(); });
    expect(connect.calls).toEqual(["/api/ebay/connect"]);
  });

  it("says so when the connect screen can't be opened", async () => {
    connect.fail = "no network";
    mount(<EbayReconnectBanner />);
    await act(async () => { button("Reconnect eBay").click(); });
    expect(document.body.textContent).toContain("Couldn't open the eBay connect screen: no network");
  });
});

describe("Not now", () => {
  it("puts the banner off for a week, then it comes back", () => {
    mount(<EbayReconnectBanner />);
    const later = button("Not now");
    // Its name starts with what it shows, and says how long.
    expect(later.getAttribute("aria-label")).toBe(`Not now — remind me in ${LATER_DAYS} days`);
    act(() => { later.click(); });
    expect(banner()).toBeNull();

    unmount();
    vi.setSystemTime(NOW + (LATER_DAYS - 1) * DAY);
    mount(<EbayReconnectBanner />);
    expect(banner()).toBeNull();

    unmount();
    vi.setSystemTime(NOW + LATER_DAYS * DAY + 1);
    mount(<EbayReconnectBanner />);
    expect(banner()).not.toBeNull();
  });

  it("is one seller's: another on the same phone is still asked", () => {
    putOffNow("u1", NOW);
    expect(putOff("u1", NOW + DAY)).toBe(true);
    expect(putOff("u2", NOW + DAY)).toBe(false);
    app.current = { user: { id: "u2" }, ebay: marked() };
    mount(<EbayReconnectBanner />);
    expect(banner()).not.toBeNull();
  });

  it("a time from the future (a clock set back) doesn't put it off for good", () => {
    putOffNow("u1", NOW + 365 * DAY);
    expect(putOff("u1", NOW)).toBe(false);
  });

  it("hides it for this visit when the device won't keep it", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => { throw new Error("QuotaExceededError"); });
    try {
      mount(<EbayReconnectBanner />);
      act(() => { button("Not now").click(); });
      expect(banner()).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });
});

describe("Settings", () => {
  it("asks too, put off or not, and has no Not now", async () => {
    putOffNow("u1", NOW);
    mount(<EbayReconnectNotice />);
    expect(notice().textContent).toContain("before June 30, 2027");
    expect(notice().textContent).toContain("sign in as vintage_finds");
    expect(button("Not now")).toBeUndefined();
    await act(async () => { button("Reconnect eBay").click(); });
    expect(connect.calls).toEqual(["/api/ebay/connect"]);
  });

  it("shows nothing once the seller has reconnected", () => {
    app.current = { user: { id: "u1" }, ebay: marked({ reconnect_needed: false }) };
    mount(<EbayReconnectNotice />);
    expect(notice()).toBeNull();
  });

  it("the account line at the top says it too", () => {
    expect(ebayStatus(marked())).toEqual({
      tone: "warn",
      words: "Connected as vintage_finds. Reconnect before June 30, 2027 to keep listing.",
    });
    expect(ebayStatus(marked({ reconnect_needed: false })))
      .toEqual({ tone: "ok", words: "Connected as vintage_finds" });
  });
});
