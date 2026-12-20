/**
 * Home's one primary control, chosen from what the seller's store says.
 *
 * Home offered six or seven ways to start a listing and nothing that pointed
 * at the work already waiting. `nextAction` is the single place that decides
 * what the big button says and where it goes, in a fixed order: work already
 * in the seller's hands, then the drafts eBay would refuse, then the drafts
 * that are ready, then a first listing, then another one. These tests pin
 * that order, and that no answer is a claim about a store nobody could read.
 */
import { describe, expect, it } from "vitest";

import {
  commonlyMissing, draftsNeedingDetail, missingDetails, nextAction,
} from "./dashboardNext.js";

// A draft eBay would take as it stands: a photo, a title, a condition, a
// price, a numeric category and a package weight.
const complete = (id, title, extra = {}) => ({
  id, status: "draft", updated_at: "2026-12-01T10:00:00Z",
  listing: {
    title, images: ["a.jpg"], condition: "USED_EXCELLENT", price: 20,
    category_id: "1234", package_weight_oz: 12, ...extra,
  },
});
// The same draft with a hole in it.
const missing = (id, title, holes) => {
  const d = complete(id, title);
  for (const key of holes) delete d.listing[key];
  return d;
};
const live = (id, title) => ({ id, status: "published", listing: { title, price: 30 } });

describe("what Home asks the seller to do next", () => {
  it("asks for a first listing when the store has nothing in it", () => {
    const next = nextAction({ items: [], listings: "ready" });
    expect(next.kind).toBe("first");
    expect(next.label).toBe("List your first item");
    expect(next.go).toEqual({ to: "uploader" });
  });

  it("asks for another listing when everything is live", () => {
    const next = nextAction({ items: [live("l1", "Lamp")], listings: "ready" });
    expect(next.kind).toBe("list");
    expect(next.label).toBe("List an item");
    expect(next.go).toEqual({ to: "uploader" });
  });

  it("counts the drafts eBay would refuse and names what most of them lack", () => {
    const items = [
      missing("d1", "Pyrex bowl", ["price"]),
      missing("d2", "Levi's 501", ["package_weight_oz", "price"]),
      missing("d3", "Brass lamp", ["package_weight_oz", "price"]),
      complete("d4", "Teapot"),
      live("l1", "Lamp"),
    ];
    const next = nextAction({ items, listings: "ready" });
    expect(next.kind).toBe("drafts");
    expect(next.label).toBe("3 drafts need a detail");
    expect(next.count).toBe(3);
    // Price is missing from all three, the weight from two.
    expect(next.detail).toBe("Missing: Price, Package weight");
    expect(next.go).toEqual({ to: "drafts" });
  });

  it("opens the one draft that needs a detail by name, and says what it lacks", () => {
    const items = [missing("d1", "Pyrex bowl", ["price"]), complete("d2", "Teapot")];
    const next = nextAction({ items, listings: "ready" });
    expect(next.kind).toBe("continue");
    expect(next.label).toBe('Continue "Pyrex bowl"');
    expect(next.detail).toBe("Missing: Price");
    expect(next.go).toEqual({ to: "listing", id: "d1" });
  });

  it("offers a complete draft to publish rather than going quiet about it", () => {
    const one = nextAction({ items: [complete("d1", "Teapot")], listings: "ready" });
    expect(one.label).toBe('Continue "Teapot"');
    expect(one.detail).toMatch(/ready to list/i);
    expect(one.go).toEqual({ to: "listing", id: "d1" });

    const two = nextAction({
      items: [complete("d1", "Teapot"), complete("d2", "Mug")], listings: "ready",
    });
    expect(two.label).toBe("2 drafts ready to list");
    expect(two.go).toEqual({ to: "drafts" });
  });

  it("puts the listing open in the editor ahead of every draft", () => {
    const items = [missing("d1", "Pyrex bowl", ["price"]), missing("d2", "Mug", ["price"])];
    const session = { sessionId: "s9", listing: { title: "Wool coat" } };
    const next = nextAction({ items, listings: "ready", session });
    expect(next.kind).toBe("continue");
    expect(next.label).toBe('Continue "Wool coat"');
    expect(next.go).toEqual({ to: "editor" });
  });

  it("does not continue a session whose listing has gone live", () => {
    const session = { sessionId: "l1", status: "draft", listing: { title: "Lamp" } };
    const next = nextAction({ items: [live("l1", "Lamp")], listings: "ready", session });
    expect(next.label).toBe("List an item");
  });

  it("puts a running, waiting or finished batch first of all", () => {
    const items = [missing("d1", "Pyrex bowl", ["price"])];
    const session = { sessionId: "s9", listing: { title: "Wool coat" } };
    for (const activeBulk of [{ jobId: "j" }, { jobId: "j", awaiting: true },
      { jobId: "j", done: true, itemIds: ["d1"] }]) {
      const next = nextAction({ items, listings: "ready", session, activeBulk });
      expect(next.kind).toBe("batch");
      expect(next.label).toBe("Continue your batch");
      expect(next.go).toEqual({ to: "batch" });
    }
    const waiting = nextAction({ activeBulk: { jobId: "j", awaiting: true } });
    expect(waiting.detail).toMatch(/waiting for your notes/i);
  });

  it("brings back a pile whose upload failed", () => {
    const next = nextAction({ items: [], listings: "ready", bulkRetry: { files: [] } });
    expect(next.kind).toBe("upload");
    expect(next.label).toBe("Continue your upload");
    expect(next.go).toEqual({ to: "uploader" });
  });

  it("claims nothing about the store while it is still loading", () => {
    expect(nextAction({ items: [], listings: "loading" })).toEqual({ kind: "loading" });
  });

  it("does not call a store it could not read empty, and offers the read again", () => {
    const next = nextAction({ items: [], listings: "unavailable" });
    expect(next.kind).toBe("unavailable");
    expect(next.label).toBe("Try again");
    expect(next.label).not.toMatch(/first/i);
    expect(next.go).toEqual({ to: "retry" });
  });

  it("does not call a store that is still importing from eBay empty", () => {
    const next = nextAction({ items: [], listings: "ready", importing: true });
    expect(next.label).toBe("List an item");
  });

  it("asks to try again when the server cannot be reached", () => {
    const next = nextAction({ items: [], listings: "ready", reachable: false });
    expect(next.kind).toBe("unreachable");
    expect(next.title).toBe("Can’t reach Thryft Shop right now");
    expect(next.label).toBe("Try again");
    expect(next.go).toEqual({ to: "retry" });
  });

  it("still lets the seller continue the listing in front of them during an outage", () => {
    const session = { sessionId: "s9", listing: { title: "Wool coat" } };
    const next = nextAction({ listings: "unavailable", reachable: false, session });
    expect(next.label).toBe('Continue "Wool coat"');
  });
});

describe("which drafts need a detail", () => {
  it("uses eBay's rules, the ones that hold the Publish button back", () => {
    expect(missingDetails(complete("d1", "Teapot"))).toEqual([]);
    expect(missingDetails(missing("d1", "Teapot", ["package_weight_oz"])).map((b) => b.label))
      .toEqual(["Package weight"]);
  });

  it("leaves live listings out, whatever they lack", () => {
    const items = [live("l1", "Lamp"), missing("d1", "Mug", ["price"])];
    expect(draftsNeedingDetail(items).map((d) => d.id)).toEqual(["d1"]);
  });

  it("names the most common gaps first", () => {
    const drafts = [
      missing("d1", "A", ["package_weight_oz"]),
      missing("d2", "B", ["package_weight_oz", "condition"]),
      missing("d3", "C", ["package_weight_oz", "condition", "price"]),
    ];
    expect(commonlyMissing(drafts)).toEqual(["Package weight", "Condition", "Price"]);
    expect(commonlyMissing(drafts, 1)).toEqual(["Package weight"]);
  });
});
