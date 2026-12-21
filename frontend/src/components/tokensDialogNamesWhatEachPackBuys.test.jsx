/* Each token pack's button says what it buys.
 *
 * The packs were four small buttons whose only text was a price, so a
 * screen reader heard "$4.99, button", "$19.99, button" with nothing to say
 * how many tokens each one bought; the pack size was in a separate line the
 * button did not name. Now each is named "Buy 100 tokens for $4.99", which
 * still contains the price it shows (so a voice-control user who says what
 * they see reaches it).
 *
 * What is sold, for how much and when is not this test's business and did
 * not change; the button sizes and ink are checked by the phone legs
 * (scripts/phone/account.mjs), which measure them in a real browser.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { TokensDialog } from "@/components/TokensDialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400,
    status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

let routes;

function server(url) {
  const path = String(url);
  const key = Object.keys(routes).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  if (!key) return json({ detail: "Not found" }, 404);
  return json(routes[key]);
}

function Opener() {
  const { setTokensOpen } = useApp();
  useEffect(() => { setTokensOpen(true); }, [setTokensOpen]);
  return null;
}

const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

let root;
let host;

async function mount() {
  host = document.createElement("div");
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Opener />
          <TokensDialog />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await wait();
  await wait();
}

const dialog = () => document.querySelector('[role="dialog"]');
const named = (name) => [...(dialog()?.querySelectorAll("button") || [])]
  .find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim() === name);

beforeEach(() => {
  localStorage.clear();
  routes = {
    "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
    "/api/health": { anthropic_configured: true },
    "/api/ebay/status": { connected: false },
    "/api/notifications": { notifications: [], unread: 0, checked: true },
    "/api/marketplaces": { marketplaces: [] },
    "/api/listings": { listings: [] },
    "/api/tokens": {
      enabled: true, total: 140, free_remaining: 40, purchased: 100, stripe: true,
      costs: { identify: 2 },
      packs: [
        { id: "starter", label: "Starter", tokens: 100, usd_cents: 499 },
        { id: "seller", label: "Seller", tokens: 500, usd_cents: 1999 },
      ],
    },
  };
  vi.stubGlobal("fetch", vi.fn(server));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the tokens dialog", () => {
  it("names each pack's button for the tokens it buys and the price it shows", async () => {
    await mount();

    const starter = named("Buy 100 tokens for $4.99");
    const seller = named("Buy 500 tokens for $19.99");
    expect(starter).toBeTruthy();
    expect(seller).toBeTruthy();
    // The name contains what the button shows.
    expect(starter.textContent).toContain("$4.99");
    expect(starter.getAttribute("aria-label")).toContain(starter.textContent.trim());
    // No pack button is left named by a bare price.
    expect(named("$4.99")).toBeUndefined();
  });

  it("keeps the activity list behind a real toggle", async () => {
    await mount();

    const toggle = named("Recent activity");
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});
