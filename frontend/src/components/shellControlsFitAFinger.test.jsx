/* The shell's small controls take a finger, and Back puts a header panel
 * away before it changes the screen.
 *
 * Three things the shell draws outside the screens themselves:
 *
 *   - the notifications list: each row is one button, icon and time
 *     included. It used to be the two lines of text only, so a tap on the
 *     icon or on the time missed;
 *   - the desktop notifications dropdown: Back closed nothing and changed
 *     the screen underneath while the panel stayed open over it;
 *   - the bulk banner's dismiss, drawn at 28px, now takes a 48px tap on a
 *     touch screen (`hit-48`, styles/tokens.css) without growing on screen;
 *   - the crash panel (ErrorBoundary): it promised that nothing was lost,
 *     which nobody can know from inside a crash, in 14px text with a small
 *     button and nothing keeping it below the status bar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let app;
vi.mock("@/store", () => ({ useApp: () => app }));

const { NotificationsBell } = await import("./NotificationsBell");
const { BulkBanner } = await import("./BulkBanner");
const { ErrorBoundary } = await import("./ErrorBoundary");
const back = await import("@/lib/back");

let root;
let host;

function mount(node) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(node); });
}

const button = (name) => [...document.querySelectorAll("button")]
  .find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith(name));

beforeEach(() => {
  app = {
    user: { id: 7 },
    notifications: {
      unread: 1, checked: true,
      items: [{ id: 3, kind: "sold", title: "Sold: Levi's 501", body: "Ship by Friday",
                read: false, listing_id: "L1", created_at: "2026-12-20T10:00:00Z" }],
    },
    loadNotifications: vi.fn(),
    markNotificationsRead: vi.fn(),
    openListing: vi.fn(),
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = "";
});

describe("the notifications list", () => {
  it("makes each whole row one button, icon and time included", () => {
    mount(<NotificationsBell />);
    act(() => { button("Notifications").click(); });
    const row = button("Sold: Levi's 501");
    expect(row.textContent).toContain("Ship by Friday");
    expect(row.querySelector("svg")).toBeTruthy();
    expect(row.querySelector("[title='2026-12-20T10:00:00Z']")).toBeTruthy();
    expect(row.className).toContain("min-h-14");
    act(() => { row.click(); });
    expect(app.openListing).toHaveBeenCalledWith("L1");
  });
});

describe("Back with the desktop dropdown open", () => {
  it("puts the dropdown away and leaves the screen where it is", () => {
    mount(<NotificationsBell />);
    act(() => { button("Notifications").click(); });
    expect(document.body.textContent).toContain("Sold: Levi's 501");
    let taken;
    act(() => { taken = back.handleBack(document); });
    expect(taken).toBe(true);
    // Closed (the panel fades out over its exit animation).
    expect(button("Notifications").getAttribute("aria-expanded")).toBe("false");
  });

  it("is not the bell's to take while the dropdown is closed", () => {
    mount(<NotificationsBell />);
    expect(back.handleBack(document)).toBe(false);
  });
});

describe("the bulk banner's dismiss", () => {
  it("takes a finger-sized tap while drawn small", () => {
    mount(<BulkBanner done onReview={() => {}} onDismiss={() => {}} />);
    const dismiss = button("Dismiss");
    expect(dismiss.className).toContain("hit-48");
    expect(dismiss.className).toContain("size-7");
  });
});

describe("the crash panel", () => {
  function Boom() {
    throw new Error("render exploded");
  }

  function crash() {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}"))));
    mount(<ErrorBoundary><Boom /></ErrorBoundary>);
    spy.mockRestore();
    vi.unstubAllGlobals();
    return host.querySelector("[role=alert]");
  }

  it("promises only what is true: what the server has is safe", () => {
    const panel = crash();
    expect(panel.textContent).not.toMatch(/nothing you were working on has been lost/i);
    expect(panel.textContent).toContain("Your saved listings are safe on the server");
  });

  it("reads at body size, keeps below the status bar, and offers a finger-sized Reload", () => {
    const panel = crash();
    expect(panel.querySelector("p").style.fontSize).toBe("1rem");
    expect(panel.style.paddingTop).toContain("--safe-top");
    const reload = panel.querySelector("button");
    expect(reload.textContent).toBe("Reload");
    expect(reload.style.minHeight).toBe("3rem");
    expect(reload.style.fontSize).toBe("1rem");
  });
});
