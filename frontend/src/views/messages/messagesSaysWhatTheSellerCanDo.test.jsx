/* When Messages has nothing to show, it says why in the seller's terms and
 * what they can do instead.
 *
 * With messaging off on the server the screen used to say "Buyer messages
 * aren't switched on for this app yet": a server flag, read out to a seller
 * who can do nothing about it. It now says where their messages are and
 * where to answer them. An empty inbox says where messages come from, and
 * one that cannot load or is not connected says so, with the way to fix it.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessagesView } from "@/views/MessagesView";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const app = vi.hoisted(() => ({ current: {} }));
vi.mock("@/store", () => ({ useApp: () => app.current }));

function state(over = {}) {
  return {
    user: { id: 1 },
    ebay: { messaging_enabled: true },
    messages: {
      conversations: [], unread: 0, available: true, reason: "", message: "",
      loaded: true, sources: [{ key: "ebay", label: "eBay", available: true }],
    },
    threads: {},
    activeConversationId: null,
    openConversation: vi.fn(),
    sendMessage: vi.fn(async () => true),
    messageSource: "",
    setMessageSource: vi.fn(),
    openAuth: vi.fn(),
    openListing: vi.fn(),
    openSettings: vi.fn(),
    loadMessages: vi.fn(),
    ...over,
  };
}

let root = null;
let host = null;

async function render(over) {
  app.current = state(over);
  window.matchMedia = (q) => ({
    media: q, matches: q.includes("64rem"), addEventListener() {}, removeEventListener() {},
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<MessagesView />); });
}

const text = () => host.textContent;
const button = (name) => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.trim() === name);

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  root = null;
  delete window.matchMedia;
});

describe("Messages with nothing to show", () => {
  it("with messaging off, says where the messages are, not which flag is off", async () => {
    await render({ ebay: { messaging_enabled: false } });
    expect(text()).toContain("You can read and answer them on eBay.");
    expect(text()).not.toMatch(/switched on|enabled|flag/i);
    expect(host.querySelector('img[src*="empty-messages"]')).not.toBeNull();
    expect(host.querySelector("h1")?.textContent).toBe("Messages");
  });

  it("signed out, says what Messages is for and offers Log in", async () => {
    await render({ user: null });
    expect(text()).toContain("Log in to read and answer the messages buyers send you.");
    await act(async () => { button("Log in").click(); });
    expect(app.current.openAuth).toHaveBeenCalledTimes(1);
  });

  it("an empty inbox says where messages come from", async () => {
    await render();
    expect(text()).toContain("No messages yet");
    expect(text()).toContain("When a buyer asks about one of your eBay listings");
    expect(host.querySelector('img[src*="empty-messages"]')).not.toBeNull();
    expect(button("Connect eBay")).toBeUndefined();
  });

  it("not connected, offers to connect eBay where the account is", async () => {
    await render({
      messages: { conversations: [], unread: 0, available: false, reason: "not_connected",
        message: "", loaded: true, sources: [] },
    });
    expect(text()).toContain("Connect eBay to see messages");
    await act(async () => { button("Connect eBay").click(); });
    expect(app.current.openSettings).toHaveBeenCalledWith("ebay-account");
  });

  it("an inbox that didn't load says so and offers Try again", async () => {
    await render({
      messages: { conversations: [], unread: 0, available: true, reason: "error",
        message: "eBay didn't answer.", loaded: true,
        sources: [{ key: "ebay", label: "eBay", available: true }] },
    });
    expect(text()).toContain("Messages didn't load");
    expect(text()).toContain("eBay didn't answer.");
    await act(async () => { button("Try again").click(); });
    expect(app.current.loadMessages).toHaveBeenCalled();
  });
});
