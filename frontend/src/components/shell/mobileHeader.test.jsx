/* The phone's app bar: a title, and at most three things to tap.
 *
 * The header the phone used to get was the desktop's, squeezed -- search
 * field, messages, bell, token balance and a "New" button in one row that
 * did not fit a 360px screen. What is pinned here is the short list of what
 * the phone's bar has instead, and as much, what it does not.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let app;
vi.mock("@/store", () => ({ useApp: () => app }));
vi.mock("framer-motion", () => {
  const strip = ({ initial, animate, exit, transition, variants, layoutId, whileHover, whileTap, ...rest }) => rest;
  const motion = new Proxy({}, {
    get: (_t, tag) => function Motion({ children, ...props }) {
      const Tag = tag;
      return <Tag {...strip(props)}>{children}</Tag>;
    },
  });
  return { motion, AnimatePresence: ({ children }) => children };
});

const { MobileHeader, barTitle } = await import("./MobileHeader");

function store(over = {}) {
  return {
    view: "manage",
    user: { id: "u1", email: "seller@example.com" },
    session: null,
    openAuth: vi.fn(),
    setView: vi.fn(),
    ebay: { messaging_enabled: false },
    messages: { conversations: [], unread: 0, sources: [] },
    loadMessages: vi.fn(),
    openMessages: vi.fn(),
    notifications: { items: [], unread: 0, checked: true },
    loadNotifications: vi.fn(),
    markNotificationsRead: vi.fn(),
    openListing: vi.fn(),
    ...over,
  };
}

let host;
let root;
let onSearch;
function mount(over) {
  app = store(over);
  onSearch = vi.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(<MobileHeader onSearch={onSearch} />); });
  return host.querySelector("header");
}
const button = (name) => [...document.querySelectorAll("button")]
  .find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith(name));
const names = (bar) => [...bar.querySelectorAll("button")]
  .map((b) => (b.getAttribute("aria-label") || b.textContent || "").trim());
const type = (input, value) => act(() => {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("the phone's app bar", () => {
  it.each([
    ["shop", "Shop Mode"],
    ["new", "List an item"],
    ["list", "List an item"],
    ["manage", "Manage"],
    ["messages", "Messages"],
    ["settings", "Account"],
    ["ebay", "Account"],
  ])("names the %s screen %s", (view, title) => {
    expect(barTitle(view)).toBe(title);
    const bar = mount({ view });
    expect(bar.textContent).toContain(title);
  });

  it("shows the logo on Home, whose greeting is its own heading", () => {
    expect(barTitle("dashboard")).toBeNull();
    const bar = mount({ view: "dashboard" });
    expect(bar.querySelector("img").getAttribute("alt")).toBe("Thryft Shop");
  });

  it("leaves the screen's <h1> to the screen", () => {
    // Each screen keeps its own h1 (hidden from sight on a phone where it
    // says what the bar says), so the bar's copy is not a second heading.
    const bar = mount({ view: "manage" });
    expect(bar.querySelector("h1, h2, [role=heading]")).toBeNull();
    expect([...bar.querySelectorAll("[aria-hidden]")]
      .some((el) => el.textContent === "Manage")).toBe(true);
  });

  it("holds search and notifications, and nothing that is in the tab bar", () => {
    const bar = mount();
    expect(names(bar)).toEqual(["Search your listings", "Notifications"]);
    // "New" is the tab bar's centre button; the balance and the eBay
    // connection are on the Account screen.
    expect(bar.textContent).not.toMatch(/New|Tokens|eBay/);
  });

  it("adds Messages only where the deployment has messaging, with its count", () => {
    const bar = mount({
      ebay: { messaging_enabled: true },
      messages: { conversations: [], unread: 4, sources: [] },
    });
    expect(names(bar)).toEqual([
      "Search your listings", "Messages — 4 unread", "Notifications"]);
  });

  it("goes straight to the Messages screen, with no dropdown in between", () => {
    mount({ ebay: { messaging_enabled: true } });
    act(() => { button("Messages").click(); });
    expect(app.openMessages).toHaveBeenCalledTimes(1);
    expect(app.loadMessages).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("See all messages");
  });

  it("opens notifications as a dialog, not a dropdown hung off the bell", () => {
    mount({
      notifications: {
        unread: 1, checked: true,
        items: [{ id: 7, kind: "sold", title: "Sold: Levi's 501", body: "Ship by Friday", read: false, listing_id: "L1" }],
      },
    });
    const bell = button("Notifications");
    expect(bell.getAttribute("aria-label")).toBe("Notifications — 1 unread");
    act(() => { bell.click(); });
    expect(app.loadNotifications).toHaveBeenCalledTimes(1);
    const dialog = document.querySelector("[role=dialog]");
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Sold: Levi's 501");
    // A real button, not a 12px text link.
    expect(button("Mark all read").tagName).toBe("BUTTON");
    // Picking one opens its listing and puts the sheet away.
    act(() => { button("Sold: Levi's 501").click(); });
    expect(app.markNotificationsRead).toHaveBeenCalledWith([7]);
    expect(app.openListing).toHaveBeenCalledWith("L1");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("offers Log in, and nothing account-bound, to someone signed out", () => {
    const bar = mount({ user: null });
    expect(names(bar)).toEqual(["Log in"]);
    act(() => { button("Log in").click(); });
    expect(app.openAuth).toHaveBeenCalledTimes(1);
  });

  it("steps aside for a full-screen flow and for the desktop shell", () => {
    const bar = mount();
    expect(bar.className).toContain("immersive:hidden");
    expect(bar.className).toContain("desk:hidden");
    // Under the status bar, not under the glass.
    expect(bar.className).toContain("top-safe-top");
  });
});

describe("searching from the phone's app bar", () => {
  it("turns the bar into a search field and goes to the listings", () => {
    const bar = mount({ view: "dashboard" });
    act(() => { button("Search your listings").click(); });
    const input = bar.querySelector("input[type=search]");
    expect(input).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(app.setView).toHaveBeenCalledWith("manage");
    // 16px or more, or iOS zooms the page when it takes focus.
    expect(input.className).toContain("text-16");
  });

  it("never closes an open editor to do it", () => {
    mount({ session: { sessionId: "s1" } });
    act(() => { button("Search your listings").click(); });
    expect(app.setView).not.toHaveBeenCalled();
  });

  it("filters once the typing pauses, not on every key", () => {
    const bar = mount();
    act(() => { button("Search your listings").click(); });
    const input = bar.querySelector("input[type=search]");
    type(input, "vin");
    type(input, "vintage");
    expect(onSearch).not.toHaveBeenCalledWith("vin");
    act(() => { vi.advanceTimersByTime(300); });
    expect(onSearch).toHaveBeenLastCalledWith("vintage");
  });

  it("keeps showing what the list is filtered by until the search is closed", () => {
    const bar = mount();
    act(() => { button("Search your listings").click(); });
    type(bar.querySelector("input[type=search]"), "levis");
    act(() => { vi.advanceTimersByTime(300); });
    // Another screen, same bar: the text is still there to be read.
    app = { ...app, view: "new" };
    act(() => { root.render(<MobileHeader onSearch={onSearch} />); });
    expect(bar.querySelector("input[type=search]").value).toBe("levis");

    act(() => { button("Close search").click(); });
    expect(onSearch).toHaveBeenLastCalledWith("");
    expect(bar.querySelector("input[type=search]")).toBeNull();
    expect(bar.textContent).toContain("List an item");
  });

  it("clears the text in one tap and stays in the field", () => {
    const bar = mount();
    act(() => { button("Search your listings").click(); });
    const input = bar.querySelector("input[type=search]");
    expect(button("Clear search")).toBeUndefined();
    type(input, "levis");
    act(() => { button("Clear search").click(); });
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
  });
});
