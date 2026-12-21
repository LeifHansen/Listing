/* The strip that says the app has lost its connection, and only that.
 *
 * Airplane mode used to look like a working app until a tap failed. The
 * strip fixes that, and could easily overdo it: a banner that promises
 * "your changes will sync" when nothing queues them, that covers the app
 * bar, or that a screen reader announces on every render is worse than none.
 * These pin what it says in each state lib/connectivity can be in, that it
 * promises nothing, that it is one live region announced once per change,
 * and that it sits in the page's flow.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installConnectivity, reportDevice, reportReachable, reportUnreachable } from "@/lib/connectivity";
import { BACK_ONLINE_MS, OfflineBanner } from "./OfflineBanner";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;
let uninstall;

function fakeWindow(onLine = true) {
  return Object.assign(new EventTarget(), { navigator: { onLine } });
}

function render(win = fakeWindow()) {
  uninstall = installConnectivity(win);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(<OfflineBanner />); });
  return win;
}

const region = () => host.querySelector('[data-banner="connection"]');
const words = () => (region()?.textContent || "").trim();

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove();
  uninstall();
  vi.useRealTimers();
});

describe("the connection strip", () => {
  it("says nothing while the server answers, and says nothing when the app starts online", () => {
    render();
    expect(words()).toBe("");
    expect(region().children).toHaveLength(0);
  });

  it("says the phone is offline the moment the phone says so", () => {
    const win = render();
    act(() => { win.dispatchEvent(new Event("offline")); });
    expect(words()).toBe("You're offline. Nothing can be sent until you reconnect.");
    expect(region().dataset.state).toBe("offline");
  });

  it("says so on the first draw when the app opens without a network", () => {
    render(fakeWindow(false));
    expect(words()).toMatch(/^You're offline\./);
  });

  it("tells a server that does not answer apart from no network at all", () => {
    render();
    act(() => { reportUnreachable(); });
    expect(words()).toBe("Can't reach Thryft Shop right now. Check your connection, then try again.");
    expect(region().dataset.state).toBe("unreachable");
  });

  it("promises nothing it cannot keep: no queue, no sync, no saving", () => {
    const win = render();
    const said = [];
    act(() => { win.dispatchEvent(new Event("offline")); });
    said.push(words());
    act(() => { win.dispatchEvent(new Event("online")); reportUnreachable(); });
    said.push(words());
    for (const text of said) {
      expect(text).not.toMatch(/sav(e|ed|ing)|sync|queue|will be sent|automatic|when you're back|kept/i);
    }
  });

  it("says Back online for a moment once the connection returns, then nothing", () => {
    const win = render();
    act(() => { win.dispatchEvent(new Event("offline")); });
    act(() => { win.dispatchEvent(new Event("online")); });
    expect(words()).toBe("Back online.");
    expect(region().dataset.state).toBe("back");
    act(() => { vi.advanceTimersByTime(BACK_ONLINE_MS - 1); });
    expect(words()).toBe("Back online.");
    act(() => { vi.advanceTimersByTime(1); });
    expect(words()).toBe("");
  });

  it("says Back online when a server that did not answer answers again", () => {
    render();
    act(() => { reportUnreachable(); });
    act(() => { reportReachable(); });
    expect(words()).toBe("Back online.");
  });

  it("goes straight back to offline if the network drops again while it says Back online", () => {
    const win = render();
    act(() => { win.dispatchEvent(new Event("offline")); });
    act(() => { win.dispatchEvent(new Event("online")); });
    act(() => { win.dispatchEvent(new Event("offline")); });
    expect(words()).toMatch(/^You're offline\./);
    act(() => { vi.advanceTimersByTime(BACK_ONLINE_MS * 2); });
    expect(words()).toMatch(/^You're offline\./);
  });

  it("is one polite live region that stays on the page, so each change is read out once", () => {
    const win = render();
    const first = region();
    expect(first.getAttribute("role")).toBe("status");
    expect(first.getAttribute("aria-live")).toBe("polite");
    expect(first.getAttribute("aria-atomic")).toBe("true");
    act(() => { win.dispatchEvent(new Event("offline")); });
    act(() => { reportDevice(false); }); // the same news again changes nothing
    expect(region()).toBe(first);
    expect(host.querySelectorAll("[role=status]")).toHaveLength(1);
    act(() => { win.dispatchEvent(new Event("online")); });
    expect(region()).toBe(first);
  });

  it("sits in the page's flow and has nothing to press, so it covers no control", () => {
    const win = render();
    act(() => { win.dispatchEvent(new Event("offline")); });
    const classes = [region(), ...region().querySelectorAll("*")].map((el) => el.getAttribute("class") || "").join(" ");
    expect(classes).not.toMatch(/\b(fixed|absolute|sticky)\b/);
    expect(region().querySelector("button, a, [role=button]")).toBeNull();
    // The icon is decoration; the words carry the news.
    expect(region().querySelector("svg").getAttribute("aria-hidden")).toBe("true");
  });
});
