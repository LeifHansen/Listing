/* What an option costs or overwrites is said in view, before it is chosen.
 *
 * The listing editor's audit (ED-08) found the consequences of the optional
 * settings behind the ⓘ or nowhere: the Promote switch said nothing about a
 * fee until it was already on, the subtitle's fee was in a tooltip, and the
 * Etsy card's warning that an update overwrites edits made on etsy.com was a
 * hover title. A seller on a phone never sees a tooltip. This file protects
 * the visible line under each, and the small honesty fixes beside them: a
 * quantity of 0 is not left in the box while 1 is what gets sent, and the
 * box size reads as one group of three numbers.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { EtsyCard, MoreOptions } from "./cards";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function ok(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

let root;
let host;

function stub(sets, over = {}, w = {}) {
  return {
    fixLevel: () => undefined,
    fixTarget: null,
    blockers: [],
    form: {
      id: 41, title: "A jacket", category_id: "15687",
      store_category_id: "", store_category_name: "",
      quantity: 1, subtitle: "", brand: "", retail_price: "", price: "40",
      listing_format: "FIXED_PRICE", currency: "USD",
      package_length_in: "", package_width_in: "", package_height_in: "",
      promote: false, ad_rate_percent: 0, etsy: {}, marketplaces: {}, ...over,
    },
    completion: {},
    chipTargets: [],
    set: (field, value) => sets.push([field, value]),
    ...w,
  };
}

async function render(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider>{node}</AppProvider></ToastProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function openMore() {
  const fold = host.querySelector('[data-section="more"] button[aria-expanded]');
  await act(async () => { fold.click(); });
}

/** The control a <label> wraps, found by the label's own words. */
function control(labelText) {
  const label = [...host.querySelectorAll("label")]
    .find((l) => l.querySelector("span[id]")?.textContent.trim().startsWith(labelText));
  return label?.querySelector("input, select, textarea");
}

/** The text a control's aria-describedby points at. */
function description(el) {
  return (el.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent || "").join(" ");
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(() => ok({})));
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

describe("Promote this listing", () => {
  it("says what it charges before the switch is turned on", async () => {
    await render(<MoreOptions w={stub([])} />);
    await openMore();
    const promote = host.querySelector("[data-promote]");
    const sw = promote.querySelector('input[role="switch"]');
    expect(sw.checked).toBe(false);
    expect(promote.textContent).toMatch(/charges the ad rate as a fee only if the item sells/i);
    expect(description(sw)).toMatch(/fee/);
  });

  it("is a switch the whole row turns on, and starts at the suggested rate", async () => {
    const sets = [];
    await render(<MoreOptions w={stub(sets)} />);
    await openMore();
    const sw = host.querySelector('[data-promote] input[role="switch"]');
    expect(sw.closest("label").textContent).toContain("Promote this listing");
    await act(async () => { sw.click(); });
    expect(sets).toContainEqual(["promote", true]);
    expect(sets).toContainEqual(["ad_rate_percent", 10]);
  });

  it("gives the suggested rate a button with a name that says what it does", async () => {
    await render(<MoreOptions w={stub([], { promote: true, ad_rate_percent: 6 })} />);
    await openMore();
    const button = [...host.querySelectorAll("[data-promote] button")]
      .find((b) => b.textContent.includes("suggested"));
    expect(button.textContent).toContain("Use the suggested 10%");
    expect(button.className).toContain("min-h-12");
    expect(host.querySelector("[data-promote]").textContent).toContain("Fee if it sells through the ad");
  });
});

describe("the rest of More options", () => {
  it("shows the subtitle fee in view, not only behind the ⓘ", async () => {
    await render(<MoreOptions w={stub([])} />);
    await openMore();
    const subtitle = control("Subtitle");
    expect(description(subtitle)).toMatch(/fee when the listing goes live/);
  });

  it("says a quantity under 1 is not what is sent, and makes it 1 when the seller moves on", async () => {
    const sets = [];
    await render(<MoreOptions w={stub(sets, { quantity: "0" })} />);
    await openMore();
    const qty = control("Quantity");
    expect(qty.closest("label").querySelector('[role="alert"]').textContent)
      .toContain("Quantity must be at least 1.");
    await act(async () => { qty.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(sets).toContainEqual(["quantity", 1]);
  });

  // The Quantity box is in here, and More options starts shut. A blocker
  // about the quantity used to send the seller to Price, where there is no
  // quantity to fix (ED-05). Pointed here, it opens the section and lands
  // the caret in the box.
  it.each(["quantity", "more"])("opens itself and puts the caret in Quantity when a blocker points at %s", async (target) => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      await render(<MoreOptions w={stub([], { quantity: "0" },
        { fixTarget: target, fixLevel: (t) => (t === target ? "true" : undefined) })} />);
      const qty = control("Quantity");
      expect(qty).toBeTruthy();
      expect(qty.getAttribute("data-fix")).toBe("true");
      expect(document.activeElement).toBe(qty);
      expect(scroll).toHaveBeenCalled();
    } finally {
      delete Element.prototype.scrollIntoView;
    }
  });

  it("stays shut, and marks nothing, while no blocker points into it", async () => {
    await render(<MoreOptions w={stub([], {}, { fixTarget: "price", fixLevel: () => "true" })} />);
    expect(host.querySelector('[data-section="more"] button[aria-expanded]').getAttribute("aria-expanded"))
      .toBe("false");
    expect(control("Quantity")).toBeFalsy();
  });

  it("says nothing about an emptied quantity while the seller is still typing", async () => {
    await render(<MoreOptions w={stub([], { quantity: "" })} />);
    await openMore();
    const qty = control("Quantity");
    expect(qty.closest("label").querySelector('[role="alert"]')).toBeNull();
  });

  it("asks for the box size as one labelled group of three numbers", async () => {
    await render(<MoreOptions w={stub([])} />);
    await openMore();
    const group = [...host.querySelectorAll('[role="group"]')]
      .find((g) => document.getElementById(g.getAttribute("aria-labelledby"))?.textContent.startsWith("Box size"));
    expect(group).toBeTruthy();
    const names = [...group.querySelectorAll("input")].map((i) => i.getAttribute("aria-label"));
    expect(names).toEqual(["Box length in inches", "Box width in inches", "Box height in inches"]);
  });
});

describe("the Etsy card", () => {
  const onEtsy = { marketplaces: { etsy: { listing_id: 991 } } };

  it("says an update overwrites edits made on etsy.com, in view", async () => {
    await render(<EtsyCard w={stub([], onEtsy, { chipTargets: ["etsy"] })} />);
    const note = host.querySelector("[data-section-note]");
    expect(note.textContent).toMatch(/edit made on etsy\.com is overwritten/);
    const section = host.querySelector('section[data-section="etsy"]');
    expect(description(section)).toMatch(/overwritten/);
  });

  it("marks what Etsy requires, and says what to do when the category is missing", async () => {
    const w = stub([], {}, {
      chipTargets: ["etsy"],
      blockers: [{ key: "etsy_taxonomy", target: "etsy_taxonomy", label: "Etsy category", why: "x" }],
      fixLevel: (t) => (t === "etsy_taxonomy" ? "warn" : undefined),
    });
    await render(<EtsyCard w={w} />);
    const category = control("Etsy category");
    expect(category.getAttribute("aria-required")).toBe("true");
    expect(category.closest("label").textContent).toContain("Required");
    expect(description(category)).toContain("tap Suggest");
    expect(control("Who made it?").getAttribute("aria-required")).toBe("true");
    expect(control("When was it made?").getAttribute("aria-required")).toBe("true");
  });

  it("sends the seller to Account settings, not to a Settings screen there is none of", async () => {
    const w = stub([], {}, {
      chipTargets: ["etsy"],
      blockers: [{ key: "etsy_shipping_profile", target: "etsy_shipping_profile", label: "", why: "x" }],
      fixLevel: (t) => (t === "etsy_shipping_profile" ? "true" : undefined),
    });
    await render(<EtsyCard w={w} />);
    const shipping = control("Shipping profile");
    expect(shipping.getAttribute("aria-invalid")).toBe("true");
    expect(description(shipping)).toContain("Account settings");
    expect(host.textContent).not.toMatch(/from Settings|under Settings/);
  });
});
