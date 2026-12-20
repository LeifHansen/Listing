/* A listing card on a phone: one ⋯ instead of a row of round buttons, and
 * the words a phone could never hover for.
 *
 * The card carried up to seven 32px icon buttons (Rotate, Split, Duplicate,
 * Skip, Start over, End or Delete), named only by icon and tooltip, with End
 * and Delete 6px from Duplicate and one stray tap from the grid (audit
 * MG-04). Below the desktop shell they are one labelled menu now. What is
 * pinned here is the menu's contract: it offers exactly what the card was
 * given, the card's next step first, the actions that take a listing away
 * last and in red after a rule, and each entry calls the very handler the
 * round button calls, so a phone's End still goes through the confirm.
 *
 * Also pinned: what only a tooltip used to say (MG-14) is on the card in
 * words. jsdom applies no CSS, so the desktop's round buttons, hidden on a
 * phone, are still in the document here, which is what keeps every older
 * test's selectors valid; which of the two a screen shows is the phone
 * walk's to check (scripts/phone/manage.mjs). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ListingCard } from "./ListingCard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const live = (extra = {}) => ({
  id: "l1", status: "published", updated_at: "2026-09-01T00:00:00Z",
  listing: { title: "Brass desk lamp", price: 40, currency: "USD", images: ["l1.jpg"],
    ebay_listing_id: "1100l1", ...extra },
});

const draft = (extra = {}) => ({
  id: "d1", status: "draft", updated_at: "2026-09-01T00:00:00Z",
  listing: { title: "Wool scarf", price: 18, currency: "USD",
    images: ["a.jpg", "b.jpg"], ...extra },
});

let host;
let root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(props) {
  act(() => root.render(<ListingCard onOpen={() => {}} {...props} />));
}

const trigger = (title) => host.querySelector(`button[aria-label="More actions: ${title}"]`);
const menuRows = () => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')];
const rowLabels = () => menuRows().map((b) => b.textContent.trim());

async function openMenu(title) {
  await act(async () => { trigger(title).click(); });
}

async function choose(label) {
  const row = menuRows().find((b) => b.textContent.trim() === label);
  expect(row, `no "${label}" in the menu`).toBeTruthy();
  await act(async () => { row.click(); });
}

describe("the card's menu", () => {
  it("offers a live listing's next step first and End last, after a rule, in red", async () => {
    const item = live();
    render({ item, onEnd: vi.fn(), onDuplicate: vi.fn(), onRelist: vi.fn() });

    await openMenu("Brass desk lamp");

    expect(rowLabels()).toEqual([
      "Edit live", "Duplicate as a new draft", "End and relist…", "End listing on eBay…",
    ]);
    const [, , relist, end] = menuRows();
    expect(relist.closest("li").className).toContain("border-t");
    expect(end.className).toContain("text-error-ink");
    expect(relist.className).toContain("text-error-ink");
  });

  it("calls the same handler as the round button, so End still asks first", async () => {
    const item = live();
    const onEnd = vi.fn();
    render({ item, onEnd });

    await openMenu("Brass desk lamp");
    await choose("End listing on eBay…");

    expect(onEnd).toHaveBeenCalledWith(item);
    expect(menuRows()).toHaveLength(0);
  });

  it("lists a draft's working actions by name, and Delete on its own at the end", async () => {
    const item = draft();
    render({
      item, onDelete: vi.fn(), onRotate: vi.fn(() => Promise.resolve(1)), onSplit: vi.fn(),
      onDuplicate: vi.fn(), onSkip: vi.fn(), onStartOver: vi.fn(),
    });

    await openMenu("Wool scarf");

    expect(rowLabels()).toEqual([
      "Edit draft", "Rotate photo 90°", "Split into two listings…", "Duplicate as a new draft",
      "Skip this draft", "Start over with the AI", "Delete listing…",
    ]);
    expect(menuRows().at(-1).closest("li").className).toContain("border-t");
  });

  it("hands each entry to the handler the card was given", async () => {
    const item = draft();
    const onDuplicate = vi.fn();
    const onSkip = vi.fn();
    const onOpen = vi.fn();
    render({ item, onOpen, onDuplicate, onSkip, onDelete: vi.fn() });

    await openMenu("Wool scarf");
    await choose("Duplicate as a new draft");
    await openMenu("Wool scarf");
    await choose("Skip this draft");
    await openMenu("Wool scarf");
    await choose("Edit draft");

    expect(onDuplicate).toHaveBeenCalledWith("d1");
    expect(onSkip).toHaveBeenCalledWith(item);
    expect(onOpen).toHaveBeenCalledWith("d1");
  });

  it("carries Quick edit on a list row, where there is no strip to tap", async () => {
    const onQuickEdit = vi.fn();
    render({ item: live(), layout: "list", onQuickEdit, onEnd: vi.fn() });

    await openMenu("Brass desk lamp");
    await choose("Quick edit");

    expect(onQuickEdit).toHaveBeenCalledWith("l1");
  });

  it("leaves Quick edit to the tile's own strip", async () => {
    render({ item: live(), onQuickEdit: vi.fn(), onEnd: vi.fn() });

    await openMenu("Brass desk lamp");

    expect(rowLabels()).not.toContain("Quick edit");
  });

  it("is not there when opening the listing is all a card can do", () => {
    render({ item: live() });

    expect(host.querySelector('[aria-haspopup="menu"]')).toBeNull();
  });

  it("holds no rows until it is opened, beside the desktop's round buttons", () => {
    render({ item: live(), onEnd: vi.fn(), onDuplicate: vi.fn() });

    expect(menuRows()).toHaveLength(0);
    expect(host.querySelector('button[aria-label="End listing on eBay"]')).toBeTruthy();
    expect(host.querySelector('button[aria-label="Duplicate this listing"]')).toBeTruthy();
  });
});

describe("what a phone cannot hover for", () => {
  it("says why another marketplace turned the listing down", () => {
    render({
      item: live({ marketplaces: { etsy: { error: "Add a shipping profile first" } } }),
      showEbayChip: true,
    });

    expect(host.textContent).toContain("Etsy: Add a shipping profile first");
  });

  it("says where an offer is answered and how long is left, in one short line", () => {
    const soon = new Date(Date.now() + 3 * 3600 * 1000 + 60 * 1000).toISOString();
    render({
      item: live(),
      metrics: { offers: 1, top_offer: 45, offer_currency: "USD", offer_expires_at: soon },
    });

    expect(host.textContent).toContain("Answer it in eBay within 3h");
  });

  it("says which of several offers runs out first", () => {
    const soon = new Date(Date.now() + 3 * 3600 * 1000 + 60 * 1000).toISOString();
    render({
      item: live(),
      metrics: { offers: 3, top_offer: 45, offer_currency: "USD", offer_expires_at: soon },
    });

    expect(host.textContent).toContain("Answer them in eBay — the first expires in 3h");
  });

  it("falls back to eBay's own rule when the deadline is not known", () => {
    render({ item: live(), metrics: { offers: 1, top_offer: 45, offer_currency: "USD" } });

    expect(host.textContent).toContain("Answer it in eBay — offers lapse after 48 hours");
  });

  it("names an old listing for what it is rather than calling it stale", () => {
    render({ item: live(), stale: true });

    expect(host.textContent).toContain("Live 60+ days");
    expect(host.textContent).not.toMatch(/\bstale\b/);
  });

  it("gives a screen reader the words behind the eye and the heart", () => {
    render({ item: live(), metrics: { views: 23, watchers: 1 } });

    expect(host.textContent).toContain("23 views in the last 90 days");
    expect(host.textContent).toContain("1 watcher");
  });
});
