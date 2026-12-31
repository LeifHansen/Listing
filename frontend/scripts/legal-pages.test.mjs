/* The three pages the server renders for the stores and the app's Help &
 * legal links: about.html, privacy-policy.html and terms.html.
 *
 * They are plain HTML and cannot import lib/support.js, so they carry the
 * support address by hand -- and they used to carry a personal inbox
 * instead, the one place a seller (or a store reviewer) was sent to an
 * individual's private mail. Both stores also ask for ONE contact address.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGES = ["about.html", "privacy-policy.html", "terms.html"];
const page = (name) => readFileSync(path.join(ROOT, "public", name), "utf8");
const SUPPORT = readFileSync(path.join(ROOT, "src/lib/support.js"), "utf8")
  .match(/SUPPORT_EMAIL = "([^"]+)"/)[1];

test("every legal page names the app's one support address", () => {
  for (const name of PAGES) {
    assert.ok(page(name).includes(`mailto:${SUPPORT}`), `${name} does not offer ${SUPPORT}`);
  }
});

test("no legal page sends anyone to another address", () => {
  for (const name of PAGES) {
    const others = [...page(name).matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)]
      .map((m) => m[0]).filter((a) => a !== SUPPORT);
    assert.deepEqual(others, [], `${name} names ${others.join(", ")}`);
  }
});

test("the privacy policy keeps the deletion section the store listings link to", () => {
  assert.match(page("privacy-policy.html"), /id="delete-account"/);
});

test("the way to delete an account is told in the words the app shows", () => {
  // Apple turns a build down when the reviewer cannot find what the policy
  // says is there. The path is Account (the tab) → Delete account (the
  // section) → Delete my account (the button).
  const card = readFileSync(path.join(ROOT, "src/views/settings/DeleteAccountCard.jsx"), "utf8");
  const view = readFileSync(path.join(ROOT, "src/views/settings/SettingsView.jsx"), "utf8");
  assert.match(card, />\s*(<[^>]+>\s*)*Delete my account\s*</, "the button is no longer 'Delete my account'");
  assert.match(view, /title="Delete account"/, "the section is no longer 'Delete account'");
  for (const name of ["privacy-policy.html", "terms.html"]) {
    assert.match(page(name), /Account → Delete account → Delete my account/, `${name} gives another path`);
    assert.doesNotMatch(page(name), /Settings → Delete account/, `${name} still says Settings`);
  }
});
