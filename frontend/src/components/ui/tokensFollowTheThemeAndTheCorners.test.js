/* What the global rules in tokens.css owe every control they touch.
 *
 * These rules are unlayered on purpose (so a stray utility cannot switch a
 * keyboard user's focus ring off), and that is exactly why a careless line
 * in one of them reaches every control in the app: an unlayered rule beats
 * every Tailwind utility whatever its specificity. A `border-radius` in the
 * focus rule squared off each pill and field the moment it took focus. A
 * missing `color-scheme` drew native tick boxes as white squares on the dark
 * cards. And the reduced-motion block named six animations and let the
 * spinners whirl on. Read from the stylesheet, because jsdom does not do
 * cascade layers and a real browser is the phone script's job.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const CSS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../styles/tokens.css"), "utf8")
  // Comments say things like "border-radius" in prose; rules are what count.
  .replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the first top-level rule whose selector is exactly `selector`. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(CSS);
  expect(match, `no top-level rule for ${selector}`).not.toBeNull();
  return match[1];
}

/** The body of the first `@media` block whose condition contains `condition`. */
function media(condition) {
  const start = CSS.indexOf(`@media ${condition}`);
  expect(start, `no @media ${condition}`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = CSS.indexOf("{", start); i < CSS.length; i++) {
    if (CSS[i] === "{") depth++;
    if (CSS[i] === "}" && --depth === 0) return CSS.slice(start, i + 1);
  }
  throw new Error(`unclosed @media ${condition}`);
}

describe("the focus ring", () => {
  it("does not set a corner radius, so a focused pill or field keeps its own corners", () => {
    const focus = rule(":focus-visible");
    expect(focus).toMatch(/outline:\s*2px solid/);
    expect(focus).not.toMatch(/border-radius/);
  });

  it("is not drawn around a whole dialog panel, which takes focus only to be read from the top", () => {
    expect(rule('[role="dialog"][aria-modal="true"]:focus-visible')).toMatch(/outline:\s*none/);
  });
});

describe("native controls", () => {
  it("draw in the light scheme in the light theme and the dark scheme in the dark one", () => {
    expect(rule(":root")).toMatch(/color-scheme:\s*light;/);
    expect(rule(".dark")).toMatch(/color-scheme:\s*dark;/);
  });
});

describe("the Select chevron", () => {
  /** `--name`'s value inside a rule's declarations. */
  const token = (declarations, name) => new RegExp(`${name}:\\s*([^;]+);`).exec(declarations)?.[1];
  const stroke = (url) => /stroke='%23([0-9a-f]{6})'/i.exec(url || "")?.[1].toLowerCase();

  it("is drawn in the secondary ink of the theme it is in", () => {
    for (const theme of [":root", ".dark"]) {
      const declarations = rule(theme);
      const ink = token(declarations, "--text-secondary")?.replace("#", "").toLowerCase();
      expect(ink, `${theme} has no --text-secondary`).toMatch(/^[0-9a-f]{6}$/);
      expect(stroke(token(declarations, "--select-chevron")), theme).toBe(ink);
    }
  });
});

describe("reduced motion", () => {
  it("slows the spinners down instead of leaving them at full speed", () => {
    const block = media("(prefers-reduced-motion: reduce)");
    const spin = /\.animate-spin\s*\{([^}]*)\}/.exec(block);
    expect(spin, "the reduced-motion block does not mention .animate-spin").not.toBeNull();
    const seconds = Number(/animation-duration:\s*([\d.]+)s/.exec(spin[1])?.[1]);
    // Tailwind's spin is one turn a second; a busy sign still has to move.
    expect(seconds).toBeGreaterThanOrEqual(2);
  });
});
