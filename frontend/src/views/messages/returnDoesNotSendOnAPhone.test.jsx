/* Return on a phone starts a new line; the Send button sends.
 *
 * A phone's keyboard has no Shift+Return, so Return is the only way to
 * break a line there -- and it used to send. A seller starting a second
 * line ("Thanks! / Yes, it's still available") sent the first line to the
 * buyer on its own. With a mouse and a real keyboard Enter still sends and
 * Shift+Enter still breaks the line, as before.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "@/views/messages/Composer";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root = null;
let host = null;

function screen({ fine }) {
  window.matchMedia = (q) => ({
    media: q,
    matches: q.includes("pointer: fine") ? fine : q.includes("64rem") ? !fine : false,
    addEventListener() {}, removeEventListener() {},
  });
}

async function mount(props) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<Composer to="sarah_m" {...props} />); });
}

const box = () => host.querySelector("#composer");

// A controlled textarea only hears a change through the native setter.
async function type(text) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  await act(async () => {
    set.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(init) {
  let ev;
  await act(async () => {
    ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    box().dispatchEvent(ev);
  });
  return ev;
}

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  root = null;
  delete window.matchMedia;
});

describe("Return in the reply box", () => {
  it("starts a new line on a phone instead of sending", async () => {
    screen({ fine: false });
    const onSend = vi.fn(async () => true);
    await mount({ onSend });
    await type("Thanks!");
    const ev = await press({});
    expect(onSend).not.toHaveBeenCalled();
    // Not swallowed: the browser goes on to put the line break in.
    expect(ev.defaultPrevented).toBe(false);
  });

  it("leaves sending to the Send button on a phone", async () => {
    screen({ fine: false });
    const onSend = vi.fn(async () => true);
    await mount({ onSend });
    await type("Thanks!\nYes, it's still available.");
    const send = [...host.querySelectorAll("button")].find((b) => b.textContent.includes("Send"));
    await act(async () => { send.click(); });
    expect(onSend).toHaveBeenCalledWith("Thanks!\nYes, it's still available.");
  });

  it("sends on Enter with a mouse and a keyboard, as it always has", async () => {
    screen({ fine: true });
    const onSend = vi.fn(async () => true);
    await mount({ onSend });
    await type("On its way today.");
    const ev = await press({});
    expect(onSend).toHaveBeenCalledWith("On its way today.");
    expect(ev.defaultPrevented).toBe(true);
  });

  it("breaks the line on Shift+Enter with a keyboard", async () => {
    screen({ fine: true });
    const onSend = vi.fn(async () => true);
    await mount({ onSend });
    await type("On its way");
    await press({ shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("sends on Ctrl+Enter or Cmd+Enter, phone or not", async () => {
    screen({ fine: false });
    const onSend = vi.fn(async () => true);
    await mount({ onSend });
    await type("Sent from a tablet keyboard");
    await press({ ctrlKey: true });
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it("does not send the Enter that finishes a word in an input method", async () => {
    screen({ fine: true });
    const onSend = vi.fn(async () => true);
    await mount({ onSend });
    await type("ありがとう");
    await press({ isComposing: true });
    await press({ keyCode: 229 });
    expect(onSend).not.toHaveBeenCalled();
  });

  it("is labelled with who the reply goes to and drawn at a size a phone won't zoom", async () => {
    screen({ fine: false });
    await mount({ onSend: vi.fn() });
    expect(host.querySelector('label[for="composer"]').textContent).toBe("Reply to sarah_m");
    expect(box().className).toMatch(/\btext-16\b/);
    expect(box().getAttribute("enterkeyhint")).toBe("enter");
  });
});
