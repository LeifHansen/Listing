/* While a draft is being published, its card holds still.
 *
 * A run of publishes goes one listing at a time, and on a phone a run of
 * twenty is minutes. During "Publishing 1 of 3…" the other cards' Publish
 * buttons were live and their price boxes editable: a price changed on the
 * third card was saved, and the third was then published from the copy the
 * run had picked up before it — at the old price, with "Published 3
 * listings" at the end (NL-01). A single card's Publish had the same gap
 * between the tap and the send.
 *
 * So a card in a publish is held: nothing on it takes a tap (it is inert, so
 * a finger, a keyboard and a screen reader agree), it says what it is
 * waiting on, and it comes back the moment its own turn is over. Cards that
 * are not in the run stay free. The hold is kept outside the grid, so a
 * seller who opens another screen mid-run and comes back finds the same.
 */
import { act, useState } from "react";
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

function draft(id, title) {
  return {
    id,
    status: "draft",
    updated_at: `2026-03-0${id.slice(1)}T00:00:00Z`,
    listing: {
      title, price: 45, currency: "USD", quantity: 1, condition: "USED_EXCELLENT",
      category_id: "11450", images: ["a.jpg"], listing_format: "FIXED_PRICE",
      package_weight_lb: 1, package_weight_oz: 0,
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makeServer(listings) {
  const srv = { listings, publishes: [], publishGates: [], readGate: null };
  srv.fetch = vi.fn(async (url, opts = {}) => {
    const path = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (path.startsWith("/api/listings/")) {
      if (srv.readGate) { const gate = srv.readGate; srv.readGate = null; await gate.promise; }
      const one = srv.listings.find((l) => path === `/api/listings/${l.id}`);
      return answer(one ? JSON.parse(JSON.stringify(one)) : {});
    }
    if (path.startsWith("/api/listings")) {
      return answer({ authed: true, db: { configured: true, connected: true },
                      listings: JSON.parse(JSON.stringify(srv.listings)) });
    }
    if (path.startsWith("/api/save/")) return answer({ ok: true });
    if (path === "/api/publish") {
      srv.publishes.push(body);
      const gate = srv.publishGates.shift();
      if (gate) await gate.promise;
      const rec = srv.listings.find((l) => l.id === body.session_id);
      if (rec) rec.status = "published";
      return answer({ published: true, listing_id: "110123456789" });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return answer(key ? BASE[key] : {});
  });
  return srv;
}

let host;
let root;

// The grid inside a screen that can be left and come back to.
function Screen() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <button type="button" data-test-switch onClick={() => setShown((v) => !v)}>
        Switch screens
      </button>
      {shown ? <DraftsStrip /> : <p>Another screen</p>}
    </>
  );
}

async function mount(srv) {
  vi.stubGlobal("fetch", srv.fetch);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><Screen /></AppProvider></ToastProvider>);
  });
  await settle();
}

async function settle(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const card = (id) => host.querySelector(`[data-draft-card="${id}"]`);
const inCard = (id, text) => [...card(id).querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === text);
const priceBox = (id) => card(id).querySelector('input[aria-label^="Price"]');
const dialogButton = (text) => [...document.querySelectorAll('[role="dialog"] button')]
  .find((b) => (b.textContent || "").trim() === text);
const isHeld = (el) => !!el?.closest("[inert]");
const statusOf = (id) => card(id).querySelector('[role="status"]')?.textContent || "";

async function click(el) {
  expect(el, "tried to press something that isn't on screen").toBeTruthy();
  await act(async () => { el.click(); });
  await settle();
}

async function tickAll() {
  for (const box of host.querySelectorAll('input[aria-label^="Select "]')) await click(box);
}

const barButton = (start) => [...host.querySelectorAll("button")]
  .find((b) => (b.textContent || "").startsWith(start));

beforeEach(() => { localStorage.clear(); resetDraftWork(); });
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a card being published holds still", () => {
  it("holds every card in a run until its own turn is over", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Pyrex Butterprint Bowl"), draft("d3", "Brass Candlesticks")]);
    await mount(srv);
    await tickAll();
    const first = deferred();
    srv.publishGates.push(first);
    await click(barButton("Publish selected (3)"));
    await click(dialogButton("Publish live"));

    const sending = srv.publishes[0].session_id;
    const waiting = ["d1", "d2", "d3"].filter((id) => id !== sending);
    expect(statusOf(sending)).toContain("Publishing");
    for (const id of waiting) expect(statusOf(id)).toContain("Waiting its turn");
    // Nothing on any of the three takes a tap: Publish, Review & List, the
    // bin, the price box.
    for (const id of ["d1", "d2", "d3"]) {
      expect(isHeld(inCard(id, "Publish"))).toBe(true);
      expect(isHeld(inCard(id, "Review & List"))).toBe(true);
      expect(isHeld(card(id).querySelector('[aria-label="Delete this draft"]'))).toBe(true);
      expect(isHeld(priceBox(id))).toBe(true);
    }
    // ...and a Publish that got through anyway would not start a second send.
    await click(inCard(waiting[0], "Publish"));
    expect(document.body.textContent).not.toContain("Publish this draft live?");
    expect(srv.publishes).toHaveLength(1);
    expect(barButton("Publishing 1 of 3")).toBeTruthy();

    await act(async () => { first.resolve(); });
    await settle(8);
    expect(srv.publishes).toHaveLength(3);
    expect(host.querySelectorAll("[inert]")).toHaveLength(0);
  });

  it("leaves the cards outside the run free", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Pyrex Butterprint Bowl"), draft("d3", "Brass Candlesticks")]);
    await mount(srv);
    await click(card("d1").querySelector('input[aria-label^="Select "]'));
    await click(card("d2").querySelector('input[aria-label^="Select "]'));
    const first = deferred();
    srv.publishGates.push(first);
    await click(barButton("Publish selected (2)"));
    await click(dialogButton("Publish live"));

    expect(isHeld(priceBox("d3"))).toBe(false);
    expect(isHeld(inCard("d3", "Publish"))).toBe(false);
    expect(statusOf("d3")).toBe("");

    await act(async () => { first.resolve(); });
    await settle(8);
  });

  // One publish at a time, so a free card's Publish waits for the run: but a
  // tap that did nothing at all, with nothing said, read as a broken button.
  it("says why a card outside the run has to wait, instead of doing nothing", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Pyrex Butterprint Bowl"), draft("d3", "Brass Candlesticks")]);
    await mount(srv);
    await click(card("d1").querySelector('input[aria-label^="Select "]'));
    await click(card("d2").querySelector('input[aria-label^="Select "]'));
    const first = deferred();
    srv.publishGates.push(first);
    await click(barButton("Publish selected (2)"));
    await click(dialogButton("Publish live"));

    await click(inCard("d3", "Publish"));

    expect(document.body.textContent).toContain("A run is publishing right now");
    expect(document.body.textContent).not.toContain("Publish this draft live?");
    expect(srv.publishes).toHaveLength(1);

    await act(async () => { first.resolve(); });
    await settle(8);
  });

  it("holds a card from the tap on its own Publish to the end of the send", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans")]);
    await mount(srv);
    const reading = deferred();
    srv.readGate = reading;

    await click(inCard("d1", "Publish"));
    expect(statusOf("d1")).toContain("Checking the saved copy");
    expect(isHeld(priceBox("d1"))).toBe(true);
    // A second tap while it reads asks nothing more.
    await click(inCard("d1", "Publish"));

    await act(async () => { reading.resolve(); });
    await settle();
    // One question, for the one tap that got through.
    expect(document.body.textContent.split("Publish this draft live?")).toHaveLength(2);
    await click(dialogButton("Cancel"));

    // Said no: the card is the seller's again, and nothing was sent.
    expect(srv.publishes).toHaveLength(0);
    expect(isHeld(priceBox("d1"))).toBe(false);
    expect(statusOf("d1")).toBe("");
  });

  it("still holds a run's cards when the seller leaves the screen and comes back", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Pyrex Butterprint Bowl")]);
    await mount(srv);
    await tickAll();
    const first = deferred();
    srv.publishGates.push(first);
    await click(barButton("Publish selected (2)"));
    await click(dialogButton("Publish live"));

    await click(host.querySelector("[data-test-switch]"));
    expect(host.querySelector("[data-draft-card]")).toBeNull();
    await click(host.querySelector("[data-test-switch]"));
    await settle();
    expect(isHeld(priceBox("d1"))).toBe(true);
    expect(isHeld(priceBox("d2"))).toBe(true);
    expect(barButton("Publishing 1 of 2")).toBeTruthy();

    await act(async () => { first.resolve(); });
    await settle(8);
    expect(srv.publishes).toHaveLength(2);
  });
});
