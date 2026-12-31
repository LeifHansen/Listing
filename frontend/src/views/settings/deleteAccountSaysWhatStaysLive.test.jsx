/* The delete dialog always says what stays live, and what goes.
 *
 * It used to warn only when it had counted live listings, or could not
 * count them. A counted zero -- which only covers what this app tracks as
 * live -- said nothing about eBay at all, nothing named Etsy or Depop when
 * they were connected, nothing said that orders and buyer messages carry on
 * there, bought tokens went unmentioned, and a refused password was a bare
 * paragraph nobody heard.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { DeleteAccountCard } from "@/views/settings/DeleteAccountCard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let routes;
let deletes;

function json(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  });
}

function server(url, init) {
  const path = String(url);
  if (path.startsWith("/api/account/delete")) {
    deletes.push(JSON.parse(init.body));
    return routes.delete();
  }
  const key = Object.keys(routes).filter((k) => k.startsWith("/")).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  return key ? json(routes[key]) : json({ detail: "Not found" }, 404);
}

const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const dialog = () => document.querySelector('[role="dialog"]');
const button = (scope, text) => [...scope.querySelectorAll("button")]
  .find((b) => (b.textContent || "").trim() === text);

let root;

async function openDelete() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <DeleteAccountCard />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await wait();
  await wait();
  await act(async () => { button(host, "Delete my account").click(); });
  await wait();
  await wait(40);
  return host;
}

function typePassword(value) {
  const input = dialog().querySelector('input[type="password"]');
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return input;
}

beforeEach(() => {
  deletes = [];
  routes = {
    "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
    "/api/ebay/status": { connected: true, username: "seller_name_here" },
    "/api/marketplaces": { marketplaces: [] },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/notifications": { notifications: [], unread: 0, checked: true },
    "/api/account/summary": { counted: true, listings: 3, live_listings: 0, ebay_connected: true },
    delete: () => json({ ok: true, deleted_listings: 3 }),
  };
  vi.stubGlobal("fetch", vi.fn(server));
});
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the delete-account dialog", () => {
  it("says listings stay live on eBay even when it counted none live", async () => {
    await openDelete();
    const text = dialog().textContent;
    expect(text).toMatch(/doesn.t end anything on eBay/);
    expect(text).toMatch(/stays live on eBay/i);
    expect(text).toMatch(/Orders and buyer messages stay in your marketplace account/);
    expect(text).toMatch(/can.t be undone/);
    // What goes, in words.
    expect(text).toMatch(/What.s deleted/);
    expect(text).toMatch(/Your listings and drafts, and every photo on them/);
    expect(text).toMatch(/Your connection to eBay/);
    expect(text).toMatch(/Your settings and selling defaults/);
    // And what to do on eBay's side.
    expect(text).toMatch(/revoke this app.s access in your eBay account settings/);
  });

  it("names Etsy and Depop when they are connected", async () => {
    routes["/api/marketplaces"] = { marketplaces: [
      { key: "ebay", label: "eBay", connected: true },
      { key: "etsy", label: "Etsy", connected: true },
      { key: "depop", label: "Depop", connected: false },
    ] };
    await openDelete();
    const text = dialog().textContent;
    expect(text).toMatch(/doesn.t end anything on eBay or Etsy\./);
    expect(text).toMatch(/stays live on eBay and Etsy/);
    expect(text).toMatch(/Your connection to eBay and Etsy/);
    expect(text).toMatch(/marketplace accounts too/);
    expect(text).not.toMatch(/Depop/);
  });

  it("says bought tokens go with the account when tokens are in use", async () => {
    routes["/api/tokens"] = { enabled: true, total: 60, purchased: 40, packs: [], costs: {} };
    await openDelete();
    expect(dialog().textContent).toMatch(/Your AI tokens, including the 40 you bought/);
  });

  it("still warns, without numbers, when nothing could be counted", async () => {
    routes["/api/account/summary"] = { counted: false };
    await openDelete();
    const text = dialog().textContent;
    expect(text).toMatch(/stays live on eBay/i);
    expect(text).toMatch(/couldn.t check how many of your listings are live/);
    expect(text).not.toMatch(/\d+ listings? and every photo/i);
  });

  it("names a counted live number and offers the way to them", async () => {
    routes["/api/account/summary"] = { counted: true, listings: 9, live_listings: 4, ebay_connected: true };
    await openDelete();
    expect(dialog().textContent).toMatch(/4 of your listings are live on eBay right now/);
    expect(button(dialog(), "View my live listings")).toBeTruthy();
  });

  it("announces a refused password under the field and keeps the dialog open", async () => {
    routes.delete = () => json({ detail: "That password doesn't match. Try again." }, 401);
    await openDelete();
    const remove = button(dialog(), "Delete permanently");
    expect(remove.disabled).toBe(true);
    let input;
    await act(async () => { input = typePassword("wrong one"); });
    expect(remove.disabled).toBe(false);
    await act(async () => { dialog().querySelector("form").requestSubmit(remove); });
    await wait();
    await wait();
    expect(deletes).toEqual([{ password: "wrong one" }]);
    expect(dialog()).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const said = input.getAttribute("aria-describedby").split(/\s+/)
      .map((id) => document.getElementById(id));
    const alert = said.find((el) => el?.getAttribute("role") === "alert");
    expect(alert?.textContent.trim()).toBe("That password doesn't match. Try again.");
    expect(document.activeElement).toBe(input);
  });

  it("sends the delete once, however it is asked twice", async () => {
    let release;
    routes.delete = () => new Promise((resolve) => {
      release = () => resolve(json({ ok: true, deleted_listings: 3 }));
    });
    await openDelete();
    await act(async () => { typePassword("correct horse"); });
    const form = dialog().querySelector("form");
    await act(async () => {
      form.requestSubmit();
      form.requestSubmit();
    });
    expect(deletes).toHaveLength(1);
    await act(async () => { release(); });
    await wait();
    expect(deletes).toHaveLength(1);
  });
});
