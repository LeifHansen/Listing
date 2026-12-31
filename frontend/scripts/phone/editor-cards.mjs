/* The listing editor's cards, as a thumb and a screen reader meet them on a
 * phone: each section a region named by a heading, every control big enough
 * to hit and named, every box taking 16px text, a missing field said in
 * words, what the AI suggested marked as such, each picker usable with one
 * thumb, and all of it still whole at the largest text size and in the dark.
 * The rules are in views/listing/Section.jsx, cards.jsx and Details.jsx (the
 * listing-editor audit's ED-05, ED-07, ED-08, ED-09, ED-14 and NL-21).
 *
 * Everything is answered by the harness's pretend server: no marketplace is
 * asked anything. */

// A category with required aspects the draft has answered in three ways
// (read off the item, inferred, typed by the seller) and one it has not.
const ASPECTS = [
  { name: "Brand", required: true, mode: "FREE_TEXT", cardinality: "SINGLE", values: ["Levi's", "Wrangler"] },
  { name: "Size", required: true, mode: "SELECTION_ONLY", cardinality: "SINGLE", values: ["30", "32", "34", "36"] },
  { name: "Color", required: true, mode: "FREE_TEXT", cardinality: "SINGLE", values: ["Blue", "Black"] },
  { name: "Fit", required: false, mode: "FREE_TEXT", cardinality: "SINGLE", values: ["Straight", "Slim"] },
  { name: "Features", required: false, mode: "FREE_TEXT", cardinality: "MULTI", values: ["Pockets", "Stretch", "Distressed"] },
  ...["Material", "Rise", "Inseam", "Closure", "Pattern", "Style", "Vintage", "Theme"].map((name) => (
    { name, required: false, mode: "FREE_TEXT", cardinality: "SINGLE", values: [] })),
];

const CONDITIONS = [
  { enum: "NEW_WITH_TAGS", label: "New with tags", descriptors: [] },
  { enum: "USED_EXCELLENT", label: "Pre-owned - Excellent", descriptors: [] },
  { enum: "USED_GOOD", label: "Pre-owned - Good", descriptors: [] },
];

const POLICIES = {
  policies: {
    fulfillment: [
      { id: "fp-1", name: "Ground Advantage", summary: "USPS Ground Advantage · buyer pays", services: ["USPSGroundAdvantage"] },
      { id: "fp-2", name: "Free shipping", summary: "USPS Priority · free", services: ["USPSPriority"] },
    ],
    return: [{ id: "rp-1", name: "30 day returns" }],
    payment: [{ id: "pp-1", name: "Immediate payment" }],
  },
  selected: { fulfillment_policy_id: "fp-1", return_policy_id: "rp-1", payment_policy_id: "pp-1" },
};

const PRICES = {
  checked: true,
  suggestion: { price: 44.99, sold_data: true },
  sources: [
    { label: "Sold on eBay, last 90 days", sold_data: true, estimate: 45, low: 30, high: 60, count: 8,
      sample: [{ title: "Levi's 505 jeans 34x32 medium wash", price: 42, url: "https://example.com/a", condition: "Pre-owned" }],
      search_url: "https://example.com/sold" },
    { label: "Live asking prices on eBay", sold_data: false, estimate: 52, low: 35, high: 70, count: 14,
      sample: [], search_url: "https://example.com/live" },
  ],
};

/** The pretend server with one draft in it, built from `over`. */
function api(t, over = {}, routes = {}) {
  const draft = t.listing(1, {
    ai_confidence: "medium",
    item_specifics: [
      { name: "Brand", value: "Levi's", confidence: "high" },
      { name: "Color", value: "Blue", confidence: "medium" },
      { name: "Fit", value: "Straight", confidence: "" },
    ],
    ...over,
  });
  const record = { id: "d1", status: "draft", updated_at: "2026-08-30T10:00:00Z", title: "Draft 1", listing: draft, conflicts: [] };
  return t.makeApi({
    drafts: 1,
    extra: {
      "/api/listings": { authed: true, db: { configured: true, connected: true }, listings: [record] },
      "/api/listings/d1": record,
      "/api/item-aspects": { aspects: ASPECTS },
      "/api/item-conditions": { conditions: CONDITIONS, checked: true },
      "/api/ebay/policies": POLICIES,
      "/api/ebay/store-categories": { store: true, checked: true, categories: [
        { id: "1", name: "Denim", path: "Denim" }, { id: "2", name: "Vintage", path: "Vintage" }] },
      "/api/price-suggestions": PRICES,
      // The shape backend/services/taxonomy.suggest answers with.
      "/api/category-suggestions": { suggestions: [
        { category_id: "11483", category_name: "Jeans", path: "Clothing > Men > Jeans" },
        { category_id: "57989", category_name: "Pants", path: "Clothing > Men > Pants" }] },
      "/api/prefs": { prefs: { allow_offers: 1, best_offer_auto_accept_pct: 90, best_offer_auto_decline_pct: 70 } },
      ...routes,
    },
  });
}

/** Open the first draft in the editor, with More options open. */
async function openEditor(t, opts = {}) {
  const app = await t.open(opts);
  const { page } = app;
  await t.tab(page, "List");
  await page.getByRole("button", { name: /Review & List/i }).first().evaluate((el) => el.click());
  await page.waitForSelector("section[data-section]", { timeout: 8000 });
  await page.waitForTimeout(900);
  await page.evaluate(() => document.querySelector('#card-more button[aria-expanded="false"]')?.click());
  await page.waitForTimeout(400);
  return app;
}

// The sections this package draws. Photos is the photos package's card.
const CARDS = 'section[data-section]:not([data-section="photos"])';

/** Every control in `scope`, brought into the middle of the band of screen
 *  between the sticky header and the sticky publish bar, one at a time, and
 *  probed where a finger lands: at its centre and `min`/2 out in each
 *  direction. The harness's own probe stops at whatever is on screen, and in
 *  the editor that is mostly the header and the bar passing over the page --
 *  not a defect, a scroll away from clear. */
async function tapProblems(page, scope, { min = 48, ignore = null } = {}) {
  return page.evaluate(async ([sc, mn, ign]) => {
    const CONTROLS = "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=option], [role=slider]";
    const shown = (el) => {
      if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1.5 && r.height > 1.5;
    };
    const say = (el) => (el ? `<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40)}"` : "nothing");
    const reaches = (el, x, y) => {
      const hit = document.elementFromPoint(x, y);
      if (!hit) return { ok: false, hit };
      if (el === hit || el.contains(hit)) return { ok: true, hit };
      const label = hit.closest("label");
      if (label && (label.control === el || label.contains(el))) return { ok: true, hit };
      return { ok: false, hit };
    };
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const pinned = (n) => n && ["sticky", "fixed"].includes(getComputedStyle(n).position);
    const band = () => {
      const head = document.querySelector(".flow-header");
      const bar = document.querySelector("[data-publish-bar]");
      const top = pinned(head) ? head.getBoundingClientRect().bottom : 0;
      const bottom = pinned(bar) ? bar.getBoundingClientRect().top : innerHeight;
      return { top, bottom };
    };
    const out = [];
    for (const root of document.querySelectorAll(sc)) {
      for (const el of root.querySelectorAll(CONTROLS)) {
        if (!shown(el) || el.disabled || (ign && el.closest(ign))) continue;
        // A link inside a sentence is exempt (WCAG 2.5.8, "inline").
        if (el.tagName === "A" && getComputedStyle(el).display.startsWith("inline")
            && el.parentElement.textContent.trim().length > el.textContent.trim().length + 8) continue;
        el.scrollIntoView({ block: "center", inline: "nearest" });
        await frame();
        const b = band();
        const mid = el.getBoundingClientRect();
        window.scrollBy(0, (mid.top + mid.height / 2) - (b.top + b.bottom) / 2);
        await frame();
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const half = mn / 2 - 1;
        const missed = [];
        for (const [dx, dy, side] of [[0, 0, "centre"], [-half, 0, "left"], [half, 0, "right"], [0, -half, "above"], [0, half, "below"]]) {
          const x = cx + dx;
          const y = cy + dy;
          if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) continue;
          const at = reaches(el, x, y);
          if (!at.ok) missed.push(`${side}: ${say(at.hit)}`);
        }
        if (missed.length) out.push(`${say(el)} ${Math.round(r.width)}x${Math.round(r.height)} — ${missed.join("; ")}`);
      }
    }
    return out;
  }, [scope, min, ignore]);
}

/** Send the seller to a blocker the way the publish bar does: its own chip
 *  for the field, or a "Fix N things" list with a row for it. */
async function followBlocker(page, label) {
  const first = await page.evaluate((l) => {
    const bar = document.querySelector("[data-publish-bar]");
    if (!bar) return "there is no publish bar";
    const buttons = [...bar.querySelectorAll("button")];
    const chip = buttons.find((b) => b.textContent.trim().startsWith(l));
    if (chip) { chip.click(); return "done"; }
    const list = buttons.find((b) => /^Fix \d+/i.test(b.textContent.trim()));
    if (list) { list.click(); return "list"; }
    return `the publish bar has no way to the ${l} blocker`;
  }, label);
  if (first === "list") {
    await page.waitForTimeout(400);
    const row = await page.evaluate((l) => {
      const hit = [...document.querySelectorAll("button")]
        .find((b) => !b.closest("section[data-section]") && b.textContent.trim().startsWith(l));
      if (!hit) return `the fix list has no row for ${l}`;
      hit.click();
      return "done";
    }, label);
    if (row !== "done") return row;
  } else if (first !== "done") {
    return first;
  }
  await page.waitForTimeout(1100);
  return null;
}

/** Where the focused element is, against the band of screen between the
 *  sticky header and the sticky publish bar. */
async function focusInBand(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    const pinned = (n) => n && ["sticky", "fixed"].includes(getComputedStyle(n).position);
    const head = document.querySelector(".flow-header");
    const bar = document.querySelector("[data-publish-bar]");
    const top = pinned(head) ? head.getBoundingClientRect().bottom : 0;
    const bottom = pinned(bar) ? bar.getBoundingClientRect().top : innerHeight;
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      name: el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.id || "",
      section: el.closest("section[data-section]")?.getAttribute("data-section") || null,
      inBand: r.top >= top - 1 && r.bottom <= bottom + 1,
      at: `${Math.round(r.top)}–${Math.round(r.bottom)} in ${Math.round(top)}–${Math.round(bottom)}`,
    };
  });
}

// Puts the first match just under the sticky header, so a shot shows the
// thing it is named for: the page's own scroll padding leaves the top of
// whatever is scrolled to underneath the header.
async function underHeader(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return;
    const below = document.querySelector(".flow-header")?.getBoundingClientRect().bottom || 0;
    el.style.scrollMarginTop = `${Math.round(below + 8)}px`;
    el.scrollIntoView({ block: "start" });
    el.style.scrollMarginTop = "";
  }, selector);
  await page.waitForTimeout(150);
}

/** Screenshot each card, its heading just under the header. */
async function shootCards(t, page, prefix) {
  const ids = await page.evaluate((sc) => [...document.querySelectorAll(sc)].map((s) => s.getAttribute("data-section")), CARDS);
  for (const id of ids) {
    await underHeader(page, `section[data-section="${id}"]`);
    await t.shot(page, `${prefix}-${id}`);
  }
}

// The page is wider than the phone. The harness's own check compares the
// page with innerWidth, which a phone browser widens to fit what sticks
// out: at 200% text the third selling format ran 39px off a 390px screen
// and innerWidth simply became 429. The screen's width is what a seller
// has, so that is the measure here.
async function widerThanScreen(page) {
  const own = await page.evaluate(() => window.__phone.overflow());
  if (own) return own;
  const width = page.viewportSize().width;
  return page.evaluate((w) => {
    const scrollWidth = document.documentElement.scrollWidth;
    if (scrollWidth <= w + 1) return null;
    const culprits = [...document.querySelectorAll("body *")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > w + 1; })
      .sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent || "").trim().slice(0, 30)}" ends at ${Math.round(el.getBoundingClientRect().right)}`);
    return { scrollWidth, screen: w, culprits };
  }, width);
}

// Words a seller cannot read whole at a large text size, two ways: a
// control that runs past the edge of a box that clips it, and a word
// split across two lines (a heading squeezed beside its pill broke
// "Price" into "Pri" and "ce"). A check of the element's own overflow
// sees neither: its box is whole, and it is the container that cuts it
// or the line that breaks inside the word.
function unreadable(scope) {
  const out = [];
  const controls = [...document.querySelectorAll(
    `${scope} h2, ${scope} h3, ${scope} button, ${scope} label, ${scope} select, ${scope} input`,
  )].filter((el) => el.getBoundingClientRect().width > 0);
  const say = (el) => `"${(el.textContent || el.getAttribute("aria-label") || el.value || el.tagName).trim().slice(0, 40)}"`;
  for (const el of controls) {
    const r = el.getBoundingClientRect();
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      if (getComputedStyle(a).overflowX === "visible") continue;
      const c = a.getBoundingClientRect();
      if (r.right > c.right + 1 || r.left < c.left - 1) {
        out.push(`${say(el)} runs ${Math.round(Math.max(r.right - c.right, c.left - r.left))}px past the edge that cuts it off`);
      }
      break;
    }
    if (el.matches("select, input")) continue;
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      for (const m of n.data.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const lines = new Set([...range.getClientRects()].filter((x) => x.width > 0).map((x) => Math.round(x.top)));
        if (lines.size > 1) out.push(`"${m[0]}" in ${say(el)} is split across lines`);
      }
    }
  }
  return [...new Set(out)];
}

export const legs = [
  {
    // The record's word that the last publish was never confirmed (the
    // server's attempt ledger, copied onto the listing). The bar's one big
    // button asks eBay about it instead of publishing, and what eBay said
    // lands in the panel over the bar -- all of it a finger wide at 320px.
    name: "a draft whose publish was never confirmed: the bar asks eBay instead of publishing",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const doubt = { ebay: { attempt_state: "unknown", attempt_id: "att-1" } };
      const sent = { checks: 0, publishes: 0 };
      const { page } = await openEditor(t, {
        api: api(t, { marketplaces: doubt }, {
          "/api/listings/d1/reconcile": () => {
            sent.checks += 1;
            return { body: {
              marketplace: "ebay", state: "unknown", lookup: "early", retry_after: 90,
              published: false, status: "draft",
              message: "eBay doesn't show this listing yet, but a new listing can take a "
                + "couple of minutes to appear. Check again shortly — don't publish it again yet.",
              listing: t.listing(1, { marketplaces: doubt }) } };
          },
          "/api/publish": () => { sent.publishes += 1; return { body: { published: true } }; },
        }),
      });
      const BAR = "[data-publish-bar]";
      const said = await page.locator(BAR).textContent();
      t.expect(/Not confirmed yet/.test(said), `the bar says "${said.slice(0, 80)}"`);
      const labels = await page.locator(`${BAR} button`).allTextContents();
      t.expect(!labels.some((l) => /^Publish( Live)?$/.test(l.trim())),
        "the bar offers Publish over a publish that was never confirmed");
      t.expect(labels.some((l) => l.trim() === "Check again"), "the bar has no Check again");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the bar pushes the page sideways");
      t.none(await page.evaluate((sel) => window.__phone.tapTargets({ scope: sel }), BAR),
        "bar controls too small to tap");
      t.none(await t.axe(page, { include: BAR }), "accessibility problems on the bar");
      await t.shot(page, "never-confirmed-bar");

      await page.locator(BAR).getByRole("button", { name: "Check again", exact: true }).tap();
      await page.waitForFunction(() => /Still not confirmed/.test(
        document.querySelector("[data-publish-result]")?.textContent || ""), null, { timeout: 8000 });
      await page.waitForTimeout(400);   // the panel's entrance
      t.expect(sent.checks === 1, `Check again asked ${sent.checks} times`);
      t.expect(sent.publishes === 0, "Check again sent a publish");
      const panel = await page.locator("[data-publish-result]").textContent();
      t.expect(/doesn't show this listing yet/.test(panel), "the panel does not say what eBay answered");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the answer pushes the page sideways");
      t.none(await page.evaluate((sel) => window.__phone.tapTargets({ scope: sel }), BAR),
        "controls under the answer too small to tap");
      t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), BAR),
        "the answer's text too small to read");
      await t.shot(page, "never-confirmed-answer");
    },
  },

  {
    name: "each card is a region named by a heading a phone can read",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openEditor(t, { api: api(t) });
      const cards = await page.evaluate((sc) => [...document.querySelectorAll(sc)].map((s) => {
        const named = document.getElementById(s.getAttribute("aria-labelledby") || "");
        const h = named?.closest("h2, h3");
        // The size of the words the heading shows: in a section that
        // folds, the h2 holds the button and the title is a span in it.
        return {
          id: s.getAttribute("data-section"),
          heading: h ? h.tagName.toLowerCase() : null,
          text: (named?.textContent || "").trim(),
          px: named ? parseFloat(getComputedStyle(named).fontSize) : 0,
          cut: named ? named.scrollWidth > named.clientWidth + 1 : false,
        };
      }), CARDS);
      t.expect(cards.length >= 6, `only ${cards.length} cards on the page`);
      for (const c of cards) {
        t.expect(c.heading === "h2", `${c.id} is named by ${c.heading || "no heading"}`);
        t.expect(c.text.length > 0, `${c.id}'s heading is empty`);
        t.expect(c.px >= 18, `${c.id}'s heading is ${c.px}px on a phone`);
        t.expect(!c.cut, `${c.id}'s heading is cut off`);
      }
      const over = await widerThanScreen(page);
      t.expect(!over, `the editor is wider than the screen: ${JSON.stringify(over)}`);
      t.none(await t.axe(page, { include: [CARDS] }), "axe, the cards");
      await shootCards(t, page, "cards");
    },
  },
  {
    name: "every control in the cards is finger-sized and named, and every box takes 16px text",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openEditor(t, { api: api(t) });
      // Open what is shut by default, so its controls are measured too.
      await page.evaluate(() => document.querySelector("[data-section=\"specifics\"] [data-chip=\"Features\"]")?.click());
      await page.waitForTimeout(300);
      t.none(await tapProblems(page, CARDS), "controls a thumb cannot hit cleanly");
      t.none(await page.evaluate((sc) => [...document.querySelectorAll(sc)]
        .flatMap((s) => window.__phone.unnamed({ scope: `#${s.id}` })), CARDS), "controls with no name");
      t.none(await page.evaluate((sc) => [...document.querySelectorAll(sc)]
        .flatMap((s) => window.__phone.smallText({ scope: `#${s.id}` })), CARDS), "text too small, or boxes under 16px");
    },
  },
  {
    name: "a missing required field says what to do in words, and its blocker lands the caret in it",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openEditor(t, {
        api: api(t, { price: null, package_weight_lb: "", package_weight_oz: "", ai_confidence: "" }),
      });
      const words = await page.evaluate(() => [...document.querySelectorAll("[data-field-problem]")]
        .filter((p) => p.getBoundingClientRect().height > 0)
        .map((p) => ({ section: p.closest("section[data-section]")?.getAttribute("data-section"), text: p.textContent.trim(), icon: !!p.querySelector("svg") })));
      const said = (id, text) => words.find((w) => w.section === id && w.text.includes(text));
      t.expect(said("price", "Enter the price you're asking"), `the price says nothing in words: ${JSON.stringify(words)}`);
      t.expect(said("shipping", "Enter the package weight"), `the weight says nothing in words: ${JSON.stringify(words)}`);
      t.expect(words.every((w) => w.icon), "a problem shown by colour and words but no icon");
      t.none(await t.axe(page, { include: ["[data-field-problem]"] }), "axe, the problem words");

      const blocked = await followBlocker(page, "Price");
      t.expect(!blocked, blocked || "");
      if (!blocked) {
        const at = await focusInBand(page);
        t.expect(at.section === "price" && ["input", "select"].includes(at.tag),
          `the caret went to ${at.tag} "${at.name}" in ${at.section}, not the price`);
        t.expect(at.inBand, `the price box is under the header or the publish bar (${at.at})`);
        await t.shot(page, "price-after-blocker");
      }
    },
  },
  {
    name: "what the AI suggested is marked until the seller checks it",
    devices: ["iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openEditor(t, { api: api(t) });
      const marks = await page.evaluate(() => [...document.querySelectorAll("[data-ai-suggested]")]
        .map((m) => m.getAttribute("data-ai-suggested")));
      for (const field of ["title", "condition", "category", "price"]) {
        t.expect(marks.includes(field), `the ${field} is not marked as the AI's (marked: ${marks.join(", ")})`);
      }
      await underHeader(page, '[data-section="title"]');
      await t.shot(page, "title-marked");
      await page.locator('[data-ai-suggested="title"] button').click();
      await page.waitForTimeout(300);
      const after = await page.evaluate(() => ({
        gone: !document.querySelector('[data-ai-suggested="title"]'),
        said: document.querySelector('[data-ai-checked="title"]')?.textContent || "",
        focused: document.activeElement?.getAttribute("data-ai-checked") || null,
      }));
      t.expect(after.gone, "the title is still marked after Looks right");
      t.expect(after.said.includes("You checked the title"), `nothing says it was checked: "${after.said}"`);
      t.expect(after.focused === "title", "focus was dropped when the button went");
      const chips = await page.evaluate(() => [...document.querySelectorAll("[data-chip]")]
        .map((c) => c.getAttribute("aria-label")));
      t.expect(chips.some((n) => /inferred by the AI/.test(n)), `no chip says the AI inferred it: ${chips.join(" | ")}`);
      t.expect(chips[0]?.startsWith("Size"), `the empty required Size is not the first chip: ${chips[0]}`);
      await underHeader(page, '[data-section="specifics"]');
      await t.shot(page, "specifics");
    },
  },
  {
    name: "each picker opens to something one thumb can use",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openEditor(t, { api: api(t) });
      const box = (sel) => page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { h: r.height, px: parseFloat(getComputedStyle(el).fontSize) };
      }, sel);
      const fits = (b, what) => {
        t.expect(b, `${what} is not on the page`);
        if (b) t.expect(b.h >= 47.5 && b.px >= 15.99, `${what} is ${Math.round(b.h)}px tall with ${b.px}px text`);
      };

      fits(await box('[data-section="condition"] select'), "the condition picker");

      await page.evaluate(() => document.querySelector('[data-shipping-line] button[aria-expanded]').click());
      await page.waitForTimeout(300);
      fits(await box("[data-shipping-line] select"), "the shipping policy picker");
      await underHeader(page, "[data-shipping-line]");
      await t.shot(page, "shipping-open");

      fits(await box('[data-section="more"] select[aria-label="Store category"]'), "the store category picker");

      await page.evaluate(() => document.querySelector("button[data-category-line]").click());
      await page.waitForTimeout(400);
      fits(await box('[data-section="category"] input'), "the category search box");
      await underHeader(page, '[data-section="category"]');
      await t.shot(page, "category-open");

      const check = page.getByRole("button", { name: /Check market price/i });
      if (await check.count()) {
        await check.first().click();
        await page.waitForTimeout(600);
      }
      const rows = await page.evaluate(() => [...document.querySelectorAll("[data-comp-row]")]
        .map((r) => Math.round(r.getBoundingClientRect().height)));
      t.expect(rows.length > 0, "the comparable prices did not open");
      t.expect(rows.every((h) => h >= 48), `comparable rows are ${rows.join(", ")}px tall`);
      await underHeader(page, "[data-comp-row]");
      await t.shot(page, "comps-open");

      await page.evaluate(() => document.querySelector('[data-chip="Size"]').click());
      await page.waitForTimeout(300);
      fits(await box("[data-chip-editor] select"), "the Size picker in the chip editor");
      t.none(await tapProblems(page, "[data-chip-editor]"), "chip editor controls a thumb cannot hit");
      t.none(await tapProblems(page, '[data-section="price"] [role="group"]'), "format buttons a thumb cannot hit");
      await underHeader(page, '[data-section="price"] [role="group"]');
      await t.shot(page, "formats");
    },
  },
  {
    name: "at the largest text size the cards still fit, and nothing in them is cut off",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openEditor(t, { api: api(t, { price: null }), textScale: 2 });
      const over = await widerThanScreen(page);
      t.expect(!over, `the editor is wider than the screen at 200% text: ${JSON.stringify(over)}`);
      const cut = await page.evaluate((sc) => [...document.querySelectorAll(`${sc} h2, ${sc} button, ${sc} label`)]
        .filter((el) => el.getBoundingClientRect().width > 0 && !el.closest("[data-chip]")
          && getComputedStyle(el).overflow !== "visible" && el.scrollWidth > el.clientWidth + 1)
        .map((el) => `"${el.textContent.trim().slice(0, 40)}" ${el.scrollWidth}>${el.clientWidth}`), CARDS);
      t.none(cut, "words cut off at 200% text");
      await page.evaluate(`window.__unreadable = ${unreadable.toString()}`);
      t.none(await page.evaluate((sc) => window.__unreadable(sc), CARDS), "words a seller cannot read whole at 200% text");
      await shootCards(t, page, "text-200");
      await underHeader(page, '[data-section="price"] [role="group"]');
      await t.shot(page, "text-200-formats");
    },
  },
  {
    name: "on a desktop screen the cards keep their layout",
    devices: ["desktop"],
    async run(t) {
      const { page } = await openEditor(t, { api: api(t) });
      const layout = await page.evaluate(() => {
        const formats = [...document.querySelectorAll('[data-section="price"] [role="group"] button')]
          .map((b) => Math.round(b.getBoundingClientRect().top));
        const heading = document.querySelector('[data-section="title"] h2');
        return {
          oneRow: formats.length > 1 && new Set(formats).size === 1,
          headingPx: heading ? parseFloat(getComputedStyle(heading).fontSize) : 0,
        };
      });
      t.expect(layout.oneRow, "the selling formats no longer sit in one row");
      t.expect(layout.headingPx >= 15.5 && layout.headingPx <= 17, `a card heading is ${layout.headingPx}px at desktop size`);
      const over = await widerThanScreen(page);
      t.expect(!over, `the editor is wider than the screen: ${JSON.stringify(over)}`);
      t.none(await t.axe(page, { include: [CARDS] }), "axe, the cards");
      await t.shot(page, "desktop");
    },
  },
];
