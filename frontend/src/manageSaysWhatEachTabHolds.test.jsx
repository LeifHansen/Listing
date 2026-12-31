/* Manage says what each tab holds, and why one is empty, to a finger too.
 *
 * What a tab holds, and how the profit line is worked out, were `title`
 * tooltips, which a phone cannot hover for (audit MG-14). Each tab pill is
 * now described by its sentence for a screen reader everywhere, the profit's
 * working is behind an ⓘ that a finger can press, and the empty states draw
 * from the mobile state kit: an empty shelf for a tab with nothing on it,
 * an empty search for a question that found nothing, with the way back. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { live, mountManage } from "@/test/manageHarness";
import { TABS } from "@/views/ListingsView";

const pill = (label) => [...document.querySelectorAll("button[aria-pressed]")]
  .find((b) => b.textContent.startsWith(label));
const describedAs = (el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent;
const art = () => document.querySelector("main img, img[src^='/brand/mobile/']")?.getAttribute("src");
// Inactive's sentence as a visible line, not as the pills' hidden description.
const inactiveSays = TABS.find((t) => t.id === "inactive").sub;
const lineUnderTheTabs = () => [...document.querySelectorAll("p")]
  .find((p) => p.textContent === inactiveSays);

let m;
beforeEach(() => { localStorage.clear(); });
afterEach(async () => { await m?.unmount(); m = null; });

describe("the tabs", () => {
  it("are each described by what they hold", async () => {
    m = await mountManage([live("a", "Wool jacket")]);

    for (const t of TABS.filter((x) => x.id !== "finds")) {
      expect(describedAs(pill(t.label))).toBe(t.sub);
    }
  });
});

describe("an empty tab", () => {
  it("draws the empty shelf when the seller has nothing there", async () => {
    m = await mountManage([]);

    expect(m.text()).toContain("Nothing live yet");
    expect(art()).toBe("/brand/mobile/empty-inventory.webp");
  });

  it("draws the empty search, with the way back, when the filters found nothing", async () => {
    m = await mountManage([live("a", "Wool jacket", { brand: "Nike" })]);

    await act(async () => { m.app().setListingFilters({ brand: "reebok" }); });

    expect(m.text()).toContain("No matches");
    expect(art()).toBe("/brand/mobile/empty-search.webp");
    expect(m.button("Clear filters")).toBeTruthy();
  });

  it("says once, in its own words, that an empty Inactive tab clears itself out", async () => {
    m = await mountManage([live("a", "Wool jacket")]);
    await m.click(pill("Inactive"));

    expect(m.text()).toContain("Ended listings clear after a month.");
    // The line under the tabs says the same at more length; over the empty
    // state it was said twice, and on a small phone the pair pushed the
    // empty state's sentence under the tab bar.
    expect(lineUnderTheTabs()).toBeUndefined();
  });

  it("keeps the line under the tabs while Inactive holds something", async () => {
    const ended = { ...live("e", "Old lamp"), status: "ended" };
    m = await mountManage([live("a", "Wool jacket"), ended]);
    await m.click(pill("Inactive"));

    expect(lineUnderTheTabs()).toBeTruthy();
  });

  it("draws the empty search when the search box found nothing", async () => {
    m = await mountManage([live("a", "Wool jacket")], {}, { search: "zeppelin" });

    expect(m.text()).toContain('Nothing matches "zeppelin" here.');
    expect(art()).toBe("/brand/mobile/empty-search.webp");
  });
});

describe("the profit line", () => {
  it("explains its sum behind an ⓘ a finger can press", async () => {
    const sold = {
      ...live("s", "Leather boots", { price: 50, purchase_price: 20, sold_price: 45 }),
      status: "sold",
    };
    m = await mountManage([sold]);
    await m.click(pill("Inactive"));

    const tip = document.querySelector('button[aria-label="About profit"]');
    expect(tip).toBeTruthy();
    expect(describedAs(tip)).toContain("minus what you paid");
  });
});
