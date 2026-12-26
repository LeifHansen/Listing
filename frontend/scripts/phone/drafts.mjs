/* The drafts grid on the List tab, as a seller reviewing a batch meets it on
 * a phone: the cards, the controls under each card (category, format, price,
 * shipping), the selection bar, a card held still while it is published, and
 * what a card says when something did not work.
 *
 * The card face itself (photo, title, tick, corner icons) is ListingCard's
 * and is checked in manage.mjs; the size checks here are scoped to what the
 * grid adds under it ([data-draft-controls]) and skip the face
 * ([data-draft-card-face]). The rules being held are in DraftsStrip.jsx and
 * draftPatches.js.
 */

const GRID = "[data-drafts-grid]";
const FACE = "[data-draft-card-face]";
const BAR = "[data-drafts-bar]";
const CARD = (id) => `[data-draft-card="${id}"]`;
const CONTROLS = (id) => `${CARD(id)} [data-draft-controls]`;
const PHONES = ["se", "android", "iphone", "max"];

// What eBay's market says, when the seller asks for a price.
const MARKET = {
  query: "Levi's vintage 501", checked: true,
  sources: [{ label: "Live asking prices on eBay", estimate: 40, low: 30, high: 55, count: 30 }],
  suggestion: { price: 39.99, low: 30, high: 55, count: 30, sold_data: false,
                basis: "Live asking prices on eBay · Median — typical market price" },
};

/* A pretend store whose drafts can be published. The harness's own drafts
   have no photo, which blocks Publish, so these carry one. The records answer
   GET and PATCH, and every PATCH, save and publish is written down in `log`
   in the order it arrived. `holdPublishes()` makes each publish wait until
   `release()`, to catch a card mid-flight; `refusePatches` makes a PATCH fail
   the way a busy server does. */
function store(t, { drafts = 3, over = () => ({}), publish = null, check = null } = {}) {
  const records = Array.from({ length: drafts }, (_, k) => ({
    id: `d${k + 1}`, status: "draft", title: `Draft ${k + 1}`, conflicts: [],
    // Newest first is the grid's order: d1 at the top.
    updated_at: new Date(Date.UTC(2026, 7, 30, 10, 0, 0) - k * 60000).toISOString(),
    listing: t.listing(k + 1, { images: ["a.jpg"], image_urls: ["/media/a.jpg"], ...over(k + 1) }),
  }));
  const s = { records, log: [], refusePatches: false, held: false, waiting: [] };
  s.holdPublishes = () => { s.held = true; };
  s.release = () => { s.held = false; s.waiting.splice(0).forEach((go) => go()); };
  s.sent = (kind) => s.log.filter((e) => e.kind === kind);
  const extra = {
    "/api/listings": ({ method, path, body }) => {
      const id = path.split("/")[3];
      if (!id) {
        return { body: { authed: true, db: { configured: true, connected: true }, listings: records } };
      }
      const rec = records.find((r) => r.id === id);
      if (!rec) return { status: 404, body: { detail: "Not found." } };
      // "Check again" (POST /api/listings/{id}/reconcile): `check(rec)`
      // answers, and may settle the record the way the server would.
      if (method === "POST" && path.endsWith("/reconcile")) {
        s.log.push({ kind: "check", id });
        const said = check ? check(rec) : { state: "unknown" };
        return { body: { ...said, listing: rec.listing, status: rec.status } };
      }
      if (method === "PATCH") {
        s.log.push({ kind: "patch", id, body });
        if (s.refusePatches) {
          return { status: 503, body: { detail: "The database is busy — try again in a moment." } };
        }
        rec.listing = { ...rec.listing, ...body };
        return { body: { ok: true } };
      }
      return { body: rec };
    },
    "/api/save/": ({ path, body }) => {
      s.log.push({ kind: "save", id: path.split("/")[3], body });
      return { body: { ok: true } };
    },
    "/api/publish": async ({ body }) => {
      s.log.push({ kind: "publish", id: body?.session_id, body });
      if (s.held) await new Promise((go) => s.waiting.push(go));
      const answer = publish ? publish(body) : { published: true, listing_id: "110000000001",
                                                  message: "Published! It's live now." };
      const rec = records.find((r) => r.id === body?.session_id);
      if (rec && answer.published) rec.status = "published";
      return { body: answer };
    },
    "/api/ebay/policies": {
      policies: { fulfillment: [
        { id: "fp-1", name: "Standard shipping", summary: "USPS Ground Advantage" },
        { id: "fp-2", name: "Free shipping", summary: "Free, 2-5 days" },
      ] },
      selected: { fulfillment_policy_id: "fp-1" },
    },
    "/api/category-suggestions": { suggestions: [
      { category_id: "11483", path: "Clothing, Shoes & Accessories > Men > Men's Clothing > Jeans" },
      { category_id: "57989", path: "Clothing, Shoes & Accessories > Men > Men's Clothing > Pants" },
      { category_id: "15687", path: "Clothing, Shoes & Accessories > Men > Men's Clothing > Shirts" },
    ] },
    "/api/price-suggestions": MARKET,
  };
  s.api = t.makeApi({ drafts: 0, extra });
  return s;
}

async function openList(t, api, opts = {}) {
  const app = await t.open({ api, ...opts });
  await t.tab(app.page, "List");
  await app.page.waitForSelector(GRID, { timeout: 8000 });
  await app.page.waitForTimeout(300);
  return app;
}

// Scroll so this element sits a third of the way down the screen.
async function bringIntoView(page, selector) {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`Nothing on the page matches ${sel}`);
    const r = el.getBoundingClientRect();
    window.scrollBy(0, r.top - innerHeight / 3);
  }, selector);
  await page.waitForTimeout(250);
}

// The px the app bar and status bar take at the top (--top-chrome).
const topChrome = (page) => page.evaluate(() => {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;top:var(--top-chrome);left:0;width:1px;height:1px";
  document.body.appendChild(probe);
  const top = probe.getBoundingClientRect().top;
  probe.remove();
  return top;
});

// The confirm dialog's buttons may arm a beat after it opens (a double tap
// must not confirm it), so wait for that before answering.
async function answer(page, name) {
  const dialog = page.getByRole("dialog");
  await dialog.waitFor({ timeout: 5000 });
  await page.waitForTimeout(700);
  await dialog.getByRole("button", { name, exact: true }).tap();
  await page.waitForTimeout(300);
}

// Buttons in the open dialog that its panel or the screen cuts off. The
// dialog's buttons sit in one right-aligned row, so a pair of long answers
// pushes the first one off the left edge, where its words cannot be read
// and what is left of it still takes a tap.
const cutOff = (page) => page.evaluate(() => {
  const panel = document.querySelector('[role="dialog"]');
  if (!panel) return ["no dialog is open"];
  const box = panel.getBoundingClientRect();
  const left = Math.max(0, box.left);
  const right = Math.min(innerWidth, box.right);
  return [...panel.querySelectorAll("button")]
    .map((b) => ({ name: b.textContent.trim() || b.getAttribute("aria-label"), r: b.getBoundingClientRect() }))
    .filter(({ r }) => r.width > 0 && (r.left < left - 0.5 || r.right > right + 0.5))
    .map(({ name, r }) => `"${name}" spans ${Math.round(r.left)} to ${Math.round(r.right)}, `
      + `the dialog ${Math.round(left)} to ${Math.round(right)}`);
});

const tick = (page, id) => page.evaluate((sel) => {
  const box = document.querySelector(`${sel} input[type="checkbox"]`);
  if (!box) throw new Error(`No tick box on ${sel}`);
  box.click();
}, CARD(id));

const cardButton = (page, id, name) =>
  page.locator(CARD(id)).getByRole("button", { name, exact: true });

const statusOf = (page, id) => page.evaluate(
  (sel) => document.querySelector(`${sel} [role="status"]`)?.textContent || "", CARD(id));

// Controls too small to tap, or covered. A control whose centre sits in the
// screen's last pixel row is probed outside the screen, where nothing at all
// answers (elementFromPoint is null only there): that is the edge of the
// screen, not a defect, and the next scroll brings it into view.
async function tapProblems(page, opts) {
  const found = await page.evaluate((o) => window.__phone.tapTargets(o), opts);
  return found.filter((p) => p.problem !== "covered by nothing");
}

// The size, naming and text checks for what the grid adds to a card, over
// whatever part of the grid is on screen now.
async function controlsAreUsable(t, page, where) {
  const q = { scope: GRID, ignore: FACE };
  t.none(await tapProblems(page, q), `${where}: controls too small to tap`);
  t.none(await page.evaluate((o) => window.__phone.smallText(o), q), `${where}: text too small to read`);
  t.none(await page.evaluate((o) => window.__phone.unnamed(o), { scope: GRID }), `${where}: controls with no name`);
}

export const legs = [
  {
    name: "the drafts grid fits the screen, and every control it adds to a card is a finger wide",
    devices: PHONES,
    themes: ["light", "dark"],
    async run(t) {
      // One card blocked by a missing price, so its blocker buttons are in
      // the walk too.
      const s = store(t, { drafts: 4, over: (i) => (i === 2 ? { price: null } : {}) });
      const { page } = await openList(t, s.api);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the List tab scrolls sideways");

      // Down the grid a screen at a time, checking what is on screen.
      await bringIntoView(page, GRID);
      await t.shot(page, "grid");
      const bottom = await page.evaluate((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return r.bottom + scrollY;
      }, GRID);
      for (let step = 0; step < 30; step += 1) {
        await controlsAreUsable(t, page, `screen ${step + 1}`);
        const at = await page.evaluate(() => scrollY + innerHeight);
        if (at >= bottom) break;
        await page.evaluate(() => window.scrollBy(0, innerHeight - 180));
        await page.waitForTimeout(200);
      }
      await bringIntoView(page, CONTROLS("d2"));
      await t.shot(page, "blocked-card");
      t.none(await t.axe(page, { include: "[data-draft-controls]" }), "accessibility problems under the cards");
    },
  },

  {
    name: "one draft, six or forty: the grid draws and counts them all, and stays on the screen",
    devices: ["se", "iphone"],
    async run(t) {
      for (const n of [1, 6, 40]) {
        const s = store(t, { drafts: n });
        const { page } = await openList(t, s.api);
        const shown = await page.evaluate(() => ({
          cards: document.querySelectorAll("[data-draft-card]").length,
          heading: [...document.querySelectorAll("h2")].map((h) => h.textContent)
            .find((x) => /^Drafts \(/.test(x)) || "",
        }));
        t.expect(shown.cards === n, `${n} drafts drew ${shown.cards} cards`);
        t.expect(shown.heading === `Drafts (${n})`, `${n} drafts are headed "${shown.heading}"`);
        // The last card's Publish is reachable once scrolled to.
        await page.evaluate((sel) => {
          const b = [...document.querySelectorAll(`${sel} button`)]
            .find((x) => x.textContent.trim() === "Publish");
          b?.setAttribute("data-leg-last", "");
        }, CARD(`d${n}`));
        await bringIntoView(page, "[data-leg-last]");
        const reach = await page.evaluate(() => window.__phone.reachable("[data-leg-last]"));
        t.expect(reach.ok, `with ${n} drafts the last card's Publish can't be tapped: ${reach.why}`);
        t.expect(!(await page.evaluate(() => window.__phone.overflow())),
          `with ${n} drafts the page scrolls sideways`);
        if (n === 40) await t.shot(page, "forty");
      }
    },
  },

  {
    name: "ticking drafts brings a selection bar that stays under the app bar, two rows tall",
    devices: PHONES,
    themes: ["light", "dark"],
    async run(t) {
      const s = store(t, { drafts: 6 });
      const { page } = await openList(t, s.api);
      await bringIntoView(page, CARD("d1"));
      await tick(page, "d1");
      await page.waitForSelector(BAR);
      // Scrolled well into the grid: the bar is pinned under the app bar.
      await page.evaluate(() => window.scrollBy(0, 1400));
      await page.waitForTimeout(400);
      const chrome = await topChrome(page);
      const bar = await page.evaluate((sel) => window.__phone.rect(sel), BAR);
      t.expect(bar.y >= chrome - 0.5 && bar.y <= chrome + 12,
        `the bar is at ${bar.y}px, not just under the app bar (${chrome}px)`);
      // Two rows of 48px controls, and nothing more: it covers the grid.
      t.expect(bar.h <= 112, `the bar is ${bar.h}px tall — more than two rows`);
      t.none(await tapProblems(page, { scope: BAR }), "bar controls too small to tap");
      t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), BAR), "bar text too small to read");
      t.none(await page.evaluate((sel) => window.__phone.unnamed({ scope: sel }), BAR), "bar controls with no name");
      t.none(await t.axe(page, { include: BAR }), "accessibility problems in the bar");
      const publish = await page.locator(BAR).getByRole("button", { name: /^Publish/ }).innerText();
      t.expect(/^Publish\s*\(1\)$/.test(publish.trim()), `the bar's Publish says "${publish}"`);
      await t.shot(page, "bar");

      // Select all from the bar.
      await page.locator(BAR).getByText("Select all").tap();
      await page.waitForTimeout(250);
      const all = await page.locator(BAR).getByRole("button", { name: /^Publish/ }).innerText();
      t.expect(/^Publish\s*\(6\)$/.test(all.trim()), `after Select all the bar's Publish says "${all}"`);
    },
  },

  {
    name: "each quick control on a card opens where a finger can use it, in 16px text",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const s = store(t, { drafts: 2 });
      const { page } = await openList(t, s.api);
      const scope = CONTROLS("d1");
      const check = async (what) => {
        t.none(await tapProblems(page, { scope }), `${what}: controls too small to tap`);
        t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), scope), `${what}: text too small to read`);
        t.none(await page.evaluate((sel) => window.__phone.unnamed({ scope: sel }), scope), `${what}: controls with no name`);
      };
      await bringIntoView(page, scope);
      await check("the card's controls");

      // The category's matches, swapped in where the category line was.
      await page.locator(`${CARD("d1")} [data-draft-field="category"]`).tap();
      await page.waitForSelector(`${CARD("d1")} [aria-label="Pick the right category"] button[aria-pressed]`);
      await bringIntoView(page, `${CARD("d1")} [aria-label="Pick the right category"]`);
      await check("the category matches");
      await t.shot(page, "category-open");
      await page.locator(CARD("d1")).getByRole("button", { name: "Close category picker" }).tap();
      await page.waitForTimeout(200);

      // The market price, on request.
      await page.locator(CARD("d1")).getByRole("button", { name: "Suggest a price" }).tap();
      await page.locator(CARD("d1")).getByRole("button", { name: /Price it at/ }).waitFor();
      await bringIntoView(page, `${CARD("d1")} [data-draft-field="price"]`);
      await check("the price suggestion");
      await t.shot(page, "price-suggestion");

      // The boxes a keyboard comes up for are 16px, so iOS does not zoom.
      const fields = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} input, ${sel} select`)]
        .map((el) => ({ field: el.getAttribute("data-draft-field") || el.getAttribute("aria-label"),
                        px: parseFloat(getComputedStyle(el).fontSize),
                        h: Math.round(el.getBoundingClientRect().height) })), scope);
      t.expect(fields.some((f) => f.field === "fulfillment_policy_id"), "no shipping policy on the card");
      for (const f of fields) {
        t.expect(f.px >= 16, `${f.field} is ${f.px}px text`);
        t.expect(f.h >= 48, `${f.field} is ${f.h}px tall`);
      }
    },
  },

  {
    name: "a blocked card names each blocker as a button that goes to its fix",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const s = store(t, { drafts: 2, over: (i) => (i === 1 ? { price: null, images: [], image_urls: [] } : {}) });
      const { page } = await openList(t, s.api);
      await bringIntoView(page, CONTROLS("d1"));
      const blockers = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} button`)]
        .map((b) => b.textContent.trim()).filter((x) => /(Fix|Open)$/.test(x)), CONTROLS("d1"));
      t.expect(blockers.some((b) => b.startsWith("Photos") && b.endsWith("Open")),
        `no Photos blocker that opens the editor: ${JSON.stringify(blockers)}`);
      t.expect(blockers.some((b) => b.startsWith("Price") && b.endsWith("Fix")),
        `no Price blocker fixed on the card: ${JSON.stringify(blockers)}`);
      t.none(await tapProblems(page, { scope: CONTROLS("d1") }), "blocker buttons too small to tap");
      t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), CONTROLS("d1")), "blocker text too small to read");
      await t.shot(page, "blocked");

      // The price blocker lands in the price box, on screen.
      await page.locator(CONTROLS("d1")).getByRole("button", { name: /^Price/ }).tap();
      await page.waitForTimeout(700);
      const focus = await page.evaluate(() => {
        const el = document.activeElement;
        const r = el.getBoundingClientRect();
        return { field: el.getAttribute("data-draft-field"),
                 card: el.closest("[data-draft-card]")?.getAttribute("data-draft-card"),
                 onScreen: r.top >= 0 && r.bottom <= innerHeight };
      });
      t.expect(focus.field === "price" && focus.card === "d1",
        `the Price blocker went to ${JSON.stringify(focus)}, not d1's price box`);
      t.expect(focus.onScreen, "the price box it went to is off the screen");

      // A blocker the card cannot fix opens the draft in the editor.
      await page.locator(CONTROLS("d1")).getByRole("button", { name: /^Photos/ }).tap();
      await page.waitForTimeout(900);
      t.expect(!(await page.locator(GRID).isVisible()), "the Photos blocker did not open the editor");
    },
  },

  {
    name: "a card being published is held still and says what it is waiting on",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const s = store(t, { drafts: 3 });
      s.holdPublishes();
      const { page } = await openList(t, s.api);

      // One card.
      await bringIntoView(page, CARD("d1"));
      await cardButton(page, "d1", "Publish").tap();
      await answer(page, "Publish live");
      await page.waitForFunction((sel) => /Publishing/.test(
        document.querySelector(`${sel} [role="status"]`)?.textContent || ""), CARD("d1"));
      const held = await page.evaluate(([one, two]) => ({
        face: !!document.querySelector(`${one} [data-draft-card-face][inert]`),
        controls: !!document.querySelector(`${one} [data-draft-controls][inert]`),
        other: !!document.querySelector(`${two} [inert]`),
      }), [CARD("d1"), CARD("d2")]);
      t.expect(held.face && held.controls, `the card being published is not held: ${JSON.stringify(held)}`);
      t.expect(!held.other, "a card that is not being published is held too");
      // A tap on its price box does nothing.
      const box = await page.locator(`${CARD("d1")} [data-draft-field="price"]`).boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(200);
      const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-draft-field") || "");
      t.expect(focused !== "price", "a held card's price box took the focus");
      await t.shot(page, "one-in-flight");
      s.release();
      await page.waitForSelector(CARD("d1"), { state: "detached", timeout: 8000 });

      // A run: the first one publishing, the rest waiting their turn.
      s.holdPublishes();
      await tick(page, "d2");
      await tick(page, "d3");
      await page.locator(BAR).getByRole("button", { name: /^Publish/ }).tap();
      await answer(page, "Publish live");
      await page.waitForFunction((sel) => /Publishing/.test(
        document.querySelector(`${sel} [role="status"]`)?.textContent || ""), CARD("d2"));
      t.expect(/Waiting its turn/.test(await statusOf(page, "d3")),
        `the second card says "${await statusOf(page, "d3")}"`);
      const progress = await page.locator(BAR).getByRole("button", { name: /^Publishing/ }).textContent();
      t.expect(/Publishing 1 of 2/.test(progress), `the bar says "${progress}"`);
      await bringIntoView(page, CARD("d2"));
      await t.shot(page, "run-in-flight");
      s.release();
      await page.waitForSelector(CARD("d3"), { state: "detached", timeout: 10000 });
      t.expect(s.sent("publish").length === 3, `${s.sent("publish").length} publishes were sent, not 3`);
    },
  },

  {
    name: "a price typed on the card is the price that goes live",
    devices: ["se", "iphone"],
    async run(t) {
      const s = store(t, { drafts: 1 });
      const { page } = await openList(t, s.api);
      const box = page.locator(`${CARD("d1")} [data-draft-field="price"]`);
      await bringIntoView(page, CONTROLS("d1"));
      await box.tap();
      await box.fill("120");
      // Straight from the box to Publish, the way a thumb does it.
      await cardButton(page, "d1", "Publish").tap();
      await page.getByRole("dialog").waitFor();
      const asked = await page.getByRole("dialog").textContent();
      t.expect(asked.includes("$120.00"), `the confirm does not say $120.00: "${asked}"`);
      await answer(page, "Publish live");
      await page.waitForSelector(CARD("d1"), { state: "detached", timeout: 8000 });
      const order = s.log.map((e) => e.kind);
      const sent = s.sent("publish")[0]?.body?.listing?.price;
      t.expect(sent === 120, `the publish carried ${sent}, not the 120 typed`);
      t.expect(order.indexOf("patch") > -1 && order.indexOf("patch") < order.indexOf("publish"),
        `the card's save did not land before the publish: ${order.join(", ")}`);
    },
  },

  {
    name: "a price the server refused goes back to the saved one, and the card says so",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    allowErrors: true,   // the refused PATCH is a 503, which the browser logs
    async run(t) {
      const s = store(t, { drafts: 2 });
      s.refusePatches = true;
      const { page } = await openList(t, s.api);
      const box = page.locator(`${CARD("d1")} [data-draft-field="price"]`);
      await bringIntoView(page, CONTROLS("d1"));
      await box.tap();
      await box.fill("60");
      await page.locator("h2", { hasText: /^Drafts \(/ }).tap();
      const note = page.locator(CONTROLS("d1")).getByRole("alert");
      await note.waitFor({ timeout: 5000 });
      const said = await note.textContent();
      t.expect(said.includes("Not saved: price $60.00"), `the note says "${said}"`);
      t.expect(said.includes("The database is busy"), "the note does not give the server's reason");
      t.expect((await box.inputValue()) === "46", `the box shows ${await box.inputValue()}, not the saved 46`);
      await bringIntoView(page, `${CONTROLS("d1")} [role="alert"]`);
      t.none(await tapProblems(page, { scope: CONTROLS("d1") }), "Retry and Discard too small to tap");
      t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), CONTROLS("d1")), "the note is too small to read");
      t.none(await t.axe(page, { include: CONTROLS("d1") }), "accessibility problems in the note");
      await t.shot(page, "not-saved");

      s.refusePatches = false;
      await note.getByRole("button", { name: "Retry" }).tap();
      await note.waitFor({ state: "detached", timeout: 5000 });
      const shows = await page.waitForFunction((sel) => document.querySelector(sel)?.value === "60",
        `${CARD("d1")} [data-draft-field="price"]`, { timeout: 5000 }).then(() => "60", () => box.inputValue());
      t.expect(shows === "60", `after Retry the box shows ${shows}`);
      t.expect(s.sent("patch").length === 2, `${s.sent("patch").length} PATCHes, not 2`);
    },
  },

  {
    name: "at 200% text the grid and the selection bar still fit, and still take a finger",
    devices: ["se", "iphone"],
    async run(t) {
      const s = store(t, { drafts: 3, over: (i) => (i === 2 ? { price: null } : {}) });
      const { page } = await openList(t, s.api, { textScale: 2 });
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the List tab scrolls sideways at 200%");
      await bringIntoView(page, CONTROLS("d1"));
      await controlsAreUsable(t, page, "first card at 200%");
      await bringIntoView(page, CONTROLS("d2"));
      await controlsAreUsable(t, page, "blocked card at 200%");
      await t.shot(page, "bigtext-card");
      await tick(page, "d1");
      await page.waitForSelector(BAR);
      await page.evaluate(() => window.scrollBy(0, 900));
      await page.waitForTimeout(300);
      const bar = await page.evaluate((sel) => window.__phone.rect(sel), BAR);
      t.expect(bar.h <= t.screen.height * 0.4, `at 200% the bar is ${bar.h}px of a ${t.screen.height}px screen`);
      t.none(await tapProblems(page, { scope: BAR }), "bar controls too small to tap at 200%");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the bar pushes the page sideways at 200%");
      await t.shot(page, "bigtext-bar");
    },
  },

  {
    name: "a publish eBay never answered says it is checking, never that it went live",
    devices: ["iphone"],
    async run(t) {
      const s = store(t, { drafts: 2, publish: () => ({ published: false, outcome_unknown: true }) });
      const { page } = await openList(t, s.api);
      await bringIntoView(page, CARD("d1"));
      await cardButton(page, "d1", "Publish").tap();
      await answer(page, "Publish live");
      await page.waitForFunction((sel) => /Checking with eBay/.test(
        document.querySelector(`${sel} [role="status"]`)?.textContent || ""), CARD("d1"), { timeout: 8000 });
      const text = await page.evaluate(() => document.body.textContent);
      t.expect(!/It's live now/.test(text), "a publish nobody answered was called live");
      t.expect(/didn't answer in time/.test(text), "nothing says eBay didn't answer");
      t.expect(!!(await page.$(`${CARD("d1")} [data-draft-controls][inert]`)), "the card is not held while it is checked");
      await t.shot(page, "checking");
    },
  },

  {
    // The record's own word that a publish was never confirmed (the server's
    // attempt ledger, copied onto the listing): what a card shows after a
    // reload, with no publish pressed in this visit.
    name: "a card whose publish was never confirmed offers Check again, a finger wide, and sends nothing",
    devices: PHONES,
    themes: ["light", "dark"],
    async run(t) {
      const s = store(t, {
        drafts: 2,
        over: (i) => (i === 1 ? { marketplaces: { ebay: { attempt_state: "unknown",
                                                         attempt_id: "att-1" } } } : {}),
        check: (rec) => {
          rec.status = "published";
          rec.listing = { ...rec.listing, ebay_listing_id: "110000000777", marketplaces: {} };
          return { state: "confirmed", published: true, listing_id: "110000000777",
                   message: "Found it: this listing is live on eBay." };
        },
      });
      const { page } = await openList(t, s.api);
      await bringIntoView(page, CONTROLS("d1"));
      const said = await page.locator(CARD("d1")).textContent();
      t.expect(/never confirmed the last publish/.test(said), "the card does not say its publish was never confirmed");
      t.expect(await cardButton(page, "d1", "Publish").isDisabled(),
        "Publish is armed on a card whose last publish is in doubt");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the doubtful card pushes the page sideways");
      await controlsAreUsable(t, page, "the doubtful card");
      t.none(await t.axe(page, { include: CARD("d1") }), "accessibility problems on the doubtful card");
      await t.shot(page, "never-confirmed");

      await cardButton(page, "d1", "Check again").tap();
      await page.waitForFunction((sel) => !document.querySelector(sel), CARD("d1"), { timeout: 8000 });
      t.expect(s.sent("check").length === 1, `Check again asked ${s.sent("check").length} times`);
      t.expect(s.sent("publish").length === 0, "Check again sent a publish");
      const text = await page.evaluate(() => document.body.textContent);
      t.expect(/is live on eBay/.test(text), "nothing says the listing was found live");
    },
  },

  {
    name: "the confirm names what goes out, and keeps back the drafts the AI was unsure of",
    devices: PHONES,
    async run(t) {
      const s = store(t, { drafts: 4, over: (i) => (i === 3 ? { ai_confidence: "low", title: "Brass thing with a handle" } : {}) });
      const { page } = await openList(t, s.api);
      await bringIntoView(page, CARD("d1"));
      await tick(page, "d1");
      await page.waitForSelector(BAR);
      await page.locator(BAR).getByText("Select all").tap();
      await page.locator(BAR).getByRole("button", { name: /^Publish/ }).tap();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor();
      await page.waitForTimeout(700);   // its entrance, and its buttons arming
      const said = await dialog.textContent();
      t.expect(said.includes("Publish 3 of these 4 drafts live?"), `the confirm asks "${said.slice(0, 80)}"`);
      t.expect(said.includes("Brass thing"), "the confirm does not name the draft the AI was unsure of");
      t.none(await tapProblems(page, { scope: '[role="dialog"]' }), "confirm buttons too small to tap");
      t.none(await cutOff(page), "confirm buttons cut off by the edge");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the confirm pushes the page sideways");
      await t.shot(page, "unsure-confirm");
      await dialog.getByRole("button", { name: /^Review/ }).tap();
      await page.waitForTimeout(300);
      t.expect(s.sent("publish").length === 0, "Review first published something");

      // The bin's confirm, over the same ticks: its two answers whole too.
      await page.locator(BAR).getByRole("button", { name: /^Delete selected/ }).tap();
      await dialog.waitFor();
      await page.waitForTimeout(700);
      t.none(await cutOff(page), "delete confirm buttons cut off by the edge");
      await t.shot(page, "delete-confirm");
      await answer(page, "Cancel");
      t.expect(await page.locator(CARD("d1")).count() === 1, "Cancel on the delete confirm deleted a draft");
    },
  },

  {
    // The quick edit panel is this package's (QuickEdit.jsx) but opens under
    // a card on Manage. It is opened by its toggle's data-quick-edit-toggle,
    // the attribute the panel itself hands the focus back to when it closes.
    name: "the quick edit panel under a Manage card takes a finger, in 16px text",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 0, live: 2 }) });
      await t.tab(page, "Manage");
      await page.waitForTimeout(400);
      const opened = await page.evaluate(() => {
        const toggle = document.querySelector('[data-quick-edit-toggle="l1"]');
        toggle?.click();
        return !!toggle;
      });
      if (!t.expect(opened, "no quick edit toggle ([data-quick-edit-toggle]) on the first Manage card")) return;
      const PANEL = "#quick-edit-l1";
      await page.waitForSelector(PANEL, { timeout: 5000 });
      await bringIntoView(page, PANEL);
      t.none(await tapProblems(page, { scope: PANEL }), "quick edit controls too small to tap");
      t.none(await page.evaluate((sel) => window.__phone.smallText({ scope: sel }), PANEL), "quick edit text too small to read");
      t.none(await page.evaluate((sel) => window.__phone.unnamed({ scope: sel }), PANEL), "quick edit controls with no name");
      const fields = await page.evaluate((sel) => [...document.querySelectorAll(`${sel} input, ${sel} select`)]
        .filter((el) => el.type !== "checkbox" && el.type !== "radio" && el.getBoundingClientRect().height > 0)
        .map((el) => ({ field: el.getAttribute("aria-label") || el.labels?.[0]?.textContent?.trim() || el.name,
                        px: parseFloat(getComputedStyle(el).fontSize),
                        h: Math.round(el.getBoundingClientRect().height) })), PANEL);
      t.expect(fields.length > 0, "the quick edit panel has no boxes to check");
      for (const f of fields) {
        t.expect(f.px >= 16, `${f.field} is ${f.px}px text`);
        t.expect(f.h >= 48, `${f.field} is ${f.h}px tall`);
      }
      await t.shot(page, "quick-edit");
    },
  },
];
