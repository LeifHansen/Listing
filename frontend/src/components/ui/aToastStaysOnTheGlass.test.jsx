/* A toast is laid over the part of the page that is on the glass.
 *
 * The toasts are a fixed layer, and a fixed layer is drawn in the layout
 * viewport. That is not always what the phone shows: a page even slightly
 * wider than the phone is laid out wider than the glass (the editor at 200%
 * text on a 320px phone is 447px wide, with the glass showing 52 to 372 of
 * it), and the iOS keyboard covers the page without making it shorter. A
 * toast pinned to the layout viewport's edges then ran off both sides of the
 * glass, its words and its Undo with it.
 *
 * What is protected: while the visible part differs from the layout
 * viewport, the toasts' layer takes the visible part's box and the stack is
 * placed inside that layer (not fixed to the page again), and it follows the
 * visible part when it moves; when the two agree, as on a desktop and in
 * every ordinary case, the layer is left to its classes.
 */
import { act, forwardRef, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "./Toaster";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no paint loop; a plain element is all these tests need to see.
const motionTags = new Map();
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }) => children,
  motion: new Proxy({}, {
    get: (_t, tag) => {
      if (!motionTags.has(tag)) {
        const Tag = tag;
        motionTags.set(tag, forwardRef(({ children, ...props }, ref) => {
          const clean = { ...props };
          for (const k of ["initial", "animate", "exit", "transition", "layout",
                           "whileHover", "whileTap", "variants"]) delete clean[k];
          return <Tag ref={ref} {...clean}>{children}</Tag>;
        }));
      }
      return motionTags.get(tag);
    },
  }),
}));

class FakeVisualViewport extends EventTarget {
  constructor(box) { super(); Object.assign(this, box); }
  move(box) { Object.assign(this, box); this.dispatchEvent(new Event("scroll")); }
}

let host;
let root;
let api;

function Probe({ onValue }) {
  const value = useToast();
  useEffect(() => { onValue(value); });
  return null;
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

const raise = async (message = "Couldn't save the price.") => {
  await act(async () => {
    root.render(<ToastProvider><Probe onValue={(v) => { api = v; }} /></ToastProvider>);
  });
  await act(async () => { api.toast(message, { kind: "error" }); });
  const toast = document.querySelector('[role="status"][aria-live="off"]');
  expect(toast?.textContent).toContain(message);
  return toast;
};

// The fixed layer the toast is drawn in, and the stack between the two.
const layerOf = (toast) => {
  let el = toast.parentElement;
  while (el && !el.className.split(/\s+/).includes("fixed")) el = el.parentElement;
  return el;
};

it("lays the toasts over the visible part of a page wider than the phone", async () => {
  window.visualViewport = new FakeVisualViewport({ offsetTop: 0, offsetLeft: 52, width: 320, height: 568 });
  const toast = await raise();
  const layer = layerOf(toast);
  expect(layer).toBeTruthy();
  expect(layer.style.left).toBe("52px");
  expect(layer.style.width).toBe("320px");
  expect(layer.style.top).toBe("0px");
  expect(layer.style.height).toBe("568px");
  expect(layer.style.right).toBe("auto");
  expect(layer.style.bottom).toBe("auto");
  // The stack is placed inside that box, not fixed to the page again.
  const stack = toast.parentElement;
  expect(stack).not.toBe(layer);
  expect(stack.className.split(/\s+/)).toContain("absolute");
  expect(stack.className.split(/\s+/)).not.toContain("fixed");
});

it("follows the visible part when it moves", async () => {
  window.visualViewport = new FakeVisualViewport({ offsetTop: 0, offsetLeft: 52, width: 320, height: 568 });
  const toast = await raise();
  await act(async () => { window.visualViewport.move({ offsetLeft: 127, offsetTop: 40 }); });
  const layer = layerOf(toast);
  expect(layer.style.left).toBe("127px");
  expect(layer.style.top).toBe("40px");
});

it("leaves the layer to its classes when the whole page is on the glass", async () => {
  window.visualViewport = new FakeVisualViewport({
    offsetTop: 0, offsetLeft: 0, width: window.innerWidth, height: window.innerHeight,
  });
  const toast = await raise();
  const layer = layerOf(toast);
  expect(layer).toBeTruthy();
  expect(layer.getAttribute("style")).toBeNull();
  expect(layer.className.split(/\s+/)).toEqual(expect.arrayContaining(["fixed", "inset-0", "z-[60]"]));
});
