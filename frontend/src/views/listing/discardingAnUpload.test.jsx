/**
 * Throwing an upload away from the review step.
 *
 * The review step used to have no way out but forward: an upload of the wrong
 * photos had to be approved (and drafted, and paid for) to be got rid of. Now
 * the caller can offer one (`onDiscard`), and the step makes it safe: it is
 * apart from Approve and Continue, it asks first, and the question says what
 * goes — the photos, the sorting, what was typed — and that it cannot be
 * undone, because the server cannot bring any of it back.
 *
 * Removals still waiting on their Undo are let go with it: there is no upload
 * left for them to change, and sending them would only fail. If the discard
 * itself fails they are sent after all — the step is still there, and the
 * seller meant them.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep } from "./AiNotesStep";
import { UNDO_MS } from "./review/useRemovals";
import { ToastProvider } from "@/components/ui/Toaster";
import { openRows } from "@/test/openRows";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const P = (n) => `/media/s1/optimized/img_00${n}.jpg`;
const ONE = [{ gi: 0, key: 0, name: "a teapot", photo_count: 3, photos: [P(0), P(1), P(2)] }];
const TWO = [
  { gi: 0, key: 0, name: "a teapot", photo_count: 2, photos: [P(0), P(1)] },
  { gi: 1, key: 1, name: "a cup", photo_count: 1, photos: [P(2)] },
];

let root;
let host;

async function mount({ items = ONE, onDiscard } = {}) {
  const deletes = [];
  const onDeletePhoto = vi.fn(async (gi, photo) => {
    deletes.push({ gi, photo });
    return { ok: true };
  });
  function Parent() {
    const [notes, setNotes] = useState({});
    return (
      <AiNotesStep items={items} values={notes}
        onChange={(k, v) => setNotes((cur) => ({ ...cur, [k]: v }))}
        onSubmit={vi.fn()} onDeletePhoto={onDeletePhoto} onDiscard={onDiscard} />
    );
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<ToastProvider><Parent /></ToastProvider>); });
  await openRows(host);
  return { deletes };
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function click(el) {
  await act(async () => { el.click(); });
  await settle();
}
// The step's own buttons, and the question's (portalled to the body).
const button = (text) => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.trim() === text);
const answer = (text) => [...document.body.querySelectorAll('[role="dialog"] button')]
  .find((b) => b.textContent.trim() === text);
// A removal's Undo, on its toast (also portalled to the body).
const undo = () => [...document.body.querySelectorAll("button")]
  .find((b) => b.textContent.trim() === "Undo");

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("discarding an upload at the review step", () => {
  it("is not offered where the caller has no way to discard", async () => {
    await mount();
    expect(button("Discard this upload")).toBeUndefined();
  });

  it("asks first, saying what goes and that it cannot be undone", async () => {
    const onDiscard = vi.fn(async () => {});
    await mount({ onDiscard });

    await click(button("Discard this upload"));

    const asked = document.body.querySelector('[role="dialog"]').textContent;
    expect(asked).toContain("Discard this upload?");
    expect(asked).toContain("The 3 photos, how they were sorted and anything you typed here will go");
    expect(asked).toContain("Nothing is drafted or charged");
    expect(asked).toContain("can't be undone");
    await click(answer("Keep it"));
    expect(onDiscard).not.toHaveBeenCalled();

    await click(button("Discard this upload"));
    await click(answer("Discard upload"));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("calls a batch a batch", async () => {
    await mount({ items: TWO, onDiscard: vi.fn(async () => {}) });
    expect(button("Discard this batch")).toBeDefined();
  });

  it("lets go of removals waiting on their Undo rather than sending them", async () => {
    const { deletes } = await mount({ onDiscard: vi.fn(async () => {}) });

    await click([...host.querySelectorAll("button")]
      .find((b) => b.getAttribute("aria-label") === "Remove photo 1"));
    await click(button("Discard this upload"));
    await click(answer("Discard upload"));
    await act(async () => { vi.advanceTimersByTime(UNDO_MS + 1000); });
    await settle();

    expect(deletes).toEqual([]);
  });

  it("does not call a removal let go with the upload too late to undo", async () => {
    // It was never sent: it went with the upload, and there is nothing left
    // to bring it back to. "It had already been sent" would not be true.
    await mount({ onDiscard: vi.fn(async () => {}) });

    await click([...host.querySelectorAll("button")]
      .find((b) => b.getAttribute("aria-label") === "Remove photo 1"));
    await click(button("Discard this upload"));
    await click(answer("Discard upload"));
    await click(undo());

    expect(document.body.textContent).not.toContain("Too late to undo");
  });

  it("sends them after all when the discard fails, and stays", async () => {
    const { deletes } = await mount({
      onDiscard: vi.fn(async () => { throw new Error("offline"); }),
    });

    await click([...host.querySelectorAll("button")]
      .find((b) => b.getAttribute("aria-label") === "Remove photo 1"));
    await click(button("Discard this upload"));
    await click(answer("Discard upload"));

    expect(deletes).toEqual([{ gi: 0, photo: P(0) }]);
    expect(button("Approve and Continue")).toBeDefined();
  });
});
