/* Every way the app offers to write to someone goes to the product's own
 * support inbox.
 *
 * The Support link used to be a personal address typed into the settings
 * screen, so a seller asking for help wrote to one person's private mail.
 * The address lives in lib/support.js now; this reads every source file and
 * fails on any mailto: that points anywhere else, so a second address cannot
 * creep back in beside it.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SUPPORT_EMAIL, supportMailto } from "./support.js";

const SRC = path.resolve(process.cwd(), "src");
const PRODUCT_DOMAIN = "thryftshop.com";

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(jsx?|html|css)$/.test(name) && !/\.test\.jsx?$/.test(name) ? [full] : [];
  });
}

describe("support address", () => {
  it("is the product's own inbox", () => {
    expect(SUPPORT_EMAIL.endsWith(`@${PRODUCT_DOMAIN}`)).toBe(true);
    expect(supportMailto()).toBe(`mailto:${SUPPORT_EMAIL}`);
    expect(supportMailto("Help with eBay")).toBe(`mailto:${SUPPORT_EMAIL}?subject=Help%20with%20eBay`);
  });

  it("is the only address any mailto: in the app points at", () => {
    const outside = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/mailto:([^"'`?\s)]+)/g)) {
        // A template that builds the link from the constant is fine.
        if (m[1].startsWith("${")) continue;
        if (!m[1].toLowerCase().endsWith(`@${PRODUCT_DOMAIN}`)) {
          outside.push(`${path.relative(SRC, file)}: ${m[1]}`);
        }
      }
    }
    expect(outside).toEqual([]);
  });

  it("is written down once: no other file in the app spells it out", () => {
    const spelled = sourceFiles(SRC)
      .filter((file) => !file.endsWith(`${path.sep}lib${path.sep}support.js`))
      .filter((file) => readFileSync(file, "utf8").includes(SUPPORT_EMAIL))
      .map((file) => path.relative(SRC, file));
    expect(spelled).toEqual([]);
  });
});
