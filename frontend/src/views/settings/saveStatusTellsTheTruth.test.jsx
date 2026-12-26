/* What the Account screen says after a setting is changed, and what its
 * Retry sends.
 *
 * A switch that saves itself snaps back when the save fails. Its "Try
 * again" used to re-send the position it had snapped back TO -- the old
 * setting -- which the server accepted, so the seller read "Saved" beside
 * a switch still in the position they had just tried to leave. The pricing
 * strategy had no retry at all, a request whose answer never came back was
 * reported as a failure it may not have been, and Return in a typed field
 * (the ship-from ZIP, the offer limits) did nothing.
 *
 * Pinned here: Retry sends what the seller asked for; "Couldn't save" is
 * said only for a refusal, and a lost answer is called what it is; Retry is
 * a real button outside the announcement; Return saves a card, once.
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
let writes;
// What the next write to a path does: a function (init) => response, used
// once each, in order; when none is queued the write succeeds.
let answers;

function server(url, init) {
  const path = String(url);
  const method = (init?.method || "GET").toUpperCase();
  if (method !== "GET") {
    const body = init?.body ? JSON.parse(init.body) : null;
    writes.push({ path, method, body });
    const queue = answers[path.split("?")[0]];
    const next = queue && queue.shift();
    if (next) return next(body);
    if (path.startsWith("/api/prefs")) return json({ ok: true, prefs: body });
    return json({ ok: true });
  }
  const key = Object.keys(routes).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  if (!key) return json({ detail: "Not found" }, 404);
  const answer = routes[key];
  return typeof answer === "function" ? answer() : json(answer);
}

const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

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

const switchFor = (label) => [...host.querySelectorAll("label")]
  .find((l) => (l.textContent || "").includes(label))
  ?.querySelector("input[type=checkbox]");
const buttonNamed = (name) => [...host.querySelectorAll("button")]
  .find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim() === name);
const statuses = () => [...host.querySelectorAll('[role="status"]')];
const statusSaying = (re) => statuses().find((s) => re.test(s.textContent || ""));

beforeEach(() => {
  localStorage.clear();
  writes = [];
  answers = {};
  routes = {
    "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
    "/api/health": { anthropic_configured: true, ebay_configured: true },
    "/api/ebay/status": { connected: false },
    "/api/notifications": { notifications: [], unread: 0, checked: true },
    "/api/marketplaces": { marketplaces: [] },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/account/summary": { listings: 0 },
    "/api/prefs": { prefs: { allow_offers: 0, pricing_strategy: "median" } },
  };
  vi.stubGlobal("fetch", vi.fn(server));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

describe("a setting that saves itself", () => {
  it("retries the setting the seller asked for, not the one the switch snapped back to", async () => {
    answers["/api/prefs"] = [() => json({ detail: "The database is busy." }, 500)];
    await mount();

    await act(async () => { switchFor("Allow offers on new listings").click(); });
    await wait();

    expect(writes.at(-1).body).toEqual({ allow_offers: 1 });
    // Refused: the switch is back where the account is, and the reason and
    // a way to send it again are beside it.
    expect(switchFor("Allow offers on new listings").checked).toBe(false);
    const said = statusSaying(/Couldn’t save/);
    expect(said?.textContent).toMatch(/Couldn’t save — The database is busy\./);
    const retry = buttonNamed("Retry");
    expect(retry).toBeTruthy();
    expect(retry.getAttribute("type")).toBe("button");
    // The announcement is the sentence, not "… Retry, button".
    expect(said.contains(retry)).toBe(false);

    await act(async () => { retry.click(); });
    await wait();

    expect(writes.at(-1)).toMatchObject({ method: "PATCH", body: { allow_offers: 1 } });
    expect(switchFor("Allow offers on new listings").checked).toBe(true);
    expect(statusSaying(/Saved/)).toBeTruthy();
    expect(buttonNamed("Retry")).toBeUndefined();
  });

  it("says a save may not have gone through when the answer never came back, and Retry sends it again", async () => {
    answers["/api/prefs"] = [() => Promise.reject(new TypeError("Failed to fetch"))];
    await mount();

    await act(async () => { switchFor("Allow offers on new listings").click(); });
    await wait();

    const text = host.textContent;
    expect(text).toMatch(/The connection dropped, so this may not have saved\./);
    // Not called a failure it may not have been, and not told to "check
    // before trying again": sending an on/off setting twice is harmless.
    expect(text).not.toMatch(/Couldn’t save/);
    expect(text).not.toMatch(/Check before trying again/);

    await act(async () => { buttonNamed("Retry").click(); });
    await wait();
    expect(writes.at(-1).body).toEqual({ allow_offers: 1 });
    expect(statusSaying(/Saved/)).toBeTruthy();
  });

  it("gives the pricing strategy a Retry that sends the strategy picked", async () => {
    answers["/api/prefs"] = [() => json({ detail: "The database is busy." }, 500)];
    await mount();

    const quickFlip = [...host.querySelectorAll('[role="radio"]')]
      .find((b) => b.textContent.trim() === "Quick Flip");
    await act(async () => { quickFlip.click(); });
    await wait();

    expect(statusSaying(/Couldn’t save — The database is busy\./)).toBeTruthy();
    await act(async () => { buttonNamed("Retry").click(); });
    await wait();

    expect(writes.at(-1).body).toEqual({ pricing_strategy: "quick_flip" });
    expect(statusSaying(/Saved/)).toBeTruthy();
  });
});

describe("a card of typed fields", () => {
  it("saves the ship-from ZIP when Return is pressed in it, once", async () => {
    routes["/api/ebay/status"] = { connected: true, username: "seller_name_here", oauth_ready: true };
    routes["/api/ebay/policies"] = {
      policies: { fulfillment: [{ id: "fp-1", name: "Standard", handling_days: 1 }], payment: [], return: [] },
      selected: { fulfillment_policy_id: "fp-1" },
      ship_from_postal: "90210", location_set: true,
    };
    routes["/api/ebay/account-overview"] = { connected: true, programs_known: false, programs: [] };
    await mount();

    const zip = host.querySelector('input[name="postal-code"]');
    expect(zip).toBeTruthy();
    expect(zip.getAttribute("autocomplete")).toBe("postal-code");
    expect(zip.getAttribute("inputmode")).toBe("numeric");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(zip, "10001");
      zip.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Return in a lone field submits its form; that is what a phone's Done
    // key does. Two presses while the first is on its way send one save.
    expect(zip.form).toBeTruthy();
    await act(async () => { zip.form.requestSubmit(); zip.form.requestSubmit(); });
    await wait();

    const zipWrites = writes.filter((w) => w.path === "/api/ebay/policies" && w.body?.ship_from_postal != null);
    expect(zipWrites).toEqual([{ path: "/api/ebay/policies", method: "POST", body: { ship_from_postal: "10001" } }]);
    expect(statusSaying(/Saved/)).toBeTruthy();
  });

  it("does not send offer limits the server would refuse, by button or by Return", async () => {
    routes["/api/prefs"] = { prefs: { allow_offers: 1, pricing_strategy: "median" } };
    await mount();

    const accept = host.querySelector('input[name="best_offer_auto_accept_pct"]');
    const decline = host.querySelector('input[name="best_offer_auto_decline_pct"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    await act(async () => {
      setter.call(accept, "60");
      accept.dispatchEvent(new Event("input", { bubbles: true }));
      setter.call(decline, "80");
      decline.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(buttonNamed("Save offer limits").disabled).toBe(true);
    await act(async () => { accept.form.requestSubmit(); });
    await wait();
    expect(writes.filter((w) => w.path === "/api/prefs")).toEqual([]);

    await act(async () => {
      setter.call(decline, "40");
      decline.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { decline.form.requestSubmit(); });
    await wait();
    expect(writes.filter((w) => w.path === "/api/prefs").map((w) => w.body)).toEqual([
      { best_offer_auto_accept_pct: 60, best_offer_auto_decline_pct: 40 },
    ]);
  });
});
