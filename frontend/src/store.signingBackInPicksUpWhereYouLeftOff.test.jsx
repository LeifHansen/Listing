/* Signing back in after a session ran out picks up where the seller left off.
 *
 * Sessions end on their own: a fixed thirty days after sign-in, at whatever
 * moment that falls, or when "Sign out everywhere" is pressed on another
 * device. The expiry handler took everything with it -- the open listing,
 * the screen, the running batch -- and then told the seller to "sign in again
 * to pick up where you left off", which nothing made true.
 *
 * Now an expiry keeps what was the seller's on this device, under their
 * account: the screen they were on, the listing open in it, the batch they
 * had running. The SAME seller signing back in gets all of it back. Anybody
 * else gets none of it, and it is deleted the moment they are confirmed.
 * (The unsent edits themselves are the edit journal's: the seam calls are
 * checked here, the journal is not on this branch.)
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider, editJournalSeam, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const LAHEY = { id: 7, email: "lahey@example.com" };
const RANDY = { id: 8, email: "randy@example.com" };

const ALIVE = {
  "/api/auth/me": { user: LAHEY },
  "/api/health": { anthropic_configured: true },
  "/api/listings/l1": {
    id: "l1", status: "draft", listing: { title: "A trailer park lamp", images: [] },
  },
  "/api/listings": {
    authed: true, db: { configured: true },
    listings: [{ id: "l1", title: "A trailer park lamp", status: "draft" }],
  },
  "/api/notifications": { notifications: [], unread: 0 },
  "/api/marketplaces": { marketplaces: [] },
  "/api/tokens": { enabled: true, total: 250, packs: [], costs: {} },
  "/api/listing-views": { views: [] },
  "/api/bulk/status/job-1": { done: false, phase: "processing" },
};

const GONE = {
  ...ALIVE,
  "/api/auth/me": { user: null },
  "/api/listings": { authed: false, db: { configured: true }, listings: [] },
};

let table;

function respond(path) {
  const key = Object.keys(table).sort((a, b) => b.length - a.length)
    .find((k) => path.startsWith(k));
  const body = key ? table[key] : null;
  return Promise.resolve({
    ok: !!body,
    status: body ? 200 : 404,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body || { detail: "Not found" }),
  });
}

function Probe({ onValue }) {
  const app = useApp();
  useEffect(() => { onValue(app); });
  return null;
}

async function settle() {
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
}

async function mountSignedIn() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let app = null;
  await act(async () => {
    root.render(
      <ToastProvider>
        <AppProvider><Probe onValue={(v) => { app = v; }} /></AppProvider>
      </ToastProvider>,
    );
  });
  await settle();
  return { root, get: () => app };
}

/** Mid-work on Manage, a listing open and a batch running. */
async function atWork(get) {
  await act(async () => { get().setView("manage"); });
  await act(async () => { await get().openListing("l1"); });
  await act(async () => { get().startBulk("job-1"); });
  // startBulk shows the batch; the seller went back to the listing.
  await act(async () => { get().setView("manage"); });
  expect(get().session?.sessionId).toBe("l1");
}

/** The session is cancelled, and a request notices (lib/api.js). */
async function sessionRunsOut() {
  table = GONE;
  await act(async () => {
    window.dispatchEvent(new CustomEvent("auth:expired", { detail: "Log in first." }));
  });
  await settle();
}

/** What the sign-in form does with the server's answer. */
async function signsIn(get, who) {
  table = { ...ALIVE, "/api/auth/me": { user: who } };
  await act(async () => { get().setUser(who); });
  await settle();
}

const asked = (path) => fetch.mock.calls.filter(([u]) => String(u) === path).length;

beforeEach(() => {
  table = ALIVE;
  vi.stubGlobal("fetch", vi.fn((url) => respond(String(url))));
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a session that runs out mid-work", () => {
  it("still takes the seller's things off the screen at once", async () => {
    const { get, root } = await mountSignedIn();
    await atWork(get);
    await sessionRunsOut();
    expect(get().user).toBe(null);
    expect(get().session).toBe(null);
    expect(get().activeBulk).toBe(null);
    expect(get().listingsState.items).toEqual([]);
    expect(get().view).toBe("dashboard");
    expect(get().authOpen).toBe(true);
    await act(async () => { root.unmount(); });
  });

  it("returns the same seller, signing back in, to the listing that was open", async () => {
    const { get, root } = await mountSignedIn();
    await atWork(get);
    await sessionRunsOut();
    const before = asked("/api/listings/l1");

    await signsIn(get, LAHEY);
    expect(get().view).toBe("manage");
    expect(get().session?.sessionId).toBe("l1");
    expect(asked("/api/listings/l1")).toBe(before + 1);
    // Picked up once: the note of where they were is gone.
    expect(localStorage.getItem("thryft-u:7:resume")).toBe(null);
    await act(async () => { root.unmount(); });
  });

  it("does not return a different seller to it", async () => {
    const { get, root } = await mountSignedIn();
    await atWork(get);
    await sessionRunsOut();
    const before = asked("/api/listings/l1");

    await signsIn(get, RANDY);
    expect(get().user.id).toBe(8);
    expect(get().view).toBe("dashboard");
    expect(get().session).toBe(null);
    expect(asked("/api/listings/l1")).toBe(before);
    // And the first seller's note is deleted, not merely ignored.
    expect(localStorage.getItem("thryft-u:7:resume")).toBe(null);
    await act(async () => { root.unmount(); });
  });

  it("watches the same seller's running batch again", async () => {
    const { get, root } = await mountSignedIn();
    await atWork(get);
    await sessionRunsOut();
    // Kept on the device for them, not on the screen for anyone.
    expect(localStorage.getItem("thryft-u:7:bulk")).toBe(JSON.stringify({ jobId: "job-1" }));

    await signsIn(get, LAHEY);
    expect(get().activeBulk).toEqual({ jobId: "job-1" });
    await act(async () => { root.unmount(); });
  });

  it("does not hand the batch to a different seller, and deletes it", async () => {
    const { get, root } = await mountSignedIn();
    await atWork(get);
    await sessionRunsOut();

    await signsIn(get, RANDY);
    expect(get().activeBulk).toBe(null);
    expect(localStorage.getItem("thryft-u:7:bulk")).toBe(null);
    await act(async () => { root.unmount(); });
  });

  it("keeps the unsent edits for the same seller, and replays them on their return", async () => {
    const signedOut = vi.spyOn(editJournalSeam, "signedOut");
    const confirmed = vi.spyOn(editJournalSeam, "accountConfirmed");
    const { get, root } = await mountSignedIn();
    expect(confirmed).toHaveBeenLastCalledWith(7, expect.any(Object));
    await atWork(get);
    await sessionRunsOut();
    expect(signedOut).not.toHaveBeenCalled();

    confirmed.mockClear();
    await signsIn(get, LAHEY);
    expect(confirmed).toHaveBeenCalledWith(7, expect.any(Object));
    // The replay is told what is open, so it leaves that listing to the editor.
    const { isOpen } = confirmed.mock.calls[0][1];
    expect(isOpen("l1")).toBe(true);
    expect(isOpen("l2")).toBe(false);
    await act(async () => { root.unmount(); });
  });

  it("says so once, and promises only what signing back in does", async () => {
    const { get, root } = await mountSignedIn();
    await atWork(get);
    await sessionRunsOut();
    await sessionRunsOut();
    // One toast on screen, and one announcement of it: the toaster repeats a
    // toast's words in its own screen-reader live region (components/ui/
    // Toaster), which is the same saying, not a second one.
    const says = (nodes) => [...nodes]
      .filter((n) => /pick up where you left off/.test(n.textContent)).length;
    expect(says(document.querySelectorAll('[role="status"]'))).toBe(1);
    expect(says(document.querySelectorAll(".sr-only[aria-live] > *"))).toBe(1);
    await act(async () => { root.unmount(); });
  });
});

describe("signing out on purpose", () => {
  it("takes the seller's batch and screen with it, so signing back in starts fresh", async () => {
    const signedOut = vi.spyOn(editJournalSeam, "signedOut");
    const { get, root } = await mountSignedIn();
    await atWork(get);
    table = { ...GONE, "/api/auth/logout": { ok: true } };
    await act(async () => { await get().logout(); });
    expect(signedOut).toHaveBeenCalledWith(7);
    expect(localStorage.getItem("thryft-u:7:bulk")).toBe(null);
    expect(localStorage.getItem("thryft-u:7:resume")).toBe(null);
    expect(localStorage.getItem("thryft-account")).toBe(null);

    await signsIn(get, LAHEY);
    expect(get().activeBulk).toBe(null);
    expect(get().session).toBe(null);
    expect(get().view).toBe("dashboard");
    await act(async () => { root.unmount(); });
  });

  it("asks first when there are edits that have not reached the server", async () => {
    vi.spyOn(editJournalSeam, "unsentCount").mockReturnValue(2);
    const signedOut = vi.spyOn(editJournalSeam, "signedOut");
    const { get, root } = await mountSignedIn();
    table = { ...ALIVE, "/api/auth/logout": { ok: true } };
    let done = false;
    act(() => { get().logout().then(() => { done = true; }); });
    await settle();
    expect(document.body.textContent).toContain("Changes to 2 listings");
    const stay = [...document.querySelectorAll("button")]
      .find((b) => b.textContent.includes("Stay signed in"));
    await act(async () => { stay.click(); });
    await settle();
    expect(done).toBe(true);
    // Still signed in, nothing deleted, no sign-out sent.
    expect(get().user.id).toBe(7);
    expect(signedOut).not.toHaveBeenCalled();
    expect(asked("/api/auth/logout")).toBe(0);
    await act(async () => { root.unmount(); });
  });
});
