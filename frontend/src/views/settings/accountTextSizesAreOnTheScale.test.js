/* Every numbered text size the Account screen's files ask for is one the
 * stylesheet defines.
 *
 * Tailwind writes no rule for a size the theme does not have, and says
 * nothing about it: `text-20` on the avatar in the account header looked
 * like a size and was not one, so the seller's initial was drawn at the
 * body size in a circle made for a big letter. Sizes come from the scale in
 * styles/tokens.css (text-13, text-15, ...) or Tailwind's own names
 * (text-xl is 20px).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "../..");
const tokens = readFileSync(path.join(SRC, "styles/tokens.css"), "utf8");
// Only inside @theme: outside it, --text-secondary and friends are colours.
const theme = tokens.slice(tokens.indexOf("@theme inline {"));
const defined = new Set(
  [...theme.slice(0, theme.indexOf("\n}\n")).matchAll(/^\s*--text-([a-z0-9]+):/gm)]
    .map((m) => m[1]),
);

function files(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) files(full, out);
    else if (/\.jsx?$/.test(name) && !/\.test\.jsx?$/.test(name)) out.push(full);
  }
  return out;
}

// The Account screen and the dialogs it opens.
const ACCOUNT = [
  ...files(path.join(SRC, "views/settings")),
  path.join(SRC, "views/SettingsView.jsx"),
  path.join(SRC, "components/AuthDialog.jsx"),
  path.join(SRC, "components/TokensDialog.jsx"),
];

describe("the Account screen's text sizes", () => {
  it("reads the sizes the stylesheet defines", () => {
    expect(defined.has("13")).toBe(true);
    expect(defined.has("xl")).toBe(true);
  });

  it("asks only for numbered sizes the stylesheet defines", () => {
    const missing = [];
    for (const file of ACCOUNT) {
      const text = readFileSync(file, "utf8");
      // A number straight after text- is a size; colours are words.
      for (const m of text.matchAll(/(?<![\w-])(?:[a-z0-9-]+:)*text-(\d+)(?![\w-])/g)) {
        if (!defined.has(m[1])) missing.push(`${path.relative(SRC, file)}: ${m[0]}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
