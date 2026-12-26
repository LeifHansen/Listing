/* What the native shell lets load inside the app's own webview.
 *
 * Every host in server.allowNavigation is a page that opens INSIDE the app,
 * with the native bridge (and so the stored sign-in) on hand to its scripts;
 * any other host opens in the system browser. So the list is the smallest one
 * the app works with, and each entry is here on purpose:
 *
 *   - the app's own server, under both of its names;
 *   - eBay's sign-in, because the eBay connect runs in the webview today and a
 *     seller who cannot connect eBay cannot use the app. `*.ebay.com` is the
 *     one wildcard left: narrowing it to the hosts the sign-in really visits
 *     (2-step verification and captcha pages included) needs a run on a
 *     phone first -- a missing host strands the connect in the browser.
 *
 *   - Etsy's sign-in page, exactly, and no other Etsy host. Etsy is switched
 *     off in production, but the switch is the server's: an app already in
 *     the stores has to be able to connect it the day it is turned on, and
 *     the connect runs in the webview. (The server can already finish a
 *     connect made in the system browser by the app's link -- return=link,
 *     com.thryftshop.app://connect -- but the app does not ask for that
 *     yet. When it does, every marketplace entry here can go.)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const config = JSON.parse(readFileSync(path.join(ROOT, "capacitor.config.json"), "utf8"));
const hosts = config.server?.allowNavigation || [];

const REVIEWED = [
  "app.thryftshop.com",
  "listing-lfwjrg.fly.dev",
  "auth.ebay.com",
  "signin.ebay.com",
  "*.ebay.com",
  "www.etsy.com",
];

test("only reviewed hosts load inside the app", () => {
  for (const host of hosts) {
    assert.ok(REVIEWED.includes(host), `${host} would load inside the app with the bridge on hand`);
  }
});

test("eBay's sign-in still loads inside the app, so connecting eBay keeps working", () => {
  for (const host of ["auth.ebay.com", "signin.ebay.com"]) {
    assert.ok(hosts.includes(host), `${host} would leave the app mid-connect`);
  }
});

test("Etsy is its sign-in page alone, never every Etsy host", () => {
  assert.deepEqual(hosts.filter((h) => /etsy/i.test(h)), ["www.etsy.com"]);
});

test("the only wildcard is eBay's, until a device run names its hosts", () => {
  assert.deepEqual(hosts.filter((h) => h.includes("*")), ["*.ebay.com"]);
});

test("pages load over HTTPS only", () => {
  assert.equal(config.server?.cleartext, false);
  assert.equal(config.server?.url, undefined, "a server.url would load the app itself from the network");
});
