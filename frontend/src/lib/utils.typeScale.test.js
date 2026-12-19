// The type scale is three things that have to agree: the sizes the
// stylesheet defines, the names cn() knows are sizes, and what the source
// actually writes. Each of the three has drifted from the others without
// anything failing, which is what these are for.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cn, TYPE_SCALE } from "@/lib/utils";

const SRC = path.resolve(import.meta.dirname, "..");
const tokens = readFileSync(path.join(SRC, "styles/tokens.css"), "utf8");

// The names tokens.css adds to Tailwind's own (text-xs, text-sm... are
// Tailwind's, and tailwind-merge already knows those).
const TAILWIND_OWN = new Set(["xs", "sm", "base", "lg", "xl", "2xl", "3xl"]);
// Only inside @theme: outside it, --text-secondary and friends are colours.
const theme = tokens.slice(tokens.indexOf("@theme inline {"));
const defined = [...theme.slice(0, theme.indexOf("\n}\n")).matchAll(/^\s*--text-([a-z0-9]+):/gm)]
  .map((m) => m[1]).filter((name) => !TAILWIND_OWN.has(name));

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(jsx?|css)$/.test(name)) out.push(full);
  }
  return out;
}

describe("the type scale", () => {
  it("defines sizes at all", () => {
    expect(defined.length).toBeGreaterThan(8);
  });

  it("cn() knows every size the stylesheet defines", () => {
    expect([...TYPE_SCALE].sort()).toEqual([...defined].sort());
  });

  it("a size survives being merged with a colour", () => {
    // The failure this guards: read as a second colour, the size was dropped
    // and the element silently rendered at its inherited size.
    for (const name of TYPE_SCALE) {
      expect(cn(`text-${name}`, "text-ink")).toBe(`text-${name} text-ink`);
      expect(cn("text-error-ink", `text-${name}`)).toBe(`text-error-ink text-${name}`);
    }
  });

  it("a later size replaces an earlier one, whichever family each is from", () => {
    expect(cn("text-13", "text-15")).toBe("text-15");
    expect(cn("text-sm", "text-13")).toBe("text-13");
    expect(cn("text-13", "text-sm")).toBe("text-sm");
  });

  it("is the only way the source sets a font size", () => {
    // `text-[13px]` ignores the phone step, the browser's default-size
    // setting and the OS text-size setting alike. Sizes go through the scale.
    const offenders = [];
    for (const file of sourceFiles(SRC)) {
      if (file.endsWith("utils.typeScale.test.js")) continue;
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/text-\[[\d.]+(px|pt)\]/g)) {
        offenders.push(`${path.relative(SRC, file)}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
