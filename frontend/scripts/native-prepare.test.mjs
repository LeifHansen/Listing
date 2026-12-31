// The native project edits, run against Capacitor's OWN templates (unpacked
// from the installed CLI) rather than hand-copied fixtures: when a Capacitor
// upgrade reshapes the Xcode or Gradle project, this fails in CI instead of
// the release build failing on the Mac.
//
//     node --test scripts/        (part of `npm test`)

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONNECT_HOST, DATA_EXTRACTION_RULES, IOS_PLIST, NOT_IN_THE_APP, URL_SCHEME,
  addDeepLinkFilter, addPrivacyManifestToProject, buildNumber, bundleEnv,
  configureGradle, configureProject, disableBackup, privacyManifest, pruneBundle,
  setPlistValue, setUrlScheme,
} from "./native-prepare.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = path.join(ROOT, "node_modules/@capacitor/cli/assets");

function unpack(tarball) {
  const dir = mkdtempSync(path.join(tmpdir(), "cap-template-"));
  execFileSync("tar", ["xzf", path.join(TEMPLATES, tarball), "-C", dir]);
  return dir;
}
const ios = unpack("ios-spm-template.tar.gz");
const android = unpack("android-template.tar.gz");
const read = (dir, rel) => readFileSync(path.join(dir, rel), "utf8");

const count = (text, needle) => text.split(needle).length - 1;
const balanced = (xml) => count(xml, "<dict>") === count(xml, "</dict>")
  && count(xml, "<array>") === count(xml, "</array>");

test("every permission string lands in the template's Info.plist, once", () => {
  let xml = read(ios, "App/App/Info.plist");
  for (const [key, value] of Object.entries(IOS_PLIST)) xml = setPlistValue(xml, key, value);
  const again = Object.entries(IOS_PLIST).reduce((acc, [k, v]) => setPlistValue(acc, k, v), xml);
  assert.equal(again, xml, "a second run changes nothing");
  for (const key of Object.keys(IOS_PLIST)) assert.equal(count(xml, `<key>${key}</key>`), 1, key);
  assert.match(xml, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.ok(balanced(xml));
  assert.match(xml, /<\/dict>\s*<\/plist>\s*$/);
});

test("a plist value is replaced in place, escaped, and can change type", () => {
  const xml = "<plist><dict>\n\t<key>A</key>\n\t<string>old</string>\n</dict></plist>";
  assert.match(setPlistValue(xml, "A", "x & <y>"), /<key>A<\/key>\n\t<string>x &amp; &lt;y&gt;<\/string>/);
  assert.match(setPlistValue(xml, "A", true), /<key>A<\/key>\n\t<true\/>/);
  assert.equal(count(setPlistValue(xml, "B", "new"), "<key>"), 2);
});

test("the privacy manifest is wired into the App target exactly once", () => {
  const pbx = read(ios, "App/App.xcodeproj/project.pbxproj");
  const wired = addPrivacyManifestToProject(pbx);
  // build file, file reference, group child, resources phase entry
  const lines = wired.split("\n").filter((l) => l.includes("PrivacyInfo.xcprivacy"));
  assert.equal(lines.length, 4);
  assert.match(lines[0], /= \{isa = PBXBuildFile; fileRef = \w{24} \/\* PrivacyInfo\.xcprivacy \*\/; \};$/);
  assert.match(lines[1], /= \{isa = PBXFileReference; .*path = PrivacyInfo\.xcprivacy;/);
  assert.match(lines[2], /^\t+\w{24} \/\* PrivacyInfo\.xcprivacy \*\/,$/);
  assert.match(lines[3], /^\t+\w{24} \/\* PrivacyInfo\.xcprivacy in Resources \*\/,$/);
  assert.equal(addPrivacyManifestToProject(wired), wired, "a second run changes nothing");
  assert.equal(count(wired, "{"), count(wired, "}"));
  assert.equal(count(wired, "("), count(wired, ")"));
});

test("a project that isn't Capacitor's shape is refused, not half-edited", () => {
  assert.throws(() => addPrivacyManifestToProject("// !$*UTF8*$!\n{}"), /template/);
});

test("version, build, device family and team are set in every configuration", () => {
  const pbx = read(ios, "App/App.xcodeproj/project.pbxproj");
  const out = configureProject(pbx, { version: "1.2.0", build: "29911731", team: "ABCDE12345" });
  assert.equal(count(out, "MARKETING_VERSION = 1.2.0;"), count(pbx, "MARKETING_VERSION ="));
  assert.equal(count(out, "CURRENT_PROJECT_VERSION = 29911731;"), count(pbx, "CURRENT_PROJECT_VERSION ="));
  assert.equal(count(out, "TARGETED_DEVICE_FAMILY = 1;"), count(pbx, "TARGETED_DEVICE_FAMILY ="));
  assert.equal(count(out, "DEVELOPMENT_TEAM = ABCDE12345;"), count(pbx, "CODE_SIGN_STYLE = Automatic;"));
  assert.ok(count(pbx, "CODE_SIGN_STYLE = Automatic;") >= 2);

  const moved = configureProject(out, { version: "1.2.0", build: "29911731", team: "ZYXWV98765", devices: "universal" });
  assert.equal(count(moved, "DEVELOPMENT_TEAM ="), count(pbx, "CODE_SIGN_STYLE = Automatic;"));
  assert.ok(!moved.includes("ABCDE12345"));
  assert.ok(moved.includes('TARGETED_DEVICE_FAMILY = "1,2";'));
});

test("with a profile, only the App target's Release is signed manually", () => {
  const pbx = read(ios, "App/App.xcodeproj/project.pbxproj");
  const opts = { version: "1.0.0", build: "1", team: "ABCDE12345", profile: "Thryft Shop App Store CI" };
  const out = configureProject(pbx, opts);
  const automatic = count(pbx, "CODE_SIGN_STYLE = Automatic;");
  assert.equal(count(out, "CODE_SIGN_STYLE = Manual;"), 1);
  assert.equal(count(out, "CODE_SIGN_STYLE = Automatic;"), automatic - 1);
  assert.equal(count(out, 'CODE_SIGN_IDENTITY = "Apple Distribution";'), 1);
  assert.equal(count(out, 'PROVISIONING_PROFILE_SPECIFIER = "Thryft Shop App Store CI";'), 1);
  const release = out.match(/\w{24} \/\* Release \*\/ = \{[\s\S]*?name = Release;/g)
    .find((block) => block.includes("CODE_SIGN_STYLE"));
  assert.match(release, /CODE_SIGN_STYLE = Manual;[\s\S]*PROVISIONING_PROFILE_SPECIFIER/);
  // The project-level identity (Capacitor's "iPhone Developer") is not ours.
  assert.equal(count(out, 'CODE_SIGN_IDENTITY = "iPhone Developer";'),
    count(pbx, 'CODE_SIGN_IDENTITY = "iPhone Developer";'));

  assert.equal(configureProject(out, opts), out, "a second run changes nothing");
  assert.equal(configureProject(out, { ...opts, profile: "" }),
    configureProject(pbx, { ...opts, profile: "" }), "and a run without it is automatic again");
  assert.throws(() => configureProject(pbx, { ...opts, team: "" }), /needs THRYFT_APPLE_TEAM_ID/);
  assert.throws(() => configureProject(pbx, { ...opts, profile: 'x"; FOO = 1' }), /profile name/);
});

test("a malformed team id or device family is refused", () => {
  assert.throws(() => configureProject("", { version: "1", build: "1", team: "abc" }), /team id/);
  assert.throws(() => configureProject("", { version: "1", build: "1", devices: "ipad" }), /THRYFT_IOS_DEVICES/);
});

test("the Android version code and name are set in the template's build.gradle", () => {
  const gradle = read(android, "app/build.gradle");
  const out = configureGradle(gradle, { version: "1.2.0", build: "29911731" });
  assert.match(out, /versionCode 29911731\b/);
  assert.match(out, /versionName "1\.2\.0"/);
  assert.equal(configureGradle(out, { version: "1.2.0", build: "29911731" }), out);
  assert.throws(() => configureGradle("android {}", { version: "1", build: "1" }), /versionCode/);
});

test("the privacy manifest declares the data collected and no API reasons", () => {
  const xml = privacyManifest();
  assert.ok(balanced(xml));
  for (const type of ["EmailAddress", "PhotosorVideos", "UserID", "CrashData"]) {
    assert.match(xml, new RegExp(`NSPrivacyCollectedDataType${type}<`));
  }
  assert.match(xml, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  assert.match(xml, /<key>NSPrivacyAccessedAPITypes<\/key>\s*<array\/>/);
  assert.ok(!xml.includes("NSPrivacyCollectedDataTypeTracking</key>\n      <true/>"));
});

test("the build number only goes up, and fits Android's versionCode", () => {
  const now = Date.UTC(2026, 10, 15);
  assert.ok(Number(buildNumber(now + 60000)) > Number(buildNumber(now)));
  assert.ok(Number(buildNumber(Date.UTC(2999, 0, 1))) < 2_100_000_000);
});


test("the app bundle leaves out what the app never loads, and nothing else", () => {
  const dist = mkdtempSync(path.join(tmpdir(), "bundle-"));
  mkdirSync(path.join(dist, "assets"));
  writeFileSync(path.join(dist, "index.html"), "<html></html>");
  writeFileSync(path.join(dist, "assets", "index.js"), "1");
  writeFileSync(path.join(dist, "thryft-shop-logo-final.png"), Buffer.alloc(2048));
  const outside = path.join(path.dirname(dist), `outside-${path.basename(dist)}.txt`);
  writeFileSync(outside, "keep");

  assert.equal(pruneBundle(dist, [...NOT_IN_THE_APP, `../${path.basename(outside)}`]), 2048);
  assert.deepEqual(readdirSync(dist).sort(), ["assets", "index.html"]);
  assert.ok(existsSync(outside), "a name must never reach outside the bundle");
  // Run again on a bundle that no longer has the file: nothing to do, no error.
  assert.equal(pruneBundle(dist), 0);
});

test("everything left out of the app is something the app does not reference", () => {
  // A file added to NOT_IN_THE_APP while a screen still loads it would be a
  // broken image in the app and nowhere else. Checked against the source,
  // which is where a reference would be written.
  const src = path.join(ROOT, "src");
  const texts = [read(ROOT, "index.html")];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      // A test is not the app: it may name any file to say it is NOT loaded.
      else if (/\.(jsx?|css|html)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        texts.push(readFileSync(full, "utf8"));
      }
    }
  };
  walk(src);
  // A comment that names a file loads nothing (SiteLink.jsx explains why the
  // legal pages are opened on the server by naming them). A URL's "//" follows
  // its scheme, never a space, so only real comments go.
  const code = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1")
    .replace(/<!--[\s\S]*?-->/g, "");
  for (const name of NOT_IN_THE_APP) {
    assert.ok(!texts.some((t) => code(t).includes(name)), `${name} is still referenced by the app`);
  }
});

test("the legal pages are left out of the app, which opens them on the server", () => {
  for (const page of ["about.html", "privacy-policy.html", "terms.html"]) {
    assert.ok(NOT_IN_THE_APP.includes(page), `${page} would ship inside the app`);
  }
  const siteLink = read(ROOT, "src/components/ui/SiteLink.jsx");
  assert.match(siteLink, /apiUrl|API_BASE|SITE|https:/, "SiteLink no longer says where the pages are");
});


// --- backup -------------------------------------------------------------------

test("Android backs up nothing and moves nothing to a new phone", () => {
  const manifest = read(android, "app/src/main/AndroidManifest.xml");
  assert.match(manifest, /android:allowBackup="true"/, "the template is not what this test expects");
  const out = disableBackup(manifest);
  const app = out.match(/<application\b[^>]*>/)[0];
  assert.equal(count(app, 'android:allowBackup="false"'), 1);
  assert.equal(count(out, "android:allowBackup="), 1);
  assert.equal(count(app, 'android:dataExtractionRules="@xml/data_extraction_rules"'), 1);
  assert.equal(disableBackup(out), out, "a second run changes nothing");
  // With the deep link added too, in the order the build runs them.
  const both = disableBackup(addDeepLinkFilter(manifest, { scheme: URL_SCHEME, host: CONNECT_HOST }));
  assert.equal(count(both, "<intent-filter>"), count(manifest, "<intent-filter>") + 1);
  assert.equal(both.replace(/<application\b[^>]*>/, ""), addDeepLinkFilter(manifest,
    { scheme: URL_SCHEME, host: CONNECT_HOST }).replace(/<application\b[^>]*>/, ""),
  "nothing outside <application>'s own tag changes");
  assert.throws(() => disableBackup("<manifest></manifest>"), /no <application>/);
});

test("the extraction rules exclude every domain from backup and from transfer", () => {
  for (const section of ["cloud-backup", "device-transfer"]) {
    const body = DATA_EXTRACTION_RULES.match(new RegExp(`<${section}>([\\s\\S]*?)</${section}>`))?.[1];
    assert.ok(body, `no <${section}>`);
    for (const domain of ["root", "file", "database", "sharedpref", "external"]) {
      assert.match(body, new RegExp(`<exclude domain="${domain}" />`), `${section} keeps ${domain}`);
    }
    assert.doesNotMatch(body, /<include/, `${section} includes something`);
  }
});


// --- the way back from a marketplace sign-in ---------------------------------
//
// The sign-in runs in the system browser and returns to the app through
// com.thryftshop.app://connect?result=..., written by the server's callback.
// Neither platform delivers that link to the app unless the project says the
// app opens it, and the projects are generated, so this script is the only
// place that can say so.

test("the app's URL scheme lands in the template's Info.plist, once", () => {
  const plist = Object.entries(IOS_PLIST)
    .reduce((acc, [k, v]) => setPlistValue(acc, k, v), read(ios, "App/App/Info.plist"));
  const xml = setUrlScheme(plist, URL_SCHEME);
  assert.equal(count(xml, "<key>CFBundleURLTypes</key>"), 1);
  assert.match(xml, new RegExp(
    "<key>CFBundleURLTypes</key>\\s*<array>\\s*<dict>\\s*<key>CFBundleURLName</key>\\s*"
    + `<string>${URL_SCHEME}</string>\\s*<key>CFBundleURLSchemes</key>\\s*<array>\\s*`
    + `<string>${URL_SCHEME}</string>\\s*</array>\\s*</dict>\\s*</array>`));
  assert.equal(setUrlScheme(xml, URL_SCHEME), xml, "a second run changes nothing");
  assert.ok(balanced(xml));
  assert.match(xml, /<\/dict>\s*<\/plist>\s*$/);
  for (const key of Object.keys(IOS_PLIST)) assert.equal(count(xml, `<key>${key}</key>`), 1, key);
});

test("a URL type list that is already there keeps its entries and gains ours", () => {
  const other = "<plist><dict>\n\t<key>CFBundleURLTypes</key>\n\t<array>\n\t\t<dict>\n"
    + "\t\t\t<key>CFBundleURLSchemes</key>\n\t\t\t<array>\n\t\t\t\t<string>fb123</string>\n"
    + "\t\t\t</array>\n\t\t</dict>\n\t</array>\n\t<key>After</key>\n\t<string>x</string>\n</dict></plist>";
  const xml = setUrlScheme(other, URL_SCHEME);
  assert.equal(count(xml, "<key>CFBundleURLTypes</key>"), 1);
  assert.ok(xml.includes("<string>fb123</string>"));
  assert.equal(count(xml, `<string>${URL_SCHEME}</string>`), 2);
  assert.ok(balanced(xml));
  assert.equal(setUrlScheme(xml, URL_SCHEME), xml);
  // An empty list is filled rather than joined by a second key.
  const empty = setUrlScheme("<plist><dict>\n\t<key>CFBundleURLTypes</key>\n\t<array/>\n</dict></plist>", URL_SCHEME);
  assert.equal(count(empty, "<key>CFBundleURLTypes</key>"), 1);
  assert.ok(balanced(empty) && empty.includes(`<string>${URL_SCHEME}</string>`));
  assert.throws(() => setUrlScheme(other, "Not A Scheme"), /not a URL scheme/);
});

test("Android's launcher activity opens the connect link, and still launches", () => {
  const manifest = read(android, "app/src/main/AndroidManifest.xml");
  const out = addDeepLinkFilter(manifest, { scheme: URL_SCHEME, host: CONNECT_HOST });
  const activity = out.match(/<activity\b[\s\S]*?<\/activity>/)[0];
  assert.match(activity, /android\.intent\.action\.MAIN[\s\S]*android\.intent\.category\.LAUNCHER/);
  assert.match(activity, new RegExp(
    "<intent-filter>\\s*<action android:name=\"android\\.intent\\.action\\.VIEW\" />\\s*"
    + "<category android:name=\"android\\.intent\\.category\\.DEFAULT\" />\\s*"
    + "<category android:name=\"android\\.intent\\.category\\.BROWSABLE\" />\\s*"
    + `<data android:scheme="${URL_SCHEME.replace(/\./g, "\\.")}" android:host="${CONNECT_HOST}" />\\s*`
    + "</intent-filter>"));
  assert.match(activity, /android:launchMode="singleTask"/, "a link must not start a second copy");
  assert.equal(count(out, "<intent-filter>"), count(manifest, "<intent-filter>") + 1);
  assert.equal(count(out, "<intent-filter>"), count(out, "</intent-filter>"));
  assert.equal(addDeepLinkFilter(out, { scheme: URL_SCHEME, host: CONNECT_HOST }), out,
    "a second run changes nothing");
  assert.equal(out.replace(
    /( {12})<intent-filter>\n {16}<action android:name="android\.intent\.action\.VIEW"[\s\S]*?<\/intent-filter>\n\n/, ""),
  manifest, "nothing else in the manifest changes");
});

test("a manifest with no launcher activity is refused, not guessed at", () => {
  assert.throws(() => addDeepLinkFilter("<manifest><application></application></manifest>",
    { scheme: URL_SCHEME, host: CONNECT_HOST }), /launcher activity/);
  assert.throws(() => addDeepLinkFilter("", { scheme: "bad scheme", host: CONNECT_HOST }), /not a URL scheme/);
});

test("the scheme is the app id, and the one the server sends the browser to", () => {
  const config = JSON.parse(read(ROOT, "capacitor.config.json"));
  assert.equal(URL_SCHEME, config.appId);
  const server = readFileSync(path.join(ROOT, "..", "backend", "config.py"), "utf8");
  assert.match(server, new RegExp(`_DEFAULT_APP_URL_SCHEME = "${URL_SCHEME.replace(/\./g, "\\.")}"`));
});

// --- a store build sells nothing unless it was built to ------------------------

test("a store build offers no purchases, whatever the build machine has set", () => {
  const machine = { PATH: "/bin", VITE_NATIVE_PURCHASES: "1", VITE_ANDROID_EXTERNAL_PURCHASES: "1" };
  for (const platform of ["ios", "android"]) {
    const { env, purchases, dropped } = bundleEnv(machine, { platform, apiBase: "https://api.example", sha: "abc" });
    assert.equal(purchases, false);
    // Set to "", not left out: see the .env test below.
    assert.equal(env.VITE_NATIVE_PURCHASES, "", platform);
    assert.equal(env.VITE_ANDROID_EXTERNAL_PURCHASES, "", platform);
    assert.deepEqual(dropped.sort(), ["VITE_ANDROID_EXTERNAL_PURCHASES", "VITE_NATIVE_PURCHASES"]);
    assert.equal(env.VITE_NATIVE, "1");
    assert.equal(env.VITE_API_BASE, "https://api.example");
    assert.equal(env.VITE_BUILD_SHA, "abc");
    assert.equal(env.PATH, "/bin");
  }
  assert.equal(machine.VITE_NATIVE_PURCHASES, "1", "the caller's environment is not changed");
  for (const value of ["", "0", "true", "yes", "ios"]) {
    const { env, purchases } = bundleEnv({ THRYFT_NATIVE_PURCHASES: value }, { platform: "ios", apiBase: "x", sha: "" });
    assert.equal(purchases, false, value);
    assert.equal(env.VITE_NATIVE_PURCHASES, "", value);
    assert.equal(env.VITE_ANDROID_EXTERNAL_PURCHASES, "", value);
  }
});

// What the build itself sees: Vite reads .env files too (.env.local is
// gitignored, so one can sit unseen on a release machine), and only a key the
// process environment HAS outranks them. Run Vite's own loader with the
// environment `npm run build` is given.
test("a .env file on the build machine cannot switch purchases back on", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "np-env-"));
  writeFileSync(path.join(dir, ".env.local"), "VITE_NATIVE_PURCHASES=1\n");
  writeFileSync(path.join(dir, ".env.production"), "VITE_ANDROID_EXTERNAL_PURCHASES=1\n");
  const seen = (env) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
    "const { loadEnv } = await import('vite');"
    + "console.log(JSON.stringify(loadEnv('production', process.argv[1])));", dir],
  { cwd: ROOT, env }).toString());
  for (const platform of ["ios", "android"]) {
    const off = seen(bundleEnv({ PATH: process.env.PATH }, { platform, apiBase: "x", sha: "" }).env);
    assert.notEqual(off.VITE_NATIVE_PURCHASES, "1", platform);
    assert.notEqual(off.VITE_ANDROID_EXTERNAL_PURCHASES, "1", platform);
    assert.equal(off.VITE_NATIVE, "1", "the loader did read this environment");
  }
  const ios = seen(bundleEnv({ PATH: process.env.PATH, THRYFT_NATIVE_PURCHASES: "1" },
    { platform: "ios", apiBase: "x", sha: "" }).env);
  assert.equal(ios.VITE_NATIVE_PURCHASES, "1");
  assert.notEqual(ios.VITE_ANDROID_EXTERNAL_PURCHASES, "1", "an iOS build never takes Android's flag");
});

test("a build asked for purchases says so in the bundle", () => {
  const ios = bundleEnv({ THRYFT_NATIVE_PURCHASES: "1" }, { platform: "ios", apiBase: "x", sha: "" });
  assert.equal(ios.purchases, true);
  assert.equal(ios.env.VITE_NATIVE_PURCHASES, "1");
  assert.equal(ios.env.VITE_ANDROID_EXTERNAL_PURCHASES, "");
  assert.deepEqual(ios.dropped, []);
  // Android also gets the flag lib/platform.js reads today.
  const android = bundleEnv({ THRYFT_NATIVE_PURCHASES: "1" }, { platform: "android", apiBase: "x", sha: "" });
  assert.equal(android.env.VITE_NATIVE_PURCHASES, "1");
  assert.equal(android.env.VITE_ANDROID_EXTERNAL_PURCHASES, "1");
});
