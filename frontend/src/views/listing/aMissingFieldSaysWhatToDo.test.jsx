/* A field that is keeping the listing off eBay says so in words, under it,
 * and the words are tied to the field (ED-07, ED-14).
 *
 * The only marker used to be a ring round the control: amber at 2.5:1 on
 * the card, red at 4:1, and nothing a screen reader could hear or a seller
 * could act on. Required fields now say "Required"; a required field that is
 * empty says what to do, in amber and without being announced (a seller
 * opening a half-made draft should not hear every gap read out); the field
 * the seller was just sent to says it in red and is announced. The price
 * card's consequences are in view too: what Best Offer will do at this
 * price, and whether the comps are what things sold for or what sellers are
 * asking. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/ui/Toaster";

let prefs = null;
vi.mock("@/lib/prefs", () => ({ usePrefs: () => prefs }));

const { CategoryCard, PricingCard, TitleCard } = await import("./cards");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;

function stub(over = {}, w = {}) {
  const blockers = w.blockers || [];
  const fixTarget = w.fixTarget ?? null;
  return {
    fixLevel: (t) => (fixTarget && t === fixTarget ? "true"
      : blockers.some((b) => b.target === t) ? "warn" : undefined),
    fixTarget,
    blockers,
    form: {
      id: "", title: "", price: "", quantity: 1, condition: "", listing_format: "FIXED_PRICE",
      currency: "USD", auction_start_price: "", condition_description: "",
      purchase_price: "", category_id: "", category_suggestion: "", item_specifics: [],
      ...over,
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
afterEach(() => { act(() => root.unmount()); host.remove(); prefs = null; });

const described = (el) => (el.getAttribute("aria-describedby") || "").split(" ")
  .map((id) => document.getElementById(id)?.textContent || "").join(" | ");

const TITLE = { key: "title", target: "title", label: "Title", why: "Every listing needs a title." };
const PRICE = { key: "price", target: "price", label: "Price", why: "Set what you're asking for it." };

describe("a required field", () => {
  it("says Required beside its label, and the control says so to a screen reader", () => {
    render(<TitleCard w={stub({ title: "A jacket" })} />);
    const input = host.querySelector("input");
    expect(input.closest("label").textContent).toContain("Required");
    expect(input.getAttribute("aria-required")).toBe("true");
    // "Required" is seen, not read into the name: aria-required says it.
    const name = document.getElementById(input.getAttribute("aria-labelledby"));
    expect(name.textContent.replace(/·\s*Required/, "").trim()).toBe("Title");
  });

  it("when empty, says what to do in words under it, in amber, without an announcement", () => {
    render(<TitleCard w={stub({}, { blockers: [TITLE] })} />);
    const words = host.querySelector('[data-field-problem="missing"]');
    expect(words.textContent).toBe("Write a title. Every listing needs one.");
    expect(words.getAttribute("role")).toBeNull();
    expect(words.querySelector("svg")).not.toBeNull();
    expect(described(host.querySelector("input"))).toContain("Write a title.");
  });

  it("is red, invalid and announced once the seller is sent to it", () => {
    render(<TitleCard w={stub({}, { blockers: [TITLE], fixTarget: "title" })} />);
    const words = host.querySelector('[data-field-problem="refused"]');
    expect(words.getAttribute("role")).toBe("alert");
    expect(host.querySelector("input").getAttribute("aria-invalid")).toBe("true");
  });

  it("says how far over eBay's limit a long title is, and what to do", () => {
    const long = "x".repeat(83);
    render(<TitleCard w={stub({ title: long }, {
      blockers: [{ ...TITLE, why: "3 characters over eBay's 80-character limit." }],
    })} />);
    expect(host.querySelector("[data-field-problem]").textContent)
      .toBe("Shorten it by 3 characters: eBay refuses a title over 80.");
  });

  it("keeps the character count out of the field's name, and in its description", () => {
    render(<TitleCard w={stub({ title: "A jacket" })} />);
    const input = host.querySelector("input");
    const name = document.getElementById(input.getAttribute("aria-labelledby")).textContent;
    expect(name).not.toMatch(/\d/);
    expect(described(input)).toContain("8 of 80 characters");
  });

  it("the price says what to enter, and a quantity problem leaves the price unringed", () => {
    render(<PricingCard w={stub({}, { blockers: [PRICE] })} />);
    expect(host.querySelector("[data-field-problem]").textContent).toBe("Enter the price you're asking.");
    act(() => root.unmount());
    host.remove();
    render(<PricingCard w={stub({ price: "20", quantity: 0 }, {
      blockers: [{ key: "quantity", target: "price", label: "Quantity", why: "Quantity must be at least 1." }],
    })} />);
    const price = [...host.querySelectorAll("label")]
      .find((l) => l.textContent.startsWith("Price")).querySelector("input");
    expect(price.hasAttribute("data-fix")).toBe(false);
    expect(host.textContent).toContain("Quantity must be at least 1. It's under More options.");
  });

  it("an empty category line says so with an icon, not only an amber ring", () => {
    render(<CategoryCard w={stub({}, { blockers: [{ key: "category", target: "category" }] })} />);
    const line = host.querySelector("button[data-category-line]");
    expect(line.textContent).toContain("No category yet");
    expect(line.querySelector("svg")).not.toBeNull();
  });
});

describe("the price card's consequences are in view", () => {
  it("says what Best Offer will do at this price when the account turns it on", () => {
    prefs = { allow_offers: true, best_offer_auto_accept_pct: 90, best_offer_auto_decline_pct: 70 };
    render(<PricingCard w={stub({ price: "50" })} />);
    expect(host.textContent).toContain("Best Offer is on (Account settings)");
    expect(host.textContent).toContain("$45.00 and up is accepted for you");
    expect(host.textContent).toContain("under $35.00 is declined for you");
  });

  it("says nothing about offers on an auction, which takes none", () => {
    prefs = { allow_offers: true };
    render(<PricingCard w={stub({ listing_format: "AUCTION", auction_start_price: "5" })} />);
    expect(host.textContent).not.toContain("Best Offer");
  });

  it("says the 10-day auction fee in view, not behind a tip", () => {
    render(<PricingCard w={stub({ listing_format: "AUCTION", auction_duration: "DAYS_10" })} />);
    expect(host.textContent).toContain("eBay charges an extra fee for a 10-day auction.");
  });

  it("labels each source of comps as sold prices or asking prices", () => {
    const sources = [
      { label: "What this exact product sold for", sold_data: true, estimate: 30, low: 25, high: 35, count: 4, sample: [] },
      { label: "Live listings on eBay", sold_data: false, estimate: 40, low: 30, high: 50, count: 9, sample: [] },
    ];
    render(<PricingCard w={stub({ price: "30" }, {
      priceData: { checked: true, suggestion: { price: 29.99, sold_data: true }, sources },
    })} />);
    expect(host.textContent).toContain("Sold prices");
    expect(host.textContent).toContain("Asking prices");
    expect(host.textContent).toContain("Median of 4 sold");
    expect(host.textContent).toContain("Median of 9 listed");
  });

  it("puts each comparable listing's link to eBay beside its row, not inside it", () => {
    const sources = [{ label: "Live listings on eBay", sold_data: false, estimate: 40, low: 30,
      high: 50, count: 9, sample: [{ title: "Same jacket", price: 41, url: "https://www.ebay.com/itm/1" }] }];
    render(<PricingCard w={stub({ price: "30" }, {
      priceData: { checked: true, suggestion: { price: 39.99 }, sources },
    })} />);
    const link = host.querySelector('a[href="https://www.ebay.com/itm/1"]');
    expect(link.closest("button")).toBeNull();
    expect(link.getAttribute("aria-label")).toContain("Same jacket");
  });
});
