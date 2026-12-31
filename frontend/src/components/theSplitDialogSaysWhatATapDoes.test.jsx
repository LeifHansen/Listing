/* The split dialog says in words what a tap on a photo does.
 *
 * Splitting a two-item draft is done by tapping the photos of the other
 * item. What a tap meant used to be written only in each photo's `title`
 * tooltip, which a finger cannot raise (audit MG-14): on a phone the seller
 * met a grid of photos and a disabled Split button with nothing saying what
 * to do. Protected here: the instruction is text above the photos and in no
 * tooltip, and a refusal from the server is read out as well as drawn. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MotionGlobalConfig } from "framer-motion";

import { SplitListingDialog } from "./SplitListingDialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;

async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function mount(onSplit = async () => {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <SplitListingDialog open onClose={() => {}} sessionId="s1"
        images={["a.jpg", "b.jpg", "c.jpg"]} onSplit={onSplit} />,
    );
  });
  await settle();
}

const tiles = () => [...document.querySelectorAll("button[aria-pressed]")];

async function click(el) {
  expect(el, "tried to click something that isn't on screen").toBeTruthy();
  await act(async () => { el.click(); });
  await settle();
}

let skipping;
beforeEach(() => {
  skipping = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
});

afterEach(async () => {
  MotionGlobalConfig.skipAnimations = skipping;
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("the split dialog", () => {
  it("says above the photos what a tap does, not only in each photo's tooltip", async () => {
    await mount();
    const words = [...document.querySelectorAll("p")].map((p) => p.textContent).join(" ");
    expect(words).toContain("Tap the photos of the other item: they move to a new draft.");
    expect(words).toContain("Tap one again to keep it here.");
    expect(tiles()).toHaveLength(3);
    expect(tiles().filter((t) => t.hasAttribute("title"))).toEqual([]);
  });

  it("reads a refusal out, not only draws it", async () => {
    await mount(async () => { throw new Error("Only a draft can be split."); });
    await click(tiles()[2]);
    await click([...document.querySelectorAll("button")]
      .find((b) => b.textContent.includes("Split into two listings")));
    const alert = document.querySelector('[role="alert"]');
    expect(alert, "the refusal is drawn but nothing reads it out").toBeTruthy();
    expect(alert.textContent).toContain("Only a draft can be split.");
  });
});
