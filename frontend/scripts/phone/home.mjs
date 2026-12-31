/* Home on a phone: one next action first, what needs the seller under it,
 * the store's numbers, and the analytics folded away -- checked the way a
 * thumb meets it, in four states of a seller's store, at four phone widths,
 * at 200% text and in the dark. The rules being held are in
 * views/Dashboard.jsx and views/dashboard/. */

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

// A store with something of everything in it: drafts eBay would refuse,
// twelve live listings (two with a buyer waiting), three dated sales,
// unread buyer messages and a suggestions list.
function busy(t) {
  const api = t.makeApi({
    drafts: 3, live: 12, unread: 2, messaging: true, msgUnread: 3,
    extra: {
      "/api/ebay/listing-metrics": {
        metrics: {
          l1: { views: 120, impressions: 900, watchers: 4, offers: 2 },
          l2: { views: 60, impressions: 300, watchers: 2, bids: 3, high_bid: 61 },
          l3: { views: 12, impressions: 80, watchers: 1 },
        },
        traffic_ok: true,
      },
      "/api/ebay/duplicates": { groups: [] },
      "/api/insights": {
        recommendations: ["l4", "l5", "l6"].map((id) => ({
          listing_id: id, listing_title: `Live ${id}`, type: "specifics",
          label: "Fill in details", reason: "Some fields buyers filter by are still blank.",
          action: "open", priority: 45, rate: null,
        })),
        group_totals: { specifics: 3 },
      },
    },
  });
  const sold = [2, 5, 9].map((n, i) => ({
    id: `s${i + 1}`, status: "sold", updated_at: daysAgo(n), title: `Sold ${i + 1}`,
    listing: t.listing(300 + i, { sold_price: 40 + i, sold_at: daysAgo(n) }), conflicts: [],
  }));
  api["/api/listings"] = { ...api["/api/listings"],
                           listings: [...api["/api/listings"].listings, ...sold] };
  return api;
}

// A seller who has just signed up: nothing listed and eBay not connected yet.
const NOT_CONNECTED = {
  "/api/ebay/status": { connected: false, env: "production", oauth_ready: true, messaging_enabled: false },
  "/api/marketplaces": { marketplaces: [{ key: "ebay", connected: false, label: "eBay" }] },
};

const STATES = {
  "a new account": {
    api: (t) => t.makeApi({ drafts: 0, extra: NOT_CONNECTED }),
    next: "List your first item",
  },
  "a visitor who has not signed in": {
    api: (t) => t.makeApi({ user: false, drafts: 0 }),
    next: "List your first item",
  },
  "drafts needing a detail": { api: (t) => t.makeApi({ drafts: 6, live: 2 }), next: "6 drafts need a detail" },
  "a busy account": { api: busy, next: "3 drafts need a detail" },
  "a server outage": {
    api: (t) => t.makeApi({ extra: {
      "/api/auth/me": () => ({ abort: true }),
      "/api/listings": () => ({ abort: true }),
    } }),
    next: "Try again",
    errors: true,
  },
};

const PHONES = ["se", "android", "iphone", "max"];

/** Scroll the page top to bottom, a screen at a time, asking `check` at each stop. */
async function sweep(t, page, check) {
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const step = Math.max(200, Math.round(t.screen.height * 0.6));
  for (let y = 0; y < height; y += step) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(80);
    await check(y);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(80);
}

/** The next action's button, by what it says. */
const nextButton = (page, label) => page.locator("main button", { hasText: label }).first();

/** Boxes inside each stat tile that overlap one another. */
function tileOverlaps() {
  const out = [];
  const tiles = [...document.querySelectorAll("main .font-display.text-28")]
    .map((v) => v.closest(".rounded-card"));
  for (const tile of tiles) {
    if (!tile) continue;
    const parts = [...tile.querySelectorAll("span, p, select, label > span")]
      .filter((el) => el.children.length === 0 || el.tagName === "SELECT")
      .filter((el) => (el.textContent || "").trim() || el.tagName === "SELECT")
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 1 && r.height > 1);
    for (let i = 0; i < parts.length; i++) {
      for (let j = i + 1; j < parts.length; j++) {
        const a = parts[i].r;
        const b = parts[j].r;
        if (parts[i].el.contains(parts[j].el) || parts[j].el.contains(parts[i].el)) continue;
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 1 && y > 1) {
          out.push(`"${parts[i].el.textContent.trim().slice(0, 20)}" overlaps "${parts[j].el.textContent.trim().slice(0, 20)}"`);
        }
      }
    }
  }
  return out;
}

/** "Needs you" row titles running past two lines (a draft's title is long). */
function longRowTitles() {
  const heading = [...document.querySelectorAll("main h2")]
    .find((h) => h.textContent.trim() === "Needs you");
  if (!heading) return [];
  const out = [];
  for (const button of heading.closest("section").querySelectorAll("button")) {
    const title = button.querySelector("span.flex-1 > span:first-child");
    if (!title) continue;
    const lines = Math.round(title.getBoundingClientRect().height
      / parseFloat(getComputedStyle(title).lineHeight));
    if (lines > 2) out.push(`"${title.textContent.slice(0, 30)}" takes ${lines} lines`);
  }
  return out;
}

/** Words squeezed into a column so narrow that they stack one or two to a
 *  line, and names cut off to almost nothing by what sits beside them. */
function squeezedText() {
  const out = [];
  for (const el of document.querySelectorAll("main p, main span")) {
    if (el.children.length) continue;
    const text = (el.textContent || "").trim();
    const r = el.getBoundingClientRect();
    if (!text || !r.width || !r.height) continue;
    const cs = getComputedStyle(el);
    const words = text.split(/\s+/).length;
    const lines = Math.round(r.height / (parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.4));
    if (words >= 4 && lines >= 3 && lines >= words - 1) {
      out.push(`"${text.slice(0, 30)}": ${words} words on ${lines} lines`);
    }
    if (cs.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1 && el.clientWidth < 64) {
      out.push(`"${text.slice(0, 30)}" is cut to ${Math.round(el.clientWidth)}px`);
    }
  }
  return out;
}

/** Anything drawn past the edge of the card it is in. */
function outOfCards() {
  const out = [];
  for (const card of document.querySelectorAll("main .rounded-card")) {
    const c = card.getBoundingClientRect();
    for (const el of card.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue; // sr-only text
      if (r.right > c.right + 1 || r.left < c.left - 1) {
        out.push(`"${(el.textContent || el.tagName).trim().slice(0, 24)}" runs ${
          Math.round(Math.max(r.right - c.right, c.left - r.left))}px out of its card`);
      }
    }
  }
  return [...new Set(out)];
}

/** The page is wider than the phone's screen, so it scrolls sideways.
 *  Measured against screen.width: a phone browser widens its layout
 *  viewport to take in a page that sticks out, so innerWidth grows with
 *  the page and a check against it (the harness's overflow()) sees
 *  nothing wrong. A 400px row added to Home on a 320px phone made
 *  innerWidth 416 and overflow() say nothing; this names the row. */
function widerThanScreen() {
  const edge = screen.width;
  const doc = document.documentElement;
  if (innerWidth <= edge && doc.scrollWidth <= edge) return null;
  const out = [...document.querySelectorAll("body *")]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.right > edge + 0.5;
    })
    .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)
    .slice(0, 4)
    .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent || "").trim().slice(0, 30)}" ends at ${
      Math.round(el.getBoundingClientRect().right)}`);
  return { screen: edge, innerWidth, scrollWidth: doc.scrollWidth, culprits: out };
}

/** Small controls (56px tall or less) whose label is under 16px. */
function smallChipText() {
  return [...document.querySelectorAll("main button, main a[href], main select")]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.height <= 56;
    })
    .map((el) => ({
      name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30),
      font: parseFloat(getComputedStyle(el).fontSize),
    }))
    .filter((c) => c.font < 16)
    .map((c) => `"${c.name}" is ${c.font}px`);
}

/** Open Insights, Suggestions and every suggestion group, then check the
 *  whole page the way the first leg checks the folded one. */
async function everythingOpen(t, textScale) {
  const { page } = await t.open({ api: busy(t), textScale });
  const at = textScale === 1 ? "" : ` at ${textScale * 100}%`;
  for (const title of ["Insights", "Suggestions"]) {
    await page.locator("main h2 > button", { hasText: title }).click();
    await page.waitForTimeout(250);
  }
  // And every suggestion group, so its rows' buttons are on the page.
  const region = await page.locator("main h2 > button", { hasText: "Suggestions" })
    .getAttribute("aria-controls");
  const closed = page.locator(`[id="${region}"] button[aria-expanded="false"]`);
  for (let i = 0; i < 8 && await closed.count(); i++) {
    await closed.first().click();
    await page.waitForTimeout(200);
  }
  t.expect(await page.locator("main button", { hasText: "Enrich all" }).count() === 1,
    "the suggestions' group button is not on the page");
  t.expect(await page.locator("main button", { hasText: "Fill in details" }).count() === 3,
    "the suggestion rows' buttons are not on the page");
  t.expect(await page.locator("main button", { hasText: "Top:" }).count() === 1,
    "the traffic strip's top listing is not on the page");
  const over = await page.evaluate(() => window.__phone.overflow());
  t.expect(!over, `Home with the folds open is wider than the screen${at}: ${JSON.stringify(over)}`);
  const wide = await page.evaluate(widerThanScreen);
  t.expect(!wide, `Home with the folds open is wider than the phone${at}: ${JSON.stringify(wide)}`);
  await sweep(t, page, async (y) => {
    t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })),
      `controls too small or covered with the folds open${at}, scroll ${y}`);
  });
  t.none(await page.evaluate(smallChipText), `chips with a label under 16px${at}`);
  t.none(await page.evaluate(squeezedText), `text squeezed out of shape${at}`);
  t.none(await page.evaluate(outOfCards), `text or controls out past a card's edge${at}`);
  t.none(await page.evaluate(tileOverlaps), `boxes overlapping inside a stat tile${at}`);
  await t.shot(page, `everything-open${textScale === 1 ? "" : "-200"}`);
}

export const legs = [
  {
    name: "Home fits the screen and every control on it is finger-sized, top to bottom",
    devices: PHONES,
    allowErrors: true,
    async run(t) {
      for (const [state, { api, errors }] of Object.entries(STATES)) {
        const app = await t.open({ api: api(t) });
        const { page } = app;
        const over = await page.evaluate(() => window.__phone.overflow());
        t.expect(!over, `${state}: Home is wider than the screen: ${JSON.stringify(over)}`);
        const wide = await page.evaluate(widerThanScreen);
        t.expect(!wide, `${state}: Home is wider than the phone: ${JSON.stringify(wide)}`);
        await sweep(t, page, async (y) => {
          t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })),
            `${state}: controls too small or covered at scroll ${y}`);
        });
        t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main", min: 13 })),
          `${state}: text under 13px, or a form control under 16px`);
        t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })),
          `${state}: controls with no name`);
        t.none(await page.evaluate(longRowTitles), `${state}: "Needs you" titles past two lines`);
        t.none(await page.evaluate(smallChipText), `${state}: chips with a label under 16px`);
        t.none(await page.evaluate(outOfCards), `${state}: text or controls out past a card's edge`);
        const h1 = await page.evaluate(() => window.__phone.headings());
        t.expect(h1.length === 1, `${state}: ${h1.length} <h1> on Home`);
        if (!errors) t.expect(!app.errors.length, `${state}: the page logged errors: ${app.errors.slice(0, 3)}`);
        await t.shot(page, state);
      }
    },
  },
  {
    name: "the one next action is the first thing under the greeting, on the first screen",
    devices: PHONES,
    allowErrors: true,
    async run(t) {
      for (const [state, { api, next }] of Object.entries(STATES)) {
        const { page } = await t.open({ api: api(t) });
        const button = nextButton(page, next);
        t.expect(await button.count() === 1, `${state}: no "${next}" button`);
        if (!(await button.count())) continue;
        const box = await button.boundingBox();
        const bar = await page.evaluate(() => window.__phone.rect('nav[data-shell="tabbar"]'));
        t.expect(box.y >= 0 && box.y + box.height <= (bar?.y ?? t.screen.height),
          `${state}: "${next}" is not on the first screen (y ${Math.round(box.y)}, bar at ${bar?.y})`);
        t.expect(box.height >= 48, `${state}: "${next}" is ${Math.round(box.height)}px tall`);
        // Nothing else on Home offers to start a listing beside it.
        const starters = await page.locator("main button", {
          hasText: /^(List your first item|List an item|Create a listing|Create Listing|Take Photos|Upload Images|Shop Mode)$/,
        }).count();
        t.expect(starters <= 1, `${state}: ${starters} buttons on Home start a listing`);
      }
    },
  },
  {
    name: "the sold range is a 48px select with 16px text that overlaps nothing in its tile",
    devices: [...PHONES, "desktop"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      const select = page.locator("select[aria-label='Time range for the sold total']");
      t.expect(await select.count() === 1, "no sold range select on Home");
      if (!(await select.count())) return;
      await select.scrollIntoViewIfNeeded();
      const size = await select.evaluate((el) => ({
        h: el.getBoundingClientRect().height,
        font: parseFloat(getComputedStyle(el).fontSize),
      }));
      if (t.device !== "desktop") {
        t.expect(size.h >= 47.5, `the range select is ${size.h}px tall`);
        t.expect(size.font >= 16, `the range select's text is ${size.font}px`);
      }
      t.none(await page.evaluate(tileOverlaps), "boxes overlapping inside a stat tile");
      await t.shot(page, "sold-tile");
    },
  },
  {
    name: "the analytics and the suggestions start folded, and stay open once opened",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      const folds = await page.evaluate(() => [...document.querySelectorAll("main h2 > button[aria-expanded]")]
        .map((b) => ({ name: b.textContent.trim().slice(0, 30), open: b.getAttribute("aria-expanded") })));
      t.expect(folds.length === 2 && folds.every((f) => f.open === "false"),
        `folded sections are ${JSON.stringify(folds)}`);
      t.expect(!(await page.locator("main", { hasText: "Traffic · 90 days" }).count()),
        "the traffic strip is drawn while Insights is folded");
      const suggestions = page.locator("main h2 > button", { hasText: "Suggestions" });
      await suggestions.click();
      await page.waitForTimeout(250);
      t.expect(await suggestions.getAttribute("aria-expanded") === "true", "Suggestions did not open");
      t.none(await t.axe(page, { include: ["main"] }), "axe, Home with Suggestions open");
      await t.shot(page, "suggestions-open");
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForTimeout(400);
      t.expect(await page.locator("main h2 > button", { hasText: "Suggestions" })
        .getAttribute("aria-expanded") === "true", "Suggestions did not stay open after a reload");
      t.expect(await page.locator("main h2 > button", { hasText: "Insights" })
        .getAttribute("aria-expanded") === "false", "Insights opened by itself");
    },
  },
  {
    name: "with every fold open, at 100% and 200% text, nothing is squeezed and every chip is 48px with a 16px label",
    devices: ["se", "iphone"],
    async run(t) {
      for (const textScale of [1, 2]) await everythingOpen(t, textScale);
    },
  },
  {
    name: "axe finds nothing on Home in any state, light or dark",
    devices: ["iphone"],
    themes: ["light", "dark"],
    allowErrors: true,
    async run(t) {
      for (const [state, { api }] of Object.entries(STATES)) {
        const { page } = await t.open({ api: api(t) });
        t.none(await t.axe(page, { include: ["main"] }), `axe, ${state}`);
        await t.shot(page, state);
      }
    },
  },
  {
    name: "at 200% text Home still fits, and nothing on it is cut off",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    allowErrors: true,
    async run(t) {
      for (const [state, { api, next }] of Object.entries(STATES)) {
        const { page } = await t.open({ api: api(t), textScale: 2 });
        const over = await page.evaluate(() => window.__phone.overflow());
        t.expect(!over, `${state}: Home is wider than the screen at 200%: ${JSON.stringify(over)}`);
        const wide = await page.evaluate(widerThanScreen);
        t.expect(!wide, `${state}: Home is wider than the phone at 200%: ${JSON.stringify(wide)}`);
        const clipped = await nextButton(page, next).evaluate((b) => {
          const label = b.querySelector("span") || b;
          return label.scrollWidth > label.clientWidth + 1;
        }).catch(() => true);
        t.expect(!clipped, `${state}: "${next}" is cut off at 200%`);
        await sweep(t, page, async (y) => {
          t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })),
            `${state}: controls too small or covered at 200%, scroll ${y}`);
        });
        t.none(await page.evaluate(tileOverlaps), `${state}: boxes overlapping inside a stat tile at 200%`);
        t.none(await page.evaluate(longRowTitles), `${state}: "Needs you" titles past two lines at 200%`);
        t.none(await page.evaluate(outOfCards), `${state}: text or controls out past a card's edge at 200%`);
        const spill = await page.evaluate(() => [...document.querySelectorAll("main .font-display.text-28")]
          .filter((v) => v.scrollWidth > v.clientWidth + 1).map((v) => v.textContent));
        t.none(spill, `${state}: totals running out of their tile at 200%`);
        await t.shot(page, `${state}-200`);
      }
    },
  },
  {
    name: "a server outage says so, with a retry, instead of zeros or a sign-in prompt",
    devices: ["se", "iphone", "desktop"],
    themes: ["light", "dark"],
    allowErrors: true,
    async run(t) {
      const { page } = await t.open({ api: STATES["a server outage"].api(t) });
      const main = (await page.locator("main").textContent()) || "";
      t.expect(main.includes("Can’t reach Thryft Shop right now"), "Home does not say the server is unreachable");
      for (const claim of ["No listings yet", "Log in", "List your first item", "everything currently live"]) {
        t.expect(!main.includes(claim), `Home claims "${claim}" during an outage`);
      }
      const retry = page.locator("main button", { hasText: "Try again" }).first();
      t.expect(await retry.isVisible(), "no Try again button");
      await t.shot(page, "outage");
    },
  },
  {
    name: "the desktop keeps its layout: four tiles in a row, everything open",
    devices: ["desktop"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      const over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `the desktop Home is wider than the window: ${JSON.stringify(over)}`);
      const tops = await page.evaluate(() => [...document.querySelectorAll("main .font-display.text-28")]
        .map((v) => Math.round(v.closest(".rounded-card").getBoundingClientRect().top)));
      t.expect(tops.length === 4 && new Set(tops).size === 1, `the stat tiles are not one row: ${tops}`);
      // The sold tile is the tallest (its range picker is under the number);
      // the others start at the top like it does, not centred in the row.
      const icons = await page.evaluate(() => [...document.querySelectorAll("main .font-display.text-28")]
        .map((v) => Math.round(v.closest(".rounded-card").querySelector("span.size-10")
          .getBoundingClientRect().top)));
      t.expect(new Set(icons).size === 1, `the stat tiles' icons are at different heights: ${icons}`);
      t.expect(!(await page.locator("main h2 > button[aria-expanded]").count()),
        "the desktop Home folds sections away");
      for (const heading of ["Suggested actions", "Recent listings", "Needs you", "Recent sales"]) {
        t.expect(await page.locator("main h2", { hasText: heading }).count() === 1, `no "${heading}" on the desktop`);
      }
      t.none(await t.axe(page, { include: ["main"] }), "axe, desktop Home");
      await t.shot(page, "desktop");
    },
  },
];
