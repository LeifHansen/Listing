/* With every saved-view slot used, Save view says why it is off, in words.
 *
 * The reason used to be the disabled button's `title`. A disabled button
 * takes no pointer events, so not even a mouse could raise that tooltip,
 * and a finger never could: the seller saw a greyed-out Save view and no
 * reason (audit MG-14, and the ui package's DS-10 note on this button).
 * Protected here: the reason is text beside the button, the button points
 * to it for a screen reader, and it carries no tooltip. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { live, mountManage } from "@/test/manageHarness";
import { MAX_SAVED_VIEWS } from "@/lib/listingFilters";

const STORE = [
  live("a", "Nike tee", { brand: "Nike" }),
  live("b", "Adidas track top", { brand: "Adidas" }),
];

const VIEWS = Array.from({ length: MAX_SAVED_VIEWS }, (_, i) => ({
  id: `v${i}`, name: `View ${i + 1}`, tab: "all", filters: { brand: `Brand ${i + 1}` },
}));

const buttonSaying = (root, text) => [...root.querySelectorAll("button")]
  .find((b) => b.textContent.trim().startsWith(text));

describe("saving a view when every slot is used", () => {
  let m;
  beforeEach(() => { localStorage.clear(); });
  afterEach(async () => { await m?.unmount(); m = null; });

  it("says beside Save view why it is off, not in a tooltip", async () => {
    m = await mountManage(STORE, {}, { base: { "/api/listing-views": { views: VIEWS } } });
    await m.click(buttonSaying(m.host, "Filters"));
    await m.click(buttonSaying(m.host, "Has photos"));

    const save = buttonSaying(m.host, "Save view");
    expect(save, "Save view is offered once a filter is on").toBeTruthy();
    expect(save.disabled).toBe(true);
    expect(save.hasAttribute("title")).toBe(false);
    const why = document.getElementById(save.getAttribute("aria-describedby"));
    expect(why, "the button points to the words that say why").toBeTruthy();
    expect(why.textContent).toBe(`${MAX_SAVED_VIEWS} views saved — delete one to make room.`);
    expect(why.className).not.toContain("sr-only");
  });
});
