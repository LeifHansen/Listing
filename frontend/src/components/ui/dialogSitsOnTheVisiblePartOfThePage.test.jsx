/* A dialog is laid over the part of the page that is on the glass.
 *
 * A fixed layer is drawn in the layout viewport, and that is not always what
 * the phone shows: iOS leaves the page its full height under the keyboard,
 * and a page even slightly wider than the phone is zoomed out to fit, so
 * the layout viewport runs past the bottom of the screen. On a 320px phone
 * the confirm's Delete and Cancel ended 9px below the glass that way.
 *
 * What is protected: while the visible part differs from the layout
 * viewport, the scrim takes the visible part's box (and the keyboard inset
 * inside it is 0, since that box already leaves the keyboard out); when they
 * agree, as on a desktop and in every ordinary case, the scrim is left to its
 * classes.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Dialog } from "./Dialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let viewport;

class FakeVisualViewport extends EventTarget {
  constructor(box) { super(); Object.assign(this, box); }
  move(box) { Object.assign(this, box); this.dispatchEvent(new Event("scroll")); }
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.visualViewport;
  document.body.innerHTML = "";
});

const open = async () => {
  await act(async () => {
    root.render(<Dialog open onClose={() => {}} title="Delete this listing?"><p>Gone for good.</p></Dialog>);
  });
  return document.querySelector('[role="dialog"]').parentElement;
};

it("takes the box of the visible part when the page has been zoomed out and panned", async () => {
  viewport = new FakeVisualViewport({ offsetTop: 0, offsetLeft: 0, width: 320, height: window.innerHeight - 29 });
  window.visualViewport = viewport;
  const scrim = await open();
  expect(scrim.style.top).toBe("0px");
  expect(scrim.style.height).toBe(`${window.innerHeight - 29}px`);
  expect(scrim.style.width).toBe("320px");
  expect(scrim.style.getPropertyValue("--keyboard-inset")).toBe("0px");

  // The phone pans to show a focused control: the scrim follows.
  await act(async () => { viewport.move({ offsetTop: 29 }); });
  expect(scrim.style.top).toBe("29px");
});

it("is left to its classes when the visible part is the whole layout viewport", async () => {
  window.visualViewport = new FakeVisualViewport({
    offsetTop: 0, offsetLeft: 0, width: window.innerWidth, height: window.innerHeight,
  });
  const scrim = await open();
  expect(scrim.style.top).toBe("");
  expect(scrim.style.height).toBe("");
  expect(scrim.className).toContain("var(--keyboard-inset)");
});
