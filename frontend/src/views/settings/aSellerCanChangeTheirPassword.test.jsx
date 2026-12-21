/* A signed-in seller can change their password from Account settings.
 *
 * The server could (POST /api/auth/password/change) but the screen held only
 * a placeholder. The change signs every other device out and hands this one
 * a fresh session, which the native app has to keep: its old token is one of
 * the sessions the change just ended.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => []);
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal()),
  storeToken: (t) => { stored.push(t); return Promise.resolve(); },
}));

const { AppProvider } = await import("@/store");
const { ToastProvider } = await import("@/components/ui/Toaster");
const { ChangePasswordCard, changeFailure } = await import("./ChangePasswordCard");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let calls;
let change;   // (body) => reply

function reply(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status, headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  });
}

function respond(url, opts = {}) {
  const path = String(url);
  if (path === "/api/auth/password/change") {
    const body = JSON.parse(opts.body || "{}");
    calls.push(body);
    return change(body);
  }
  if (path.startsWith("/api/auth/me")) return reply({ user: { id: 7, email: "a@example.com" } });
  if (path.startsWith("/api/listings")) return reply({ authed: true, listings: [] });
  if (path.startsWith("/api/tokens")) return reply({ enabled: false, total: 0, packs: [], costs: {} });
  return reply({ detail: "Not found" }, 404);
}

function type(el, value) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

let root;
let host;

async function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<ToastProvider><AppProvider><ChangePasswordCard /></AppProvider></ToastProvider>);
  });
  await wait();
}

async function changeIt(current, next) {
  await act(async () => {
    type(host.querySelector('input[name="current-password"]'), current);
    type(host.querySelector('input[name="new-password"]'), next);
  });
  const form = host.querySelector("form");
  await act(async () => { form.requestSubmit(form.querySelector('button[type="submit"]')); });
  await wait();
  await wait();
}

beforeEach(() => {
  calls = [];
  stored.length = 0;
  change = () => reply({ ok: true, message: "Password changed. Your other devices have been signed out.",
                         user: { id: 7, email: "a@example.com" }, token: "fresh" });
  vi.stubGlobal("fetch", vi.fn((url, opts) => respond(url, opts)));
});
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("changing the password", () => {
  it("sends both, keeps the fresh session, and clears the boxes", async () => {
    await mount();
    await changeIt("the old one", "a new one entirely");
    expect(calls).toEqual([{ current_password: "the old one", new_password: "a new one entirely" }]);
    expect(stored).toEqual(["fresh"]);
    expect(host.querySelector('input[name="current-password"]').value).toBe("");
    expect(host.querySelector('input[name="new-password"]').value).toBe("");
    expect(document.body.textContent).toContain("Your other devices have been signed out");
  });

  it("puts a wrong current password under that field, and keeps the session as it was", async () => {
    change = () => reply({ detail: "That password doesn't match. Try again." }, 403);
    await mount();
    await changeIt("not it", "a new one entirely");
    const current = host.querySelector('input[name="current-password"]');
    expect(current.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("That password doesn't match.");
    expect(stored).toEqual([]);
  });

  it("checks what it can before sending", async () => {
    await mount();
    await changeIt("", "short");
    expect(calls).toEqual([]);
    expect(host.textContent).toContain("Enter your current password.");
    expect(host.textContent).toContain("Use at least 8 characters.");
    await changeIt("same as before", "same as before");
    expect(calls).toEqual([]);
    expect(host.textContent).toContain("Choose a password you haven't been using here.");
  });

  it("never stores an empty token over the one it has", async () => {
    change = () => reply({ ok: true, message: "Password changed.", user: { id: 7, email: "a@example.com" } });
    await mount();
    await changeIt("the old one", "a new one entirely");
    expect(stored).toEqual([]);
  });

  it("says the password is unchanged when the answer never came", () => {
    expect(changeFailure({}).message).toMatch(/hasn't changed/);
    expect(changeFailure({ status: 503 }).message).toMatch(/hasn't changed/);
    expect(changeFailure({ status: 400, message: "Choose a password you haven't been using here." }).field)
      .toBe("next");
  });
});
