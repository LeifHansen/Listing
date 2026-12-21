/* Account settings shows where the ACCOUNT stands on AI, and the seller can
 * allow it or withdraw it there.
 *
 * The server's own refusal tells sellers to go here ("Open Thryft Shop's
 * Account settings to allow AI drafting"), and until now there was nothing
 * here to find: the yes lived on the device that gave it, and nothing in the
 * app could take it back.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/Toaster";
import "@/lib/api"; // installs the server half of lib/aiConsent, as the app does
import { forgetAiConsentForTests, hasAiConsent } from "@/lib/aiConsent";
import { AiConsentCard } from "./AiConsentCard";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LIST = {
  version: "2026-12.aaaaaaaaaaaa", policy_rev: "2026-12",
  recipients: [{ key: "anthropic", name: "Anthropic (Claude)",
                 receives: "Reduced copies of your photos, your notes about the item." }],
  optional: [], marketplaces: [],
};

let standing;
let posts;
let revokeFails;
function reply(body, status = 200) {
  return Promise.resolve({
    ok: status < 300, status, statusText: "", headers: { get: () => null },
    json: () => Promise.resolve(body),
  });
}

let host;
let root;
beforeEach(() => {
  forgetAiConsentForTests();
  localStorage.clear();
  posts = [];
  revokeFails = false;
  vi.stubGlobal("fetch", vi.fn((url, init = {}) => {
    const path = String(url);
    if (path === "/api/ai-consent" && (init.method || "GET") === "GET") return reply(standing);
    if (path === "/api/ai-consent/revoke") {
      posts.push("revoke");
      if (revokeFails) return reply({ detail: "Couldn't save that just now." }, 503);
      standing = { ...standing, granted: false, revoked_at: "2026-12-21T07:00:00Z" };
      return reply(standing);
    }
    return reply({});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function mount() {
  await act(async () => {
    root.render(<ToastProvider><AiConsentCard /></ToastProvider>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const text = () => document.body.textContent;
const button = (name) => [...document.querySelectorAll("button")]
  .find((b) => b.textContent.trim() === name);
async function press(name) {
  await act(async () => { button(name).click(); });
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

describe("AI & privacy in Account settings", () => {
  it("says the account allowed it, when, and who receives what", async () => {
    standing = { ...LIST, required: true, granted: true, granted_at: "2026-12-01T10:00:00Z" };
    await mount();
    expect(text()).toMatch(/AI drafting: On\. You allowed it on .*2026/);
    expect(text()).toContain("Anthropic (Claude)");
    expect(text()).toContain("Reduced copies of your photos, your notes about the item.");
    expect(button("Withdraw AI permission")).toBeTruthy();
  });

  it("withdraws on the account, after asking, and only then says it is off", async () => {
    standing = { ...LIST, required: true, granted: true, granted_at: "2026-12-01T10:00:00Z" };
    localStorage.setItem("thryft-ai-consent", "yes");
    await mount();

    await press("Withdraw AI permission");
    expect(text()).toContain("Withdraw your OK for AI?");
    expect(posts).toEqual([]);
    await press("Withdraw");

    expect(posts).toEqual(["revoke"]);
    expect(text()).toMatch(/AI drafting: Off\. You withdrew it on/);
    expect(text()).toContain("Nothing more is sent to the AI services.");
    expect(hasAiConsent()).toBe(false);
    expect(button("Allow AI drafting")).toBeTruthy();
  });

  it("says nothing changed when the withdrawal was not recorded", async () => {
    standing = { ...LIST, required: true, granted: true, granted_at: "2026-12-01T10:00:00Z" };
    revokeFails = true;
    localStorage.setItem("thryft-ai-consent", "yes");
    await mount();

    await press("Withdraw AI permission");
    await press("Withdraw");

    expect(text()).toContain("Couldn't withdraw it: Couldn't save that just now. Nothing has changed.");
    expect(text()).toMatch(/AI drafting: On\./);
    expect(hasAiConsent()).toBe(true);
  });

  it("says why it is off when the list of services changed since the seller agreed", async () => {
    standing = { ...LIST, required: true, granted: false, stale: true,
                 granted_at: "2026-11-01T10:00:00Z" };
    await mount();
    expect(text()).toContain("The list of AI services changed since you agreed");
    expect(button("Allow AI drafting")).toBeTruthy();
  });

  it("offers to try again when the account's standing cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(() => reply(
      { detail: "Can't check your AI settings right now — please try again in a moment." }, 503)));
    await mount();
    expect(document.querySelector('[role="alert"]').textContent)
      .toContain("Can't check your AI settings right now");
    expect(button("Try again")).toBeTruthy();
    expect(text()).not.toMatch(/AI drafting: (On|Off)/);
  });
});
