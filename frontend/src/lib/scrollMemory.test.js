/* Scroll memory: a screen comes back where the seller left it.
 *
 * The app is one document with one scroll position, so the shell keeps each
 * screen's position itself (lib/scrollMemory). Before it, a seller 40 cards
 * down Manage who opened a listing got the editor scrolled to its end, and
 * on closing it a different place in the list; and every screen change
 * scrolled to the top, so Back lost the place as well. Pinned here:
 *
 *   - which screens start at the top and which go back where they were
 *     (howToArrive, pure);
 *   - putting a screen back waits for it to be tall enough, gives up quietly
 *     after a short budget, and yields at once to the seller's own touch;
 *   - the outgoing screen keeps the position its own scrolling left, not the
 *     one the incoming screen clamps the document to;
 *   - with the real history (lib/back), Back restores and a tap does not.
 *
 * A stand-in window does the scrolling: jsdom lays nothing out, so it has no
 * scroll height to clamp against.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

let uninstall = () => {};

async function fresh() {
  vi.resetModules();
  return import("./scrollMemory");
}

/** A window that scrolls like a browser's: clamped to the document, one
 *  scroll event per call the test makes, and frames the test runs. */
function fakeWindow({ height = 5000, viewport = 800 } = {}) {
  const listeners = {};
  const frames = new Map();
  let nextFrame = 1;
  const w = {
    scrollY: 0,
    innerHeight: viewport,
    history: { scrollRestoration: "auto" },
    document: { documentElement: { scrollHeight: height } },
    scrollTo(a, b) {
      const y = typeof a === "object" ? a.top : b;
      const room = Math.max(0, w.document.documentElement.scrollHeight - w.innerHeight);
      w.scrollY = Math.max(0, Math.min(y, room));
    },
    addEventListener(t, f) { (listeners[t] ||= []).push(f); },
    removeEventListener(t, f) { listeners[t] = (listeners[t] || []).filter((g) => g !== f); },
    requestAnimationFrame(f) { frames.set(nextFrame, f); return nextFrame++; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout,
    // Test controls.
    fire(t) { (listeners[t] || []).forEach((f) => f({ type: t })); },
    frame() {
      const due = [...frames.values()];
      frames.clear();
      due.forEach((f) => f());
    },
    pendingFrames: () => frames.size,
    userScroll(y) { w.scrollTo(0, y); w.fire("scroll"); },
    setHeight(h) { w.document.documentElement.scrollHeight = h; },
  };
  return w;
}

afterEach(() => {
  uninstall();
  uninstall = () => {};
  vi.restoreAllMocks();
});

describe("which screens start at the top and which go back where they were", () => {
  const dashboard = { key: "dashboard", view: "dashboard", listing: null };
  const manage = { key: "manage/listings:active", view: "manage", listing: null };
  const sold = { key: "manage/listings:sold", view: "manage", listing: null };
  const editor = { key: "manage#listing:41", view: "manage", listing: "41" };
  const other = { key: "manage#listing:42", view: "manage", listing: "42" };
  const settings = { key: "settings", view: "settings", listing: null };

  it("the first screen of the page is left where the page opened", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(null, dashboard)).toEqual({ how: "keep", returnTo: null });
  });

  it("a screen the seller tapped to starts at the top", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(dashboard, manage).how).toBe("top");
    expect(howToArrive(manage, settings).how).toBe("top");
  });

  it("a screen Back or Forward put up goes back where it was", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(settings, manage, { byHistory: true }).how).toBe("restore");
  });

  it("opening a listing starts the editor at the top and remembers the list it came from", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(manage, editor)).toEqual({ how: "top", returnTo: manage.key });
  });

  it("closing the listing goes back to that list, where it was", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(editor, manage, { returnTo: manage.key })).toEqual({ how: "restore", returnTo: null });
  });

  it("a listing closed onto some other screen starts that screen at the top", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(editor, sold, { returnTo: manage.key }).how).toBe("top");
    expect(howToArrive(editor, settings, { returnTo: manage.key }).how).toBe("top");
  });

  it("moving from one listing to another opens it at the top and keeps the list to return to", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(editor, other, { returnTo: manage.key })).toEqual({ how: "top", returnTo: manage.key });
  });

  it("Back to a screen with a listing still open puts the editor back where it was", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(settings, editor, { byHistory: true, returnTo: manage.key }))
      .toEqual({ how: "restore", returnTo: manage.key });
  });

  it("another tab within the same screen leaves the position alone", async () => {
    const { howToArrive } = await fresh();
    expect(howToArrive(manage, sold).how).toBe("keep");
    expect(howToArrive(manage, sold, { byHistory: true }).how).toBe("keep");
  });

  it("a screen's two names are one screen, with one position", async () => {
    const { screenKey } = await fresh();
    expect(screenKey("list")).toBe(screenKey("new"));
    expect(screenKey("ebay")).toBe(screenKey("settings"));
    expect(screenKey("manage", { sub: "listings:active" })).toBe("manage/listings:active");
    expect(screenKey("manage", { sub: "listings:active", listing: 41 })).toBe("manage#listing:41");
  });
});

describe("putting a screen back", () => {
  it("takes scroll positions over from the browser", async () => {
    const m = await fresh();
    const w = fakeWindow();
    uninstall = m.installScrollMemory(w);
    expect(w.history.scrollRestoration).toBe("manual");
  });

  it("a tapped screen starts at the top and Back returns the last one to its place", async () => {
    const m = await fresh();
    const w = fakeWindow();
    uninstall = m.installScrollMemory(w);
    m.showScreen("manage/listings:active", "keep");
    w.userScroll(3000);
    m.showScreen("settings", "top");
    expect(w.scrollY).toBe(0);
    m.showScreen("manage/listings:active", "restore");
    expect(w.scrollY).toBe(3000);
  });

  it("waits, a frame at a time, for the screen to be tall enough", async () => {
    const m = await fresh();
    const w = fakeWindow({ height: 5000 });
    uninstall = m.installScrollMemory(w);
    m.showScreen("manage", "keep");
    w.userScroll(3000);
    m.showScreen("settings", "top");
    w.setHeight(1000); // the list draws in steps: short at first
    m.showScreen("manage", "restore");
    expect(w.scrollY).toBe(200);
    w.setHeight(2500);
    w.frame();
    expect(w.scrollY).toBe(1700);
    w.setHeight(6000);
    w.frame();
    expect(w.scrollY).toBe(3000);
    expect(w.pendingFrames()).toBe(0);
  });

  it("gives up quietly when the budget runs out, as far down as the page went", async () => {
    const m = await fresh();
    const w = fakeWindow({ height: 5000 });
    uninstall = m.installScrollMemory(w);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    m.showScreen("manage", "keep");
    w.userScroll(3000);
    m.showScreen("settings", "top");
    w.setHeight(1800);
    m.showScreen("manage", "restore");
    expect(w.scrollY).toBe(1000);
    now += m.RESTORE_BUDGET_MS;
    w.frame();
    expect(w.pendingFrames()).toBe(0);
    // Done waiting: the seller's own scrolling is written down again.
    w.userScroll(400);
    expect(m.rememberedOffset("manage")).toBe(400);
  });

  it("the seller touching the screen ends the wait: their scroll wins", async () => {
    const m = await fresh();
    const w = fakeWindow({ height: 5000 });
    uninstall = m.installScrollMemory(w);
    m.showScreen("manage", "keep");
    w.userScroll(3000);
    m.showScreen("settings", "top");
    w.setHeight(1000);
    m.showScreen("manage", "restore");
    w.fire("touchstart");
    w.setHeight(6000);
    w.frame();
    expect(w.scrollY).toBe(200);
    w.userScroll(150);
    expect(m.rememberedOffset("manage")).toBe(150);
  });

  it("the frames that put a screen back are not written down as the seller's scrolling", async () => {
    const m = await fresh();
    const w = fakeWindow({ height: 5000 });
    uninstall = m.installScrollMemory(w);
    m.showScreen("manage", "keep");
    w.userScroll(3000);
    m.showScreen("settings", "top");
    w.setHeight(1000);
    m.showScreen("manage", "restore");
    w.fire("scroll"); // the event for the partial scroll to 200
    expect(m.rememberedOffset("manage")).toBe(3000);
  });

  it("the list keeps the place its own scrolling left, not the one the editor clamps the page to", async () => {
    const m = await fresh();
    const w = fakeWindow({ height: 13500 });
    uninstall = m.installScrollMemory(w);
    m.showScreen("manage/listings:active", "keep");
    w.userScroll(6000);
    // The editor replaces the list: the document is suddenly much shorter,
    // and the browser clamps the position before anything else runs.
    w.setHeight(2300);
    w.scrollY = 1500;
    m.showScreen("manage#listing:41", "top");
    expect(w.scrollY).toBe(0);
    w.fire("scroll");
    expect(m.rememberedOffset("manage#listing:41")).toBe(0);
    expect(m.rememberedOffset("manage/listings:active")).toBe(6000);
    // Closed: the list is back, and so is the place.
    w.setHeight(13500);
    m.showScreen("manage/listings:active", "restore");
    expect(w.scrollY).toBe(6000);
  });

  it("a screen with no position yet is put back at the top", async () => {
    const m = await fresh();
    const w = fakeWindow();
    uninstall = m.installScrollMemory(w);
    m.showScreen("settings", "keep");
    w.userScroll(900);
    m.showScreen("manage", "restore");
    expect(w.scrollY).toBe(0);
  });
});

describe("with the real history", () => {
  it("Back puts a screen back where it was, and a tap on the same screen starts it at the top", async () => {
    vi.resetModules();
    const back = await import("./back");
    const m = await import("./scrollMemory");
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    history.replaceState(null, "", "/");
    const w = fakeWindow({ height: 9000 });
    const offScroll = m.installScrollMemory(w);
    const s = { go: null, view: null };
    function Store() {
      const [view, setView] = React.useState("dashboard");
      s.view = view;
      s.go = (v) => React.act(() => setView(v));
      back.useScreenHistory(view, setView);
      m.useScrollMemory(view, { sub: view === "manage" ? "listings:active" : "" });
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    await React.act(async () => { root.render(React.createElement(Store)); });
    const offHistory = back.installScreenHistory(window);
    uninstall = () => {
      offHistory();
      offScroll();
      React.act(() => root.unmount());
    };

    s.go("manage");
    w.userScroll(3000);
    s.go("settings");
    expect(w.scrollY).toBe(0);

    await React.act(async () => {
      history.back();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(s.view).toBe("manage");
    expect(w.scrollY).toBe(3000);

    s.go("settings");
    s.go("manage"); // a tap on the tab: a fresh start
    expect(w.scrollY).toBe(0);
  });
});
