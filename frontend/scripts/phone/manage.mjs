/* Manage on a phone: the listing cards, the grid they sit in, and the chrome
 * above them (the manage-inventory audit; these legs are its MG-17). The
 * rules being held live in components/ListingCard.jsx, views/ListingsView.jsx,
 * views/ManageView.jsx and lib/useRenderWindow.js. A desktop is looked at
 * once, to hold it where it was. */
/* global document, window, getComputedStyle, innerHeight -- the functions
   handed to page.evaluate run in the page, not in node. */

const PHONES = ["se", "android", "iphone", "max"];
const LAYOUT_KEY = "thryft-listings-layout";

// A store that looks like a seller's: live listings with traffic, one with an
// offer waiting, and a couple of drafts. Every route is pretend.
function store(t, { live = 0, drafts = 0 } = {}) {
  const metrics = {};
  for (let i = 1; i <= live; i++) metrics[`l${i}`] = { views: 10 + i * 7, watchers: i % 4 };
  if (live >= 2) {
    Object.assign(metrics.l2, {
      offers: 1, top_offer: 30, offer_currency: "USD",
      offer_expires_at: new Date(Date.now() + 5 * 3600e3).toISOString(),
    });
  }
  return t.makeApi({
    live, drafts,
    extra: {
      "/api/ebay/listing-metrics": { metrics, traffic_ok: true },
      "/api/sale-events": { events: [], connected: true, checked: true },
      "/api/listing-views": { views: [] },
    },
  });
}

async function openManage(t, opts) {
  const app = await t.open(opts);
  await t.tab(app.page, "Manage");
  await app.page.waitForTimeout(400);
  return app;
}

/* ── Asked inside the page (plain functions: they are serialised) ───────── */

// The cards Manage has drawn, as a seller's eye meets them.
function cardsNow() {
  const opens = [...document.querySelectorAll("main [data-listing-open]")];
  const bar = document.querySelector('nav[data-shell="tabbar"]');
  const floor = bar && getComputedStyle(bar).display !== "none"
    ? bar.getBoundingClientRect().top : innerHeight;
  const cards = opens.map((b) => {
    const card = b.parentElement;   // the open button, its tick and its ⋯
    const r = card.getBoundingClientRect();
    const title = b.querySelector(".line-clamp-2");
    return {
      name: (title?.textContent || "").trim().slice(0, 36),
      top: Math.round(r.top), left: Math.round(r.left), height: Math.round(r.height),
      row: getComputedStyle(b).flexDirection === "row",
      titleWidth: Math.round(title ? title.getBoundingClientRect().width : 0),
      cut: card.scrollWidth > card.clientWidth + 1 || b.scrollWidth > b.clientWidth + 1,
    };
  }).filter((c) => c.height > 1);
  return {
    count: opens.length,
    layout: !cards.length ? "none"
      : cards.every((c) => c.row) ? "list" : cards.some((c) => c.row) ? "mixed" : "grid",
    // A card counts once a title line of it shows above the tab bar.
    startOnScreen: cards.filter((c) => c.top >= 0 && c.top < floor - 24).length,
    columns: new Set(cards.slice(0, 6).map((c) => c.left)).size,
    firstTop: cards[0]?.top ?? null,
    cards,
  };
}

// An empty state, against the top of the tab bar: its last line (the action,
// or the sentence when it has none) has to end above the bar, or the seller
// sees a drawing and has to scroll to find out what it means.
function emptyStateNow() {
  const art = document.querySelector('main img[src*="/empty-"]');
  const box = art?.parentElement;
  if (!box) return null;
  const bar = document.querySelector('nav[data-shell="tabbar"]');
  const floor = bar && getComputedStyle(bar).display !== "none"
    ? bar.getBoundingClientRect().top : innerHeight;
  return {
    title: (box.querySelector("h3")?.textContent || "").trim(),
    bottom: Math.round(box.lastElementChild.getBoundingClientRect().bottom),
    floor: Math.round(floor),
  };
}

function emptyStateClear(t, e, what) {
  t.expect(e, `${what}: no empty state`);
  if (e) {
    t.expect(e.bottom <= e.floor,
      `${what}: "${e.title}" ends at y${e.bottom}, under the tab bar at y${e.floor}`);
  }
}

// Marks what this file's tap check leaves to someone else, for the length of
// one check: a tab pill the sideways-scrolling row has cut at its edge (a
// swipe away from whole, like a card under the tab bar is a scroll away), and
// the bulk bar, whose controls are the manage-tools package's to size.
function markOthers() {
  for (const row of document.querySelectorAll("[data-tabs-row]")) {
    const box = row.getBoundingClientRect();
    for (const b of row.querySelectorAll("button")) {
      const r = b.getBoundingClientRect();
      if (r.left < box.left - 0.5 || r.right > box.right + 0.5) b.setAttribute("data-leg-skip", "");
    }
  }
  // The bar is the largest box around its "Select all" that holds no card.
  let bulk = [...document.querySelectorAll("main label")]
    .find((l) => /^Select all/.test(l.textContent.trim()));
  while (bulk?.parentElement && !bulk.parentElement.querySelector("[data-listing-open]")) {
    bulk = bulk.parentElement;
  }
  bulk?.setAttribute("data-leg-skip", "");
}

function unmarkOthers() {
  for (const el of document.querySelectorAll("[data-leg-skip]")) el.removeAttribute("data-leg-skip");
}

async function tapProblems(page, scope = "main") {
  await page.evaluate(markOthers);
  const found = await page.evaluate((s) => window.__phone.tapTargets({ scope: s, ignore: "[data-leg-skip]" }), scope);
  await page.evaluate(unmarkOthers);
  return found;
}

// The open ⋯ menu: its rows, where it sits, and how the destructive rows are
// set apart from the rest.
function menuNow() {
  const menu = document.querySelector("[role=menu]");
  if (!menu) return null;
  const r = menu.getBoundingClientRect();
  const rows = [...menu.querySelectorAll("[role=menuitem], [role=menuitemradio]")].map((b) => {
    const q = b.getBoundingClientRect();
    const li = b.closest("li") || b;
    const before = li.previousElementSibling;
    return {
      name: b.textContent.replace(/\s+/g, " ").trim(),
      h: Math.round(q.height),
      font: parseFloat(getComputedStyle(b).fontSize),
      apart: parseFloat(getComputedStyle(li).borderTopWidth) > 0
        || before?.getAttribute("role") === "separator",
    };
  });
  return { left: r.left, right: r.right, rows };
}

const DESTRUCTIVE = /^(End and relist|End listing|Delete listing)/;

/* ── The legs ──────────────────────────────────────────────────────────── */

export const legs = [
  {
    name: "a phone opens Manage on the dense list, more than one listing to a screen, nothing cut off",
    devices: PHONES,
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openManage(t, { api: store(t, { live: 60, drafts: 2 }) });
      const g = await page.evaluate(cardsNow);
      t.expect(g.layout === "list", `Manage opened on the ${g.layout}, not the list`);
      t.expect(g.startOnScreen >= 2,
        `${g.startOnScreen} listing(s) show a line above the tab bar (first at y${g.firstTop})`);
      t.none(g.cards.filter((c) => c.cut).map((c) => c.name), "cards wider than themselves (content cut off)");
      t.none(g.cards.filter((c) => c.titleWidth < 180).map((c) => `${c.name}: ${c.titleWidth}px`),
        "titles squeezed under 180px");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "Manage scrolls sideways");
      t.none(await tapProblems(page), "controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text under 12px");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })), "controls with no name");
      if (t.device === "iphone" || t.device === "se") {
        t.none(await t.axe(page, { include: ["main"] }), "axe, Manage");
      }
      await t.shot(page, "60-listings");
    },
  },
  {
    // On its side a phone has room for two grid columns, but one tile is
    // taller than the whole screen; and turning the phone must not swap the
    // layout under the seller's thumb (it lost their place in the list).
    name: "a phone on its side shows the dense list too, and turning it keeps the list",
    devices: ["iphone", "landscape"],
    async run(t) {
      const { page } = await openManage(t, { api: store(t, { live: 60, drafts: 2 }) });
      const was = await page.evaluate(cardsNow);
      t.expect(was.layout === "list",
        `at ${t.screen.width}x${t.screen.height} Manage opened on the ${was.layout}, not the list`);
      await page.setViewportSize({ width: t.screen.height, height: t.screen.width });
      await page.waitForTimeout(600);
      const now = await page.evaluate(cardsNow);
      t.expect(now.layout === "list",
        `turned to ${t.screen.height}x${t.screen.width}, Manage shows the ${now.layout}`);
      t.expect(now.count >= was.count, `turning the phone dropped the cards drawn from ${was.count} to ${now.count}`);
      t.none(now.cards.filter((c) => c.cut).map((c) => c.name), "cards wider than themselves once turned");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "Manage scrolls sideways once turned");
      await t.shot(page, "turned");
    },
  },
  {
    name: "a small store and an empty one fit the screen, and the empty tab says how to start",
    devices: PHONES,
    async run(t) {
      const three = await openManage(t, { api: store(t, { live: 3 }) });
      const g = await three.page.evaluate(cardsNow);
      t.expect(g.count === 3, `${g.count} cards for three listings`);
      t.expect(await three.page.getByRole("button", { name: "Show more listings" }).count() === 0,
        "three listings offer a Show more");
      t.none(g.cards.filter((c) => c.cut).map((c) => c.name), "cards wider than themselves");
      t.expect(!(await three.page.evaluate(() => window.__phone.overflow())), "Manage scrolls sideways");
      t.none(await tapProblems(three.page), "controls that cannot be tapped cleanly (3 listings)");
      await t.shot(three.page, "3-listings");

      // Nothing sold or ended yet. On a phone the Inactive tab says what it
      // does with what lands on it; empty, its own sentence says the same,
      // and has to be readable without a scroll.
      await three.page.locator("[data-tabs-row] button[aria-pressed]", { hasText: /^Inactive/ }).click();
      await three.page.waitForTimeout(400);
      emptyStateClear(t, await three.page.evaluate(emptyStateNow), "the empty Inactive tab");
      t.expect(await three.page.locator("main p", { hasText: "clear after a month" }).isVisible(),
        "the empty Inactive tab does not say it clears itself out");
      await t.shot(three.page, "inactive-empty");

      const none = await openManage(t, { api: store(t, { live: 0, drafts: 0 }) });
      const art = await none.page.evaluate(() => {
        const img = document.querySelector('main img[src*="empty-inventory"]');
        return img ? { shown: img.getBoundingClientRect().height > 1 } : null;
      });
      t.expect(art?.shown, "the empty tab has no empty-shelf drawing");
      t.expect(await none.page.getByRole("button", { name: "Create Listing" }).isVisible(),
        "the empty tab offers no Create Listing");
      emptyStateClear(t, await none.page.evaluate(emptyStateNow), "the empty Active tab");
      t.expect(!(await none.page.evaluate(() => window.__phone.overflow())), "the empty tab scrolls sideways");
      t.none(await tapProblems(none.page), "controls that cannot be tapped cleanly (empty)");
      await t.shot(none.page, "0-listings");
    },
  },
  {
    name: "a search that finds nothing says so, with the empty-search drawing",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openManage(t, { api: store(t, { live: 3 }) });
      await page.getByRole("button", { name: "Search your listings" }).click();
      await page.locator('header[data-shell="appbar"] input[type=search]').fill("zeppelin");
      await page.waitForTimeout(800);
      const said = await page.evaluate(() => ({
        words: document.querySelector("main")?.textContent.includes('Nothing matches "zeppelin"'),
        art: !!document.querySelector('main img[src*="empty-search"]'),
        cards: document.querySelectorAll("main [data-listing-open]").length,
      }));
      t.expect(said.cards === 0, `${said.cards} cards still shown for a search that matches none`);
      t.expect(said.words, "no sentence naming the search that found nothing");
      t.expect(said.art, "no empty-search drawing");
      await page.locator('header[data-shell="appbar"] input[type=search]').blur();
      await page.waitForTimeout(300);
      emptyStateClear(t, await page.evaluate(emptyStateNow), "a search that found nothing");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the no-match screen scrolls sideways");
      await t.shot(page, "no-match");
    },
  },
  {
    name: "a card's one menu holds its actions in finger-tall rows, the destructive ones last and set apart",
    devices: ["se", "iphone", "max"],
    async run(t) {
      for (const layout of ["list", "grid"]) {
        const { page, requests } = await openManage(t, {
          api: store(t, { live: 6, drafts: 2 }), storage: { [LAYOUT_KEY]: layout },
        });
        const g = await page.evaluate(cardsNow);
        t.expect(g.layout === layout, `${layout}: Manage shows the ${g.layout}`);
        // A phone card has no row of small round buttons any more: one ⋯.
        const loose = await page.evaluate(() => [...document.querySelectorAll(
          'main button[aria-label="End listing on eBay"], main button[aria-label="Delete listing"]')]
          .filter((b) => b.getBoundingClientRect().height > 1).length);
        t.expect(loose === 0, `${layout}: ${loose} End / Delete buttons sit loose on the cards`);

        const trigger = page.locator('main button[aria-label^="More actions:"]').first();
        const name = (await trigger.getAttribute("aria-label")).replace(/^More actions: /, "");
        await trigger.click();
        await page.waitForTimeout(250);
        const m = await page.evaluate(menuNow);
        t.expect(m, `${layout}: the ⋯ opened no menu`);
        if (!m) continue;
        const names = m.rows.map((r) => r.name);
        t.none(m.rows.filter((r) => r.h < 47.5).map((r) => `${r.name}: ${r.h}px`),
          `${layout}: menu rows shorter than 48px`);
        t.none(m.rows.filter((r) => r.font < 14).map((r) => `${r.name}: ${r.font}px`),
          `${layout}: menu rows set under 14px`);
        t.expect(m.left >= 0 && m.right <= t.screen.width,
          `${layout}: the menu spans ${Math.round(m.left)}–${Math.round(m.right)} on a ${t.screen.width}px screen`);
        t.expect(/^Edit live/.test(names[0] || ""), `${layout}: the first row is "${names[0]}", not the way in`);
        const firstBad = names.findIndex((n) => DESTRUCTIVE.test(n));
        t.expect(firstBad > 0, `${layout}: no End or Delete row in ${names.join(" | ")}`);
        t.expect(names.slice(firstBad).every((n) => DESTRUCTIVE.test(n)),
          `${layout}: a harmless row comes after End / Delete: ${names.join(" | ")}`);
        t.expect(firstBad > 0 && m.rows[firstBad].apart,
          `${layout}: nothing sets "${names[firstBad]}" apart from the rows above it`);
        await t.shot(page, `menu-${layout}`);

        // Ending is two deliberate taps, and the second one names the listing.
        await page.getByRole("menuitem", { name: /^End listing on eBay/ }).click();
        await page.waitForTimeout(300);
        const dialog = page.locator("[role=dialog], [role=alertdialog]").last();
        const words = (await dialog.textContent().catch(() => "")) || "";
        t.expect(words.includes(name.slice(0, 30)), `${layout}: the End dialog does not name "${name}"`);
        await dialog.getByRole("button", { name: "Cancel" }).click();
        await page.waitForTimeout(250);
        t.expect(!requests.some((r) => r.path.startsWith("/api/ebay/end-listing")),
          `${layout}: the listing was ended without the dialog's yes`);
      }
    },
  },
  {
    name: "ticking a listing takes the whole 48px corner and brings up the selection bar",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openManage(t, { api: store(t, { live: 12, drafts: 2 }) });
      const tick = await page.evaluate(() => {
        const box = document.querySelector('main input[type=checkbox][aria-label^="Select \\""]');
        const label = box?.closest("label");
        if (!label) return null;
        const r = label.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height, name: box.getAttribute("aria-label") };
      });
      t.expect(tick, "no tick on the first card");
      if (!tick) return;
      t.expect(tick.w >= 47.5 && tick.h >= 47.5, `the tick's tap area is ${Math.round(tick.w)}x${Math.round(tick.h)}`);
      // A thumb lands near the corner, not on the 20px box.
      await page.touchscreen.tap(tick.x + 5, tick.y + tick.h - 5);
      await page.waitForTimeout(400);
      const after = await page.evaluate((n) => ({
        ticked: [...document.querySelectorAll("main input[type=checkbox]")]
          .find((box) => box.getAttribute("aria-label") === n)?.checked,
        bar: [...document.querySelectorAll("main label")].some((l) => /^Select all/.test(l.textContent.trim())
          && l.getBoundingClientRect().height > 1),
        opened: document.documentElement.getAttribute("data-nav") === "hidden",
      }), tick.name);
      t.expect(!after.opened, "the tap opened the listing instead of ticking it");
      t.expect(after.ticked, "the tap near the tick's corner did not tick it");
      t.expect(after.bar, "no selection bar after ticking a listing");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "selecting makes Manage scroll sideways");
      t.none(await tapProblems(page), "card controls that cannot be tapped cleanly while selecting");
      await t.shot(page, "selecting");
    },
  },
  {
    name: "at 200% text a listing row still fits, and its tick and menu stay in reach",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openManage(t, { api: store(t, { live: 3, drafts: 1 }), textScale: 2 });
      const g = await page.evaluate(cardsNow);
      t.expect(g.layout === "list", `Manage at 200% shows the ${g.layout}`);
      t.none(g.cards.filter((c) => c.cut).map((c) => c.name), "cards wider than themselves at 200%");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "Manage scrolls sideways at 200%");
      t.none(await tapProblems(page), "controls that cannot be tapped cleanly at 200%");
      const trigger = page.locator('main button[aria-label^="More actions:"]').first();
      await trigger.click();
      await page.waitForTimeout(250);
      const m = await page.evaluate(menuNow);
      t.expect(m && m.left >= 0 && m.right <= t.screen.width,
        `the menu at 200% spans ${m ? `${Math.round(m.left)}–${Math.round(m.right)}` : "nothing"}`);
      await t.shot(page, "200-percent");
    },
  },
  {
    name: "the tabs are finger-tall, say what they hold, and fade where more are off-screen",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      // One listing that has ended, so Inactive holds something: over an
      // empty Inactive its empty state says it instead (the leg above).
      const api = store(t, { live: 60, drafts: 2 });
      const records = api["/api/listings"].listings;
      const ended = { ...records.find((r) => r.status === "published"), id: "e1", status: "ended",
        updated_at: new Date(Date.now() - 2 * 86400e3).toISOString() };
      records.push(ended);
      api["/api/listings/e1"] = ended;
      const { page } = await openManage(t, { api });
      const row = await page.evaluate(() => {
        const el = document.querySelector("[data-tabs-row]");
        if (!el) return null;
        const style = getComputedStyle(el);
        const mask = style.maskImage || style.webkitMaskImage || "none";
        return {
          overflows: el.scrollWidth > el.clientWidth + 1,
          mask,
          pills: [...el.querySelectorAll("button[aria-pressed]")].map((b) => ({
            name: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height),
            says: (b.getAttribute("aria-describedby") || "").split(/\s+/)
              .map((id) => document.getElementById(id)?.textContent || "").join(" ").trim(),
          })),
          segments: [...document.querySelectorAll('main [role=group][aria-label="Manage"] button')]
            .map((b) => ({ name: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height) })),
        };
      });
      t.expect(row, "no tabs row");
      if (!row) return;
      t.none(row.pills.filter((p) => p.h < 47.5).map((p) => `${p.name}: ${p.h}px`), "tab pills under 48px");
      t.none(row.segments.filter((p) => p.h < 47.5).map((p) => `${p.name}: ${p.h}px`),
        "Listings / Sales under 48px");
      t.none(row.pills.filter((p) => p.says.length < 20).map((p) => p.name), "tabs that do not say what they hold");
      t.expect(!row.overflows || row.mask !== "none", "the tabs row runs off the screen with no fade");
      // On a phone the Inactive tab says what it does with what is on it.
      await page.locator("[data-tabs-row] button[aria-pressed]", { hasText: /^Inactive/ }).click();
      await page.waitForTimeout(300);
      t.expect(await page.locator("main p", { hasText: "we clear it out after a month" }).isVisible(),
        "the Inactive tab does not say it clears itself out");
      t.none(await t.axe(page, { include: ["[data-tabs-row]"] }), "axe, tabs row");
      await t.shot(page, "tabs");
    },
  },
  {
    name: "a store of 300 opens on forty listings and brings in more as the seller scrolls",
    devices: ["iphone"],
    async run(t) {
      const { page } = await openManage(t, { api: store(t, { live: 300 }) });
      const first = await page.evaluate(() => ({
        count: document.querySelectorAll("main [data-listing-open]").length,
        says: document.querySelector("main")?.textContent.includes("40 of 300 shown"),
      }));
      t.expect(first.count === 40, `${first.count} cards drawn at first, not 40`);
      t.expect(first.says, "nothing says how many of the 300 are showing");
      const more = page.getByRole("button", { name: "Show more listings" });
      t.expect(await more.count() === 1, "no Show more for a keyboard or a screen reader");
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(900);
      const later = await page.evaluate(() => document.querySelectorAll("main [data-listing-open]").length);
      t.expect(later >= 80, `${later} cards after scrolling to the end of the first forty`);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "Manage scrolls sideways");
      await t.shot(page, "300-scrolled");
    },
  },
  {
    name: "a desktop keeps its grid, its header buttons, the view toggle and the cards' own buttons",
    devices: ["desktop"],
    async run(t) {
      const { page } = await t.open({ api: store(t, { live: 12, drafts: 2 }) });
      await page.locator("aside nav button", { hasText: /^Manage$/ }).first().click();
      await page.waitForTimeout(700);
      const desk = await page.evaluate(() => {
        const seen = (el) => !!el && el.getBoundingClientRect().height > 1;
        const btn = (re) => [...document.querySelectorAll("main button")].find((b) => re.test(b.textContent.trim()));
        return {
          heading: seen([...document.querySelectorAll("main h1")].find((h) => /Manage/.test(h.textContent))),
          sync: seen(btn(/^Sync with eBay$/)),
          toggle: seen(document.querySelector('main button[aria-label="Grid view"]'))
            && seen(document.querySelector('main button[aria-label="List view"]')),
          phoneMenus: [...document.querySelectorAll('main button[aria-label^="More actions:"]')].filter(seen).length,
          ends: [...document.querySelectorAll('main button[aria-label="End listing on eBay"]')].filter(seen).length,
          pills: [...document.querySelectorAll("[data-tabs-row] button[aria-pressed]")]
            .map((b) => Math.round(b.getBoundingClientRect().height)),
        };
      });
      const g = await page.evaluate(cardsNow);
      t.expect(g.layout === "grid" && g.columns >= 2, `the desktop shows the ${g.layout} in ${g.columns} column(s)`);
      t.expect(desk.heading, "the page heading is gone from the desktop");
      t.expect(desk.sync, "Sync with eBay left the desktop header");
      t.expect(desk.toggle, "the grid / list toggle left the desktop");
      t.expect(desk.phoneMenus === 0, `${desk.phoneMenus} phone ⋯ menus show on the desktop`);
      t.expect(desk.ends >= 1, "the cards lost their own End buttons on the desktop");
      t.expect(desk.pills.every((h) => h < 40), `the desktop's tab pills grew: ${desk.pills.join(", ")}px`);
      await t.shot(page, "desktop");
    },
  },
];
