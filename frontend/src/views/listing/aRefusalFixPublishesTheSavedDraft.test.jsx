/* The one-tap fix a refusal offers publishes the saved draft too.
 *
 * When eBay refuses a draft and the server has already found a shipping
 * policy eBay takes it on, the card offers "Switch to “Priority Mail” and
 * publish". That button is a publish like every other one on the grid, and
 * NL-01 holds for it: what goes out, and what POST /api/save writes back
 * first (a full replace), is the draft as the server holds it now, never the
 * copy the grid loaded.
 *
 * Pinned here because the button used to fall back to the grid's copy when
 * the saved draft could no longer go out (a field cleared since, in the
 * editor or on another device): it wrote the old price back over the
 * seller's change and published that. It now says why and sends nothing.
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

const FIX_LABEL = "Switch to “Priority Mail” and publish";

// eBay's answer on the policy the draft has, with the one it would take.
const REFUSED = {
  published: false, message: "The item cannot be listed or modified.",
  issues: [{
    target: "shipping", level: "error",
    title: "eBay won't take this on your “Ground Advantage” shipping policy",
    fix: "It goes through on “Priority Mail”.",
    action: { kind: "use_policy", field: "fulfillment_policy_id",
              value: "F3", label: FIX_LABEL },
  }],
};

function answer(body) {
  return Promise.resolve({
    ok: true, status: 200, statusText: "",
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
        title: "Enamel Coffee Pot", price: 24.5, currency: "USD", quantity: 1,
        condition: "USED_EXCELLENT", category_id: "11450", images: ["a.jpg"],
        listing_format: "FIXED_PRICE", package_weight_lb: 1, package_weight_oz: 0,
        fulfillment_policy_id: "F1",
      },
    },
    saves: [], publishes: [],
  };
  srv.fetch = vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path === "/api/publish") {
      const body = JSON.parse(opts.body);
      srv.publishes.push(body);
      // Refused on the policy it has; taken on the one eBay said yes to.
      if (body.listing.fulfillment_policy_id !== "F3") return answer(REFUSED);
      srv.record.status = "published";
      return answer({ published: true, listing_id: "110123456789",
                      message: "Published! It's live now." });
    }
    if (path.startsWith("/api/save/")) {
      srv.saves.push(JSON.parse(opts.body));
      return answer({ saved: true });
    }
    if (path.startsWith("/api/listings/")) return answer(JSON.parse(JSON.stringify(srv.record)));
    if (path.startsWith("/api/listings")) {
      return answer({ authed: true, db: { configured: true, connected: true },
                      listings: [JSON.parse(JSON.stringify(srv.record))] });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return answer(key ? BASE[key] : {});
  });
  return srv;
}

let host;
let root;

async function settle(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function click(el) {
  expect(el, "tried to press something that isn't on screen").toBeTruthy();
  await act(async () => { el.click(); });
  await settle();
}

const buttonNamed = (text) => [...document.querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === text);
const page = () => document.body.textContent || "";

// Publish from the card and have eBay refuse it, offering the switch.
async function refusedWithAFix(srv) {
  vi.stubGlobal("fetch", srv.fetch);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><DraftsStrip /></AppProvider></ToastProvider>);
  });
  await settle();
  await click(buttonNamed("Publish"));
  await click(buttonNamed("Publish live"));
  expect(srv.publishes).toHaveLength(1);
  expect(buttonNamed(FIX_LABEL)).toBeTruthy();
  srv.saves.length = 0;
  srv.publishes.length = 0;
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

describe("the one-tap fix after a refusal", () => {
  it("switches the policy on the saved draft, and publishes that", async () => {
    const srv = makeServer();
    await refusedWithAFix(srv);
    // Repriced in the editor on another device since the grid loaded.
    srv.record.listing.price = 60;

    await click(buttonNamed(FIX_LABEL));

    expect(srv.saves.map((s) => [s.price, s.fulfillment_policy_id])).toEqual([[60, "F3"]]);
    expect(srv.publishes.map((p) => p.listing.price)).toEqual([60]);
  });

  it("sends nothing when the saved draft can no longer go out, and says why", async () => {
    const srv = makeServer();
    await refusedWithAFix(srv);
    // The price was cleared since: the saved draft is blocked now, and the
    // grid still holds the copy from before.
    srv.record.listing.price = null;

    await click(buttonNamed(FIX_LABEL));

    // Nothing written back over the saved draft, nothing sent to eBay.
    expect(srv.saves).toEqual([]);
    expect(srv.publishes).toEqual([]);
    expect(page()).toContain("Not published");
    expect(page()).toContain("Price");
  });
});
