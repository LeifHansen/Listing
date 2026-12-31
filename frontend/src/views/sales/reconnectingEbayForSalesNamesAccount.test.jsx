/* When eBay must be reconnected to read sales, the note names Account.
 *
 * The tab the seller reconnects eBay from is called Account on a phone and
 * in the side bar; the note above Sales still sent them to "Settings", a
 * place the app no longer shows by that name (audit SH-19). Protected here:
 * the note names Account settings, the screen they will actually find. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { live, mountManage } from "@/test/manageHarness";

describe("sales that need eBay reconnected", () => {
  let m;
  beforeEach(() => { localStorage.clear(); });
  afterEach(async () => { await m.unmount(); });

  it("say to reconnect eBay in Account settings, the screen's real name", async () => {
    m = await mountManage([live("a", "Jacket")], {}, {
      base: { "/api/sale-events": { events: [], connected: true, checked: true, needs_reconnect: true } },
      whole: true,
    });
    const sales = [...document.body.querySelectorAll('[aria-label="Manage"] button')]
      .find((b) => b.textContent.startsWith("Sales"));
    await m.click(sales);
    await m.settle();
    const text = m.host.textContent;
    expect(text).toContain("Reconnect eBay in Account settings to see your sales.");
    expect(text).not.toMatch(/in Settings\b/);
  });
});
