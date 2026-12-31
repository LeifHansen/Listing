/* A possible duplicate's View link says where it goes.
 *
 * Each row of the duplicates card links out to the listing on eBay. The
 * link read only "View" beside an arrow icon: a screen reader heard "View,
 * link" with nothing saying what it views or that a new tab opens, and a
 * seller who followed it lost the app without warning. Protected here:
 * every link out names eBay and says it opens a new tab. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/Toaster";
import { DuplicateListings } from "@/components/DuplicateListings";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const listing = (id, i) => ({
  listing_id: `row-${id}`, ebay_listing_id: id, price: 145, currency: "USD",
  view_url: `https://www.ebay.com/itm/${id}`, listed_at: "2026-09-13T09:00:00Z",
  created_here: i === 0, watch_count: 0,
});

vi.mock("@/lib/api", () => ({
  api: vi.fn(async () => ({
    groups: [{
      fingerprint: "fp-coat", title: "Wool coat, navy", confidence: "high",
      reasons: ["Same title and photos."], caveats: [],
      listings: ["158289510185", "158295185672"].map(listing),
    }],
    total: 1, dismissed: 0,
  })),
  postJson: vi.fn(async () => ({ ok: true })),
}));

let root = null;
let host = null;

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  root = null;
});

describe("a possible duplicate's link", () => {
  it("names eBay and says it opens a new tab", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(<ToastProvider><DuplicateListings /></ToastProvider>);
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const links = [...host.querySelectorAll('a[target="_blank"]')];
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.textContent).toContain("View");
      expect(link.textContent).toContain("on eBay (opens in a new tab)");
    }
  });
});
