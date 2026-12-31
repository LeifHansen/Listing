/* The phone harness: the BUILT app, on phone-sized screens, with real edges.
 *
 * Unit tests cannot see a layout. A button can be rendered, enabled, named
 * and still be untappable because the tab bar is drawn over it; a label can
 * be correct and 10px tall. Those are the defects a seller meets first on a
 * phone, so they are checked here against the same bundle the stores get.
 *
 * What makes this different from "resize the browser":
 *
 * - The screen's edges are real. Headless Chromium reports
 *   env(safe-area-inset-*) as 0; here the notch and the home indicator are
 *   set through the DevTools protocol (Emulation.setSafeAreaInsetsOverride),
 *   so the app's own CSS is what gets measured — nothing is padded by hand.
 * - Touch is on (hasTouch + isMobile), so `pointer: coarse` rules and the
 *   48px hit areas apply.
 * - "Can it be tapped" is asked the way a finger asks it: what is the topmost
 *   element at this point? (document.elementFromPoint). That one question
 *   covers a control that is too small, a neighbour whose hit area overlaps
 *   it, and a sticky bar drawn over it.
 *
 * It serves `dist` and answers /api itself: no backend, no network, no real
 * marketplace. Legs live beside this file, one file per area of the app,
 * each exporting `legs` (see scripts/phone.mjs for the runner and the shape).
 */
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DIST = process.env.PHONE_DIST || path.join(HERE, "..", "..", "dist");

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp",
  ".woff2": "font/woff2", ".json": "application/json", ".wasm": "application/wasm",
};

/* Screens the app has to work on. Sizes are CSS pixels; insets are what the
   OS reports for the notch / status bar and the home indicator / gesture bar. */
export const DEVICES = {
  se: { width: 320, height: 568, insets: { top: 20, bottom: 0 } },          // narrowest iPhone still in use
  android: { width: 360, height: 740, insets: { top: 28, bottom: 24 } },    // small Android, edge-to-edge
  mini: { width: 375, height: 812, insets: { top: 50, bottom: 34 } },
  iphone: { width: 390, height: 844, insets: { top: 59, bottom: 34 } },     // iPhone 14/15/16
  max: { width: 430, height: 932, insets: { top: 59, bottom: 34 } },
  landscape: { width: 844, height: 390, insets: { top: 0, bottom: 21, left: 59, right: 59 } },
  tablet: { width: 768, height: 1024, insets: { top: 24, bottom: 20 } },
  desktop: { width: 1280, height: 900, insets: {}, touch: false },
};

export function launch() {
  return chromium.launch(
    process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
}

export function serve() {
  if (!fs.existsSync(path.join(DIST, "index.html"))) {
    throw new Error("No dist/ — run `npm run build` first.");
  }
  const server = http.createServer((req, res) => {
    const asked = decodeURIComponent(req.url.split("?")[0]);
    let file = path.join(DIST, asked);
    if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(DIST, "index.html");
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "text/plain" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
  }));
}

/* ── The pretend server ────────────────────────────────────────────────── */

export const listing = (i, over = {}) => ({
  title: `Vintage item number ${i} with a fairly long eBay style title`,
  brand: "Levi's", condition: "USED_GOOD",
  category_suggestion: "Men's Jeans", category_id: "11483",
  description: "Straight leg, mid wash.", price: 45 + i, currency: "USD", quantity: 1,
  listing_format: "FIXED_PRICE", package_weight_lb: 1, package_weight_oz: 4,
  fulfillment_policy_id: "fp-1",
  item_specifics: [{ name: "Brand", value: "Levi's", confidence: "high" }],
  images: [], image_urls: [], marketplaces: {}, ...over,
});

/** A route table: path prefix → JSON body, or → a function
 *  ({ method, path, body }) => ({ status?, body }) for a route that has to
 *  fail, change or count. The longest matching prefix wins. `extra` adds or
 *  replaces routes. */
export function makeApi({
  user = true, drafts = 1, live = 0, messaging = false, tokens = true,
  unread = 0, notifications = [], msgUnread = 0, extra = {},
} = {}) {
  const records = [];
  for (let i = 1; i <= drafts; i++) {
    records.push({ id: `d${i}`, status: "draft", updated_at: "2026-08-30T10:00:00Z",
                   title: `Draft ${i}`, listing: listing(i), conflicts: [] });
  }
  for (let i = 1; i <= live; i++) {
    records.push({ id: `l${i}`, status: "published", updated_at: "2026-08-29T10:00:00Z",
                   title: `Live ${i}`, ebay_listing_id: `1100${i}`,
                   listing: listing(100 + i, { ebay_listing_id: `1100${i}` }), conflicts: [] });
  }
  const api = {
    "/api/auth/me": user ? { user: { id: 7, email: "seller@example.com" } } : { user: null },
    "/api/health": { anthropic_configured: true, ebay_configured: true,
                     taxonomy_configured: true, google_ai_configured: true },
    "/api/ebay/status": { connected: true, env: "production", username: "seller_name_here",
                          oauth_ready: true, messaging_enabled: messaging },
    "/api/listings": { authed: user, db: { configured: true, connected: true }, listings: records },
    "/api/notifications": { notifications, unread, checked: true },
    "/api/marketplaces": { marketplaces: [{ key: "ebay", connected: true, label: "eBay" }] },
    "/api/tokens": { enabled: tokens, total: 250, packs: [], costs: {} },
    "/api/insights": { recommendations: [] },
    "/api/ebay/policies": { policies: {}, selected: {} },
    "/api/messages": { conversations: [], unread: msgUnread,
                       sources: [{ key: "ebay", available: true, label: "eBay" }] },
  };
  for (const r of records) api[`/api/listings/${r.id}`] = r;
  return { ...api, ...extra };
}

// A 1x1 grey PNG, so photo tiles lay out without a backend.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64");

async function route(page, api, requests) {
  await page.route("**/api/**", async (r) => {
    const req = r.request();
    const p = new URL(req.url()).pathname;
    const key = Object.keys(api).sort((a, b) => b.length - a.length).find((k) => p.startsWith(k));
    requests.push({ method: req.method(), path: p, mocked: !!key });
    let answer = key ? api[key] : { ok: true };
    if (typeof answer === "function") {
      let body = null;
      try { body = req.postDataJSON(); } catch (e) { /* not JSON */ }
      answer = await answer({ method: req.method(), path: p, body });
      if (answer?.abort) return r.abort("failed");
      return r.fulfill({ status: answer?.status ?? 200, contentType: "application/json",
                         body: JSON.stringify(answer?.body ?? {}) });
    }
    return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer) });
  });
  await page.route("**/media/**", (r) => r.fulfill({ status: 200, contentType: "image/png", body: PNG }));
}

/* ── Opening the app ───────────────────────────────────────────────────── */

/** Open the app as one device sees it. Returns { page, context, requests,
 *  errors }; `errors` collects uncaught exceptions and console errors, and
 *  `requests` every /api call with whether a route answered it. */
export async function openApp(browser, base, {
  device = "iphone", api = makeApi(), theme = "light", textScale = 1,
  reducedMotion = false, storage = {}, url = "/",
} = {}) {
  const d = typeof device === "string" ? DEVICES[device] : device;
  if (!d) throw new Error(`Unknown device "${device}"`);
  const touch = d.touch !== false;
  const context = await browser.newContext({
    viewport: { width: d.width, height: d.height },
    hasTouch: touch, isMobile: touch, deviceScaleFactor: 1,
    reducedMotion: reducedMotion ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

  await page.addInitScript(([th, store]) => {
    try {
      localStorage.setItem("thryft-theme", th);
      for (const [k, v] of Object.entries(store)) localStorage.setItem(k, v);
    } catch (e) { /* storage unavailable */ }
  }, [theme, storage]);
  await page.addInitScript(pageHelpers);
  await route(page, api, requests);
  const cdp = await context.newCDPSession(page);
  const { top = 0, bottom = 0, left = 0, right = 0 } = d.insets || {};
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top, bottom, left, right } });

  await page.goto(base + url, { waitUntil: "networkidle" });
  if (textScale !== 1) await setTextScale(page, textScale);
  await page.waitForTimeout(350);
  return { page, context, requests, errors, device: d };
}

/** The phone's text-size setting, as the native bridge applies it
 *  (lib/textScale): --ts on <html>, and data-bigtext from 1.3 up. */
export async function setTextScale(page, scale) {
  await page.evaluate((s) => {
    const root = document.documentElement;
    if (s === 1) root.style.removeProperty("--ts"); else root.style.setProperty("--ts", String(s));
    if (s >= 1.3) root.setAttribute("data-bigtext", ""); else root.removeAttribute("data-bigtext");
    window.dispatchEvent(new Event("resize"));
  }, scale);
  await page.waitForTimeout(250);
}

/** Tap one of the five tabs in the phone's tab bar, by its visible label. */
export async function tab(page, label) {
  await page.evaluate((l) => {
    const b = document.querySelector(`nav[data-shell="tabbar"] button[aria-label="${l}"]`);
    if (!b) throw new Error(`No tab named "${l}"`);
    b.click();
  }, label);
  await page.waitForTimeout(450);
}

/* ── Questions asked inside the page ───────────────────────────────────── */

// Installed in every page as window.__phone. Plain functions only: this is
// serialised into the page.
function pageHelpers() {
  const CONTROLS = [
    "button", "a[href]", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]", "[role=menuitemradio]",
    "[role=menuitemcheckbox]", "[role=checkbox]", "[role=radio]", "[role=switch]",
    "[role=option]", "[role=slider]",
  ].join(",");

  const shown = (el) => {
    if (!el.isConnected) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    // sr-only content is a clipped 1px box: present for a screen reader, not on screen.
    return r.width > 1.5 && r.height > 1.5;
  };
  const onScreen = (r) => r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  const off = (el) => el.disabled || el.getAttribute("aria-disabled") === "true" || el.closest("[inert]");

  const nameOf = (el) => {
    const byId = (ids) => ids.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
    let n = el.getAttribute("aria-label") || "";
    if (!n && el.getAttribute("aria-labelledby")) n = byId(el.getAttribute("aria-labelledby"));
    if (!n && el.labels?.length) n = [...el.labels].map((l) => l.textContent).join(" ");
    if (!n) n = el.textContent || "";
    if (!n.trim()) n = [...el.querySelectorAll("img[alt], svg[aria-label]")].map((i) => i.getAttribute("alt") || i.getAttribute("aria-label")).join(" ");
    if (!n.trim()) n = el.getAttribute("title") || el.getAttribute("placeholder") || "";
    if (!n.trim() && el.tagName === "INPUT" && ["submit", "button", "reset"].includes(el.type)) n = el.value;
    return n.replace(/\s+/g, " ").trim();
  };

  const describe = (el) => {
    if (!el) return "nothing";
    const n = nameOf(el).slice(0, 40);
    const cls = typeof el.className === "string" ? el.className.split(/\s+/).slice(0, 3).join(".") : "";
    return `<${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${cls ? "." + cls : ""}>${n ? ` "${n}"` : ""}`;
  };

  // Does a tap at this point reach `el`? A label that belongs to the control
  // counts: tapping it operates the control.
  const reaches = (el, x, y) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit) return { ok: false, hit: null };
    if (el === hit || el.contains(hit)) return { ok: true, hit };
    const label = hit.closest("label");
    if (label && (label.control === el || label.contains(el))) return { ok: true, hit };
    if (hit.contains(el) && hit.matches(CONTROLS)) return { ok: true, hit };   // a control inside a tappable row
    return { ok: false, hit };
  };

  // Is this control pinned to the screen (fixed or sticky), or does it scroll
  // with the page?
  const pinned = (el) => {
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const pos = getComputedStyle(n).position;
      if (pos === "fixed" || pos === "sticky") return true;
    }
    return false;
  };

  // Content scrolls under the app bar and the tab bar by design: a control
  // that happens to be half under one of them is a scroll away from being
  // tappable, and is not a defect. It IS one when the control is pinned (it
  // will never move out from under the bar), or when the page cannot scroll
  // any further in the direction that would uncover it.
  const scrollsClear = (el, hit) => {
    const chrome = hit?.closest?.("[data-shell]");
    if (!chrome || chrome.contains(el) || pinned(el)) return false;
    const doc = document.documentElement;
    const bottomBar = chrome.getBoundingClientRect().top > innerHeight / 2;
    if (bottomBar) return scrollY + innerHeight < doc.scrollHeight - 1;
    return scrollY > 0;
  };

  // A point of `el` that one of its scrolling ancestors has scrolled out of
  // its own box: not on screen, however it sits against the window. A dialog
  // scrolls its body under a header that stays put, so the controls scrolled
  // up past the header are hidden by the body's edge -- and the point the
  // checks probe lands on the header, which read as the header covering them.
  const clippedAt = (el, x, y) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const scrolls = (/auto|scroll/.test(cs.overflowY) && a.scrollHeight > a.clientHeight + 1)
        || (/auto|scroll/.test(cs.overflowX) && a.scrollWidth > a.clientWidth + 1);
      if (!scrolls) continue;
      const r = a.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) return true;
    }
    return false;
  };

  const controls = (scope) => {
    const root = typeof scope === "string" ? document.querySelector(scope) : document;
    if (!root) return [];
    return [...root.querySelectorAll(CONTROLS)].filter((el) => shown(el) && !off(el));
  };

  window.__phone = {
    /** The page is wider than the screen (it scrolls sideways). */
    overflow() {
      const doc = document.documentElement;
      if (doc.scrollWidth <= innerWidth) return null;
      // Name the elements that stick out, widest first, to make it findable.
      const out = [...document.querySelectorAll("body *")]
        .filter((el) => shown(el) && el.getBoundingClientRect().right > innerWidth + 0.5)
        .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)
        .slice(0, 5).map((el) => `${describe(el)} ends at ${Math.round(el.getBoundingClientRect().right)}`);
      return { scrollWidth: doc.scrollWidth, innerWidth, culprits: out };
    },

    /** Controls on screen whose tappable area is under `min` px in either
     *  direction, or is taken by something else. Each control is probed at
     *  its centre and half of `min` away from it in four directions. */
    tapTargets({ scope = null, min = 48, ignore = null } = {}) {
      const half = min / 2 - 1;
      const problems = [];
      for (const el of controls(scope)) {
        if (ignore && el.closest(ignore)) continue;
        const r = el.getBoundingClientRect();
        if (!onScreen(r)) continue;
        // A link inside a sentence is exempt (WCAG 2.5.8, "inline").
        if (el.tagName === "A" && getComputedStyle(el).display.startsWith("inline") && el.parentElement
            && el.parentElement.textContent.trim().length > el.textContent.trim().length + 8) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < 0 || cx > innerWidth || cy < 0 || cy > innerHeight) continue;
        if (clippedAt(el, cx, cy)) continue;
        const centre = reaches(el, cx, cy);
        if (!centre.ok && scrollsClear(el, centre.hit)) continue;
        if (!centre.ok) {
          problems.push({ control: describe(el), size: `${Math.round(r.width)}x${Math.round(r.height)}`,
                          problem: `covered by ${describe(centre.hit)}` });
          continue;
        }
        const missed = [];
        for (const [dx, dy, side] of [[-half, 0, "left"], [half, 0, "right"], [0, -half, "above"], [0, half, "below"]]) {
          const x = cx + dx;
          const y = cy + dy;
          if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) continue;   // the screen's edge is not a neighbour
          if (clippedAt(el, x, y)) continue;   // nor is the edge of what scrolls it
          const at = reaches(el, x, y);
          if (!at.ok && !scrollsClear(el, at.hit)) missed.push(`${side}: ${describe(at.hit)}`);
        }
        if (missed.length) {
          problems.push({ control: describe(el), size: `${Math.round(r.width)}x${Math.round(r.height)}`,
                          problem: `tap area under ${min}px — ${missed.join("; ")}` });
        }
      }
      return problems;
    },

    /** Controls on screen with nothing for a screen reader to call them. */
    unnamed({ scope = null } = {}) {
      return controls(scope).filter((el) => onScreen(el.getBoundingClientRect()) && !nameOf(el))
        .map((el) => describe(el));
    },

    /** Text drawn smaller than `min` px, and form controls under 16px (iOS
     *  zooms the page when one of those is focused). */
    smallText({ scope = null, min = 12, ignore = null } = {}) {
      const root = typeof scope === "string" ? document.querySelector(scope) : document.body;
      if (!root) return [];
      const seen = new Map();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent.trim();
        const el = node.parentElement;
        if (!text || !el || !shown(el) || (ignore && el.closest(ignore))) continue;
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (px < min - 0.01 && !seen.has(el)) seen.set(el, `${px}px "${text.slice(0, 40)}" in ${describe(el)}`);
      }
      for (const el of root.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]), select, textarea")) {
        if (!shown(el) || (ignore && el.closest(ignore))) continue;
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (px < 15.99) seen.set(el, `${px}px form control ${describe(el)} (under 16px: iOS zooms on focus)`);
      }
      return [...seen.values()];
    },

    /** Is this element's own box fully on screen and reachable by a tap at its centre? */
    reachable(selector) {
      const el = document.querySelector(selector);
      if (!el || !shown(el)) return { ok: false, why: "not on the page" };
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
        return { ok: false, why: `outside the screen (${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)})` };
      }
      const at = reaches(el, r.left + r.width / 2, r.top + r.height / 2);
      return at.ok ? { ok: true } : { ok: false, why: `covered by ${describe(at.hit)}` };
    },

    rect(selector) {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const round = (n) => Math.round(n * 10) / 10;
      return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height),
               bottom: round(r.bottom), right: round(r.right), shown: shown(el) };
    },

    /** Headings a sighted seller can see, and all headings. One <h1> per screen. */
    headings() {
      return [...document.querySelectorAll("h1")].filter((h) => !h.closest("[inert]"))
        .map((h) => ({ text: h.textContent.trim().slice(0, 60), visible: shown(h) }));
    },

    vars(...names) {
      const cs = getComputedStyle(document.documentElement);
      return Object.fromEntries(names.map((n) => [n, cs.getPropertyValue(n).trim()]));
    },
  };
}

/* ── axe ───────────────────────────────────────────────────────────────── */

const AXE = createRequire(import.meta.url).resolve("axe-core/axe.min.js");

/** Run axe-core (WCAG 2.2 A and AA by default) and return the violations as
 *  short strings. `include` narrows it to part of the page; `disable` turns
 *  rules off — say why in the leg when you do. */
export async function axe(page, { include = null, tags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"], disable = [] } = {}) {
  if (!(await page.evaluate(() => !!window.axe))) await page.addScriptTag({ path: AXE });
  const results = await page.evaluate(async ([inc, tg, off]) => {
    const context = inc ? { include: [].concat(inc).map((s) => [s]) } : document;
    const rules = Object.fromEntries(off.map((id) => [id, { enabled: false }]));
    const r = await window.axe.run(context, { runOnly: { type: "tag", values: tg }, rules });
    return r.violations.map((v) => ({
      id: v.id, impact: v.impact, help: v.help,
      nodes: v.nodes.slice(0, 4).map((n) => `${n.target.join(" ")} — ${(n.failureSummary || "").split("\n").slice(1, 2).join(" ").trim()}`),
      count: v.nodes.length,
    }));
  }, [include, tags, disable]);
  return results.map((v) => `${v.id} (${v.impact}, ${v.count}×): ${v.help}\n      ${v.nodes.join("\n      ")}`);
}
