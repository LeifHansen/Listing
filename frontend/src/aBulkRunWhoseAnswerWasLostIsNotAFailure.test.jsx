/* A bulk run whose answer was lost is not reported as a failure.
 *
 * End & relist, Lower prices, the sale actions: each is a POST that starts
 * work on eBay. When its answer never comes back (a timeout, a dropped
 * connection), lib/api.js cannot tell whether it went through and marks the
 * error unknownOutcome. The bar used to say "Couldn't end and relist" all
 * the same, which invites a second press: the server joins a run that is
 * still going, but one pressed after the first finished runs again. Now it
 * says the run may have gone through and to check first, reads back what the
 * run would have changed, and keeps the ticks. A refusal is still a refusal. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { json, live, mountManage } from "@/test/manageHarness";

// What fetch does when the connection drops: it rejects, with no answer.
const dropped = () => Promise.reject(new TypeError("Failed to fetch"));

const LOST = "can't tell whether it went through";

const day = 86400000;
const sale = (id, name) => ({
  id, name, percent_off: 20, status: "RUNNING",
  start_at: new Date(Date.now() - day).toISOString(),
  end_at: new Date(Date.now() + 5 * day).toISOString(),
  item_ids: [], editable: true, source: "app", count: 0,
});

let m;
beforeEach(() => { localStorage.clear(); });
afterEach(async () => { await m.unmount(); });

const dialog = () => document.body.querySelector('[role="dialog"]');
const inDialog = (label) => [...dialog().querySelectorAll("button")]
  .find((b) => b.textContent.trim() === label);

describe("End & relist whose answer was lost", () => {
  it("says it may have gone through, reads the listings again and keeps the ticks", async () => {
    m = await mountManage([live("a", "Levi's 501"), live("b", "Buc-ee's Tee")], {
      "/api/ebay/end-and-relist": dropped,
    });
    await m.click(m.ticks()[0]);
    await m.click(m.button("End & relist (1)"));
    const reads = m.state.loads;
    await m.click(inDialog("End & relist"));
    await m.settle(20);

    expect(m.text()).not.toContain("Couldn't end and relist");
    expect(m.text()).toContain(LOST);
    expect(m.state.loads).toBeGreaterThan(reads);
    expect(m.ticks()[0].checked).toBe(true);
    expect(m.button("End & relist (1)")).toBeTruthy();
  });

  it("still says no, and why, when the server turned it down", async () => {
    m = await mountManage([live("a", "Levi's 501")], {
      "/api/ebay/end-and-relist": () => json({ detail: "eBay is not connected." }, 400),
    });
    await m.click(m.ticks()[0]);
    await m.click(m.button("End & relist (1)"));
    await m.click(inDialog("End & relist"));
    await m.settle(20);

    expect(m.text()).toContain("Couldn't end and relist: eBay is not connected.");
    expect(m.text()).not.toContain(LOST);
  });
});

// The sales are asked for again from eBay itself (the refresh route), since
// that is where a sale the lost answer was about would be.
describe("a sale whose answer was lost", () => {
  it("says adding to it may have gone through, and reads the sales again", async () => {
    const spring = sale("se_1", "Spring");
    let reads = 0;
    m = await mountManage([live("a", "Jacket")], {
      "/api/sale-events/refresh": () => {
        reads += 1;
        return { events: [spring], connected: true, checked: true };
      },
      "/api/sale-events/se_1/listings": dropped,
    }, { base: { "/api/sale-events": { events: [spring], connected: true, checked: true } },
      whole: true });
    await m.click(m.ticks()[0]);
    await m.click(m.button("Add to sale…"));
    await m.settle();
    const before = reads;
    await m.click(m.button("Add 1 to “Spring”"));
    await m.settle(20);

    expect(m.text()).not.toContain("Couldn't add to the sale");
    expect(m.text()).toContain(LOST);
    expect(reads).toBeGreaterThan(before);
  });

  it("closes the new sale's form, so the same sale is not made twice", async () => {
    let reads = 0;
    m = await mountManage([live("a", "Jacket")], {
      "/api/sale-events": (body) => (body ? dropped()
        : { events: [], connected: true, checked: true }),
      "/api/sale-events/refresh": () => {
        reads += 1;
        return { events: [], connected: true, checked: true };
      },
    }, { whole: true });
    await m.click(m.ticks()[0]);
    await m.click(m.button("Add to sale…"));
    await m.settle();
    await m.click(m.button("New sale…"));
    await m.settle();
    await m.click(inDialog("15%"));
    const before = reads;
    await m.click(inDialog("Start sale"));
    await m.settle(20);

    expect(m.state.asked["/api/sale-events"]).toMatchObject({ percent: 15 });
    expect(dialog()).toBeNull();
    expect(m.text()).not.toContain("Couldn't start the sale");
    expect(m.text()).toContain(LOST);
    expect(reads).toBeGreaterThan(before);
  });
});
