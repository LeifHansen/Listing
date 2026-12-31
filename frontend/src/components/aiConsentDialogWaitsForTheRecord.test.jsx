/* The AI question names who receives what, and is not answered until the
 * account's yes is recorded.
 *
 * The dialog used to name recipients from /api/health ("Gemini", "a
 * third-party AI service") and close the moment "Agree" was pressed. The
 * server now sends its own list, each provider with what it receives, and
 * the yes is a request that can fail: closing first and failing after would
 * tell the seller they had agreed when the account says otherwise.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/store", () => ({ useApp: () => ({ health: { anthropic_configured: true } }) }));

const { AiConsentDialog } = await import("@/components/AiConsentDialog");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LIST = {
  version: "2026-12.aaaaaaaaaaaa",
  recipients: [
    { key: "anthropic", name: "Anthropic (Claude)",
      receives: "Reduced copies of your photos, your notes about the item and the listing text." },
    { key: "serpapi_google", name: "Google Search, through SerpApi",
      receives: "A temporary link to one photo of each item." },
  ],
  optional: [{ key: "photoroom", name: "Photoroom",
               receives: "Your photo, to remove its background — only if you turn on cloud background removal." }],
  marketplaces: [{ key: "ebay", name: "eBay", receives: "Your listing" }],
};

let host;
let root;
beforeEach(async () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<AiConsentDialog />); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  document.body.innerHTML = "";
});

const text = () => document.body.textContent;
const button = (name) => [...document.querySelectorAll("button")]
  .find((b) => b.textContent.trim() === name);

async function ask(detail) {
  const d = { shown: false, ...detail };
  await act(async () => {
    window.dispatchEvent(new CustomEvent("ai-consent:needed", { detail: d }));
  });
  return d;
}

// The dialog leaves with an exit animation; wait for it to be gone.
async function gone() {
  for (let i = 0; i < 60; i += 1) {
    if (!document.querySelector('[role="dialog"]')) return true;
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  }
  return false;
}

async function press(name) {
  await act(async () => { button(name).click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("the AI question", () => {
  it("names each service the server sends to, and what it receives", async () => {
    const d = await ask({ disclosure: LIST, accept: vi.fn(), decline: vi.fn() });
    expect(d.shown).toBe(true);
    expect(text()).toContain("Anthropic (Claude)");
    expect(text()).toContain("Reduced copies of your photos, your notes about the item");
    expect(text()).toContain("Google Search, through SerpApi");
    expect(text()).toContain("A temporary link to one photo of each item.");
    expect(text()).toContain("only if you turn on cloud background removal");
    expect(text()).toContain("Without AI you can still write a listing yourself.");
  });

  it("stays open, saying so, until the yes is recorded", async () => {
    let finish;
    const accept = vi.fn(() => new Promise((r) => { finish = r; }));
    await ask({ disclosure: LIST, accept, decline: vi.fn() });

    await act(async () => { button("Agree and continue").click(); });
    expect(text()).toContain("Saving your answer…");
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();
    // Pressed again while it is being sent: still one request.
    await act(async () => { button("Saving your answer…")?.click(); });
    expect(accept).toHaveBeenCalledTimes(1);

    await act(async () => { finish({ done: true }); });
    expect(await gone()).toBe(true);
  });

  it("says the answer was not saved, and keeps the question, when recording fails", async () => {
    const decline = vi.fn();
    await ask({
      disclosure: LIST, decline,
      accept: vi.fn(() => Promise.reject(new Error("You're offline."))),
    });

    await press("Agree and continue");

    expect(document.querySelector('[role="alert"]').textContent)
      .toBe("Your answer wasn't saved: You're offline.");
    expect(button("Agree and continue")).toBeTruthy();
    expect(decline).not.toHaveBeenCalled();
  });

  it("shows a list that changed while it was being read, to agree to again", async () => {
    const changed = {
      ...LIST, version: "2026-12.bbbbbbbbbbbb",
      recipients: [...LIST.recipients,
        { key: "google_gemini", name: "Google (Gemini)", receives: "Reduced copies of your photos and your notes." }],
    };
    const accept = vi.fn()
      .mockResolvedValueOnce({ disclosure: changed, notice: "The list of AI services changed while you were reading it. Please review it again." })
      .mockResolvedValueOnce({ done: true });
    await ask({ disclosure: LIST, accept, decline: vi.fn() });

    await press("Agree and continue");
    expect(text()).toContain("The list of AI services changed while you were reading it.");
    expect(text()).toContain("Google (Gemini)");

    await press("Agree and continue");
    expect(accept).toHaveBeenCalledTimes(2);
    expect(await gone()).toBe(true);
  });

  it("passes Not now back as a decline", async () => {
    const decline = vi.fn();
    await ask({ disclosure: LIST, accept: vi.fn(), decline });
    await press("Not now");
    expect(decline).toHaveBeenCalledTimes(1);
    expect(await gone()).toBe(true);
  });

  it("falls back to the health flags on a server that sends no list", async () => {
    await ask({ disclosure: null, accept: vi.fn(), decline: vi.fn() });
    expect(text()).toContain("Anthropic");
    expect(text()).toContain("the maker of the Claude AI");
  });
});
