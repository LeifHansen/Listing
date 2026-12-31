/* A price typed on a draft card is the price that goes live.
 *
 * The main path of reviewing a batch is: the AI suggested a price, the
 * seller corrects it on the card, and taps Publish. The tap on Publish is
 * what takes the focus out of the price box (a phone's decimal keypad has
 * no Return key), so the box saves itself in the same gesture as the
 * publish. The publish used to be built from the copy of the draft the grid
 * had loaded BEFORE that save: eBay got the AI's price, the save in front of
 * the publish wrote the old price back over the new one, and the toast said
 * "Published". Measured at $45 published for $120 typed (NL-01).
 *
 * What is pinned here: the publish carries what the server holds once the
 * card's own edits have landed — read fresh, never the grid's copy — and an
 * edit that did not land stops the publish and says so. The confirm says the
 * price it is about to publish, and how sure the AI was (NL-16).
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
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

function draft(id, title, over = {}) {
  return {
    id,
    status: "draft",
    updated_at: "2026-03-09T00:00:00Z",
    listing: {
      title, price: 45, currency: "USD", quantity: 1, condition: "USED_EXCELLENT",
      category_id: "11450", images: ["a.jpg"], listing_format: "FIXED_PRICE",
      package_weight_lb: 1, package_weight_oz: 0, ...over,
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/* The server: drafts it holds, what it was sent, and hooks a test can use to
   hold a PATCH or a publish open, refuse one, or change a record. */
function makeServer(listings) {
  const srv = {
    listings,
    patches: [], saves: [], publishes: [],
    patchGate: null,       // a deferred the next PATCH waits on
    patchFails: null,      // { status, detail } to refuse PATCHes with
    readFails: false,      // GET /api/listings/{id} answers 500
    publishGate: null,     // a deferred the next publish waits on
  };
  srv.fetch = vi.fn(async (url, opts = {}) => {
    const path = String(url);
    const method = opts.method || "GET";
    const body = opts.body ? JSON.parse(opts.body) : null;
    const one = srv.listings.find((l) => path === `/api/listings/${l.id}`);
    if (one && method === "PATCH") {
      srv.patches.push(body);
      if (srv.patchGate) { const gate = srv.patchGate; srv.patchGate = null; await gate.promise; }
      if (srv.patchFails) return answer({ detail: srv.patchFails.detail }, srv.patchFails.status);
      one.listing = { ...one.listing, ...body };
      return answer({ ok: true });
    }
    if (path.startsWith("/api/listings/")) {
      if (srv.readFails) return answer({ detail: "The database is busy." }, 500);
      return answer(one ? JSON.parse(JSON.stringify(one)) : {});
    }
    if (path.startsWith("/api/listings")) {
      return answer({ authed: true, db: { configured: true, connected: true },
                      listings: JSON.parse(JSON.stringify(srv.listings)) });
    }
    if (path.startsWith("/api/save/")) {
      srv.saves.push(body);
      return answer({ ok: true });
    }
    if (path === "/api/publish") {
      srv.publishes.push(body);
      if (srv.publishGate) { const gate = srv.publishGate; srv.publishGate = null; await gate.promise; }
      const rec = srv.listings.find((l) => l.id === body.session_id);
      if (rec) rec.status = "published";
      return answer({ published: true, listing_id: "110123456789",
                      message: "Published! It's live now." });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return answer(key ? BASE[key] : {});
  });
  return srv;
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

let host;
let root;
let app;

async function mount(srv) {
  vi.stubGlobal("fetch", srv.fetch);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <DraftsStrip />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await settle();
}

// Let every answer that is ready land (the mocks answer at once).
async function settle(rounds = 3) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const card = (id) => host.querySelector(`[data-draft-card="${id}"]`);
const priceBox = (id) => card(id).querySelector('input[aria-label^="Price"]');
const inCard = (id, text) => [...card(id).querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === text);
const dialogButton = (text) => [...document.querySelectorAll('[role="dialog"] button')]
  .find((b) => (b.textContent || "").trim() === text);
const dialogText = () => document.querySelector('[role="dialog"]')?.textContent || "";
const page = () => document.body.textContent || "";

// Typing into the box, the way React hears it.
function type(input, value) {
  act(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")
      .set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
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

describe("publishing from a draft card", () => {
  it("publishes the price typed on the card, not the one the grid loaded", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans")]);
    await mount(srv);

    // Typed, and still in the box: the tap on Publish is what commits it.
    type(priceBox("d1"), "120");
    await click(inCard("d1", "Publish"));

    expect(srv.patches).toEqual([{ price: 120 }]);
    // The question names the price it is about to send.
    expect(dialogText()).toContain("$120.00");
    await click(dialogButton("Publish live"));

    expect(srv.publishes).toHaveLength(1);
    expect(srv.publishes[0].listing.price).toBe(120);
    // ...and the save in front of the publish no longer writes the old one back.
    expect(srv.saves.map((s) => s.price)).toEqual([120]);
  });

  it("waits for a price still on its way to the server", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans")]);
    await mount(srv);
    const saving = deferred();
    srv.patchGate = saving;

    type(priceBox("d1"), "120");
    act(() => { priceBox("d1").blur(); });
    await click(inCard("d1", "Publish"));

    // Nothing is asked, let alone sent, while the price is still saving —
    // and the card says what it is waiting for.
    expect(dialogText()).toBe("");
    expect(card("d1").textContent).toContain("Saving your changes first");

    await act(async () => { saving.resolve(); });
    await settle();
    expect(dialogText()).toContain("$120.00");
    await click(dialogButton("Publish live"));
    expect(srv.publishes[0].listing.price).toBe(120);
  });

  it("does not publish over a price the server refused, and says which", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans")]);
    srv.patchFails = { status: 503, detail: "The database is busy." };
    await mount(srv);

    type(priceBox("d1"), "120");
    act(() => { priceBox("d1").blur(); });
    await settle();
    await click(inCard("d1", "Publish"));

    expect(srv.publishes).toHaveLength(0);
    expect(dialogText()).toBe("");
    expect(page()).toContain("Your price $120.00 wasn't saved, so this draft wasn't published");
    // The card says it too, and keeps showing what IS saved.
    expect(card("d1").textContent).toContain("Not saved: price $120.00");
    expect(priceBox("d1").value).toBe("45");
  });

  it("never falls back to the grid's copy when the saved one can't be read", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans")]);
    await mount(srv);
    srv.readFails = true;

    await click(inCard("d1", "Publish"));

    expect(srv.publishes).toHaveLength(0);
    expect(dialogText()).toBe("");
    expect(page()).toContain("Couldn't check the saved copy of this draft, so it wasn't published");
  });

  it("does not publish a draft that went live from somewhere else", async () => {
    const srv = makeServer([draft("d1", "Levi's 501 Jeans")]);
    await mount(srv);
    srv.listings[0].status = "published";

    await click(inCard("d1", "Publish"));

    expect(srv.publishes).toHaveLength(0);
    expect(page()).toContain("isn't a draft any more");
  });

  // The run counts its drafts before it asks, and the grid's copy of a card
  // whose blocker was fixed in the same tap is still the blocked one: the
  // question said "still blocked by a field eBay requires" about a price
  // the seller had just typed, and left that draft out.
  it("counts a price typed into a blocked card in the same tap as Publish selected", async () => {
    const srv = makeServer([
      draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Pyrex Butterprint Bowl", { price: null }),
    ]);
    await mount(srv);
    for (const box of host.querySelectorAll('input[aria-label^="Select "]')) await click(box);

    type(priceBox("d2"), "30");
    await click([...host.querySelectorAll("button")]
      .find((b) => (b.textContent || "").startsWith("Publish selected (2)")));

    expect(srv.patches).toEqual([{ price: 30 }]);
    expect(dialogText()).toContain("Publish 2 drafts live?");
    expect(dialogText()).not.toContain("still blocked");
    await click(dialogButton("Publish live"));
    await settle(6);

    expect(srv.publishes.map((p) => [p.session_id, p.listing.price]).sort())
      .toEqual([["d1", 45], ["d2", 30]]);
  });

  it("sends each draft of a run as it stands at its turn", async () => {
    const srv = makeServer([
      draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Pyrex Butterprint Bowl"),
    ]);
    await mount(srv);
    for (const box of host.querySelectorAll('input[aria-label^="Select "]')) await click(box);
    const first = deferred();
    srv.publishGate = first;
    await click([...host.querySelectorAll("button")]
      .find((b) => (b.textContent || "").startsWith("Publish selected (2)")));
    await click(dialogButton("Publish live"));
    expect(srv.publishes).toHaveLength(1);

    // While the first is publishing, the second changes on the server (an
    // edit from the editor on another device, say).
    srv.listings.find((l) => l.id !== srv.publishes[0].session_id).listing.price = 19.99;
    await act(async () => { first.resolve(); });
    await settle(6);

    expect(srv.publishes).toHaveLength(2);
    expect(srv.publishes[1].listing.price).toBe(19.99);
  });
});

describe("what the publish question says", () => {
  it("says the price an auction opens at", async () => {
    const srv = makeServer([draft("d1", "Brass Candlesticks",
      { listing_format: "AUCTION", auction_start_price: 9.99 })]);
    await mount(srv);

    await click(inCard("d1", "Publish"));

    expect(dialogText()).toContain("bidding opening at $9.99");
  });

  it("says when the AI wasn't sure what the item is", async () => {
    const srv = makeServer([draft("d1", "Brass thing", { ai_confidence: "low" })]);
    await mount(srv);

    await click(inCard("d1", "Publish"));

    expect(dialogText()).toContain("The AI wasn't sure what this item is");
    // Still the seller's call: the same "Publish live" as any other draft.
    expect(dialogButton("Publish live")).toBeTruthy();
  });

  it("offers a run only the drafts the AI was sure about, and names the rest", async () => {
    const srv = makeServer([
      draft("d1", "Levi's 501 Jeans", { ai_confidence: "high" }),
      draft("d2", "Brass thing", { ai_confidence: "low" }),
      draft("d3", "Pyrex Butterprint Bowl"),
    ]);
    await mount(srv);
    for (const box of host.querySelectorAll('input[aria-label^="Select "]')) await click(box);
    await click([...host.querySelectorAll("button")]
      .find((b) => (b.textContent || "").startsWith("Publish selected (3)")));

    expect(dialogText()).toContain("Publish 2 of these 3 drafts live?");
    expect(dialogText()).toContain("“Brass thing”");
    expect(dialogButton("Review first")).toBeTruthy();
    await click(dialogButton("Publish 2"));
    await settle(6);

    // The two the AI was sure of went; the unsure one stayed, still ticked,
    // and the summary says so rather than counting it as nothing.
    expect(srv.publishes.map((p) => p.session_id).sort()).toEqual(["d1", "d3"]);
    expect(page()).toContain("Kept 1 the AI wasn't sure about as a draft");
    expect(app.draftSelection).toEqual({ d2: true });
  });

  it("publishes nothing when the seller chooses to review the unsure ones first", async () => {
    const srv = makeServer([
      draft("d1", "Levi's 501 Jeans"),
      draft("d2", "Brass thing", { ai_confidence: "low" }),
    ]);
    await mount(srv);
    for (const box of host.querySelectorAll('input[aria-label^="Select "]')) await click(box);
    await click([...host.querySelectorAll("button")]
      .find((b) => (b.textContent || "").startsWith("Publish selected (2)")));
    await click(dialogButton("Review first"));

    expect(srv.publishes).toHaveLength(0);
    expect(app.draftSelection).toEqual({ d1: true, d2: true });
  });

  it("names the drafts a run is about to publish", async () => {
    const srv = makeServer([
      draft("d1", "Carhartt Detroit Jacket Blanket Lined"),
      draft("d2", "Pyrex Butterprint 403 Mixing Bowl"),
      draft("d3", "Levi's 501 Jeans"),
      draft("d4", "Brass Candlesticks"),
    ]);
    await mount(srv);
    for (const box of host.querySelectorAll('input[aria-label^="Select "]')) await click(box);
    await click([...host.querySelectorAll("button")]
      .find((b) => (b.textContent || "").startsWith("Publish selected (4)")));

    expect(dialogText()).toMatch(/Each goes straight to your eBay store: “.+”, “.+” and 2 more\./);
  });
});
