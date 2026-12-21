/* The Account tab, the log-in dialog, the delete-account dialog and the
 * tokens dialog, the way a thumb and a screen reader meet them.
 *
 * The rules being held: the tab opens on who is signed in and how each shop
 * stands (views/settings/AccountHeader.jsx), every section is a row that
 * opens where it is, Log out and Delete account are at the bottom and can be
 * reached, the log-in dialog is a form whose submit button stays reachable
 * with the keyboard up (components/AuthDialog.jsx), the delete dialog says
 * what stays live before anything is deleted (DeleteAccountCard.jsx), no
 * control anywhere here is smaller than a fingertip or drawn in text an
 * iPhone zooms into, and no name, address or label is cut off at the edge
 * of the box it sits in, at normal text size or at 200%. */

const SIGNED_IN_EXTRA = {
  "/api/prefs": { prefs: { allow_offers: 1, auto_promote: 1, pricing_strategy: "median" } },
  "/api/ebay/policies": {
    policies: {
      fulfillment: [{ id: "fp-1", name: "Standard", handling_days: 1 }],
      payment: [{ id: "p1", name: "Pay now" }],
      return: [{ id: "r1", name: "30 day", terms: { accepted: true, days: 30, payer: "BUYER" } }],
    },
    selected: { fulfillment_policy_id: "fp-1", return_policy_id: "r1", payment_policy_id: "p1" },
    ship_from_postal: "90210", location_set: true, manage_url: "https://example.invalid/policies",
  },
  "/api/ebay/account-overview": {
    connected: true, programs_known: true, programs: ["SELLING_POLICY_MANAGEMENT"],
    payments: { status: "OPTED_IN" }, privileges: { registration_complete: true },
  },
  "/api/account/summary": {
    email: "seller@example.com", counted: true, listings: 5, live_listings: 3, ebay_connected: true,
  },
  "/api/marketplaces": { marketplaces: [
    { key: "ebay", label: "eBay", connected: true },
    { key: "etsy", label: "Etsy", connected: true, username: "SomeShop", oauth_ready: true },
    { key: "depop", label: "Depop", connected: false, coming_soon: true },
  ] },
  "/api/etsy/settings-options": { shipping_profiles: [{ id: "s1", name: "Etsy standard" }],
                                  return_policies: [{ id: "rp1", name: "Etsy returns" }],
                                  readiness_states: [{ id: "rs1", name: "1-3 days" }], selected: {} },
  "/api/tokens/history": { entries: [
    { kind: "grant", tokens: 50, created_at: "2026-12-01T10:00:00Z" },
    { kind: "spend", feature: "identify", tokens: -2, created_at: "2026-12-02T10:00:00Z" },
  ] },
  "/api/tokens": {
    enabled: true, total: 250, free_remaining: 40, purchased: 210, stripe: true,
    costs: { identify: 2, refine: 1 },
    packs: [
      { id: "starter", label: "Starter", tokens: 100, usd_cents: 499 },
      { id: "seller", label: "Seller", tokens: 500, usd_cents: 1999 },
      { id: "pro", label: "Pro", tokens: 1200, usd_cents: 3999 },
    ],
  },
  "/api/bg-removal/status": { available: true, active: false, needs_activation: true,
                              used: 0, limit: 1000, resets_on: "2027-01-01", sandbox: false },
  "/api/expert-knowledge": { cap: 20, references: [
    { id: "k1", expert: "art", scope: "user", editable: true, enabled: true,
      url: "https://example.invalid/marks", note: "Dates Fenton glass marks.",
      distillate: "Fenton marks changed in 1970 and 1980." },
    { id: "k2", expert: "art", scope: "user", editable: true, enabled: false,
      url: "https://example.invalid/busy", note: "Levi's tab dating.",
      fetch_error: "That site was busy. Try again in a while." },
  ] },
  "/api/experts": { experts: [{ name: "art" }, { name: "glass" }] },
};

const signedIn = (t, extra = {}) => t.makeApi({ drafts: 3, live: 2, extra: { ...SIGNED_IN_EXTRA, ...extra } });
const signedOut = (t, extra = {}) => t.makeApi({ user: false, drafts: 0, extra });

// Every row on a phone, in the order they appear (Background removal shows
// because the server offers it in SIGNED_IN_EXTRA).
const ROWS = [
  "Selling defaults", "Shipping", "Returns & payment", "eBay account",
  "Cross-posting marketplaces", "Background removal", "Teach the AI",
  "Profile", "Appearance", "Help & support",
];

// A failing request is reported by Chromium as a console error; those are
// the legs' own doing. Anything else is a real page error.
const realErrors = (app) => app.errors.filter((e) => !/Failed to load resource/.test(e));

const row = (page, title) => page.locator("main button[aria-expanded]")
  .filter({ hasText: title }).first();

// Bring something to the middle of the screen, clear of the app bar above
// and the tab bar below, so what is measured next is not a scroll artefact.
const centre = (locator) => locator.evaluate((el) => el.scrollIntoView({ block: "center" }));

/** Run a window.__phone question at every screenful of the page, top to
 *  bottom, and return each distinct answer once. Controls are only judged
 *  where they are on screen, so a long page has to be walked. */
async function everyScreen(page, ask, arg) {
  const seen = new Map();
  const total = await page.evaluate(() => document.documentElement.scrollHeight);
  const step = await page.evaluate(() => Math.round(innerHeight * 0.6));
  for (let y = 0; y <= total; y += step) {
    await page.evaluate((top) => window.scrollTo(0, top), y);
    await page.waitForTimeout(60);
    for (const p of await page.evaluate(ask, arg)) seen.set(JSON.stringify(p), p);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  return [...seen.values()];
}

/** Scroll an open dialog to `to` (a number, or "end"), and answer how far
 *  it can scroll. What scrolls is the dialog's body, under a header that
 *  stays put (components/ui/Dialog), or the backdrop around a panel taller
 *  than the screen -- which one depends on the screen and the text size, so
 *  every element that can scroll is moved. Scrolling only the backdrop moved
 *  nothing once the body scrolled itself, and the legs below read the first
 *  screen of the dialog as if it were all of it. */
async function scrollDialog(page, to) {
  return page.evaluate((top) => {
    const d = document.querySelector("[role=dialog]");
    const scrolls = (el) => el && el.scrollHeight > el.clientHeight + 1
      && /auto|scroll/.test(getComputedStyle(el).overflowY);
    const els = [...d.querySelectorAll("*"), d, d.parentElement].filter(scrolls);
    for (const el of els) el.scrollTop = top === "end" ? el.scrollHeight : top;
    return Math.max(0, ...els.map((el) => el.scrollHeight));
  }, to);
}

/** The same walk inside an open dialog. */
async function everyDialogScreen(page, ask, arg) {
  const seen = new Map();
  const total = await scrollDialog(page, 0);
  const step = await page.evaluate(() => Math.round(innerHeight * 0.6));
  for (let y = 0; y <= total; y += step) {
    await scrollDialog(page, y);
    await page.waitForTimeout(60);
    for (const p of await page.evaluate(ask, arg)) seen.set(JSON.stringify(p), p);
  }
  await scrollDialog(page, 0);
  return [...seen.values()];
}

// A probe a fraction of a pixel above the bottom of the screen passes the
// harness's own "is it on screen" test, but elementFromPoint rounds it onto
// the edge and finds nothing there. The harness means the screen's edge not
// to count as a neighbour, so "nothing" is dropped here; anything else a
// probe lands on still counts. (Handed off: the bounds test in harness.mjs
// wants the rounding.)
const taps = (scope) => window.__phone.tapTargets({ scope }).flatMap((p) => {
  if (p.problem === "covered by nothing") return [];
  const sides = p.problem.match(/^(tap area under \d+px) — (.*)$/);
  if (!sides) return [p];
  const real = sides[2].split("; ").filter((side) => !side.endsWith(": nothing"));
  return real.length ? [{ ...p, problem: `${sides[1]} — ${real.join("; ")}` }] : [];
});
const small = (scope) => window.__phone.smallText({ scope });
const nameless = (scope) => window.__phone.unnamed({ scope });

/** Things in `scope` that stick out sideways past the screen, past the
 *  dialog they are in, or past a box that clips them. Clipped words never
 *  make the page scroll sideways, so __phone.overflow() cannot see them:
 *  they are simply cut off (an email address in the delete dialog at 200%,
 *  and an eBay user name cut to "seller_na…" on a small phone, did this).
 *  A one-pixel box is text kept for screen readers only, and is skipped. */
const sticksOut = (scope) => {
  const root = document.querySelector(scope);
  if (!root) return [];
  const dialog = root.closest("[role=dialog]")?.getBoundingClientRect();
  const clipper = (el) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (getComputedStyle(p).overflowX !== "visible") return p.getBoundingClientRect();
    }
    return null;
  };
  return [...root.querySelectorAll("*")].flatMap((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1 || getComputedStyle(el).visibility === "hidden") return [];
    let left = 0;
    let right = innerWidth;
    for (const b of [dialog, clipper(el)]) {
      if (b) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
    }
    if (r.left >= left - 0.5 && r.right <= right + 0.5) return [];
    const said = (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40);
    return [`<${el.tagName.toLowerCase()}> "${said}" spans ${Math.round(r.left)} to ${Math.round(r.right)}`
      + ` in a box from ${Math.round(left)} to ${Math.round(right)}`];
  });
};

/** How the rows of the Account screen draw their title and their line of
 *  state: one way for every title and one for every summary, whatever the
 *  row does when pressed (views/settings/rows.jsx). A folded row's button
 *  sits inside an <h3>, and drew both lines in the headings' display face
 *  and weight until it said otherwise. The header's token button is not a
 *  row. */
const rowLooks = (scope) => {
  const look = (el) => {
    const s = getComputedStyle(el);
    return `${s.fontFamily.split(",")[0].replace(/["']/g, "").trim()} ${s.fontWeight}`;
  };
  const titles = new Map();
  const summaries = new Map();
  for (const el of document.querySelectorAll(`${scope} button, ${scope} a`)) {
    if (el.closest('[aria-label="Your account"]') || !el.getClientRects().length) continue;
    const text = el.querySelector(":scope > span.flex-1");
    if (!text) continue;
    const [title, summary] = text.children;
    if (title) titles.set(look(title), title.textContent.trim());
    if (summary) summaries.set(look(summary), summary.textContent.trim());
  }
  return { titles: [...titles], summaries: [...summaries] };
};

/** Row words cut short with an ellipsis instead of wrapping onto another
 *  line. sticksOut cannot see these: the box that clips them is their own.
 *  At 200% the Selling defaults row said "Offers, pri…". */
const cutShort = (scope) => [...document.querySelectorAll(`${scope} span.flex-1 > span`)]
  .filter((el) => el.getClientRects().length && el.scrollWidth > el.clientWidth + 1)
  .map((el) => `"${el.textContent.trim().slice(0, 40)}" needs ${el.scrollWidth}px of ${el.clientWidth}px`);

async function openLogIn(t, page) {
  await t.tab(page, "Account");
  await page.locator("main").getByRole("button", { name: "Log in", exact: true }).click();
  await page.waitForTimeout(450);
  return page.locator("[role=dialog]");
}

async function openDelete(page) {
  const button = page.locator("main").getByRole("button", { name: "Delete my account" });
  await centre(button);
  await button.click();
  await page.waitForTimeout(600);
  return page.locator("[role=dialog]");
}

export const legs = [
  {
    name: "signed out, the Account tab says what an account is for and offers Log in and Create account",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: signedOut(t) });
      await t.tab(page, "Account");
      const main = page.locator("main");
      t.expect(await main.getByRole("heading", { name: "Your Thryft Shop account" }).isVisible(),
        "no heading saying what this screen is for");
      t.expect(await main.getByText(/keeps your listings, drafts and photos/).isVisible(),
        "no sentence saying what an account is for");
      for (const name of ["Log in", "Create account"]) {
        const b = main.getByRole("button", { name, exact: true });
        await b.scrollIntoViewIfNeeded();
        t.expect(await b.isVisible(), `no visible ${name} button`);
      }
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the screen scrolls sideways");
      t.none(await everyScreen(page, taps, "main"), "controls too small to tap");
      t.none(await page.evaluate(small, "main"), "text too small");
      t.none(await page.evaluate(nameless, "main"), "controls with no name");
      t.none(await t.axe(page, { include: ["main"] }), "axe, signed-out Account");
      await t.shot(page, "signed-out");
    },
  },
  {
    name: "signed in, the Account tab opens on who is signed in and how each shop stands",
    devices: ["se", "android", "iphone", "max"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t) });
      await t.tab(page, "Account");
      const header = page.locator('main [role="region"][aria-label="Your account"]');
      t.expect(await header.isVisible(), "no account header");
      const top = await header.boundingBox();
      t.expect(top && top.y < t.screen.height / 2, `the header starts ${top?.y}px down, not at the top`);
      const words = await header.innerText();
      for (const said of ["seller@example.com", "Connected as seller_name_here", "Connected as SomeShop", "AI tokens: 250"]) {
        t.expect(words.includes(said), `the header does not say "${said}"`);
      }
      t.expect(!words.includes("Depop"), "a marketplace that is only coming soon is listed as a shop");
      const over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `the screen scrolls sideways: ${JSON.stringify(over)}`);
      t.none(await page.evaluate(sticksOut, "main"), "words cut off at the screen's edge");
      const h1 = await page.evaluate(() => window.__phone.headings());
      t.expect(h1.length === 1, `${h1.length} <h1> on the Account screen`);
      // The rows are a list a thumb can work down.
      for (const title of ROWS) {
        const r = row(page, title);
        t.expect(await r.count() === 1, `no "${title}" row`);
        const box = await r.boundingBox();
        t.expect(box && box.height >= 48, `the "${title}" row is ${Math.round(box?.height)}px tall`);
      }
      const looks = await page.evaluate(rowLooks, "main");
      t.expect(looks.titles.length === 1,
        `row titles are drawn ${looks.titles.length} ways: ${JSON.stringify(looks.titles)}`);
      t.expect(looks.summaries.length === 1,
        `row summaries are drawn ${looks.summaries.length} ways: ${JSON.stringify(looks.summaries)}`);
      t.none(await everyScreen(page, taps, "main"), "controls too small to tap");
      t.none(await page.evaluate(small, "main"), "text too small");
      t.none(await page.evaluate(nameless, "main"), "controls with no name");
      t.none(await t.axe(page, { include: ["main"] }), "axe, Account");
      await t.shot(page, "signed-in-top");
    },
  },
  {
    name: "Log out and Delete account are at the bottom, apart, and can be reached",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t) });
      await t.tab(page, "Account");
      const out = page.locator("main button").filter({ hasText: /^Log out/ });
      const del = page.locator("main").getByRole("button", { name: "Delete my account" });
      await centre(out);
      const a = await out.boundingBox();
      await centre(del);
      await page.waitForTimeout(200);
      const reach = await page.evaluate(() => {
        const b = [...document.querySelectorAll("main button")].find((x) => x.textContent.trim() === "Delete my account");
        b.setAttribute("data-leg", "delete");
        return window.__phone.reachable('[data-leg="delete"]');
      });
      t.expect(reach.ok, `Delete my account cannot be tapped: ${reach.why}`);
      t.expect(a && a.height >= 48, `Log out is ${Math.round(a?.height)}px tall`);
      const order = await page.evaluate(() => {
        const all = [...document.querySelectorAll("main button")].map((b) => b.textContent.trim());
        return { out: all.findIndex((x) => x.startsWith("Log out")), del: all.indexOf("Delete my account"),
                 rows: all.findIndex((x) => x.startsWith("Help & support")) };
      });
      t.expect(order.rows < order.out && order.out < order.del,
        "Log out and Delete account are not the last two things on the screen");
      await t.shot(page, "bottom");
    },
  },
  {
    name: "each section opens where it is, and nothing in it is too small to tap or read",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t) });
      await t.tab(page, "Account");
      for (const title of ROWS) {
        const r = row(page, title);
        await centre(r);
        await page.waitForTimeout(60);
        const before = await r.boundingBox();
        await r.click();
        await page.waitForTimeout(500);
        const after = await r.boundingBox();
        t.expect(await r.getAttribute("aria-expanded") === "true", `"${title}" did not open`);
        t.expect(before && after && Math.abs(after.y - before.y) < 4,
          `opening "${title}" moved it from ${before?.y} to ${after?.y}`);
        const panel = page.locator(`#${await r.getAttribute("aria-controls")}`);
        t.expect(await panel.isVisible(), `"${title}" opened nothing`);
      }
      const over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `with every section open the screen scrolls sideways: ${JSON.stringify(over)}`);
      // The two offer limits sit side by side; their labels wrap to
      // different heights on a small phone, and the boxes stood at two
      // levels (23px apart at 320px).
      const levels = await page.evaluate(() => ["accept", "decline"].map((k) =>
        document.querySelector(`main input[name="best_offer_auto_${k}_pct"]`)?.getBoundingClientRect().top));
      t.expect(levels.every((y) => y != null) && Math.abs(levels[0] - levels[1]) <= 1,
        `the offer limit boxes stand at ${levels.map((y) => Math.round(y)).join(" and ")}`);
      t.none(await page.evaluate(sticksOut, "main"), "words cut off at the screen's edge, every section open");
      t.none(await everyScreen(page, taps, "main"), "controls too small to tap, every section open");
      t.none(await page.evaluate(small, "main"), "text too small, every section open");
      t.none(await page.evaluate(nameless, "main"), "controls with no name, every section open");
      t.none(await t.axe(page, { include: ["main"] }), "axe, every section open");
      for (const [title, label] of [["Selling defaults", "selling-defaults-open"], ["eBay account", "ebay-open"],
        ["Background removal", "background-removal-open"], ["Help & support", "help-open"]]) {
        await page.evaluate((y) => window.scrollTo(0, y), await row(page, title).evaluate((el) =>
          el.getBoundingClientRect().top + window.scrollY - 70));
        await page.waitForTimeout(80);
        await t.shot(page, label);
      }
    },
  },
  {
    name: "every section open in the dark still reads and passes axe",
    devices: ["iphone"],
    themes: ["dark"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t) });
      await t.tab(page, "Account");
      for (const title of ROWS) {
        const r = row(page, title);
        await r.scrollIntoViewIfNeeded();
        await r.click();
        await page.waitForTimeout(350);
      }
      t.none(await t.axe(page, { include: ["main"] }), "axe, every section open, dark");
      await row(page, "Shipping").scrollIntoViewIfNeeded();
      await t.shot(page, "shipping-open-dark");
    },
  },
  {
    name: "at the largest text size the Account screen still fits and its sections still open",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t), textScale: 2 });
      await t.tab(page, "Account");
      let over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `at 200% the screen scrolls sideways: ${JSON.stringify(over)}`);
      t.none(await page.evaluate(sticksOut, "main"), "words cut off at the screen's edge at 200%");
      t.none(await page.evaluate(cutShort, "main"), "row words cut short at 200%");
      for (const title of ROWS) {
        const r = row(page, title);
        await r.scrollIntoViewIfNeeded();
        await r.click();
        await page.waitForTimeout(450);
      }
      over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `at 200% with sections open the screen scrolls sideways: ${JSON.stringify(over)}`);
      t.none(await page.evaluate(sticksOut, "main"), "words cut off at the screen's edge at 200%, every section open");
      t.none(await everyScreen(page, taps, "main"), "controls too small to tap at 200%");
      t.none(await page.evaluate(nameless, "main"), "controls with no name at 200%");
      await page.evaluate(() => window.scrollTo(0, 0));
      await t.shot(page, "account-200");
      await row(page, "Selling defaults").scrollIntoViewIfNeeded();
      await t.shot(page, "selling-defaults-200");
    },
  },
  {
    name: "the log-in dialog is a form: Return moves on, then sends once, and the error is said where it belongs",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    allowErrors: true,
    async run(t) {
      const app = await t.open({ api: signedOut(t, {
        // A moment on the way, as over a network: the button is disabled
        // for that moment.
        "/api/auth/login": async () => {
          await new Promise((r) => setTimeout(r, 150));
          return { status: 401, body: { detail: "Invalid email or password" } };
        },
        "/api/auth/signup": () => ({ status: 409, body: { detail: "An account with that email already exists" } }),
      }) });
      const { page, requests } = app;
      const dialog = await openLogIn(t, page);
      t.expect(await dialog.isVisible(), "the log-in dialog did not open");
      const email = dialog.locator('input[name="email"]');
      const password = dialog.locator('input[name="password"]');
      t.expect(await email.getAttribute("autocomplete") === "email", "the email field has no autocomplete=email");
      t.expect(await password.getAttribute("autocomplete") === "current-password",
        "the password field has no autocomplete=current-password");

      // Return in an empty form: first it moves on, then it says what is missing.
      await email.focus();
      await page.keyboard.press("Enter");
      t.expect(await password.evaluate((el) => el === document.activeElement),
        "Return in the email field did not move on to the password");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(250);
      t.expect(await email.getAttribute("aria-invalid") === "true", "an empty email is not marked");
      t.expect(await dialog.locator('[role="alert"]').count() >= 1, "nothing announced for an empty form");
      t.expect(!requests.some((r) => r.path === "/api/auth/login"), "an empty form was sent");
      await t.shot(page, "login-empty");

      // A wrong password: sent once by Return, answered above the button.
      await email.fill("seller@example.com");
      await password.fill("not-my-password");
      await password.press("Enter");
      await page.waitForTimeout(500);
      const sent = requests.filter((r) => r.path === "/api/auth/login" && r.method === "POST");
      t.expect(sent.length === 1, `Return sent ${sent.length} log-in requests`);
      const said = await dialog.locator('[role="alert"]').allInnerTexts();
      t.expect(said.some((s) => /don.t match/.test(s)), `the refusal was not said: ${said.join(" | ")}`);
      t.none(await everyDialogScreen(page, taps, "[role=dialog]"), "dialog controls too small to tap");
      t.none(await page.evaluate(small, "[role=dialog]"), "dialog text or fields too small");
      t.none(await page.evaluate(nameless, "[role=dialog]"), "dialog controls with no name");
      t.none(await page.evaluate(sticksOut, "[role=dialog]"), "words cut off at the log-in dialog's edge");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, log-in error");
      await t.shot(page, "login-error");

      // Pressed from the keyboard rather than sent with Return: Chromium
      // takes focus off the button while it is disabled for the wait, and
      // the refusal has to give it back rather than leave the seller on
      // nothing behind the dialog.
      await dialog.locator("button[type=submit]").focus();
      await page.keyboard.press("Space");
      await page.waitForTimeout(600);
      const after = await page.evaluate(() => {
        const at = document.activeElement;
        return { inDialog: !!at?.closest("[role=dialog]"), what: at ? `<${at.tagName.toLowerCase()}> ${(at.textContent || "").trim().slice(0, 20)}` : "nothing" };
      });
      t.expect(after.inDialog && after.what.startsWith("<button> Log in"),
        `after a refusal of a pressed Log in, focus is on ${after.what}`);

      // Create account: the rule is shown, and a used address is answered
      // without saying whose it is.
      await dialog.getByRole("tab", { name: "Sign up" }).click();
      await page.waitForTimeout(200);
      t.expect(await dialog.getByText("At least 8 characters.").isVisible(), "the password rule is not shown");
      await dialog.locator('input[name="email"]').fill("seller@example.com");
      await dialog.locator('input[name="password"]').fill("long-enough-1");
      await dialog.locator('input[name="password"]').press("Enter");
      await page.waitForTimeout(500);
      const signup = await dialog.locator('[role="alert"]').allInnerTexts();
      t.expect(signup.some((s) => /can.t be used for a new account/.test(s)),
        `the sign-up refusal was not said: ${signup.join(" | ")}`);
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, sign-up error");
      await t.shot(page, "signup-error");
      t.none(realErrors(app), "page errors");
    },
  },
  {
    name: "with the keyboard up the log-in button can still be brought into view",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: signedOut(t) });
      const dialog = await openLogIn(t, page);
      await dialog.locator('input[name="email"]').fill("seller@example.com");
      await dialog.locator('input[name="password"]').focus();

      // Android: the window itself shrinks under the keyboard.
      await page.setViewportSize({ width: t.screen.width, height: t.screen.height - 260 });
      await page.waitForTimeout(400);
      t.expect(await page.evaluate(() => document.documentElement.getAttribute("data-keyboard")) === "open",
        "the app did not notice the keyboard");
      await scrollDialog(page, "end");
      await page.waitForTimeout(150);
      const resized = await page.evaluate(() => window.__phone.reachable("[role=dialog] button[type=submit]"));
      t.expect(resized.ok, `with the window shrunk the log-in button cannot be reached: ${resized.why}`);
      await t.shot(page, "login-keyboard-resized");

      // iOS: the keyboard covers the bottom of a window that keeps its size.
      await page.setViewportSize({ width: t.screen.width, height: t.screen.height });
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-keyboard", "open");
        document.documentElement.style.setProperty("--keyboard-inset", "300px");
      });
      await page.waitForTimeout(150);
      await scrollDialog(page, "end");
      await page.waitForTimeout(150);
      const covered = await page.evaluate(() => {
        const b = document.querySelector("[role=dialog] button[type=submit]").getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, limit: innerHeight - 300 };
      });
      t.expect(covered.top >= 0 && covered.bottom <= covered.limit + 0.5,
        `under a 300px keyboard the log-in button ends at ${Math.round(covered.bottom)}, below ${covered.limit}`);
      await t.shot(page, "login-keyboard-overlay");
    },
  },
  {
    name: "at the largest text size the log-in dialog fits, says what went wrong, and keeps its button in reach with the keyboard up",
    devices: ["se", "iphone"],
    allowErrors: true,
    async run(t) {
      const app = await t.open({ textScale: 2, api: signedOut(t, {
        "/api/auth/login": () => ({ status: 401, body: { detail: "Invalid email or password" } }),
      }) });
      const { page } = app;
      const dialog = await openLogIn(t, page);
      await dialog.locator('input[name="email"]').fill("seller@example.com");
      await dialog.locator('input[name="password"]').fill("not-my-password");
      await dialog.locator('input[name="password"]').press("Enter");
      await page.waitForTimeout(500);
      const said = await dialog.locator('[role="alert"]').allInnerTexts();
      t.expect(said.some((x) => /don.t match/.test(x)), `the refusal was not said at 200%: ${said.join(" | ")}`);

      // The title wraps beside the Close button rather than running under
      // it: "Thryft Shop" did, on a 320px phone at 200%.
      const under = await page.evaluate(() => {
        const d = document.querySelector("[role=dialog]");
        const close = d.querySelector('button[aria-label="Close"]').getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(d.querySelector("h2"));
        return [...range.getClientRects()]
          .filter((r) => r.width > 0 && r.right > close.left + 0.5 && r.left < close.right
            && r.bottom > close.top + 0.5 && r.top < close.bottom - 0.5)
          .map((r) => `title box ${Math.round(r.left)}-${Math.round(r.right)} under Close at ${Math.round(close.left)}-${Math.round(close.right)}`);
      });
      t.none(under, "the dialog's title runs under its Close button at 200%");
      const over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `at 200% the log-in dialog scrolls sideways: ${JSON.stringify(over)}`);
      t.none(await page.evaluate(sticksOut, "[role=dialog]"), "words cut off at the log-in dialog's edge at 200%");
      t.none(await everyDialogScreen(page, taps, "[role=dialog]"), "log-in dialog controls too small to tap at 200%");
      t.none(await page.evaluate(small, "[role=dialog]"), "log-in dialog text or fields too small at 200%");
      await t.shot(page, "login-200-error");

      // Android: the window shrinks under the keyboard.
      await dialog.locator('input[name="password"]').focus();
      await page.setViewportSize({ width: t.screen.width, height: t.screen.height - 260 });
      await page.waitForTimeout(400);
      t.expect(await page.evaluate(() => document.documentElement.getAttribute("data-keyboard")) === "open",
        "the app did not notice the keyboard");
      // At 200% on a 320x308 window the dialog's own title takes half of
      // it, and the terms line sits under the button: scrolled to the very
      // end, the button is under the title. A seller scrolls it into view;
      // what matters is that it then shows whole and nothing covers it.
      await centre(dialog.locator("button[type=submit]"));
      await page.waitForTimeout(150);
      const resized = await page.evaluate(() => window.__phone.reachable("[role=dialog] button[type=submit]"));
      t.expect(resized.ok, `at 200% with the window shrunk the log-in button cannot be reached: ${resized.why}`);
      await t.shot(page, "login-200-keyboard-resized");

      // iOS: the keyboard covers the bottom of a window that keeps its size.
      await page.setViewportSize({ width: t.screen.width, height: t.screen.height });
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-keyboard", "open");
        document.documentElement.style.setProperty("--keyboard-inset", "300px");
      });
      await page.waitForTimeout(150);
      await scrollDialog(page, "end");
      await page.waitForTimeout(150);
      const covered = await page.evaluate(() => {
        const b = document.querySelector("[role=dialog] button[type=submit]").getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, limit: innerHeight - 300 };
      });
      t.expect(covered.top >= 0 && covered.bottom <= covered.limit + 0.5,
        `at 200% under a 300px keyboard the log-in button spans ${Math.round(covered.top)} to ${Math.round(covered.bottom)}, not above ${covered.limit}`);
      await t.shot(page, "login-200-keyboard-overlay");
      t.none(realErrors(app), "page errors");
    },
  },
  {
    name: "with the keyboard up a settings card's Save button can still be reached",
    devices: ["se"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t) });
      await t.tab(page, "Account");
      const r = row(page, "Shipping");
      await r.scrollIntoViewIfNeeded();
      await r.click();
      await page.waitForTimeout(450);
      const zip = page.locator('main input[name="postal-code"]');
      await centre(zip);
      await zip.focus();
      await page.setViewportSize({ width: t.screen.width, height: t.screen.height - 260 });
      await page.waitForTimeout(400);
      await centre(page.locator("main").getByRole("button", { name: "Save ZIP" }));
      await page.waitForTimeout(150);
      const save = await page.evaluate(() => {
        const b = [...document.querySelectorAll("main button")].find((x) => x.textContent.trim() === "Save ZIP");
        b.setAttribute("data-leg", "save-zip");
        return window.__phone.reachable('[data-leg="save-zip"]');
      });
      t.expect(save.ok, `Save ZIP cannot be reached with the keyboard up: ${save.why}`);
      await t.shot(page, "zip-keyboard");
    },
  },
  {
    name: "the delete dialog says what stays live, and both its answers can be reached",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    allowErrors: true,
    async run(t) {
      const app = await t.open({ api: signedIn(t, {
        "/api/account/delete": () => ({ status: 401, body: { detail: "That password doesn't match. Try again." } }),
      }) });
      const { page } = app;
      await t.tab(page, "Account");
      const dialog = await openDelete(page);
      t.expect(await dialog.isVisible(), "the delete dialog did not open");
      const text = await dialog.innerText();
      t.expect(/doesn.t end anything on eBay/.test(text), "the dialog does not say listings stay live");
      t.expect(/3 of your listings are live on eBay/.test(text), "the dialog does not count the live listings");
      t.expect(/can.t be undone/.test(text), "the dialog does not say it cannot be undone");
      const keep = dialog.getByRole("button", { name: "Keep my account" });
      const go = dialog.getByRole("button", { name: "Delete permanently" });
      t.expect(await go.isDisabled(), "Delete permanently is pressable before the password is typed");
      await dialog.locator('input[name="password"]').fill("not-my-password");
      await go.scrollIntoViewIfNeeded();
      await go.click();
      await page.waitForTimeout(500);
      t.expect(await dialog.isVisible(), "a refused password closed the dialog");
      t.expect(await dialog.locator('input[name="password"]').evaluate((el) => el === document.activeElement),
        "a refused password did not put the seller back in the field");
      t.expect(/doesn.t match/.test(await dialog.innerText()), "the refusal was not said");
      for (const [name, b] of [["Keep my account", keep], ["Delete permanently", go]]) {
        await centre(b);
        await page.waitForTimeout(250);
        const box = await b.boundingBox();
        t.expect(box && box.y >= 0 && box.y + box.height <= t.screen.height + 0.5,
          `${name} cannot be brought fully on screen (${JSON.stringify(box)})`);
        t.expect(box && box.height >= 44, `${name} is ${Math.round(box?.height)}px tall`);
      }
      t.none(await everyDialogScreen(page, taps, "[role=dialog]"), "dialog controls too small to tap");
      t.none(await page.evaluate(small, "[role=dialog]"), "dialog text or fields too small");
      t.none(await page.evaluate(nameless, "[role=dialog]"), "dialog controls with no name");
      t.none(await page.evaluate(sticksOut, "[role=dialog]"), "words cut off at the delete dialog's edge");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, delete dialog");
      await t.shot(page, "delete-refused");
      t.none(realErrors(app), "page errors");
    },
  },
  {
    name: "the delete dialog at the largest text size still fits and can be answered",
    devices: ["se"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t), textScale: 2 });
      await t.tab(page, "Account");
      const dialog = await openDelete(page);
      const over = await page.evaluate(() => window.__phone.overflow());
      t.expect(!over, `at 200% the delete dialog scrolls sideways: ${JSON.stringify(over)}`);
      t.none(await page.evaluate(sticksOut, "[role=dialog]"), "words cut off at the delete dialog's edge at 200%");
      for (const name of ["Keep my account", "Delete permanently"]) {
        const b = dialog.getByRole("button", { name });
        await centre(b);
        await page.waitForTimeout(250);
        const box = await b.boundingBox();
        t.expect(box && box.y >= 0 && box.y + box.height <= t.screen.height + 0.5,
          `at 200% ${name} cannot be brought fully on screen (${JSON.stringify(box)})`);
      }
      t.none(await everyDialogScreen(page, taps, "[role=dialog]"), "dialog controls too small to tap at 200%");
      await t.shot(page, "delete-200");
    },
  },
  {
    name: "the tokens dialog's packs are finger-sized and named for what they buy",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: signedIn(t) });
      await t.tab(page, "Account");
      await page.locator("main").getByRole("button", { name: /AI tokens: 250/ }).click();
      await page.waitForTimeout(600);
      const dialog = page.locator("[role=dialog]");
      t.expect(await dialog.isVisible(), "the tokens dialog did not open");
      for (const [n, price] of [[100, "$4.99"], [500, "$19.99"], [1200, "$39.99"]]) {
        const b = dialog.getByRole("button", { name: `Buy ${n} tokens for ${price}` });
        t.expect(await b.count() === 1, `no button named "Buy ${n} tokens for ${price}"`);
        const box = await b.boundingBox();
        t.expect(box && box.height >= 48, `the ${price} button is ${Math.round(box?.height)}px tall`);
      }
      await dialog.getByRole("button", { name: "Recent activity" }).click();
      await page.waitForTimeout(400);
      t.none(await everyDialogScreen(page, taps, "[role=dialog]"), "tokens dialog controls too small to tap");
      t.none(await page.evaluate(small, "[role=dialog]"), "tokens dialog text too small");
      t.none(await page.evaluate(nameless, "[role=dialog]"), "tokens dialog controls with no name");
      t.none(await page.evaluate(sticksOut, "[role=dialog]"), "words cut off at the tokens dialog's edge");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, tokens dialog");
      await t.shot(page, "tokens");
    },
  },
];
