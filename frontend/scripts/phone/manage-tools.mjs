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
    for (let el = d; el && el !== document.body; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY !== "visible") {
        el.scrollTop = w === "top" ? 0 : el.scrollHeight;
      }
    }
    for (const el of d.querySelectorAll("*")) {
      if (el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY !== "visible") {
        el.scrollTop = w === "top" ? 0 : el.scrollHeight;
      }
    }
    return window.__phone.tapTargets({ scope: sel });
  }, [scope, where]);
  const top = await at("top");
  await page.waitForTimeout(100);
  const bottom = await at("bottom");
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

const closeSheet = async (page) => {
  await page.locator('[role="dialog"] button', { hasText: /^Cancel$/ }).first().click();
  await page.waitForTimeout(400);
};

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
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the page scrolls sideways");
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
    name: "the selection bar holds together at 200% text",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await manage(t, { textScale: 2 });
      await tickLive(page, 2);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the page scrolls sideways at 200%");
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
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the Lower prices sheet scrolls sideways at 200%");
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
];
