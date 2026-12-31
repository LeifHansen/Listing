/**
 * The review step: what Google says about each item, and the seller's yes.
 *
 * Each item is one line — the name Google gave it, a line about it, and ONE
 * price (the top of what Google says used ones sell for) that the seller can
 * change right there — with Retry beside it. Retry opens a dialog; what the
 * seller types there goes back to Google with the photo and to the AI that
 * writes the listing. There is no per-item approval and no box on the line:
 * one button at the bottom, Approve and Continue, writes every listing once
 * Google has answered for all of them.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep, googlePrice } from "./AiNotesStep";
import { openRows, tellTheAi, typePrice } from "@/test/openRows";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BOWL = {
  gi: 0, key: 0, name: "a bowl", photo_count: 1,
  photos: ["/media/st/optimized/img_000.jpg"],
};
const JACKET = {
  gi: 1, key: 1, name: "a jacket", photo_count: 1,
  photos: ["/media/st/optimized/img_001.jpg"],
};

const ANSWERED = {
  status: "done", ticket: "t-bowl", hint: "",
  identified: "Pyrex Butterprint 403 Mixing Bowl",
  used_low: 35, used_high: 55, new_low: null, new_high: null,
  confidence: "high",
  summary: "This is a Pyrex Butterprint 403 mixing bowl, made 1957-1968.",
  sources: [{ title: "Pyrex 403", link: "https://www.ebay.com/itm/1", source: "eBay" },
            { title: "bad", link: "javascript:alert(1)", source: "x" }],
};

let root;
let host;

/** The step as its callers use it: notes and prices held outside it. */
/** What Approve and Continue sent: the notes and the prices, by slot. (The
 *  lines go with them, for the screen to keep showing; that is not the
 *  request.) */
const answer = (onSubmit) => onSubmit.mock.calls.at(-1).slice(0, 2);

function Harness({ items, google, googleEnabled = true, onSubmit, onAskGoogle,
                   onSplit }) {
  const [notes, setNotes] = useState({});
  const [prices, setPrices] = useState({});
  return (
    <AiNotesStep
      items={items}
      values={notes}
      onChange={(k, v) => setNotes((cur) => ({ ...cur, [k]: v }))}
      onSubmit={onSubmit}
      onSplit={onSplit}
      google={google}
      googleEnabled={googleEnabled}
      onAskGoogle={onAskGoogle}
      prices={prices}
      onPriceChange={(k, v) => setPrices((cur) => {
        const next = { ...cur };
        if (v === undefined) delete next[k];
        else next[k] = v;
        return next;
      })}
    />
  );
}

async function mount(props) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<Harness {...props} />); });
  return (next) => act(async () => { root.render(<Harness {...props} {...next} />); });
}

function buttons(label) {
  return [...host.querySelectorAll("button")]
    .filter((b) => b.textContent.includes(label));
}

/** Buttons that say exactly this — "Approve", not a row reading "Approved". */
function exactly(label) {
  return [...host.querySelectorAll("button")]
    .filter((b) => b.textContent.trim() === label);
}

/** A batch's rows: the folded header of each item. */
function rows() {
  return [...host.querySelectorAll('button[aria-controls*="-item-"]')];
}

async function click(el) {
  await act(async () => { el.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("one item", () => {
  it("shows the name, the price, Google's words and where they came from", async () => {
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit: vi.fn() });

    // One item asks its question as its own title; no batch header over it.
    expect(host.querySelector("h2").textContent).toBe("Is this right?");
    expect(host.textContent).not.toContain("Sorted into");
    expect(host.textContent).toContain("Pyrex Butterprint 403 Mixing Bowl");
    // A line of Google's answer on the item's own line...
    expect(host.textContent).toContain("made 1957-1968");
    // One price — the top of Google's used range, on a .99 — in a box the
    // seller can type over, and no new/used pair.
    expect(host.querySelector('input[inputmode="decimal"]').value).toBe("54.99");
    expect(host.textContent).not.toMatch(/Used \$|New \$|\$35/);
    // ...and the rest of it, with the pages it read, one tap away.
    expect(host.querySelectorAll("a")).toHaveLength(0);
    await click(buttons("What we found")[0]);
    const links = [...host.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://www.ebay.com/itm/1"]);
    expect(links[0].getAttribute("rel")).toContain("noopener");
  });

  it("has no box, no per-item Approve — Retry, and one Approve and Continue", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit });

    expect(host.querySelectorAll("textarea")).toHaveLength(0);
    expect(exactly("Approve")).toHaveLength(0);
    expect(exactly("Retry")).toHaveLength(1);

    await click(buttons("Approve and Continue")[0]);
    expect(answer(onSubmit)).toEqual([{}, {}]);
  });

  it("waits for Google before it will continue", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: { status: "pending", ticket: "t" } },
                  onSubmit });

    expect(host.textContent).toContain("Looking up what this is");
    const [go] = buttons("Approve and Continue");
    expect(go.disabled).toBe(true);
    await click(go);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("continues past a lookup that failed, and says why it did", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL],
                  google: { 0: { status: "failed", ticket: "t",
                                 reason: "Couldn't reach image search — try again in a moment." } },
                  onSubmit });

    expect(host.textContent).toContain("Couldn't reach image search");
    await click(buttons("Approve and Continue")[0]);
    expect(answer(onSubmit)).toEqual([{}, {}]);
  });
});

describe("Retry", () => {
  it("opens a dialog, and asks Google again with what the seller said", async () => {
    const onSubmit = vi.fn();
    const onAskGoogle = vi.fn(async () => ({
      google: { 0: { status: "pending", ticket: "t-2", hint: "it's the 403" } } }));
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit, onAskGoogle });

    await tellTheAi(0, "it's the 403");

    expect(onAskGoogle).toHaveBeenCalledWith(0, BOWL.photos[0], "it's the 403");
    expect(onSubmit).not.toHaveBeenCalled();
    // The line waits on the new answer rather than showing the old one, even
    // though the status it was handed still carries the old one.
    expect(host.textContent).toContain("Looking it up again");
    expect(buttons("Approve and Continue")[0].disabled).toBe(true);
  });

  it("writes the listing from the new answer and the seller's words", async () => {
    const onSubmit = vi.fn();
    const onAskGoogle = vi.fn(async () => ({
      google: { 0: { status: "pending", ticket: "t-2", hint: "it's the 403" } } }));
    const rerender = await mount({ items: [BOWL], google: { 0: ANSWERED },
                                   onSubmit, onAskGoogle });
    await tellTheAi(0, "it's the 403");

    await rerender({ google: { 0: { ...ANSWERED, ticket: "t-2", hint: "it's the 403",
                                    identified: "Pyrex 403 (2.5 qt)" } } });

    expect(host.textContent).toContain("Pyrex 403 (2.5 qt)");
    expect(host.textContent).toContain("You told the AI: it's the 403");
    await click(buttons("Approve and Continue")[0]);
    expect(answer(onSubmit)).toEqual([{ 0: "it's the 403" }, {}]);
  });

  it("opens with what the seller said last time", async () => {
    const onAskGoogle = vi.fn(async () => ({}));
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit: vi.fn(),
                  onAskGoogle });
    await tellTheAi(0, "it's the 403");

    await click(exactly("Retry")[0]);

    const dialogs = document.body.querySelectorAll('[role="dialog"]');
    expect(dialogs[dialogs.length - 1].querySelector("textarea").value).toBe("it's the 403");
  });

  it("without Google, is Add notes, and keeps the note for the AI", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], googleEnabled: false, onSubmit });

    expect(host.textContent).not.toContain("What we found");
    expect(exactly("Retry")).toHaveLength(0);
    await tellTheAi(0, "men's L");
    await click(buttons("Approve and Continue")[0]);

    expect(answer(onSubmit)).toEqual([{ 0: "men's L" }, {}]);
  });
});

describe("the price on a line", () => {
  it("sends a price the seller typed, keyed to its item", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: { ...ANSWERED, ticket: "t-j" } },
                  onSubmit });

    await typePrice(1, "42.50");
    expect(host.textContent).toContain("Your price");
    await click(buttons("Approve and Continue")[0]);

    expect(answer(onSubmit)).toEqual([{}, { 1: 42.5 }]);
  });

  it("sends nothing for a price left as Google's, or typed back to it", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit });

    await typePrice(0, "54.99");
    await click(buttons("Approve and Continue")[0]);

    expect(answer(onSubmit)).toEqual([{}, {}]);
  });

  it("goes back to Google's price on Reset, or when emptied", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit });
    await typePrice(0, "30");

    await click(buttons("Reset")[0]);
    expect(host.querySelector('input[inputmode="decimal"]').value).toBe("54.99");

    await typePrice(0, "");
    await click(buttons("Approve and Continue")[0]);
    expect(answer(onSubmit)).toEqual([{}, {}]);
  });

  it("holds Approve and Continue up while a price is not a number", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit });

    await typePrice(0, "forty");

    expect(host.textContent).toContain("Not a price");
    expect(buttons("Approve and Continue")[0].disabled).toBe(true);
  });

  it("can be set without Google, where there is no price to start from", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], googleEnabled: false, onSubmit });

    expect(host.querySelector('input[inputmode="decimal"]').placeholder).toBe("Auto");
    await typePrice(0, "$1,250");
    await click(buttons("Approve and Continue")[0]);

    expect(answer(onSubmit)).toEqual([{}, { 0: 1250 }]);
  });
});

describe("a batch", () => {
  const JACKET_ANSWER = {
    ...ANSWERED, ticket: "t-jacket", identified: "Carhartt Detroit Jacket J97",
    used_low: 60, used_high: 120, new_low: 150, new_high: 180,
    summary: "A Carhartt Detroit jacket in brown duck canvas.",
  };
  const prices = () => [...host.querySelectorAll('input[inputmode="decimal"]')]
    .map((i) => i.value);

  it("shows each item as its name, a line about it, one price and Retry", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: JACKET_ANSWER }, onSubmit: vi.fn() });

    expect(rows()).toHaveLength(2);
    expect(rows().map((r) => r.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    const [bowl, jacket] = rows().map((r) => r.textContent);
    expect(bowl).toContain("Pyrex Butterprint 403 Mixing Bowl");
    expect(bowl).toContain("made 1957-1968");
    expect(jacket).toContain("Carhartt Detroit Jacket J97");
    // The top of the USED range — one number — not the new one above it.
    expect(prices()).toEqual(["54.99", "119.99"]);
    expect(host.textContent).not.toMatch(/Used \$|New \$|179\.99/);
    expect(exactly("Retry")).toHaveLength(2);
    // No box and no per-item Approve, folded or not.
    expect(host.querySelectorAll("textarea")).toHaveLength(0);
    expect(exactly("Approve")).toHaveLength(0);
    await openRows(host);
    expect(host.querySelectorAll("textarea")).toHaveLength(0);
    expect(exactly("Approve")).toHaveLength(0);
  });

  it("writes every listing from one Approve and Continue", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: JACKET_ANSWER }, onSubmit });

    await click(buttons("Approve and Continue")[0]);

    expect(answer(onSubmit)).toEqual([{}, {}]);
  });

  it("waits until Google has answered for every line", async () => {
    const onSubmit = vi.fn();
    const rerender = await mount({ items: [BOWL, JACKET],
                                   google: { 0: ANSWERED,
                                             1: { status: "pending", ticket: "t" } },
                                   onSubmit });

    expect(host.textContent).toContain("Still looking up 1 item");
    expect(buttons("Approve and Continue")[0].disabled).toBe(true);

    await rerender({ google: { 0: ANSWERED, 1: JACKET_ANSWER } });
    expect(buttons("Approve and Continue")[0].disabled).toBe(false);
  });

  it("opens a line to its photos and Google's whole answer", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: JACKET_ANSWER }, onSubmit: vi.fn() });

    await click(rows()[1]);

    expect(rows()[1].getAttribute("aria-expanded")).toBe("true");
    expect(rows()[0].getAttribute("aria-expanded")).toBe("false");
    await click(buttons("What we found")[0]);
    expect(host.querySelector('a[href="https://www.ebay.com/itm/1"]')).not.toBeNull();
    expect(host.querySelectorAll('[id*="-item-"] img')).toHaveLength(1);

    await click(rows()[1]);
    expect(host.querySelectorAll('[id*="-item-"] img')).toHaveLength(0);
  });

  it("never puts the search provider's name on the screen", async () => {
    // The review says what was found, not who was asked: every state a line
    // can be in -- answered, unsure, still looking, failed, new price only,
    // no price -- in a batch and on its own, with the details open.
    const states = {
      0: { ...ANSWERED, confidence: "low" },
      1: { status: "pending", ticket: "t" },
    };
    await mount({ items: [BOWL, JACKET], google: states, onSubmit: vi.fn() });
    await click(rows()[0]);
    for (const b of buttons("What we found")) await click(b);
    expect(host.textContent).not.toMatch(/google/i);
    for (const el of host.querySelectorAll("[aria-label], [title]")) {
      expect(`${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""}`)
        .not.toMatch(/google/i);
    }
    act(() => root.unmount());
    host.remove();

    await mount({ items: [BOWL], google: { 0: { status: "failed" } }, onSubmit: vi.fn() });
    expect(host.textContent).not.toMatch(/google/i);
    act(() => root.unmount());
    host.remove();

    await mount({ items: [BOWL],
                  google: { 0: { ...ANSWERED, used_low: 0, used_high: 0,
                                 new_low: 40, new_high: 60 } },
                  onSubmit: vi.fn() });
    expect(host.textContent).not.toMatch(/google/i);
  });

  it("says on the line what Google is unsure of, or still doing", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: { ...ANSWERED, confidence: "low" },
                            1: { status: "pending", ticket: "t" } },
                  onSubmit: vi.fn() });

    expect(rows()[0].textContent).toContain("Not sure");
    expect(rows()[1].textContent).toContain("Looking up what this is");
  });

  it("marks a price Google only gave for the item new", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: { ...ANSWERED, used_low: null, used_high: null,
                                 new_low: 90, new_high: 110 },
                            1: JACKET_ANSWER },
                  onSubmit: vi.fn() });

    expect(prices()[0]).toBe("109.99");
    expect(host.textContent).toContain("if new");

    await click(rows()[0]);
    expect(host.textContent).toContain("If it's used, it's priced from similar eBay listings");
  });

  it("leaves a price box empty when Google gave no price", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: { ...ANSWERED, used_low: null, used_high: null },
                            1: JACKET_ANSWER },
                  onSubmit: vi.fn() });

    expect(prices()[0]).toBe("");
    expect(host.querySelector('input[inputmode="decimal"]').placeholder).toBe("Auto");
  });
});

describe("one price, the top of the used range", () => {
  it.each([
    [{ used_low: 35, used_high: 55 }, { price: 54.99, ifNew: false }],
    // Not the new range above it: these are used items.
    [{ used_low: 40, used_high: 60, new_low: 90, new_high: 110 },
      { price: 59.99, ifNew: false }],
    [{ used_low: 1200, used_high: 2000, new_low: 150, new_high: 180 },
      { price: 1999.99, ifNew: false }],
    [{ used_low: 19.99, used_high: 19.99 }, { price: 19.99, ifNew: false }],
    // Only a new price: that, marked as what a new one is held to.
    [{ new_low: 12, new_high: null }, { price: 11.99, ifNew: true }],
    [{ used_low: null, used_high: null }, null],
  ])("%o is %o", (prices, said) => {
    expect(googlePrice({ status: "done", ...prices })).toEqual(said);
  });

  it("is no price at all until Google has answered", () => {
    expect(googlePrice({ status: "pending", used_low: 35, used_high: 55 })).toBe(null);
    expect(googlePrice({ status: "failed", used_low: 35, used_high: 55 })).toBe(null);
    expect(googlePrice(undefined)).toBe(null);
  });
});
