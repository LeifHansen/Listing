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
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the page scrolls sideways");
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
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the sheet scrolls sideways at 200%");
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
];
