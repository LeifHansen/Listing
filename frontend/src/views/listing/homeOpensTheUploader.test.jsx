/* Home's way into a new listing lands on the open uploader.
 *
 * A seller who pressed "List your first item" (once "Create a listing",
 * "Take Photos" or "Upload Images") asked for the photo box by name, and
 * giving them a one-line bar reading "Add photos" to press again is a step
 * that exists for nobody. That promise is what this file has always been
 * about, and it still holds.
 *
 * What changed underneath it is everything else. These buttons used to be
 * the ONLY arrival that opened the box: Sell was one screen with the lists
 * on it, the uploader folded itself away so they could start it, and the
 * dashboard carried a one-shot intent flag (#333) to make its own arrival
 * the exception. Splitting Sell into List and Manage gave the lists their
 * own tab, so the box is the arrival state for every door into List and the
 * flag had nothing left to decide — it is gone, and so are the assertions
 * here that pinned "every other door lands folded", which is precisely what
 * the split reverses.
 *
 * So this now guards the promise rather than the mechanism: press any of
 * these buttons and you are on the photo box, however the app arranges it.
 * The fold's own remaining contract lives in theUploaderOpensOnTheListTab.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi,
} from "vitest";

import { MotionGlobalConfig } from "framer-motion";

import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { Dashboard } from "@/views/Dashboard";
import { UploadPhase } from "./UploadPhase";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const BASE = {
  "/api/auth/me": { user: { id: 7, email: "seller@example.com" } },
  "/api/health": { anthropic_configured: true, ebay_configured: false },
  "/api/ebay/status": { connected: false },
  "/api/notifications": { notifications: [], unread: 0, checked: true },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: false, total: 0, packs: [], costs: {} },
  "/api/insights": { recommendations: [] },
};

function json(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

// A store with nothing in it, so Home's next action is "List your first
// item" rather than the Continue button a draft would put there. What the
// dashboard has to show is not what this file is about.
function server(url) {
  const path = String(url);
  if (path.startsWith("/api/listings")) {
    return json({
      authed: true, db: { configured: true, connected: true }, listings: [],
    });
  }
  const key = Object.keys(BASE).find((k) => path.startsWith(k));
  return key ? json(BASE[key]) : json({ detail: "Not found" });
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

/* The shell, cut down to the two screens this is about: the dashboard, and
   Sell with its uploader on top. Same switch the real app makes on `view`. */
// The List tab in miniature: it renders the uploader with `defaultOpen`, so
// this stand-in has to as well or it would be testing a screen the app does
// not have. (ListHome is the real thing -- see NewListing.)
function Shell() {
  const { view } = useApp();
  return view === "new" ? <UploadPhase defaultOpen /> : <Dashboard />;
}

let root;
let host;
let app;

async function settle() {
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function mountHome() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider>
          <Probe onValue={(v) => { app = v; }} />
          <Shell />
        </AppProvider>
      </ToastProvider>,
    );
  });
  await settle();
}

const text = () => host.textContent || "";

function button(label) {
  return [...host.querySelectorAll("button")]
    .find((b) => (b.textContent || "").includes(label));
}

async function press(el) {
  expect(el).toBeTruthy();
  await act(async () => { el.click(); });
  await settle();
}

/** The uploader with its panel on screen, rather than the folded bar. */
const isOpen = () => text().includes("Drag photos here")
  && !!button("Browse Files");

/** The folded bar: one line, and no panel behind it. */
const isFolded = () => !!button("Add photos")
  && !text().includes("Drag photos here");

// The panel arrives through framer-motion, and in jsdom an animation never
// gets the frames it needs to finish.
let motionWasSkipping;
beforeAll(() => {
  motionWasSkipping = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
});
afterAll(() => { MotionGlobalConfig.skipAnimations = motionWasSkipping; });

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(server));
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview-${n++}`);
  URL.revokeObjectURL = vi.fn();
});

afterEach(async () => {
  if (root) await act(async () => { root.unmount(); });
  host?.remove();
  root = null;
  host = null;
  app = null;
  vi.unstubAllGlobals();
});

describe("the dashboard's way into a new listing", () => {
  it("opens the uploader unfolded from List your first item", async () => {
    await mountHome();

    await press(button("List your first item"));

    expect(isOpen()).toBe(true);
  });

  it("does the same from Home's one next action, with no second set of tiles", async () => {
    // Home used to carry three more buttons to the same place (Take Photos,
    // Upload Images, Create Listing). It has one now, and it keeps the promise.
    await mountHome();
    for (const tile of ["Take Photos", "Upload Images", "Create Listing"]) {
      expect(button(tile), `${tile} is not a second way in`).toBeFalsy();
    }
    await press(button("List your first item"));
    expect(isOpen()).toBe(true);
  });

  it("opens for the plain doors too, now that List is its own tab", async () => {
    // The nav and the top bar call startNew() with nothing. They used to be
    // the counter-example — the arrival that got the lists and a folded bar —
    // and the whole point of the split is that they no longer are: there are
    // no lists on this tab to get in front of.
    await mountHome();

    await act(async () => { app.startNew(); });
    await settle();

    expect(isOpen()).toBe(true);
  });

  it("sends a Drafts deep link to List, on the box", async () => {
    // A dashboard tile asking for the drafts is asking for the List tab —
    // the drafts live under the uploader that makes them.
    await mountHome();

    await act(async () => { app.openListings("drafts"); });
    await settle();

    expect(app.view).toBe("new");
    expect(isOpen()).toBe(true);
  });

  it("is an arrival state, not a remembered one", async () => {
    // The fold is still never carried between visits. It is the DEFAULT that
    // moved, so a seller who folded the box away and came back gets it open
    // again rather than "shut, like last time" — the same rule the cutout
    // toggle keeps, pointing the other way.
    await mountHome();
    await press(button("List your first item"));
    expect(isOpen()).toBe(true);

    await press(button("Hide"));
    expect(isFolded()).toBe(true);

    await act(async () => { app.setView("dashboard"); });
    await settle();
    await act(async () => { app.setView("new"); });
    await settle();

    expect(isOpen()).toBe(true);
  });

  it("leaves the rest of the arrival exactly as it was", async () => {
    // Everything else about pressing the button is unchanged: no editor
    // session hanging around from before, and the uploader is the uploader —
    // same panel, same buttons, same hidden input the phone's library hands
    // its photos to.
    await mountHome();
    await act(async () => {
      app.setSession({ sessionId: "old", listing: { title: "Left open" },
                       status: "published" });
    });
    await settle();

    // A listing left open that has since gone live: Home's next action is a
    // new listing again. (While it is unfinished, the next action is its
    // Continue button, a different promise about a different listing.)
    await press(button("List your first item"));

    expect(app.session).toBe(null);
    expect(button("Take Photos")).toBeTruthy();
    expect(host.querySelector('input[type="file"]')).toBeTruthy();
  });
});
