/* Manage renders a large store a step at a time.
 *
 * The grid used to mount every listing the seller owns: at 300 that was a
 * 15,000-node page and seconds of a frozen phone on every open, sort and
 * layout switch (audit MG-03). It now renders forty cards and brings forty
 * more as the seller scrolls towards the end. What must NOT change with it is
 * everything that works on the whole tab: Select all ticks every listing in
 * it, not the forty on screen. And a seller who comes back to the same list
 * gets as many cards as they had reached, so the scroll position the shell
 * puts back has a card to land on (decision D10). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { live, mountManage } from "@/test/manageHarness";
import { forgetRenderWindows } from "@/lib/useRenderWindow";

// The browser's IntersectionObserver, played by hand: `reach` is how many
// cards down the screen (plus its margin) goes. Observing reports straight
// away, as the real one does.
let reach = 0;
let observers = [];
const rendered = () => document.querySelectorAll("[data-listing-open]").length;
class FakeObserver {
  constructor(cb) {
    this.cb = cb;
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

async function scrollTo(n) {
  reach = n;
  await act(async () => {
    for (const o of [...observers]) {
      for (const el of o.targets) o.cb([{ target: el, isIntersecting: rendered() <= reach }]);
    }
  });
}

const store = (n) => Array.from({ length: n }, (_, i) => live(
  `l${i + 1}`, `Listing number ${i + 1}`, { price: 10 + i }));

let q;

beforeEach(() => {
  forgetRenderWindows();
  reach = 0;
  observers = [];
  window.localStorage.clear();
});

afterEach(async () => {
  await q?.unmount();
  q = null;
});

// The harness stubs fetch and unstubs every global when it unmounts, so the
// observer goes in through the same door, after each mount.
async function open(listings) {
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  q = await mountManage(listings);
  return q;
}

describe("a large store", () => {
  it("opens with the first forty cards and says how many more there are", async () => {
    await open(store(120));

    expect(rendered()).toBe(40);
    expect(q.text()).toContain("40 of 120 shown");
    // The tab still counts the whole store.
    expect(q.button("Active").textContent).toContain("120");
  });

  it("brings the next cards on as the seller scrolls towards the end", async () => {
    await open(store(120));

    await scrollTo(40);

    expect(rendered()).toBe(80);
  });

  it("renders every card once the seller has scrolled to the end", async () => {
    await open(store(120));

    await scrollTo(1000);

    expect(rendered()).toBe(120);
    expect(q.button("Show more listings")).toBeUndefined();
  });

  it("has a Show more that brings the next cards and moves the focus to the first of them", async () => {
    await open(store(120));

    await q.click(q.button("Show more listings"));

    expect(rendered()).toBe(80);
    const focused = document.activeElement;
    expect(focused?.hasAttribute("data-listing-open")).toBe(true);
    expect(focused.closest("[data-row]").getAttribute("data-row")).toBe("40");
    expect(focused.textContent).toContain("Listing number 41");
  });

  it("ticks every listing in the tab with Select all, not only the cards on screen", async () => {
    await open(store(120));

    await q.click(q.ticks()[0]);
    const selectAll = [...document.querySelectorAll("label")]
      .find((l) => l.textContent.includes("Select all")).querySelector("input");
    await q.click(selectAll);

    expect(q.text()).toContain("(120 of 120)");
    expect(rendered()).toBe(40);
  });

  it("starts another tab from its first cards", async () => {
    await open(store(120));
    await scrollTo(1000);
    expect(rendered()).toBe(120);

    // Back up to the tabs, and over to another one.
    await scrollTo(4);
    await q.click(q.button("All"));

    expect(rendered()).toBe(40);
  });
});

describe("coming back to the same list", () => {
  it("renders as many cards as the seller had reached, so there is somewhere to scroll back to", async () => {
    await open(store(120));
    await q.click(q.button("Show more listings"));
    await q.click(q.button("Show more listings"));
    expect(rendered()).toBe(120);

    await q.unmount();
    await open(store(120));

    expect(rendered()).toBe(120);
  });

  it("puts the cards back without making them rise in a second time", async () => {
    // The first visit's top cards come in with a small rise: their opacity
    // is the animation's to set, from 0 up. The page the seller left, put
    // back, just is: no opacity of its own at any moment.
    const firstCard = () => document.querySelector('[data-row="0"]');
    await open(store(60));
    expect(firstCard().style.opacity).not.toBe("");

    await q.unmount();
    await open(store(60));

    expect(firstCard().style.opacity).toBe("");
    expect(rendered()).toBe(40);
  });
});
