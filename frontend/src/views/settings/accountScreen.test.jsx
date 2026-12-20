/* The fifth tab is an Account screen, not a settings page with Log out at
 * the bottom of a folded row.
 *
 * It used to open on a jump bar of eBay's section names, half of it off the
 * side of every phone. The signed-in email was only in a hover tooltip,
 * Log out sat three to five screens down inside a closed "Sign-in and
 * security" row, help was a 12px link to a personal inbox, and the signed
 * out screen offered Log in but no way to make an account.
 *
 * Now: who is signed in and how each marketplace connection stands, in
 * words, at the top; every section as a row that opens where it is; help,
 * signing out and leaving as rows that are there without opening anything.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { SettingsView } from "@/views/SettingsView";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let routes;

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  });
}

function server(url) {
  const path = String(url);
  const key = Object.keys(routes).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  if (!key) return json({ detail: "Not found" }, 404);
  const answer = routes[key];
  return typeof answer === "function" ? answer() : json(answer);
}

const SIGNED_IN = { user: { id: 7, email: "seller@example.com" } };

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

let root;
let host;
let app;

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <SettingsView />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await wait();
  await wait();
}

const header = () => host.querySelector('[role="region"][aria-label="Your account"]');
const buttons = () => [...host.querySelectorAll("button")];
const button = (text) => buttons().find((b) => (b.textContent || "").trim() === text);
const row = (title) => [...host.querySelectorAll("button[aria-expanded]")]
  .find((b) => (b.textContent || "").includes(title));

beforeEach(() => {
  localStorage.clear();
  routes = {
    "/api/auth/me": SIGNED_IN,
    "/api/ebay/status": { connected: true, username: "seller_name_here", oauth_ready: true },
    "/api/marketplaces": { marketplaces: [] },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/notifications": { notifications: [], unread: 0, checked: true },
    "/api/prefs": { prefs: {} },
  };
  vi.stubGlobal("fetch", vi.fn(server));
});
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the top of the Account tab", () => {
  it("says who is signed in, as text on the screen", async () => {
    await mount();
    expect(header()).toBeTruthy();
    expect(header().textContent).toContain("seller@example.com");
    // Not only as a tooltip: the email is the text of an element, not a title.
    const shown = [...header().querySelectorAll("p")]
      .some((p) => p.textContent.trim() === "seller@example.com");
    expect(shown).toBe(true);
  });

  it("says how the eBay connection stands, in words", async () => {
    await mount();
    expect(header().textContent).toContain("Connected as seller_name_here");
  });

  it("offers to connect eBay when it is not connected", async () => {
    routes["/api/ebay/status"] = { connected: false, oauth_ready: true };
    await mount();
    expect(header().textContent).toContain("Not connected");
    expect([...header().querySelectorAll("button")].map((b) => b.textContent.trim()))
      .toContain("Connect");
  });

  it("does not call eBay unconnected before it has asked", async () => {
    let answer;
    routes["/api/ebay/status"] = () => new Promise((resolve) => {
      answer = () => resolve({
        ok: true, status: 200, headers: { get: () => "application/json" },
        json: () => Promise.resolve({ connected: true, username: "seller_name_here" }),
      });
    });
    await mount();
    expect(header().textContent).toContain("Checking…");
    expect(header().textContent).not.toContain("Not connected");
    await act(async () => { answer(); });
    await wait();
    expect(header().textContent).toContain("Connected as seller_name_here");
  });

  it("names a connected Etsy shop, and leaves the ones not connected to their row", async () => {
    routes["/api/marketplaces"] = { marketplaces: [
      { key: "ebay", label: "eBay", connected: true },
      { key: "etsy", label: "Etsy", connected: true, username: "SomeShop" },
      { key: "depop", label: "Depop", connected: false, coming_soon: true },
    ] };
    await mount();
    expect(header().textContent).toContain("Etsy");
    expect(header().textContent).toContain("Connected as SomeShop");
    expect(header().textContent).not.toContain("Depop");
  });

  it("carries the AI token balance when tokens are on", async () => {
    routes["/api/tokens"] = { enabled: true, total: 4, packs: [], costs: {} };
    await mount();
    expect(header().textContent).toContain("AI tokens: 4");
    expect(header().textContent).toContain("Running low");
    const balance = [...header().querySelectorAll("button")]
      .find((b) => b.textContent.includes("AI tokens"));
    await act(async () => { balance.click(); });
    expect(app.tokensOpen).toBe(true);
  });
});

describe("the rows", () => {
  it("has Log out on the screen without opening anything", async () => {
    await mount();
    const logOut = buttons().find((b) => /^Log out/.test((b.textContent || "").trim()));
    expect(logOut).toBeTruthy();
    expect(logOut.closest("[hidden]")).toBeNull();
    expect(button("Delete my account") || buttons().find((b) => b.textContent.includes("Delete my account")))
      .toBeTruthy();
  });

  it("logs out from that row", async () => {
    routes["/api/auth/logout"] = { ok: true };
    await mount();
    const logOut = buttons().find((b) => /^Log out/.test((b.textContent || "").trim()));
    await act(async () => { logOut.click(); });
    await wait();
    await wait();
    expect(app.user).toBeFalsy();
  });

  it("makes each section a row that opens where it is", async () => {
    await mount();
    for (const title of ["Selling defaults", "Shipping", "Returns & payment", "eBay account"]) {
      const r = row(title);
      expect(r, title).toBeTruthy();
      expect(r.getAttribute("aria-expanded")).toBe("false");
    }
    const shipping = row("Shipping");
    await act(async () => { shipping.click(); });
    expect(shipping.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(shipping.getAttribute("aria-controls"));
    expect(panel).toBeTruthy();
    expect(panel.className).not.toMatch(/max-desk:hidden/);
  });

  it("gives the support address as text, a mail link and a copy button", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await mount();
    const help = row("Help & support");
    expect(help.textContent).toContain("support@thryftshop.com");
    await act(async () => { help.click(); });
    await wait();
    const mail = host.querySelector('a[href^="mailto:"]');
    expect(mail.getAttribute("href")).toMatch(/^mailto:support@thryftshop\.com/);
    await act(async () => { button("Copy address").click(); });
    expect(writeText).toHaveBeenCalledWith("support@thryftshop.com");
    // Every mail link on the screen goes to the product's own inbox.
    for (const a of host.querySelectorAll('a[href^="mailto:"]')) {
      expect(a.getAttribute("href")).toMatch(/^mailto:[^?]+@thryftshop\.com/);
    }
  });

  it("links the privacy policy, the terms and the about page as rows", async () => {
    await mount();
    const links = [...host.querySelectorAll("a")].map((a) => a.textContent.trim());
    expect(links).toEqual(expect.arrayContaining(["Privacy policy", "Terms of service", "About Thryft Shop"]));
  });
});

describe("signed out", () => {
  it("says what an account is for and offers both Log in and Create account", async () => {
    routes["/api/auth/me"] = { user: null };
    await mount();
    expect(host.textContent).toContain("Account & settings");
    expect(host.textContent).toMatch(/An account keeps your listings/);
    expect(button("Log in")).toBeTruthy();
    expect(button("Create account")).toBeTruthy();
    // Help and the policies are still there.
    expect(row("Help & support")).toBeTruthy();
    expect([...host.querySelectorAll("a")].map((a) => a.textContent.trim()))
      .toContain("Privacy policy");
  });

  it("opens the sign-in dialog in the mode that was pressed", async () => {
    routes["/api/auth/me"] = { user: null };
    await mount();
    await act(async () => { button("Create account").click(); });
    expect(app.authOpen).toBe(true);
    expect(app.authMode).toBe("signup");
    await act(async () => { app.setAuthOpen(false); });
    await act(async () => { button("Log in").click(); });
    expect(app.authOpen).toBe(true);
    expect(app.authMode).toBe("login");
  });
});
