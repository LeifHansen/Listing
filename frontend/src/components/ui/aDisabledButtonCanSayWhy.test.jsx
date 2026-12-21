/* A disabled Button can say why it is disabled, to a finger, a mouse, a
 * keyboard and a screen reader.
 *
 * Screens put the reason in a `title` ("10 views saved — delete one to make
 * room"), but a disabled button is dead to the pointer and skipped by the
 * keyboard, so nobody could read it, not even with a mouse. With
 * `disabledReason` the button is marked disabled without being switched
 * off: it can be focused and pressed, a press opens the reason instead of
 * doing anything, and the reason is its description. It stays the same
 * element when it becomes enabled, so focus is not lost on the way.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "./Button";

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

const REASON = "10 views saved — delete one to make room.";
const bubble = () => document.body.querySelector("[data-info-tip]");
const describedBy = (el) => (el.getAttribute("aria-describedby") || "").split(" ")
  .filter(Boolean).map((id) => document.getElementById(id)?.textContent || "").join(" ");

describe("Button with a disabledReason", () => {
  it("can be reached and pressed, and a press opens the reason instead of acting", () => {
    const onClick = vi.fn();
    mount(<Button disabled disabledReason={REASON} onClick={onClick}>Save view</Button>);
    const button = host.querySelector("button");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    // Not switched off for the pointer (the disabled: variant cannot apply
    // to a button that is not disabled).
    expect(button.className.split(/\s+/)).not.toContain("pointer-events-none");

    act(() => { button.click(); });
    expect(onClick).not.toHaveBeenCalled();
    expect(bubble().textContent).toBe(REASON);
    act(() => { button.click(); });
    expect(bubble()).toBeNull();
  });

  it("tells a screen reader the reason as its description, and keeps its own name", () => {
    mount(<Button disabled disabledReason={REASON} aria-describedby="extra">Save view</Button>);
    const extra = document.createElement("span");
    extra.id = "extra";
    extra.textContent = "Saved views:";
    document.body.appendChild(extra);
    const button = host.querySelector("button");
    expect(button.textContent).toBe("Save view");
    expect(describedBy(button)).toBe(`Saved views: ${REASON}`);
  });

  it("does not submit the form it is in", () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    mount(<form onSubmit={onSubmit}><Button type="submit" disabled disabledReason={REASON}>Send</Button></form>);
    act(() => { host.querySelector("button").click(); });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("is an ordinary button once it is enabled, and the same element, so focus stays", () => {
    const onClick = vi.fn();
    mount(<Button disabled disabledReason={REASON} onClick={onClick}>Save view</Button>);
    const before = host.querySelector("button");
    act(() => { before.focus(); });
    act(() => { root.render(<Button disabledReason={REASON} onClick={onClick}>Save view</Button>); });
    const after = host.querySelector("button");
    expect(after).toBe(before);
    expect(document.activeElement).toBe(after);
    expect(after.hasAttribute("aria-disabled")).toBe(false);
    expect(after.hasAttribute("aria-describedby")).toBe(false);
    act(() => { after.click(); });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(bubble()).toBeNull();
  });
});

describe("Button without a reason", () => {
  it("is switched off when disabled, as before", () => {
    const onClick = vi.fn();
    mount(<Button disabled onClick={onClick}>Save view</Button>);
    const button = host.querySelector("button");
    expect(button.disabled).toBe(true);
    expect(button.hasAttribute("aria-disabled")).toBe(false);
    act(() => { button.click(); });
    expect(onClick).not.toHaveBeenCalled();
  });

  it("forwards its ref to the button", () => {
    let node = null;
    mount(<Button ref={(el) => { node = el; }}>Go</Button>);
    expect(node).toBe(host.querySelector("button"));
  });
});
