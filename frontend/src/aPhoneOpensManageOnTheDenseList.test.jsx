/* A phone opens Manage on the dense list, and keeps its chrome in one ⋯.
 *
 * On a phone-narrow screen the grid is one card per screen: a live tile was
 * 358x440 at 390, under 300-350px of page header, Listings / Sales, tabs and
 * filters (audit MG-12). The repaired list row (MG-05) fits five or six. So
 * until the seller has picked a layout, a narrow screen opens on the list;
 * once they pick, their pick is what shows at any width, grid included. The
 * store's own default stays "grid", which is what a desktop gets.
 *
 * The page header's whole-store actions (Sync with eBay, Export CSV) and the
 * layout choice moved on a phone into one ⋯ at the end of the Listings /
 * Sales row. Those are pinned here as menu entries that do what the buttons
 * did; that the header and the toggle are hidden on a phone is CSS, and is
 * the phone walk's to see (scripts/phone/manage.mjs). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { live, mountManage } from "@/test/manageHarness";

// The browser's answer to the narrow-screen query.
function screen({ narrow }) {
  vi.stubGlobal("matchMedia", vi.fn((query) => ({
    matches: narrow && query === "(max-width: 639px)",
    media: query,
    addEventListener() {}, removeEventListener() {},
    addListener() {}, removeListener() {},
  })));
}

const STORE = [live("a", "Wool jacket"), live("b", "Silk scarf")];

// A list row's card lays its photo beside the text; a tile stacks them.
const layoutShown = (m) => (m.host.querySelector("[data-listing-open]").className
  .includes("flex-row") ? "list" : "grid");

const menu = () => document.querySelector('button[aria-label="Sync, export and layout"]');
const row = (label) => [...document.querySelectorAll('[role="menu"] button')]
  .find((b) => b.textContent.trim() === label);

let m;

beforeEach(() => { localStorage.clear(); });
afterEach(async () => { await m?.unmount(); m = null; });

async function open({ narrow, stored } = {}) {
  if (stored) localStorage.setItem("thryft-listings-layout", stored);
  screen({ narrow });
  m = await mountManage(STORE, {
    "/api/ebay/sync-listings": () => ({ found: 2, imported: 0, updated: 0 }),
  }, { whole: true });
  return m;
}

describe("the layout a phone opens on", () => {
  it("is the dense list when the screen is narrow and the seller never picked", async () => {
    await open({ narrow: true });

    expect(layoutShown(m)).toBe("list");
  });

  it("is the grid on a wide screen, as it always was", async () => {
    await open({ narrow: false });

    expect(layoutShown(m)).toBe("grid");
  });

  it("is whatever the seller picked, grid included, however narrow the screen", async () => {
    await open({ narrow: true, stored: "grid" });

    expect(layoutShown(m)).toBe("grid");
  });
});

describe("the ⋯ on the Listings / Sales row", () => {
  it("switches the layout and remembers the pick", async () => {
    await open({ narrow: true });

    await m.click(menu());
    expect(row("Show as a list").getAttribute("aria-checked")).toBe("true");
    await m.click(row("Show as a grid"));

    expect(layoutShown(m)).toBe("grid");
    expect(localStorage.getItem("thryft-listings-layout")).toBe("grid");
  });

  it("syncs with eBay, as the header's button does on a desktop", async () => {
    await open({ narrow: true });

    await m.click(menu());
    await m.click(row("Sync with eBay"));
    await m.settle(20);

    expect(m.state.asked["/api/ebay/sync-listings"]).toBeTruthy();
    expect(m.text()).toContain("Everything's already in sync with eBay.");
  });

  it("offers the layout only on the Listings half", async () => {
    await open({ narrow: true });
    const sales = [...document.querySelectorAll('[aria-label="Manage"] button')]
      .find((b) => b.textContent.startsWith("Sales"));
    await m.click(sales);

    await m.click(menu());

    expect(row("Show as a grid")).toBeUndefined();
    expect(row("Sync with eBay")).toBeTruthy();
  });
});
