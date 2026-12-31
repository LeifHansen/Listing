/* The sticky bar, after the Publish card moved into it.
 *
 * The Publish card was the last of ten, at the bottom of the form: the one
 * place a refusal was explained and the one place a seller had to scroll
 * to. The bar is pinned, so the answer to "why isn't this on eBay?" is
 * pinned with it now, inside the same [data-publish-bar] wrapper the
 * reachability check measures (LISTING_REDESIGN.md, "Sticky bar"). The
 * once-a-month actions (Delete, Check, Save to eBay drafts) left for the
 * header's ⋯ menu; the refine prompt arrived as "Ask AI".
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";

import { AppProvider } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { PublishBar } from "./PublishBar";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;

function ok(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

/** The slice of useListingForm the bar reads, recording every call. */
function stub(calls, over = {}) {
  return {
    sessionId: "s1",
    isLive: false,
    blockers: [],
    chipTargets: null,
    publishResult: null,
    saveStatus: "saved",
    ebayListingId: "",
    setFixTarget: (t) => calls.push(["fix", t]),
    dismissPublishResult: () => calls.push(["dismiss"]),
    flushSave: async () => calls.push(["flush"]),
    publish: (mode) => calls.push(["publish", mode]),
    refine: async (prompt) => { calls.push(["refine", prompt]); return true; },
    runPreflight: () => calls.push(["preflight"]),
    endListing: () => calls.push(["end"]),
    collect: () => ({}),
    ...over,
  };
}

async function render(w) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider><PublishBar w={w} /></AppProvider></ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return host;
}

const bar = () => host.querySelector("[data-publish-bar]");
const buttons = () => [...bar().querySelectorAll("button")]
  .map((b) => (b.textContent || "").trim() || b.getAttribute("aria-label"));

let skipping;
beforeEach(() => {
  skipping = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
  vi.stubGlobal("fetch", vi.fn(() => ok({})));
  vi.stubGlobal("requestAnimationFrame", (fn) => { fn(); return 1; });
});

afterEach(() => {
  MotionGlobalConfig.skipAnimations = skipping;
  if (root) act(() => root.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

describe("the bar", () => {
  it("holds Done, Publish and Ask AI — and none of the once-a-month actions", async () => {
    await render(stub([]));
    const names = buttons();
    expect(names).toContain("Done");
    expect(names.some((n) => /^Publish/.test(n))).toBe(true);
    expect(names).toContain("Ask AI");
    for (const gone of ["Delete", "Check", "Save Draft", "Cancel"]) {
      expect(names.some((n) => n && n.includes(gone)), gone).toBe(false);
    }
  });

  it("flips to Update / End / Cancel on a live listing", async () => {
    await render(stub([], { isLive: true, ebayListingId: "123" }));
    const names = buttons();
    expect(names).toContain("Update Live Listing");
    expect(names).toContain("End");
    expect(names).toContain("Cancel");
    expect(names).not.toContain("Done");
  });
});

describe("Ask AI", () => {
  it("keeps the refine prompt mounted while shut, and opens it on the button", async () => {
    const calls = [];
    await render(stub(calls));
    const input = () => bar().querySelector('[aria-label="Refine listing with AI"]');
    // Mounted, hidden: the app's own tests find the editor by this input.
    expect(input()).toBeTruthy();
    expect(input().closest("[data-ask-ai]").className).toContain("hidden");

    await act(async () => {
      bar().querySelector('[aria-label="Ask AI to change the listing"]').click();
    });
    expect(input().closest("[data-ask-ai]").className).not.toContain("hidden");

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")
        .set.call(input(), "make the title punchier");
      input().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(calls).toContainEqual(["refine", "make the title punchier"]);
    // Applied: the prompt clears and the row folds away again.
    expect(input().value).toBe("");
    expect(input().closest("[data-ask-ai]").className).toContain("hidden");
  });
});

describe("the result panel", () => {
  const REFUSED = {
    error: true, published: false,
    message: "eBay couldn't publish this yet",
    issues: [
      { target: "specifics", title: "Sleeve Length is required",
        fix: "Fill in “Sleeve Length” under Item specifics." },
      { target: "generic", title: "Something account-wide" },
    ],
    detail: "Error 21916586",
  };

  it("rides inside the bar, with a Fix button that jumps to the section", async () => {
    const calls = [];
    await render(stub(calls, { publishResult: REFUSED }));
    const panel = bar().querySelector("[data-publish-result]");
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain("Sleeve Length is required");
    // The outcome, not eBay's sentence again; the explanation behind a tap.
    expect(panel.textContent).toContain("eBay didn't take this listing");
    expect(panel.textContent).not.toContain("Fill in “Sleeve Length”");
    expect(panel.textContent).toContain("How to fix");
    expect(panel.textContent).toContain("eBay's exact message");
    // One Fix button: the generic issue has no section to jump to. It says
    // where it goes rather than "Fix this".
    const fixes = [...panel.querySelectorAll("button")]
      .filter((b) => b.textContent.includes("Open Item specifics"));
    expect(fixes).toHaveLength(1);
    await act(async () => { fixes[0].click(); });
    // Cleared then re-set, so a section already flagged scrolls again.
    expect(calls).toEqual([["fix", null], ["fix", "specifics"]]);
  });

  // The body the server really sends when eBay's answer is lost
  // (marketplaces/ebay_provider.py _refused, and _not_sent when an earlier
  // create is still in doubt): error AND an issue, beside outcome_unknown.
  // This test used to pass ok:false with no error and no issue, a shape the
  // server never sends, so the panel calling the real one a refusal and the
  // bar saying "publish again" went unseen.
  const LOST = "We still can't confirm whether eBay listed this, so we haven't "
    + "sent it again. Check for this item in your eBay listings before you try again.";
  const UNKNOWN = {
    dry_run: false, error: true, mode: "live", outcome_unknown: true, message: LOST,
    issues: [{ error_id: "", ebay_message: "", target: "generic",
               title: "We could not confirm what eBay did", fix: LOST }],
    state: "unknown",
  };

  it("says so when eBay's answer never came back, and calls it no refusal", async () => {
    await render(stub([], { publishResult: UNKNOWN }));
    const panel = bar().querySelector("[data-publish-result]");
    expect(panel.textContent).toContain("This may already be live");
    expect(panel.textContent).toContain(LOST);
    expect(panel.textContent).not.toContain("didn't take");
    expect(panel.textContent).not.toContain("How to fix");
    expect(panel.className).toContain("border-warning");
  });

  it("does not tell the seller to publish again after an unconfirmed publish", async () => {
    await render(stub([], { publishResult: UNKNOWN }));
    const text = bar().textContent;
    expect(text).toContain("Not confirmed yet");
    expect(text).toContain("Check your eBay listings before publishing again.");
    expect(text).not.toContain("Ready to publish");
    expect(text).not.toContain("then publish again");
  });

  it("marks an unconfirmed marketplace in a fan-out as not confirmed, with nothing to fix", async () => {
    await render(stub([], { publishResult: {
      multi: true, published: false, message: "Published to 1 of 2 marketplaces.",
      results: {
        etsy: { ok: true, url: "https://www.etsy.com/listing/1" },
        ebay: { ok: false, outcome_unknown: true, message: LOST, issues: UNKNOWN.issues },
      },
    } }));
    const panel = bar().querySelector("[data-publish-result]");
    expect(panel.textContent).toContain("Not confirmed — check ebay before trying again.");
    expect(panel.textContent).not.toContain("How to fix");
  });

  it("can be closed once read", async () => {
    const calls = [];
    await render(stub(calls, { publishResult: REFUSED }));
    await act(async () => {
      bar().querySelector('button[aria-label="Close the publish result"]').click();
    });
    expect(calls).toContainEqual(["dismiss"]);
  });

  it("shows a dry run's payload and a passed check", async () => {
    await render(stub([], { publishResult: {
      dry_run: true, message: "Dry run complete", payload: { Item: { Title: "x" } },
    } }));
    const panel = bar().querySelector("[data-publish-result]");
    expect(panel.textContent).toContain("Dry run complete");
    expect(panel.textContent).toContain("View the exact eBay API payload");
    expect(panel.className).toContain("border-success");
  });

  it("draws nothing with nothing to report", async () => {
    await render(stub([]));
    expect(bar().querySelector("[data-publish-result]")).toBeNull();
  });

  it("closes on Esc", async () => {
    const calls = [];
    await render(stub(calls, { publishResult: REFUSED }));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(calls).toContainEqual(["dismiss"]);
  });
});

/* The refusal a seller sent a screenshot of: eBay's error 240 boilerplate as
 * the headline, "BLOCKING THIS LISTING (2)", two paragraphs, and no way to
 * tell what to press. The server now finds the shipping policy eBay WILL take
 * and says so; this is the screen that has to make that one press. */
describe("a 240 the diagnosis explained", () => {
  const BOILERPLATE = "The item cannot be listed or modified. The title and/or "
    + "description may contain improper words, or the listing or seller may "
    + "be in violation of eBay policy.";
  const SWAP = {
    error: true, published: false, message: BOILERPLATE,
    issues: [
      { target: "shipping", level: "error",
        title: "eBay won't take this on your “Ground Advantage” shipping policy",
        fix: "It goes through on “Priority Mail”.",
        why: "We checked this listing with eBay (nothing was listed)…",
        action: { kind: "use_policy", field: "fulfillment_policy_id",
                  value: "F3", label: "Switch to “Priority Mail” and publish" } },
      { error_id: "240", target: "account", placeholder: true,
        title: "eBay refused this listing and wouldn't say why",
        fix: "Usually the account: clear anything flagged…" },
    ],
  };
  const panel = () => bar().querySelector("[data-publish-result]");

  it("leads with what happened, not eBay's boilerplate", async () => {
    await render(stub([], { publishResult: SWAP }));
    const lead = panel().querySelector("p");
    expect(lead.textContent).toBe("eBay didn't take this listing");
    // eBay's words are kept — folded, verbatim, for anyone who wants them.
    const exact = [...panel().querySelectorAll("details")]
      .find((d) => d.querySelector("summary").textContent === "eBay's exact message");
    expect(exact.textContent).toContain("eBay's exact message");
    expect(exact.textContent).toContain("improper words");
    expect(exact.open).toBe(false);
  });

  it("drops the 'wouldn't say why' row once we know why", async () => {
    await render(stub([], { publishResult: SWAP }));
    expect(panel().textContent).not.toContain("wouldn't say why");
    expect(panel().textContent).not.toContain("Blocking this listing");
    expect(panel().textContent).not.toContain("Ask eBay why");
  });

  it("switches the policy and publishes in one press", async () => {
    const calls = [];
    const w = stub(calls, {
      publishResult: SWAP,
      publish: (mode, changes) => calls.push(["publish", mode, changes]),
    });
    await render(w);
    const go = [...panel().querySelectorAll("button")]
      .find((b) => b.textContent.includes("Switch to “Priority Mail” and publish"));
    expect(go).toBeTruthy();
    await act(async () => { go.click(); });
    expect(calls).toContainEqual(
      ["publish", "live", { fulfillment_policy_id: "F3" }]);
  });

  it("keeps the reasoning behind Why?, since the button is the fix", async () => {
    await render(stub([], { publishResult: SWAP }));
    expect(panel().textContent).not.toContain("It goes through on");
    const why = [...panel().querySelectorAll("button")]
      .find((b) => b.textContent === "Why?");
    expect(why).toBeTruthy();
    await act(async () => { why.click(); });
    expect(panel().textContent).toContain("It goes through on");
  });

  it("stops the bar saying Ready to publish over a refusal", async () => {
    await render(stub([], { publishResult: SWAP }));
    expect(bar().textContent).not.toContain("Ready to publish");
    expect(bar().textContent).toContain("Not on eBay yet");
  });

  it("still shows the placeholder when it is all eBay said", async () => {
    await render(stub([], { publishResult: { ...SWAP, issues: [SWAP.issues[1]] } }));
    expect(panel().textContent).toContain("wouldn't say why");
    expect(panel().textContent).toContain("Ask eBay why");
  });
});
