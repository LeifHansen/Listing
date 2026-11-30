/**
 * The review step: what Google says about each item, and the seller's yes.
 *
 * Every card shows Google image search's answer — the name, the ONE price it
 * is held up to (the top of what Google says used ones sell for), Google's
 * own words and the pages it read — with the box underneath and one button.
 * In a batch each card is folded to a row — the name, a line about it, the
 * price — and opened to reach the rest. The button is Approve while the box says nothing Google has
 * not already been asked with, and Submit Changes the moment it does, which
 * sends the seller's words back to Google with the photo. The listing is
 * written about the item Google named at that price, so approving
 * the card is approving the listing; these pin that the button only ever
 * approves an answer the seller has actually seen.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep, googlePrice } from "./AiNotesStep";
import { openRows } from "@/test/openRows";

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

/** The step as its callers use it: notes and approvals held outside it. */
function Harness({ items, google, googleEnabled = true, onSubmit, onAskGoogle }) {
  const [notes, setNotes] = useState({});
  const [approved, setApproved] = useState({});
  return (
    <AiNotesStep
      items={items}
      values={notes}
      onChange={(k, v) => setNotes((cur) => ({ ...cur, [k]: v }))}
      onSubmit={onSubmit}
      google={google}
      googleEnabled={googleEnabled}
      onAskGoogle={onAskGoogle}
      approved={approved}
      onApprovedChange={setApproved}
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

async function type(box, text) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype, "value").set;
  await act(async () => {
    setter.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("what Google says, on the card", () => {
  it("shows the name, the price, Google's words and where they came from", async () => {
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit: vi.fn() });

    expect(host.textContent).toContain("Google says");
    expect(host.textContent).toContain("Pyrex Butterprint 403 Mixing Bowl");
    // One price — the top of Google's range, on a .99 — and no new/used pair.
    expect(host.textContent).toContain("Price $54.99");
    expect(host.textContent).not.toMatch(/Used \$|New \$|\$35/);
    expect(host.textContent).toContain("made 1957-1968");
    const links = [...host.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://www.ebay.com/itm/1"]);
    expect(links[0].getAttribute("rel")).toContain("noopener");
    // The box sits under the answer, asking whether it is right.
    expect(host.textContent).toContain("Is this right?");
  });

  it("says Google is still looking, and will not approve what isn't there yet", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: { status: "pending", ticket: "t" } },
                  onSubmit });

    expect(host.textContent).toContain("Asking Google what this is");
    const [wait] = buttons("Waiting for Google");
    expect(wait.disabled).toBe(true);
    await click(wait);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("lets a seller approve past a lookup that failed, and says why it did", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL],
                  google: { 0: { status: "failed", ticket: "t",
                                 reason: "Couldn't reach Google — try again in a moment." } },
                  onSubmit });

    expect(host.textContent).toContain("Couldn't reach Google");
    expect(buttons("Ask Google again")).toHaveLength(1);
    await click(buttons("Approve")[0]);
    expect(onSubmit).toHaveBeenCalledWith({});
  });
});

describe("Approve, or Submit Changes", () => {
  it("writes one item the moment its answer is approved", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit });

    expect(host.textContent).toContain("Approving writes your listing.");
    await click(buttons("Approve")[0]);

    expect(onSubmit).toHaveBeenCalledWith({});
  });

  it("turns Approve into Submit Changes once the seller types, and asks Google again", async () => {
    const onSubmit = vi.fn();
    const onAskGoogle = vi.fn(async () => ({
      google: { 0: { status: "pending", ticket: "t-2", hint: "it's the 403" } } }));
    await mount({ items: [BOWL], google: { 0: ANSWERED }, onSubmit, onAskGoogle });

    await type(host.querySelector("textarea"), "it's the 403");
    expect(buttons("Approve")).toHaveLength(0);
    await click(buttons("Submit Changes")[0]);

    expect(onAskGoogle).toHaveBeenCalledWith(0, BOWL.photos[0], "it's the 403");
    expect(onSubmit).not.toHaveBeenCalled();
    // The card waits on the new answer rather than showing the old one, even
    // though the status it was handed still carries the old one.
    expect(host.textContent).toContain("Asking Google again with your changes");
  });

  it("approves the new answer once Google has been asked with the seller's words", async () => {
    const onSubmit = vi.fn();
    const onAskGoogle = vi.fn(async () => ({
      google: { 0: { status: "pending", ticket: "t-2", hint: "it's the 403" } } }));
    const rerender = await mount({ items: [BOWL], google: { 0: ANSWERED },
                                   onSubmit, onAskGoogle });
    await type(host.querySelector("textarea"), "it's the 403");
    await click(buttons("Submit Changes")[0]);

    await rerender({ google: { 0: { ...ANSWERED, ticket: "t-2", hint: "it's the 403",
                                    identified: "Pyrex 403 (2.5 qt)" } } });

    expect(host.textContent).toContain("Pyrex 403 (2.5 qt)");
    await click(buttons("Approve")[0]);
    expect(onSubmit).toHaveBeenCalledWith({ 0: "it's the 403" });
  });

  it("without Google, Submit Changes keeps the note for the AI", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL], googleEnabled: false, onSubmit });

    expect(host.textContent).not.toContain("Google says");
    await type(host.querySelector("textarea"), "men's L");
    await click(buttons("Submit Changes")[0]);

    expect(onSubmit).toHaveBeenCalledWith({ 0: "men's L" });
  });
});

describe("a batch", () => {
  it("is written only once every item is approved", async () => {
    const onSubmit = vi.fn();
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: { ...ANSWERED, ticket: "t-jacket",
                                              identified: "Carhartt Detroit Jacket" } },
                  onSubmit });
    await openRows(host);
    const [write] = buttons("Write 2 listings");
    expect(write.disabled).toBe(true);
    expect(host.textContent).toContain("0 of 2 approved");

    await click(exactly("Approve")[0]);
    expect(host.textContent).toContain("1 of 2 approved");
    expect(buttons("Write 2 listings")[0].disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();

    await click(exactly("Approve")[0]);
    expect(host.textContent).toContain("2 of 2 approved");
    await click(buttons("Write 2 listings")[0]);
    expect(onSubmit).toHaveBeenCalledWith({});
  });

  it("approves everything ready at once, and leaves a card with changes to send", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: { ...ANSWERED, ticket: "t-jacket" } },
                  onSubmit: vi.fn(), onAskGoogle: vi.fn(async () => ({})) });
    await openRows(host);
    await type(host.querySelectorAll("textarea")[1], "it's the J97");

    await click(buttons("Approve all")[0]);

    expect(host.textContent).toContain("1 of 2 approved");
    expect(host.textContent).toContain("1 with changes to submit");
    expect(buttons("Write 2 listings")[0].disabled).toBe(true);
  });

  it("takes an approval back when Google's answer changes under it", async () => {
    const rerender = await mount({ items: [BOWL, JACKET],
                                   google: { 0: ANSWERED, 1: { ...ANSWERED, ticket: "t-j" } },
                                   onSubmit: vi.fn() });
    await click(buttons("Approve all")[0]);
    expect(host.textContent).toContain("2 of 2 approved");

    // A photo removed, so the bowl was looked up again.
    await rerender({ google: { 0: { ...ANSWERED, ticket: "t-bowl-2" },
                               1: { ...ANSWERED, ticket: "t-j" } } });

    expect(host.textContent).toContain("1 of 2 approved");
  });
});

describe("a batch, folded", () => {
  const JACKET_ANSWER = {
    ...ANSWERED, ticket: "t-jacket", identified: "Carhartt Detroit Jacket J97",
    used_low: 60, used_high: 120, new_low: 150, new_high: 180,
    summary: "A Carhartt Detroit jacket in brown duck canvas.",
  };

  it("shows each item as its name, a line about it and one price", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: JACKET_ANSWER }, onSubmit: vi.fn() });

    expect(rows()).toHaveLength(2);
    expect(rows().map((r) => r.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    const [bowl, jacket] = rows().map((r) => r.textContent);
    expect(bowl).toContain("Pyrex Butterprint 403 Mixing Bowl");
    expect(bowl).toContain("made 1957-1968");
    expect(bowl).toContain("$54.99");
    // The top of the USED range — one number — not the new one above it.
    expect(jacket).toContain("Carhartt Detroit Jacket J97");
    expect(jacket).toContain("$119.99");
    expect(jacket).not.toContain("$179.99");
    expect(host.textContent).not.toMatch(/Used \$|New \$/);
    // Nothing else until a row is opened.
    expect(host.querySelectorAll("textarea")).toHaveLength(0);
    expect(host.textContent).not.toContain("Is this right?");
  });

  it("opens a row to its photos, Google's answer and the box", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: JACKET_ANSWER }, onSubmit: vi.fn() });

    await click(rows()[1]);

    expect(rows()[1].getAttribute("aria-expanded")).toBe("true");
    expect(rows()[0].getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll("textarea")).toHaveLength(1);
    expect(host.textContent).toContain("Is this right?");
    expect(host.querySelector('a[href="https://www.ebay.com/itm/1"]')).not.toBeNull();
    // The name and the price are on the row; the panel under it does not
    // say them twice.
    expect(host.textContent.match(/\$119\.99/g)).toHaveLength(1);

    await click(rows()[1]);
    expect(host.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("folds a row back up once it is approved, and says so on the row", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: ANSWERED, 1: JACKET_ANSWER }, onSubmit: vi.fn() });
    await click(rows()[0]);

    await click(exactly("Approve")[0]);

    expect(rows()[0].getAttribute("aria-expanded")).toBe("false");
    expect(rows()[0].textContent).toContain("Approved");
    expect(host.textContent).toContain("1 of 2 approved");
  });

  it("says on the folded row what is still to do", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: { ...ANSWERED, confidence: "low" },
                            1: { status: "pending", ticket: "t" } },
                  onSubmit: vi.fn(), onAskGoogle: vi.fn(async () => ({})) });

    expect(rows()[0].textContent).toContain("Check this");
    expect(rows()[1].textContent).toContain("Asking Google what this is");

    await click(rows()[0]);
    await type(host.querySelector("textarea"), "it's the 404");
    await click(rows()[0]);
    expect(rows()[0].textContent).toContain("Changes not sent");
  });

  it("marks a price Google only gave for the item new", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: { ...ANSWERED, used_low: null, used_high: null,
                                 new_low: 90, new_high: 110 },
                            1: JACKET_ANSWER },
                  onSubmit: vi.fn() });

    expect(rows()[0].textContent).toContain("$109.99");
    expect(rows()[0].textContent).toContain("if new");
    expect(rows()[1].textContent).not.toContain("if new");

    await click(rows()[0]);
    expect(host.textContent).toContain("If it's used, it will be priced from comparable eBay listings");
  });

  it("says when Google gave no price, instead of showing one", async () => {
    await mount({ items: [BOWL, JACKET],
                  google: { 0: { ...ANSWERED, used_low: null, used_high: null },
                            1: JACKET_ANSWER },
                  onSubmit: vi.fn() });

    expect(rows()[0].textContent).toContain("No price");
    expect(rows()[0].textContent).not.toContain("$");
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
