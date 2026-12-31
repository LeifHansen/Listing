/* A sale this app cannot change says why on its card, in words.
 *
 * The reason used to live in a `title` tooltip on a small pill, which a
 * finger cannot raise (audit MG-14): on a phone the seller saw "Managed in
 * Seller Hub" and never learned why they could not edit it. And a Seller
 * Hub sale that came without an address still showed "Open in Seller Hub"
 * as a link with nowhere to go. Protected here: the reason and what it
 * means are text on the card and in no tooltip, and the link appears only
 * when there is a page to open, saying that it opens a new tab. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { live, mountManage } from "@/test/manageHarness";

const day = 86400000;
const ev = (id, name, over = {}) => ({
  id, name, percent_off: 15, status: "RUNNING",
  start_at: new Date(Date.now() - day).toISOString(),
  end_at: new Date(Date.now() + 5 * day).toISOString(),
  item_ids: [], editable: false, source: "ebay", count: 4,
  read_only_reason: "Different discounts for different listings", ...over,
});

describe("a sale the app cannot change", () => {
  let m;
  beforeEach(() => { localStorage.clear(); });
  afterEach(async () => { await m.unmount(); });

  const open = async (events) => {
    m = await mountManage([live("a", "Jacket")], {},
      { base: { "/api/sale-events": { events, connected: true, checked: true } }, whole: true });
    const sales = [...document.body.querySelectorAll('[aria-label="Manage"] button')]
      .find((b) => b.textContent.startsWith("Sales"));
    await m.click(sales);
    await m.settle();
    return (name) => [...m.host.querySelectorAll("article")].find((a) => a.textContent.includes(name));
  };

  it("says on the card why it is managed in Seller Hub, not in a tooltip", async () => {
    const card = (await open([ev("hub", "Tiered hub sale",
      { seller_hub_url: "https://www.ebay.com/sh/mkt/promotions" })]))("Tiered hub sale");
    const note = [...card.querySelectorAll("p")]
      .find((p) => p.textContent.includes("Managed in Seller Hub"));
    expect(note.textContent).toContain("Different discounts for different listings");
    expect(note.textContent).toContain("changed in Seller Hub");
    const tips = [...card.querySelectorAll("[title]")].map((el) => el.getAttribute("title"));
    expect(tips.filter((tip) => /Seller Hub|discount|set up/i.test(tip))).toEqual([]);
  });

  it("links to Seller Hub only when it has the page, and says the link opens a new tab", async () => {
    const find = await open([
      ev("with", "Hub sale with a page", { seller_hub_url: "https://www.ebay.com/sh/mkt/promotions" }),
      ev("without", "Hub sale without a page", { seller_hub_url: "" }),
    ]);
    const link = find("Hub sale with a page").querySelector("a");
    expect(link.getAttribute("href")).toBe("https://www.ebay.com/sh/mkt/promotions");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.textContent).toContain("Open in Seller Hub");
    expect(link.textContent).toContain("(opens in a new tab)");
    expect(find("Hub sale without a page").querySelector("a")).toBeNull();
    expect(find("Hub sale without a page").textContent).toContain("Managed in Seller Hub");
  });
});
