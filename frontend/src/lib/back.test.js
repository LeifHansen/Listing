/* Back goes to the previous screen, on the web as in the Android shell.
 *
 * The screens are React state, not pages, so the browser's history has to be
 * told about them (lib/back). Pinned here, against jsdom's real history —
 * which fires popstate on history.back(), a task later, like a browser:
 *
 *   - each screen change is one history entry, and Back walks them;
 *   - an open dialog, then the screen's own back (the editor), take the
 *     press first, and doing so costs no screen;
 *   - Android's button runs the same chain, and the arrival screen is the
 *     floor on both: nothing in the app takes the press there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let uninstall = () => {};

async function fresh() {
  vi.resetModules();
  return import("./back");
}

// Inside act(), so the screen a popstate set is drawn before the test looks:
// a bare timer could fire in the same turn as jsdom's traversal on a busy
// machine, before React had drawn anything.
const settle = async () => {
  const { act } = await import("react");
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
};

/** The store, as far as the history is concerned: a component holding
 *  `view` and calling useScreenHistory with it, the way AppProvider does.
 *  `go` is a tap on the nav; `shown` is every screen the history put up. */
async function mountStore(back, initial = "dashboard") {
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const s = { view: initial, shown: [], go: null };
  function Store() {
    const [view, setView] = React.useState(initial);
    s.view = view;
    s.go = (v) => React.act(() => setView(v));
    back.useScreenHistory(view, (v) => { s.shown.push(v); setView(v); });
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => { root.render(React.createElement(Store)); });
  uninstall = back.installScreenHistory(window);
  return s;
}

beforeEach(() => {
  document.body.innerHTML = "";
  // Start every test on a clean arrival entry.
  history.replaceState(null, "", "/");
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
});

describe("the screens in the browser's history", () => {
  it("tags the entry the app arrived on, and pushes one per screen change", async () => {
    const back = await fresh();
    const push = vi.spyOn(history, "pushState");
    const s = await mountStore(back);
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 0 } });
    s.go("manage");
    s.go("settings");
    s.go("settings"); // the screen already showing: not a new entry
    expect(push).toHaveBeenCalledTimes(2);
    expect(history.state).toEqual({ screen: { view: "settings", depth: 2 } });
    push.mockRestore();
  });

  it("keeps another piece of state the arrival entry already had", async () => {
    const back = await fresh();
    history.replaceState({ theirs: 1 }, "");
    await mountStore(back);
    expect(history.state).toEqual({ theirs: 1, screen: { view: "dashboard", depth: 0 } });
  });

  it("the browser's Back puts the previous screen up, and Forward the next", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("settings");
    history.back();
    await settle();
    expect(s.shown).toEqual(["manage"]);
    history.back();
    await settle();
    expect(s.shown).toEqual(["manage", "dashboard"]);
    history.forward();
    await settle();
    expect(s.shown).toEqual(["manage", "dashboard", "manage"]);
    // The screen history itself just changed is not pushed again.
    expect(history.state).toEqual({ screen: { view: "manage", depth: 1 } });
  });

  it("an open dialog takes the press, through its own Escape, and no screen is lost", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("settings");
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    const keys = [];
    const onKey = (e) => keys.push(e.key);
    window.addEventListener("keydown", onKey);
    history.back();
    await settle();
    window.removeEventListener("keydown", onKey);
    expect(keys).toEqual(["Escape"]);
    expect(s.shown).toEqual([]);
    expect(s.view).toBe("settings");
    // The entry the browser dropped is back, so the next Back is a real one.
    expect(history.state).toEqual({ screen: { view: "settings", depth: 1 } });
    dialog.remove();
    history.back();
    await settle();
    expect(s.shown).toEqual(["dashboard"]);
  });

  it("then the screen's own back (the editor), ahead of the previous screen", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("new");
    const editor = vi.fn(() => true);
    const off = back.onBackButton(editor, 10);
    history.back();
    await settle();
    expect(editor).toHaveBeenCalledTimes(1);
    expect(s.view).toBe("new");
    expect(history.state).toEqual({ screen: { view: "new", depth: 1 } });
    off();
    history.back();
    await settle();
    expect(s.shown).toEqual(["dashboard"]);
  });

  it("a handler that declines passes the press on to the previous screen", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    const off = back.onBackButton(() => false);
    history.back();
    await settle();
    off();
    expect(s.shown).toEqual(["dashboard"]);
  });

  it("a reload reopens the screen that was showing, with the screens behind it still behind", async () => {
    let back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    s.go("settings");
    // A reload: new module state, the entry's own state intact. The store
    // opens on what the entry names (its useState reads screenOnArrival).
    uninstall();
    back = await fresh();
    expect(back.screenOnArrival()).toBe("settings");
    const again = await mountStore(back, back.screenOnArrival());
    expect(history.state).toEqual({ screen: { view: "settings", depth: 2 } });
    history.back();
    await settle();
    expect(again.shown).toEqual(["manage"]);
  });

  it("a fresh arrival names no screen: the store opens where it always did", async () => {
    const back = await fresh();
    expect(back.screenOnArrival()).toBe(null);
    history.replaceState({ theirs: 1 }, "");
    expect(back.screenOnArrival()).toBe(null);
  });
});

describe("the same chain from Android's button (handleBack)", () => {
  it("goes back a screen through the history, without asking the dialogs twice", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    s.go("manage");
    expect(back.handleBack(document)).toBe(true);
    // The press was already offered above the screens; a dialog that opens
    // before the popstate lands (it cannot, but the rule is the point) is
    // not asked again — the popstate only applies the screen.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    await settle();
    expect(s.shown).toEqual(["dashboard"]);
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 0 } });
  });

  it("takes nothing on the arrival screen with nothing open: the app may be left", async () => {
    const back = await fresh();
    const s = await mountStore(back);
    const push = vi.spyOn(history, "pushState");
    expect(back.handleBack(document)).toBe(false);
    await settle();
    expect(s.shown).toEqual([]);
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });

  it("before any screen is recorded, a popstate is not the app's to answer", async () => {
    const back = await fresh();
    uninstall = back.installScreenHistory(window);
    history.pushState({ screen: { view: "manage", depth: 1 } }, "");
    history.back();
    await settle();
    // Nothing threw, nothing was pushed back; recordScreen still tags arrival.
    back.recordScreen("dashboard");
    expect(history.state).toEqual({ screen: { view: "dashboard", depth: 0 } });
  });
});
