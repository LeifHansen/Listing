/* The segmented control ("Listings · Sales", "All · eBay · Etsy") as a phone
 * and a screen reader meet it.
 *
 * The chosen option used to be a sunken grey that differed from the card
 * around it by 1.2:1 -- which one was on was a guess for anyone who cannot
 * tell two near-identical tints apart. Its options were 32 and 36px tall
 * with fixed heights, so a thumb missed them and a large text size spilled
 * the labels out of their pills, and the row could not wrap. And the
 * explanation an option carried was a `title`, which only a mouse can open.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Segmented } from "./Segmented";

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

beforeEach(() => { document.body.innerHTML = ""; });
afterEach(() => {
  if (root) act(() => { root.unmount(); });
  root = null;
});

const OPTIONS = [
  { id: "listings", label: "Listings" },
  { id: "sales", label: "Sales", count: 3, title: "Your eBay sales, a percentage off for a few days" },
];
const buttons = () => [...host.querySelectorAll("button")];
const classes = (el) => el.className.split(/\s+/);

describe("Segmented", () => {
  it("fills the chosen option, so it is told apart by shape and not by a faint tint", () => {
    mount(<Segmented label="Manage" value="sales" onChange={() => {}} options={OPTIONS} />);
    const [listings, sales] = buttons();
    expect(sales.getAttribute("aria-pressed")).toBe("true");
    expect(listings.getAttribute("aria-pressed")).toBe("false");
    // The ink fill: the strongest contrast the theme has, in both themes.
    expect(classes(sales)).toEqual(expect.arrayContaining(["bg-ink", "text-bg"]));
    expect(classes(sales)).not.toContain("bg-bg-sunken");
    // The others are empty until a mouse is over them.
    expect(classes(listings).filter((c) => c.startsWith("bg-"))).toEqual([]);
  });

  it("gives a finger 48px on a touch screen, in both sizes", () => {
    mount(
      <>
        <Segmented size="md" label="Manage" value="listings" onChange={() => {}} options={OPTIONS} />
        <Segmented label="Where a listing lives" value="listings" onChange={() => {}} options={OPTIONS} />
      </>,
    );
    const [mdOne, , smOne] = buttons();
    expect(classes(mdOne)).toEqual(expect.arrayContaining(["touch:min-h-12", "touch:min-w-12"]));
    // The small one is drawn at 44 and takes the tap over 48.
    expect(classes(smOne)).toEqual(expect.arrayContaining(["touch:min-h-11", "touch:min-w-12", "hit-48"]));
  });

  it("grows with its label at a large text size instead of spilling out of a fixed height", () => {
    mount(<Segmented size="md" label="Manage" value="listings" onChange={() => {}} options={OPTIONS} />);
    const group = host.querySelector('[role="group"]');
    expect(classes(group)).toEqual(expect.arrayContaining(["flex-wrap", "max-w-full"]));
    for (const button of buttons()) {
      const fixedHeights = classes(button).filter((c) => /^h-\d/.test(c));
      expect(fixedHeights, button.textContent).toEqual([]);
      expect(classes(button)).not.toContain("whitespace-nowrap");
    }
    const count = host.querySelector("button span");
    expect(classes(count)).not.toContain("h-5");
  });

  it("gives a screen reader the explanation a mouse gets from the title", () => {
    mount(<Segmented label="Manage" value="listings" onChange={() => {}} options={OPTIONS} />);
    const [listings, sales] = buttons();
    const description = document.getElementById(sales.getAttribute("aria-describedby"));
    expect(description.textContent).toBe("Your eBay sales, a percentage off for a few days");
    expect(listings.hasAttribute("aria-describedby")).toBe(false);
    // The button's own text is still only its label and its count.
    expect(sales.textContent).toBe("Sales3");
  });

  it("still answers a press with the option's id", () => {
    const onChange = vi.fn();
    mount(<Segmented label="Manage" value="listings" onChange={onChange} options={OPTIONS} />);
    act(() => { buttons()[1].click(); });
    expect(onChange).toHaveBeenCalledWith("sales");
  });
});
