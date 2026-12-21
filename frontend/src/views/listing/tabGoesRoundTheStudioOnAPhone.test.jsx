/**
 * Tab goes round the studio's own controls on a phone, and never leaves it.
 *
 * The Dialog's Tab trap counts its X as the first control, and the phone
 * layout hides that X (Cancel is the way out). Tab from the last control
 * went to the hidden X and stayed put, so a keyboard could never get back
 * round to Cancel and Save; Shift+Tab from Cancel left the studio for the
 * page behind it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

import {
  button, mountStudio, settle, studio as dialog, stubPhone, stubWorld,
} from "./studio/studioHarness";

vi.mock("@/store", () => ({
  useApp: () => ({ bgRemoval: { available: false }, loadBgRemovalStatus() {}, openSettings() {} }),
}));
vi.mock("@/lib/bgRemoval/useLocalCutout", () => ({ useLocalCutout: () => ({ usable: false }) }));

let studio;
beforeEach(() => { stubPhone(); stubWorld(); studio = mountStudio(); });
afterEach(async () => { await studio.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Tab (or Shift+Tab) pressed on a control, as the keyboard sends it --
    once the dialog has settled, as it has long before anyone presses a key
    (a Dialog may move focus to its panel on its first frame). */
async function tabFrom(label, shiftKey = false) {
  await settle(50);
  const b = button(label);
  await act(async () => { b.focus(); });
  await act(async () => {
    b.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Tab", shiftKey, bubbles: true, cancelable: true,
    }));
  });
}

const focused = () => {
  const a = document.activeElement;
  if (!a || a === document.body || !dialog().contains(a)) return "outside the studio";
  return a.getAttribute("aria-label") || a.textContent.trim();
};

describe("Tab on a phone", () => {
  it("goes from the last control round to Cancel", async () => {
    await studio.render({ name: "img_000.jpg" });
    await tabFrom("More");
    expect(focused()).toBe("Cancel");
  });

  it("goes back from Cancel to the last control with Shift", async () => {
    await studio.render({ name: "img_000.jpg" });
    await tabFrom("Cancel", true);
    expect(focused()).toBe("More");
  });
});
