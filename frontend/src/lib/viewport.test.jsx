/* The screen-edge system: the keyboard, and the bars that report their size.
 *
 * jsdom has no layout and no visualViewport, so each test stands in the
 * numbers a phone would give. The two ways a webview makes room for a
 * keyboard (over the page, or by resizing it) are pinned separately, because
 * handling one and not the other is exactly how a publish bar ends up under
 * a keyboard on one platform and not the other.
 */
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installViewport, keyboardState, summonsKeyboard, useActionBar, useImmersive,
  useTabBar, useTopBar,
} from "./viewport";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The repo has no testing-library: mount with React itself.
const mounted = new Set();
function render(element) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const reactRoot = createRoot(host);
  act(() => { reactRoot.render(element); });
  const view = {
    rerender(next) { act(() => { reactRoot.render(next); }); },
    unmount() {
      if (!mounted.delete(view)) return;
      act(() => { reactRoot.unmount(); });
      host.remove();
    },
  };
  mounted.add(view);
  return view;
}
function cleanup() {
  for (const view of [...mounted]) view.unmount();
}

const root = () => document.documentElement;
const inset = () => root().style.getPropertyValue("--keyboard-inset");
const open = () => root().getAttribute("data-keyboard") === "open";
const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

// A stand-in for window.visualViewport.
function fakeVisual(height) {
  const listeners = {};
  return {
    height, offsetTop: 0,
    addEventListener: (name, fn) => { (listeners[name] ||= new Set()).add(fn); },
    removeEventListener: (name, fn) => { listeners[name]?.delete(fn); },
    fire(name) { for (const fn of listeners[name] || []) fn(); },
  };
}

function field(tag = "input", type) {
  const el = document.createElement(tag);
  if (type) el.setAttribute("type", type);
  document.body.appendChild(el);
  return el;
}

let uninstall = () => {};
const realHeight = window.innerHeight;
const realWidth = window.innerWidth;
const realVisual = window.visualViewport;

function screen({ height, width = 390, visual }) {
  window.innerHeight = height;
  window.innerWidth = width;
  Object.defineProperty(window, "visualViewport", { value: visual, configurable: true });
}

beforeEach(() => {
  document.body.innerHTML = "";
  root().removeAttribute("style");
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
  cleanup();
  window.innerHeight = realHeight;
  window.innerWidth = realWidth;
  Object.defineProperty(window, "visualViewport", { value: realVisual, configurable: true });
});

describe("summonsKeyboard", () => {
  it("is true for what is typed into", () => {
    expect(summonsKeyboard(field("input"))).toBe(true);
    expect(summonsKeyboard(field("input", "search"))).toBe(true);
    expect(summonsKeyboard(field("textarea"))).toBe(true);
    const div = document.createElement("div");
    Object.defineProperty(div, "isContentEditable", { value: true });
    expect(summonsKeyboard(div)).toBe(true);
  });

  it("is false for controls that only look like inputs", () => {
    expect(summonsKeyboard(field("input", "checkbox"))).toBe(false);
    expect(summonsKeyboard(field("input", "file"))).toBe(false);
    expect(summonsKeyboard(field("input", "range"))).toBe(false);
    expect(summonsKeyboard(field("select"))).toBe(false);
    expect(summonsKeyboard(field("button"))).toBe(false);
    expect(summonsKeyboard(null)).toBe(false);
  });
});

describe("keyboardState", () => {
  it("a keyboard laid over the page reports how much it covers", () => {
    // iOS: the layout stays 844 tall, the visual viewport shrinks to 508.
    expect(keyboardState({
      layoutHeight: 844, baseline: 844, visual: { height: 508, offsetTop: 0 }, typing: true,
    })).toEqual({ open: true, inset: 336 });
  });

  it("counts the page having scrolled up under the keyboard", () => {
    // iOS scrolls the focused field into view: the visual viewport's top
    // moves down the layout, and less of the bottom is covered.
    expect(keyboardState({
      layoutHeight: 844, baseline: 844, visual: { height: 508, offsetTop: 200 }, typing: true,
    })).toEqual({ open: true, inset: 136 });
  });

  it("a keyboard that resized the page is open, and covers nothing", () => {
    // Android adjustResize: the layout itself is 300px shorter.
    expect(keyboardState({
      layoutHeight: 500, baseline: 800, visual: { height: 500, offsetTop: 0 }, typing: true,
    })).toEqual({ open: true, inset: 0 });
  });

  it("a shorter page with nothing focused is not a keyboard", () => {
    expect(keyboardState({
      layoutHeight: 500, baseline: 800, visual: { height: 500, offsetTop: 0 }, typing: false,
    })).toEqual({ open: false, inset: 0 });
  });

  it("an address bar collapsing is not a keyboard", () => {
    expect(keyboardState({
      layoutHeight: 720, baseline: 800, visual: { height: 720, offsetTop: 0 }, typing: true,
    })).toEqual({ open: false, inset: 0 });
  });

  it("pinch-zoom's few pixels are not a keyboard", () => {
    expect(keyboardState({
      layoutHeight: 844, baseline: 844, visual: { height: 800, offsetTop: 0 }, typing: false,
    })).toEqual({ open: false, inset: 0 });
  });

  it("a page zoomed in is not a keyboard, however much of it is out of view", () => {
    // At 200% text on a 320px phone a word too long for its card makes the
    // page 358px wide; the browser widens the layout to fit (358 x 636) and
    // shows 320 x 568 of it. Pinch-zoom shows a smaller part still.
    expect(keyboardState({
      layoutHeight: 636, layoutWidth: 358, baseline: 636,
      visual: { width: 320, height: 568, offsetTop: 0 }, typing: false,
    })).toEqual({ open: false, inset: 0 });
    expect(keyboardState({
      layoutHeight: 844, layoutWidth: 390, baseline: 844,
      visual: { width: 195, height: 422, offsetTop: 0 }, typing: true,
    })).toEqual({ open: false, inset: 0 });
  });

  it("a keyboard over a zoomed-in page is still a keyboard", () => {
    expect(keyboardState({
      layoutHeight: 636, layoutWidth: 358, baseline: 636,
      visual: { width: 320, height: 268, offsetTop: 0 }, typing: true,
    })).toEqual({ open: true, inset: 368 });
  });

  it("works without a visual viewport at all", () => {
    expect(keyboardState({ layoutHeight: 500, baseline: 800, visual: null, typing: true }))
      .toEqual({ open: true, inset: 0 });
  });
});

describe("installViewport", () => {
  it("starts closed", () => {
    screen({ height: 844, visual: fakeVisual(844) });
    uninstall = installViewport();
    expect(inset()).toBe("0px");
    expect(open()).toBe(false);
  });

  it("lifts pinned bars over a keyboard laid on the page, and lets go after", async () => {
    const visual = fakeVisual(844);
    screen({ height: 844, visual });
    uninstall = installViewport();
    field().focus();
    visual.height = 508;
    visual.fire("resize");
    await frame();
    expect(inset()).toBe("336px");
    expect(open()).toBe(true);

    document.activeElement.blur();
    visual.height = 844;
    visual.fire("resize");
    await frame();
    expect(inset()).toBe("0px");
    expect(open()).toBe(false);
  });

  it("knows a resizing keyboard by the page getting shorter under a field", async () => {
    const visual = fakeVisual(800);
    screen({ height: 800, visual });
    uninstall = installViewport();
    field("textarea").focus();
    await frame();
    window.innerHeight = 480;
    visual.height = 480;
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(open()).toBe(true);
    expect(inset()).toBe("0px");
  });

  it("does not call a rotation a keyboard", async () => {
    const visual = fakeVisual(844);
    screen({ height: 844, width: 390, visual });
    uninstall = installViewport();
    field().focus();
    await frame();
    // Landscape: much shorter, but so is everything.
    window.innerHeight = 390;
    window.innerWidth = 844;
    visual.height = 390;
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(open()).toBe(false);
  });

  it("keeps the tab bar when large text makes the page wider than the screen", async () => {
    // What a 320px phone at 200% text reports once a word on Home is too
    // long for its card: a layout widened to 358 x 636, a view of 320 x 568.
    const visual = fakeVisual(568);
    visual.width = 320;
    screen({ height: 636, width: 358, visual });
    uninstall = installViewport();
    await frame();
    expect(open()).toBe(false);
    expect(inset()).toBe("0px");
  });

  it("believes the shell when it announces the keyboard first", async () => {
    screen({ height: 844, visual: fakeVisual(844) });
    uninstall = installViewport();
    window.dispatchEvent(new Event("keyboardWillShow"));
    await frame();
    expect(open()).toBe(true);
    window.dispatchEvent(new Event("keyboardDidHide"));
    await frame();
    expect(open()).toBe(false);
  });

  it("cleans up after itself", () => {
    screen({ height: 844, visual: fakeVisual(844) });
    installViewport()();
    expect(inset()).toBe("");
    expect(open()).toBe(false);
  });
});

describe("bars that report their own size", () => {
  // jsdom lays nothing out; give an element the box a browser would.
  function box(el, rect) {
    el.getBoundingClientRect = () => ({ top: 0, height: 0, ...rect });
    el.getClientRects = () => (rect ? [rect] : []);
  }

  function TabBar({ rect }) {
    const ref = useRef(null);
    useTabBar(ref);
    return <div ref={(el) => { ref.current = el; if (el) box(el, rect); }} />;
  }
  function ActionBar({ rect }) {
    const ref = useRef(null);
    useActionBar(ref);
    return <div ref={(el) => { ref.current = el; if (el) box(el, rect); }} />;
  }
  function TopBar({ rect }) {
    const ref = useRef(null);
    useTopBar(ref);
    return <div ref={(el) => { ref.current = el; if (el) box(el, rect); }} />;
  }
  const KINDS = { tab: TabBar, action: ActionBar, top: TopBar };
  const Bar = ({ kind, rect }) => {
    const Kind = KINDS[kind];
    return <Kind rect={rect} />;
  };

  it("the tab bar publishes how far up from the bottom it reaches", () => {
    window.innerHeight = 844;
    const view = render(<Bar kind="tab" rect={{ top: 760, height: 72 }} />);
    expect(root().style.getPropertyValue("--tabbar-measured")).toBe("84px");
    view.unmount();
    expect(root().style.getPropertyValue("--tabbar-measured")).toBe("");
  });

  it("a hidden tab bar takes no room", () => {
    window.innerHeight = 844;
    render(<Bar kind="tab" rect={null} />);
    expect(root().style.getPropertyValue("--tabbar-measured")).toBe("");
  });

  it("the phone's app bar publishes its height, and nothing when it is hidden", () => {
    const view = render(<Bar kind="top" rect={{ top: 59, height: 56 }} />);
    expect(root().style.getPropertyValue("--topbar-measured")).toBe("56px");
    view.unmount();
    expect(root().style.getPropertyValue("--topbar-measured")).toBe("");
    // display: none, as it is in the desktop shell and in a full-screen flow.
    render(<Bar kind="top" rect={null} />);
    expect(root().style.getPropertyValue("--topbar-measured")).toBe("");
  });

  it("an action bar publishes its height, and takes it back when it goes", () => {
    const view = render(<Bar kind="action" rect={{ top: 700, height: 64 }} />);
    expect(root().style.getPropertyValue("--actionbar-space")).toBe("64px");
    view.unmount();
    expect(root().style.getPropertyValue("--actionbar-space")).toBe("");
  });

  it("two action bars at once make room for the taller", () => {
    const one = render(<Bar kind="action" rect={{ top: 700, height: 64 }} />);
    const two = render(<Bar kind="action" rect={{ top: 600, height: 112 }} />);
    expect(root().style.getPropertyValue("--actionbar-space")).toBe("112px");
    two.unmount();
    expect(root().style.getPropertyValue("--actionbar-space")).toBe("64px");
    one.unmount();
    expect(root().style.getPropertyValue("--actionbar-space")).toBe("");
  });
});

describe("a full-screen flow", () => {
  function Flow({ open }) {
    useImmersive(open);
    return null;
  }

  it("flags <html> while it is open, and only then", () => {
    const view = render(<Flow open={false} />);
    expect(root().hasAttribute("data-nav")).toBe(false);
    view.rerender(<Flow open />);
    expect(root().getAttribute("data-nav")).toBe("hidden");
    view.rerender(<Flow open={false} />);
    expect(root().hasAttribute("data-nav")).toBe(false);
  });

  it("gives the bars back when the screen that asked goes away", () => {
    const view = render(<Flow open />);
    expect(root().getAttribute("data-nav")).toBe("hidden");
    view.unmount();
    expect(root().hasAttribute("data-nav")).toBe(false);
  });

  it("keeps the bars aside until every flow that asked has closed", () => {
    // The shell asks for the editor and a screen may ask for a flow of its
    // own (a conversation): the first to close must not bring the bars back
    // over the other.
    const shell = render(<Flow open />);
    const screen = render(<Flow open />);
    shell.rerender(<Flow open={false} />);
    expect(root().getAttribute("data-nav")).toBe("hidden");
    screen.unmount();
    expect(root().hasAttribute("data-nav")).toBe(false);
    shell.unmount();
    expect(root().hasAttribute("data-nav")).toBe(false);
  });
});
