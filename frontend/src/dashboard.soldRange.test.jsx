/* The sold total's time range is a real control under the number, never
 * laid over the label or nested in the tile's button.
 *
 * It was a pill in the tile's top-right corner: 81 by 27 pixels at 11px
 * text, absolutely placed, with the label padded by a guess at its width.
 * Up to 390px wide the pill sat on top of the word "Sold", and its text was
 * small enough that iOS zooms the whole page when it is tapped. It is the
 * app's own field select now, on its own row under the number ("In the last
 * [7 days]"), as the sibling of the tile's button rather than inside it.
 * The size it reaches on a phone (48px, 16px text) is measured by the phone
 * legs in scripts/phone/home.mjs; this pins the structure that makes it
 * possible, and that the range still does its job.
 *
 * StatCard is shared with the admin overview, whose range sits beside the
 * label instead: that one flows in the label's row and wraps under it.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Coins } from "lucide-react";
import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { StatCard } from "@/components/ui/StatCard";
import { Dashboard } from "@/views/Dashboard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function phoneShell() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query) => ({
      matches: false, media: query,
      addEventListener() {}, removeEventListener() {},
    }),
  });
}

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const sold = (id, title, price, when) => ({
  id, status: "sold",
  listing: { title, price, currency: "USD", sold_price: price, sold_at: daysAgo(when) },
});

const STORE = [
  { id: "l1", status: "published", listing: { title: "Lamp", price: 30, currency: "USD" } },
  sold("s1", "Canon AE-1", 120, 2),
  sold("s2", "Hokusai print", 45, 20),
];

function server() {
  const routes = {
    "/api/auth/me": () => ({ user: { id: 7, email: "seller@example.com" } }),
    "/api/health": () => ({ anthropic_configured: true, ebay_configured: true }),
    "/api/ebay/status": () => ({ connected: false }),
    "/api/notifications": () => ({ notifications: [], unread: 0, checked: true }),
    "/api/marketplaces": () => ({ marketplaces: [] }),
    "/api/tokens": () => ({ enabled: false, total: 0, packs: [], costs: {} }),
    "/api/insights": () => ({ recommendations: [] }),
    "/api/ebay/duplicates": () => ({ groups: [] }),
    "/api/listings": () => ({
      authed: true, db: { configured: true, connected: true }, listings: STORE,
    }),
  };
  return (url) => {
    const path = String(url);
    const key = Object.keys(routes).find((k) => path.startsWith(k));
    return key ? json(routes[key]()) : json({ detail: "Not found" }, 404);
  };
}

let root = null;
let host = null;

async function render(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(node); });
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const mountHome = () => {
  vi.stubGlobal("fetch", vi.fn(server()));
  return render(<ToastProvider><AppProvider><Dashboard /></AppProvider></ToastProvider>);
};

const rangeSelect = () => host.querySelector("select[aria-label='Time range for the sold total']");

/** The Sold tile: the surface around the range select. */
function soldTile() {
  const select = rangeSelect();
  return select?.parentElement?.closest("div.flex.flex-col") || null;
}

async function pick(select, value) {
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    set.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

beforeEach(() => { localStorage.clear(); });

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  delete window.matchMedia;
});

describe.each([
  ["the phone", phoneShell],
  ["the desktop", () => {}],
])("the sold range on %s", (_, shell) => {
  beforeEach(() => shell());

  it("is a named select of its own, outside the tile's button", async () => {
    await mountHome();
    const select = rangeSelect();
    expect(select).toBeTruthy();
    expect(select.closest("button")).toBeNull();
    // Read as a sentence: "In the last 7 days".
    expect(select.closest("label")?.textContent).toContain("In the last");
    // The tile's button is still the way to the sales, and the label is in it.
    const tile = soldTile();
    const open = tile.querySelector("button");
    expect(open.textContent).toContain("Sold");
    expect(open.contains(select)).toBe(false);
    // Nothing placed over anything: no absolutely positioned control.
    expect(tile.querySelector(".absolute")).toBeNull();
    expect(tile.querySelector("[class*='pr-24']")).toBeNull();
  });

  it("re-totals for the range picked, and remembers it", async () => {
    await mountHome();
    expect(soldTile().textContent).toContain("$120.00");
    await pick(rangeSelect(), "month");
    expect(soldTile().textContent).toContain("$165.00");
    expect(localStorage.getItem("thryft-sold-range")).toBe("month");
  });
});

describe("a StatCard with a control beside its label", () => {
  it("flows the control in the label's row instead of over it", async () => {
    await render(
      <StatCard icon={Coins} label="Sold" value="$45.00"
        action={<select aria-label="Range"><option>7 days</option></select>} />,
    );
    const control = host.querySelector("select[aria-label='Range']");
    const row = control.closest(".flex");
    expect(row.className).toContain("flex-wrap");
    expect(row.textContent).toContain("Sold");
    expect(host.querySelector(".absolute")).toBeNull();
  });

  it("puts a control under the number as the button's sibling, not its child", async () => {
    const onClick = vi.fn();
    await render(
      <StatCard icon={Coins} label="Sold" value="$45.00" onClick={onClick}
        footer={<select aria-label="Range"><option>7 days</option></select>} />,
    );
    const button = host.querySelector("button");
    const control = host.querySelector("select[aria-label='Range']");
    expect(button.contains(control)).toBe(false);
    await act(async () => { button.click(); });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("draws placeholders, not a number, while it has none", async () => {
    await render(<StatCard icon={Coins} label="Sold" value={0} loading />);
    expect(host.textContent).not.toContain("0");
    expect(host.textContent).toContain("Loading");
  });
});
