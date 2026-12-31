/* A `sheet` dialog is the whole screen, at every width.
 *
 * WP-PS5. The photo studio is a workspace with its own bars, opened in a
 * Dialog. As a centred card it lost a fifth of a phone's width to padding and
 * drew a second title bar and Close over its own. `sheet` makes the dialog
 * the screen instead: no drawn title bar (the heading stays, for a screen
 * reader), no card padding or corners, and the notch and home indicator kept
 * clear by the panel itself, with an optional footer pinned below the part
 * that scrolls. It is still a modal: labelled by its heading, closed by
 * Escape.
 *
 * What is protected: those classes and that structure, so a sheet cannot
 * quietly turn back into a card; and that a dialog without `sheet` keeps its
 * title bar, its Close and its card.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Dialog } from "./Dialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

const classes = (el) => el.className.split(/\s+/);

const show = async (props, children = <div data-canvas>canvas</div>) => {
  await act(async () => {
    root.render(<Dialog open onClose={() => {}} title="Edit photo" {...props}>{children}</Dialog>);
  });
  const panel = document.querySelector('[role="dialog"]');
  return { panel, scrim: panel.parentElement };
};

it("fills the screen with no card around it, and keeps the device's edges clear itself", async () => {
  const { panel, scrim } = await show({ sheet: true });
  expect(classes(panel)).toEqual(expect.arrayContaining([
    "h-full", "max-w-none", "rounded-none",
    "pt-[var(--safe-top)]", "pl-[var(--safe-left)]", "pr-[var(--safe-right)]",
  ]));
  expect(classes(panel)).not.toContain("max-w-md");
  expect(classes(panel)).not.toContain("rounded-card");
  expect(classes(scrim)).toEqual(expect.arrayContaining(["p-0", "items-stretch"]));
  expect(scrim.className).not.toContain("max(1rem,var(--safe-top))");
});

it("draws no title bar or Close of its own, and is still named by its heading", async () => {
  const { panel } = await show({ sheet: true });
  expect([...panel.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).not.toContain("Close");
  const heading = document.getElementById(panel.getAttribute("aria-labelledby"));
  expect(heading?.textContent).toBe("Edit photo");
  expect(classes(heading)).toContain("sr-only");
  expect(panel.getAttribute("aria-modal")).toBe("true");
});

it("pins its footer below the part that scrolls, clear of the home indicator", async () => {
  const { panel } = await show({ sheet: true, footer: <button type="button">Done</button> });
  const canvas = panel.querySelector("[data-canvas]");
  const body = canvas.parentElement;
  expect(classes(body)).toContain("overflow-y-auto");
  const done = [...panel.querySelectorAll("button")].find((b) => b.textContent === "Done");
  expect(body.contains(done)).toBe(false);
  expect(classes(done.parentElement)).toContain("pb-[max(0.75rem,var(--safe-bottom))]");
});

it("keeps its own bottom clear of the home indicator when it has no footer", async () => {
  const { panel } = await show({ sheet: true });
  const body = panel.querySelector("[data-canvas]").parentElement;
  expect(classes(body)).toContain("pb-[var(--safe-bottom)]");
});

it("closes on Escape like any dialog", async () => {
  const onClose = vi.fn();
  await show({ sheet: true, onClose });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("leaves a dialog without sheet as a card with its title bar and Close", async () => {
  const { panel } = await show({});
  expect(classes(panel)).toEqual(expect.arrayContaining(["rounded-card", "max-w-md"]));
  expect([...panel.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toContain("Close");
});
