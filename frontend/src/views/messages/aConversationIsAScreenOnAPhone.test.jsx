/* On a phone, a conversation is a screen of its own, and Back leaves it for
 * the list -- not for whatever screen came before Messages.
 *
 * It used to be the desktop's two-pane card squeezed onto a phone: the tab
 * bar and the app bar stayed over it, the page scrolled into blank space
 * below it, and Back from a conversation went straight past the list and
 * out of Messages. A desktop keeps the two panes side by side, and there
 * Back still means the screen before.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessagesView } from "@/views/MessagesView";
import { handleBack } from "@/lib/back";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const app = vi.hoisted(() => ({ current: {} }));
vi.mock("@/store", () => ({ useApp: () => app.current }));

const A = { id: "a", counterparty: "buyer_a", title: "Vase", marketplace: "ebay",
  last_at: "2026-08-30T09:00:00Z" };
const B = { id: "b", counterparty: "buyer_b", title: "Lamp", marketplace: "ebay",
  last_at: "2026-08-30T08:00:00Z" };
const THREAD_A = {
  loading: false, error: "",
  messages: [
    { id: "m1", from_me: false, author: "buyer_a", text: "Is it chipped?", sent_at: "2026-08-30T08:58:00Z" },
    { id: "m2", from_me: true, text: "Not at all.", sent_at: "2026-08-30T09:00:00Z" },
  ],
};

let calls;
function state(activeConversationId, over = {}) {
  return {
    user: { id: 1 },
    ebay: { messaging_enabled: true },
    messages: {
      conversations: [A, B], unread: 0, available: true, reason: "", message: "",
      loaded: true, sources: [{ key: "ebay", label: "eBay", available: true }],
    },
    threads: { a: THREAD_A },
    activeConversationId,
    openConversation: calls.openConversation,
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

// A phone: under the shell line, a finger for a pointer. A desktop: over
// it, with a mouse.
function screen(phone) {
  window.matchMedia = (q) => ({
    media: q,
    matches: q.includes("64rem") ? phone : q.includes("pointer: fine") ? !phone : false,
    addEventListener() {}, removeEventListener() {},
  });
}

let root = null;
let host = null;

async function render(activeConversationId, over) {
  app.current = state(activeConversationId, over);
  if (!root) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => { root.render(<MessagesView />); });
}

const list = () => host.querySelector('section[aria-label="Conversations"]');
const byLabel = (l) => host.querySelector(`[aria-label="${l}"]`);
const row = (id) => host.querySelector(`[data-conversation="${id}"]`);

beforeEach(() => {
  calls = { openConversation: vi.fn() };
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  root = null;
  delete window.matchMedia;
  document.documentElement.removeAttribute("data-nav");
});

describe("on a phone", () => {
  beforeEach(() => screen(true));

  it("opens a conversation as a screen of its own: the list goes, and the bars step aside",
    async () => {
      await render("a");
      expect(document.documentElement.getAttribute("data-nav")).toBe("hidden");
      expect(list().classList.contains("hidden")).toBe(true);
      expect(byLabel("Back to conversations")).toBeTruthy();
      expect(host.querySelector("h2").textContent).toBe("buyer_a");
    });

  it("gives the bars back when the seller returns to the list", async () => {
    await render("a");
    await render(null);
    expect(document.documentElement.hasAttribute("data-nav")).toBe(false);
    expect(list().classList.contains("hidden")).toBe(false);
  });

  it("takes Back to the list, rather than out of Messages", async () => {
    await render("a");
    let taken = false;
    await act(async () => { taken = handleBack(document); });
    expect(taken).toBe(true);
    expect(calls.openConversation).toHaveBeenCalledWith(null);
  });

  it("leaves Back alone on the list itself", async () => {
    await render(null);
    let taken = true;
    await act(async () => { taken = handleBack(document); });
    expect(taken).toBe(false);
    expect(calls.openConversation).not.toHaveBeenCalled();
  });

  it("has a Back of its own in the conversation's header", async () => {
    await render("a");
    await act(async () => { byLabel("Back to conversations").click(); });
    expect(calls.openConversation).toHaveBeenCalledWith(null);
  });

  it("starts a screen reader at the buyer's name, and on the way back at the row it came from",
    async () => {
      await render(null);
      await act(async () => { row("b").click(); });
      expect(calls.openConversation).toHaveBeenCalledWith("b");
      await render("b", { threads: {} });
      expect(document.activeElement.textContent).toBe("buyer_b");
      await render(null);
      expect(document.activeElement).toBe(row("b"));
    });
});

describe("on a desktop", () => {
  beforeEach(() => screen(false));

  it("keeps the list beside the conversation and the bars where they are", async () => {
    await render("a");
    expect(document.documentElement.hasAttribute("data-nav")).toBe(false);
    expect(list().classList.contains("hidden")).toBe(false);
  });

  it("leaves Back to mean the screen before Messages", async () => {
    await render("a");
    let taken = true;
    await act(async () => { taken = handleBack(document); });
    expect(taken).toBe(false);
    expect(calls.openConversation).not.toHaveBeenCalled();
  });
});

describe("a buyer writing while the conversation is open", () => {
  beforeEach(() => screen(true));

  it("reads the conversation again when the inbox says it moved on, once per move",
    async () => {
      const moved = { ...A, last_at: "2026-08-30T09:05:00Z" };
      const over = {
        messages: {
          conversations: [moved, B], unread: 1, available: true, reason: "",
          message: "", loaded: true, sources: [{ key: "ebay", label: "eBay", available: true }],
        },
      };
      await render("a", over);
      expect(calls.openConversation).toHaveBeenCalledTimes(1);
      expect(calls.openConversation).toHaveBeenCalledWith("a");
      await render("a", over);
      expect(calls.openConversation).toHaveBeenCalledTimes(1);
    });

  it("does not read it again when nothing has moved", async () => {
    await render("a");
    expect(calls.openConversation).not.toHaveBeenCalled();
  });
});
