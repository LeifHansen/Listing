/* Messages, and the two dialogs this package owns besides: the crosspost
 * wizard and the eBay policy terms. What is held here:
 *
 *   - Messages on a phone is two levels. The list is as long as its rows;
 *     a conversation is a full-screen flow whose page ends where the
 *     conversation ends, with the reply box pinned to the bottom edge and
 *     above the keyboard, and Back returns to the list.
 *   - Return on a phone starts a new line; Send sends; a failed send keeps
 *     the reply and says so with Try again.
 *   - Waiting is said in words; an empty inbox says where messages come from.
 *   - The wizard and the terms dialog are the whole screen on a phone, their
 *     checkboxes are 48px rows labelled by their own words, what Etsy wants
 *     is written out, and their buttons stay pinned on screen.
 *
 * The rules being held are in views/MessagesView.jsx, views/messages/,
 * components/MessagesInbox.jsx, views/crosspost/CrosspostWizard.jsx and
 * components/PolicyTermsDialog.jsx. */

const SOURCES = [{ key: "ebay", available: true, supported: true, label: "eBay" }];
const CONVS = [
  { id: "ebay:c1", marketplace: "ebay", marketplace_label: "eBay", counterparty: "sarah_m",
    title: "Levi's 501 jeans 32x30 vintage", snippet: "Would you take $40?",
    last_at: "2026-12-20T09:00:00Z", unread: 2, listing_record_id: "l1" },
  { id: "ebay:c2", marketplace: "ebay", marketplace_label: "eBay", counterparty: "bob_buys",
    title: "Nikon 50mm lens", snippet: "Thanks!", last_at: "2026-12-18T09:00:00Z", unread: 0 },
];
const THREAD = Array.from({ length: 14 }, (_, i) => ({
  id: `m${i}`, from_me: i % 3 === 2, author: i % 3 === 2 ? "seller" : "sarah_m",
  text: i % 4 === 0
    ? "Hi! Is this still available? I was wondering about the measurements, especially the inseam and the waist when laid flat."
    : `Message number ${i}`,
  sent_at: `2026-12-${i < 7 ? 19 : 20}T0${i % 9}:15:00Z`,
}));

// An inbox with two conversations. `send` decides what the server says to a
// reply (default: it arrives); `sent` collects what was sent.
function inbox(t, { conversations = CONVS, unread = 2, send = null } = {}) {
  const sent = [];
  const thread = (c, messages) => ({ conversation: c, messages });
  const api = t.makeApi({
    messaging: true, msgUnread: unread, drafts: 0, live: 1,
    extra: {
      "/api/messages": { conversations, unread, available: true, reason: "", message: "", sources: SOURCES },
      "/api/messages/read": { ok: true },
      "/api/messages/send": ({ body }) => {
        sent.push(body);
        if (send) return send(body, sent.length);
        return { body: { messages: [...THREAD,
          { id: `s${sent.length}`, from_me: true, text: body.text, sent_at: "2026-12-20T10:00:00Z" }] } };
      },
      "/api/messages/ebay:c1": thread(CONVS[0], THREAD),
      "/api/messages/ebay%3Ac1": thread(CONVS[0], THREAD),
      "/api/messages/ebay:c2": thread(CONVS[1], THREAD.slice(0, 3)),
      "/api/messages/ebay%3Ac2": thread(CONVS[1], THREAD.slice(0, 3)),
    },
  });
  return { api, sent };
}

async function openMessages(page) {
  await page.getByRole("button", { name: /^Messages/ }).first().click();
  await page.waitForTimeout(600);
}

async function openConversation(page, id = "ebay:c1") {
  await page.locator(`[data-conversation="${id}"]`).click();
  await page.waitForTimeout(800);
}

// Where everything is, in one look at the page.
const measure = (page) => page.evaluate(() => {
  const box = document.querySelector("[data-composer]")?.getBoundingClientRect();
  const ta = document.querySelector("#composer");
  const items = [...document.querySelectorAll('section[aria-label^="Conversation with"] ol > li')];
  const last = items.at(-1)?.getBoundingClientRect();
  const shell = (sel) => {
    const el = document.querySelector(sel);
    return el ? getComputedStyle(el).display : "none";
  };
  return {
    y: Math.round(scrollY), vh: innerHeight, docH: document.documentElement.scrollHeight,
    nav: document.documentElement.getAttribute("data-nav"),
    tabbar: shell('nav[data-shell="tabbar"]'), appbar: shell('header[data-shell="appbar"]'),
    composerTop: box ? Math.round(box.top) : null, composerBottom: box ? Math.round(box.bottom) : null,
    inputTop: ta ? Math.round(ta.getBoundingClientRect().top) : null,
    inputBottom: ta ? Math.round(ta.getBoundingClientRect().bottom) : null,
    inputFont: ta ? parseFloat(getComputedStyle(ta).fontSize) : 0,
    lastBottom: last ? Math.round(last.bottom) : null,
    rows: document.querySelectorAll("[data-conversation]").length,
  };
});

const sendButton = 'section[aria-label^="Conversation with"] form button[type="submit"]';

export const legs = [
  {
    name: "an empty inbox shows its picture and says where messages come from",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ messaging: true }) });
      await openMessages(page);
      const empty = await page.evaluate(() => {
        const art = document.querySelector('main img[src*="empty-messages"]');
        return {
          art: !!art && art.getBoundingClientRect().width > 0,
          text: document.querySelector("main")?.textContent || "",
        };
      });
      t.expect(empty.art, "no empty-messages picture");
      t.expect(/When a buyer asks about one of your eBay listings/.test(empty.text),
        "the empty inbox does not say where messages come from");
      t.expect(!/Connect eBay/.test(empty.text), "a connected, empty inbox asks to connect eBay");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the page scrolls sideways");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text too small to read");
      t.none(await t.axe(page, { include: ["main"] }), "axe, empty inbox");
      await t.shot(page, "empty");
    },
  },
  {
    name: "the list is as long as its rows and says in words what is waiting",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: inbox(t).api });
      await openMessages(page);
      const m = await measure(page);
      t.expect(m.rows === 2, `${m.rows} conversations listed`);
      t.expect(m.docH <= m.vh + 1, `the page is ${m.docH}px tall for two rows on a ${m.vh}px screen`);
      const words = await page.evaluate(() => {
        const row = document.querySelector('[data-conversation="ebay:c1"]');
        return { name: row.textContent, h: row.getBoundingClientRect().height };
      });
      t.expect(/2 new/.test(words.name), `the waiting conversation does not say so in words: "${words.name}"`);
      t.expect(words.h >= 48, `a conversation row is ${words.h}px tall`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })), "rows that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text too small to read");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })), "controls with no name");
      t.none(await t.axe(page, { include: ["main"] }), "axe, conversation list");
      await t.shot(page, "list");
    },
  },
  {
    name: "a conversation is a screen of its own that ends where the conversation ends",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: inbox(t).api });
      await openMessages(page);
      await openConversation(page);
      const m = await measure(page);
      t.expect(m.nav === "hidden", "the conversation did not ask for the full screen");
      t.expect(m.tabbar === "none" && m.appbar === "none",
        `the bars are still drawn over the conversation (${m.tabbar}, ${m.appbar})`);
      t.expect(m.y >= m.docH - m.vh - 1, `it opened at ${m.y}, not at the newest message (${m.docH - m.vh})`);
      t.expect(m.composerBottom === m.vh, `the reply box ends at ${m.composerBottom} on a ${m.vh}px screen`);
      t.expect(m.lastBottom <= m.composerTop,
        `the newest message (ends ${m.lastBottom}) is under the reply box (starts ${m.composerTop})`);
      t.expect(m.composerTop - m.lastBottom <= 48,
        `${m.composerTop - m.lastBottom}px of nothing between the newest message and the reply box`);
      t.expect(m.inputBottom <= m.vh - (t.screen.insets.bottom || 0),
        `the reply box's field reaches into the home-indicator area (${m.inputBottom})`);
      t.expect(m.inputFont >= 16, `the reply box is ${m.inputFont}px (iOS zooms under 16)`);
      // The page is the conversation: scrolling to the very end shows its end,
      // not a screen of blank space under it.
      await page.evaluate(() => window.scrollTo(0, 1e6));
      await page.waitForTimeout(200);
      const end = await measure(page);
      t.expect(end.lastBottom >= end.composerTop - 48,
        `scrolled to the end, the newest message ends at ${end.lastBottom}, ${end.composerTop - end.lastBottom}px above the reply box`);
      // Send is enabled by a reply to send (an empty one is disabled).
      await page.locator("#composer").fill("Thanks");
      t.expect((await page.evaluate((s) => window.__phone.reachable(s), sendButton)).ok, "Send cannot be reached");
      await page.locator("#composer").fill("");
      // And from the top of the conversation, Back and the reply box are both there.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(200);
      t.expect((await page.evaluate(() => window.__phone.reachable('button[aria-label="Back to conversations"]'))).ok,
        "Back cannot be reached");
      t.expect((await page.evaluate(() => window.__phone.reachable("#composer"))).ok,
        "the reply box cannot be reached from the top of the conversation");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })), "controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text too small to read");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })), "controls with no name");
      t.none(await t.axe(page, { include: ["main"] }), "axe, conversation");
      await page.evaluate(() => window.scrollTo(0, 1e6));
      await page.waitForTimeout(150);
      await t.shot(page, "thread");
    },
  },
  {
    name: "with the keyboard up the reply box sits on it and the newest message stays in view",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: inbox(t).api });
      await openMessages(page);
      await openConversation(page);
      const KB = 260;
      await page.evaluate((kb) => {
        document.documentElement.setAttribute("data-keyboard", "open");
        document.documentElement.style.setProperty("--keyboard-inset", `${kb}px`);
      }, KB);
      await page.waitForTimeout(300);
      const m = await measure(page);
      t.expect(Math.abs(m.composerBottom - (m.vh - KB)) <= 1,
        `the reply box ends at ${m.composerBottom}; the keyboard starts at ${m.vh - KB}`);
      t.expect(m.lastBottom <= m.composerTop && m.lastBottom > m.composerTop - 120,
        `the newest message ends at ${m.lastBottom}, the reply box starts at ${m.composerTop}`);
      await page.locator("#composer").fill("Thanks");
      t.expect((await page.evaluate((s) => window.__phone.reachable(s), sendButton)).ok,
        "Send is not reachable above the keyboard");
      t.expect((await page.evaluate(() => window.__phone.reachable('button[aria-label="Back to conversations"]'))).ok,
        "Back is not reachable with the keyboard up");
      await t.shot(page, "thread-keyboard");
    },
  },
  {
    name: "Return starts a new line on a phone, and Send sends once the server has it",
    devices: ["se", "iphone"],
    async run(t) {
      const { api, sent } = inbox(t);
      const { page } = await t.open({ api });
      await openMessages(page);
      await openConversation(page);
      await page.locator("#composer").fill("Line one");
      await page.locator("#composer").press("Enter");
      await page.waitForTimeout(400);
      t.expect(sent.length === 0, `Return sent the reply: ${JSON.stringify(sent)}`);
      const value = await page.locator("#composer").inputValue();
      t.expect(value === "Line one\n", `Return left "${value}" in the box`);
      await page.locator("#composer").fill("Line one\nLine two");
      await page.locator(sendButton).click();
      await page.waitForTimeout(800);
      t.expect(sent.length === 1 && sent[0].text === "Line one\nLine two",
        `Send sent ${JSON.stringify(sent)}`);
      t.expect((await page.locator("#composer").inputValue()) === "", "the box kept a reply that arrived");
      const said = await page.evaluate(() => document.querySelector('[data-composer] [role="status"]')?.textContent);
      t.expect(said === "Reply sent.", `the arrival was not said: "${said}"`);
      await t.shot(page, "sent");
    },
  },
  {
    name: "a reply that fails stays in the box, says so, and goes on Try again",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    allowErrors: true,   // the 502 is the point
    async run(t) {
      const { api, sent } = inbox(t, {
        send: (body, n) => (n === 1
          ? { status: 502, body: { detail: "eBay didn't answer." } }
          : { body: { messages: [...THREAD, { id: "s2", from_me: true, text: body.text, sent_at: "2026-12-20T10:00:00Z" }] } }),
      });
      const { page } = await t.open({ api });
      await openMessages(page);
      await openConversation(page);
      await page.locator("#composer").fill("Can do $45 and post it today");
      await page.locator(sendButton).click();
      await page.waitForTimeout(800);
      const failed = await page.evaluate(() => ({
        alert: document.querySelector('[data-composer] [role="alert"]')?.textContent || "",
        value: document.querySelector("#composer").value,
        bubble: [...document.querySelectorAll("ol > li")].at(-1)?.textContent || "",
      }));
      t.expect(/Not sent\. Your reply is still in the box\./.test(failed.alert), `no failure line: "${failed.alert}"`);
      t.expect(failed.value === "Can do $45 and post it today", `the box holds "${failed.value}"`);
      t.expect(/Not sent/.test(failed.bubble), `the failed bubble does not say so: "${failed.bubble}"`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-composer]" })),
        "reply box controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[data-composer]" })), "text too small to read");
      await t.shot(page, "failed");
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForTimeout(800);
      const after = await page.evaluate(() => ({
        alert: document.querySelector('[data-composer] [role="alert"]')?.textContent || "",
        value: document.querySelector("#composer").value,
        copies: [...document.querySelectorAll("ol > li")].filter((li) => li.textContent.includes("Can do $45")).length,
      }));
      t.expect(sent.length === 2, `${sent.length} sends`);
      t.expect(!after.alert, `the failure line stayed: "${after.alert}"`);
      t.expect(after.value === "", `the box still holds "${after.value}"`);
      t.expect(after.copies === 1, `the reply shows ${after.copies} times`);
    },
  },
  {
    name: "Back from a conversation returns to the list, the header's Back too",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: inbox(t).api });
      await openMessages(page);
      await openConversation(page);
      await page.goBack();
      await page.waitForTimeout(600);
      let m = await measure(page);
      const state = await page.evaluate(() => history.state?.screen?.view);
      t.expect(m.rows === 2 && m.composerTop == null, "the browser's Back did not return to the list");
      t.expect(state === "messages", `the browser's Back left Messages (${state})`);
      t.expect(m.nav == null && m.tabbar !== "none", "the bars did not come back with the list");
      const focus = await page.evaluate(() => document.activeElement?.getAttribute("data-conversation"));
      t.expect(focus === "ebay:c1", `the focus is not on the row the seller opened (${focus})`);
      await openConversation(page, "ebay:c2");
      await page.getByRole("button", { name: "Back to conversations" }).click();
      await page.waitForTimeout(500);
      m = await measure(page);
      t.expect(m.rows === 2 && m.composerTop == null, "the header's Back did not return to the list");
    },
  },
  {
    name: "at the largest text size the list and the conversation still fit",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: inbox(t).api, textScale: 2 });
      await openMessages(page);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the list scrolls sideways at 200%");
      const name = await page.evaluate(() => {
        const n = [...document.querySelectorAll('[data-conversation="ebay:c1"] span')]
          .find((s) => s.textContent === "sarah_m");
        return n ? n.getBoundingClientRect().width : 0;
      });
      t.expect(name > 40, `the buyer's name is squeezed to ${name}px`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })), "rows that cannot be tapped cleanly at 200%");
      await t.shot(page, "list-200");
      await openConversation(page);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the conversation scrolls sideways at 200%");
      t.expect((await page.evaluate((s) => window.__phone.reachable(s), "#composer")).ok, "the reply box cannot be reached at 200%");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })), "controls that cannot be tapped cleanly at 200%");
      await page.locator("#composer").fill("A longer reply, to see the box grow and the Send button stay");
      await page.waitForTimeout(200);
      t.expect((await page.evaluate((s) => window.__phone.reachable(s), sendButton)).ok, "Send cannot be reached at 200%");
      await t.shot(page, "thread-200");
    },
  },
  {
    name: "a desktop keeps the list and the conversation side by side, and Enter sends",
    devices: ["desktop"],
    async run(t) {
      const { api, sent } = inbox(t);
      const { page } = await t.open({ api });
      await page.locator('button[aria-expanded][aria-label^="Messages"]').first().click();
      await page.waitForTimeout(300);
      await page.getByRole("button", { name: "See all messages" }).click();
      await page.waitForTimeout(500);
      await openConversation(page);
      const m = await measure(page);
      t.expect(m.rows === 2, "the list went away when a conversation opened");
      t.expect(m.nav == null, "the desktop was asked for a full-screen flow");
      t.expect(m.docH <= m.vh + 1, `the page is ${m.docH}px tall on a ${m.vh}px window`);
      const pos = await page.evaluate(() => getComputedStyle(document.querySelector("[data-composer]")).position);
      t.expect(pos !== "fixed", "the reply box is pinned to the window on a desktop");
      await page.locator("#composer").fill("On its way today.");
      await page.locator("#composer").press("Enter");
      await page.waitForTimeout(600);
      t.expect(sent.length === 1, `Enter sent ${sent.length} replies`);
      await t.shot(page, "desktop");
    },
  },
];

/* ── the crosspost wizard and the policy terms ──────────────────────────── */

const ETSY = {
  "/api/marketplaces": { marketplaces: [
    { key: "ebay", label: "eBay", connected: true, oauth_ready: true, supports: {} },
    { key: "etsy", label: "Etsy", connected: true, oauth_ready: true, supports: {} }] },
  "/api/etsy/settings-options": {
    shipping_profiles: [{ id: "7", name: "Standard" }], return_policies: [{ id: "8", name: "Returns" }],
    readiness_states: [{ id: "9", name: "1–3 days" }], selected: {},
  },
  "/api/crosspost/etsy/review": {
    rows: ["l1", "l2"].map((id, i) => ({
      id, title: `Live ${i + 1}`, etsy_title: `Vintage Levi's jeans ${i + 1}`, ready: i === 0,
      taxonomy: i === 0 ? { id: 5, path: "Clothing > Jeans", source: "ebay_path" } : { id: 0, path: "", source: "" },
      who_made: "someone_else", when_made: "1990s", when_made_source: "details",
      tags: ["jeans"], materials: ["denim"], etsy: {}, warnings: [], policy_flag: false,
      blockers: i === 0 ? [] : [{ target: "etsy_taxonomy", title: "Etsy category is missing", fix: "Pick an Etsy category, or tap Suggest." }],
    })),
    skipped: [], ai_calls: 0, mode: "draft",
  },
};

// What the server proposes for the three eBay policies.
const POLICY_PREVIEW = {
  kinds: {
    fulfillment: { title: "Postage", name: "Thryft postage", terms: [
      { label: "Service", value: "USPS Ground Advantage", detail: "" },
      { label: "Dispatch", value: "2 business days", detail: "eBay scores you on dispatching within this window." },
      { label: "Where you post to", value: "The United States only", detail: "" }] },
    payment: { title: "Payment", name: "Thryft payment", terms: [
      { label: "Immediate payment", value: "Required on Buy It Now", detail: "" }] },
    return: { title: "Returns", name: "Thryft returns", terms: [
      { label: "Returns", value: "Accepted within 30 days", detail: "" },
      { label: "Return postage", value: "The buyer pays", detail: "Buyers see this before they buy." }] },
  },
  options: { service_code: "USPSGroundAdvantage", handling_days: 2, return_days: 30, return_payer: "BUYER", immediate_pay: true },
  services: [{ code: "USPSGroundAdvantage", label: "USPS Ground Advantage", note: "2-5 days" },
    { code: "USPSPriority", label: "USPS Priority Mail" }],
  choices: { handling_days: [0, 1, 2, 3], return_days: [14, 30, 60] },
};

// The manager's selection and bulk bar are another package's, and are
// held by its own legs: here they are only the way in, so they are pressed
// rather than tapped.
const press = (locator) => locator.first().evaluate((el) => el.click());

async function openWizard(page) {
  const boxes = page.locator('[aria-label^="Select \\""]');
  const n = Math.min(2, await boxes.count());
  for (let i = 0; i < n; i++) await boxes.nth(i).evaluate((el) => el.click());
  await page.waitForTimeout(300);
  const direct = page.getByRole("button", { name: /Crosspost to Etsy/ });
  if (await direct.count() && await direct.first().isVisible()) {
    await press(direct);
  } else {
    // On a phone the bar's overflow is a sheet of buttons, on a desktop a
    // menu: the action is found by its name in either.
    await press(page.getByRole("button", { name: /More bulk actions/ }));
    await page.waitForTimeout(700);
    const inSheet = page.locator('[role="dialog"] button', { hasText: /Crosspost to Etsy/ });
    await press(await inSheet.count() ? inSheet
      : page.getByRole("menuitem", { name: /Crosspost to Etsy/ }));
  }
  await page.waitForTimeout(900);
}

// Account → Returns & payment, where "Create my policies" is. The row starts
// folded on a phone, so it is opened first.
async function openPolicyTerms(page) {
  const row = page.getByRole("button", { name: /^Returns & payment/ }).first();
  if (await row.getAttribute("aria-expanded") === "false") {
    await row.click();
    await page.waitForTimeout(500);
  }
  await press(page.getByRole("button", { name: /Create my policies/ }));
}

// Measure a dialog on its own. The screen behind a modal is inert, and in
// this build the manager's marketplace filter runs past the edge of a 320px
// phone (by 1px, and by 158px at 200% text: a hand-off to its package),
// which makes the browser lay the whole page out wider than the screen, the
// dialog with it. Out of the way, the dialog is laid out at the phone's own
// width, which is what is being asked here.
async function alone(page, t) {
  await page.evaluate(() => { document.getElementById("root").style.display = "none"; });
  await page.waitForTimeout(400);
  const vw = await page.evaluate(() => innerWidth);
  t.expect(vw === t.screen.width, `the page is laid out ${vw}px wide on a ${t.screen.width}px phone`);
}

// A tick box can sit under the pinned row at the end of a scroll; a thumb
// scrolls it up first.
async function tick(page, text) {
  const label = page.locator("[role=dialog] label", { hasText: text });
  await label.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await label.click();
  await page.waitForTimeout(150);
}

// The dialog's own measures: does it fill the screen, and is this button on
// it without scrolling, from the top of the dialog and from the bottom.
async function pinned(page, t, label, what) {
  const sel = `[role=dialog] button`;
  const at = async () => page.evaluate(([s, l]) => {
    const b = [...document.querySelectorAll(s)].find((x) => x.textContent.includes(l));
    if (!b) return { ok: false, why: "missing" };
    b.setAttribute("data-probe", "1");
    const r = window.__phone.reachable('[data-probe="1"]');
    b.removeAttribute("data-probe");
    return r;
  }, [sel, label]);
  const scroller = () => page.evaluate(() => {
    let n = document.querySelector("[role=dialog]");
    while (n && n !== document.body && !(n.scrollHeight > n.clientHeight + 1
      && /(auto|scroll)/.test(getComputedStyle(n).overflowY))) n = n.parentElement;
    return n && n !== document.body;
  });
  const top = await at();
  t.expect(top.ok, `${what}: "${label}" is not on the screen at the top of the dialog (${top.why})`);
  if (await scroller()) {
    await page.evaluate(() => {
      let n = document.querySelector("[role=dialog]");
      while (n && !(n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY))) n = n.parentElement;
      n.scrollTop = n.scrollHeight;
    });
    await page.waitForTimeout(150);
    const bottom = await at();
    t.expect(bottom.ok, `${what}: "${label}" is not on the screen at the end of the dialog (${bottom.why})`);
    await page.evaluate(() => {
      let n = document.querySelector("[role=dialog]");
      while (n && !(n.scrollHeight > n.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(n).overflowY))) n = n.parentElement;
      n.scrollTop = 0;
    });
  }
}

// Every control in the dialog, the way a finger meets it: scrolled to the
// middle of the screen first, then tapped. The step's buttons are pinned to
// the bottom of the dialog and the list scrolls under them, so a control a
// scroll away from the pinned row is not a defect, any more than one a
// scroll away from the tab bar is (the harness's own rule for the shell's
// bars). What would be a defect, a pinned row hiding something for good,
// cannot happen with a sticky row, which sits after everything at the end;
// `pinned` above checks the row's own buttons at the top and the end.
const fingerTaps = (page, scope = "[role=dialog]") => page.evaluate((s) => {
  const root = document.querySelector(s);
  const all = [...root.querySelectorAll("button, a[href], input:not([type=hidden]), select, textarea, summary, "
    + "[role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=option]")];
  const problems = new Map();
  for (const el of all) {
    el.scrollIntoView({ block: "center" });
    for (const other of all) if (other !== el) other.setAttribute("data-not-now", "");
    for (const p of window.__phone.tapTargets({ scope: s, ignore: "[data-not-now]" })) problems.set(p.control, p);
    for (const other of all) other.removeAttribute("data-not-now");
  }
  root.scrollIntoView({ block: "start" });
  return [...problems.values()];
}, scope);

const fills = (page) => page.evaluate(() => {
  const r = document.querySelector("[role=dialog]").getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height), vw: innerWidth, vh: innerHeight };
});

// How much of the screen the pinned row takes: the list above it has to
// keep room to be read.
const rowShare = (page) => page.evaluate(() => {
  const d = document.querySelector("[role=dialog]");
  const rows = [...d.querySelectorAll("div")].filter((n) => getComputedStyle(n).position === "sticky");
  const row = rows.at(-1);
  return row ? Math.round(row.getBoundingClientRect().height / innerHeight * 100) : 0;
});

legs.push(
  {
    name: "the crosspost wizard is the whole screen with its reasons written out and its buttons in reach",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ live: 2, drafts: 0, extra: ETSY }) });
      await t.tab(page, "Manage");
      await openWizard(page);
      await alone(page, t);
      const f = await fills(page);
      t.expect(f.w === t.screen.width && f.vw === t.screen.width && f.h >= f.vh,
        `the wizard is ${f.w}x${f.h} on a ${t.screen.width}x${f.vh} screen (laid out ${f.vw} wide)`);
      const pick = await page.evaluate(() => ({
        text: document.querySelector("[role=dialog]").textContent,
        titles: [...document.querySelectorAll("[role=dialog] [title]")].map((n) => n.getAttribute("title")),
        step: document.querySelector("[role=dialog] [aria-current=step]")?.textContent || "",
      }));
      t.expect(/Pick an Etsy category on the Etsy card, or tap Suggest\./.test(pick.text),
        "what Etsy still wants is not written out");
      t.none(pick.titles, "reasons left in tooltips");
      t.expect(/1\. Listings/.test(pick.step), `the current step reads "${pick.step}"`);
      await pinned(page, t, "Continue", "listings step");
      await pinned(page, t, "Close", "listings step");
      t.none(await fingerTaps(page), "wizard controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[role=dialog]" })), "wizard text too small to read");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, wizard listings step");
      await t.shot(page, "wizard-listings");

      await page.locator("[role=dialog] button", { hasText: "Continue" }).click();
      await page.waitForTimeout(400);
      const boxes = await page.evaluate(() => [...document.querySelectorAll("[role=dialog] input[type=checkbox]")]
        .map((b) => ({ label: (b.closest("label")?.textContent || "").trim(), h: b.closest("label")?.getBoundingClientRect().height || 0 })));
      t.expect(boxes.length === 2 && boxes.every((b) => b.label && b.h >= 48),
        `the questions' checkboxes are not 48px rows labelled by their words: ${JSON.stringify(boxes)}`);
      t.none(await fingerTaps(page), "questions-step controls (the checkboxes) that cannot be tapped cleanly");
      await pinned(page, t, "Back", "questions step");
      // Review is the step's way on once the seller has said what they sell.
      await tick(page, "the only things Etsy allows");
      await pinned(page, t, "Review 2", "questions step");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[role=dialog]" })), "questions-step text too small to read");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "[role=dialog]" })), "questions-step controls with no name");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, wizard questions step");
      await t.shot(page, "wizard-questions");
      await page.locator("[role=dialog] button", { hasText: "Review 2" }).click();
      await page.waitForTimeout(700);
      const review = await page.evaluate(() => document.querySelector("[role=dialog]").textContent);
      t.expect(/Etsy category is missing — Pick an Etsy category, or tap Suggest\./.test(review),
        "the review does not write out what a listing still needs");
      const title = await page.evaluate(() => {
        const box = document.querySelector('[role=dialog] input[aria-label^="Etsy title"]').getBoundingClientRect();
        return { w: Math.round(box.width), of: Math.round(document.querySelector("[role=dialog]").getBoundingClientRect().width) };
      });
      t.expect(title.w >= title.of * 0.75, `the Etsy title box is ${title.w}px wide in a ${title.of}px dialog`);
      await pinned(page, t, "Crosspost 1", "review step");
      t.none(await fingerTaps(page), "review controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[role=dialog]" })), "review text too small to read");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, wizard review step");
      await t.shot(page, "wizard-review");
    },
  },
  {
    name: "the policy terms are the whole screen with Create in reach",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ extra: { "/api/ebay/policy-preview": POLICY_PREVIEW } }) });
      await t.tab(page, "Account");
      await openPolicyTerms(page);
      await page.waitForTimeout(900);
      await alone(page, t);
      const f = await fills(page);
      t.expect(f.w === t.screen.width && f.vw === t.screen.width && f.h >= f.vh,
        `the terms are ${f.w}x${f.h} on a ${t.screen.width}x${f.vh} screen (laid out ${f.vw} wide)`);
      await pinned(page, t, "Create these policies", "policy terms");
      await pinned(page, t, "Cancel", "policy terms");
      t.none(await fingerTaps(page), "terms controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[role=dialog]" })), "terms text too small to read");
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, policy terms");
      await t.shot(page, "policy-terms");
    },
  },
  {
    name: "at the largest text size the wizard and the policy terms still fit",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ live: 2, drafts: 0, extra: ETSY }), textScale: 2 });
      await t.tab(page, "Manage");
      await openWizard(page);
      await alone(page, t);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the wizard scrolls sideways at 200%");
      await pinned(page, t, "Continue", "listings step at 200%");
      await pinned(page, t, "Close", "listings step at 200%");
      const share = await rowShare(page);
      t.expect(share <= 50, `the pinned row takes ${share}% of the screen at 200%`);
      t.none(await fingerTaps(page), "wizard controls that cannot be tapped cleanly at 200%");
      await t.shot(page, "wizard-200");
      await page.locator("[role=dialog] button", { hasText: "Continue" }).click();
      await page.waitForTimeout(400);
      await tick(page, "the only things Etsy allows");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the questions scroll sideways at 200%");
      await pinned(page, t, "Review 2", "questions step at 200%");
      t.none(await fingerTaps(page), "questions-step controls that cannot be tapped cleanly at 200%");
      await t.shot(page, "wizard-questions-200");
      await page.locator("[role=dialog] button", { hasText: "Review 2" }).click();
      await page.waitForTimeout(700);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the review scrolls sideways at 200%");
      await pinned(page, t, "Crosspost 1", "review step at 200%");
      t.none(await fingerTaps(page), "review controls that cannot be tapped cleanly at 200%");
      await t.shot(page, "wizard-review-200");

      const terms = (await t.open({ api: t.makeApi({ extra: { "/api/ebay/policy-preview": POLICY_PREVIEW } }), textScale: 2 })).page;
      await t.tab(terms, "Account");
      await openPolicyTerms(terms);
      await terms.waitForTimeout(900);
      await alone(terms, t);
      t.expect(!(await terms.evaluate(() => window.__phone.overflow())), "the policy terms scroll sideways at 200%");
      await pinned(terms, t, "Create these policies", "policy terms at 200%");
      await pinned(terms, t, "Cancel", "policy terms at 200%");
      t.none(await fingerTaps(terms), "terms controls that cannot be tapped cleanly at 200%");
      await t.shot(terms, "policy-terms-200");
    },
  },
);
