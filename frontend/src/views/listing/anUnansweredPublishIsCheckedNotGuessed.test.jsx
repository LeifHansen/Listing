/* A publish nobody got an answer to is checked with eBay, not guessed at.
 *
 * When the answer to a publish is lost (eBay slow, the phone between two
 * masts) the listing may well be live. The card went straight back to being
 * a draft with its Publish button armed, and a toast said "may already be
 * live" for a few seconds. A second tap on that button is how a seller lists
 * the same item twice.
 *
 * Pinned here: success is only what the server confirmed. Until it does,
 * the card is held, says "Checking with eBay…" and keeps asking the store;
 * it leaves the grid, saying it was confirmed, once the store shows it live.
 * If the store never does, the card says to look before publishing again,
 * and a second publish has to be asked for in those words.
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

function answer(body) {
  return Promise.resolve({
    ok: true, status: 200, statusText: "",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

// The publish reaches the server, and the server cannot say what eBay did.
function makeServer() {
  const srv = {
    record: {
      id: "d1", status: "draft", updated_at: "2026-03-09T00:00:00Z",
      listing: {
        title: "Enamel Coffee Pot", price: 24.5, currency: "USD", quantity: 1,
        condition: "USED_EXCELLENT", category_id: "11450", images: ["a.jpg"],
        package_weight_lb: 1, package_weight_oz: 0,
      },
    },
    publishes: [],
  };
  // What the store shows a minute later: the listing, live on eBay.
  srv.goLive = () => {
    srv.record.status = "published";
    srv.record.listing = { ...srv.record.listing, ebay_listing_id: "110123456789" };
  };
  srv.fetch = vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (path === "/api/publish") {
      srv.publishes.push(JSON.parse(opts.body));
      return answer({ published: false, outcome_unknown: true });
    }
    if (path.startsWith("/api/save/")) return answer({ ok: true });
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

let host;
let root;

async function mount(srv) {
  vi.stubGlobal("fetch", srv.fetch);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><Screen /></AppProvider></ToastProvider>);
  });
  await tick(10);
}

async function tick(ms) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

const card = () => host.querySelector('[data-draft-card="d1"]');
const publishButton = () => [...card().querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === "Publish");
const statusOf = () => card().querySelector('[role="status"]')?.textContent || "";
const dialogButton = (text) => [...document.querySelectorAll('[role="dialog"] button')]
  .find((b) => (b.textContent || "").trim() === text);
const page = () => document.body.textContent || "";

async function click(el) {
  expect(el, "tried to press something that isn't on screen").toBeTruthy();
  await act(async () => { el.click(); });
  await tick(10);
}

async function publishAndLoseTheAnswer(srv) {
  await mount(srv);
  await click(publishButton());
  await click(dialogButton("Publish live"));
  expect(srv.publishes).toHaveLength(1);
}

beforeEach(() => { localStorage.clear(); resetDraftWork(); vi.useFakeTimers(); });
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a publish whose answer was lost", () => {
  it("holds the card and says it is checking, instead of offering Publish again", async () => {
    const srv = makeServer();
    await publishAndLoseTheAnswer(srv);

    expect(statusOf()).toContain("Checking with eBay");
    expect(publishButton().closest("[inert]")).toBeTruthy();
    expect(page()).toContain("eBay didn't answer in time");
    expect(page()).not.toContain("It's live now");

    // A tap that gets through anyway sends nothing.
    await click(publishButton());
    expect(srv.publishes).toHaveLength(1);
  });

  it("takes the card off the grid once the store shows it live, and says so", async () => {
    const srv = makeServer();
    await publishAndLoseTheAnswer(srv);

    srv.goLive();
    await tick(10_000);
    await tick(10);

    expect(card()).toBeNull();
    expect(page()).toContain("is live — confirmed from your eBay store");
  });

  it("says to look first when the store never shows it, and asks again in those words", async () => {
    const srv = makeServer();
    await publishAndLoseTheAnswer(srv);

    for (let i = 0; i < 12; i += 1) await tick(10_000);
    await tick(10);

    expect(statusOf()).toBe("");
    expect(publishButton().closest("[inert]")).toBeNull();
    expect(card().textContent).toContain("eBay never confirmed the last publish");

    await click(publishButton());
    expect(page()).toContain("Publish it again?");
    expect(page()).toContain("publishing again would list it twice");
    await click(dialogButton("Cancel"));
    expect(srv.publishes).toHaveLength(1);
  });

  it("is still being checked, and then still answered, after the seller leaves and comes back", async () => {
    const srv = makeServer();
    await publishAndLoseTheAnswer(srv);

    await click(host.querySelector("[data-test-switch]"));
    expect(card()).toBeNull();
    await click(host.querySelector("[data-test-switch]"));
    expect(statusOf()).toContain("Checking with eBay");

    await click(host.querySelector("[data-test-switch]"));
    for (let i = 0; i < 12; i += 1) await tick(10_000);
    await click(host.querySelector("[data-test-switch]"));

    expect(card().textContent).toContain("eBay never confirmed the last publish");
  });
});
