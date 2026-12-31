/**
 * Removing a whole item at the guidance step.
 *
 * The batch has sorted the pile into items and nothing has been drafted, so
 * an item the seller doesn't want listed is free to drop right here — one tap
 * on its card, no confirm. What makes that safe rather than merely quick is
 * that a removal renumbers every item after it on the server: the notes typed
 * under the next item have to stay with THAT item, and a delete queued behind
 * the removal has to name the item's new slot, not the one it was tapped in.
 *
 * And that one tap can be taken back. The card goes at the tap, but the
 * server only hears of it once the Undo on the toast has run out — or when
 * the answer is sent, which must not race it, or the step goes away, or the
 * app does. A tap that landed by accident costs nothing, because nothing was
 * sent.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep } from "./AiNotesStep";
import { UNDO_MS } from "./review/useRemovals";
import { ToastProvider } from "@/components/ui/Toaster";
import { installAppLifecycle } from "@/lib/appLifecycle";
import { openRows, tellTheAi } from "@/test/openRows";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const P = (n) => `/media/s1/optimized/img_00${n}.jpg`;

/** What the server hands back: rows with a slot (`gi`) and an identity. */
function rowsOf(list) {
  return list.map((it, gi) => ({ ...it, gi, photo_count: it.photos.length }));
}

const START = [
  { key: 0, name: "coasters", photos: [P(0), P(1)] },
  { key: 1, name: "a blue decanter", photos: [P(2), P(3)] },
  { key: 2, name: "a doll head cup", photos: [P(4), P(5)] },
];

let root;
let host;

/** The step, in a parent that holds the notes the way BulkMode does, over a
 *  fake server that renumbers exactly as the real one does. */
async function mount({ refuse = false, hold, onSubmit } = {}) {
  let server = START.map((it) => ({ ...it }));
  const sent = [];
  const submitted = [];
  const onDeleteItem = vi.fn(async (gi, photo) => {
    sent.push({ item: gi, photo });
    if (hold) await hold;
    if (refuse) throw new Error("409");
    if (!server[gi]?.photos.includes(photo)) throw new Error("stale slot");
    server = server.filter((_, i) => i !== gi);
    return { ok: true, pending_items: rowsOf(server) };
  });
  const onDeletePhoto = vi.fn(async (gi, photo) => {
    sent.push({ photoOf: gi, photo });
    server = server.map((it, i) => (i === gi
      ? { ...it, photos: it.photos.filter((p) => p !== photo) } : it));
    return { ok: true, pending_items: rowsOf(server) };
  });
  function Parent() {
    const [notes, setNotes] = useState({});
    return (
      <AiNotesStep
        items={rowsOf(START)}
        values={notes}
        onChange={(k, t) => setNotes((cur) => ({ ...cur, [k]: t }))}
        onSubmit={onSubmit || ((out) => submitted.push(out))}
        onDeletePhoto={onDeletePhoto}
        onDeleteItem={onDeleteItem}
      />
    );
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><Parent /></ToastProvider>);
  });
  // Every row starts folded; Remove item is inside them.
  await openRows(host);
  return { sent, submitted };
}

const removers = () => [...host.querySelectorAll("button")]
  .filter((b) => (b.getAttribute("aria-label") || "").startsWith("Remove item"));
// Each line's name, as the seller reads it down the column (a single item
// left is one line too, just not one that folds).
// The mark in front of each name says where it came from (review/marks.jsx);
// it is not part of the name.
const names = () => [...host.querySelectorAll(".sr-only + span")]
  .map((title) => [...title.childNodes]
    .filter((n) => n.dataset?.mark === undefined)
    .map((n) => n.textContent).join(""));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
// The toast is portalled to the body, not into this screen's subtree.
const undos = () => [...document.body.querySelectorAll("button")]
  .filter((b) => b.textContent.trim() === "Undo");
const approve = () => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.includes("Approve and Continue"));

/** The Undo on a removal's toast runs out, and its request goes. */
async function waitOutUndo() {
  await act(async () => { vi.advanceTimersByTime(UNDO_MS + 1000); });
  await settle();
}

async function click(el) {
  await act(async () => { el.click(); });
  await settle();
}

beforeEach(() => {
  // Moving on their own, so the step's own short waits still happen; jumped
  // forward past an Undo where a test needs one to run out.
  vi.useFakeTimers({ shouldAdvanceTime: true,
                     toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("removing an item at the guidance step", () => {
  it("offers it on every card, and takes the card at the tap", async () => {
    let release;
    const hold = new Promise((r) => { release = r; });
    const { sent } = await mount({ hold });
    expect(removers()).toHaveLength(3);

    await click(removers()[0]);

    expect(names()).toEqual(["a blue decanter",
                             "a doll head cup"]);
    expect(host.textContent).toContain("Sorted into 2 items");
    // Nothing has gone yet: the toast is offering the way back.
    expect(sent).toEqual([]);
    expect(undos()).toHaveLength(1);
    expect(document.body.textContent).toContain("nothing is drafted or charged for it");

    await waitOutUndo();
    // Sent with one of its own photos, so the server can tell the slot still
    // holds the item that was tapped.
    expect(sent).toEqual([{ item: 0, photo: P(0) }]);
    await act(async () => { release(); await hold; });
  });

  it("puts the card back on Undo, and the server never hears of it",
    async () => {
      const { sent } = await mount();

      await click(removers()[0]);
      await click(undos()[0]);

      expect(names()).toEqual(["coasters", "a blue decanter",
                               "a doll head cup"]);
      await waitOutUndo();
      expect(sent).toEqual([]);
    });

  it("puts the card back when the server won't take it", async () => {
    await mount({ refuse: true });

    await click(removers()[1]);
    expect(names()).toHaveLength(2);
    await waitOutUndo();

    expect(names()).toHaveLength(3);
  });

  it("sends a removal still waiting on its Undo ahead of the answer",
    async () => {
      // Submitting renumbers nothing, but it takes the job out of its pause:
      // a removal sent after it would be refused, and the item drafted.
      const { sent, submitted } = await mount();

      await click(removers()[0]);
      await click(approve());

      expect(sent).toEqual([{ item: 0, photo: P(0) }]);
      expect(submitted).toEqual([{}]);
    });

  it("holds the answer back when the server refuses a removal sent with it",
    async () => {
      // The card is back on screen with the caller's reason; sending the
      // answer anyway would draft the item the seller had just taken out.
      const { submitted } = await mount({ refuse: true });

      await click(removers()[0]);
      await click(approve());

      expect(names()).toHaveLength(3);
      expect(submitted).toEqual([]);
    });

  it("does not call a refused removal too late to undo: it is already back",
    async () => {
      // Approve sent it early and the server said no, so the card is back
      // on screen while its Undo is still up. That Undo has nothing left to
      // take back, and "it stays out" would contradict the screen.
      await mount({ refuse: true });

      await click(removers()[0]);
      await click(approve());
      expect(names()).toHaveLength(3);
      await click(undos()[0]);

      expect(document.body.textContent).not.toContain("Too late to undo");
      expect(names()).toHaveLength(3);
    });

  it("sends the answer once, however many times it is pressed", async () => {
    let release;
    const hold = new Promise((r) => { release = r; });
    const onSubmit = vi.fn();
    await mount({ hold, onSubmit });

    await click(removers()[0]);
    await click(approve());
    await click(approve());
    await act(async () => { release(); await hold; });
    await settle();

    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("sends the answer once when two taps land before it can show it is busy",
    async () => {
      // Both taps in one frame reach a button not yet redrawn as busy, so
      // the second has to find the first already on its way.
      const onSubmit = vi.fn();
      await mount({ onSubmit });

      const button = approve();
      await act(async () => { button.click(); button.click(); });
      await settle();

      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

  it("sends a removal still waiting on its Undo when the step goes away",
    async () => {
      // The seller meant it; leaving the screen is not taking it back.
      const { sent } = await mount();

      await click(removers()[2]);
      await act(async () => { root.render(<ToastProvider><div /></ToastProvider>); });
      await settle();

      expect(sent).toEqual([{ item: 2, photo: P(4) }]);
    });

  it("sends a removal still waiting on its Undo when the app goes to the background",
    async () => {
      // On a phone that can be the last moment the page runs at all, and
      // the native shell's pause can come before the page is hidden, or
      // instead of it. A stand-in for Capacitor's App plugin fires it.
      const native = {};
      window.Capacitor = { Plugins: { App: { addListener: (name, fn) => {
        native[name] = fn;
        return Promise.resolve({ remove() {} });
      } } } };
      Object.defineProperty(document, "visibilityState",
                            { configurable: true, get: () => "visible" });
      const uninstall = installAppLifecycle();
      try {
        const { sent } = await mount();

        await click(removers()[1]);
        expect(sent).toEqual([]);
        await act(async () => { native.pause(); });
        await settle();

        expect(sent).toEqual([{ item: 1, photo: P(2) }]);
      } finally {
        uninstall();
        delete window.Capacitor;
        delete document.visibilityState;
      }
    });

  it("keeps each item's notes with that item, across the renumbering",
    async () => {
      const { submitted } = await mount();
      await tellTheAi(2, "Avon, 1970s");

      await click(removers()[0]);
      // The doll head cup is now the second line — and still has its note.
      const told = [...host.querySelectorAll('[id*="-item-"]')]
        .map((body) => body.textContent.includes("You told the AI: Avon, 1970s"));
      expect(told).toEqual([false, true]);

      await click([...host.querySelectorAll("button")]
        .find((b) => b.textContent.includes("Approve and Continue")));

      // Sent under the slot the server now keeps it in.
      expect(submitted).toEqual([{ 1: "Avon, 1970s" }]);
    });

  it("aims a delete queued behind a removal at the item's new slot",
    async () => {
      let release;
      const hold = new Promise((r) => { release = r; });
      const { sent } = await mount({ hold });

      await click(removers()[0]);
      const bin = [...host.querySelectorAll("button")].find((b) =>
        (b.getAttribute("aria-label") || "") === "Remove photo 1");
      // First photo bin still on screen belongs to the decanter (was slot 1).
      await click(bin);
      await waitOutUndo();
      await act(async () => { release(); await hold; });
      await settle();

      expect(sent).toEqual([{ item: 0, photo: P(0) },
                            { photoOf: 0, photo: P(2) }]);
    });

  it("asks before an item's last photo takes the item with it", async () => {
    const { sent } = await mount();
    const bin = (label) => [...host.querySelectorAll("button")]
      .find((b) => (b.getAttribute("aria-label") || "").startsWith(label));
    const inDialog = (text) => [...document.body.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === text);

    await click(bin("Remove photo 1"));          // the coasters' first photo
    await click(bin("Remove photo 1 — the item goes with it"));
    expect(document.body.textContent).toContain("Remove this item?");
    expect(document.body.textContent).toContain("only photo of coasters");
    await click(inDialog("Keep it"));
    expect(names()).toHaveLength(3);

    await click(bin("Remove photo 1 — the item goes with it"));
    await click(inDialog("Remove item"));
    expect(names()).toEqual(["a blue decanter", "a doll head cup"]);

    await waitOutUndo();
    expect(sent).toEqual([{ photoOf: 0, photo: P(0) },
                          { item: 0, photo: P(1) }]);
  });

  it("is not offered on the last item left", async () => {
    await mount();
    await click(removers()[0]);
    await click(removers()[0]);

    expect(names()).toEqual(["a doll head cup"]);
    expect(removers()).toHaveLength(0);
  });
});
