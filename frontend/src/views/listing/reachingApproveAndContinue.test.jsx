/**
 * Where Approve and Continue sits, the one way forward from the review step.
 *
 * Over a pile long enough to scroll it is pinned above the tab bar, so it is
 * in reach from any line (scripts/phone/review.mjs checks it against the tab
 * bar, the home indicator and the keyboard on real screen sizes). With one or
 * two lines there is nothing to pin it over. And with large type it is not
 * pinned either: at 200% the button wraps to three lines and a pinned footer
 * took a third of a small phone's screen away from the lines it approves, so
 * there it waits at the end of the list.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep } from "./AiNotesStep";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const pile = (n) => Array.from({ length: n }, (_, gi) => ({
  gi, key: gi, name: `item ${gi + 1}`, photo_count: 1,
  photos: [`/media/s1/optimized/img_00${gi}.jpg`],
}));

let root;
let host;

async function mount(items) {
  function Parent() {
    const [notes, setNotes] = useState({});
    return (
      <AiNotesStep items={items} values={notes}
        onChange={(k, v) => setNotes((cur) => ({ ...cur, [k]: v }))}
        onSubmit={vi.fn()} />
    );
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<ToastProvider><Parent /></ToastProvider>); });
}

// The footer: the box Approve and Continue sits in, with whatever else is
// beside it.
const footer = () => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.includes("Approve and Continue"))
  .parentElement.parentElement;
const pinned = () => footer().className.split(/\s+/).includes("sticky");

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.documentElement.removeAttribute("data-bigtext");
});

describe("Approve and Continue", () => {
  it("is pinned over a pile long enough to scroll", async () => {
    await mount(pile(3));
    expect(pinned()).toBe(true);
  });

  it("is not pinned over one or two lines", async () => {
    await mount(pile(2));
    expect(pinned()).toBe(false);
  });

  it("waits at the end of the list when the type is large", async () => {
    await mount(pile(8));
    expect(pinned()).toBe(true);

    await act(async () => {
      document.documentElement.setAttribute("data-bigtext", "");
      // The attribute is watched, not polled: the next microtask sees it.
      await Promise.resolve();
    });

    expect(pinned()).toBe(false);
  });
});
