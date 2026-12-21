/* The bulk progress bar's fill is the number, drawn. It used to floor itself
 * at 6% "so the bar reads alive from the first paint", and the seller read a
 * bar that plainly was not empty under a label that said 0% as progress the
 * batch had not made.
 *
 * Its track also grows with the phone's text size: a fixed 24px track kept
 * its height at 200% text while the label inside it doubled, and cut the
 * top and bottom off "50%" and its pill (DS-08). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { BrandProgress } from "@/components/ui/Progress";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The bead: the fill is never narrower than the track is high.
const BEAD = "min-w-[max(1.5rem,1.7em)]";

let host;
let root;
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function render(value) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<BrandProgress value={value} />); });
  const bar = host.querySelector("[role=progressbar]");
  return { bar, fill: bar.querySelector(".brand-progress-fill") };
}

describe("BrandProgress", () => {
  it("draws nothing at 0%: the fill is as empty as the label says", async () => {
    const { bar, fill } = await render(0);
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(fill.style.width).toBe("0%");
    expect(fill.classList.contains(BEAD)).toBe(false);
    expect(host.textContent).toContain("0%");
  });

  it("draws exactly the number once there is progress, never less than a bead", async () => {
    const { fill } = await render(3);
    expect(fill.style.width).toBe("3%");
    // A 3% fill on a 24px-high track would be a squashed sliver; the fill
    // keeps its own height as a floor, so it is a round bead instead.
    expect(fill.classList.contains(BEAD)).toBe(true);
    // The label rides just past the fill's real edge, not a computed one.
    const label = fill.querySelector("span");
    expect(label.className).toContain("left-full");
    expect(label.textContent).toBe("3%");
  });

  it("moves the label inside the fill once there is room, and caps at 100", async () => {
    const half = await render(50);
    const inside = half.fill.querySelector("span");
    expect(inside.className).toContain("right-2.5");
    expect(inside.textContent).toBe("50%");
    act(() => root.unmount()); host.remove();

    // On its own pill in the page's colours, so it reads over whichever
    // stop of the gradient is under it -- not white with a shadow, which
    // was 2:1 over the gold.
    expect(inside.className).toContain("bg-bg/85");
    expect(inside.className).toContain("text-ink");
    expect(inside.className).not.toContain("text-white");

    const over = await render(140);
    expect(over.bar.getAttribute("aria-valuenow")).toBe("100");
    expect(over.fill.style.width).toBe("100%");
  });

  it("grows with the text, so a label at 200% is not cut off by the track", async () => {
    const { bar, fill } = await render(50);
    const label = fill.querySelector("span");
    // The track sets the label's own size, so its em is the label's...
    const size = (el) => [...el.classList].find((c) => /^text-(xs|sm|base|\d+)$/.test(c));
    expect(size(bar)).toBeTruthy();
    expect(size(bar)).toBe(size(label));
    // ...and its height is counted in it, never under the old 24px; a fixed
    // height is what cut the label off.
    expect(bar.classList.contains("h-[max(1.5rem,1.7em)]")).toBe(true);
    expect(bar.classList.contains("h-6")).toBe(false);
    // The bead keeps step, so it stays round on a taller track.
    expect(fill.classList.contains(BEAD)).toBe(true);
  });
});
