/* A seller who forgot their password gets back in.
 *
 * There was no way to: the server could email a single-use reset link, but
 * nothing in the app asked for one, and nothing opened the link it sent.
 * Log in now has "Forgot password?", and the link (/?reset=1#token=...)
 * opens "Choose a new password", which signs this device in once it is set.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { AuthDialog, forgotFailure } from "@/components/AuthDialog";
import { PasswordResetDialog, resetFailure } from "@/components/PasswordResetDialog";
import { captureResetLink, forgetResetLink, resetLinkToken } from "@/lib/resetLink";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TOKEN = "b".repeat(43);
const SAME_WORDS = "If there's a Thryft Shop account for that address, we've emailed a link "
  + "to reset the password. It works once and expires in 30 minutes.";

let calls;
let answers;     // path -> (body) => reply

function reply(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status, headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
  });
}

function respond(url, opts = {}) {
  const path = String(url);
  if (answers[path]) {
    const body = JSON.parse(opts.body || "{}");
    calls.push({ path, body });
    return answers[path](body);
  }
  if (path.startsWith("/api/auth/me")) return reply({ user: null });
  if (path.startsWith("/api/listings")) return reply({ authed: false, listings: [] });
  if (path.startsWith("/api/tokens")) return reply({ enabled: false, total: 0, packs: [], costs: {} });
  return reply({ detail: "Not found" }, 404);
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

function type(el, value) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const wait = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const dialog = () => document.querySelector('[role="dialog"]');
const button = (label) => [...document.querySelectorAll("button")]
  .find((b) => b.textContent.trim() === label);

let root;
let app;

async function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <AuthDialog />
          <PasswordResetDialog />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await wait(40);
}

async function submit() {
  const form = dialog().querySelector("form");
  await act(async () => { form.requestSubmit(form.querySelector('button[type="submit"]')); });
  await wait();
  await wait();
}

beforeEach(() => {
  calls = [];
  app = null;
  answers = {
    "/api/auth/password/forgot": () => reply({ ok: true, message: SAME_WORDS }),
    "/api/auth/password/reset": () => reply({
      ok: true, message: "Password updated. You're signed in, and every other device has been signed out.",
      user: { id: 7, email: "a@example.com" },
    }),
  };
  vi.stubGlobal("fetch", vi.fn((url, opts) => respond(url, opts)));
});
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  root = null;
  forgetResetLink();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("forgot password", () => {
  async function toForgot() {
    await mount();
    await act(async () => { app.setAuthMode("login"); app.setAuthOpen(true); });
    await wait(40);
    await act(async () => { button("Forgot password?").click(); });
    await wait();
  }

  it("is offered on Log in, and not on Sign up", async () => {
    await mount();
    await act(async () => { app.setAuthMode("signup"); app.setAuthOpen(true); });
    await wait(40);
    expect(button("Forgot password?")).toBeFalsy();
    await act(async () => { app.setAuthMode("login"); });
    expect(button("Forgot password?")).toBeTruthy();
  });

  it("asks for a link and says the server's words, which never say whether there is an account", async () => {
    await toForgot();
    expect(dialog().textContent).toContain("Reset your password");
    await act(async () => { type(dialog().querySelector('input[name="email"]'), " a@example.com "); });
    await submit();
    expect(calls).toEqual([{ path: "/api/auth/password/forgot", body: { email: "a@example.com" } }]);
    const status = dialog().querySelector('[role="status"]');
    expect(status.textContent).toBe(SAME_WORDS);
  });

  it("says what to fix before sending anything", async () => {
    await toForgot();
    await submit();
    expect(calls).toEqual([]);
    expect(dialog().textContent).toContain("Enter your email address.");
  });

  it("passes on where to write when this server cannot send mail", async () => {
    answers["/api/auth/password/forgot"] = () => reply({
      code: "mail_not_configured",
      detail: "Password reset by email isn't set up on this server yet. Write to help@example.com and we'll help you get back in.",
    }, 503);
    await toForgot();
    await act(async () => { type(dialog().querySelector('input[name="email"]'), "a@example.com"); });
    await submit();
    expect(dialog().querySelector('[role="alert"]').textContent).toContain("Write to help@example.com");
  });

  it("goes back to Log in", async () => {
    await toForgot();
    await act(async () => { button("Back to log in").click(); });
    expect(dialog().querySelector('[role="tablist"]')).toBeTruthy();
    expect(button("Log in")).toBeTruthy();
  });

  it("opens on Log in next time, not halfway through the reset", async () => {
    await toForgot();
    await act(async () => { dialog().querySelector('button[aria-label="Close"]').click(); });
    await wait(300);
    expect(app.authMode).toBe("login");
    await act(async () => { app.setAuthOpen(true); });
    await wait(40);
    expect(button("Forgot password?")).toBeTruthy();
  });

  it("maps refusals to words a seller can act on", () => {
    expect(forgotFailure({}).message).toMatch(/couldn't reach/);
    expect(forgotFailure({ status: 429 }).message).toMatch(/Too many tries/);
    expect(forgotFailure({ status: 400, message: "Accounts require a database (set DATABASE_URL)." }).message)
      .not.toMatch(/DATABASE_URL/);
    expect(forgotFailure({ status: 400, message: "Enter a valid email address." }).field).toBe("email");
  });
});

describe("the link from the email", () => {
  async function arrive(token = TOKEN) {
    window.history.replaceState(window.history.state, "", `/?reset=1#token=${token}`);
    captureResetLink();
    await mount();
  }

  it("opens Choose a new password, with the token gone from the address", async () => {
    await arrive();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("");
    expect(dialog().textContent).toContain("Choose a new password");
  });

  it("sets the password, signs this device in, and lets the link go", async () => {
    await arrive();
    await act(async () => { type(dialog().querySelector('input[name="new-password"]'), "a brand new one"); });
    await submit();
    expect(calls).toEqual([{ path: "/api/auth/password/reset",
                             body: { token: TOKEN, password: "a brand new one" } }]);
    expect(app.user?.email).toBe("a@example.com");
    expect(resetLinkToken()).toBeNull();
    expect(document.body.textContent).toContain("Password updated");
  });

  it("refuses a short password here, without spending the link", async () => {
    await arrive();
    await act(async () => { type(dialog().querySelector('input[name="new-password"]'), "short"); });
    await submit();
    expect(calls).toEqual([]);
    expect(dialog().textContent).toContain("Use at least 8 characters.");
  });

  it("offers a new link when this one is spent or expired", async () => {
    answers["/api/auth/password/reset"] = () => reply({
      detail: "That reset link has expired or was already used. Request a new one.",
    }, 400);
    await arrive();
    await act(async () => { type(dialog().querySelector('input[name="new-password"]'), "a brand new one"); });
    await submit();
    expect(dialog().querySelector('[role="alert"]').textContent).toContain("expired or was already used");
    await act(async () => { button("Email me a new link").click(); });
    await wait(300);
    expect(app.authOpen).toBe(true);
    expect(app.authMode).toBe("forgot");
    expect(resetLinkToken()).toBeNull();
  });

  it("says so at once for a link that arrived without its token", async () => {
    window.history.replaceState(window.history.state, "", "/?reset=1");
    captureResetLink();
    await mount();
    expect(dialog().textContent).toContain("didn't come through whole");
    expect(button("Email me a new link")).toBeTruthy();
  });

  it("puts a password the server refuses under the field", () => {
    expect(resetFailure({ status: 400, message: "That password is too common." }).field).toBe("password");
    expect(resetFailure({ status: 400, message: "That reset link has expired or was already used." }).dead).toBe(true);
  });
});
