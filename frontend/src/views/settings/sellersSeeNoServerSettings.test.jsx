/* A seller never reads the name of a server setting on the Account screen.
 *
 * When this copy of the app could not connect eBay or Etsy, the screen said
 * "“Sign in with eBay” isn’t set up on the server" and listed what was
 * missing by its variable names (EBAY_CLIENT_ID, EBAY_CLIENT_SECRET,
 * EBAY_RUNAME). Background removal was "not available on this server", and
 * what Test mode means was a hover tooltip about Photoroom's test key. A
 * seller can do nothing with any of it, and a reviewer who meets it sees an
 * unfinished product.
 *
 * Pinned here: a seller is told connecting isn't available, what that means
 * for them, and where to ask; the setting names are shown to a superadmin
 * only; what Test mode does to their photos is said in words they can see.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { SettingsView } from "@/views/SettingsView";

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

const wait = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

let root;
let host;

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <SettingsView />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await wait();
  await wait();
}

async function openRow(title) {
  const row = [...host.querySelectorAll("button[aria-expanded]")]
    .find((b) => (b.textContent || "").includes(title));
  expect(row).toBeTruthy();
  await act(async () => { row.click(); });
  await wait();
}

// The words a server setting is named by, and the server talk around them.
const OPERATOR_TEXT = /EBAY_|ETSY_|_KEY|_SECRET|DATABASE_URL|on the server|on this server|test key/i;

beforeEach(() => {
  localStorage.clear();
  routes = {
    "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
    "/api/health": { anthropic_configured: true, ebay_configured: false },
    "/api/ebay/status": {
      connected: false, oauth_ready: false,
      oauth_missing: ["EBAY_CLIENT_ID", "EBAY_RUNAME"],
    },
    "/api/notifications": { notifications: [], unread: 0, checked: true },
    "/api/marketplaces": { marketplaces: [
      { key: "ebay", label: "eBay", connected: false },
      { key: "etsy", label: "Etsy", connected: false, oauth_ready: false,
        coming_soon: false, oauth_missing: ["ETSY_KEYSTRING", "ETSY_SHARED_SECRET"] },
    ] },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/account/summary": { listings: 0 },
    "/api/prefs": { prefs: {} },
    "/api/bg-removal/status": { available: true, active: true, sandbox: true,
                                needs_activation: true, used: 0, limit: 0 },
  };
  vi.stubGlobal("fetch", vi.fn(server));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

describe("the Account screen, to a seller", () => {
  it("says connecting eBay isn't available, what that means and where to ask, without naming a server setting", async () => {
    await mount();

    const text = host.textContent;
    expect(text).toMatch(/Connecting eBay isn’t available right now/);
    expect(text).toMatch(/nothing you publish goes live on eBay/);
    const ask = host.querySelector('a[href^="mailto:support@thryftshop.com"]');
    expect(ask).toBeTruthy();
    expect(text).not.toMatch(OPERATOR_TEXT);
    expect(host.querySelector("code")).toBeNull();
  });

  it("says the same of a cross-posting marketplace", async () => {
    await mount();
    await openRow("Cross-posting marketplaces");

    const text = host.textContent;
    expect(text).toMatch(/Connecting Etsy isn’t available right now/);
    expect(text).toMatch(/can’t be cross-posted to Etsy/);
    expect(text).not.toMatch(OPERATOR_TEXT);
  });

  it("says what Test mode does to photos where a phone can read it", async () => {
    await mount();
    await openRow("Background removal");

    const text = host.textContent;
    expect(text).toMatch(/Test mode/);
    expect(text).toMatch(/Cutouts come back with a watermark/);
    expect(text).not.toMatch(OPERATOR_TEXT);
    expect(host.querySelector("[title]")).toBeNull();
  });
});

describe("the Account screen, to a superadmin", () => {
  it("names the missing server settings, on a line of their own", async () => {
    routes["/api/auth/me"] = { user: { id: 1, email: "owner@example.com", role: "superadmin" } };
    await mount();

    const admin = host.querySelector("[data-admin-only]");
    expect(admin?.textContent).toMatch(/EBAY_CLIENT_ID, EBAY_RUNAME/);
    await openRow("Cross-posting marketplaces");
    expect(host.textContent).toMatch(/ETSY_KEYSTRING, ETSY_SHARED_SECRET/);
  });
});
