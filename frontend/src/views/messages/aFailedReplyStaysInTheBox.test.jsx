/* Nothing the seller writes is shown as sent until the server has it, and
 * nothing is lost when it doesn't arrive.
 *
 * A reply on its way says "Sending…" and carries no time. One that failed is
 * still in the box, the line above the box says so in words, and Try again
 * sends it again -- once: the failed bubble goes when the new attempt takes
 * its place. When the server could not say either way, sending again might
 * send it twice, so the line says to look before resending.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "@/views/messages/Composer";
import { MessageThread, visibleMessages } from "@/views/messages/MessageThread";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root = null;
let host = null;

async function render(element) {
  if (!root) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  await act(async () => { root.render(element); });
}

const box = () => host.querySelector("#composer");
const button = (t) => [...host.querySelectorAll("button")].find((b) => b.textContent.includes(t));
const alertText = () => host.querySelector('[role="alert"]')?.textContent || "";

async function type(text) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  await act(async () => {
    set.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  root = null;
});

const CONVO = { id: "ebay:1", counterparty: "sarah_m", title: "Nikon 50mm" };

describe("a reply that didn't go", () => {
  it("stays in the box, says so, and goes again on Try again", async () => {
    const onSend = vi.fn(async () => false);
    await render(<Composer to="sarah_m" onSend={onSend} />);
    await type("Yes, still available");
    await act(async () => { button("Send").click(); });
    expect(onSend).toHaveBeenCalledWith("Yes, still available");
    // The store marks the bubble it put up; the box reads that.
    await render(<Composer to="sarah_m" onSend={onSend}
      lastOwn={{ id: "pending-1", from_me: true, text: "Yes, still available", failed: true }} />);
    expect(box().value).toBe("Yes, still available");
    expect(alertText()).toContain("Not sent. Your reply is still in the box.");
    await act(async () => { button("Try again").click(); });
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenLastCalledWith("Yes, still available");
  });

  it("tries the failed reply again even after the box was emptied", async () => {
    const onSend = vi.fn(async () => true);
    await render(<Composer to="sarah_m" onSend={onSend}
      lastOwn={{ id: "pending-1", from_me: true, text: "See you then", failed: true }} />);
    expect(alertText()).toContain("Your last reply wasn't sent.");
    await act(async () => { button("Try again").click(); });
    expect(onSend).toHaveBeenCalledWith("See you then");
  });

  it("asks the seller to look first when nobody could tell whether it arrived", async () => {
    const onSend = vi.fn();
    const onReload = vi.fn();
    await render(<Composer to="sarah_m" onSend={onSend} onReload={onReload}
      lastOwn={{ id: "pending-1", from_me: true, text: "Sold!", failed: true, unconfirmed: true }} />);
    expect(alertText()).toContain("We couldn't confirm your reply reached sarah_m");
    expect(button("Try again")).toBeUndefined();
    await act(async () => { button("Check again").click(); });
    expect(onReload).toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("says when what is in the box turned out to be in the conversation already", async () => {
    await render(<Composer to="sarah_m" onSend={vi.fn()}
      lastOwn={{ id: "m9", from_me: true, text: "Sold!", sent_at: "2026-08-30T09:00:00Z" }} />);
    await type("Sold!");
    expect(host.textContent).toContain("This reply is already in the conversation.");
    await act(async () => { button("Clear the box").click(); });
    expect(box().value).toBe("");
  });
});

describe("a reply that went", () => {
  it("leaves the box, keeping anything typed while it was on its way", async () => {
    let finish;
    const onSend = vi.fn(() => new Promise((r) => { finish = r; }));
    await render(<Composer to="sarah_m" onSend={onSend} />);
    await type("Yes");
    await act(async () => { button("Send").click(); });
    await type("Yes and I can post it today");
    await act(async () => { finish(true); });
    expect(box().value).toBe("and I can post it today");
    expect(host.querySelector('[role="status"]').textContent).toBe("Reply sent.");
  });
});

describe("the thread", () => {
  it("draws a reply on its way as sending, with no time, and a failed one as not sent", async () => {
    await render(<MessageThread conversation={CONVO} thread={{
      loading: false, error: "",
      messages: [
        { id: "m1", from_me: false, author: "sarah_m", text: "Still for sale?", sent_at: "2026-08-30T08:00:00Z" },
        { id: "pending-1", from_me: true, text: "Yes", sent_at: "", pending: true },
      ],
    }} />);
    expect(host.textContent).toContain("Sending…");
    expect(host.querySelectorAll("time")).toHaveLength(1);

    await render(<MessageThread conversation={CONVO} thread={{
      loading: false, error: "",
      messages: [
        { id: "m1", from_me: false, author: "sarah_m", text: "Still for sale?", sent_at: "2026-08-30T08:00:00Z" },
        { id: "pending-1", from_me: true, text: "Yes", sent_at: "", failed: true },
      ],
    }} />);
    expect(host.textContent).toContain("Not sent");
    expect(host.textContent).not.toContain("Sending…");
  });

  it("shows a retried reply once, not as a failure followed by a copy", () => {
    const msgs = [
      { id: "pending-1", from_me: true, text: "Yes", failed: true },
      { id: "pending-2", from_me: true, text: "Yes ", pending: true },
    ];
    expect(visibleMessages(msgs).map((m) => m.id)).toEqual(["pending-2"]);
    expect(visibleMessages([msgs[0]]).map((m) => m.id)).toEqual(["pending-1"]);
  });

  it("tells a screen reader, politely, when the buyer writes while it is open", async () => {
    const first = {
      loading: false, error: "",
      messages: [
        { id: "m1", from_me: false, author: "sarah_m", text: "Still for sale?", sent_at: "2026-08-30T08:00:00Z" },
      ],
    };
    await render(<MessageThread conversation={CONVO} thread={first} />);
    const news = () => host.querySelector('[aria-live="polite"]').textContent;
    expect(news()).toBe("");
    await render(<MessageThread conversation={CONVO} thread={{
      ...first,
      messages: [...first.messages,
        { id: "m2", from_me: false, author: "sarah_m", text: "Can you do $40?", sent_at: "2026-08-30T08:05:00Z" }],
    }} />);
    expect(news()).toBe("New message from sarah_m: Can you do $40?");
  });

  it("offers Try again when the conversation didn't load", async () => {
    const onRetry = vi.fn();
    await render(<MessageThread conversation={CONVO} onRetry={onRetry}
      thread={{ loading: false, error: "eBay returned 502.", messages: [] }} />);
    expect(alertText()).toContain("This conversation didn't load. eBay returned 502.");
    await act(async () => { button("Try again").click(); });
    expect(onRetry).toHaveBeenCalled();
  });
});
