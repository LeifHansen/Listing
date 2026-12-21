/* On a phone the selection bar is one row, and what it opens is a sheet.
 *
 * What a phone used to get (audit MG-16, MG-14, MG-10): a two-row bar of
 * 36px buttons pinned over the cards, 170px tall at rest; "Lower prices…"
 * opened its amount under the bar and focused the box, so the bar grew to
 * 40-80% of the screen and the keyboard came up over the rest; a disabled
 * action said why only in a tooltip a finger cannot raise.
 *
 * What is pinned here: below the small-screen width the bar holds the count,
 * the first two actions (by short names, their full names kept as the
 * buttons' names) and More; More opens a sheet listing every other action
 * with what it does or why it cannot run, written on its row, and the way
 * to clear the ticks; an action's panel opens in its own sheet where nothing
 * takes focus by itself, and the minus and plus change the amount without a
 * keyboard; a reason the row's actions cannot run is a line on the bar. The
 * wide bar keeps its two rows -- theBulkBarKeepsTheRareActionsUnderMore and
 * the per-action tests pin it, in jsdom, where there is no matchMedia and
 * so no phone.
 *
 * The bar's height on a real screen and the sheets' layout are the
 * browser's to see: scripts/phone/manage-tools.mjs. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { job, live, mountManage } from "@/test/manageHarness";

// A phone held upright: both of useScreen's questions answer yes.
function phone() {
  vi.stubGlobal("matchMedia", vi.fn((query) => ({
    matches: query.includes("39.99rem") || query.includes("47.99rem"),
    media: query,
    addEventListener() {}, removeEventListener() {},
  })));
}

const bar = () => document.body.querySelector("[data-bulk-bar]");
const dialog = () => document.body.querySelector('[role="dialog"]');
const named = (root, name) => [...(root?.querySelectorAll("button") || [])]
  .find((b) => (b.getAttribute("aria-label") || b.textContent.trim()) === name);
const rowOf = (label) => [...(dialog()?.querySelectorAll("button") || [])]
  .find((b) => b.querySelector("span span")?.textContent === label);
const describedBy = (el) => (el.getAttribute("aria-describedby") || "").split(" ")
  .map((id) => document.getElementById(id)?.textContent).join(" ");

let m;
beforeEach(() => { localStorage.clear(); phone(); });
afterEach(async () => { await m?.unmount(); m = null; });

describe("the selection bar on a phone", () => {
  it("is one row: the count, two actions and More", async () => {
    m = await mountManage([live("a", "One"), live("b", "Two")]);
    await m.click(m.ticks()[0]);
    const relist = named(bar(), "End & relist (1)");
    const lower = named(bar(), "Lower prices…");
    expect(relist.textContent).toBe("Relist");
    expect(lower.textContent).toBe("Lower…");
    // The rest are not on the bar.
    expect(named(bar(), "Apply discount…")).toBeFalsy();
    expect(named(bar(), "Clear")).toBeFalsy();
    const more = named(bar(), "More bulk actions");
    expect(more.getAttribute("aria-haspopup")).toBe("dialog");
    // The tick box still selects all, and says so to a screen reader.
    expect(bar().querySelector("label").textContent).toBe("Select all,1 of 2");
  });

  it("lists every other action in the More sheet, with what each does or why it cannot run", async () => {
    m = await mountManage([live("a", "One"), live("b", "Two")]);
    await m.click(m.ticks()[0]);
    await m.click(named(bar(), "More bulk actions"));
    await m.settle(20);
    expect(dialog().querySelector("h2").textContent).toBe("1 ticked listing");
    const rows = [...dialog().querySelectorAll("li button")]
      .map((b) => b.querySelector("span span").textContent);
    expect(rows).toEqual(["Apply discount…", "Add to sale…", "Remove from sale",
      "Move to store category…", "Send offers to watchers…", "End listings", "Clear the ticks"]);
    // Why Remove from sale cannot run is on its row, and is its description.
    const remove = rowOf("Remove from sale");
    expect(remove.disabled).toBe(true);
    expect(remove.textContent).toContain("None of these is in a sale.");
    expect(describedBy(remove)).toBe("None of these is in a sale.");
    // What a discount is, too, in words.
    expect(rowOf("Apply discount…").textContent).toContain("with your price struck through");
  });

  it("clears the ticks from the More sheet", async () => {
    m = await mountManage([live("a", "One"), live("b", "Two")]);
    await m.click(m.ticks()[0]);
    await m.click(named(bar(), "More bulk actions"));
    await m.settle(20);
    await m.click(rowOf("Clear the ticks"));
    await m.settle(250);
    expect(bar()).toBeFalsy();
    expect(m.ticks().filter((t) => t.checked)).toEqual([]);
  });

  it("asks for an amount in a sheet where nothing takes focus by itself", async () => {
    const run = job("lower-1", { percent: 12, changed: 1, skipped: 0, failed: 0,
      results: { changed: [{ listing_id: "a", title: "One" }], skipped: [], failed: [] } });
    m = await mountManage([live("a", "One"), live("b", "Two")], {
      "/api/ebay/lower-prices": run.start, "/api/bulk/status/lower-1": run.status,
    });
    await m.click(m.ticks()[0]);
    await m.click(named(bar(), "Lower prices…"));
    await m.settle(20);
    expect(dialog().querySelector("h2").textContent).toBe("Lower prices");
    const box = dialog().querySelector("input[type=number]");
    expect(box).toBeTruthy();
    // The bar stays one row: the panel is in the sheet, not under the bar.
    expect(bar().querySelector("input[type=number]")).toBeFalsy();
    // No keyboard nobody asked for.
    expect(document.activeElement).not.toBe(box);
    // The usual change is a step or two: no keyboard at all.
    await m.click(named(dialog(), "Increase"));
    await m.click(named(dialog(), "Increase"));
    expect(box.value).toBe("12");
    await m.click(named(dialog(), "Lower 1 price by 12%"));
    await m.settle(20);
    expect(m.state.asked["/api/ebay/lower-prices"]).toEqual({ percent: 12, listing_ids: ["a"] });
    expect(m.text()).toContain("Lowered 1 price by 12%");
    await m.settle(250);
    expect(dialog()).toBeFalsy();
  });

  it("opens a More action's panel in a sheet, and Cancel sends nothing", async () => {
    m = await mountManage([live("a", "One")], {});
    await m.click(m.ticks()[0]);
    await m.click(named(bar(), "More bulk actions"));
    await m.settle(20);
    await m.click(rowOf("Send offers to watchers…"));
    await m.settle(250);
    expect(dialog().querySelector("h2").textContent).toBe("Send offers to watchers");
    expect(dialog().textContent).toContain("Your listed price doesn't change");
    await m.click(named(dialog(), "Cancel"));
    await m.settle(250);
    expect(dialog()).toBeFalsy();
    expect(Object.keys(m.state.asked)).toEqual([]);
    // The ticks are kept.
    expect(bar()).toBeTruthy();
  });

  it("says on the bar, in words, why its actions cannot run", async () => {
    m = await mountManage([live("a", "One")], {}, {
      base: { "/api/ebay/status": { connected: false } },
    });
    await m.click(m.ticks()[0]);
    const relist = named(bar(), "End & relist (1)");
    expect(relist.disabled).toBe(true);
    expect(relist.getAttribute("title")).toBeNull();
    const why = describedBy(relist);
    expect(why).toMatch(/Connect eBay/);
    expect(bar().textContent).toContain(why);
    expect(describedBy(named(bar(), "Lower prices…"))).toBe(why);
  });
});
