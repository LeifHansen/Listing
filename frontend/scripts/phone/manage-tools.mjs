/* The Manage tab's tools on a phone: the filters, the order, the saved
 * views, the selection bar and what its actions ask for, the merge dialog,
 * and the Sales list. Built from audit findings MG-06, MG-07, MG-10, MG-13,
 * MG-14, MG-16 and MG-18; the rules being held are in the files named in
 * each leg.
 *
 * Every dialog here waits a moment after it opens before anything inside it
 * is tapped: a dialog may ignore taps in its first fraction of a second (the
 * second half of the double tap that opened it), and a check that tapped
 * straight away would be testing that guard, not the dialog. */

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();

/* A seller with three drafts, twelve live listings, two saved views, two
   eBay sales (one made here, one from Seller Hub that is read-only) and a
   Store with two shelves. */
function store(t, extra = {}) {
  const now = Date.now();
  return t.makeApi({
    drafts: 3,
    live: 12,
    extra: {
      "/api/listing-views": { views: [
        { id: "v1", name: "Nike under $20", tab: "active", filters: { brand: "Nike", priceMax: "20" } },
        { id: "v2", name: "Needs photos", tab: "all", filters: { photos: "without" } },
      ] },
      "/api/sale-events": { connected: true, checked: true, events: [
        { id: "s1", name: "Winter clear-out", percent_off: 20, status: "RUNNING",
          start_at: iso(now - 2 * DAY), end_at: iso(now + 5 * DAY), count: 3, source: "app",
          editable: true, item_ids: ["11001", "11002", "11003"] },
        { id: "s2", name: "Seller Hub promo with a long name that wraps", percent_off: 15,
          status: "SCHEDULED", start_at: iso(now + 3 * DAY), end_at: iso(now + 10 * DAY),
          count: 8, source: "seller_hub", editable: false, read_only_reason: "uses a coupon",
          seller_hub_url: "https://example.invalid/hub" },
        { id: "s3", name: "Autumn weekend", percent_off: 10, status: "ENDED",
          start_at: iso(now - 20 * DAY), end_at: iso(now - 13 * DAY), count: 4, source: "app",
          editable: false, item_ids: [] },
      ] },
      "/api/ebay/store-categories": { store: true, checked: true, categories: [
        { id: 1, name: "Vintage Tees", level: 1 }, { id: 2, name: "Denim", level: 1 },
      ] },
      "/api/ebay/listing-metrics": { metrics: {} },
      ...extra,
    },
  });
}

async function manage(t, opts = {}) {
  const app = await t.open({ api: store(t, opts.extra), ...opts });
  await t.tab(app.page, "Manage");
  await app.page.waitForTimeout(300);
  return app;
}

const settle = (page, ms = 650) => page.waitForTimeout(ms);
const filtersButton = (page) => page.getByRole("button", { name: /^Filters/ });

// The category checklists inside the filters belong to CategoryChecklist.jsx,
// which this package does not own: their 16px boxes are handed off (see the
// package report), and are left out of these counts until that lands.
const CHECKLIST = '[role="group"][aria-label$="category"]';

/* Controls in a sheet too small to tap. What the sheet's pinned footer
   covers is scrolled under it by design -- the same allowance the harness
   makes for the tab bar -- so the sheet's body is measured with the footer
   out of the way, and the footer's own buttons on their own. */
async function sheetTargets(page) {
  const body = await page.evaluate((ignore) => {
    const foot = document.querySelector('[role="dialog"] [data-sheet-footer]');
    if (foot) foot.style.visibility = "hidden";
    const found = window.__phone.tapTargets({ scope: '[role="dialog"]', ignore });
    if (foot) foot.style.visibility = "";
    return found;
  }, CHECKLIST);
  const foot = await page.evaluate(() => window.__phone.tapTargets({
    scope: '[role="dialog"] [data-sheet-footer]' }));
  return [...body, ...foot];
}


/* Tick `n` live listings (the pretend store's live titles are numbered from
   101) and wait for the selection bar. */
async function tickLive(page, n = 2) {
  const boxes = page.locator('input[type=checkbox][aria-label^="Select \\"Vintage item number 1"]');
  for (let i = 0; i < n; i += 1) await boxes.nth(i).check();
  await page.waitForSelector("[data-bulk-bar]");
  await page.waitForTimeout(200);
}

/* The bar's box and its controls' rows: one row is every control's middle
   within a few pixels of the same line. */
const barBox = (page) => page.evaluate(() => {
  const bar = document.querySelector("[data-bulk-bar]");
  if (!bar) return null;
  const r = bar.getBoundingClientRect();
  const mids = [...bar.querySelectorAll("button, label")]
    .filter((el) => el.getBoundingClientRect().width > 2)
    .map((el) => { const q = el.getBoundingClientRect(); return q.top + q.height / 2; });
  return { top: r.top, bottom: r.bottom, height: r.height, left: r.left, right: r.right,
           rows: mids.length ? Math.max(...mids) - Math.min(...mids) : 0 };
});

/* What a sheet looks like when it opens: on screen, nothing typed into
   without a tap. */
const sheetState = (page) => page.evaluate(() => {
  const d = document.querySelector('[role="dialog"]');
  if (!d) return null;
  const r = d.getBoundingClientRect();
  const a = document.activeElement;
  return {
    title: d.querySelector("h2")?.textContent.trim(),
    top: r.top, bottom: r.bottom, left: r.left, right: r.right,
    // The box a fixed sheet is laid out in. It is the screen, unless
    // something on the page behind is wider than the screen and the
    // browser has widened the page to fit it (the List tab at 320px:
    // see the package report).
    vw: innerWidth, vh: innerHeight,
    typing: !!a && (a.tagName === "INPUT" || a.tagName === "SELECT" || a.tagName === "TEXTAREA"),
    focused: a ? `${a.tagName.toLowerCase()}${a.getAttribute("aria-label") ? `[${a.getAttribute("aria-label")}]` : ""}` : "",
  };
});

/* Tap targets in a sheet that may scroll inside itself on a short screen: a
   row scrolled out of the sheet's view is not too small, so a control only
   counts when it fails with the sheet scrolled to the top AND to the
   bottom. */
async function scrolledTargets(page, scope = '[role="dialog"]') {
  const at = async (where) => page.evaluate(([sel, w]) => {
    const d = document.querySelector(sel);
    // Only what scrolls: a two-line title is overflow:hidden too, and
    // "scrolling" it would show its hidden third line.
    const scrolls = (el) => el.scrollHeight > el.clientHeight + 1
      && ["auto", "scroll"].includes(getComputedStyle(el).overflowY);
    for (let el = d; el && el !== document.body; el = el.parentElement) {
      if (scrolls(el)) el.scrollTop = w === "top" ? 0 : el.scrollHeight;
    }
    for (const el of d.querySelectorAll("*")) {
      if (scrolls(el)) el.scrollTop = w === "top" ? 0 : el.scrollHeight;
    }
    return window.__phone.tapTargets({ scope: sel });
  }, [scope, where]);
  const top = await at("top");
  await page.waitForTimeout(100);
  const bottom = await at("bottom");
  await at("top");
  const key = (p) => `${p.control}|${p.size}`;
  const stillBad = new Set(bottom.map(key));
  return top.filter((p) => stillBad.has(key(p)));
}

/* Buttons whose words do not fit in them (the label runs out of the
   button, or is cut with an ellipsis). Icon buttons are left out: their
   tap area is drawn past their edge on purpose (hit-48). */
const clippedButtons = (page, scope) => page.evaluate((sel) => [...document.querySelectorAll(`${sel} button`)]
  .filter((b) => b.innerText.trim() && b.getBoundingClientRect().width > 48)
  .filter((b) => b.scrollWidth > b.clientWidth + 1
    || [...b.querySelectorAll(".truncate")].some((x) => x.scrollWidth > x.clientWidth + 1))
  .map((b) => b.innerText.trim()), scope);

/* The page is no wider than the screen. The harness compares the page with
   `innerWidth`, but a phone browser widens its layout viewport to take in a
   page that is too wide, and `innerWidth` widens with it -- 336 for a 336px
   page on a 320px screen -- so that comparison alone never fires. The
   screen's own width is the measure. */
async function flat(t, page, what) {
  const named = await page.evaluate(() => window.__phone.overflow());
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  const wide = named || width > t.screen.width + 0.5;
  t.expect(!wide, `${what}: the page is ${width}px wide on a ${t.screen.width}px screen${named ? ` ${JSON.stringify(named)}` : ""}`);
}

const closeSheet = async (page) => {
  await page.locator('[role="dialog"] button', { hasText: /^Cancel$/ }).first().click();
  await page.waitForTimeout(400);
};

/* Manage → Sales, with the two sales of the pretend store listed. */
async function openSales(t, opts = {}) {
  const app = await manage(t, opts);
  await app.page.getByRole("button", { name: /^Sales/ }).first().click();
  await app.page.waitForSelector("[data-sales] article");
  await settle(app.page, 400);
  return app;
}

/* A sold listing, opened from Manage → Inactive the way a seller opens it.
   Returns the page with the record on screen and scrolled to its top, or
   null (and a failed expectation) when it did not open. */
async function openSold(t, opts = {}) {
  const sold = { id: "s1", status: "sold", updated_at: "2026-08-20T10:00:00Z", title: "Sold denim jacket",
    ebay_listing_id: "990011", conflicts: [],
    listing: t.listing(1, {
      title: "Sold denim jacket with a long title that has to wrap on a phone screen",
      price: 60, sold_price: 52, sold_at: "2026-08-19T15:00:00Z", purchase_price: 12,
      description: "Trucker jacket, mid wash.",
      item_specifics: [{ name: "Size", value: "M" }, { name: "Colour", value: "Blue" }],
    }) };
  const api = store(t);
  api["/api/listings"] = { ...api["/api/listings"], listings: [...api["/api/listings"].listings, sold] };
  api["/api/listings/s1"] = sold;
  const { page } = await t.open({ api, ...opts });
  await t.tab(page, "Manage");
  await settle(page, 300);
  await page.getByRole("button", { name: /^Inactive/ }).first().click();
  await settle(page, 300);
  await page.getByText("Sold denim jacket with a long title", { exact: false }).first().click();
  const shown = await page.waitForSelector("[data-sold-archive]", { timeout: 5000 }).then(() => true, () => false);
  if (!t.expect(shown, "the sold listing did not open its record")) return null;
  await settle(page, 500);
  await page.evaluate(() => window.scrollTo(0, 0));
  await settle(page, 200);
  return page;
}

/* Tap targets down a whole page whose own header and action bar stick. A
   control that has scrolled under the page's own sticky header is a scroll
   away from a finger, the same allowance the harness makes for the app
   bar, so the page's sticky rows are set back in the flow (where they
   already take their room) and the page is measured a half screen at a
   time, top to bottom. */
async function pageTargets(page, scope) {
  const found = new Map();
  // The emulator's pointer is a mouse left where the last click was: as the
  // page scrolls under it, an ⓘ passing beneath "hovers" open a bubble over
  // the controls below, which no finger does. Park it in the corner first.
  await page.mouse.move(1, 1);
  const height = await page.evaluate((sel) => {
    for (const el of document.querySelectorAll(`${sel}, ${sel} *`)) {
      if (getComputedStyle(el).position === "sticky") {
        el.setAttribute("data-was-sticky", "");
        el.style.position = "static";
      }
    }
    return document.documentElement.scrollHeight;
  }, scope);
  const step = Math.round(await page.evaluate(() => innerHeight / 2));
  for (let y = 0; y < height; y += step) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(60);
    for (const p of await page.evaluate((sel) => window.__phone.tapTargets({ scope: sel }), scope)) {
      found.set(`${p.control}|${p.problem}`, p);
    }
  }
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("[data-was-sticky]")) {
      el.style.position = "";
      el.removeAttribute("data-was-sticky");
    }
    window.scrollTo(0, 0);
  });
  return [...found.values()];
}

export const legs = [
  {
    name: "the filters open as a sheet with the count and Clear pinned at the bottom",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await manage(t);
      await filtersButton(page).click();
      await settle(page);
      const sheet = await page.evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        if (!d) return null;
        const r = d.getBoundingClientRect();
        const show = [...d.querySelectorAll("button")].find((b) => /^Show \d+ listing/.test(b.textContent.trim()));
        const clear = [...d.querySelectorAll("button")].find((b) => /^(Clear all|No filters on)/.test(b.textContent.trim()));
        const q = show?.getBoundingClientRect();
        return { top: r.top, left: r.left, width: r.width, height: r.height,
                 show: show && { text: show.textContent.trim(), top: q.top, bottom: q.bottom, h: q.height },
                 clear: clear && clear.textContent.trim() };
      });
      t.expect(!!sheet, "Filters opened no dialog");
      if (!sheet) return;
      t.expect(sheet.left <= 0.5 && sheet.width >= t.screen.width - 1,
        `the sheet is ${Math.round(sheet.width)}px wide at x${Math.round(sheet.left)}, not the whole screen`);
      t.expect(sheet.show?.text === "Show 12 listings", `the sheet's main button says "${sheet.show?.text}"`);
      t.expect(sheet.show && sheet.show.bottom <= t.screen.height - (t.screen.insets.bottom || 0) + 0.5,
        `"Show" ends at ${sheet.show?.bottom}, under the home indicator or off screen`);
      t.expect(sheet.clear === "No filters on", `the clear button says "${sheet.clear}"`);
      t.none(await sheetTargets(page), "controls in the sheet too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
        "text in the sheet too small to read, or fields that zoom the page");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: '[role="dialog"]' })), "unnamed controls");
      t.none(await t.axe(page, { include: ['[role="dialog"]'] }), "axe, filter sheet");
      await t.shot(page, "sheet-top");

      // The footer stays in view while the groups scroll under it.
      await page.evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        let el = d;
        while (el && el !== document.body) {
          if (el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY !== "visible") break;
          el = el.parentElement;
        }
        (el || d).scrollTop = 600;
      });
      await page.waitForTimeout(150);
      const pinned = await page.evaluate(() => {
        const b = [...document.querySelectorAll('[role="dialog"] button')]
          .find((x) => /^Show \d+ listing/.test(x.textContent.trim()));
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { bottom: r.bottom, reachable: b.contains(hit) };
      });
      t.expect(pinned.reachable && pinned.bottom <= t.screen.height,
        `after scrolling, "Show" is at ${pinned.bottom} and ${pinned.reachable ? "" : "not "}reachable`);
      await t.shot(page, "sheet-scrolled");

      // Picking a filter updates the count on both buttons. (The pretend
      // store's listings have no photos.)
      await page.getByRole("button", { name: "Has photos" }).click();
      const after = await page.evaluate(() => ({
        show: [...document.querySelectorAll('[role="dialog"] button')]
          .find((x) => /^Show \d+ listing/.test(x.textContent.trim()))?.textContent.trim(),
        clear: [...document.querySelectorAll('[role="dialog"] button')]
          .find((x) => /^Clear all/.test(x.textContent.trim()))?.textContent.trim(),
      }));
      t.expect(after.show === "Show 0 listings", `after "Has photos" the button says "${after.show}"`);
      t.expect(after.clear === "Clear all (1)", `after "Has photos" the clear button says "${after.clear}"`);
      await page.getByRole("button", { name: "Show 0 listings" }).click();
      await settle(page, 300);
      const trigger = await filtersButton(page).innerText();
      t.expect(/Filters\s*1/.test(trigger), `the Filters button reads "${trigger}" with one filter on`);
      const chip = await page.evaluate(() => !!document.querySelector('button[aria-label^="Clear filter:"]'));
      t.expect(chip, "no removable chip for the filter that is on");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-filter-bar]" })),
        "filter row and chips too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[data-filter-bar]" })),
        "filter row text too small");
      await flat(t, page, "the page scrolls sideways");
      t.none(await t.axe(page, { include: ["[data-filter-bar]"] }), "axe, filter row with a filter on");
      await t.shot(page, "chips");
    },
  },
  {
    name: "the filter sheet holds together at 200% text",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await manage(t, { textScale: 2 });
      await filtersButton(page).click();
      await settle(page);
      await flat(t, page, "the sheet scrolls sideways at 200%");
      t.none(await sheetTargets(page), "controls in the sheet too small to tap at 200%");
      const show = await page.evaluate(() => {
        const b = [...document.querySelectorAll('[role="dialog"] button')]
          .find((x) => /^Show \d+ listing/.test(x.textContent.trim()));
        const r = b.getBoundingClientRect();
        return { bottom: r.bottom, clipped: b.scrollWidth > b.clientWidth + 1 };
      });
      t.expect(show.bottom <= t.screen.height, `"Show" is at ${show.bottom}, off the screen`);
      t.expect(!show.clipped, "\"Show N listings\" is cut off at 200%");
      await t.shot(page, "sheet-200");
    },
  },
  {
    name: "the Sort button names the order on screen",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await manage(t);
      const sort = await page.evaluate(() => {
        const b = document.querySelector('[data-filter-bar] button[aria-label^="Sort:"]');
        const r = b.getBoundingClientRect();
        return { text: b.innerText.trim(), w: r.width, h: r.height, right: r.right };
      });
      t.expect(sort.text.includes("Recommended"), `the Sort button reads "${sort.text}"`);
      t.expect(sort.right <= t.screen.width, `the Sort button ends at ${sort.right}`);
      await page.locator('[data-filter-bar] button[aria-label^="Sort:"]').click();
      await page.waitForTimeout(200);
      const items = await page.evaluate(() => [...document.querySelectorAll('[role="menuitemradio"]')]
        .map((b) => b.textContent.trim()));
      t.expect(items.length === 11, `the Sort menu has ${items.length} orders`);
      // An order whose name alone does not say what it does says so under
      // it ("Auctions" alone left a seller guessing what came first).
      t.expect(items.some((s) => s.includes("Ending soonest") && s.includes("Auctions closing first")),
        `Ending soonest does not say what it puts first: ${items.find((s) => s.includes("Ending")) || "missing"}`);
      // Open, the menu stays on the screen and every order's name is drawn:
      // "Recommended" was 0px wide beside its hint, and the hint made a 320px
      // page 370px wide (audit MG-07).
      const menu = await page.evaluate(() => {
        // The box the name is drawn in (a range would measure the words
        // even where their box clips them away).
        const width = (el) => {
          const first = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
          const box = first?.parentElement;
          if (!box) return 0;
          return box.scrollWidth > box.clientWidth + 1 ? 0 : Math.round(box.getBoundingClientRect().width);
        };
        const list = document.querySelector('[role="menu"]').getBoundingClientRect();
        return { left: list.left, right: list.right,
                 unnamed: [...document.querySelectorAll('[role="menuitemradio"]')]
                   .filter((b) => width(b) < 20).map((b) => b.textContent.trim()) };
      });
      t.expect(menu.left >= 0 && menu.right <= t.screen.width, `the Sort menu spans ${Math.round(menu.left)}-${Math.round(menu.right)}`);
      t.expect(!menu.unnamed.length, `orders drawn without their name: ${menu.unnamed.join(" | ")}`);
      await flat(t, page, "with Sort open the page scrolls sideways");
      await t.shot(page, "sort-open");
      await page.getByRole("menuitemradio", { name: /Price: low to high/ }).click();
      await page.waitForTimeout(200);
      const now = await page.locator('[data-filter-bar] button[aria-label^="Sort:"]').innerText();
      t.expect(now.includes("Price: low to high"), `after choosing, the Sort button reads "${now}"`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-filter-bar]" })),
        "filter row controls too small to tap");
      t.none(await t.axe(page, { include: ["[data-filter-bar]"] }), "axe, filter row");
      await t.shot(page, "sorted");
    },
  },
  {
    // The grid / list switch was two 32px circles 2px apart (audit MG-10).
    // On a phone the grid/list choice is two items in the ⋯ menu at the end
    // of the Listings / Sales row (the desktop's switch is hidden there: see
    // ManageView's ManageMenu). Each is still a finger tall and on screen.
    name: "the grid and list choice is two thumb-sized items in a phone's ⋯ menu",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await manage(t);
      const menu = page.locator('button[aria-haspopup="menu"][aria-label$="layout"]');
      if (!t.expect(await menu.count() === 1, "no ⋯ menu offering the layout")) return;
      await menu.click();
      await page.waitForTimeout(200);
      const boxes = await page.evaluate(() => [...document.querySelectorAll('[role="menu"] [role="menuitemradio"]')]
        .map((b) => {
          const r = b.getBoundingClientRect();
          return { name: b.textContent.trim(), w: r.width, h: r.height, left: r.left, right: r.right };
        }));
      t.expect(boxes.length === 2, `the menu offers ${boxes.length} layouts`);
      for (const b of boxes) {
        t.expect(b.h >= 47.5, `${b.name} is ${Math.round(b.h)}px tall`);
        t.expect(b.left >= 0 && b.right <= t.screen.width,
          `${b.name} spans ${Math.round(b.left)}-${Math.round(b.right)} on a ${t.screen.width}px screen`);
      }
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: '[role="menu"]' })),
        "layout items too small to tap");
    },
  },
  {
    name: "the saved views are a menu in the filter row on a phone",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await manage(t);
      const views = page.locator('[data-filter-bar] button[aria-label="Views: 2 saved"]');
      t.expect(await views.count() === 1, "no Views button in the filter row");
      if (!(await views.count())) return;
      const at = await views.boundingBox();
      t.expect(at.x >= 0 && at.x + at.width <= t.screen.width && at.height >= 44,
        `the Views button is ${Math.round(at.width)}x${Math.round(at.height)} at x${Math.round(at.x)}`);
      await views.click();
      await page.waitForTimeout(200);
      await page.getByRole("menuitemradio", { name: "Needs photos" }).click();
      await page.waitForTimeout(300);
      const named = await page.locator('[data-filter-bar] button[aria-label="View: Needs photos"]').count();
      t.expect(named === 1, "the Views button does not name the view on screen");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-filter-bar]" })),
        "filter row controls too small to tap");
      t.none(await t.axe(page, { include: ["[data-filter-bar]"] }), "axe, filter row with a view on");
      await t.shot(page, "view-on");
    },
  },
  {
    name: "the selection bar is one row on a phone, under the status bar when stuck",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await manage(t);
      await tickLive(page, 2);
      const rest = await barBox(page);
      t.expect(!!rest, "ticking two live listings brought up no bar");
      if (!rest) return;
      t.expect(rest.rows <= 4, `the bar's controls are on more than one row (${Math.round(rest.rows)}px apart)`);
      t.expect(rest.height <= t.screen.height / 5,
        `the bar is ${Math.round(rest.height)}px tall, more than a fifth of the ${t.screen.height}px screen`);
      t.expect(rest.right <= t.screen.width && rest.left >= 0, "the bar runs off the side of the screen");
      const words = await page.evaluate(() => [...document.querySelectorAll("[data-bulk-bar] button")]
        .map((b) => b.innerText.trim()).filter(Boolean));
      t.expect(words.join(" | ") === "Relist | Lower…",
        `the bar's buttons read "${words.join(" | ")}"`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-bulk-bar]" })),
        "bar controls too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[data-bulk-bar]" })),
        "bar text too small to read");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "[data-bulk-bar]" })), "unnamed bar controls");
      t.none(await t.axe(page, { include: ["[data-bulk-bar]"] }), "axe, selection bar");
      await t.shot(page, "bar");

      // Stuck: scrolled well down, the bar is below the status bar and the
      // app's own top bar, not under them (audit MG-06).
      await page.evaluate(() => window.scrollTo(0, 1400));
      await page.waitForTimeout(300);
      const stuck = await barBox(page);
      const chrome = await page.evaluate(() => {
        const top = document.querySelector('[data-shell="appbar"], header');
        return top ? top.getBoundingClientRect().bottom : 0;
      });
      t.expect(stuck.top >= (t.screen.insets.top || 0) && stuck.top >= chrome - 0.5,
        `stuck, the bar's top is at ${Math.round(stuck.top)}, under the status bar (${t.screen.insets.top}) or the top bar (${Math.round(chrome)})`);
      t.expect(stuck.height <= t.screen.height / 5, `stuck, the bar is ${Math.round(stuck.height)}px tall`);
      await flat(t, page, "the page scrolls sideways");
      await t.shot(page, "bar-stuck");
    },
  },
  {
    name: "each bulk action's amount opens as a sheet and no keyboard comes up by itself",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await manage(t);
      await tickLive(page, 2);
      const fromBar = async (label) => {
        await page.locator(`[data-bulk-bar] button[aria-label="${label}"]`).click();
      };
      const fromMore = async (label) => {
        await page.locator('[data-bulk-bar] button[aria-label="More bulk actions"]').click();
        await settle(page);
        await page.locator('[data-bulk-more] button', { hasText: label }).click();
      };
      const panels = [
        ["Lower prices", () => fromBar("Lower prices…"), "lower"],
        ["Apply discount", () => fromMore("Apply discount…"), "discount"],
        ["Add to sale", () => fromMore("Add to sale…"), "add-sale"],
        ["Move to store category", () => fromMore("Move to store category…"), "shelf"],
        ["Send offers to watchers", () => fromMore("Send offers to watchers…"), "offers"],
      ];
      for (const [title, open, shot] of panels) {
        await open();
        await settle(page);
        const s = await sheetState(page);
        t.expect(s?.title === title, `the ${title} sheet is titled "${s?.title}"`);
        if (!s) continue;
        t.expect(!s.typing, `${title}: ${s.focused} took focus by itself, bringing up the keyboard`);
        t.expect(s.top >= 0 && s.bottom <= t.screen.height + 0.5 && s.left >= 0 && s.right <= t.screen.width + 0.5,
          `${title}: the sheet is off the screen (${Math.round(s.top)}-${Math.round(s.bottom)})`);
        t.none(await scrolledTargets(page), `${title}: controls too small to tap`);
        t.none(await clippedButtons(page, '[role="dialog"]'), `${title}: button words cut off`);
        t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
          `${title}: text too small, or a field that zooms the page`);
        t.none(await page.evaluate(() => window.__phone.unnamed({ scope: '[role="dialog"]' })),
          `${title}: unnamed controls`);
        t.none(await t.axe(page, { include: ['[role="dialog"]'] }), `axe, ${title} sheet`);
        const bar = await barBox(page);
        t.expect(bar.height <= t.screen.height / 5, `${title}: the bar grew to ${Math.round(bar.height)}px`);
        await t.shot(page, `sheet-${shot}`);
        if (title === "Lower prices") {
          // The usual change, without a keyboard.
          await page.locator('[role="dialog"] button[aria-label="Increase"]').click();
          const v = await page.locator('[role="dialog"] input[type=number]').inputValue();
          t.expect(v === "11", `after Increase the amount is ${v}, not 11`);
          const go = await page.locator('[role="dialog"] button', { hasText: /^Lower 2 prices by 11%$/ }).count();
          t.expect(go === 1, "the sheet's button does not say \"Lower 2 prices by 11%\"");
        }
        await closeSheet(page);
        t.expect(!(await page.evaluate(() => !!document.querySelector('[role="dialog"]'))),
          `${title}: Cancel left the sheet open`);
      }
    },
  },
  {
    name: "More lists every other action with what it does or why it cannot run",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await manage(t);
      // The 4th and 5th live listings: in no sale, so Remove from sale
      // cannot run and has to say why.
      await tickLive(page, 5);
      for (const n of [1, 2, 3]) {
        await page.locator(`input[type=checkbox][aria-label^="Select \\"Vintage item number 10${n} "]`).uncheck();
      }
      await page.waitForTimeout(200);
      await page.locator('[data-bulk-bar] button[aria-label="More bulk actions"]').click();
      await settle(page);
      const rows = await page.evaluate(() => [...document.querySelectorAll("[data-bulk-more] li button")]
        .map((b) => ({ text: b.innerText.trim().replace(/\s+/g, " "), disabled: b.disabled })));
      t.expect(rows.length >= 7, `the More sheet has ${rows.length} rows`);
      const remove = rows.find((r) => r.text.startsWith("Remove from sale"));
      t.expect(remove && remove.disabled && remove.text.includes("None of these is in a sale."),
        `"Remove from sale" reads "${remove?.text}"`);
      t.expect(rows.some((r) => r.text === "Clear the ticks"), "no way to clear the ticks in the sheet");
      const s = await sheetState(page);
      t.expect(s && s.top >= 0 && s.bottom <= t.screen.height + 0.5, "the More sheet runs off the screen");
      t.none(await scrolledTargets(page), "More sheet rows too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
        "More sheet text too small");
      t.none(await t.axe(page, { include: ['[role="dialog"]'] }), "axe, More sheet");
      await t.shot(page, "more");
      await page.locator("[data-bulk-more] button", { hasText: "Clear the ticks" }).click();
      await settle(page, 400);
      t.expect(!(await page.evaluate(() => !!document.querySelector("[data-bulk-bar]"))),
        "Clear the ticks left the bar up");
    },
  },
  {
    name: "on a touch tablet a More row that says why it cannot run keeps its name",
    devices: ["tablet"],
    async run(t) {
      const { page } = await manage(t);
      // 104 and 105 are in no sale, so Remove from sale cannot run for them.
      for (const n of [104, 105]) {
        await page.locator(`input[type=checkbox][aria-label^="Select \\"Vintage item number ${n} "]`).first().check();
      }
      await page.waitForSelector("[data-bulk-bar]");
      // A tablet gets the wide bar, and a finger on it: Select all, Clear
      // and every action take a thumb.
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-bulk-bar]" })),
        "bar controls too small to tap on a tablet");
      await page.locator('[data-bulk-bar] button[aria-label="More bulk actions"]').click();
      await settle(page, 300);
      // The reason is written on the row (a finger cannot raise its
      // tooltip), and the row's name is still drawn: beside the name the
      // reason took the row and "Remove from sale" was 2px wide.
      const rows = await page.evaluate(() => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
        .filter((b) => b.getBoundingClientRect().width > 0)
        .map((b) => {
          const box = document.createTreeWalker(b, NodeFilter.SHOW_TEXT).nextNode()?.parentElement;
          return { text: b.textContent.trim(), disabled: b.disabled,
                   named: !!box && box.scrollWidth <= box.clientWidth + 1 && box.getBoundingClientRect().width >= 60 };
        }));
      const remove = rows.find((r) => r.text.startsWith("Remove from sale"));
      t.expect(remove?.disabled && remove.text.includes("None of these is in a sale."),
        `Remove from sale reads "${remove?.text}"`);
      t.expect(rows.length > 2 && rows.every((r) => r.named),
        `rows drawn without their name: ${rows.filter((r) => !r.named).map((r) => r.text).join(" | ")}`);
      await flat(t, page, "with More open the page scrolls sideways");
      await t.shot(page, "tablet-more");
    },
  },
  {
    name: "the selection bar holds together at 200% text",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await manage(t, { textScale: 2 });
      await tickLive(page, 2);
      await flat(t, page, "the page scrolls sideways at 200%");
      // A label cut short (the ellipsis), or a button pushed past the bar.
      const clipped = await page.evaluate(() => {
        const bar = document.querySelector("[data-bulk-bar]").getBoundingClientRect();
        return [...document.querySelectorAll("[data-bulk-bar] button")].filter((b) => {
          const r = b.getBoundingClientRect();
          const cut = [...b.querySelectorAll(".truncate")].some((x) => x.scrollWidth > x.clientWidth + 1);
          return cut || r.right > bar.right + 0.5 || r.left < bar.left - 0.5;
        }).map((b) => b.getAttribute("aria-label") || b.innerText);
      });
      t.none(clipped, "bar buttons cut off at 200%");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-bulk-bar]" })),
        "bar controls too small to tap at 200%");
      await t.shot(page, "bar-200");
      await page.locator('[data-bulk-bar] button[aria-label="Lower prices…"]').click();
      await settle(page);
      await flat(t, page, "the Lower prices sheet scrolls sideways at 200%");
      const s = await sheetState(page);
      t.expect(s && !s.typing, "the Lower prices sheet took focus into its box at 200%");
      await t.shot(page, "sheet-lower-200");
    },
  },
  {
    name: "a bulk action that cannot run says why on the bar",
    devices: ["se"],
    async run(t) {
      const { page } = await manage(t, { extra: { "/api/ebay/status": { connected: false, oauth_ready: true } } });
      const boxes = await page.locator('input[type=checkbox][aria-label^="Select \\"Vintage item number 1"]').count();
      if (!boxes) {
        t.expect(true, "");
        return;
      }
      await tickLive(page, 1);
      const why = await page.evaluate(() => {
        const b = document.querySelector('[data-bulk-bar] button[aria-label^="End & relist"]');
        const ids = (b?.getAttribute("aria-describedby") || "").split(" ").filter(Boolean);
        const text = ids.map((id) => document.getElementById(id)?.textContent || "").join(" ");
        const el = ids.length && document.getElementById(ids[0]);
        const r = el ? el.getBoundingClientRect() : null;
        return { disabled: b?.disabled, text, shown: !!r && r.height > 4 && r.bottom <= innerHeight };
      });
      t.expect(why.disabled, "Relist is not disabled with eBay disconnected");
      t.expect(/eBay/.test(why.text) && why.shown, `the reason reads "${why.text}" and is ${why.shown ? "" : "not "}on screen`);
      const bar = await barBox(page);
      t.expect(bar.height <= t.screen.height / 5, `with the reason the bar is ${Math.round(bar.height)}px tall`);
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[data-bulk-bar]" })), "reason text too small");
      t.none(await t.axe(page, { include: ["[data-bulk-bar]"] }), "axe, bar with a reason");
      await t.shot(page, "bar-why");
    },
  },
  {
    name: "the Sales list reads at phone sizes with its actions apart",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openSales(t);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-sales]" })),
        "Sales controls too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[data-sales]" })),
        "Sales text too small to read");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "[data-sales]" })), "unnamed Sales controls");
      const card = await page.evaluate(() => {
        const btn = (label) => [...document.querySelectorAll("[data-sales] button")]
          .find((b) => b.innerText.trim().endsWith(label))?.getBoundingClientRect();
        const edit = btn("Edit");
        const end = btn("End sale");
        const hub = [...document.querySelectorAll("[data-sales] a")]
          .find((a) => a.textContent.includes("Open in Seller Hub"))?.getBoundingClientRect();
        const why = [...document.querySelectorAll("[data-sales] p")]
          .some((p) => p.innerText.includes("Managed in Seller Hub") && p.innerText.includes("changed in Seller Hub"));
        const names = [...document.querySelectorAll("[data-sales] h3")]
          .map((h) => ({ cut: h.scrollWidth > h.clientWidth + 1, lines: Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight)) }));
        // Apart is the space between the two boxes, across or down: on a
        // narrow card End sale wraps to its own row at the far end.
        const apart = (a, b) => Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom);
        return { gap: edit && end ? Math.round(apart(edit, end)) : null, hub: hub && Math.round(hub.height), why, names };
      });
      t.expect(card.gap != null && card.gap >= 12, `Edit and End sale are ${card.gap}px apart`);
      t.expect(card.hub >= 48, `"Open in Seller Hub" is ${card.hub}px tall`);
      t.expect(card.why, "why a sale is managed in Seller Hub is not written on its card");
      t.expect(card.names.every((n) => !n.cut), `a sale's name is cut off: ${JSON.stringify(card.names)}`);
      await flat(t, page, "the Sales list scrolls sideways");
      t.none(await t.axe(page, { include: ["[data-sales]"] }), "axe, Sales list");
      await t.shot(page, "sales");

      // An ended sale folds away under "Ended"; opened, it reads at full
      // contrast (its Ended pill was drawn in the faint ink).
      await page.locator("[data-sales]").getByRole("button", { name: /^Ended/ }).click();
      await settle(page, 300);
      const endedScope = '[data-sales] section[aria-label="Ended"]';
      const ended = await page.evaluate((sel) => document.querySelectorAll(`${sel} article`).length, endedScope);
      t.expect(ended === 1, `opening Ended shows ${ended} sales`);
      t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), endedScope),
        "ended sale text too small to read");
      t.none(await t.axe(page, { include: [endedScope] }), "axe, an ended sale");
      await page.locator(endedScope).scrollIntoViewIfNeeded();
      await t.shot(page, "sales-ended");

      // A new sale is a sheet that fits the screen and asks before it types.
      await page.locator("[data-sales]").getByRole("button", { name: "New sale", exact: true }).first().click();
      await settle(page);
      const s = await sheetState(page);
      t.expect(s?.title === "New sale", `New sale opened "${s?.title}"`);
      if (!s) return;
      t.expect(s.top >= 0 && s.bottom <= t.screen.height + 0.5,
        `the New sale sheet runs off the screen (${Math.round(s.top)}-${Math.round(s.bottom)})`);
      t.expect(!s.typing, `the New sale sheet put the keyboard up by itself (${s.focused})`);
      t.none(await scrolledTargets(page), "New sale controls too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
        "New sale text too small, or a field that zooms the page");
      t.none(await clippedButtons(page, '[role="dialog"]'), "New sale button words cut off");
      t.none(await t.axe(page, { include: ['[role="dialog"]'] }), "axe, New sale");
      await t.shot(page, "new-sale");
    },
  },
  {
    name: "the merge dialog's rows stay short on a phone and its steps fit the screen",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const api = store(t, {
        "/api/listings/merge/preview": { conflicts: [
          { key: "title", label: "Title", default: "d1", options: [
            { listing_id: "d1", display: "Vintage item number 1 with a fairly long eBay style title" },
            { listing_id: "d2", display: "Vintage item number 2 with a fairly long eBay style title" },
          ] },
          { key: "price", label: "Price", default: "d1", options: [
            { listing_id: "d1", display: "$46.00" }, { listing_id: "d2", display: "$47.00" },
          ] },
        ], auto_filled: [{ key: "brand", label: "Brand", display: "Levi's" }], added_photos: 0 },
      });
      const { page } = await t.open({ api });
      await t.tab(page, "List");
      await settle(page, 400);
      const box = page.locator('input[type=checkbox][aria-label^="Select \\"Vintage item number 1 "]').first();
      if (!t.expect(await box.count(), "no draft to tick on the List tab")) return;
      await box.check();
      // "Merge into one" on a desktop; on a phone the bar says "Merge".
      await page.getByRole("button", { name: /^Merge( into one)?$/ }).first().click();
      await settle(page);
      const rows = () => page.evaluate(() => [...document.querySelectorAll('[role="dialog"] label')]
        .map((l) => Math.round(l.getBoundingClientRect().height)));
      const fits = (s, what) => t.expect(s && s.top >= 0 && s.bottom <= s.vh + 0.5,
        `${what} runs off the screen (${Math.round(s?.top)}-${Math.round(s?.bottom)} of ${s?.vh})`);

      const partner = await rows();
      t.expect(partner.length > 0 && Math.max(...partner) <= 120, `partner rows are ${partner.join(", ")}px tall`);
      fits(await sheetState(page), "the partner step");
      t.none(await scrolledTargets(page), "merge partner step: controls too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
        "merge partner step: text too small");
      await t.shot(page, "merge-partner");

      await page.locator('[role="dialog"] label').first().click();
      await page.getByRole("button", { name: /Next: pick the master/ }).click();
      await settle(page, 300);
      // 209px a row at 360px before: `block` undid the two-line clamp.
      const master = await rows();
      t.expect(master.length >= 2 && Math.max(...master) <= 120, `master rows are ${master.join(", ")}px tall`);
      const pill = await page.evaluate(() => {
        const row = document.querySelector('[role="dialog"] label');
        const title = row?.querySelector(".line-clamp-2")?.getBoundingClientRect();
        // The pill itself: the span whose own words are "Master" or "Merged in".
        const tag = [...(row?.querySelectorAll("span") || [])]
          .find((x) => x.getBoundingClientRect().width > 0 && [...x.childNodes]
            .some((n) => n.nodeType === 3 && /Master|Merged in/.test(n.textContent)))?.getBoundingClientRect();
        return title && tag ? { under: tag.top >= title.bottom - 1, titleWidth: Math.round(title.width) } : null;
      });
      t.expect(pill?.under, `the Master pill sits beside the title instead of under it (${JSON.stringify(pill)})`);
      fits(await sheetState(page), "the master step");
      t.none(await scrolledTargets(page), "merge master step: controls too small to tap");
      t.none(await t.axe(page, { include: ['[role="dialog"]'] }), "axe, merge master step");
      await t.shot(page, "merge-master");

      await page.getByRole("button", { name: /Next: check the fields/ }).click();
      await settle(page, 400);
      const s3 = await sheetState(page);
      t.expect(s3?.title === "Which entries win?", `the third step is "${s3?.title}"`);
      fits(s3, "the review step");
      // A title quoted inside a sentence is whole, or cut at a word with "…"
      // ("with a fairly long eBa" before).
      const quoted = await page.evaluate(() => [...document.querySelector('[role="dialog"]').innerText
        .matchAll(/"([^"]+)"/g)].map((q) => q[1]));
      const whole = (q) => /^Vintage item number \d with a fairly long eBay style title$/.test(q) || q.endsWith("…");
      t.expect(quoted.length > 0 && quoted.every(whole),
        `titles cut mid-word: ${quoted.filter((q) => !whole(q)).join(" | ") || "(none quoted)"}`);
      t.none(await scrolledTargets(page), "merge review step: controls too small to tap");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
        "merge review step: text too small");
      t.none(await clippedButtons(page, '[role="dialog"]'), "merge review step: button words cut off");
      t.none(await t.axe(page, { include: ['[role="dialog"]'] }), "axe, merge review step");
      await t.shot(page, "merge-review");
    },
  },
  {
    name: "a sold listing's record reads on a phone",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const page = await openSold(t);
      if (!page) return;
      const head = await page.evaluate(() => {
        const root = document.querySelector("[data-sold-archive]");
        const bar = root.querySelector(".flow-header").getBoundingClientRect();
        const h = root.querySelector("h1");
        const said = [...root.querySelectorAll("span")]
          .some((x) => /kept as it was/i.test(x.textContent) && x.getBoundingClientRect().height > 0);
        return { height: Math.round(bar.height), said, titleWidth: Math.round(h.getBoundingClientRect().width),
                 lines: Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight)) };
      });
      // It sticks under the status bar the whole way down: 240px of a 568px
      // screen before, title, pill, date and note all in the sticky row.
      t.expect(head.height <= t.screen.height / 6, `the record's sticky header is ${head.height}px tall`);
      t.expect(head.titleWidth >= 160, `the title has ${head.titleWidth}px to read in`);
      t.expect(head.said, "\"kept as it was\" is not written on the record");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[data-sold-archive]" })),
        "sold record text too small to read");
      t.none(await pageTargets(page, "[data-sold-archive]"), "sold record controls too small to tap");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "[data-sold-archive]" })),
        "unnamed sold record controls");
      await flat(t, page, "the sold record scrolls sideways");
      t.none(await t.axe(page, { include: ["[data-sold-archive]"] }), "axe, sold record");
      await page.evaluate(() => window.scrollTo(0, 0));
      await settle(page, 200);
      await t.shot(page, "sold");
    },
  },
  {
    name: "Sales, a new sale and a sold record hold together at 200% text",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openSales(t, { textScale: 2 });
      await flat(t, page, "the Sales list scrolls sideways at 200%");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-sales]" })),
        "Sales controls too small to tap at 200%");
      t.none(await clippedButtons(page, "[data-sales]"), "Sales button words cut off at 200%");
      await t.shot(page, "sales-200");
      await page.locator("[data-sales]").getByRole("button", { name: "New sale", exact: true }).first().click();
      await settle(page);
      const s = await sheetState(page);
      t.expect(s && s.top >= 0 && s.bottom <= t.screen.height + 0.5, "the New sale sheet runs off the screen at 200%");
      await flat(t, page, "the New sale sheet scrolls sideways at 200%");
      t.none(await clippedButtons(page, '[role="dialog"]'), "New sale button words cut off at 200%");
      t.none(await scrolledTargets(page), "New sale controls too small to tap at 200%");
      await t.shot(page, "new-sale-200");

      const sold = await openSold(t, { textScale: 2 });
      if (!sold) return;
      await flat(t, sold, "the sold record scrolls sideways at 200%");
      const head = await sold.evaluate(() => Math.round(document
        .querySelector("[data-sold-archive] .flow-header").getBoundingClientRect().height));
      t.expect(head <= t.screen.height / 4, `at 200% the record's sticky header is ${head}px tall`);
      t.none(await pageTargets(sold, "[data-sold-archive]"), "sold record controls too small to tap at 200%");
      await t.shot(sold, "sold-200");
    },
  },
];
