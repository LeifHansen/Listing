/* A double tap must never answer the question its own first tap asked.
 *
 * On a phone, double-tapping "Delete" on a draft card opened the confirm with
 * the first tap and pressed the confirm's "Delete" with the second, 150 to
 * 400 ms later: the draft was gone for good before the seller had seen the
 * question (MG-01, NL-02). The same happened to "End listing" on a live one.
 *
 * What is protected: a dialog takes no tap in its first half second, nor any
 * tap whose press began in that time, nor any while a finger that was down
 * when it opened is still down -- but a press whose lift was lost long
 * before does not hold it shut. Enter, Space and a screen reader's activate
 * -- which cannot double-tap by accident -- are never delayed. A confirm whose
 * answer cannot be taken back opens with focus on Cancel, and a key held
 * down does not repeat into its buttons.
 *
 * scripts/phone/ui.mjs proves the same with real touches in the built app.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let answer;     // what the last confirm() resolved to; undefined while open
let nextPointer = 1;

function Trigger({ opts }) {
  const { confirm } = useToast();
  return (
    <button type="button" onClick={() => {
      answer = undefined;
      confirm(opts).then((v) => { answer = v; });
    }}>
      Delete this draft
    </button>
  );
}

async function mount(opts) {
  await act(async () => {
    root.render(<ToastProvider><Trigger opts={opts} /></ToastProvider>);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  answer = "never asked";
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  document.body.innerHTML = "";
});

const trigger = () => host.querySelector("button");
const dialog = () => document.querySelector('[role="dialog"]');
const button = (name) => [...dialog().querySelectorAll("button")]
  .find((b) => (b.getAttribute("aria-label") || b.textContent).trim() === name);

// A finger: down, and later up, which is when the browser sends the click,
// counting the press in `detail` as a real tap does.
function down(el) {
  const id = nextPointer++;
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: id }));
  return id;
}
function up(el, id) {
  el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: id }));
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
}
async function tap(el) {
  await act(async () => { up(el, down(el)); });
}
async function wait(ms) {
  await act(async () => { vi.advanceTimersByTime(ms); });
}

describe("the second tap of a double tap", () => {
  it("does not answer the confirm that the first tap opened", async () => {
    await mount({ title: "Delete this listing?", confirmLabel: "Delete", danger: true });
    await tap(trigger());
    expect(dialog()).toBeTruthy();

    for (const gap of [150, 100, 150]) {   // 150, 250, 400 ms after opening
      await wait(gap);
      await tap(button("Delete"));
      expect(answer).toBeUndefined();
    }

    await wait(300);                        // a deliberate tap, after a look
    await tap(button("Delete"));
    expect(answer).toBe(true);
  });

  it("does not count when its press began before the dialog settled and lifts after", async () => {
    await mount({ confirmLabel: "End listing", danger: true });
    await tap(trigger());
    await wait(300);
    const finger = await act(async () => down(button("End listing")));
    await wait(400);                        // settled at 500; the finger lifts at 700
    await act(async () => { up(button("End listing"), finger); });
    expect(answer).toBeUndefined();
  });

  it("cannot close the dialog by landing on Close or on the backdrop either", async () => {
    await mount({ confirmLabel: "Delete", danger: true });
    await tap(trigger());
    await wait(200);
    await tap(button("Close"));
    const scrim = dialog().parentElement;
    await act(async () => {
      const id = down(scrim);
      scrim.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      up(scrim, id);
    });
    expect(answer).toBeUndefined();

    await wait(500);
    await tap(button("Close"));
    expect(answer).toBe(false);
  });
});

describe("a finger still down when the dialog opened", () => {
  it("has to lift before the dialog takes a tap", async () => {
    await mount({ confirmLabel: "Delete", danger: true });
    const held = await act(async () => down(document.body));
    await act(async () => { trigger().click(); });

    await wait(800);                        // long past half a second, still held
    await tap(button("Delete"));
    expect(answer).toBeUndefined();

    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: held }));
    });
    await wait(100);
    await tap(button("Delete"));
    expect(answer).toBe(true);
  });

  it("is not waited for when its lift was lost long before the dialog opened", async () => {
    // A press whose pointerup never arrived (the app sent to the background
    // mid-press, say) must not hold every later dialog shut for the cap.
    await mount({ confirmLabel: "Delete", danger: true });
    const lost = await act(async () => down(document.body));
    try {
      await wait(10_000);
      await act(async () => { trigger().click(); });
      await wait(600);                      // settled, like any other dialog
      await tap(button("Delete"));
      expect(answer).toBe(true);
    } finally {
      document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: lost }));
    }
  });
});

describe("the keyboard and assistive technology", () => {
  it("answer at once: their activation carries no tap to mistake", async () => {
    await mount({ confirmLabel: "Delete", danger: true });
    await act(async () => { trigger().click(); });
    await act(async () => { button("Delete").click(); });
    expect(answer).toBe(true);
  });

  it("find focus on Cancel in a confirm whose answer cannot be taken back", async () => {
    await mount({ confirmLabel: "Delete", danger: true });
    await act(async () => { trigger().click(); });
    await wait(20);
    expect(document.activeElement).toBe(button("Cancel"));
  });

  it("find focus on the dialog itself in an ordinary confirm, not on its button", async () => {
    await mount({ confirmLabel: "Publish" });
    await act(async () => { trigger().click(); });
    await wait(20);
    expect(document.activeElement).toBe(dialog());
  });

  it("cannot press a dialog's buttons with the repeats of a held-down key", async () => {
    await mount({ confirmLabel: "Delete", danger: true });
    await act(async () => { trigger().click(); });
    await wait(20);
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    const fresh = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    button("Cancel").dispatchEvent(repeat);
    button("Cancel").dispatchEvent(fresh);
    expect(repeat.defaultPrevented).toBe(true);
    expect(fresh.defaultPrevented).toBe(false);
  });

  it("hear the question read out with the title", async () => {
    await mount({ title: "Delete this listing?", message: "This can't be undone.", confirmLabel: "Delete", danger: true });
    await act(async () => { trigger().click(); });
    const described = document.getElementById(dialog().getAttribute("aria-describedby"));
    expect(described?.textContent).toBe("This can't be undone.");
  });
});

describe("the confirm's answers", () => {
  it("sit outside the part of the dialog that scrolls", async () => {
    await mount({ message: "A long message\n".repeat(40), confirmLabel: "Delete", danger: true });
    await act(async () => { trigger().click(); });
    const body = document.getElementById(dialog().getAttribute("aria-describedby")).parentElement;
    expect(body.className).toContain("overflow-y-auto");
    expect(body.contains(button("Delete"))).toBe(false);
    expect(body.contains(button("Cancel"))).toBe(false);
  });
});
