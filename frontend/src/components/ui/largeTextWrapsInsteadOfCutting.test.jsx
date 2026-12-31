/* At a large OS text size, the shared pieces wrap instead of cutting words
 * off.
 *
 * At 200% the audit found a screen's title ending in "…" and button labels
 * spilling out of fixed-height boxes. A screen's name must never be cut:
 * PageHeader's title wraps. A button keeps its even height at ordinary
 * sizes and lets it go under `bigtext:` (the OS text size at 130% or more,
 * set by lib/textScale.js), where a second line matters more than a row of
 * equal heights. The phone script (npm run phone -- ui) measures the same
 * things at 200% in a real browser.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Tags } from "lucide-react";

vi.mock("framer-motion", async () => {
  const React = await import("react");
  const strip = ({ whileHover: _h, whileTap: _t, transition: _tr, ...rest }) => rest;
  const motion = new Proxy({}, {
    get: (_, tag) => React.forwardRef((props, ref) => React.createElement(tag, { ...strip(props), ref })),
  });
  return { motion, AnimatePresence: ({ children }) => children };
});

const { PageHeader } = await import("./PageHeader");
const { Button } = await import("./Button");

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

const classes = (el) => el.className.split(/\s+/);

describe("PageHeader", () => {
  it("wraps a long screen name instead of cutting it with an ellipsis", () => {
    mount(<PageHeader icon={Tags} title="Manage everything you have listed on eBay and Etsy"
      action={<button type="button">Sync</button>} />);
    const title = host.querySelector("h1");
    expect(classes(title)).not.toContain("truncate");
    expect(classes(title)).toEqual(expect.arrayContaining(["break-words", "text-balance"]));
  });
});

describe("Button", () => {
  it("lets every size grow and wrap its label at a large text size", () => {
    for (const size of ["sm", "md", "lg"]) {
      mount(<Button size={size}>Continue “Vintage denim jacket”</Button>);
      const button = host.querySelector("button");
      expect(classes(button), size).toEqual(
        expect.arrayContaining(["bigtext:h-auto", "bigtext:whitespace-normal"]),
      );
      expect(classes(button).some((c) => c.startsWith("bigtext:min-h-")), size).toBe(true);
      act(() => { root.unmount(); });
      root = null;
    }
  });
});
