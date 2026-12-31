/* The ⋯ menu: the one popover the app has, and the three ways it closes.
 *
 * The editor's header carried five buttons and its bar four more, most of
 * them pressed once a month; they are one menu now (LISTING_REDESIGN.md,
 * "Header"). A menu that stays open over the form is a modal with no scrim,
 * so what these pin is the closing: a click anywhere outside, Escape, and
 * choosing an item all shut it -- and a screen reader hears a menu.
 *
 * And, since the audit of the phone build (DS-11, MG-07, MG-08, SH-11): focus
 * goes back to the trigger after Escape, Back or a choice; Back closes only
 * the menu; Escape in a menu inside a dialog leaves the dialog open; a
 * typed letter finds its item; a hint sits under its label instead of
 * squeezing it to nothing; and the list opens where it fits on the screen.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionGlobalConfig } from "framer-motion";
import { handleBack } from "@/lib/back";
import { Dialog } from "./Dialog";
import { Menu } from "./Menu";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;
let picked;

function render(items) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root.render(
      <div>
        <button type="button" id="elsewhere">elsewhere</button>
        <Menu label="More actions" items={items} />
      </div>,
    );
  });
  return host;
}

const ITEMS = () => [
  { label: "New listing", onSelect: () => picked.push("new") },
  { label: "Check with eBay", onSelect: () => picked.push("check") },
  null,
  { label: "Delete listing", danger: true, divider: true, onSelect: () => picked.push("delete") },
];

const trigger = () => host.querySelector('button[aria-haspopup="menu"]');
const menu = () => host.querySelector('[role="menu"]');
const items = () => [...host.querySelectorAll('[role="menuitem"]')];
const open = () => act(() => trigger().click());

let skipping;
beforeEach(() => {
  skipping = MotionGlobalConfig.skipAnimations;
  MotionGlobalConfig.skipAnimations = true;
  picked = [];
});

afterEach(() => {
  MotionGlobalConfig.skipAnimations = skipping;
  if (root) act(() => root.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe("the ⋯ menu", () => {
  it("is shut until pressed, and says so to a screen reader", () => {
    render(ITEMS());
    expect(menu()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    open();
    expect(menu()).toBeTruthy();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    // Every entry is a menu item; a null entry (an action this listing
    // does not have) draws nothing.
    expect(items().map((b) => b.textContent)).toEqual(
      ["New listing", "Check with eBay", "Delete listing"]);
  });

  it("runs the item and shuts on a choice", () => {
    render(ITEMS());
    open();
    act(() => items()[1].click());
    expect(picked).toEqual(["check"]);
    expect(menu()).toBeNull();
  });

  it("shuts on a click anywhere outside it", () => {
    render(ITEMS());
    open();
    act(() => {
      document.getElementById("elsewhere")
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(menu()).toBeNull();
    expect(picked).toEqual([]);
  });

  it("shuts on Escape", () => {
    render(ITEMS());
    open();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(menu()).toBeNull();
  });

  it("lands focus on the first item and walks the list with the arrow keys", () => {
    render(ITEMS());
    open();
    expect(document.activeElement).toBe(items()[0]);
    act(() => {
      menu().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(items()[1]);
    act(() => {
      menu().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(items()[0]);
    // Wraps: up from the first lands on the last.
    act(() => {
      menu().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(items()[2]);
  });

  it("marks a dangerous action and leaves a disabled one unpressable", () => {
    render([
      { label: "Delete listing", danger: true, onSelect: () => picked.push("delete") },
      { label: "Duplicate", disabled: true, onSelect: () => picked.push("dup") },
    ]);
    open();
    expect(items()[0].className).toContain("text-error-ink");
    expect(items()[1].disabled).toBe(true);
    act(() => items()[1].click());
    expect(picked).toEqual([]);
  });

  it("holds a radio set — a sort order — with the chosen one ticked", () => {
    render([
      { label: "Newest", checked: true, onSelect: () => picked.push("newest") },
      { label: "Cheapest", checked: false, onSelect: () => picked.push("cheapest") },
      { label: "Export", onSelect: () => picked.push("export") },
    ]);
    open();
    const radios = [...host.querySelectorAll('[role="menuitemradio"]')];
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    // A plain action in the same list stays a plain menuitem.
    expect(items().map((i) => i.textContent)).toEqual(["Export"]);
    act(() => radios[1].click());
    expect(picked).toEqual(["cheapest"]);
  });

  it("walks the radio items with the arrow keys too", () => {
    render([
      { label: "Newest", checked: true },
      { label: "Cheapest", checked: false },
    ]);
    open();
    const radios = [...host.querySelectorAll('[role="menuitemradio"]')];
    expect(document.activeElement).toBe(radios[0]);
    act(() => {
      menu().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[1]);
  });
});

const key = (el, k, extra = {}) => act(() => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra }));
});

describe("where focus goes when the menu closes", () => {
  it("goes back to the trigger after Escape", () => {
    render(ITEMS());
    open();
    key(document.activeElement, "Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("goes back to the trigger after a choice, before the choice runs", () => {
    let focusedWhenRun = null;
    render([{ label: "Delete listing", onSelect: () => { focusedWhenRun = document.activeElement; } }]);
    open();
    act(() => items()[0].click());
    expect(focusedWhenRun).toBe(trigger());
    expect(document.activeElement).toBe(trigger());
  });

  it("stays where an outside press put it", () => {
    render(ITEMS());
    open();
    const elsewhere = host.querySelector("#elsewhere");
    act(() => {
      elsewhere.focus();
      elsewhere.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("leaves the menu with Tab: the items are not stops of their own", () => {
    render(ITEMS());
    open();
    expect(items().every((b) => b.tabIndex === -1)).toBe(true);
    key(document.activeElement, "Tab");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});

describe("Back with a menu open", () => {
  it("closes the menu, reports the press handled, and goes no further", () => {
    render(ITEMS());
    open();
    let taken;
    act(() => { taken = handleBack(document); });
    expect(taken).toBe(true);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes only the menu when the menu is inside a dialog", () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root.render(
        <Dialog open onClose={() => picked.push("dialog closed")} title="Shipping">
          <Menu label="More actions" items={ITEMS()} />
        </Dialog>,
      );
    });
    const inDialog = () => document.querySelector('[role="dialog"] button[aria-haspopup="menu"]');
    act(() => inDialog().click());
    expect(document.querySelector('[role="menu"]')).toBeTruthy();
    key(document.activeElement, "Escape");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(picked).toEqual([]);
    // Back with the dialog up arrives as Escape on the window (lib/back.js).
    act(() => inDialog().click());
    act(() => { handleBack(document); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(picked).toEqual([]);
  });
});

describe("finding an item by typing", () => {
  const ORDERS = [
    { label: "Newest" }, { label: "Cheapest" }, { label: "Most views" }, { label: "Most watchers" },
  ];

  it("moves to the next item that starts with the letter typed", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      render(ORDERS);
      open();
      key(document.activeElement, "m");
      expect(document.activeElement.textContent).toBe("Most views");
      key(document.activeElement, "m");
      expect(document.activeElement.textContent).toBe("Most watchers");
      vi.setSystemTime(Date.now() + 600);   // a pause: a new search
      key(document.activeElement, "c");
      expect(document.activeElement.textContent).toBe("Cheapest");
    } finally { vi.useRealTimers(); }
  });

  it("reads letters typed together as one word", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      render(ORDERS);
      open();
      key(document.activeElement, "m");
      key(document.activeElement, "o");
      key(document.activeElement, "s");
      key(document.activeElement, "t");
      key(document.activeElement, " ");
      key(document.activeElement, "w");
      expect(document.activeElement.textContent).toBe("Most watchers");
    } finally { vi.useRealTimers(); }
  });
});

describe("an item with a hint", () => {
  it("draws the hint under the label, and never cuts the label short", () => {
    render([{ label: "Recommended", hint: "Buyers waiting first, then newest changes", checked: true }]);
    open();
    const item = host.querySelector('[role="menuitemradio"]');
    const label = item.querySelector("[data-label]");
    expect(label.textContent).toBe("Recommended");
    expect(label.className).toContain("block");
    expect(label.nextElementSibling.textContent).toBe("Buyers waiting first, then newest changes");
    expect(label.nextElementSibling.className).toContain("block");
    expect(menu().innerHTML).not.toContain("truncate");
  });

  it("keeps the list inside the width of the screen", () => {
    render(ITEMS());
    open();
    expect(menu().className).toContain("max-w-[min(22rem,calc(100vw-2rem))]");
  });

  it("gives every row the height of a fingertip", () => {
    render(ITEMS());
    open();
    expect(items().every((b) => b.className.includes("min-h-11") && b.className.includes("touch:min-h-12"))).toBe(true);
  });
});

describe("where the list opens", () => {
  // jsdom lays nothing out; these give the trigger a place on a 768px-tall
  // screen and the list a size, the way a phone would measure them.
  const place = (rect, size) => {
    const wrapper = trigger().parentElement;
    wrapper.getBoundingClientRect = () => ({ ...rect, width: rect.right - rect.left, height: rect.bottom - rect.top, x: rect.left, y: rect.top });
    const proto = HTMLElement.prototype;
    const sh = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    const ow = Object.getOwnPropertyDescriptor(proto, "offsetWidth");
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get() { return this.getAttribute?.("role") === "menu" ? size.height : 0; } });
    Object.defineProperty(proto, "offsetWidth", { configurable: true, get() { return this.getAttribute?.("role") === "menu" ? size.width : 0; } });
    return () => {
      if (sh) Object.defineProperty(Element.prototype, "scrollHeight", sh);
      if (ow) Object.defineProperty(proto, "offsetWidth", ow);
    };
  };

  it("opens upwards when it does not fit below and there is more room above", () => {
    render(ITEMS());
    const restore = place({ top: 600, bottom: 640, left: 300, right: 340 }, { height: 400, width: 260 });
    try {
      open();
      expect(menu().className).toContain("bottom-full");
      expect(menu().style.maxHeight).toBe("594px");   // 600 above it, less the 6px gap
    } finally { restore(); }
  });

  it("opens downwards when it fits, and scrolls inside itself rather than running off the screen", () => {
    render(ITEMS());
    const restore = place({ top: 100, bottom: 140, left: 300, right: 340 }, { height: 900, width: 260 });
    try {
      open();
      expect(menu().className).toContain("top-full");
      expect(menu().style.maxHeight).toBe(`${window.innerHeight - 140 - 6}px`);
      expect(menu().className).toContain("overflow-y-auto");
    } finally { restore(); }
  });

  it("slides back onto the screen when its trigger is near the edge", () => {
    render(ITEMS());
    const restore = place({ top: 100, bottom: 140, left: 20, right: 60 }, { height: 200, width: 260 });
    try {
      open();
      // Right-aligned to a trigger whose right edge is at 60px, a 260px list
      // would start at -200px; it moves right to start 8px from the edge.
      expect(menu().style.right).toBe("-208px");
    } finally { restore(); }
  });
});
