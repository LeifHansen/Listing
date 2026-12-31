/* EmptyState can show a drawing from the mascot state kit by name.
 *
 * The kit (illustrations.StateIllustration) has a drawing for "nothing here
 * yet" in each place a list can be empty, and the screens that say so
 * through EmptyState could only pass a component. `art="empty-inventory"`
 * draws the kit's picture; the `illustration` component prop keeps working
 * for the line drawings already in use. The drawing stays decoration: the
 * heading and the message carry the meaning.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("framer-motion", async () => {
  const React = await import("react");
  const strip = ({ initial: _i, animate: _a, transition: _t, ...rest }) => rest;
  const motion = new Proxy({}, {
    get: (_, tag) => React.forwardRef((props, ref) => React.createElement(tag, { ...strip(props), ref })),
  });
  return { motion, AnimatePresence: ({ children }) => children };
});

const { EmptyState } = await import("./EmptyState");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;

function mount(element) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => { root.render(element); });
  return host;
}

afterEach(() => {
  if (root) act(() => { root.unmount(); });
  root = null;
  document.body.innerHTML = "";
});

describe("EmptyState", () => {
  it("draws a picture from the state kit by name, as decoration beside the words", () => {
    mount(<EmptyState art="empty-inventory" title="Nothing listed yet"
      message="Take a photo and the draft writes itself." />);
    const img = host.querySelector("img");
    expect(img.getAttribute("src")).toBe("/brand/mobile/empty-inventory.webp");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.getAttribute("aria-hidden")).toBe("true");
    // The words come after the picture and say what happened.
    expect(host.querySelector("h3").textContent).toBe("Nothing listed yet");
    expect(img.compareDocumentPosition(host.querySelector("h3")) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBeTruthy();
  });

  it("still draws an illustration component handed to it", () => {
    const Drawing = (props) => <svg data-drawing="" {...props} />;
    mount(<EmptyState illustration={Drawing} title="No sales running" />);
    expect(host.querySelector("svg[data-drawing]")).not.toBeNull();
    expect(host.querySelector("img")).toBeNull();
  });

  it("draws nothing for a name the kit does not have, and keeps its words", () => {
    mount(<EmptyState art="empty-garage" title="Nothing here" />);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("Nothing here");
  });
});
