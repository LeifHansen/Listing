/* Coloured words that can be read.
 *
 * The app's coloured words and icons used the brand colours themselves: the
 * coral, teal and gold that make the logo are 2 to 3.5:1 on cream, well
 * under the 4.5:1 that text needs. That was fixed once, across every file:
 * words and icons that mean something take the `-ink` colours, and the
 * bright ones are kept for fills, illustrations and decoration.
 *
 * This is the tripwire that keeps the next screen from quietly bringing the
 * bright ones back as text. (Its sibling for type sizes, "the type scale is
 * the only way the source sets a font size", is in lib/utils.typeScale.test.)
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));

function sources(dir = SRC, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.jsx?$/.test(name) && !/\.test\.jsx?$/.test(name)) out.push(path);
  }
  return out;
}

const FILES = sources().map((path) => ({
  name: relative(SRC, path).replaceAll("\\", "/"),
  lines: readFileSync(path, "utf8").split("\n"),
}));

describe("coloured words and icons", () => {
  it("use the ink colours, not the brand colours the logo is made of", () => {
    // A bare brand or status colour on text, fill or stroke is what fails
    // contrast on cream: "text" + "-blue", "-success" with an opacity,
    // "fill" + "-warning". The same names with a suffix (-ink, -soft,
    // -strong) or on a background or border are fine and are not matched.
    const bare = /(?:^|[\s"'`:])(?:text|fill|stroke)-(?:blue|green|red|yellow|success|warning|error)(?=[\s"'`/]|$)/;
    const hits = [];
    for (const { name, lines } of FILES) {
      lines.forEach((line, i) => {
        if (bare.test(line)) hits.push(`${name}:${i + 1}  ${line.trim().slice(0, 120)}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
