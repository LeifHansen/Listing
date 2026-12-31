/**
 * The review step says, on every line, where what it shows came from.
 *
 * A name and a price the AI arrived at look exactly like facts once they are
 * typeset, and a seller approving a pile of forty reads them as facts. So
 * each name carries a mark in a word and a shape (colour alone is lost in
 * sunlight and on anyone who cannot tell amber from green): "Matched" when
 * the lookup found the item and is sure, "Suggested" for its middling
 * answers and for every name nothing confirmed, "Not sure" when the lookup
 * says so itself, "Not found" when it found nothing. The price says the same
 * under its box. Only what the server already sends is used.
 *
 * And what the controls do is said on the screen, not in tooltips: a phone
 * has no hover, and a seller there was left to guess. A price that holds up
 * Approve and Continue is a way to that price, not just a count of them.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep } from "./AiNotesStep";
import { ToastProvider } from "@/components/ui/Toaster";
import { openRows, typePrice } from "@/test/openRows";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const item = (gi, name) => ({
  gi, key: gi, name, photo_count: 2,
  photos: [`/media/st/optimized/img_${gi}a.jpg`, `/media/st/optimized/img_${gi}b.jpg`],
});
const answer = (confidence, more = {}) => ({
  status: "done", ticket: `t-${confidence}`, hint: "",
  identified: `A ${confidence} answer`, used_low: 20, used_high: 30,
  new_low: null, new_high: null, confidence,
  summary: "What the lookup read.", sources: [], ...more,
});

let root;
let host;

function Harness({ items, google, googleEnabled = true, onDeletePhoto }) {
  const [notes, setNotes] = useState({});
  const [prices, setPrices] = useState({});
  return (
    <AiNotesStep
      items={items}
      values={notes}
      onChange={(k, v) => setNotes((cur) => ({ ...cur, [k]: v }))}
      onSubmit={vi.fn()}
      onDeletePhoto={onDeletePhoto}
      google={google}
      googleEnabled={googleEnabled}
      onAskGoogle={vi.fn()}
      prices={prices}
      onPriceChange={(k, v) => setPrices((cur) => ({ ...cur, [k]: v }))}
    />
  );
}

async function mount(props) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><Harness {...props} /></ToastProvider>);
  });
}

// Each line's mark, as [kind, words, has a shape].
const marks = () => [...host.querySelectorAll("[data-mark]")].map((m) => [
  m.dataset.mark, m.textContent.trim(), !!m.querySelector("svg"),
]);

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("where a line's name came from", () => {
  it("is said in a word and a shape on every answered line", async () => {
    await mount({
      items: [item(0, "a bowl"), item(1, "a jacket"), item(2, "a lamp"),
              item(3, "a vase"), item(4, "a mug")],
      google: {
        0: answer("high"), 1: answer("medium"), 2: answer("low"),
        3: { status: "failed", reason: "Nothing matched." },
        4: { status: "pending", ticket: "t" },
      },
    });

    expect(marks()).toEqual([
      ["matched", "Matched", true],
      ["suggested", "Suggested", true],
      ["unsure", "Not sure", true],
      ["missing", "Not found", true],
      // Still looking: the line says so, and claims nothing yet.
    ]);
  });

  it("calls the sort's own name a suggestion where there is no lookup", async () => {
    await mount({ items: [item(0, "a bowl"), item(1, "a jacket")],
                  googleEnabled: false });

    expect(marks()).toEqual([["suggested", "Suggested", true],
                             ["suggested", "Suggested", true]]);
  });
});

describe("where a line's price came from", () => {
  const notes = () => [...host.querySelectorAll('input[inputmode="decimal"]')]
    .map((box) => document.getElementById(box.getAttribute("aria-describedby"))
      ?.textContent.trim() || "");

  it("is said under the box, and changes when the seller types one", async () => {
    await mount({
      items: [item(0, "a bowl"), item(1, "a jacket"), item(2, "a lamp")],
      google: { 0: answer("high"), 1: answer("low"),
                2: answer("medium", { used_low: null, used_high: null }) },
    });

    expect(notes()).toEqual(["Suggested", "Not sure", "From similar eBay listings"]);

    await typePrice(0, "45");
    expect(notes()[0]).toContain("Your price");
  });
});

describe("what the controls do", () => {
  it("is on the screen rather than in a tooltip", async () => {
    await mount({ items: [item(0, "a bowl"), item(1, "a jacket")],
                  google: { 0: answer("high"), 1: answer("high") },
                  onDeletePhoto: vi.fn(async () => ({})) });
    await openRows(host);

    expect(host.textContent).toContain("Wrong? Press Retry and say what it is.");
    expect(host.textContent).toContain("Nothing is drafted until you approve.");
    // Nothing the seller can press explains itself only on hover.
    const hovering = [...host.querySelectorAll("button[title], label[title], input[title]")]
      .map((el) => el.getAttribute("aria-label") || el.textContent.trim());
    expect(hovering).toEqual([]);
  });

  it("takes the seller to a price that is not a price", async () => {
    await mount({ items: [item(0, "a bowl"), item(1, "a jacket")],
                  google: { 0: answer("high"), 1: answer("high") } });

    await typePrice(1, "forty");
    const way = [...host.querySelectorAll("button")]
      .find((b) => b.textContent.trim() === "1 price isn't a number");
    await act(async () => { way.click(); });

    expect(document.activeElement)
      .toBe(host.querySelectorAll('input[inputmode="decimal"]')[1]);
  });

  it("goes to that price at once rather than by an animated scroll", async () => {
    // A seller who has asked the phone for less motion gets none here.
    const before = Element.prototype.scrollIntoView;
    const scrolled = [];
    Element.prototype.scrollIntoView = function (how) { scrolled.push([this, how]); };
    try {
      await mount({ items: [item(0, "a bowl"), item(1, "a jacket")],
                    google: { 0: answer("high"), 1: answer("high") } });

      await typePrice(1, "forty");
      const way = [...host.querySelectorAll("button")]
        .find((b) => b.textContent.trim() === "1 price isn't a number");
      scrolled.length = 0;
      await act(async () => { way.click(); });

      const box = host.querySelectorAll('input[inputmode="decimal"]')[1];
      expect(scrolled).toEqual([[box, { block: "center" }]]);
    } finally {
      Element.prototype.scrollIntoView = before;
    }
  });
});
