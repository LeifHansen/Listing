/* Shipping is the weight row and one sentence.
 *
 * The sentence names the policy the listing will go out with and the
 * returns and payment policies in effect; `change` swaps the policy picker
 * in under it, and `done` or Escape swaps it back out with focus returned
 * to `change` (LISTING_REDESIGN.md, "Shipping" and "Keyboard").
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { ShippingCard } from "./cards";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ROUTES = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: true },
  "/api/ebay/status": { connected: true },
  "/api/ebay/policies": {
    policies: {
      fulfillment: [
        { id: "fp1", name: "USPS Ground Advantage", summary: "1 business day", services: ["USPS_GroundAdvantage"] },
        { id: "fp2", name: "UPS Ground", summary: "", services: ["UPS_Ground"] },
      ],
      return: [{ id: "rp1", name: "30-day" }],
      payment: [{ id: "pp1", name: "Managed" }],
    },
    selected: { fulfillment_policy_id: "fp1", return_policy_id: "rp1", payment_policy_id: "pp1" },
  },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/insights": { recommendations: [] },
};

function json(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function stub(over = {}) {
  return {
    fixLevel: () => undefined,
    fixTarget: null,
    form: { package_weight_lb: 1, package_weight_oz: 4, fulfillment_policy_id: "", ...over },
    completion: { shipping: "done" },
    set: vi.fn(),
  };
}

let root;
let host;

async function mount(w) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><ShippingCard w={w} /></AppProvider></ToastProvider>);
  });
  // Let the status and policies answers land.
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const line = () => host.querySelector("[data-shipping-line]");
const change = () => [...line().querySelectorAll("button")].find((b) => /^(change|done)$/.test(b.textContent.trim()));

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn((url) => {
    const path = String(url).split("?")[0];
    return json(ROUTES[path] ?? {});
  }));
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

describe("the shipping line", () => {
  it("names the policies in effect in one sentence, with the account default marked", async () => {
    await mount(stub());
    const text = line().textContent;
    expect(text).toContain("Ships with USPS Ground Advantage");
    expect(text).toContain("account default");
    expect(text).toContain("30-day returns");
    expect(text).toContain("Managed payment");
    expect(host.querySelector("select")).toBeNull();
  });

  it("swaps the picker in on change, and out again on done", async () => {
    await mount(stub());
    await act(async () => { change().click(); });
    expect(change().getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("select")).toBeTruthy();
    expect(host.textContent).toContain("Edit your policies in Account settings");
    await act(async () => { change().click(); });
    expect(host.querySelector("select")).toBeNull();
  });

  it("does not say returns or payment twice when the policy's own name already does", async () => {
    const saved = ROUTES["/api/ebay/policies"];
    ROUTES["/api/ebay/policies"] = {
      ...saved,
      policies: {
        ...saved.policies,
        return: [{ id: "rp1", name: "30 day returns" }],
        payment: [{ id: "pp1", name: "Immediate payment" }],
      },
    };
    try {
      await mount(stub());
      const text = line().textContent;
      expect(text).toContain("30 day returns");
      expect(text).toContain("Immediate payment");
      expect(text).not.toMatch(/returns returns/i);
      expect(text).not.toMatch(/payment payment/i);
    } finally {
      ROUTES["/api/ebay/policies"] = saved;
    }
  });

  it("gives change a name that says what it changes, and a thumb-sized target", async () => {
    await mount(stub());
    expect(change().getAttribute("aria-label")).toBe("Change the shipping policy");
    expect(change().className).toContain("min-h-12");
    await act(async () => { change().click(); });
    expect(change().getAttribute("aria-label")).toBe("Done changing the shipping policy");
  });

  it("says what the policy decides, in view, once the picker is open", async () => {
    await mount(stub());
    await act(async () => { change().click(); });
    const select = host.querySelector("select");
    const said = (select.getAttribute("aria-describedby") || "").split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent || "").join(" ");
    expect(said).toMatch(/what the buyer pays for shipping/);
  });

  it("closes on Escape from inside the picker, with focus back on change", async () => {
    await mount(stub());
    await act(async () => { change().click(); });
    const select = host.querySelector("select");
    await act(async () => {
      select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector("select")).toBeNull();
    expect(change().textContent.trim()).toBe("change");
    expect(document.activeElement).toBe(change());
  });
});

describe("the package weight", () => {
  const weight = () => [...host.querySelectorAll("input")].filter((i) => i.type === "number");

  it("is marked required, and says why it is asked", async () => {
    await mount(stub());
    const group = host.querySelector('[role="group"]');
    expect(document.getElementById(group.getAttribute("aria-labelledby")).textContent)
      .toContain("Required");
    for (const input of weight()) {
      expect(input.getAttribute("aria-required")).toBe("true");
      const said = input.getAttribute("aria-describedby").split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || "").join(" ");
      expect(said).toMatch(/works out the shipping cost from the weight/);
    }
  });

  it("says what to do when it is missing, in words and not only a ring", async () => {
    const w = {
      ...stub({ package_weight_lb: "", package_weight_oz: "" }),
      blockers: [{ key: "weight", target: "weight", label: "Weight", why: "eBay prices shipping from the package weight." }],
      fixLevel: (t) => (t === "weight" ? "warn" : undefined),
    };
    await mount(w);
    const problem = host.querySelector("[data-field-problem]");
    expect(problem.textContent).toContain("Enter the package weight");
    expect(problem.getAttribute("role")).toBeNull();
    expect(weight()[0].getAttribute("aria-describedby")).toContain(problem.id);
  });

  it("speaks up and marks the boxes invalid once the seller has been sent to it", async () => {
    const w = {
      ...stub({ package_weight_lb: "", package_weight_oz: "" }),
      fixTarget: "weight",
      blockers: [{ key: "weight", target: "weight", label: "Weight", why: "eBay prices shipping from the package weight." }],
      fixLevel: (t) => (t === "weight" ? "true" : undefined),
    };
    await mount(w);
    expect(host.querySelector("[data-field-problem]").getAttribute("role")).toBe("alert");
    for (const input of weight()) expect(input.getAttribute("aria-invalid")).toBe("true");
  });
});
