/* The phone shell: the tab bar, the app bar, and what a full-screen flow does
 * to them. The rules being held are in styles/tokens.css ("the screen's
 * edges") and components/shell/. */

const TABS = ["Home", "Shop", "List", "Manage", "Account"];
const busy = (t) => t.makeApi({ drafts: 3, live: 12, unread: 12, messaging: true, msgUnread: 3 });

/* ── Helpers for the legs below ────────────────────────────────────────── */

const settle = (page, ms = 450) => page.waitForTimeout(ms);
const scrollY = (page) => page.evaluate(() => Math.round(window.scrollY));
const screenNow = (page) => page.evaluate(() => history.state?.screen?.view || null);
const editorOpen = (page) => page.evaluate(() => !!document.querySelector('button[aria-label="Close this listing"]'));

/** A stand-in for the Capacitor shell, installed before the app's own
 *  scripts on every load of the page from now on: enough of
 *  window.Capacitor for the app to believe it runs inside the Android (or
 *  iOS) app, and a record of what it asked the plugins. The page is
 *  reloaded into it. The network is unchanged: the web build has no
 *  API_BASE, so every request still goes to the pretend server. */
async function asNative(app, platform = "android") {
  await app.context.addInitScript((p) => {
    const cap = { listeners: {}, minimized: 0, bars: [], statusBar: [] };
    window.__cap = cap;
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => p,
      Plugins: {
        App: {
          addListener: (name, fn) => {
            (cap.listeners[name] ||= []).push(fn);
            return Promise.resolve({ remove() {} });
          },
          minimizeApp: () => { cap.minimized += 1; return Promise.resolve(); },
        },
        SystemBars: { setStyle: (o) => { cap.bars.push(o?.style); return Promise.resolve(); } },
      },
    };
  }, platform);
  await app.page.reload({ waitUntil: "networkidle" });
  await settle(app.page, 350);
}

/** One press of Android's Back button, as the shell delivers it. */
async function pressBack(page) {
  await page.evaluate(() => (window.__cap.listeners.backButton || []).forEach((f) => f({ canGoBack: true })));
  await settle(page, 600);
}

/** Tap the card whose title contains `title`, wherever the grid puts it. */
async function tapCard(page, title) {
  const ok = await page.evaluate((text) => {
    const leaf = [...document.querySelectorAll("main *")]
      .find((n) => n.children.length === 0 && n.textContent.includes(text));
    if (!leaf) return false;
    (leaf.closest("button, a, [role=button]") || leaf).click();
    return true;
  }, title);
  if (!ok) throw new Error(`No card titled "${title}" on screen`);
  await page.waitForSelector('button[aria-label="Close this listing"]', { timeout: 5000 });
  await settle(page, 600);
}

/** Close the open listing the way a seller does: its own Back, and "Close"
 *  when a live listing asks. */
async function closeListing(page) {
  await page.evaluate(() => document.querySelector('button[aria-label="Close this listing"]').click());
  await settle(page, 500);
  if (await page.evaluate(() => !!document.querySelector("[role=dialog], [role=alertdialog]"))) {
    await settle(page, 700); // a confirm may not take a tap the instant it opens
    await page.evaluate(() => {
      const b = [...document.querySelectorAll("[role=dialog] button, [role=alertdialog] button")]
        .find((x) => /^(Close|Leave|Discard|Yes)/i.test(x.textContent.trim()));
      b?.click();
    });
  }
  await page.waitForFunction(() => !document.querySelector('button[aria-label="Close this listing"]'),
    null, { timeout: 5000 });
  await settle(page, 900);
}

/** Where the card titled `title` sits on screen now, or null. */
const cardTop = (page, title) => page.evaluate((text) => {
  const leaf = [...document.querySelectorAll("main *")]
    .find((n) => n.children.length === 0 && n.textContent.includes(text));
  return leaf ? Math.round(leaf.getBoundingClientRect().top) : null;
}, title);

/** The connection strip as it is drawn now: its words, where it sits
 *  against the app bar (whichever header is showing), and anything that
 *  overlaps it or is drawn over it. */
const connectionStrip = (page) => page.evaluate(() => {
  const region = document.querySelector('[data-banner="connection"]');
  const strip = region?.firstElementChild;
  const header = [...document.querySelectorAll("header")]
    .find((h) => h.getBoundingClientRect().height > 0 && getComputedStyle(h).display !== "none");
  const out = {
    regions: document.querySelectorAll('[data-banner="connection"]').length,
    role: region?.getAttribute("role"),
    live: region?.getAttribute("aria-live"),
    text: (region?.textContent || "").trim(),
    appBarBottom: header ? Math.round(header.getBoundingClientRect().bottom) : 0,
    covered: [],
    onTop: true,
  };
  if (!strip) return out;
  const r = strip.getBoundingClientRect();
  Object.assign(out, { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) });
  const meets = (a) => a.width > 0 && a.height > 0 && a.left < r.right - 1 && a.right > r.left + 1 && a.top < r.bottom - 1 && a.bottom > r.top + 1;
  for (const el of document.querySelectorAll("button, a[href], input, select, textarea, [role=button], [role=tab], [role=switch]")) {
    if (strip.contains(el)) continue;
    const a = el.getBoundingClientRect();
    if (meets(a)) out.covered.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 30)}"`);
  }
  // Probe a row of points across the strip: each must hit the strip itself.
  for (let i = 1; i < 6; i++) {
    const x = r.left + (r.width * i) / 6;
    const hit = document.elementFromPoint(x, r.top + r.height / 2);
    if (!hit || !strip.contains(hit)) out.onTop = false;
  }
  return out;
});

export const legs = [
  {
    name: "no tab makes the page scroll sideways",
    devices: ["se", "android", "iphone", "max", "tablet"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      for (const name of TABS) {
        await t.tab(page, name);
        const over = await page.evaluate(() => window.__phone.overflow());
        t.expect(!over, `${name} is wider than the screen: ${JSON.stringify(over)}`);
      }
    },
  },
  {
    name: "the tab bar has five named, finger-sized tabs above the home indicator",
    devices: ["se", "android", "iphone", "max"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      const bar = await page.evaluate(() => {
        const nav = document.querySelector('nav[data-shell="tabbar"]');
        const r = nav.getBoundingClientRect();
        return {
          bottom: r.bottom, left: r.left, right: r.right,
          tabs: [...nav.querySelectorAll("button")].map((b) => {
            const q = b.getBoundingClientRect();
            const label = b.querySelector("span.truncate");
            return { name: b.getAttribute("aria-label"), w: q.width, h: q.height,
                     font: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
                     clipped: label ? label.scrollWidth > label.clientWidth : true };
          }),
        };
      });
      const { insets } = t.screen;
      t.expect(bar.tabs.map((x) => x.name).join(",") === TABS.join(","), `tabs are ${bar.tabs.map((x) => x.name)}`);
      t.expect(bar.bottom <= t.screen.height - (insets.bottom || 0) + 0.5,
        `the bar ends at ${bar.bottom}, inside the ${insets.bottom || 0}px home-indicator area`);
      t.expect(bar.left >= 0 && bar.right <= t.screen.width, "the bar is wider than the screen");
      for (const x of bar.tabs) {
        t.expect(x.w >= 48 && x.h >= 48, `${x.name} tab is ${Math.round(x.w)}x${Math.round(x.h)}`);
        t.expect(x.font >= 12, `${x.name} label is ${x.font}px`);
        t.expect(!x.clipped, `${x.name} label is cut off`);
      }
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: 'nav[data-shell="tabbar"]' })),
        "tabs that cannot be tapped cleanly");
      t.none(await t.axe(page, { include: ['[data-shell="tabbar"]'] }), "axe, tab bar");
      await t.shot(page, "home");
    },
  },
  {
    name: "the app bar sits under the status bar and its buttons are finger-sized",
    devices: ["se", "android", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      for (const name of ["Home", "Manage", "Account"]) {
        await t.tab(page, name);
        const bar = await page.evaluate(() => window.__phone.rect('header[data-shell="appbar"]'));
        t.expect(bar && bar.shown, `no app bar on ${name}`);
        t.expect(bar.y >= (t.screen.insets.top || 0) - 0.5,
          `on ${name} the app bar starts at ${bar.y}, under the ${t.screen.insets.top}px status bar`);
        t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: 'header[data-shell="appbar"]' })),
          `app bar controls on ${name} that cannot be tapped cleanly`);
        t.none(await page.evaluate(() => window.__phone.unnamed({ scope: 'header[data-shell="appbar"]' })),
          `app bar controls on ${name} with no name`);
      }
      t.none(await t.axe(page, { include: ['[data-shell="appbar"]'] }), "axe, app bar");
    },
  },
  {
    name: "every screen has one heading for a screen reader and at most one on screen",
    devices: ["iphone"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      for (const name of TABS) {
        await t.tab(page, name);
        const h1 = await page.evaluate(() => window.__phone.headings());
        t.expect(h1.length === 1, `${name} has ${h1.length} <h1>: ${h1.map((h) => h.text).join(" | ")}`);
        t.expect(h1.filter((h) => h.visible).length <= 1, `${name} shows more than one <h1>`);
      }
    },
  },
  {
    name: "an open listing takes the whole screen and keeps its way back in reach",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 2 }) });
      await t.tab(page, "List");
      await page.getByRole("button", { name: /Review & List/i }).first().evaluate((el) => el.click());
      await page.waitForTimeout(1200);
      const state = await page.evaluate(() => ({
        nav: document.documentElement.getAttribute("data-nav"),
        tabbar: getComputedStyle(document.querySelector('nav[data-shell="tabbar"]')).display,
        appbar: getComputedStyle(document.querySelector('header[data-shell="appbar"]')).display,
      }));
      t.expect(state.nav === "hidden", "the editor did not ask for the full screen");
      t.expect(state.tabbar === "none" && state.appbar === "none",
        `the bars are still drawn over the editor (${state.tabbar}, ${state.appbar})`);
      await page.evaluate(() => window.scrollTo(0, 900));
      await page.waitForTimeout(350);
      const back = await page.evaluate(() => window.__phone.reachable('button[aria-label="Close this listing"]'));
      t.expect(back.ok, `Back cannot be reached once the form is scrolled: ${back.why}`);
      const top = await page.evaluate(() => window.__phone.rect(".flow-header"));
      t.expect(top && top.y >= (t.screen.insets.top || 0) - 0.5,
        `the editor's header is under the status bar (y ${top?.y})`);
      await t.shot(page, "editor-scrolled");
    },
  },
  {
    name: "notifications open as a full-screen sheet over an inert page",
    devices: ["iphone"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      await page.getByRole("button", { name: /^Notifications/ }).click();
      await page.waitForTimeout(450);
      const sheet = await page.evaluate(() => {
        const d = document.querySelector("[role=dialog]");
        const r = d?.getBoundingClientRect();
        return d && { w: r.width, h: r.height, inert: document.getElementById("root").inert };
      });
      t.expect(sheet, "no dialog opened");
      t.expect(sheet && sheet.w === t.screen.width && sheet.h === t.screen.height,
        `the sheet is ${sheet?.w}x${sheet?.h} on a ${t.screen.width}x${t.screen.height} screen`);
      t.expect(sheet?.inert, "the page behind the sheet can still be reached");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[role=dialog]" })),
        "sheet controls that cannot be tapped cleanly");
    },
  },
  {
    name: "at the largest text size the bars still fit and still name their tabs",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: busy(t), textScale: 2 });
      const bar = await page.evaluate(() => {
        const tabbar = document.querySelector('nav[data-shell="tabbar"]');
        const nav = tabbar.getBoundingClientRect();
        const head = document.querySelector('header[data-shell="appbar"]').getBoundingClientRect();
        return {
          nav: [nav.left, nav.right], head: [head.left, head.right], w: innerWidth,
          shown: getComputedStyle(tabbar).display !== "none" && nav.height > 40,
          keyboard: document.documentElement.getAttribute("data-keyboard") === "open",
        };
      });
      // A word too long for its card widens the layout past the screen at
      // this size; that once read as a keyboard, and the tab bar went.
      t.expect(!bar.keyboard, "with nothing focused, the app takes the screen for one with a keyboard up");
      t.expect(bar.shown, "the tab bar is not on the screen");
      t.expect(bar.nav[0] >= 0 && bar.nav[1] <= bar.w, `the tab bar spans ${bar.nav} on a ${bar.w}px screen`);
      t.expect(bar.head[0] >= -0.5 && bar.head[1] <= bar.w + 0.5, `the app bar spans ${bar.head} on a ${bar.w}px screen`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: 'nav[data-shell="tabbar"]' })),
        "tabs that cannot be tapped cleanly at 200% text");
      await t.shot(page, "home-200");
    },
  },

  /* ── Scroll memory, Back, and coming back after a reload ─────────────── */
  {
    name: "a listing opens at its first field, and closing it puts the list back where it was",
    devices: ["iphone", "android"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 2, live: 30 }) });
      await t.tab(page, "Manage");
      await settle(page, 800);
      // Well down the list: the card nearest the middle of the screen once
      // the page is scrolled to 45% of its length.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight * 0.45));
      await settle(page, 500);
      const picked = await page.evaluate(() => {
        const leaves = [...document.querySelectorAll("main *")]
          .filter((n) => n.children.length === 0 && /Vintage item number \d+/.test(n.textContent));
        let best = null;
        for (const n of leaves) {
          const r = n.getBoundingClientRect();
          const d = Math.abs(r.top - innerHeight / 2);
          if (!best || d < best.d) best = { d, title: n.textContent.match(/Vintage item number \d+/)[0] + " ", top: Math.round(r.top) };
        }
        return best;
      });
      t.expect(picked, "no listing card on Manage");
      if (!picked) return;
      const before = await scrollY(page);
      t.expect(before > 1000, `the list only scrolled to ${before}`);
      await tapCard(page, picked.title);
      t.expect(await scrollY(page) <= 2, `the editor opened scrolled to ${await scrollY(page)}, not at its first field`);
      await t.shot(page, "editor-opened");
      await closeListing(page);
      const after = await scrollY(page);
      const top = await cardTop(page, picked.title);
      t.expect(Math.abs(after - before) <= 4, `the list came back at ${after}, it was left at ${before}`);
      t.expect(top !== null && Math.abs(top - picked.top) <= 8,
        `the card that was tapped is at ${top}, it was at ${picked.top}`);
      await t.shot(page, "list-after-close");
    },
  },
  {
    name: "Back puts a screen back where it was, and a tab tapped to starts at the top",
    devices: ["se", "iphone", "landscape", "tablet"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 2, live: 30 }) });
      t.expect(await page.evaluate(() => history.scrollRestoration) === "manual",
        "the browser still restores scroll positions itself");
      await t.tab(page, "Manage");
      await settle(page, 600);
      await page.evaluate(() => window.scrollTo(0, 3000));
      await settle(page, 400);
      const left = await scrollY(page);
      await t.tab(page, "Account");
      t.expect(await scrollY(page) <= 2, `Account opened scrolled to ${await scrollY(page)}`);
      await page.evaluate(() => history.back());
      await settle(page, 1000);
      t.expect(await screenNow(page) === "manage", `Back went to ${await screenNow(page)}`);
      const back = await scrollY(page);
      t.expect(Math.abs(back - left) <= 4, `Back put Manage at ${back}, it was left at ${left}`);
      await t.shot(page, "manage-after-back");
      await t.tab(page, "Home");
      await t.tab(page, "Manage");
      t.expect(await scrollY(page) <= 2, `a tap on Manage opened it at ${await scrollY(page)}, not the top`);
    },
  },
  {
    name: "a listing open before a reload is open again after it, for the same account only",
    devices: ["iphone"],
    async run(t) {
      let who = 7;
      const api = () => t.makeApi({ drafts: 3, extra: {
        "/api/auth/me": () => ({ body: { user: { id: who, email: "seller@example.com" } } }),
      } });
      // Same account: the listing comes back.
      const a = await t.open({ api: api() });
      await t.tab(a.page, "List");
      await tapCard(a.page, "Vintage item number 2 ");
      const named = await a.page.evaluate(() => history.state?.screen?.listing || null);
      t.expect(named && named.id === "d2" && String(named.user) === "7",
        `the history entry names ${JSON.stringify(named)} as the open listing`);
      const sent = a.requests.length;
      await a.page.reload({ waitUntil: "networkidle" });
      await a.page.waitForSelector('button[aria-label="Close this listing"]', { timeout: 5000 }).catch(() => {});
      await settle(a.page, 600);
      t.expect(await editorOpen(a.page), "after the reload the listing is closed");
      t.expect(a.requests.slice(sent).some((r) => r.path === "/api/listings/d2"),
        "after the reload the listing that was open was not asked for");
      await t.shot(a.page, "reopened-after-reload");

      // Another account on the same browser: nothing of the first one opens.
      const b = await t.open({ api: api() });
      await t.tab(b.page, "List");
      await tapCard(b.page, "Vintage item number 2 ");
      who = 8;
      const sentB = b.requests.length;
      await b.page.reload({ waitUntil: "networkidle" });
      await settle(b.page, 1500);
      t.expect(!(await editorOpen(b.page)), "another account's listing opened after the reload");
      t.expect(!b.requests.slice(sentB).some((r) => r.path === "/api/listings/d2"),
        "another account's listing was asked for after the reload");
    },
  },
  {
    name: "in the Android app Back closes what is open, then goes Home, then leaves",
    devices: ["android"],
    async run(t) {
      const app = await t.open({ api: busy(t) });
      const { page } = app;
      await asNative(app, "android");
      // The tabs are not a trail: three tabs deep is one press from Home.
      await t.tab(page, "Manage");
      await t.tab(page, "Shop");
      await t.tab(page, "Account");
      await pressBack(page);
      t.expect(await screenNow(page) === "dashboard", `one Back from a tab went to ${await screenNow(page)}`);
      t.expect(await page.evaluate(() => window.__cap.minimized) === 0, "the app left too early");
      // An open sheet takes the press first, and costs no screen.
      await page.getByRole("button", { name: /^Notifications/ }).click();
      await settle(page, 450);
      t.expect(await page.evaluate(() => !!document.querySelector("[role=dialog]")), "the notifications sheet did not open");
      await pressBack(page);
      t.expect(!(await page.evaluate(() => !!document.querySelector("[role=dialog]"))), "Back left the sheet open");
      t.expect(await screenNow(page) === "dashboard", `Back from the sheet went to ${await screenNow(page)}`);
      // Then the screen's own Back: the open listing closes first.
      await t.tab(page, "List");
      await tapCard(page, "Vintage item number 1 ");
      await pressBack(page);
      t.expect(!(await editorOpen(page)), "Back did not close the open listing");
      t.expect(await screenNow(page) === "new", `closing the listing went to ${await screenNow(page)}`);
      await pressBack(page);
      t.expect(await screenNow(page) === "dashboard", `Back from List went to ${await screenNow(page)}`);
      await pressBack(page);
      t.expect(await page.evaluate(() => window.__cap.minimized) === 1, "Back from Home did not leave the app");
    },
  },
  {
    name: "after Android restarts the app it opens on the listing that was open, with Home behind it",
    devices: ["android"],
    async run(t) {
      const app = await t.open({ api: t.makeApi({ drafts: 3 }) });
      const { page } = app;
      await asNative(app, "android");
      await t.tab(page, "List");
      await tapCard(page, "Vintage item number 2 ");
      const kept = await page.evaluate(() => JSON.parse(localStorage.getItem("thryft-last-screen") || "null"));
      t.expect(kept?.listing?.id === "d2" && kept?.view === "new", `the device kept ${JSON.stringify(kept)}`);
      // The system destroyed the activity: the app starts again at its page,
      // with no history at all.
      await page.goto(new URL(page.url()).origin + "/", { waitUntil: "networkidle" });
      await page.waitForSelector('button[aria-label="Close this listing"]', { timeout: 5000 }).catch(() => {});
      await settle(page, 600);
      t.expect(await editorOpen(page), "the restarted app did not reopen the listing");
      await t.shot(page, "reopened-after-restart");
      await pressBack(page);
      t.expect(await screenNow(page) === "new", `Back from the listing went to ${await screenNow(page)}`);
      await pressBack(page);
      t.expect(await screenNow(page) === "dashboard", `Back from List went to ${await screenNow(page)}`);
      await pressBack(page);
      t.expect(await page.evaluate(() => window.__cap.minimized) === 1, "Back from Home did not leave the app");
      // A day later is a fresh start on Home.
      await page.evaluate(() => localStorage.setItem("thryft-last-screen", JSON.stringify({
        view: "new", listing: { id: "d2", user: 7 }, at: Date.now() - 24 * 3600 * 1000,
      })));
      await page.goto(new URL(page.url()).origin + "/", { waitUntil: "networkidle" });
      await settle(page, 1200);
      t.expect(await screenNow(page) === "dashboard", `a start a day later opened ${await screenNow(page)}`);
      t.expect(!(await editorOpen(page)), "a start a day later reopened an old listing");
    },
  },

  /* ── The system's bars, the sides of a landscape phone, small controls ─ */
  {
    name: "the status bar's icons and the browser's bar follow the app's theme, not the phone's",
    devices: ["android"],
    themes: ["light", "dark"],
    async run(t) {
      const dark = t.theme === "dark";
      const colour = (d) => (d ? "#101a2e" : "#f8f3e7");
      const app = await t.open({ api: busy(t) });
      const { page } = app;
      const meta = () => page.evaluate(() => document.querySelector('meta[name="theme-color"]')?.content);
      t.expect(await meta() === colour(dark), `the browser's bar is ${await meta()} on the ${t.theme} theme`);
      // The phone is set the other way round from the app.
      await page.emulateMedia({ colorScheme: dark ? "light" : "dark" });
      await asNative(app, "android");
      const bars = () => page.evaluate(() => window.__cap.bars.at(-1));
      t.expect(await bars() === (dark ? "DARK" : "LIGHT"),
        `on the ${t.theme} theme the status bar was set to ${await bars()}`);
      // The seller switches the theme in the app.
      await t.tab(page, "Account");
      await page.getByRole("button", { name: /Appearance/ }).click();
      await settle(page, 400);
      await page.getByRole("switch", { name: /Dark mode/ }).evaluate((el) => el.click());
      await settle(page, 300);
      t.expect(await bars() === (dark ? "LIGHT" : "DARK"), `after switching, the status bar is ${await bars()}`);
      t.expect(await meta() === colour(!dark), `after switching, the browser's bar is ${await meta()}`);
      await t.shot(page, "theme-switched");
    },
  },
  {
    name: "a phone on its side keeps every control out of the notch and the page inside the screen",
    devices: ["landscape"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 3, live: 8, messaging: true, unread: 2 }) });
      const { left = 0, right = 0 } = t.screen.insets;
      const inTheInsets = () => page.evaluate(([l, r]) => {
        const CONTROLS = "button, a[href], input, select, textarea, summary, [role=button], [role=link], [role=tab], [role=switch], [role=checkbox]";
        const found = new Set();
        const xs = [2, l / 2, l - 2, innerWidth - r + 2, innerWidth - r / 2, innerWidth - 2];
        for (const x of xs) {
          for (let y = 1; y < innerHeight; y += 8) {
            const c = document.elementFromPoint(x, y)?.closest?.(CONTROLS);
            if (!c) continue;
            // The control as drawn. A small one's grown tap area (hit-48)
            // may reach a few pixels in; what it shows may not.
            const b = c.getBoundingClientRect();
            if (b.left >= l - 0.5 && b.right <= innerWidth - r + 0.5) continue;
            found.add(`${c.tagName.toLowerCase()} "${(c.getAttribute("aria-label") || c.textContent || "").trim().slice(0, 30)}" drawn at x ${Math.round(b.left)}-${Math.round(b.right)}`);
          }
        }
        return [...found];
      }, [left, right]);
      for (const name of TABS) {
        await t.tab(page, name);
        const over = await page.evaluate(() => window.__phone.overflow());
        t.expect(!over, `${name} is wider than the screen: ${JSON.stringify(over)}`);
        t.none(await inTheInsets(), `controls on ${name} drawn inside the side insets`);
        await page.evaluate(() => window.scrollTo(0, 400));
        await settle(page, 300);
        t.none(await inTheInsets(), `controls on ${name}, scrolled, drawn inside the side insets`);
      }
      await t.tab(page, "List");
      await tapCard(page, "Vintage item number 1 ");
      t.none(await inTheInsets(), "controls in the open listing drawn inside the side insets");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the open listing is wider than the screen");
      await t.shot(page, "editor");
    },
  },
  {
    name: "the shell's small controls take a finger: the bulk banner's dismiss and every notification row",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const notifications = [1, 2, 3].map((i) => ({
        id: i, kind: i === 1 ? "sold" : "info", title: `Sold: Vintage item number ${i}`,
        body: "Ship it by Friday.", read: i > 1, listing_id: `l${i}`, created_at: "2026-08-30T10:00:00Z",
      }));
      const { page } = await t.open({
        api: t.makeApi({ drafts: 2, live: 3, unread: 1, notifications }),
        storage: { "thryft-bulk": JSON.stringify({ jobId: "j1", done: true }) },
      });
      await t.tab(page, "Manage");
      const banner = await page.evaluate(() => !!document.querySelector('[data-banner="bulk"]'));
      t.expect(banner, "the finished batch's banner is not on Manage");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: '[data-banner="bulk"]' })),
        "bulk banner controls that cannot be tapped cleanly");
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.getByRole("button", { name: /^Notifications/ }).click();
      await settle(page, 450);
      t.expect(await page.evaluate(() => document.querySelectorAll("[role=dialog] li button").length) === 3,
        "the sheet does not list the three notifications as buttons");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[role=dialog]" })),
        "notification sheet controls that cannot be tapped cleanly");
      await t.shot(page, "notifications");
    },
  },
  {
    name: "the tabs' screens arrive while the app sits on Home, so a tap draws them at once",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await t.open({ api: busy(t) });
      // The app has drawn Home and gone quiet (openApp waits for that).
      const files = await page.evaluate(() => performance.getEntriesByType("resource")
        .map((e) => e.name.split("/").pop()).filter((n) => n.endsWith(".js")));
      for (const screen of ["NewListing", "ManageView", "SettingsView", "ShopMode"]) {
        t.expect(files.some((f) => f.startsWith(`${screen}-`)), `${screen}'s file was not fetched while the app sat on Home`);
      }
      t.expect(!files.some((f) => f.startsWith("MessagesView-")), "the inbox's file was fetched although it was never opened");
      await page.evaluate(() => {
        window.__sawLoading = [];
        new MutationObserver(() => {
          if (document.querySelector("main [data-route-loading]")) window.__sawLoading.push(history.state?.screen?.view);
        }).observe(document.body, { childList: true, subtree: true });
      });
      for (const name of ["List", "Manage", "Shop", "Account"]) await t.tab(page, name);
      const saw = await page.evaluate(() => window.__sawLoading);
      t.none(saw, "screens that showed a loading status although their file was already here");
    },
  },
  {
    name: "a screen whose file cannot be fetched says so inside the bars, and Try again brings it",
    devices: ["iphone"],
    themes: ["light", "dark"],
    allowErrors: true, // the blocked file is logged, as it should be; anything else is checked below
    async run(t) {
      const app = await t.open({ api: busy(t) });
      const { page } = app;
      const blocked = "**/assets/ManageView-*.js";
      await page.route(blocked, (r) => r.abort("failed"));
      let loads = 0;
      page.on("load", () => { loads += 1; });
      await page.reload({ waitUntil: "networkidle" });
      // The tabs' files are fetched in the background once Home is quiet,
      // and Manage's fails. Nobody has asked for that screen, so the app is
      // not reloaded under the seller (lib/staleBuild asks lib/lazyRoute):
      // the failure waits until the screen is opened.
      await page.waitForFunction(() => ["NewListing", "SettingsView", "ShopMode"]
        .every((f) => performance.getEntriesByType("resource").some((e) => e.name.includes(`/${f}-`))), null, { timeout: 8000 });
      await settle(page, 1500);
      t.expect(loads === 1, `the page loaded ${loads} times after a file fetched in the background failed; nothing should reload it`);
      await t.tab(page, "Manage");
      // Opened, the screen fetches its file again unless the failure is a
      // moment old. A fetch the seller waits for that fails may be a deploy:
      // lib/staleBuild reloads once onto "the new build", and lets the next
      // failure through to the screen.
      await page.waitForSelector("main [role=alert]", { timeout: 8000 });
      t.expect(loads <= 2, `the page loaded ${loads} times once Manage was opened; lib/staleBuild reloads once at most`);
      const shown = await page.evaluate(() => {
        const bar = document.querySelector('nav[data-shell="tabbar"]');
        return {
          heading: document.querySelector("main [role=alert] h2")?.textContent,
          buttons: [...document.querySelectorAll("main [role=alert] button")].map((b) => b.textContent.trim()),
          tabbar: !!bar && bar.getBoundingClientRect().height > 40,
          current: document.querySelector('nav[data-shell="tabbar"] [aria-current]')?.getAttribute("aria-label"),
        };
      });
      t.expect(shown.heading === "This screen didn't load", `the screen says "${shown.heading}"`);
      t.expect(shown.buttons.includes("Try again"), `the screen offers ${JSON.stringify(shown.buttons)}, not Try again`);
      t.expect(shown.tabbar, "the tab bar went away with the screen");
      t.expect(shown.current === "Manage", `the tab bar marks ${shown.current} as the screen`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main [role=alert]" })),
        "controls on the didn't-load screen that cannot be tapped cleanly");
      await t.shot(page, "manage-did-not-load");

      await page.unroute(blocked);
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForFunction(() => !document.querySelector("main [role=alert]"), null, { timeout: 8000 });
      await settle(page, 600);
      const headings = await page.evaluate(() => [...document.querySelectorAll("main h1, main h2")].map((h) => h.textContent.trim()));
      t.expect(headings.includes("Manage"), `after Try again the screen's headings are ${JSON.stringify(headings)}`);
      await t.shot(page, "manage-after-try-again");
      const others = app.errors.filter((e) => !/ManageView|dynamically imported module|Failed to load resource/i.test(e));
      t.none(others, "errors other than the blocked file");
    },
  },
  {
    name: "offline, one quiet strip under the app bar says so, covers nothing, and every tab still opens",
    devices: ["se", "iphone", "landscape", "tablet"],
    themes: ["light", "dark"],
    allowErrors: true, // requests made offline fail, and the console says so; anything else is checked below
    async run(t) {
      const app = await t.open({ api: busy(t) });
      const { page, context } = app;
      // The tabs' files arrive while the app sits on Home (lib/lazyRoute).
      await page.waitForFunction(() => ["NewListing", "ManageView", "SettingsView", "ShopMode"]
        .every((f) => performance.getEntriesByType("resource").some((e) => e.name.includes(`/${f}-`))), null, { timeout: 8000 });
      const before = await connectionStrip(page);
      t.expect(before.regions === 1 && before.text === "", `online, the strip says "${before.text}" (${before.regions} regions)`);

      await context.setOffline(true);
      await settle(page, 400);
      const shown = await connectionStrip(page);
      t.expect(shown.text === "You're offline. Nothing can be sent until you reconnect.", `offline, the strip says "${shown.text}"`);
      t.expect(shown.role === "status" && shown.live === "polite", `the strip is role=${shown.role}, aria-live=${shown.live}`);
      t.expect(shown.top >= shown.appBarBottom - 1, `the strip (top ${shown.top}) is not under the app bar (bottom ${shown.appBarBottom})`);
      t.expect(shown.left >= 0 && shown.right <= t.screen.width, `the strip runs off the screen: ${shown.left}..${shown.right}`);
      t.none(shown.covered, "controls the strip overlaps");
      t.expect(shown.onTop, "something is drawn over the strip");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the page is wider than the screen with the strip up");
      await t.shot(page, "home-offline");

      for (const name of ["Shop", "List", "Manage", "Account", "Home"]) {
        await t.tab(page, name);
        const s = await page.evaluate(() => ({
          loading: !!document.querySelector("main [data-route-loading]"),
          failed: document.querySelector("main [role=alert] h2")?.textContent || null,
          headings: document.querySelectorAll("main h1, main h2").length,
          strip: (document.querySelector('[data-banner="connection"]')?.textContent || "").trim(),
        }));
        t.expect(!s.loading && !s.failed && s.headings > 0, `${name} did not open offline: ${JSON.stringify(s)}`);
        t.expect(s.strip.startsWith("You're offline."), `on ${name} the strip says "${s.strip}"`);
        const here = await connectionStrip(page);
        t.none(here.covered, `controls the strip overlaps on ${name}`);
      }
      await t.tab(page, "Manage");
      await t.shot(page, "manage-offline");

      await context.setOffline(false);
      await settle(page, 400);
      const back = await connectionStrip(page);
      t.expect(back.text === "Back online.", `back online, the strip says "${back.text}"`);
      await t.shot(page, "back-online");
      await settle(page, 4300);
      const after = await connectionStrip(page);
      t.expect(after.text === "", `the strip still says "${after.text}" long after the connection came back`);
      const others = app.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to fetch|NetworkError|Failed to load resource|net::/i.test(e));
      t.none(others, "errors that are not requests failing offline");
    },
  },
  {
    name: "at the largest text size the offline strip wraps inside the screen and still covers nothing",
    devices: ["se", "iphone"],
    allowErrors: true,
    async run(t) {
      const app = await t.open({ api: busy(t), textScale: 2 });
      const { page, context } = app;
      await context.setOffline(true);
      await settle(page, 400);
      const shown = await connectionStrip(page);
      t.expect(shown.text.startsWith("You're offline."), `offline, the strip says "${shown.text}"`);
      t.expect(shown.top >= shown.appBarBottom - 1, `the strip (top ${shown.top}) is not under the app bar (bottom ${shown.appBarBottom})`);
      t.none(shown.covered, "controls the strip overlaps");
      t.expect(shown.onTop, "something is drawn over the strip");
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the page is wider than the screen with the strip up");
      await t.shot(page, "offline-200");
      await context.setOffline(false);
    },
  },
  {
    // SH-01, fixed by the foundation: verified here on the built app.
    name: "the AI review's Approve and Continue sits above the tab bar, not behind it",
    devices: ["se", "android", "iphone"],
    async run(t) {
      const pending = Array.from({ length: 6 }, (_, i) => ({
        gi: i, key: `k${i}`, photos: ["/media/p.png"], photo_count: 1, name: `Item ${i + 1}`,
      }));
      const { page } = await t.open({
        api: t.makeApi({
          drafts: 0,
          extra: {
            "/api/bulk/status/j1/brief": { phase: "awaiting_notes", done: false },
            "/api/bulk/status/j1": { phase: "awaiting_notes", done: false, pending_items: pending,
                                     items: [], google: {}, google_enabled: false },
          },
        }),
        storage: { "thryft-bulk": JSON.stringify({ jobId: "j1" }) },
      });
      await t.tab(page, "List");
      await page.getByRole("button", { name: /Approve and Continue/ }).first().waitFor({ timeout: 8000 });
      for (const y of [0, 300]) {
        await page.evaluate((v) => window.scrollTo(0, v), y);
        await settle(page, 400);
        const hit = await page.evaluate(() => {
          const b = [...document.querySelectorAll("button")].find((x) => /Approve and Continue/.test(x.textContent));
          const r = b.getBoundingClientRect();
          const bar = document.querySelector('nav[data-shell="tabbar"]').getBoundingClientRect();
          const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { onTop: b.contains(at), bottom: Math.round(r.bottom), barTop: Math.round(bar.top), hit: at?.closest("nav")?.getAttribute("aria-label") || at?.tagName };
        });
        t.expect(hit.onTop && hit.bottom <= hit.barTop,
          `at scrollY ${y} Approve and Continue (bottom ${hit.bottom}) is under the tab bar (top ${hit.barTop}); a tap lands on ${hit.hit}`);
      }
      await t.shot(page, "ai-review");
    },
  },
  {
    // SH-02, fixed by the foundation: verified here on the built app.
    name: "the notifications sheet fits every phone and Back closes it; Messages opens its screen",
    devices: ["se", "android", "iphone", "max"],
    async run(t) {
      const notifications = [1, 2].map((i) => ({
        id: i, kind: "info", title: `Sold: Vintage item number ${i}`, body: "Ship it by Friday.",
        read: false, listing_id: `l${i}`, created_at: "2026-08-30T10:00:00Z",
      }));
      const { page } = await t.open({ api: t.makeApi({ drafts: 2, live: 4, unread: 2, notifications, messaging: true, msgUnread: 1 }) });
      await t.tab(page, "Manage");
      await page.getByRole("button", { name: /^Notifications/ }).click();
      await settle(page, 450);
      const sheet = await page.evaluate(() => {
        const d = document.querySelector("[role=dialog]");
        const r = d?.getBoundingClientRect();
        return d ? { left: Math.round(r.left), right: Math.round(r.right), width: innerWidth } : null;
      });
      t.expect(sheet && sheet.left >= 0 && sheet.right <= sheet.width,
        `the notifications sheet is at ${JSON.stringify(sheet)}, not inside the screen`);
      await page.evaluate(() => history.back());
      await settle(page, 700);
      t.expect(!(await page.evaluate(() => !!document.querySelector("[role=dialog]"))), "Back left the notifications sheet open");
      t.expect(await screenNow(page) === "manage", `Back with the sheet open went to ${await screenNow(page)}`);
      await page.getByRole("button", { name: /^Messages/ }).first().click();
      await settle(page, 700);
      t.expect(await screenNow(page) === "messages", `the Messages button opened ${await screenNow(page)}, not the Messages screen`);
      t.expect(!(await page.evaluate(() => window.__phone.overflow())), "the Messages screen is wider than the screen");
    },
  },
  {
    // SH-03, fixed by the foundation: verified here with every flag on.
    name: "the app bar fits with tokens, messaging and a long eBay name, on phones and on small tablets",
    devices: ["se", "android", "mini", "iphone", "max", "landscape", "tablet"],
    async run(t) {
      const api = t.makeApi({
        drafts: 3, live: 6, unread: 12, messaging: true, msgUnread: 3,
        extra: {
          "/api/tokens": { enabled: true, total: 12500, packs: [], costs: {} },
          "/api/ebay/status": { connected: true, env: "production", username: "a_really_long_ebay_seller_name1",
                                oauth_ready: true, messaging_enabled: true },
        },
      });
      const { page } = await t.open({ api });
      // Measured against the device's own width: once a page is wider than
      // the screen, a phone browser widens the layout viewport to match,
      // and innerWidth (what __phone.overflow() compares with) grows with
      // it. List is left out here: at 320px its drafts grid, not the app
      // bar, is 16px too wide (handed to the drafts package).
      for (const name of TABS.filter((n) => n !== "List")) {
        await t.tab(page, name);
        const fit = await page.evaluate(() => {
          const bar = document.querySelector('nav[data-shell="tabbar"]')?.getBoundingClientRect();
          const head = document.querySelector('[data-shell="appbar"]');
          const controls = head ? [...head.querySelectorAll("button, a, input")].map((c) => c.getBoundingClientRect())
            .filter((r) => r.width > 0).map((r) => Math.round(r.right)) : [];
          return { page: document.documentElement.scrollWidth, screen: screen.width, layout: innerWidth,
                   barBottom: bar ? Math.round(bar.bottom) : null, rightmost: Math.max(0, ...controls) };
        });
        t.expect(fit.page <= fit.screen && fit.layout <= fit.screen,
          `${name} is ${fit.page}px wide (layout ${fit.layout}px) on a ${fit.screen}px screen`);
        t.expect(fit.rightmost <= fit.screen, `on ${name} an app bar control ends at ${fit.rightmost}, off the ${fit.screen}px screen`);
        t.expect(fit.barBottom !== null && fit.barBottom <= t.screen.height, `on ${name} the tab bar ends at ${fit.barBottom}, below the screen`);
      }
      for (const width of [820, 834, 900, 1024]) {
        const wide = await t.open({ api, device: { width, height: 1000, touch: false } });
        for (const name of ["Home", "Manage", "Account"]) {
          await wide.page.evaluate((l) => [...document.querySelectorAll("nav button")]
            .find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim().startsWith(l))?.click(), name);
          await settle(wide.page, 450);
          const over = await wide.page.evaluate(() => window.__phone.overflow());
          t.expect(!over, `${name} at ${width}px is wider than the window: ${JSON.stringify(over)}`);
        }
      }
    },
  },
  {
    // SH-04, fixed by the foundation: verified here with a 59px top inset.
    name: "sticky bars stop under the app bar, clear of the status bar, and their buttons take a tap",
    devices: ["iphone"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 2, live: 20 }) });
      const top = t.screen.insets.top;
      const probe = (selector) => page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const b = el.querySelector("button, input");
        const br = b?.getBoundingClientRect();
        const at = br && document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
        return { top: Math.round(r.top), takes: !!b && (b === at || b.contains(at) || at?.contains(b)) };
      }, selector);

      await t.tab(page, "Account");
      await page.evaluate(() => window.scrollTo(0, 1500));
      await settle(page, 500);
      const jump = await probe('nav[aria-label="Settings sections"]');
      t.expect(jump && jump.top >= top, `Settings' section bar sticks at ${jump?.top}, inside the ${top}px status bar`);
      t.expect(jump?.takes, "Settings' section bar's first button does not take a tap");

      await t.tab(page, "Manage");
      await page.evaluate(() => document.querySelector('main input[type="checkbox"]')?.click());
      await settle(page, 500);
      await page.evaluate(() => window.scrollTo(0, 1800));
      await settle(page, 500);
      const bulk = await page.evaluate(() => {
        const bar = [...document.querySelectorAll("main div")].find((d) => getComputedStyle(d).position === "sticky"
          && /Select all/.test(d.textContent || ""));
        if (!bar) return null;
        const r = bar.getBoundingClientRect();
        const b = bar.querySelector("input, button");
        const br = b.getBoundingClientRect();
        const at = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
        return { top: Math.round(r.top), takes: b === at || b.contains(at) || !!at?.closest("label")?.contains(b) };
      });
      t.expect(bulk && bulk.top >= top, `Manage's selection bar sticks at ${bulk?.top}, inside the ${top}px status bar`);
      t.expect(bulk?.takes, "Manage's selection bar's first control does not take a tap");
      await t.shot(page, "manage-selection-bar");
    },
  },
  {
    // MG-09: the phone's search is the app bar's own, full-width field.
    name: "the search field is wide enough to read what was typed on the smallest phones",
    devices: ["se", "android"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 2, live: 6, messaging: true, msgUnread: 2, unread: 3 }) });
      await t.tab(page, "Manage");
      await page.getByRole("button", { name: "Search your listings" }).click();
      await settle(page, 300);
      await page.keyboard.type("nike");
      await settle(page, 300);
      const field = await page.evaluate(() => {
        const i = document.querySelector('[data-shell="appbar"] input[type="search"]');
        const cs = getComputedStyle(i);
        // The drawn box less its borders and padding (an input's clientWidth
        // is not the padding box in every engine).
        const box = i.getBoundingClientRect().width;
        const chrome = ["borderLeftWidth", "borderRightWidth", "paddingLeft", "paddingRight"]
          .reduce((n, k) => n + parseFloat(cs[k]), 0);
        return { text: Math.round(box - chrome),
                 value: i.value, size: parseFloat(cs.fontSize) };
      });
      t.expect(field.value === "nike", `the field holds "${field.value}"`);
      t.expect(field.text >= 150, `the field shows ${field.text}px of text, under 150`);
      t.expect(field.size >= 16, `the field's text is ${field.size}px, under the 16px iOS zooms in below`);
      await t.shot(page, "search-open");
    },
  },
];
