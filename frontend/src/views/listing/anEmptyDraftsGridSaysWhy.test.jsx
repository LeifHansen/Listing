/* An empty drafts grid says why it is empty.
 *
 * A search on the List tab that matched none of the seller's drafts took the
 * whole Drafts section away, heading and all, as if the drafts had gone. It
 * now says that the search matched nothing, with the empty-search art. And a
 * screen that mounts the grid whether or not there are drafts can ask for the
 * empty state (`emptyState`): the empty-drafts art and a sentence, rather
 * than a blank where the drafts go.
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

function answer(body) {
  return Promise.resolve({
    ok: true, status: 200, statusText: "",
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const draft = (id, title) => ({
  id, status: "draft", updated_at: "2026-03-09T00:00:00Z",
  listing: { title, price: 45, currency: "USD", images: ["a.jpg"] },
});

let host;
let root;

async function mount(listings, element) {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const path = String(url);
    if (path.startsWith("/api/listings")) {
      return answer({ authed: true, db: { configured: true, connected: true }, listings });
    }
    const key = Object.keys(BASE).find((k) => path.startsWith(k));
    return answer(key ? BASE[key] : {});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider>{element}</AppProvider></ToastProvider>);
  });
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

const art = () => host.querySelector("img")?.getAttribute("src") || "";

beforeEach(() => { localStorage.clear(); resetDraftWork(); });
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a drafts grid with nothing to show", () => {
  it("says a search matched no draft, instead of taking the section away", async () => {
    await mount([draft("d1", "Levi's 501 Jeans")], <DraftsStrip search="pyrex" />);

    expect(host.textContent).toContain("No drafts match “pyrex”");
    expect(host.textContent).toContain("clear the search");
    expect(art()).toContain("empty-search");
    expect(host.querySelector("[data-draft-card]")).toBeNull();
  });

  it("shows the drafts the search does match", async () => {
    await mount([draft("d1", "Levi's 501 Jeans"), draft("d2", "Pyrex Bowl")],
      <DraftsStrip search="pyrex" />);

    expect([...host.querySelectorAll("[data-draft-card]")]
      .map((c) => c.getAttribute("data-draft-card"))).toEqual(["d2"]);
    expect(host.textContent).not.toContain("No drafts match");
  });

  it("draws the empty-drafts art when the screen asks for an empty state", async () => {
    await mount([], <DraftsStrip emptyState />);

    expect(host.textContent).toContain("No drafts yet");
    expect(art()).toContain("empty-drafts");
  });

  it("draws nothing when the screen has its own empty state", async () => {
    await mount([], <DraftsStrip />);

    expect(host.textContent).toBe("");
  });
});
