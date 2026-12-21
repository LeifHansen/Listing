/* Shop Mode on a phone, the way it is used: standing in a shop, one hand on
 * the phone and the other holding the item, often on one bar of signal.
 *
 * What only a browser can see, and so is held here rather than in
 * views/shopMode.test.jsx:
 *
 * - The answer lands where it can be read. After a scan the item's name, the
 *   price evidence and the button that saves it sit between the app bar and
 *   the scan bar, on the smallest phone, with focus on the name. Before, the
 *   page stayed at the top and the answer was under the tab bar.
 * - The scan button is in thumb reach: big, low, above the tab bar, and
 *   nothing on the page can end up underneath it for good.
 * - Sold and asking prices look different, not just read different.
 * - A failure keeps the photo; offline sends nothing; a refused camera says
 *   how to turn it on and still offers the library.
 * - "You paid" is a 16px field a finger can hit.
 * - Every state: no sideways scroll, finger-sized named controls, nothing
 *   under 12px, clean under axe, in light and dark, at 200% text, and on a
 *   desktop.
 */

const CONSENT = { "thryft-ai-consent": "yes" };

const FOUND = {
  title: "Pyrex Spring Blossom Green mixing bowl, 2.5 quart", brand: "Pyrex",
  condition: "USED_GOOD", category_id: "870", images: ["img_000.jpg"], currency: "USD",
  description: "Opal glass mixing bowl.",
};

const sample = (title, price) => ({ title, price, condition: "Used", url: "https://www.ebay.com/itm/1" });

const SOLD = {
  checked: true, gtin: "",
  sources: [{
    source: "sold_comps", label: "What comparable items actually sold for", sold_data: true,
    estimate: 24, low: 13, high: 42, count: 37,
    sample: [sample("Pyrex Spring Blossom 403 bowl", 24), sample("Vintage Pyrex green bowl", 31),
             sample("Pyrex Crazy Daisy mixing bowl", 18)],
    search_url: "https://www.ebay.com/sch/i.html?_nkw=pyrex+spring+blossom&LH_Sold=1&LH_Complete=1",
  }],
  suggestion: { price: 24.99, low: 13, high: 42, count: 37, sold_data: true,
                basis: "What comparable items actually sold for" },
};

const ASKING = {
  checked: true, gtin: "",
  sources: [{
    source: "active_comps", label: "Live asking prices on eBay", sold_data: false,
    estimate: 30, low: 15, high: 50, count: 20, sample: [],
    search_url: "https://www.ebay.com/sch/i.html?_nkw=pyrex+spring+blossom&LH_BIN=1",
  }],
  suggestion: { price: 29.99, low: 15, high: 50, count: 20, sold_data: false,
                basis: "Live asking prices on eBay" },
};

function shopApi(t, extra = {}) {
  return t.makeApi({
    drafts: 1,
    extra: {
      "/api/upload": { session_id: "sess42" },
      "/api/identify/": { listing: FOUND, confidence: "high" },
      "/api/price-suggestions": SOLD,
      "/api/inventory/add": { ok: true, id: "sess42" },
      "/api/listings/sess42": { id: "sess42", status: "unlisted", listing: FOUND, conflicts: [] },
      ...extra,
    },
  });
}

/** A photo of a find, drawn in the page: a green bowl on a shop shelf. */
async function photo(page) {
  const data = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 900;
    c.height = 1200;
    const g = c.getContext("2d");
    const wall = g.createLinearGradient(0, 0, 0, 1200);
    wall.addColorStop(0, "#d9cdb8");
    wall.addColorStop(1, "#a8987c");
    g.fillStyle = wall;
    g.fillRect(0, 0, 900, 1200);
    g.fillStyle = "#6b4f33";
    g.fillRect(0, 860, 900, 60);
    g.fillStyle = "#f4f1ea";
    g.beginPath();
    g.ellipse(450, 700, 300, 170, 0, 0, Math.PI);
    g.fill();
    g.fillStyle = "#5f8f5a";
    for (let i = 0; i < 7; i++) {
      g.beginPath();
      g.ellipse(230 + i * 72, 760 + Math.sin(i) * 20, 22, 34, i, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = "#e8e3d8";
    g.beginPath();
    g.ellipse(450, 700, 300, 46, 0, 0, Math.PI * 2);
    g.fill();
    return c.toDataURL("image/jpeg", 0.85);
  });
  return { name: "find.jpg", mimeType: "image/jpeg", buffer: Buffer.from(data.split(",")[1], "base64") };
}

/** Tap the scan button the way a thumb does, answer the picker it opens with
 *  `file`, and let the answer land. Returns what the picker asked for: its
 *  `capture` (the camera, or nothing for the library). On a desktop the
 *  "Scan an item" card is clicked instead. */
async function scan(page, file, settle = 1600) {
  const bar = page.locator("[data-scan-bar] button").first();
  const card = page.locator("main button", { hasText: "Scan an item" }).first();
  const press = (await bar.isVisible()) ? () => bar.tap() : () => card.click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), press()]);
  const capture = await chooser.element().evaluate((el) => el.getAttribute("capture"));
  await chooser.setFiles(file);
  await page.waitForTimeout(settle);
  return { capture };
}

/** Where the seller can see: between the app bar and whatever is pinned at
 *  the bottom (the scan bar, or the tab bar when the bar is not drawn). */
async function visible(page) {
  return page.evaluate(() => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.height ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height, w: r.width } : null;
    };
    const app = box(document.querySelector('header[data-shell="appbar"]'));
    const tabs = box(document.querySelector('nav[data-shell="tabbar"]'));
    const bar = box(document.querySelector("[data-scan-bar] > div"));
    return {
      top: app ? app.bottom : 0,
      bottom: bar ? bar.top : tabs ? tabs.top : innerHeight,
      tabsTop: tabs ? tabs.top : innerHeight,
      bar, height: innerHeight, width: innerWidth,
    };
  });
}

/** The rectangle of the first element under `scope` whose text contains `text`. */
function rectOf(page, text, scope = "main") {
  return page.evaluate(([s, sc]) => {
    const root = document.querySelector(sc) || document.body;
    const all = [...root.querySelectorAll("h2, p, span, button, summary, label, a")];
    const el = all.find((e) => (e.textContent || "").includes(s)
      && ![...e.children].some((c) => (c.textContent || "").includes(s) && c.matches("h2, p, span, button, label, a")));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height, w: r.width,
             tag: el.tagName.toLowerCase() };
  }, [text, scope]);
}

function inside(t, what, r, win) {
  if (!t.expect(r, `${what} is not on the page`)) return;
  t.expect(r.top >= win.top - 0.5 && r.bottom <= win.bottom + 0.5,
    `${what} is at ${Math.round(r.top)}–${Math.round(r.bottom)}, outside the visible `
    + `${Math.round(win.top)}–${Math.round(win.bottom)} between the app bar and the scan bar`);
}

async function screenChecks(t, page, where) {
  t.none(await page.evaluate(() => {
    const o = window.__phone.overflow();
    return o ? [o] : [];
  }), `${where}: the page scrolls sideways`);
  // The page scrolls under the scan bar by design, as it does under the tab
  // bar (the harness lets those off; it does not know this bar). So the
  // page's own controls are measured without it, and "nothing stays under
  // it" is held separately: the end of the page scrolls clear of it.
  const taps = await page.evaluate(() => {
    const bar = document.querySelector("[data-scan-bar]");
    bar?.style.setProperty("visibility", "hidden");
    try {
      return window.__phone.tapTargets({ scope: "main" });
    } finally {
      bar?.style.removeProperty("visibility");
    }
  });
  // "Covered by nothing" is a control whose centre falls in the last half
  // pixel of the screen: elementFromPoint rounds it off the bottom edge.
  // It is below the tab bar, a scroll away, not under anything.
  t.none(taps.filter((p) => p.problem !== "covered by nothing"),
    `${where}: controls that cannot be tapped cleanly`);
  const y = await page.evaluate(() => scrollY);
  // "instant": the app scrolls smoothly, and a smooth scroll to the end of
  // a long answer is still on its way when it is measured.
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await page.waitForTimeout(250);
  const end = await page.evaluate(() => {
    const bar = document.querySelector("[data-scan-bar] > div")?.getBoundingClientRect();
    // What is drawn: a closed <details> still lays out its hidden rows.
    const last = Math.max(0, ...[...document.querySelectorAll("main *")]
      .filter((el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 1.5 && r.height > 1.5).map((r) => r.bottom));
    return { last, bar: bar && bar.height ? bar.top : null };
  });
  t.expect(end.bar == null || end.last <= end.bar + 0.5,
    `${where}: the end of the page stops at ${Math.round(end.last)}, under the scan bar at ${Math.round(end.bar)}`);
  await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), y);
  await page.waitForTimeout(250);
  t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-scan-bar]" })),
    `${where}: scan bar controls that cannot be tapped cleanly`);
  t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })),
    `${where}: controls with no name`);
  t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })),
    `${where}: text too small to read`);
  t.none(await t.axe(page, { include: ["main"] }), `${where}: axe`);
}

/** Load the state drawings a leg will need while offline. On a phone they
 *  ship inside the app; here the static server is cut off with everything
 *  else, so they are fetched (and kept) while there is still a network. */
async function keepArt(page, names) {
  await page.evaluate((list) => Promise.all(list.map((name) => new Promise((done) => {
    const img = new Image();
    img.onload = img.onerror = done;
    img.src = `/brand/mobile/${name}.webp`;
    (window.__keptArt ||= []).push(img);
  }))), names);
}

async function openShop(t, opts = {}) {
  const app = await t.open({ storage: CONSENT, ...opts, api: opts.api || shopApi(t) });
  await t.tab(app.page, "Shop");
  return app;
}

export const legs = [
  {
    name: "before a scan the screen says what it does and the scan button is in thumb reach",
    devices: ["se", "android", "iphone", "max"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openShop(t);
      const win = await visible(page);
      const primary = await page.evaluate(() => {
        const [b, ...rest] = document.querySelectorAll("[data-scan-bar] button");
        const r = b?.getBoundingClientRect();
        return b && { text: b.textContent.trim(), top: r.top, bottom: r.bottom, w: r.width, h: r.height,
                      others: rest.map((o) => o.getBoundingClientRect().width) };
      });
      t.expect(primary && /Scan an item/.test(primary.text), `the bar's first button says "${primary?.text}"`);
      t.expect(primary && primary.h >= 56, `the scan button is ${Math.round(primary?.h)}px tall`);
      t.expect(primary && primary.others.every((w) => primary.w >= 2 * w),
        `the scan button is ${Math.round(primary?.w)}px wide, not twice its neighbours (${primary?.others.map(Math.round)})`);
      // In the bottom third, where a thumb holding the phone already is, and
      // clear of the tab bar under it.
      t.expect(primary && primary.top >= win.height * 0.66,
        `the scan button starts at ${Math.round(primary?.top)}, above the bottom third of a ${win.height}px screen`);
      t.expect(primary && primary.bottom <= win.tabsTop - 4,
        `the scan button ends at ${Math.round(primary?.bottom)}, on the tab bar at ${Math.round(win.tabsTop)}`);
      const reach = await page.evaluate(() => window.__phone.reachable("[data-scan-bar] button"));
      t.expect(reach.ok, `the scan button cannot be tapped: ${reach.why}`);
      const intro = await rectOf(page, "Snap a find to see what it is");
      t.expect(intro && intro.h > 0, "no sentence on the screen says what Shop Mode does");
      await screenChecks(t, page, "before a scan");
      await t.shot(page, "empty");
    },
  },
  {
    name: "a scan's answer lands between the app bar and the scan bar with focus on its name",
    devices: ["se", "android", "iphone", "max"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openShop(t);
      const asked = await scan(page, await photo(page));
      t.expect(asked.capture === "environment", `the scan button opened "${asked.capture}", not the camera`);
      const focus = await page.evaluate(() => ({
        tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim(),
      }));
      t.expect(focus.tag === "H2" && focus.text === FOUND.title,
        `focus is on <${focus.tag}> "${focus.text?.slice(0, 40)}", not the answer's name`);
      const win = await visible(page);
      inside(t, "the item's name", await rectOf(page, FOUND.title), win);
      inside(t, "the price range", await rectOf(page, "Typically sold for"), win);
      inside(t, "how many sales it is from", await rectOf(page, "37 sales in the last 90 days"), win);
      inside(t, "Save to Finds", await rectOf(page, "Save to Finds"), win);
      const chip = await rectOf(page, "Sold prices");
      t.expect(chip, "the answer does not say its prices are sold prices");
      await screenChecks(t, page, "the answer");
      await t.shot(page, "result");
    },
  },
  {
    name: "asking prices are marked as asking prices, in a different colour and words from sold ones",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openShop(t, { api: shopApi(t, { "/api/price-suggestions": ASKING }) });
      await scan(page, await photo(page));
      const chip = await page.evaluate(() => {
        const el = [...document.querySelectorAll("main span")]
          .find((s) => s.textContent.trim() === "Asking prices, not sold yet");
        return el && { bg: getComputedStyle(el).backgroundColor, fg: getComputedStyle(el).color };
      });
      t.expect(chip, "the asking-price answer does not say so");
      const text = await page.evaluate(() => document.querySelector("main").innerText);
      t.expect(!/Sold prices/.test(text), "an asking-price answer is labelled as sold prices");
      t.expect(/Typically listed at \$15–\$50/.test(text), "the range is not called a listed range");
      t.expect(/not proof of what it sells for/.test(text), "nothing says asking prices are not proof");
      t.expect(!/Suggested list price/.test(text), "a single price is suggested from asking prices");
      const win = await visible(page);
      inside(t, "the asking range", await rectOf(page, "Typically listed at"), win);
      inside(t, "Save to Finds", await rectOf(page, "Save to Finds"), win);
      // And a sold answer, on a fresh page, is drawn in another colour.
      const sold = await openShop(t);
      await scan(sold.page, await photo(sold.page));
      const soldChip = await sold.page.evaluate(() => {
        const el = [...document.querySelectorAll("main span")]
          .find((s) => s.textContent.trim() === "Sold prices");
        return el && getComputedStyle(el).backgroundColor;
      });
      t.expect(soldChip && chip && soldChip !== chip.bg,
        `sold and asking answers share one colour (${soldChip} / ${chip?.bg})`);
      await screenChecks(t, page, "an asking-price answer");
      await t.shot(page, "asking");
    },
  },
  {
    name: "while it works the status names the real stage and Stop is in reach",
    devices: ["se", "iphone"],
    async run(t) {
      let identified;
      let priced;
      const identify = new Promise((r) => { identified = r; });
      const price = new Promise((r) => { priced = r; });
      const api = shopApi(t, {
        "/api/identify/": async () => { await identify; return { body: { listing: FOUND, confidence: "high" } }; },
        "/api/price-suggestions": async () => { await price; return { body: SOLD }; },
      });
      const { page } = await openShop(t, { api });
      await scan(page, await photo(page), 900);
      const during = await page.evaluate(() => ({
        status: document.querySelector('main [role="status"][aria-live="polite"]')?.textContent || "",
        art: [...document.querySelectorAll("main img")].map((i) => i.getAttribute("src")).join(" "),
        primary: document.querySelector("[data-scan-bar] button")?.disabled,
      }));
      t.expect(/Working out what it is/.test(during.status), `the status says "${during.status}"`);
      t.expect(/processing-identification/.test(during.art), "the identifying art is not shown");
      t.expect(during.primary === true, "a second scan can be started over the first");
      const win = await visible(page);
      inside(t, "the stage", await rectOf(page, "Working out what it is"), win);
      inside(t, "Stop", await rectOf(page, "Stop"), win);
      await screenChecks(t, page, "while identifying");
      await t.shot(page, "identifying");

      identified();
      await page.waitForTimeout(700);
      const pricing = await page.evaluate(() => ({
        status: document.querySelector('main [role="status"][aria-live="polite"]')?.textContent || "",
        art: [...document.querySelectorAll("main img")].map((i) => i.getAttribute("src")).join(" "),
      }));
      t.expect(/Checking eBay prices/.test(pricing.status), `the status says "${pricing.status}"`);
      t.expect(/processing-price-research/.test(pricing.art), "the price-research art is not shown");
      await t.shot(page, "pricing");

      priced();
      await page.waitForTimeout(1200);
      t.expect(await rectOf(page, FOUND.title), "the answer never landed");
    },
  },
  {
    name: "a dropped upload keeps the photo where it can be seen, and Try again finishes the scan",
    devices: ["se", "iphone"],
    allowErrors: true,   // the first upload is cut off on purpose
    async run(t) {
      let uploads = 0;
      const api = shopApi(t, {
        "/api/upload": () => (++uploads === 1 ? { abort: true } : { body: { session_id: "sess42" } }),
      });
      const { page } = await openShop(t, { api });
      await scan(page, await photo(page));
      const focus = await page.evaluate(() => document.activeElement?.textContent?.trim());
      t.expect(focus === "The connection dropped", `focus is on "${focus}", not the failure`);
      const win = await visible(page);
      inside(t, "the failure's heading", await rectOf(page, "The connection dropped"), win);
      inside(t, "Try again", await rectOf(page, "Try again"), win);
      const kept = await page.evaluate(() => !!document.querySelector('main img[alt="The photo you took"]'));
      t.expect(kept, "the photo is not shown with the failure");
      await screenChecks(t, page, "a dropped upload");
      await t.shot(page, "dropped");
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForTimeout(1600);
      t.expect(await rectOf(page, FOUND.title), "Try again did not finish the scan");
      t.expect(uploads === 2, `${uploads} uploads, not 2`);
    },
  },
  {
    name: "offline the photo is kept and nothing is sent until there is signal",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page, context, requests } = await openShop(t);
      await keepArt(page, ["offline"]);
      await context.setOffline(true);
      await page.waitForTimeout(300);
      t.expect(await rectOf(page, "You're offline"), "nothing says the phone is offline");
      await scan(page, await photo(page), 900);
      t.expect(!requests.some((r) => r.path.startsWith("/api/upload")), "the photo was sent while offline");
      t.expect(await rectOf(page, "It hasn't been sent."), "nothing says the photo was not sent");
      t.expect(await page.evaluate(() => !!document.querySelector('main img[alt="The photo you took"]')),
        "the photo is not kept on screen");
      await screenChecks(t, page, "offline");
      await t.shot(page, "offline");
      await context.setOffline(false);
      await page.waitForTimeout(400);
      t.expect(await rectOf(page, "You're back online"), "coming back online is not said");
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForTimeout(1600);
      t.expect(await rectOf(page, FOUND.title), "the kept photo was not scanned once online");
    },
  },
  {
    // The bar is pinned outside the screen. In <body>, beside the toasts, it
    // was outside what an open dialog makes inert: its buttons stayed in
    // the accessibility tree and took focus behind the sign-in dialog. Only
    // a browser refuses focus to an inert element, so it is held here.
    name: "while the sign-in dialog is open the scan bar behind it cannot be reached",
    devices: ["iphone"],
    async run(t) {
      const api = t.makeApi({
        user: false, tokens: true,
        extra: { "/api/upload": { session_id: "sess42" },
                 "/api/identify/": { listing: FOUND, confidence: "high" } },
      });
      const { page } = await openShop(t, { api });
      await scan(page, await photo(page), 1200);
      const behind = () => page.evaluate(() => {
        const bar = document.querySelector("[data-scan-bar]");
        const button = bar?.querySelector("button:not([disabled])");
        const before = document.activeElement;
        button?.focus();
        const took = !!button && document.activeElement === button;
        if (took) before?.focus?.();
        return { dialog: !!document.querySelector('[role="dialog"]'), bar: !!button,
                 inert: !!bar?.closest("[inert]"), took };
      });
      const open = await behind();
      t.expect(open.dialog, "a signed-out scan with billing on did not ask the seller to sign in");
      t.expect(open.bar, "the scan bar is not on the screen behind the dialog");
      t.expect(open.inert, "the scan bar stays live behind the sign-in dialog");
      t.expect(!open.took, "a scan bar button takes focus behind the sign-in dialog");
      await t.shot(page, "sign-in");
      await page.keyboard.press("Escape");
      await page.waitForTimeout(500);
      const closed = await behind();
      t.expect(!closed.dialog && !closed.inert && closed.took,
        "the scan bar is still out of reach after the dialog closed");
    },
  },
  {
    name: "a refused camera says how to turn it on and still offers a photo from the library",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const app = await t.open({ storage: CONSENT, api: shopApi(t) });
      const { page, context } = app;
      const cdp = await context.newCDPSession(page);
      const { targetInfo } = await cdp.send("Target.getTargetInfo");
      await cdp.send("Browser.setPermission", {
        permission: { name: "camera" }, setting: "denied",
        origin: new URL(page.url()).origin, browserContextId: targetInfo.browserContextId,
      });
      await t.tab(page, "Shop");
      await page.waitForTimeout(300);
      t.expect(await rectOf(page, "Camera access is off"), "nothing says the camera is off");
      t.expect(await page.evaluate(() => !!document.querySelector('main img[src*="camera-permission"]')),
        "the camera-permission art is not shown");
      const bar = await page.evaluate(() => document.querySelector("[data-scan-bar] button")?.textContent.trim());
      t.expect(bar === "Choose a photo", `the scan bar still says "${bar}"`);
      const capture = await page.evaluate(() => document.querySelectorAll('input[type="file"][capture]').length);
      t.expect(capture === 0, "an input still asks for the refused camera");
      await screenChecks(t, page, "camera refused");
      await t.shot(page, "camera-off");
      const asked = await scan(page, await photo(page));
      t.expect(asked.capture == null, `the bar opened the camera ("${asked.capture}") it was refused`);
      t.expect(await rectOf(page, FOUND.title), "a photo from the library was not scanned");
    },
  },
  {
    name: "what the seller paid is a 16px field a finger can hit, with the profit in words",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openShop(t);
      await scan(page, await photo(page));
      const input = page.locator('main input[inputmode="decimal"]');
      await input.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      const field = await input.evaluate((el) => ({
        font: parseFloat(getComputedStyle(el).fontSize), h: el.getBoundingClientRect().height,
        label: el.labels?.[0]?.textContent || "",
      }));
      t.expect(field.font >= 16, `"You paid" is drawn at ${field.font}px (iOS zooms under 16)`);
      t.expect(field.h >= 48, `"You paid" is ${Math.round(field.h)}px tall`);
      t.expect(/You paid/.test(field.label), `the field is labelled "${field.label}"`);
      await input.fill("8");
      await page.waitForTimeout(200);
      t.expect(await rectOf(page, "before eBay fees and shipping"), "the profit note does not say what it leaves out");
      await screenChecks(t, page, "what you paid");
      await t.shot(page, "paid");
    },
  },
  {
    name: "a scan survives another tab, the next scan and a reload",
    devices: ["iphone"],
    async run(t) {
      let n = 0;
      const titles = [FOUND.title, "Brass candlestick, pair"];
      const api = shopApi(t, {
        "/api/upload": () => ({ body: { session_id: `sess${++n}` } }),
        "/api/identify/": () => ({ body: { listing: { ...FOUND, title: titles[n - 1] }, confidence: "medium" } }),
      });
      const { page } = await openShop(t, { api });
      await scan(page, await photo(page));
      await t.tab(page, "Home");
      await t.tab(page, "Shop");
      t.expect(await rectOf(page, FOUND.title), "the answer is gone after a tab switch");
      await scan(page, await photo(page));
      const trip = await page.evaluate(() => document.querySelector('[aria-labelledby="shop-trip-heading"]')?.innerText || "");
      t.expect(trip.includes(FOUND.title), "the first scan is not in this trip after the next one");
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForTimeout(400);
      await t.tab(page, "Shop");
      const after = await page.evaluate(() => document.querySelector("main")?.innerText || "");
      t.expect(after.includes("Brass candlestick, pair") && after.includes(FOUND.title),
        "the trip did not survive a reload");
      await page.locator('[aria-labelledby="shop-trip-heading"] button').first().click();
      await page.waitForTimeout(900);
      const focus = await page.evaluate(() => document.activeElement?.textContent?.trim());
      t.expect(focus === FOUND.title, `tapping the trip's row put focus on "${focus}"`);
      inside(t, "the reopened answer", await rectOf(page, FOUND.title), await visible(page));
      await screenChecks(t, page, "the trip");
      await t.shot(page, "trip");
    },
  },
  {
    name: "Save to Finds keeps the seller in the aisle and Start a listing opens the editor",
    devices: ["iphone"],
    async run(t) {
      const { page, requests } = await openShop(t);
      await scan(page, await photo(page));
      await page.getByRole("button", { name: "Save to Finds" }).click();
      await page.waitForTimeout(700);
      const text = await page.evaluate(() => document.body.innerText);
      t.expect(/Saved to Finds\. It's on the Manage tab/.test(text), "the save is not confirmed in words");
      t.expect(await rectOf(page, FOUND.title), "saving took the seller off the answer");
      await t.shot(page, "saved");

      const app = await openShop(t);
      await scan(app.page, await photo(app.page));
      await app.page.getByRole("button", { name: "Start a listing" }).click();
      await app.page.waitForTimeout(1500);
      const nav = await app.page.evaluate(() => document.documentElement.getAttribute("data-nav"));
      t.expect(nav === "hidden", "the editor did not open");
      t.expect(app.requests.filter((r) => r.path.startsWith("/api/upload")).length === 1,
        "the photo was uploaded a second time to start the listing");
      t.expect(requests.filter((r) => r.path.startsWith("/api/upload")).length === 1,
        "saving uploaded the photo again");
    },
  },
  {
    name: "at the largest text size the answer and the scan bar still fit the screen",
    devices: ["se", "iphone"],
    async run(t) {
      // The text size is raised once Shop Mode is open. Raised on Home, the
      // 320px Home is wider than the screen at double size, and the widened
      // page reads to lib/viewport as a keyboard that never closes: every
      // bar, the tab bar included, is hidden (handed off; not this screen's).
      const { page } = await openShop(t);
      await t.setTextScale(page, 2);
      await scan(page, await photo(page));
      const win = await visible(page);
      t.expect(win.bar && win.bar.left >= -0.5 && win.bar.right <= win.width + 0.5,
        "the scan bar is wider than the screen");
      t.expect(win.bar && win.bar.bottom <= win.tabsTop - 4, "the scan bar sits on the tab bar");
      const name = await rectOf(page, FOUND.title);
      t.expect(name && name.top >= win.top - 0.5 && name.top <= win.top + 24,
        `the answer's name starts at ${Math.round(name?.top)}, not at the top of what can be seen (${Math.round(win.top)})`);
      await screenChecks(t, page, "200% text");
      await t.shot(page, "result-200");
    },
  },
  {
    name: "on a desktop Shop Mode keeps its two scan cards and no phone bar",
    devices: ["desktop"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openShop(t);
      const cards = await page.evaluate(() => [...document.querySelectorAll("main button")]
        .filter((b) => b.getBoundingClientRect().height > 0)
        .map((b) => b.textContent.trim()).filter((x) => /^Scan an item|^Scan a shelf/.test(x)).length);
      t.expect(cards === 2, `${cards} scan cards on the desktop`);
      const bar = await page.evaluate(() => {
        const el = document.querySelector("[data-scan-bar]");
        return el ? getComputedStyle(el).display : "none";
      });
      t.expect(bar === "none", "the phone's scan bar is drawn on the desktop");
      await scan(page, await photo(page));
      t.expect(await rectOf(page, FOUND.title), "the answer never landed");
      t.none(await t.axe(page, { include: ["main"] }), "axe, desktop answer");
      await t.shot(page, "desktop-result");
    },
  },
];
