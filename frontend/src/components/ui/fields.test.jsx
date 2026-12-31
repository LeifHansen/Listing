/* The form primitives, as someone using a phone or a screen reader meets them.
 *
 * Three things used to be true that these pin the end of:
 *
 *   - the ⓘ beside a label was a `title` attribute, so on a touch screen the
 *     help behind every one of them could not be opened at all;
 *   - a consequence ("eBay charges the ad rate only when it sells via the
 *     ad") was in that same tooltip, so the one line that costs money was the
 *     one line a phone never showed;
 *   - an error was a red sentence near a field, connected to it by nothing a
 *     screen reader could follow.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Field, InfoTip, Input, Select, Textarea, Toggle } from "./fields";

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

const tipButton = () => host.querySelector("button[aria-expanded]");
const bubble = () => document.body.querySelector("[data-info-tip]");
const describedBy = (el) => (el.getAttribute("aria-describedby") || "").split(" ")
  .filter(Boolean).map((id) => document.getElementById(id)?.textContent || "").join(" ");
const namedBy = (el) => (el.getAttribute("aria-labelledby") || "").split(" ")
  .filter(Boolean).map((id) => document.getElementById(id)?.textContent || "").join(" ");
const press = (el) => act(() => { el.click(); });
const namedById = (el) => (el.getAttribute("aria-labelledby") || "").split(" ")[0];

beforeEach(() => { document.body.innerHTML = ""; });
afterEach(() => {
  if (root) act(() => { root.unmount(); });
  root = null;
});

describe("InfoTip", () => {
  it("is nothing at all without text", () => {
    mount(<InfoTip text="" />);
    expect(host.innerHTML).toBe("");
  });

  it("is a button a finger can press, not a title to hover", () => {
    mount(<InfoTip text="Lower is faster." label="Handling time" />);
    const tip = tipButton();
    expect(tip.tagName).toBe("BUTTON");
    expect(tip.getAttribute("type")).toBe("button");
    expect(host.querySelector("[title]")).toBeNull();
    // 48px of target around a 20px icon.
    expect(tip.className).toContain("hit-48");
  });

  it("says what it is about, and reads its text without being opened", () => {
    mount(<InfoTip text="Lower is faster." label="Handling time" />);
    expect(tipButton().getAttribute("aria-label")).toBe("About Handling time");
    expect(describedBy(tipButton())).toBe("Lower is faster.");
    expect(tipButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("has a name even when the label it sits beside is not plain text", () => {
    mount(<InfoTip text="Help." label={<b>Price</b>} />);
    expect(tipButton().getAttribute("aria-label")).toBe("More information");
  });

  it("opens on a press and shows the text", () => {
    mount(<InfoTip text="Lower is faster." label="Handling time" />);
    expect(bubble()).toBeNull();
    press(tipButton());
    expect(tipButton().getAttribute("aria-expanded")).toBe("true");
    expect(bubble().textContent).toBe("Lower is faster.");
    // The visible copy is for eyes; the description above is for a reader.
    expect(bubble().getAttribute("aria-hidden")).toBe("true");
  });

  it("closes on a second press, on Escape, and on a press anywhere else", () => {
    mount(<div><InfoTip text="Help." label="Price" /><p id="else">elsewhere</p></div>);
    press(tipButton());
    press(tipButton());
    expect(bubble()).toBeNull();

    press(tipButton());
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(bubble()).toBeNull();

    press(tipButton());
    act(() => {
      host.querySelector("#else").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(bubble()).toBeNull();
  });

  it("closes when the page scrolls out from under it", () => {
    mount(<InfoTip text="Help." label="Price" />);
    press(tipButton());
    act(() => { window.dispatchEvent(new Event("scroll")); });
    expect(bubble()).toBeNull();
  });

  it("keeps Escape to itself, so the dialog it is in stays open", () => {
    mount(<InfoTip text="Help." label="Price" />);
    press(tipButton());
    const outer = vi.fn();
    window.addEventListener("keydown", outer);
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    window.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it("stays on a narrow screen whichever edge it is near", () => {
    mount(<InfoTip text="Help." label="Price" />);
    const tip = tipButton();
    Object.defineProperty(document.documentElement, "clientWidth", { value: 320, configurable: true });
    // Hard against the right edge of a 320px screen.
    tip.getBoundingClientRect = () => ({ left: 296, top: 100, bottom: 120, width: 20, height: 20 });
    press(tip);
    const left = parseFloat(bubble().style.left);
    const width = parseFloat(bubble().style.width);
    expect(left).toBeGreaterThanOrEqual(12);
    expect(left + width).toBeLessThanOrEqual(320 - 12);
    delete document.documentElement.clientWidth;
  });

  it("stays on the part of a too-wide page that is on the glass", () => {
    // At 200% text the editor is 447px wide on a 320px phone and the glass
    // shows 52px to 372px of it; a fixed bubble is placed in the 447px page.
    Object.defineProperty(window, "visualViewport", {
      value: { offsetLeft: 52, offsetTop: 0, width: 320, height: 568, scale: 1,
               addEventListener() {}, removeEventListener() {} },
      configurable: true,
    });
    try {
      mount(<InfoTip text="The AI couldn't pin this item down from the photos." label="AI" />);
      const tip = tipButton();
      tip.getBoundingClientRect = () => ({ left: 60, top: 100, bottom: 120, width: 20, height: 20 });
      press(tip);
      const left = parseFloat(bubble().style.left);
      const width = parseFloat(bubble().style.width);
      expect(left).toBeGreaterThanOrEqual(52 + 12);
      expect(left + width).toBeLessThanOrEqual(52 + 320 - 12);
    } finally {
      delete window.visualViewport;
    }
  });

  it("does not press the field it shares a label with", () => {
    const changed = vi.fn();
    mount(
      <label>
        Promote <InfoTip text="Help." label="Promote" />
        <input type="checkbox" onChange={changed} />
      </label>,
    );
    press(tipButton());
    expect(host.querySelector("input").checked).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("Field", () => {
  it("puts help behind the ⓘ and nowhere else", () => {
    mount(<Field label="Price" help="What a buyer pays."><Input /></Field>);
    expect(describedBy(tipButton())).toBe("What a buyer pays.");
    // Not part of the field's own description: it is one press away, not
    // read out every time the field takes focus.
    expect(host.querySelector("input").hasAttribute("aria-describedby")).toBe(false);
  });

  it("shows a consequence in plain sight and ties it to the control", () => {
    mount(
      <Field label="Ad rate" note="eBay charges the ad rate only when it sells via the ad.">
        <Input />
      </Field>,
    );
    const input = host.querySelector("input");
    expect(host.textContent).toContain("eBay charges the ad rate only when it sells via the ad.");
    expect(describedBy(input)).toBe("eBay charges the ad rate only when it sells via the ad.");
    // A note is not help: there is no ⓘ to find it behind.
    expect(tipButton()).toBeNull();
  });

  it("announces an error and marks the control as wrong", () => {
    mount(<Field label="Price" error="Enter a price above $0."><Input /></Field>);
    const input = host.querySelector("input");
    const alert = host.querySelector('[role="alert"]');
    expect(alert.textContent).toBe("Enter a price above $0.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(input)).toBe("Enter a price above $0.");
    // Not colour alone: the sentence carries an icon.
    expect(alert.querySelector("svg")).toBeTruthy();
  });

  it("describes the control by its note and then its error", () => {
    mount(<Field label="Price" note="Per item." error="Too low."><Input /></Field>);
    expect(describedBy(host.querySelector("input"))).toBe("Per item. Too low.");
  });

  it("names the control by the label's own words, not the whole label row", () => {
    mount(<Field label="Price" hint="(optional)" help="What a buyer pays."><Input /></Field>);
    // Without this the <label> names the field with everything in it, the ⓘ
    // button included: "Price (optional) About Price".
    expect(namedBy(host.querySelector("input"))).toBe("Price (optional)");
  });

  it("leaves a control alone that names itself", () => {
    mount(<Field label="Size"><Input aria-label="Width in inches" /></Field>);
    expect(host.querySelector("input").hasAttribute("aria-labelledby")).toBe(false);
  });

  it("wires a select and a textarea the same way", () => {
    mount(
      <div>
        <Field label="Condition" error="Pick one."><Select><option>New</option></Select></Field>
        <Field label="Description" note="Buyers read the first two lines."><Textarea /></Field>
      </div>,
    );
    const select = host.querySelector("select");
    const area = host.querySelector("textarea");
    expect(select.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(select)).toBe("Pick one.");
    expect(namedBy(select)).toBe("Condition");
    expect(describedBy(area)).toBe("Buyers read the first two lines.");
    expect(area.hasAttribute("aria-invalid")).toBe(false);
  });

  it("keeps a description the control was given itself", () => {
    mount(
      <div>
        <p id="own">Own words.</p>
        <Field label="Price" note="Per item."><Input aria-describedby="own" /></Field>
      </div>,
    );
    expect(describedBy(host.querySelector("input"))).toBe("Own words. Per item.");
  });

  it("is still a label: a control with no Field around it is untouched", () => {
    mount(<Input placeholder="Search" />);
    const input = host.querySelector("input");
    for (const attr of ["aria-describedby", "aria-labelledby", "aria-invalid"]) {
      expect(input.hasAttribute(attr)).toBe(false);
    }
  });

  it("marks a field the server refused as invalid, but not a predicted gap", () => {
    mount(<div><Input needsFix /><Input needsFix="warn" /></div>);
    const [refused, predicted] = host.querySelectorAll("input");
    expect(refused.getAttribute("aria-invalid")).toBe("true");
    expect(predicted.hasAttribute("aria-invalid")).toBe(false);
  });

  it("treats the editor's \"true\" like true: a refused field is invalid", () => {
    mount(<Field label="Title"><Input needsFix="true" /></Field>);
    expect(host.querySelector("input").getAttribute("aria-invalid")).toBe("true");
  });

  it("says a flagged field is flagged by its shape and in words, not by its border alone", () => {
    mount(<Field label="Weight"><Input needsFix="warn" /></Field>);
    const input = host.querySelector("input");
    const flag = host.querySelector('[id$="-fix"]');
    // Beside the label, with an icon a colour-blind eye still sees.
    expect(flag.closest("span.flex")).toBe(host.querySelector(`#${CSS.escape(namedById(input))}`).parentElement);
    expect(flag.querySelector("svg")).not.toBeNull();
    expect(describedBy(input)).toContain("Needed to publish");
    // The border keeps its colour too.
    expect(input.getAttribute("data-fix")).toBe("warn");
  });

  it("tells a refused field from a predicted one by its shape as well as its colour", () => {
    mount(<div>
      <Field label="Title"><Input needsFix="true" /></Field>
      <Field label="Price"><Input needsFix="warn" /></Field>
    </div>);
    const [refused, predicted] = host.querySelectorAll('[id$="-fix"]');
    const shape = (flag) => flag.querySelector("svg").getAttribute("class");
    expect(shape(refused)).not.toBe(shape(predicted));
    const [title, price] = host.querySelectorAll("input");
    expect(describedBy(title)).toContain("Refused, fix this to publish");
    expect(describedBy(price)).toContain("Needed to publish");
  });

  it("leaves the flag out when an error already says what is wrong", () => {
    mount(<Field label="Title" error="Every listing needs a title."><Input needsFix="true" /></Field>);
    expect(host.querySelector('[id$="-fix"]')).toBeNull();
    expect(describedBy(host.querySelector("input"))).toBe("Every listing needs a title.");
  });

  it("drops the flag once the control is no longer flagged", () => {
    mount(<Field label="Title"><Input needsFix="warn" /></Field>);
    expect(host.querySelector('[id$="-fix"]')).not.toBeNull();
    act(() => { root.render(<Field label="Title"><Input /></Field>); });
    expect(host.querySelector('[id$="-fix"]')).toBeNull();
    expect(host.querySelector("input").hasAttribute("aria-describedby")).toBe(false);
  });

  it("gives every text control a 16px floor on a phone", () => {
    // text-15 is 16px under the phone step of the type scale; below 16 iOS
    // zooms the page whenever a field takes focus.
    mount(<div><Input /><Textarea /><Select><option>a</option></Select></div>);
    for (const el of host.querySelectorAll("input, textarea, select")) {
      expect(el.className).toContain("text-15");
    }
  });
});

describe("Select", () => {
  it("draws its chevron in the theme's secondary ink, not one fixed grey", () => {
    mount(<Select aria-label="Duration"><option>7 days</option></Select>);
    const select = host.querySelector("select");
    expect(select.className).toContain("bg-[image:var(--select-chevron)]");
    // No colour written into the control itself: a data URI with a hex in
    // it is the same grey on the cream page and on the navy one.
    expect(select.className).not.toMatch(/%23[0-9a-f]{6}|#[0-9a-f]{6}/i);
  });
});

describe("Toggle", () => {
  it("draws its knob in the accent's own colour, not a white that vanishes on the dark track", () => {
    mount(<Toggle checked={false} onChange={() => {}} label="Allow offers" />);
    const knob = [...host.querySelectorAll("span[aria-hidden]")].find((s) => s.className.includes("size-5"));
    expect(knob.className).toContain("bg-on-accent");
    expect(knob.className).not.toContain("bg-white");
  });

  it("is a switch, described by what turning it on does", () => {
    mount(<Toggle checked={false} onChange={() => {}} label="Allow offers"
      note="Fixed-price only, not auctions." help="Buyers can propose a price." />);
    const input = host.querySelector("input");
    expect(input.getAttribute("role")).toBe("switch");
    expect(host.textContent).toContain("Fixed-price only, not auctions.");
    expect(describedBy(input)).toBe("Fixed-price only, not auctions.");
    expect(describedBy(tipButton())).toBe("Buyers can propose a price.");
  });

  it("turns on from anywhere on its row, and not from its ⓘ", () => {
    const onChange = vi.fn();
    mount(<Toggle checked={false} onChange={onChange} label="Allow offers" help="Help." />);
    press(tipButton());
    expect(onChange).not.toHaveBeenCalled();
    press(host.querySelector("label"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("is a finger-sized row on a touch screen", () => {
    mount(<Toggle checked onChange={() => {}} label="Allow offers" />);
    expect(host.querySelector("label").className).toContain("touch:py-3");
  });
});
