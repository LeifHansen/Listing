/* The phone shell: the tab bar, the app bar, and what a full-screen flow does
 * to them. The rules being held are in styles/tokens.css ("the screen's
 * edges") and components/shell/. */

const TABS = ["Home", "Shop", "List", "Manage", "Account"];
const busy = (t) => t.makeApi({ drafts: 3, live: 12, unread: 12, messaging: true, msgUnread: 3 });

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
        const nav = document.querySelector('nav[data-shell="tabbar"]').getBoundingClientRect();
        const head = document.querySelector('header[data-shell="appbar"]').getBoundingClientRect();
        return { nav: [nav.left, nav.right], head: [head.left, head.right], w: innerWidth };
      });
      t.expect(bar.nav[0] >= 0 && bar.nav[1] <= bar.w, `the tab bar spans ${bar.nav} on a ${bar.w}px screen`);
      t.expect(bar.head[0] >= -0.5 && bar.head[1] <= bar.w + 0.5, `the app bar spans ${bar.head} on a ${bar.w}px screen`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: 'nav[data-shell="tabbar"]' })),
        "tabs that cannot be tapped cleanly at 200% text");
      await t.shot(page, "home-200");
    },
  },
];
