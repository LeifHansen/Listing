/* What the AI drafted is marked as the AI's suggestion until the seller has
 * looked at it (NL-21).
 *
 * Only the item specifics used to say which values were read and which were
 * guessed. On a draft the AI made, the title, condition, category and price
 * opened looking exactly like values the seller had typed -- a guess
 * presented as a fact. Each core card now says the value is a suggestion,
 * in amber where the draft's own confidence is low, until the seller edits
 * it or taps "Looks right"; and a seller who did either is not asked again
 * on this device. Nothing here invents a confidence: the mark comes from the
 * `ai_confidence` the server wrote onto the listing it drafted. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ToastProvider } from "@/components/ui/Toaster";
import { CategoryCard, ConditionCard, PricingCard, TitleCard } from "./cards";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;
let n = 0;
// The marks are remembered per listing for the life of the page, so every
// test drafts a listing of its own.
const nextId = () => `ai-test-${++n}`;

function stub(over = {}, w = {}) {
  return {
    fixLevel: () => undefined,
    fixTarget: null,
    blockers: [],
    form: {
      id: nextId(), title: "Levi's 501 Jeans 32x30", price: "24.99", quantity: 1,
      condition: "USED_EXCELLENT", listing_format: "FIXED_PRICE", currency: "USD",
      auction_start_price: "", condition_description: "", purchase_price: "",
      category_id: "11483", category_suggestion: "Clothing > Men > Jeans",
      item_specifics: [], ai_confidence: "medium", ...over,
    },
    completion: {},
    categoryMeta: { aspects: [], conditions: [], conditionsChecked: true },
    isLive: false, isSold: false, publishResult: null, priceData: null,
    set: () => {}, checkMarketPrice: () => {}, suggestCategories: () => {},
    chooseCategory: () => {},
    ...w,
  };
}

function render(el) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(<ToastProvider>{el}</ToastProvider>); });
}

beforeEach(() => localStorage.clear());
afterEach(() => { act(() => root.unmount()); host.remove(); });

/** Types into a React-controlled input the way a keyboard does. */
function type(input, value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const mark = (field) => host.querySelector(`[data-ai-suggested="${field}"]`);

describe("an AI-drafted listing", () => {
  it("marks its title as a suggestion, and the title field is described by the mark", () => {
    render(<TitleCard w={stub()} />);
    expect(mark("title").textContent).toContain("Suggested by AI");
    const input = host.querySelector("input");
    const ids = input.getAttribute("aria-describedby").split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent).join(" "))
      .toContain("Suggested by AI");
  });

  it("says the AI was unsure, in amber, where the draft's confidence is low", () => {
    render(<TitleCard w={stub({ ai_confidence: "low" })} />);
    expect(mark("title").getAttribute("data-ai-level")).toBe("unsure");
    expect(mark("title").textContent).toContain("wasn't sure");
  });

  it("marks the condition, the category and the price as suggestions too", () => {
    const w = stub();
    render(<>
      <ConditionCard w={w} />
      <CategoryCard w={w} />
      <PricingCard w={w} />
    </>);
    expect(mark("condition")).not.toBeNull();
    expect(mark("category")).not.toBeNull();
    expect(mark("price")).not.toBeNull();
  });

  it("drops the mark once the seller edits the field, and remembers that", () => {
    const w = stub();
    render(<TitleCard w={w} />);
    type(host.querySelector("input"), "Levi's 501 Jeans 32x30 Dark Wash");
    expect(mark("title")).toBeNull();
    act(() => root.unmount());
    host.remove();
    render(<TitleCard w={w} />);
    expect(mark("title")).toBeNull();
  });

  it("drops the mark when the seller says it looks right, says so, and keeps focus there", () => {
    const w = stub();
    render(<TitleCard w={w} />);
    const keep = [...mark("title").querySelectorAll("button")]
      .find((b) => b.textContent.includes("Looks right"));
    expect(keep.getAttribute("aria-label")).toMatch(/^Looks right/);
    act(() => keep.click());
    expect(mark("title")).toBeNull();
    const status = host.querySelector('[data-ai-checked="title"]');
    expect(status.textContent).toContain("You checked the title");
    expect(document.activeElement).toBe(status);
  });

  it("keeps a check to the listing it was made on", () => {
    const first = stub();
    render(<TitleCard w={first} />);
    act(() => [...mark("title").querySelectorAll("button")][0].click());
    act(() => root.unmount());
    host.remove();
    render(<TitleCard w={stub()} />);
    expect(mark("title")).not.toBeNull();
  });
});

describe("whose listing a check belongs to", () => {
  it("is the editor's session, which is the saved record's id", () => {
    // In the editor the record id is the session id and the listing body
    // carries none: keyed by the body's id, every draft shared one key and
    // checking one draft's title cleared the mark on all of them.
    const a = stub({ id: undefined }, { sessionId: nextId() });
    render(<TitleCard w={a} />);
    act(() => [...mark("title").querySelectorAll("button")][0].click());
    act(() => root.unmount());
    host.remove();
    render(<TitleCard w={stub({ id: undefined }, { sessionId: nextId() })} />);
    expect(mark("title")).not.toBeNull();
    act(() => root.unmount());
    host.remove();
    render(<TitleCard w={{ ...a }} />);
    expect(mark("title")).toBeNull();
  });

  it("stays on this screen when the listing has no id at all", () => {
    const sets = [];
    const loose = stub({ id: undefined }, { set: (f, v) => sets.push([f, v]) });
    render(<TitleCard w={loose} />);
    type(host.querySelector("input"), "Levi's 501 Jeans 32x30 W");
    expect(mark("title")).toBeNull();
    act(() => root.unmount());
    host.remove();
    render(<TitleCard w={stub({ id: undefined })} />);
    expect(mark("title")).not.toBeNull();
  });
});

describe("no mark", () => {
  it("on a listing the AI did not draft", () => {
    render(<TitleCard w={stub({ ai_confidence: "" })} />);
    expect(mark("title")).toBeNull();
  });

  it("on a listing the seller has already published", () => {
    render(<TitleCard w={stub({}, { isLive: true })} />);
    expect(mark("title")).toBeNull();
  });

  it("on a field that is empty: there is nothing suggested to check", () => {
    render(<TitleCard w={stub({ title: "" })} />);
    expect(mark("title")).toBeNull();
  });
});
