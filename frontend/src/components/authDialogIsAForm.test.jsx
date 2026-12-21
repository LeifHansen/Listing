/* The log-in dialog is a form, and says what is wrong where it is wrong.
 *
 * It used to be two fields in a div: Enter in the email field did nothing,
 * a password manager never saw a log-in being sent, and every refusal --
 * "A valid email is required" included -- was printed under Password, with
 * focus left on the button. "(min 8 chars)" showed when logging in, the
 * tabs had no panel, and one server refusal named an environment variable.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { AuthDialog, authFailure, checkAuthForm } from "@/components/AuthDialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let calls;
let answer;      // (path, body) => Promise<reply>, for the two auth routes

function reply(body, status = 200) {
  return Promise.resolve({
    ok: status < 400, status, headers: { get: () => null },
    json: () => Promise.resolve(body),
  });
}

function respond(url, opts = {}) {
  const path = String(url);
  if (/\/api\/auth\/(login|signup)/.test(path)) {
    const body = JSON.parse(opts.body || "{}");
    calls.push({ path, body });
    return answer(path, body);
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

const $ = (sel) => document.querySelector(sel);
const dialog = () => $('[role="dialog"]');
const form = () => dialog().querySelector("form");
const emailBox = () => dialog().querySelector('input[name="email"]');
const passwordBox = () => dialog().querySelector('input[name="password"]');
const submitButton = () => form().querySelector('button[type="submit"]');
const tab = (name) => [...dialog().querySelectorAll('[role="tab"]')]
  .find((t) => t.textContent.trim() === name);
const describedBy = (el) => (el.getAttribute("aria-describedby") || "").split(/\s+/)
  .filter(Boolean).map((id) => document.getElementById(id)?.textContent.trim() || "");

let root;
let app;

async function openDialog(mode = "login") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <AuthDialog />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await wait();
  await act(async () => { app.setAuthMode(mode); app.setAuthOpen(true); });
  // The dialog puts focus on its panel a frame after opening; let that pass
  // so it cannot land after the focus a test is checking.
  await wait(40);
}

async function fill(email, password) {
  await act(async () => {
    type(emailBox(), email);
    type(passwordBox(), password);
  });
}

async function send() {
  await act(async () => { form().requestSubmit(submitButton()); });
  await wait();
  await wait();
}

beforeEach(() => {
  calls = [];
  app = null;
  answer = () => reply({ user: { id: 7, email: "a@example.com" }, token: "t" });
  vi.stubGlobal("fetch", vi.fn((url, opts) => respond(url, opts)));
});
afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  root = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the log-in dialog is a form", () => {
  it("holds both fields and a submit button, named for the browser and password managers", async () => {
    await openDialog("login");
    expect(form()).toBeTruthy();
    const email = emailBox();
    expect(email.type).toBe("email");
    expect(email.getAttribute("autocomplete")).toBe("email");
    expect(email.getAttribute("inputmode")).toBe("email");
    expect(email.getAttribute("autocapitalize")).toBe("none");
    expect(email.getAttribute("spellcheck")).toBe("false");
    expect(email.getAttribute("enterkeyhint")).toBe("next");
    const password = passwordBox();
    expect(password.type).toBe("password");
    expect(password.getAttribute("autocomplete")).toBe("current-password");
    expect(password.getAttribute("enterkeyhint")).toBe("go");
    expect(form().contains(password)).toBe(true);
    expect(submitButton().textContent.trim()).toBe("Log in");

    await act(async () => { tab("Sign up").click(); });
    expect(passwordBox().getAttribute("autocomplete")).toBe("new-password");
    expect(submitButton().textContent.trim()).toBe("Create account");
  });

  it("sends one log-in when the form is submitted, and signs the seller in", async () => {
    await openDialog("login");
    await fill("  a@example.com ", "correct horse");
    await send();
    expect(calls).toEqual([
      { path: "/api/auth/login", body: { email: "a@example.com", password: "correct horse" } },
    ]);
    expect(app.user?.id).toBe(7);
    expect(app.authOpen).toBe(false);
  });

  it("Enter in the email field moves on to an empty password instead of sending", async () => {
    await openDialog("login");
    await act(async () => { type(emailBox(), "a@example.com"); emailBox().focus(); });
    let event;
    await act(async () => {
      event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      emailBox().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(passwordBox());
    expect(calls).toHaveLength(0);
    // With the password typed, the same Enter sends the form, once: the
    // form does it, and keeps the browser from doing it a second time.
    await act(async () => { type(passwordBox(), "correct horse"); emailBox().focus(); });
    await act(async () => {
      event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      emailBox().dispatchEvent(event);
    });
    await wait();
    expect(event.defaultPrevented).toBe(true);
    expect(calls.map((c) => c.path)).toEqual(["/api/auth/login"]);
  });

  it("Return in the password field sends the form once, in any web view", async () => {
    // Shop mode's Buy waits on exactly this: signed out, the seller types a
    // password, presses Return, and the buy resumes once they are in.
    await openDialog("login");
    await fill("a@example.com", "correct horse");
    let event;
    await act(async () => {
      passwordBox().focus();
      event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      passwordBox().dispatchEvent(event);
    });
    await wait();
    await wait();
    expect(event.defaultPrevented).toBe(true);
    expect(calls.map((c) => c.path)).toEqual(["/api/auth/login"]);
    expect(app.user?.id).toBe(7);
  });

  it("leaves Return alone while a word is still being composed", async () => {
    await openDialog("login");
    await fill("a@example.com", "correct horse");
    let event;
    await act(async () => {
      event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
      passwordBox().dispatchEvent(event);
    });
    await wait();
    expect(event.defaultPrevented).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("cannot be sent twice while the first is on its way", async () => {
    let release;
    answer = () => new Promise((resolve) => {
      release = () => resolve(reply({ user: { id: 7, email: "a@example.com" }, token: "t" }));
    });
    await openDialog("login");
    await fill("a@example.com", "correct horse");
    await act(async () => {
      form().requestSubmit(submitButton());
      form().requestSubmit(submitButton());
    });
    await act(async () => { form().requestSubmit(); });
    expect(calls).toHaveLength(1);
    // And says it is working: the button is busy and reads so.
    expect(submitButton().disabled).toBe(true);
    expect(submitButton().getAttribute("aria-busy")).toBe("true");
    expect(submitButton().textContent.trim()).toBe("Logging in…");
    await act(async () => { release(); });
    await wait();
    expect(calls).toHaveLength(1);
    expect(app.user?.id).toBe(7);
  });
});

describe("errors sit with what they are about", () => {
  it("an empty form names both fields, announces them, and sends nothing", async () => {
    await openDialog("login");
    await send();
    expect(calls).toHaveLength(0);
    const email = emailBox();
    expect(email.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(email)).toContain("Enter your email address.");
    expect(passwordBox().getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(passwordBox())).toContain("Enter your password.");
    const alerts = [...dialog().querySelectorAll('[role="alert"]')].map((a) => a.textContent.trim());
    expect(alerts).toEqual(["Enter your email address.", "Enter your password."]);
    // Focus goes to the first field that needs fixing.
    expect(document.activeElement).toBe(email);
  });

  it("an email refusal from the server is attached to the email field, not the password", async () => {
    answer = () => reply({ detail: "A valid email is required" }, 400);
    await openDialog("signup");
    await fill("someone@nowhere", "long enough password");
    await send();
    expect(calls).toHaveLength(1);
    const email = emailBox();
    expect(email.getAttribute("aria-invalid")).toBe("true");
    const said = email.getAttribute("aria-describedby").split(/\s+/)
      .map((id) => document.getElementById(id));
    const error = said.find((el) => el?.getAttribute("role") === "alert");
    expect(error?.textContent.trim()).toBe("A valid email is required");
    expect(passwordBox().getAttribute("aria-invalid")).toBeNull();
    expect(document.activeElement).toBe(email);
  });

  it("a password refusal lands under the password", async () => {
    answer = () => reply({ detail: "Password must be at least 8 characters" }, 400);
    await openDialog("signup");
    await fill("a@example.com", "eight ch");
    await send();
    expect(passwordBox().getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(passwordBox())).toContain("Password must be at least 8 characters");
    expect(emailBox().getAttribute("aria-invalid")).toBeNull();
    expect(document.activeElement).toBe(passwordBox());
  });

  it("a wrong password is said above the button, naming neither field", async () => {
    answer = () => reply({ detail: "Invalid email or password" }, 401);
    await openDialog("login");
    await fill("a@example.com", "wrong one");
    await send();
    const alert = dialog().querySelector('[role="alert"]');
    expect(alert.textContent).toMatch(/don.t match/);
    expect(alert.closest("label")).toBeNull();
    // Before the button, so it is read before the seller tries again.
    expect(alert.compareDocumentPosition(submitButton()) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
    expect(emailBox().getAttribute("aria-invalid")).toBeNull();
    expect(passwordBox().getAttribute("aria-invalid")).toBeNull();
    // Still signed out, dialog still open, nothing typed thrown away.
    expect(app.user).toBeFalsy();
    expect(app.authOpen).toBe(true);
    expect(emailBox().value).toBe("a@example.com");
  });

  it("a refusal that names no field gives the button back the focus the wait took from it", async () => {
    // The button is disabled while the request is on its way, and Chromium
    // takes focus off a button the moment it is disabled: a keyboard or
    // screen-reader seller who pressed Log in was left on nothing, with the
    // next Tab starting from the top of the page. jsdom keeps focus on a
    // disabled button, so the test drops it the way the browser does.
    let release;
    answer = () => new Promise((done) => {
      release = () => done(reply({ detail: "Invalid email or password" }, 401));
    });
    await openDialog("login");
    await fill("a@example.com", "wrong one");
    submitButton().focus();
    await act(async () => { form().requestSubmit(submitButton()); });
    expect(submitButton().disabled).toBe(true);
    act(() => { document.activeElement.blur(); });
    expect(document.activeElement).toBe(document.body);

    await act(async () => { release(); });
    await wait();
    await wait();
    expect(dialog().querySelector('[role="alert"]').textContent).toMatch(/don.t match/);
    expect(document.activeElement).toBe(submitButton());
  });

  it("a refusal that names no field leaves the caret where the seller was typing", async () => {
    // Return in the password field: focus never left it, and moving it to
    // the button would drop a phone's keyboard mid-correction.
    answer = () => reply({ detail: "Invalid email or password" }, 401);
    await openDialog("login");
    await fill("a@example.com", "wrong one");
    passwordBox().focus();
    await send();
    expect(dialog().querySelector('[role="alert"]').textContent).toMatch(/don.t match/);
    expect(document.activeElement).toBe(passwordBox());
  });

  it("typing in a field takes back what was said about it", async () => {
    await openDialog("login");
    await send();
    expect(emailBox().getAttribute("aria-invalid")).toBe("true");
    await act(async () => { type(emailBox(), "a"); });
    expect(emailBox().getAttribute("aria-invalid")).toBeNull();
    expect(passwordBox().getAttribute("aria-invalid")).toBe("true");
  });

  it("never shows the seller a server setting", async () => {
    answer = () => reply({ detail: "Accounts require a database (set DATABASE_URL)." }, 400);
    await openDialog("login");
    await fill("a@example.com", "correct horse");
    await send();
    const text = dialog().textContent;
    expect(text).not.toMatch(/DATABASE_URL|database/i);
    expect(dialog().querySelector('[role="alert"]').textContent).toMatch(/isn.t working right now/);
  });
});

describe("modes", () => {
  it("shows the password rule only when signing up", async () => {
    await openDialog("login");
    expect(dialog().textContent).not.toMatch(/8 characters|min 8/i);
    await act(async () => { tab("Sign up").click(); });
    expect(describedBy(passwordBox())).toContain("At least 8 characters.");
  });

  it("is a tab list with a panel: one tab stop, arrows switch, the panel names its tab", async () => {
    await openDialog("login");
    const login = tab("Log in");
    const signup = tab("Sign up");
    expect(login.getAttribute("aria-selected")).toBe("true");
    expect(login.tabIndex).toBe(0);
    expect(signup.tabIndex).toBe(-1);
    const panel = dialog().querySelector('[role="tabpanel"]');
    expect(login.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(login.id);
    expect(panel.contains(form())).toBe(true);

    await act(async () => {
      login.focus();
      login.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(signup.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(signup);
    expect(panel.getAttribute("aria-labelledby")).toBe(signup.id);
    expect(app.authMode).toBe("signup");
  });

  it("switching modes clears what was said about the other one", async () => {
    await openDialog("login");
    await send();
    expect(dialog().querySelectorAll('[role="alert"]').length).toBeGreaterThan(0);
    await act(async () => { tab("Sign up").click(); });
    expect(dialog().querySelectorAll('[role="alert"]')).toHaveLength(0);
  });
});

describe("show password", () => {
  it("turns the dots into text and back, and says which it is", async () => {
    await openDialog("login");
    const eye = dialog().querySelector('button[aria-label="Show password"]');
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    await act(async () => { eye.click(); });
    expect(passwordBox().type).toBe("text");
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { eye.click(); });
    expect(passwordBox().type).toBe("password");
    // It is not the submit button: pressing it sends nothing.
    expect(eye.type).toBe("button");
    expect(calls).toHaveLength(0);
  });
});

describe("what the server's refusals become", () => {
  it("routes each kind of refusal", () => {
    const err = (status, message) => Object.assign(new Error(message), { status });
    expect(authFailure(err(400, "A valid email is required"), "signup"))
      .toEqual({ field: "email", message: "A valid email is required" });
    expect(authFailure(err(400, "Password must be at least 8 characters"), "signup").field)
      .toBe("password");
    expect(authFailure(err(401, "Invalid email or password"), "login").field).toBeNull();
    expect(authFailure(err(429, "Too many attempts. Wait a few minutes and try again."), "login"))
      .toMatchObject({ field: null, message: expect.stringMatching(/Wait a few minutes/) });
    expect(authFailure(err(503, "Account service is temporarily unavailable (database error)."),
      "login").message).not.toMatch(/database/i);
    // No status: the request never got an answer.
    expect(authFailure(new Error("The connection dropped before we heard back"), "login").message)
      .toMatch(/couldn.t reach/);
  });

  it("never confirms that an address has an account", () => {
    const taken = Object.assign(new Error("An account with that email already exists"),
      { status: 409 });
    const said = authFailure(taken, "signup");
    expect(said.field).toBeNull();
    expect(said.message).not.toMatch(/already exists|already has an account/i);
    const wrong = Object.assign(new Error("Invalid email or password"), { status: 401 });
    expect(authFailure(wrong, "login").message).not.toMatch(/no account|not found|unknown/i);
  });

  it("checks the form before sending", () => {
    expect(checkAuthForm({ mode: "login", email: "", password: "" }))
      .toEqual({ email: "Enter your email address.", password: "Enter your password." });
    expect(checkAuthForm({ mode: "login", email: "a@b", password: "x" })).toEqual({});
    expect(checkAuthForm({ mode: "signup", email: "nope", password: "short" })).toEqual({
      email: "Enter an email address like name@example.com.",
      password: "Use at least 8 characters.",
    });
  });
});
