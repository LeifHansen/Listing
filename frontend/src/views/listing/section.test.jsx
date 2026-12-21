/* A section keeps the two things the editor depends on: a flag opens it and
 * takes the seller to the field to fix, and "attention" is said in words.
 * The card chrome is gone; what replaced it is a real heading naming a
 * region, so a screen reader can move through the editor card by card, and a
 * jump that lands clear of the editor's sticky header with the caret in the
 * field (decision D3) instead of centring the section under the publish bar
 * with focus left on the button that was tapped (ED-05, ED-07). */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Section, SectionHeadingLevel } from "./Section";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let roots = [];
let host;
function render(el) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push({ root, host });
  act(() => root.render(el));
}
let scroll;
beforeEach(() => {
  scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
});
afterEach(() => {
  for (const r of roots) { act(() => r.root.unmount()); r.host.remove(); }
  roots = [];
  delete Element.prototype.scrollIntoView;
  document.querySelectorAll(".flow-header").forEach((el) => el.remove());
});

describe("Section", () => {
  it("keeps the anchor the publish bar jumps to, and no chip but the one that matters", () => {
    render(<Section id="title" title="Title" state="complete"><input /></Section>);
    expect(host.querySelector("#card-title")).not.toBeNull();
    expect(host.textContent).not.toContain("Complete");
    expect(host.textContent).not.toContain("Optional");
    render(<Section id="price" title="Price" state="attention"><input /></Section>);
    expect(host.textContent).toContain("Blocks publish");
    // Said in words that are part of the section's description, not in a
    // hover-only title.
    const section = host.querySelector("section");
    const pill = host.querySelector(`#${CSS.escape(section.getAttribute("aria-describedby"))}`);
    expect(pill.textContent).toContain("Blocks publish");
    expect(host.querySelector("[title]")).toBeNull();
  });

  it("is a region named by a real heading", () => {
    render(<Section id="title" title="Title"><input /></Section>);
    const section = host.querySelector("section");
    const heading = host.querySelector("h2");
    expect(heading.textContent).toBe("Title");
    expect(section.getAttribute("aria-labelledby")).toBe(heading.id);
  });

  it("steps its heading down when the editor groups sections under headings of its own", () => {
    render(
      <SectionHeadingLevel value={3}>
        <Section id="title" title="Title"><input /></Section>
      </SectionHeadingLevel>,
    );
    expect(host.querySelector("h2")).toBeNull();
    expect(host.querySelector("h3").textContent).toBe("Title");
  });

  it("shows its note as visible text that describes the section", () => {
    render(<Section id="etsy" title="Etsy" note="Updating replaces the whole Etsy copy.">
      <input />
    </Section>);
    const section = host.querySelector("section");
    const note = host.querySelector("[data-section-note]");
    expect(note.textContent).toBe("Updating replaces the whole Etsy copy.");
    expect(section.getAttribute("aria-describedby")).toBe(note.id);
  });

  it("scrolls into view when flagged", () => {
    render(<Section id="title" title="Title" flagged><input /></Section>);
    expect(scroll).toHaveBeenCalled();
    expect(scroll.mock.calls[0][0]).toMatchObject({ block: "start" });
  });

  it("a flag puts the caret in the field to fix, without a second scroll", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    render(<Section id="price" title="Price" flagged>
      <input data-first />
      <input data-fix="true" data-price />
    </Section>);
    expect(document.activeElement).toBe(host.querySelector("[data-price]"));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it("with nothing marked to fix, a flag focuses the first control in the section, not its ⓘ", () => {
    render(<Section id="photos" title="Photos" hint="What buyers see first" flagged>
      <button type="button" data-add>Add photos</button>
    </Section>);
    expect(document.activeElement).toBe(host.querySelector("[data-add]"));
  });

  it("lands below the editor's own sticky header, which the page's scroll padding does not count", () => {
    const header = document.createElement("div");
    header.className = "flow-header";
    header.style.position = "sticky";
    header.style.top = "20px";
    header.getBoundingClientRect = () => ({ top: 20, bottom: 80, height: 60, left: 0, right: 0, width: 0 });
    document.body.appendChild(header);
    render(<Section id="title" title="Title" flagged><input /></Section>);
    // 20px of status bar + 60px of header, plus the 8px gap.
    expect(host.querySelector("section").style.scrollMarginTop).toBe("88px");
  });

  it("does not animate the jump for a seller who asked for less motion", () => {
    const was = window.matchMedia;
    window.matchMedia = (q) => ({ matches: q.includes("reduce"), media: q,
      addEventListener() {}, removeEventListener() {} });
    try {
      render(<Section id="title" title="Title" flagged><input /></Section>);
      expect(scroll.mock.calls[0][0]).toMatchObject({ behavior: "auto" });
    } finally {
      window.matchMedia = was;
    }
  });

  it("a collapsible section opens itself when expanded, and keeps its fields otherwise", () => {
    render(<Section id="description" title="Description" collapsible defaultOpen={false}>
      <textarea data-body />
    </Section>);
    expect(host.querySelector("[data-body]")).toBeNull();
    const button = host.querySelector("button[aria-expanded]");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    // The button is the heading's content, so a heading list still finds it.
    expect(button.closest("h2")).not.toBeNull();
    act(() => button.click());
    expect(host.querySelector("[data-body]")).not.toBeNull();
    // Not collapsible: always open, no chevron button.
    render(<Section id="t" title="T"><input data-body /></Section>);
    expect(host.querySelector("[data-body]")).not.toBeNull();
    expect(host.querySelector("button[aria-expanded]")).toBeNull();
  });

  it("opens a shut section for a flag, whether the flag comes later or is there as it mounts", () => {
    const more = (on) => (
      <Section id="more" title="More options" collapsible defaultOpen={false} flagged={on}>
        <input data-body />
      </Section>
    );
    render(more(false));
    expect(host.querySelector("[data-body]")).toBeNull();
    act(() => roots[0].root.render(more(true)));
    expect(host.querySelector("[data-body]")).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector("[data-body]"));
    // Mounted flagged: it used to scroll to the section and leave it shut.
    render(more(true));
    expect(host.querySelector("[data-body]")).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector("[data-body]"));
  });

  it("keeps the ⓘ of a collapsible section out of its header button", () => {
    render(<Section id="more" title="More options" hint="Fields most listings never need"
      collapsible defaultOpen={false}><input /></Section>);
    const button = host.querySelector("button[aria-expanded]");
    expect(button.querySelector("button")).toBeNull();
    expect(host.querySelector('button[aria-label="About More options"]')).not.toBeNull();
  });

  it("does not clip what is in an open section once it has finished opening", async () => {
    // Clipped for good, it cut the focus ring off every full-width box in
    // More options, and the 48px hit area off an ⓘ at its right-hand edge.
    render(<Section id="more" title="More options" collapsible defaultOpen={false}>
      <input data-body />
    </Section>);
    act(() => host.querySelector("button[aria-expanded]").click());
    const body = host.querySelector("[data-body]").closest("[id$='-body']");
    await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
    expect(body.className).not.toContain("overflow-hidden");
    expect(body.style.overflow).not.toBe("hidden");
  });

  it("says what is inside a shut section, and stops once it is open", () => {
    render(<Section id="more" title="More options" collapsible defaultOpen={false}
      summary="Qty 3 · Promoted 8%">
      <input data-body />
    </Section>);
    expect(host.querySelector("[data-section-summary]").textContent).toBe("Qty 3 · Promoted 8%");
    act(() => host.querySelector("button[aria-expanded]").click());
    expect(host.querySelector("[data-section-summary]")).toBeNull();
  });
});
