/* The listing that was open before a reload or a restart, open again —
 * for the same account, and only when nothing has moved on since.
 *
 * lib/back hands over the listing that was open (back.restore.test.js pins
 * how it is remembered); this pins what the app does with it
 * (useReopenListing). The rules that matter most are the ones that keep it
 * from doing the wrong thing: never another seller's listing, never over a
 * screen the seller already left or a listing they already opened, and no
 * error toast for a listing deleted in the meantime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let app;
let arrival;
const noted = [];

vi.mock("@/store", () => ({
  useApp: () => app,
  EDITOR_VIEWS: ["new", "list", "manage"],
}));
vi.mock("@/lib/back", () => ({
  takeListingOnArrival: () => {
    const a = arrival;
    arrival = null;
    return a;
  },
  noteOpenListing: (view, listing) => noted.push({ view, listing }),
}));

const { useReopenListing } = await import("./useReopenListing");

let root;
let host;

function Probe() {
  useReopenListing();
  return null;
}

function render() {
  act(() => { root.render(<Probe />); });
}

function signedIn(id = 7, items = [{ id: 41 }, { id: 42 }]) {
  app.user = { id };
  app.listingsState = { loaded: true, authed: true, error: "", items, truncated: false };
}

beforeEach(() => {
  noted.length = 0;
  arrival = null;
  app = {
    view: "manage",
    session: null,
    user: null,
    listingsState: { loaded: false, authed: false, error: "", items: [], truncated: false },
    openListing: vi.fn(),
  };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("reopening the listing that was open", () => {
  it("waits for the account and its listings, then opens it once", () => {
    arrival = { id: 41, user: 7 };
    render();
    expect(app.openListing).not.toHaveBeenCalled();
    app.user = { id: 7 };
    render();
    expect(app.openListing).not.toHaveBeenCalled();
    signedIn(7);
    render();
    expect(app.openListing).toHaveBeenCalledWith(41);
    app.listingsState = { ...app.listingsState, items: [...app.listingsState.items] };
    render();
    expect(app.openListing).toHaveBeenCalledTimes(1);
  });

  it("never opens another account's listing", () => {
    arrival = { id: 41, user: 7 };
    render();
    signedIn(8);
    render();
    expect(app.openListing).not.toHaveBeenCalled();
    // Even if the first seller signs back in later in this page.
    signedIn(7);
    render();
    expect(app.openListing).not.toHaveBeenCalled();
  });

  it("says nothing about a listing that is no longer among the seller's", () => {
    arrival = { id: 99, user: 7 };
    render();
    signedIn(7);
    render();
    expect(app.openListing).not.toHaveBeenCalled();
  });

  it("asks the server when the listings it has are only the newest page", () => {
    arrival = { id: 99, user: 7 };
    render();
    signedIn(7);
    app.listingsState.truncated = true;
    render();
    expect(app.openListing).toHaveBeenCalledWith(99);
  });

  it("leaves it closed when the seller has already moved to another screen", () => {
    arrival = { id: 41, user: 7 };
    render();
    app.view = "settings";
    signedIn(7);
    render();
    app.view = "manage";
    render();
    expect(app.openListing).not.toHaveBeenCalled();
  });

  it("leaves it closed when the seller has already opened a listing", () => {
    arrival = { id: 41, user: 7 };
    render();
    app.session = { sessionId: 42 };
    signedIn(7);
    render();
    expect(app.openListing).not.toHaveBeenCalled();
  });

  it("does nothing on a fresh start", () => {
    render();
    signedIn(7);
    render();
    expect(app.openListing).not.toHaveBeenCalled();
  });

  it("hands it to the store's quiet, account-checked restoreListing where the store has one", () => {
    app.restoreListing = vi.fn();
    arrival = { id: 99, user: 7 };
    render();
    signedIn(7);
    app.listingsState.truncated = true;
    render();
    expect(app.restoreListing).toHaveBeenCalledTimes(1);
    expect(app.restoreListing).toHaveBeenCalledWith(99, { account: 7 });
    expect(app.openListing).not.toHaveBeenCalled();
  });
});

describe("telling the history which listing is open", () => {
  it("names the open listing and its account on the editor's screens", () => {
    signedIn(7);
    app.session = { sessionId: 41 };
    render();
    expect(noted.at(-1)).toEqual({ view: "manage", listing: { id: 41, user: 7 } });
    app.session = null;
    render();
    expect(noted.at(-1)).toEqual({ view: "manage", listing: null });
  });

  it("says nothing from another screen, so Back to the editor still names its listing", () => {
    signedIn(7);
    app.session = { sessionId: 41 };
    render();
    const before = noted.length;
    app.view = "settings";
    render();
    expect(noted.length).toBe(before);
  });
});
