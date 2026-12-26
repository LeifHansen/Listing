/* A quick edit on a draft card that the server refused is not left on
 * screen looking saved.
 *
 * The card's price box, format and category save themselves as the seller
 * leaves them. When that save failed, a toast said so for a few seconds and
 * the box went on showing the new number — which the server never took. Nine
 * seconds later the card read $60 and the draft held $45 (ED-12), and the
 * next publish was assumed to carry the $60.
 *
 * Now the control shows what IS saved, and under it, until the seller acts:
 * what was not saved, the reason in words, Retry and Discard.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { DraftsStrip } from "./DraftsStrip";
import { resetDraftWork } from "./draftPatches";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: true },
  "/api/ebay/status": { connected: false },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/insights": { recommendations: [] },
};

function answer(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status, statusText: "",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function makeServer() {
  const srv = {
    record: {
      id: "d1", status: "draft", updated_at: "2026-03-09T00:00:00Z",
      listing: {
        title: "Levi's 501 Jeans", price: 45, currency: "USD", quantity: 1,
        condition: "USED_EXCELLENT", category_id: "11483",
        category_suggestion: "Clothing > Men > Jeans", images: ["a.jpg"],
        listing_format: "FIXED_PRICE", package_weight_lb: 1, package_weight_oz: 0,
      },
    },
    patches: [],
    refuse: true,
  };
  srv.fetch = vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path === "/api/listings/d1" && opts.method === "PATCH") {
      const body = JSON.parse(opts.body);
      srv.patches.push(body);
      if (srv.refuse) return answer({ detail: "The database is busy — try again in a moment." }, 503);
      srv.record.listing = { ...srv.record.listing, ...body };
      return answer({ ok: true });
    }
    if (path.startsWith("/api/listings/")) return answer(srv.record);
    if (path.startsWith("/api/listings")) {
      return answer({ authed: true, db: { configured: true, connected: true },
                      listings: [JSON.parse(JSON.stringify(srv.record))] });
    }
    if (path === "/api/category-suggestions") {
      return answer({ suggestions: [{ category_id: "57989", path: "Clothing > Men > Pants" }] });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return answer(key ? BASE[key] : {});
  });
  return srv;
}

let host;
let root;

async function mount(srv) {
  vi.stubGlobal("fetch", srv.fetch);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><DraftsStrip /></AppProvider></ToastProvider>);
  });
  await settle();
}

async function settle(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const priceBox = () => host.querySelector('input[aria-label^="Price"]');
const formatPick = () => host.querySelector('select[aria-label="Selling format"]');
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent);
const button = (text) => [...host.querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === text);

async function typeAndLeave(input, value) {
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")
      .set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.blur();
  });
  await settle();
}

async function click(el) {
  expect(el, "tried to press something that isn't on screen").toBeTruthy();
  await act(async () => { el.click(); });
  await settle();
}

beforeEach(() => { localStorage.clear(); resetDraftWork(); });
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a card edit the server refused", () => {
  it("puts the saved price back in the box and says what wasn't saved", async () => {
    const srv = makeServer();
    await mount(srv);

    await typeAndLeave(priceBox(), "60");

    expect(srv.patches).toEqual([{ price: 60 }]);
    expect(priceBox().value).toBe("45");
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain("Not saved: price $60.00");
    expect(alerts()[0]).toContain("The database is busy");
  });

  it("sends the same edit again on Retry, and the note goes once it lands", async () => {
    const srv = makeServer();
    await mount(srv);
    await typeAndLeave(priceBox(), "60");

    srv.refuse = false;
    await click(button("Retry"));

    expect(srv.patches).toEqual([{ price: 60 }, { price: 60 }]);
    expect(alerts()).toEqual([]);
    expect(priceBox().value).toBe("60");
  });

  it("lets the seller keep what is saved instead", async () => {
    const srv = makeServer();
    await mount(srv);
    await typeAndLeave(priceBox(), "60");

    await click(button("Discard"));

    expect(alerts()).toEqual([]);
    expect(srv.patches).toHaveLength(1);
    expect(priceBox().value).toBe("45");
  });

  it("does the same for the selling format", async () => {
    const srv = makeServer();
    await mount(srv);

    await act(async () => {
      formatPick().value = "AUCTION";
      formatPick().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();

    expect(srv.patches).toEqual([{ listing_format: "AUCTION" }]);
    expect(formatPick().value).toBe("FIXED_PRICE");
    expect(alerts()[0]).toContain("Not saved: selling format “Auction”");
  });

  it("does the same for the category", async () => {
    const srv = makeServer();
    await mount(srv);

    await click(host.querySelector('button[aria-label^="Category:"]'));
    await click([...host.querySelectorAll("button")]
      .find((b) => (b.textContent || "").includes("Clothing > Men > Pants")));

    expect(srv.patches).toEqual([{ category_id: "57989", category_suggestion: "Clothing > Men > Pants" }]);
    expect(host.querySelector('button[aria-label^="Category:"]').getAttribute("aria-label"))
      .toContain("Jeans");
    expect(alerts()[0]).toContain("Not saved: category “Pants”");
  });

  // The fourth control on the card, and the one a refused publish's
  // one-tap fix is about: a pick the server did not take must not sit in
  // the box looking chosen.
  it("does the same for the shipping policy", async () => {
    const srv = makeServer();
    const rest = srv.fetch;
    srv.fetch = vi.fn((url, opts) => {
      const path = String(url);
      if (path === "/api/ebay/status") return answer({ connected: true });
      if (path === "/api/ebay/policies") {
        return answer({
          policies: { fulfillment: [
            { id: "F1", name: "Ground Advantage" },
            { id: "F2", name: "Priority Mail" },
          ] },
          selected: { fulfillment_policy_id: "F1" },
        });
      }
      return rest(url, opts);
    });
    await mount(srv);
    const pick = () => host.querySelector('select[aria-label="Shipping policy"]');

    await act(async () => {
      pick().value = "F2";
      pick().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();

    expect(srv.patches).toEqual([{ fulfillment_policy_id: "F2" }]);
    expect(pick().value).toBe("");
    expect(alerts()[0]).toContain("Not saved: shipping policy “Priority Mail”");
  });
});
