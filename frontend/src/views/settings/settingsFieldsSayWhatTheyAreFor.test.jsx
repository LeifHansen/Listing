/* The typed fields on the Account screen say what they are for, and Return
 * does what a phone keyboard's Done or Go key promises.
 *
 * The display name had no name or autocomplete, so a phone offered nothing
 * to fill it with; the reference page address was a plain text box that
 * capitalised and "corrected" a URL as it was typed; and Return in either
 * did nothing, because neither was in a form. (The ZIP and offer limits
 * are pinned in saveStatusTellsTheTruth.test.jsx.)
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

function server(url, init) {
  const path = String(url);
  const method = (init?.method || "GET").toUpperCase();
  if (method !== "GET") {
    const body = init?.body ? JSON.parse(init.body) : null;
    writes.push({ path, method, body });
    if (path.startsWith("/api/profile")) {
      return json({ user: { id: 7, email: "seller@example.com", display_name: body.display_name } });
    }
    return json({ ok: true });
  }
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
  await act(async () => { row.click(); });
  await wait();
  await wait();
}

const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
async function type(input, value) {
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  localStorage.clear();
  writes = [];
  routes = {
    "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
    "/api/health": { anthropic_configured: true, ebay_configured: true },
    "/api/ebay/status": { connected: false, oauth_ready: true },
    "/api/notifications": { notifications: [], unread: 0, checked: true },
    "/api/marketplaces": { marketplaces: [] },
    "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
    "/api/account/summary": { listings: 0 },
    "/api/prefs": { prefs: {} },
    "/api/expert-knowledge": { references: [], cap: 20 },
    "/api/experts": { experts: [{ name: "art" }, { name: "glass" }] },
  };
  vi.stubGlobal("fetch", vi.fn(server));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  host?.remove();
  vi.unstubAllGlobals();
});

describe("the display name", () => {
  it("is a nickname a phone can fill, and Return saves it once", async () => {
    await mount();
    await openRow("Profile");

    const name = host.querySelector('input[name="nickname"]');
    expect(name).toBeTruthy();
    expect(name.getAttribute("autocomplete")).toBe("nickname");
    await type(name, "Thrifty Finds");

    expect(name.form).toBeTruthy();
    await act(async () => { name.form.requestSubmit(); name.form.requestSubmit(); });
    await wait();

    expect(writes.filter((w) => w.path === "/api/profile")).toEqual([
      { path: "/api/profile", method: "POST", body: { display_name: "Thrifty Finds" } },
    ]);
  });
});

describe("a reference page for the AI", () => {
  it("takes its address as a URL, not as words to capitalise and correct", async () => {
    await mount();
    await openRow("Teach the AI");

    const url = host.querySelector('input[name="url"]');
    expect(url).toBeTruthy();
    expect(url.getAttribute("type")).toBe("url");
    expect(url.getAttribute("inputmode")).toBe("url");
    expect(url.getAttribute("autocapitalize")).toBe("none");
    expect(url.getAttribute("autocorrect")).toBe("off");
    expect(url.getAttribute("spellcheck")).toBe("false");
  });

  it("moves on to the note on Return, then saves the reference once on Return in the note", async () => {
    await mount();
    await openRow("Teach the AI");

    const url = host.querySelector('input[name="url"]');
    const note = host.querySelector('input[name="note"]');
    await type(url, "https://example.com/marks");
    url.focus();
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => { url.dispatchEvent(enter); });
    expect(enter.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(note);

    await type(note, "Dates Fenton glass marks.");
    await act(async () => { note.form.requestSubmit(); note.form.requestSubmit(); });
    await wait();

    expect(writes.filter((w) => w.path === "/api/expert-knowledge")).toEqual([
      { path: "/api/expert-knowledge", method: "POST",
        body: { expert: "art", url: "https://example.com/marks", note: "Dates Fenton glass marks." } },
    ]);
  });
});
