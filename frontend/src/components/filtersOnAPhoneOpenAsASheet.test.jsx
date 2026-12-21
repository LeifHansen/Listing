/* On a phone the filters are a sheet, the order is named, and the saved
 * views can be reached.
 *
 * What a phone used to get (audit MG-13): the filter panel opened inline,
 * 1,400-1,700px of form pushed in above the grid, with "Clear all" at the
 * bottom of it and nothing saying how many listings were left until the
 * seller scrolled back up; Sort was an arrow icon, the order on screen named
 * only in its accessible name; and the saved views sat at the end of a tabs
 * row that scrolled sideways, past the edge of the screen.
 *
 * What is pinned here: below the small-screen width the Filters button opens
 * a sheet; the sheet's pinned footer says how many listings the filters
 * leave and clears them; the button carries the number of filters on; the
 * Sort button shows the order's name; the saved views are a menu in the
 * filter row that names the view on screen and applies another. Wide
 * screens keep the inline panel and the view tabs -- the rest of the suite
 * pins those, in jsdom, where there is no matchMedia and so no phone.
 *
 * Sizes, the sheet's footer staying in view while the groups scroll, and the
 * sheet covering the screen are the browser's to see:
 * scripts/phone/manage-tools.mjs. */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { live, mountManage } from "@/test/manageHarness";

// A phone held upright: both of useScreen's questions answer yes.
function phone() {
  vi.stubGlobal("matchMedia", vi.fn((query) => ({
    matches: query.includes("39.99rem") || query.includes("47.99rem"),
    media: query,
    addEventListener() {}, removeEventListener() {},
  })));
}

const STORE = [
  live("a", "Nike tee", { brand: "Nike" }),
  live("b", "Adidas track top", { brand: "Adidas" }),
];

const dialog = () => document.body.querySelector('[role="dialog"]');
const inDialog = (label) => [...(dialog()?.querySelectorAll("button") || [])]
  .find((b) => b.textContent.trim() === label);
const filtersButton = (m) => [...m.host.querySelectorAll("button")]
  .find((b) => b.textContent.trim().startsWith("Filters"));

async function type(input, value) {
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

let m;
beforeEach(() => { localStorage.clear(); phone(); });
afterEach(async () => { await m?.unmount(); m = null; });

describe("the filters on a phone", () => {
  it("open as a sheet instead of a panel pushed in above the grid", async () => {
    m = await mountManage(STORE);
    const button = filtersButton(m);
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");

    await m.click(button);
    expect(dialog()).toBeTruthy();
    expect(dialog().querySelector("h2").textContent).toBe("Filters");
    // The groups are in the sheet, not in the page under it.
    expect([...dialog().querySelectorAll("input")].some((i) => i.placeholder === "Nike")).toBe(true);
    expect([...m.host.querySelectorAll("input")].some((i) => i.placeholder === "Nike")).toBe(false);
    // Each group of choices is named as a group.
    const groups = [...dialog().querySelectorAll('[role="group"]')]
      .map((g) => document.getElementById(g.getAttribute("aria-labelledby"))?.textContent);
    expect(groups).toEqual(expect.arrayContaining(["Format", "Condition", "Buyer interest", "Photos", "Listed"]));
  });

  it("say at the bottom how many listings they leave, and close onto them", async () => {
    m = await mountManage(STORE);
    await m.click(filtersButton(m));
    expect(inDialog("Show 2 listings")).toBeTruthy();

    const brand = [...dialog().querySelectorAll("input")].find((i) => i.placeholder === "Nike");
    await type(brand, "nike");
    expect(inDialog("Show 1 listing")).toBeTruthy();
    // The trigger carries how many filters are on.
    expect(filtersButton(m).textContent.replace(/\s+/g, "")).toBe("Filters1");

    await m.click(inDialog("Show 1 listing"));
    await m.settle(250);
    expect(dialog()).toBeFalsy();
    expect(m.host.textContent).toContain("Nike tee");
    expect(m.host.textContent).not.toContain("Adidas track top");
  });

  it("clear from the same pinned row, and say when there is nothing to clear", async () => {
    m = await mountManage(STORE);
    await m.click(filtersButton(m));
    expect(inDialog("No filters on").disabled).toBe(true);

    await m.click(inDialog("No photos"));
    expect(inDialog("Clear all (1)")).toBeTruthy();
    expect(inDialog("Show 0 listings")).toBeTruthy();

    await m.click(inDialog("Clear all (1)"));
    expect(inDialog("No filters on").disabled).toBe(true);
    expect(inDialog("Show 2 listings")).toBeTruthy();
  });

  it("explain the watchers choice in words, not in a tooltip", async () => {
    m = await mountManage(STORE);
    await m.click(filtersButton(m));
    const watchers = inDialog("Has watchers");
    expect(watchers.getAttribute("title")).toBeNull();
    expect(dialog().textContent).toContain("listings eBay says somebody is watching");
  });
});

describe("the order on a phone", () => {
  it("is named on the Sort button, not only in its accessible name", async () => {
    m = await mountManage(STORE);
    const sort = m.host.querySelector('button[aria-label^="Sort:"]');
    expect(sort.getAttribute("aria-label")).toBe("Sort: Recommended");
    expect(sort.querySelector("[data-sort-name]").textContent).toContain("Recommended");
  });
});

describe("saved views on a phone", () => {
  const VIEWS = [
    { id: "v1", name: "Nike stock", tab: "active", filters: { brand: "Nike" } },
    { id: "v2", name: "Old stuff", tab: "active", filters: { within: "90" } },
  ];

  it("are a menu in the filter row, not tabs past the edge of the screen", async () => {
    m = await mountManage(STORE, {}, { base: { "/api/listing-views": { views: VIEWS } } });
    // No pills in the tabs row on a phone...
    expect([...m.host.querySelectorAll("button")]
      .some((b) => b.getAttribute("title") === "Show “Nike stock”")).toBe(false);
    // ...one button that says what it holds.
    const views = m.host.querySelector('button[aria-label="Views: 2 saved"]');
    expect(views).toBeTruthy();
    expect(views.textContent.trim()).toBe("Views");

    await m.click(views);
    const items = [...document.body.querySelectorAll('[role="menuitemradio"]')]
      .map((b) => b.textContent.trim());
    expect(items).toEqual(["Nike stock", "Old stuff"]);

    await m.click([...document.body.querySelectorAll('[role="menuitemradio"]')][0]);
    const named = m.host.querySelector('button[aria-label="View: Nike stock"]');
    expect(named).toBeTruthy();
    expect(named.textContent.trim()).toBe("Nike stock");
    expect(m.host.textContent).not.toContain("Adidas track top");
  });

  it("offer to delete only the view on screen, and ask first", async () => {
    m = await mountManage(STORE, {}, { base: { "/api/listing-views": { views: VIEWS } } });
    await m.click(m.host.querySelector('button[aria-label="Views: 2 saved"]'));
    expect(m.menuItem("Delete")).toBeFalsy();
    await m.click([...document.body.querySelectorAll('[role="menuitemradio"]')][1]);

    await m.click(m.host.querySelector('button[aria-label="View: Old stuff"]'));
    const del = m.menuItem("Delete “Old stuff”");
    expect(del).toBeTruthy();
    await m.click(del);
    await m.settle(20);
    expect(dialog().textContent).toContain("Delete “Old stuff”?");
  });
});
