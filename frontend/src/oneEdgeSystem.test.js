/* One system for the edges of the screen, and nothing that goes around it.
 *
 * Every bar that is pinned to the top or the bottom of the screen has to
 * agree with every other about where "the top" and "the bottom" are: under
 * the status bar and the phone's app bar, and on top of the tab bar, the
 * home indicator and the keyboard. They used to agree by coincidence --
 * `6rem + the safe area` written out in two files, `pb-28` in a third, and
 * a footer in a fourth that had never heard of the tab bar and sat behind
 * it. The numbers now live in styles/tokens.css and lib/viewport.js, and
 * this is the tripwire for the next hand-measured offset.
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
    else if (/\.(jsx?|css)$/.test(name) && !/\.test\.jsx?$/.test(name)) out.push(path);
  }
  return out;
}

const FILES = sources().map((path) => ({
  name: relative(SRC, path).replaceAll("\\", "/"),
  lines: readFileSync(path, "utf8").split("\n"),
}));

/** Every line of app source that matches, as "file:line  text". */
function offenders(test, { except = [] } = {}) {
  const hits = [];
  for (const { name, lines } of FILES) {
    if (except.includes(name)) continue;
    lines.forEach((line, i) => {
      if (test(line)) hits.push(`${name}:${i + 1}  ${line.trim().slice(0, 120)}`);
    });
  }
  return hits;
}

// A class that positions something against the viewport...
const PINNED = /(^|[\s"'`])(sticky|fixed)(?=[\s"'`])/;
// ...and an un-prefixed offset on it (`desk:bottom-4` and `max-sm:top-0`
// are one shell's or one dialog's own business and are not matched).
const offset = (edge) => new RegExp(`(?:^|[\\s"'\`])${edge}-(\\S+?)(?=[\\s"'\`]|$)`);

describe("the edges of the screen", () => {
  it("reads the device's insets in one place", () => {
    expect(offenders((line) => line.includes("env(safe-area-inset"),
      { except: ["styles/tokens.css"] })).toEqual([]);
  });

  it("pins nothing to the bottom except on top of the chrome", () => {
    const bottom = offset("bottom");
    expect(offenders((line) => {
      if (!PINNED.test(line)) return false;
      const m = line.match(bottom);
      return !!m && !m[1].includes("--bottom-chrome") && m[1] !== "chrome";
    }, {
      // The tab bar is the chrome: it sits on the home indicator itself.
      except: ["components/shell/Sidebar.jsx"],
    })).toEqual([]);
  });

  it("sticks nothing to the top except under the chrome", () => {
    const top = offset("top");
    expect(offenders((line) => {
      if (!PINNED.test(line)) return false;
      const m = line.match(top);
      return !!m && !m[1].includes("--top-chrome") && m[1] !== "header";
    }, {
      except: [
        // The app bar and the status-bar scrim are the chrome.
        "components/shell/MobileHeader.jsx",
        "App.jsx",
      ],
    })).toEqual([]);
  });

  it("keeps the tab bar's height out of every other file", () => {
    // The two shapes the old hand-measured clearance took.
    expect(offenders((line) => /bottom-\[calc\(\d+(\.\d+)?rem/.test(line)
      || /(^|[\s"'`])pb-28(?=[\s"'`])/.test(line))).toEqual([]);
  });

  it("draws the line between the two shells with `desk`, in the shell", () => {
    // `md:` on the shell was the 768px line the desktop header does not fit
    // at; a stray one would bring back a sidebar AND a tab bar, or neither.
    const shell = FILES.filter(({ name }) => name.startsWith("components/shell/")
      || name === "App.jsx");
    const hits = [];
    for (const { name, lines } of shell) {
      lines.forEach((line, i) => {
        if (/(^|[\s"'`])(max-)?md:/.test(line)) hits.push(`${name}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
