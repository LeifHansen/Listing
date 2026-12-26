/* The phone's tab bar: five named tabs, the one you are on, and what is
 * waiting.
 *
 * It used to be four 10px labels around a blue circle with no name on it.
 * These pin what replaced it, because every part of that is easy to lose in
 * a restyle: the word under the centre button, the label size coming from
 * the type scale, the badge that has to make sense to someone who cannot see
 * it, and the two conditions under which the bar gets out of the way.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let app;
vi.mock("@/store", () => ({ useApp: () => app }));
vi.mock("framer-motion", () => {
  const strip = ({ initial, animate, exit, transition, variants, layoutId, whileHover, whileTap, ...rest }) => rest;
  const motion = new Proxy({}, {
    get: (_t, tag) => function Motion({ children, ...props }) {
      const Tag = tag;
      return <Tag {...strip(props)}>{children}</Tag>;
    },
  });
  return { motion, AnimatePresence: ({ children }) => children };
});

const { BottomNav } = await import("./Sidebar");

const draft = (id) => ({ id, status: "draft" });
const live = (id) => ({ id, status: "active" });

function store(over = {}) {
  return {
    view: "dashboard",
    setView: vi.fn(),
    startNew: vi.fn(),
    openListings: vi.fn(),
    listingsState: { items: [] },
    messages: { unread: 0 },
    ...over,
  };
}

let host;
let root;
function mount(over) {
  app = store(over);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(<BottomNav />); });
  return host.querySelector("nav");
}
const tabs = (nav) => [...nav.querySelectorAll("button")];
const tab = (nav, label) => tabs(nav).find((b) => b.getAttribute("aria-label") === label);
/** What a sighted person reads on the tab: its text, less anything hidden. */
const shownText = (button) => [...button.childNodes]
  .filter((n) => !(n.hidden || n.getAttribute?.("aria-hidden")))
  .map((n) => n.textContent).join("").trim();

beforeEach(() => { window.scrollTo = vi.fn(); });
afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
});

describe("the phone's tab bar", () => {
  it("is Home, Shop, List, Manage and Account, in that order", () => {
    const nav = mount();
    expect(tabs(nav).map((b) => b.getAttribute("aria-label")))
      .toEqual(["Home", "Shop", "List", "Manage", "Account"]);
  });

  it("writes every tab's name under its icon -- the centre one too", () => {
    const nav = mount();
    for (const label of ["Home", "Shop", "List", "Manage", "Account"]) {
      expect(shownText(tab(nav, label)), label).toBe(label);
    }
  });

  it("sizes the labels from the type scale, not in pixels", () => {
    const nav = mount();
    for (const b of tabs(nav)) {
      expect(b.className).toContain("text-nav");
      expect(b.className).not.toMatch(/text-\[\d/);
    }
  });

  it("gives every tab a full-height target", () => {
    const nav = mount();
    for (const b of tabs(nav)) expect(b.className).toContain("min-h-14");
  });

  it("marks the tab you are on, by more than its colour", () => {
    const nav = mount({ view: "manage" });
    const current = tabs(nav).filter((b) => b.getAttribute("aria-current") === "page");
    expect(current.map((b) => b.getAttribute("aria-label"))).toEqual(["Manage"]);
    // A filled pill behind the icon and a heavier label, as well as the blue.
    expect(tab(nav, "Manage").className).toContain("font-bold");
    expect(tab(nav, "Manage").querySelector("[aria-hidden]").className).toContain("bg-blue-soft");
    expect(tab(nav, "Home").querySelector("[aria-hidden]").className).not.toContain("bg-blue-soft");
  });

  it.each([
    ["list", "List"],
    ["new", "List"],
    ["ebay", "Account"],
    ["settings", "Account"],
  ])("knows the screen called %s is the %s tab", (view, label) => {
    const nav = mount({ view });
    expect(tab(nav, label).getAttribute("aria-current")).toBe("page");
  });

  it("marks no tab on a screen that has none (Messages)", () => {
    const nav = mount({ view: "messages" });
    expect(tabs(nav).some((b) => b.hasAttribute("aria-current"))).toBe(false);
  });

  it("counts the drafts on List, and says what the number is a number of", () => {
    const nav = mount({ listingsState: { items: [draft(1), draft(2), draft(3), live(4)] } });
    const list = tab(nav, "List");
    // Still just "List" to a voice command...
    expect(list.getAttribute("aria-label")).toBe("List");
    // ...with the count as its description, in words.
    const described = document.getElementById(list.getAttribute("aria-describedby"));
    expect(described.textContent).toBe("3 drafts waiting");
    // And the figure itself where a sighted seller looks for it: drawn from
    // data-count, so the tab's visible label stays the word it is called by.
    expect(list.querySelector("[data-count]").dataset.count).toBe("3");
    expect(list.textContent).not.toMatch(/^3/);
  });

  it("says one draft in the singular, and nothing at all for none", () => {
    let nav = mount({ listingsState: { items: [draft(1)] } });
    const one = tab(nav, "List");
    expect(document.getElementById(one.getAttribute("aria-describedby")).textContent)
      .toBe("1 draft waiting");
    act(() => { root.unmount(); });
    host.remove();
    nav = mount({ listingsState: { items: [live(1)] } });
    expect(tab(nav, "List").hasAttribute("aria-describedby")).toBe(false);
  });

  it("does not put a count on Manage, however many listings there are", () => {
    const nav = mount({ listingsState: { items: Array.from({ length: 40 }, (_, i) => live(i)) } });
    expect(tab(nav, "Manage").hasAttribute("aria-describedby")).toBe(false);
    expect(shownText(tab(nav, "Manage"))).toBe("Manage");
  });

  it("steps aside for the keyboard, for a full-screen flow, and for the desktop shell", () => {
    const nav = mount();
    expect(nav.className).toContain("keyboard:hidden");
    expect(nav.className).toContain("immersive:hidden");
    expect(nav.className).toContain("desk:hidden");
  });

  it("allows for the home indicator once, outside the bar", () => {
    const nav = mount();
    expect(nav.className).toContain("bottom-[max(0.5rem,var(--safe-bottom))]");
    // No second allowance as padding inside the card (that left a blank
    // band under the tabs on every iPhone).
    expect(nav.className).not.toMatch(/\bpb-\[/);
    expect(nav.className).not.toContain("env(");
  });

  it("starts a listing from List, and shows the listings from Manage", () => {
    const nav = mount();
    act(() => { tab(nav, "List").click(); });
    expect(app.startNew).toHaveBeenCalledTimes(1);
    act(() => { tab(nav, "Manage").click(); });
    expect(app.openListings).toHaveBeenCalledTimes(1);
    act(() => { tab(nav, "Account").click(); });
    expect(app.setView).toHaveBeenCalledWith("settings");
    // Going somewhere else is not "scroll this screen to the top".
    expect(window.scrollTo).not.toHaveBeenCalled();
  });

  it("takes a second tap on the current tab as 'back to the top'", () => {
    const nav = mount({ view: "manage" });
    act(() => { tab(nav, "Manage").click(); });
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
    // And still closes whatever listing was open on it.
    expect(app.openListings).toHaveBeenCalledTimes(1);
  });
});
