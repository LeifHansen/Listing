/* A toast has to be heard, read and reached before it goes.
 *
 * DS-13. Each toast used to be its own live region, inserted already holding
 * its words -- the kind VoiceOver and TalkBack are least sure to read out --
 * and every toast went after five seconds whatever it said, errors after
 * eight, even with a thumb on its Undo. Its dismiss was a 32px target in the
 * faintest grey.
 *
 * What is protected: two live regions (polite, and assertive for errors) are
 * on the page before the first toast; a toast is spoken once, through them;
 * its life grows with its length, never under eight seconds when it is an
 * error or offers Undo; it does not leave while a pointer or the focus is on
 * it; its dismiss is a 48px target. toast() and confirm() keep their shape.
 */
import { act, forwardRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no paint loop, so a real exit animation never finishes and a
// dismissed toast would stay in the DOM for ever. Without the animation it
// leaves when it is dismissed, which is what these tests need to see.
const motionTags = new Map();
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, {
    get: (_t, tag) => {
      if (!motionTags.has(tag)) {
        const Tag = tag;
        motionTags.set(tag, forwardRef(({ children, ...props }, ref) => {
          const clean = { ...props };
          for (const k of ["initial", "animate", "exit", "transition", "layout",
                           "whileHover", "whileTap", "variants"]) delete clean[k];
          return <Tag ref={ref} {...clean}>{children}</Tag>;
        }));
      }
      return motionTags.get(tag);
    },
  }),
}));

let host;
let root;
let api;

function Probe({ onValue }) {
  const value = useToast();
  useEffect(() => { onValue(value); });
  return null;
}

beforeEach(async () => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><Probe onValue={(v) => { api = v; }} /></ToastProvider>);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  document.body.innerHTML = "";
});

const polite = () => document.querySelector('[aria-live="polite"]');
const assertive = () => document.querySelector('[aria-live="assertive"]');
const shown = (text) => [...document.querySelectorAll('[role="status"]')]
  .some((el) => el.textContent.includes(text));
const say = (message, opts) => act(async () => { api.toast(message, opts); });
const wait = (ms) => act(async () => { vi.advanceTimersByTime(ms); });

describe("what a screen reader hears", () => {
  it("has both live regions on the page before the first toast", () => {
    expect(polite()).toBeTruthy();
    expect(assertive()).toBeTruthy();
    expect(polite().textContent).toBe("");
  });

  it("hears a status politely and an error at once, each through the standing region", async () => {
    await say("Saved.", { kind: "success" });
    await say("That didn't go live.", { kind: "error", title: "eBay said no" });
    expect(polite().textContent).toContain("Saved.");
    expect(polite().textContent).not.toContain("didn't go live");
    expect(assertive().textContent).toContain("eBay said no. That didn't go live.");
  });

  it("hears each toast once: the visible toast does not announce itself as well", async () => {
    await say("Saved.");
    const visible = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent.includes("Saved."));
    expect(visible.getAttribute("aria-live")).toBe("off");
  });
});

describe("how long a toast stays", () => {
  it("gives a short message five seconds", async () => {
    await say("Saved.");
    await wait(4900);
    expect(shown("Saved.")).toBe(true);
    await wait(200);
    expect(shown("Saved.")).toBe(false);
  });

  it("gives a long message time to be read", async () => {
    const long = "Your eBay account needs a return policy before this can go live. ".repeat(4);
    await say(long);
    await wait(15000);
    expect(shown("return policy")).toBe(true);
    await wait(10000);
    expect(shown("return policy")).toBe(false);
  });

  it("gives an error, and a toast that offers Undo, at least eight seconds", async () => {
    await say("Failed.", { kind: "error" });
    await say("Photo removed.", { action: { label: "Undo", onClick() {} } });
    await wait(7900);
    expect(shown("Failed.")).toBe(true);
    expect(shown("Photo removed.")).toBe(true);
  });

  it("keeps a sticky toast and honours an explicit ttl", async () => {
    await say("Needs you.", { sticky: true });
    await say("Quick.", { ttl: 1000 });
    await wait(1100);
    expect(shown("Quick.")).toBe(false);
    await wait(60000);
    expect(shown("Needs you.")).toBe(true);
  });
});

describe("a toast with a thumb or the focus on it", () => {
  it("does not leave while the pointer is on it, and gets a moment after it moves away", async () => {
    await say("Photo removed.", { action: { label: "Undo", onClick() {} } });
    const toastEl = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent.includes("Photo removed."));
    const undo = [...toastEl.querySelectorAll("button")].find((b) => b.textContent === "Undo");
    await wait(7000);
    await act(async () => {
      undo.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, relatedTarget: document.body }));
    });
    await wait(20000);
    expect(shown("Photo removed.")).toBe(true);
    await act(async () => {
      undo.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
    });
    await wait(1500);
    expect(shown("Photo removed.")).toBe(true);
    await wait(1000);
    expect(shown("Photo removed.")).toBe(false);
  });

  it("does not leave while a keyboard user is on its Undo", async () => {
    await say("Photo removed.", { action: { label: "Undo", onClick() {} } });
    const undo = [...document.querySelectorAll("button")].find((b) => b.textContent === "Undo");
    await wait(6000);
    await act(async () => { undo.focus(); });
    await wait(30000);
    expect(shown("Photo removed.")).toBe(true);
    await act(async () => { undo.blur(); });
    await wait(2100);
    expect(shown("Photo removed.")).toBe(false);
  });
});

describe("getting rid of a toast", () => {
  it("is a 48px target drawn in a colour that can be seen", async () => {
    await say("Saved.");
    const dismiss = document.querySelector('button[aria-label="Dismiss"]');
    expect(dismiss.className).toContain("hit-48");
    expect(dismiss.className).toContain("text-ink-secondary");
    expect(dismiss.className).not.toContain("text-ink-faint");
    await act(async () => { dismiss.click(); });
    expect(shown("Saved.")).toBe(false);
  });
});
