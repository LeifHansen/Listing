/* A long list renders in steps, and comes back as long as it was.

   Manage used to mount every listing at once; useRenderWindow is what holds
   the rest back until the seller scrolls towards them. Two promises are
   pinned here besides the stepping itself: nothing is held back where the
   browser cannot report the scroll (every row renders, as before), and a list
   that mounts again under the same key renders at least the rows it had, so
   the scroll position the shell puts back has rows to land on (D10). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { forgetRenderWindows, rememberedRows, useRenderWindow } from "./useRenderWindow";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// A stand-in for the browser's IntersectionObserver. `reach` is how far down
// the list the screen plus the margin goes, in rows: the end of what is
// rendered is "intersecting" while it sits within that. Observing reports the
// state straight away, as the real one does.
let reach = 0;
let observers = [];
const rendered = () => document.querySelectorAll("[data-row]").length;
class FakeObserver {
  constructor(cb, options) {
    this.cb = cb;
    this.options = options;
    this.targets = [];
    observers.push(this);
  }
  observe(el) {
    this.targets.push(el);
    this.cb([{ target: el, isIntersecting: rendered() <= reach }]);
  }
  disconnect() {
    this.targets = [];
    observers = observers.filter((o) => o !== this);
  }
}

// The seller scrolls until `n` rows are within reach.
function scrollTo(n) {
  reach = n;
  act(() => {
    for (const o of [...observers]) {
      for (const el of o.targets) o.cb([{ target: el, isIntersecting: rendered() <= reach }]);
    }
  });
}

let root;
let host;
let api;

function Rows({ total, listKey, step }) {
  const { count, hasMore, more, sentinelRef } = useRenderWindow(total, { key: listKey, step });
  useEffect(() => { api = { hasMore, more }; });
  return (
    <div>
      {Array.from({ length: count }, (_, i) => <p key={i} data-row={i} />)}
      {hasMore && <div ref={sentinelRef} data-sentinel />}
    </div>
  );
}

function mount(props) {
  act(() => root.render(<Rows step={40} {...props} />));
}

const rows = () => host.querySelectorAll("[data-row]").length;

beforeEach(() => {
  forgetRenderWindows();
  reach = 0;
  observers = [];
  globalThis.IntersectionObserver = FakeObserver;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete globalThis.IntersectionObserver;
});

describe("stepping through a long list", () => {
  it("renders the first step and holds the rest back", () => {
    mount({ total: 300, listKey: "a" });

    expect(rows()).toBe(40);
    expect(api.hasMore).toBe(true);
  });

  it("renders the next step when the end of the list comes within reach", () => {
    mount({ total: 300, listKey: "a" });

    scrollTo(40);

    expect(rows()).toBe(80);
  });

  it("keeps stepping while the end is still in reach, and no further", () => {
    mount({ total: 300, listKey: "a" });

    // One scroll that brings 100 rows into reach: 40 is short, 80 is short,
    // 120 is past it. No second scroll needed for the second step.
    scrollTo(100);

    expect(rows()).toBe(120);
  });

  it("stops at the end of the list", () => {
    mount({ total: 90, listKey: "a" });

    scrollTo(1000);

    expect(rows()).toBe(90);
    expect(api.hasMore).toBe(false);
    expect(host.querySelector("[data-sentinel]")).toBeNull();
  });

  it("renders the next step when asked to (the Show more button)", () => {
    mount({ total: 300, listKey: "a" });

    act(() => api.more());

    expect(rows()).toBe(80);
  });

  it("never renders more rows than there are", () => {
    mount({ total: 12, listKey: "a" });

    expect(rows()).toBe(12);
    expect(api.hasMore).toBe(false);
  });

  it("watches with a margin, so the next cards are there before the thumb is", () => {
    mount({ total: 300, listKey: "a" });

    expect(observers[0].options.rootMargin).toBe("1500px");
  });
});

describe("where the browser cannot report the scroll", () => {
  it("renders every row, as the screen did before it stepped", () => {
    delete globalThis.IntersectionObserver;

    mount({ total: 300, listKey: "a" });

    expect(rows()).toBe(300);
    expect(api.hasMore).toBe(false);
  });
});

describe("coming back to a list", () => {
  it("renders at least as many rows as it had when the same list mounts again", () => {
    mount({ total: 300, listKey: "manage:active" });
    act(() => api.more());
    act(() => api.more());
    expect(rows()).toBe(120);

    act(() => root.unmount());
    root = createRoot(host);
    mount({ total: 300, listKey: "manage:active" });

    expect(rows()).toBe(120);
    expect(rememberedRows("manage:active")).toBe(120);
  });

  it("starts a different list from the top, and keeps the first one's count for later", () => {
    mount({ total: 300, listKey: "manage:active" });
    act(() => api.more());

    mount({ total: 300, listKey: "manage:inactive" });
    expect(rows()).toBe(40);
    // The first list's count is still there for a remount to find.
    expect(rememberedRows("manage:active")).toBe(80);

    mount({ total: 300, listKey: "manage:active" });
    // While mounted, coming back to a list is a new question asked from the
    // top of the screen: it starts short. The memory is for a REMOUNT.
    expect(rows()).toBe(40);
  });

  it("forgets the oldest lists first, so the memory stays small", () => {
    for (let i = 0; i < 30; i += 1) {
      act(() => root.unmount());
      root = createRoot(host);
      mount({ total: 300, listKey: `list-${i}` });
      act(() => api.more());
    }

    expect(rememberedRows("list-0")).toBeUndefined();
    expect(rememberedRows("list-29")).toBe(80);
  });
});
