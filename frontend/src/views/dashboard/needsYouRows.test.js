/* "Needs you" offers each thing once, and only what is there.
 *
 * The rows sit under Home's one next action, so they must not repeat it: a
 * draft the next action already names is not listed again, and when the
 * next action is "N drafts need a detail" there is no second "all drafts"
 * row under it. Everything else is one row per kind of thing waiting, with
 * a count in words, and nothing for a count of zero.
 */
import { describe, expect, it } from "vitest";
import { needsYouRows } from "./NeedsYou";

const draft = (id, title, listing = {}) => ({ id, status: "draft", listing: { title, ...listing } });

describe("the rows under Home's next action", () => {
  it("lists the drafts eBay would refuse, each with what it lacks", () => {
    const rows = needsYouRows({
      next: { kind: "list", go: { to: "uploader" } },
      needing: [draft("d1", "Pyrex bowl")],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe("Pyrex bowl");
    expect(rows[0].sub).toMatch(/^Missing: /);
    expect(rows[0].go).toEqual({ to: "listing", id: "d1" });
  });

  it("leaves out the draft the next action already names", () => {
    const rows = needsYouRows({
      next: { kind: "continue", go: { to: "listing", id: "d1" } },
      needing: [draft("d1", "Pyrex bowl"), draft("d2", "Mug")],
    });
    expect(rows.map((r) => r.title)).toEqual(["Mug"]);
  });

  it("names three drafts and sends the rest to the drafts tab", () => {
    const needing = ["a", "b", "c", "d", "e"].map((id) => draft(id, `Draft ${id}`));
    const rows = needsYouRows({ next: { kind: "list", go: { to: "uploader" } }, needing });
    expect(rows.map((r) => r.title)).toEqual([
      "Draft a", "Draft b", "Draft c", "All 5 drafts that need a detail",
    ]);
    expect(rows[3].go).toEqual({ to: "drafts" });
  });

  it("does not repeat the next action's own all-drafts button", () => {
    const needing = ["a", "b", "c", "d", "e"].map((id) => draft(id, `Draft ${id}`));
    const rows = needsYouRows({ next: { kind: "drafts", go: { to: "drafts" } }, needing });
    expect(rows.some((r) => r.go.to === "drafts")).toBe(false);
  });

  it("says what the buyers did, and counts in words", () => {
    const rows = needsYouRows({
      next: { kind: "list", go: { to: "uploader" } },
      waiting: [{ id: "l1" }, { id: "l2" }], offers: 1, bidListings: 1,
      unread: 1, finds: 2,
    });
    expect(rows.map((r) => [r.title, r.sub])).toEqual([
      ["Buyers waiting on 2 listings", "1 offer to answer · bids on 1 auction"],
      ["1 unread message", "From buyers on eBay"],
      ["2 finds to list", "Saved from Shop Mode"],
    ]);
  });

  it("has no rows when nothing is waiting", () => {
    expect(needsYouRows({ next: { kind: "list", go: { to: "uploader" } } })).toEqual([]);
  });
});
