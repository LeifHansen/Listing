/* The state kit: sixteen drawings, one per state the app has to explain.
 *
 * The component is a thin wrapper, so what is pinned is what would go wrong
 * silently: a name in the designer's map with no file to show (a broken
 * image on an empty screen), art that a screen reader announces before the
 * heading it decorates, and motion that never ends.
 */
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import map from "../../../assets/thryft-shop-brand-assets/mobile/asset-map.json";
import { STATE_ART, StateIllustration } from "./illustrations";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let mounted = [];

function draw(props) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(<StateIllustration {...props} />));
  mounted.push({ root, host });
  return host.querySelector("img");
}

afterEach(() => {
  for (const { root, host } of mounted) {
    act(() => root.unmount());
    host.remove();
  }
  mounted = [];
});

describe("the state kit", () => {
  it("knows every drawing in the designer's map, and no others", () => {
    expect([...STATE_ART].sort()).toEqual(Object.keys(map.assets).sort());
  });

  it("has an app-ready file for every drawing it can show", () => {
    const missing = STATE_ART.filter((name) =>
      !existsSync(resolve(process.cwd(), "public/brand/mobile", `${name}.webp`)));
    expect(missing).toEqual([]);
  });

  it("is decoration: no name for a screen reader to read before the heading", () => {
    const img = draw({ name: "empty-inventory" });

    expect(img.getAttribute("alt")).toBe("");
    expect(img.getAttribute("aria-hidden")).toBe("true");
  });

  it("reserves its square before the image loads, so the screen does not jump", () => {
    const img = draw({ name: "empty-search" });
    expect(img.getAttribute("width")).toBe("144");
    expect(img.getAttribute("height")).toBe("144");

    const large = draw({ name: "onboarding-capture" });
    expect(large.getAttribute("width")).toBe("240");
    expect(large.className).toContain("thryft-mobile-asset--onboarding");
  });

  it("moves only while processing or on success, and never on a quiet state", () => {
    expect(draw({ name: "processing-identification" }).className)
      .toContain("thryft-mobile-asset--processing");
    expect(draw({ name: "success-published" }).className)
      .toContain("thryft-mobile-asset--success");
    expect(draw({ name: "offline" }).className).not.toMatch(/--processing|--success/);
  });

  it("draws nothing for a name it does not know", () => {
    expect(draw({ name: "empty-everything" })).toBeNull();
  });
});

describe("the kit's motion", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");

  it("is finite: a drawing never animates forever beside a stalled job", () => {
    const moving = (css.match(/\.thryft-mobile-asset--(processing|success)\s*\{[^}]*\}/g) || [])
      .filter((rule) => !/animation:\s*none/.test(rule));
    expect(moving.length).toBe(2);
    for (const rule of moving) expect(rule).not.toMatch(/infinite/);
  });

  it("is switched off for a seller who asked for reduced motion", () => {
    const reduced = css.slice(css.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.thryft-mobile-asset--processing/);
    expect(reduced).toMatch(/\.thryft-mobile-asset--success/);
  });
});
