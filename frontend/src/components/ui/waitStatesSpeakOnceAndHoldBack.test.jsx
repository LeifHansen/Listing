/* A wait state says what it is waiting for once, and holds Back while it
 * waits for something that must not be walked away from.
 *
 * SH-10: Back pressed while "Publishing..." covered the screen closed the
 * editor under it; the overlay vanished, edits were saved over the publish
 * in flight and its answer was reported nowhere. DS-18: the friendly
 * messages that take turns every 2.2 seconds sat inside a live region, so a
 * screen reader was read a new sentence every two seconds for as long as the
 * job ran; and the bulk progress bar had a value but no name.
 *
 * What is protected: while LoadingOverlay is up, Back is taken and goes no
 * further (above a screen's own handler); the live text of the overlay and
 * of AIStatusCard stays the first message while the visible line rotates;
 * BrandProgress is named by `label`, else its caption, else "Progress".
 */
import { act, forwardRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleBack, onBackButton } from "@/lib/back";
import { AIStatusCard, LoadingOverlay } from "./AIStatus";
import { BrandProgress } from "./Progress";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// jsdom never finishes an exit animation, and the rotating line waits for
// one before it shows the next message; without the animation it turns.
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

let host;
let root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  host.remove();
});

const render = (ui) => act(async () => { root.render(ui); });

// What a screen reader hears from a live region: its text, minus anything
// hidden from assistive technology.
function spoken(region) {
  const copy = region.cloneNode(true);
  copy.querySelectorAll('[aria-hidden="true"]').forEach((el) => el.remove());
  return copy.textContent.trim();
}

describe("Back while the publishing overlay is up", () => {
  it("is taken by the overlay and never reaches the screen underneath", async () => {
    let editorClosed = 0;
    const off = onBackButton(() => { editorClosed += 1; return true; }, 10);
    try {
      await render(<LoadingOverlay messages={["Publishing…", "Talking to eBay…"]} />);
      expect(handleBack(document)).toBe(true);
      expect(editorClosed).toBe(0);

      await render(null);
      expect(handleBack(document)).toBe(true);
      expect(editorClosed).toBe(1);
    } finally { off(); }
  });
});

describe("what a screen reader hears while the messages take turns", () => {
  it("hears the overlay's first message, once, however long it rotates", async () => {
    vi.useFakeTimers();
    await render(<LoadingOverlay messages={["Publishing your listing", "Talking to eBay", "Nearly there"]} />);
    const region = host.querySelector('[role="status"]');
    expect(spoken(region)).toBe("Publishing your listing");
    await act(async () => { vi.advanceTimersByTime(2300); });
    await act(async () => { vi.advanceTimersByTime(2300); });
    expect(region.textContent).toContain("Nearly there");      // the eyes see the turns
    expect(spoken(region)).toBe("Publishing your listing");    // the ears do not
  });

  it("hears the status card's first message the same way", async () => {
    vi.useFakeTimers();
    await render(<AIStatusCard messages={["Reading your photos", "Finding the brand"]} />);
    const region = host.querySelector('[role="status"]');
    await act(async () => { vi.advanceTimersByTime(2300); });
    expect(region.textContent).toContain("Finding the brand");
    expect(spoken(region)).toBe("Reading your photos");
  });
});

describe("the bulk progress bar", () => {
  const bar = () => host.querySelector('[role="progressbar"]');

  it("is named by its label", async () => {
    await render(<BrandProgress value={40} label="Publishing 6 drafts" caption="2 of 6" />);
    expect(bar().getAttribute("aria-label")).toBe("Publishing 6 drafts");
  });

  it("is named by its caption when it has no label, and is never nameless", async () => {
    await render(<BrandProgress value={40} caption="2 of 6 published" />);
    expect(bar().getAttribute("aria-label")).toBe("2 of 6 published");
    await render(<BrandProgress value={40} />);
    expect(bar().getAttribute("aria-label")).toBe("Progress");
  });
});
