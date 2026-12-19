/* npm run phone — the built app, checked the way a thumb and a screen reader
 * meet it, on every screen size each check asks for.
 *
 *     npm run build && npm run phone            every leg
 *     npm run phone -- shell manage             only scripts/phone/shell.mjs and manage.mjs
 *     PHONE_ONLY="tab bar" npm run phone        only legs whose name matches
 *     PHONE_SHOTS=/some/dir npm run phone       also save a screenshot wherever a leg calls t.shot()
 *
 * A LEG is one sentence that must be true, and the code that checks it:
 *
 *     export const legs = [{
 *       name: "the tab bar keeps five finger-sized tabs",
 *       devices: ["se", "iphone"],        // keys of DEVICES in harness.mjs; default ["iphone"]
 *       themes: ["light", "dark"],        // default ["light"]
 *       allowErrors: false,               // true when the leg makes a request fail on purpose
 *       async run(t) {
 *         const { page } = await t.open({ api: t.makeApi({ drafts: 3 }) });
 *         await t.tab(page, "Manage");
 *         t.none(await page.evaluate(() => window.__phone.tapTargets()), "controls too small to tap");
 *         t.expect(await page.locator("h1").count() === 1, "one heading per screen");
 *       },
 *     }];
 *
 * `t` carries: device, theme, open(opts) (see openApp), expect(ok, message),
 * none(list, what), shot(page, label), and the harness's tab, axe,
 * setTextScale, makeApi, listing and DEVICES. Inside the page, window.__phone
 * answers the layout questions (overflow, tapTargets, unnamed, smallText,
 * reachable, rect, headings, vars) — see harness.mjs.
 *
 * A leg runs once per device and theme it names. It fails when an expectation
 * fails, when it throws, or when the page logged an error it did not expect.
 * Every leg runs even after one fails, and the exit code is the count's sign.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEVICES, axe, launch, listing, makeApi, openApp, serve, setTextScale, tab,
} from "./phone/harness.mjs";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "phone");
const wanted = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const only = process.env.PHONE_ONLY ? new RegExp(process.env.PHONE_ONLY, "i") : null;
const shots = process.env.PHONE_SHOTS || null;
if (shots) fs.mkdirSync(shots, { recursive: true });

const files = fs.readdirSync(DIR)
  .filter((f) => f.endsWith(".mjs") && f !== "harness.mjs")
  .filter((f) => !wanted.length || wanted.includes(f.replace(/\.mjs$/, "")))
  .sort();
if (!files.length) {
  console.error(`No leg files match ${wanted.join(", ") || "(none given)"} in scripts/phone/.`);
  process.exit(1);
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
const show = (item) => (typeof item === "string" ? item : JSON.stringify(item));

const { base, close } = await serve();
const browser = await launch();
let ran = 0;
const failures = [];

for (const file of files) {
  const { legs } = await import(pathToFileURL(path.join(DIR, file)).href);
  const area = file.replace(/\.mjs$/, "");
  for (const leg of legs || []) {
    if (only && !only.test(leg.name)) continue;
    for (const device of leg.devices || ["iphone"]) {
      for (const theme of leg.themes || ["light"]) {
        const problems = [];
        const opened = [];
        const t = {
          device, theme, DEVICES, axe, tab, setTextScale, makeApi, listing,
          screen: DEVICES[device],
          async open(opts = {}) {
            const app = await openApp(browser, base, { device, theme, ...opts });
            opened.push(app);
            return app;
          },
          expect(ok, message) {
            if (!ok) problems.push(message);
            return !!ok;
          },
          none(list, what) {
            if (list && list.length) problems.push(`${what}:\n      ${list.map(show).join("\n      ")}`);
            return !list || !list.length;
          },
          async shot(page, label) {
            if (!shots) return;
            await page.screenshot({ path: path.join(shots, `${area}-${slug(leg.name)}-${device}-${theme}-${slug(label)}.png`) });
          },
        };
        try {
          await leg.run(t);
        } catch (e) {
          problems.push(`the leg threw: ${e?.stack || e}`);
        }
        if (!leg.allowErrors) {
          for (const app of opened) {
            if (app.errors.length) problems.push(`the page logged errors:\n      ${[...new Set(app.errors)].slice(0, 6).join("\n      ")}`);
          }
        }
        for (const app of opened) await app.context.close().catch(() => {});
        ran += 1;
        const where = `${area} › ${leg.name} [${device}${theme === "dark" ? ", dark" : ""}]`;
        if (problems.length) {
          failures.push(where);
          console.log(`FAIL  ${where}\n    - ${problems.join("\n    - ")}`);
        } else {
          console.log(`ok    ${where}`);
        }
      }
    }
  }
}

await browser.close();
close();

if (failures.length) {
  console.log(`\n${failures.length} of ${ran} failed:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log(`\nAll ${ran} phone checks passed.`);
