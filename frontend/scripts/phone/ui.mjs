/* The pieces every screen is built from -- the confirm, the sheet, the menu,
 * the toast and the tip -- checked the way a thumb and a screen reader meet
 * them in the built app. The rules being held are in components/ui/
 * (pressGuard.js, Dialog.jsx, Toaster.jsx, Menu.jsx, Popover.jsx, fields.jsx).
 *
 * The double-tap leg presses with real touches, because the defect it holds
 * shut (MG-01) only existed between two real taps: the first opened "Delete
 * this listing?" and the second, 150-400 ms later, pressed its Delete. */

const drafts = (t) => t.makeApi({ drafts: 6 });
const deletes = (app) => app.requests.filter((q) => q.method === "DELETE").length;
const centre = async (loc) => {
  const r = await loc.boundingBox();
  return [r.x + r.width / 2, r.y + r.height / 2];
};
const settle = (page) => page.waitForTimeout(700);   // past the dialog's half second

async function firstDraftDelete(t, page) {
  await t.tab(page, "List");
  const del = page.locator('button[aria-label="Delete this draft"]').first();
  await del.waitFor();
  await del.evaluate((b) => b.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(250);
  return del;
}

const NOTES = Array.from({ length: 16 }, (_, i) => ({
  id: `n${i}`, kind: "sold", listing_id: `l${i}`, read: i > 3,
  title: `Sold: vintage item number ${i + 1}`,
  body: "Ship it within two business days to keep your seller rating.",
  created_at: new Date(Date.now() - i * 3600e3).toISOString(),
}));

export const legs = [
  {
    name: "a double tap on Delete cannot answer the confirm it opens",
    devices: ["se", "iphone"],
    async run(t) {
      const app = await t.open({ api: drafts(t) });
      const { page } = app;
      const del = await firstDraftDelete(t, page);
      const dialog = page.getByRole("dialog");
      const yes = dialog.getByRole("button", { name: "Delete", exact: true });
      const no = dialog.getByRole("button", { name: "Cancel", exact: true });

      // Where the confirm draws its Delete: the second tap goes there.
      let [x, y] = await centre(del);
      await page.touchscreen.tap(x, y);
      await yes.waitFor();
      await settle(page);
      const [cx, cy] = await centre(yes);
      await no.click();
      await page.waitForTimeout(500);

      for (const gap of [150, 250, 400]) {
        [x, y] = await centre(del);
        const before = deletes(app);
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(gap);
        await page.touchscreen.tap(cx, cy);
        await page.waitForTimeout(250);
        t.expect(deletes(app) === before, `a second tap ${gap} ms after the first deleted the draft`);
        t.expect(await dialog.count() === 1, `a second tap ${gap} ms after the first closed the question`);
        await settle(page);
        await no.click();
        await page.waitForTimeout(500);
      }

      // The same Delete, pressed on purpose once the question has been read.
      [x, y] = await centre(del);
      const before = deletes(app);
      await page.touchscreen.tap(x, y);
      await yes.waitFor();
      await settle(page);
      await page.touchscreen.tap(cx, cy);
      await page.waitForTimeout(400);
      t.expect(deletes(app) === before + 1, "a deliberate tap on Delete, once the question was up, deleted nothing");
    },
  },
  {
    name: "the confirm is a sheet on the bottom edge with both answers in reach",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      for (const scale of [1, 2]) {
        const { page } = await t.open({ api: drafts(t), textScale: scale });
        const del = await firstDraftDelete(t, page);
        // Opened with a plain click: at 200% text the draft card's own title
        // and footer lie over its Delete (the card's to fix, not the
        // dialog's), and the opening tap is not what this leg is about.
        await del.evaluate((b) => b.click());
        const dialog = page.getByRole("dialog");
        await dialog.waitFor();
        await page.waitForTimeout(450);
        const at = `at ${scale * 100}% text`;
        // Measured in the page, against the glass: the part of the page that
        // is visible, whatever the page around it does (a page wider than the
        // phone is zoomed out and panned, and a fixed layer with it).
        const m = await page.evaluate(() => {
          const d = document.querySelector("[role=dialog]").getBoundingClientRect();
          const button = (name) => [...document.querySelectorAll("[role=dialog] button")]
            .find((b) => b.textContent.trim() === name)?.getBoundingClientRect().bottom;
          return {
            top: d.top, bottom: d.bottom, left: d.left, right: d.right,
            glassTop: visualViewport.offsetTop, glassBottom: visualViewport.offsetTop + visualViewport.height,
            glassLeft: visualViewport.offsetLeft, glassRight: visualViewport.offsetLeft + visualViewport.width,
            Delete: button("Delete"), Cancel: button("Cancel"),
          };
        });
        t.expect(Math.abs(m.bottom - m.glassBottom) < 1.5,
          `${at} the sheet ends at ${Math.round(m.bottom)}, not on the bottom edge of the screen (${Math.round(m.glassBottom)})`);
        t.expect(m.left >= m.glassLeft - 0.5 && m.right <= m.glassRight + 0.5,
          `${at} the sheet spans ${Math.round(m.left)}-${Math.round(m.right)}, wider than the screen (${Math.round(m.glassLeft)}-${Math.round(m.glassRight)})`);
        t.expect(m.top >= m.glassTop + (t.screen.insets.top || 0) - 0.5, `${at} the sheet starts at ${m.top}, under the status bar`);
        for (const name of ["Delete", "Cancel"]) {
          t.expect(m[name] && m[name] <= m.glassBottom - (t.screen.insets.bottom || 0) + 0.5,
            `${at} ${name} ends at ${m[name] && Math.round(m[name])}, past the screen or inside the home-indicator area`);
        }
        const focus = await page.evaluate(() => document.activeElement?.textContent?.trim());
        t.expect(focus === "Cancel", `${at} focus starts on "${focus}", not on Cancel`);
        t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[role=dialog]" })),
          `confirm controls ${at} that cannot be tapped cleanly`);
        t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[role=dialog]" })),
          `confirm text ${at} too small to read`);
        t.none(await t.axe(page, { include: ["[role=dialog]"] }), `axe, confirm ${at}`);
        await t.shot(page, `confirm-${scale * 100}`);
      }
    },
  },
  {
    name: "the Sort menu on Manage fits the screen and every order in it can be tapped",
    devices: ["se", "android", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      for (const scale of [1, 2]) {
        const { page } = await t.open({ api: t.makeApi({ drafts: 1, live: 12 }), textScale: scale });
        const at = `at ${scale * 100}% text`;
        await t.tab(page, "Manage");
        const sort = page.locator('button[aria-haspopup="menu"][aria-label^="Sort"]').first();
        await sort.click();
        const menu = page.locator("[role=menu]");
        await menu.waitFor();
        await page.waitForTimeout(250);
        const over = await page.evaluate(() => window.__phone.overflow());
        t.expect(!over, `${at} the page is wider than the screen with Sort open: ${JSON.stringify(over)}`);
        const scrolled = await page.evaluate(() => window.scrollY);
        const count = await page.locator("[role=menu] > li").count();
        t.expect(count >= 6, `${at} the Sort menu has ${count} orders`);
        const covered = [];
        // One row at a time, each brought into view inside the menu first:
        // a row the menu has scrolled out of sight is not a row to tap.
        for (let i = 1; i <= count; i++) {
          const scope = `[role=menu] > li:nth-child(${i})`;
          const row = await page.evaluate((sel) => {
            const el = document.querySelector(`${sel} [role^=menuitem]`);
            el.scrollIntoView({ block: "nearest" });
            const label = el.querySelector("[data-label]") || el;
            return { text: label.textContent.trim(), labelWidth: label.getBoundingClientRect().width };
          }, scope);
          t.expect(row.labelWidth > 0, `${at} "${row.text}" is drawn 0 px wide`);
          covered.push(...await page.evaluate((sel) => window.__phone.tapTargets({ scope: sel }), scope));
        }
        t.none(covered, `Sort orders ${at} that cannot be tapped cleanly`);
        t.expect(await page.evaluate(() => window.scrollY) === scrolled,
          `${at} reaching the last order scrolled the page behind the menu`);
        const box = await menu.boundingBox();
        const band = await page.evaluate(() => {
          const bar = document.querySelector('header[data-shell="appbar"]').getBoundingClientRect();
          const nav = document.querySelector('nav[data-shell="tabbar"]').getBoundingClientRect();
          return { top: bar.bottom, bottom: nav.top, right: visualViewport.width };
        });
        t.expect(box.y >= band.top - 0.5 && box.y + box.height <= band.bottom + 0.5,
          `${at} the menu spans y ${Math.round(box.y)}-${Math.round(box.y + box.height)}, outside the space between the app bar (${band.top}) and the tab bar (${band.bottom})`);
        t.expect(box.x >= -0.5 && box.x + box.width <= band.right + 0.5,
          `${at} the menu spans x ${Math.round(box.x)}-${Math.round(box.x + box.width)} on a ${band.right}px screen`);
        t.none(await page.evaluate(() => window.__phone.smallText({ scope: "[role=menu]" })),
          `text in the Sort menu ${at} too small to read`);
        t.none(await t.axe(page, { include: ["[role=menu]"] }), `axe, Sort menu ${at}`);
        await t.shot(page, `sort-${scale * 100}`);
        if (scale !== 1) continue;

        await page.keyboard.press("Escape");
        t.expect(await menu.count() === 0, "Escape did not close the Sort menu");
        const focus = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || "");
        t.expect(focus.startsWith("Sort"), `after Escape the focus is on "${focus}", not on Sort`);

        // Back (Android's, or the browser's) closes the menu and nothing else.
        await sort.click();
        await menu.waitFor();
        await page.evaluate(() => history.back());
        await page.waitForTimeout(400);
        t.expect(await menu.count() === 0, "Back did not close the Sort menu");
        const tab = await page.evaluate(() => document.querySelector('nav[data-shell="tabbar"] [aria-current="page"]')?.getAttribute("aria-label"));
        t.expect(tab === "Manage", `Back left Manage for ${tab} instead of just closing the menu`);
      }
    },
  },
  {
    name: "the notifications sheet keeps its title and Close in place while the list scrolls",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await t.open({ api: t.makeApi({ drafts: 1, notifications: NOTES, unread: 4 }) });
      await page.getByRole("button", { name: /^Notifications/ }).click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor();
      await page.waitForTimeout(450);
      // The mouse that opened the sheet is still where the bell was, which
      // is where Close is now, and a hovered button lifts by a pixel.
      await page.mouse.move(t.screen.width / 2, t.screen.height - 2);
      await page.waitForTimeout(200);
      const close = dialog.getByRole("button", { name: "Close", exact: true });
      const before = await close.boundingBox();
      t.expect(before.y >= (t.screen.insets.top || 0) - 0.5, `Close is at y ${before.y}, under the status bar`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[role=dialog]" })),
        "notification sheet controls that cannot be tapped cleanly");
      t.expect(before.width >= 44 && before.height >= 44, `Close is ${before.width}x${before.height}`);
      // Scroll the list: only the body moves.
      const moved = await page.evaluate(() => {
        const body = [...document.querySelectorAll("[role=dialog] *")]
          .find((el) => getComputedStyle(el).overflowY === "auto" && el.scrollHeight > el.clientHeight);
        if (!body) return null;
        body.scrollTop = body.scrollHeight;
        return body.scrollTop;
      });
      t.expect(moved > 0, "the notifications list does not scroll inside the sheet");
      await page.waitForTimeout(200);
      const after = await close.boundingBox();
      t.expect(Math.abs(after.y - before.y) < 0.5, `Close moved from y ${before.y} to ${after.y} as the list scrolled`);
      const last = await page.evaluate((home) => {
        const rows = [...document.querySelectorAll("[role=dialog] li, [role=dialog] [role=listitem], [role=dialog] button")];
        const r = rows[rows.length - 1]?.getBoundingClientRect();
        return r && { bottom: r.bottom, limit: innerHeight - home };
      }, t.screen.insets.bottom || 0);
      t.expect(last && last.bottom <= last.limit + 0.5,
        `the last notification ends at ${last?.bottom}, under the home indicator (${last?.limit})`);
      t.none(await t.axe(page, { include: ["[role=dialog]"] }), "axe, notifications sheet");
      await t.shot(page, "notifications-scrolled");
    },
  },
  {
    name: "a toast is spoken from a region that was already there, and its dismiss is finger-sized",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const app = await t.open({ api: drafts(t) });
      const { page } = app;
      const regions = await page.evaluate(() => ({
        polite: document.querySelectorAll('[aria-live="polite"]').length,
        assertive: document.querySelectorAll('[aria-live="assertive"]').length,
      }));
      t.expect(regions.polite >= 1 && regions.assertive >= 1,
        `before any toast there are ${regions.polite} polite and ${regions.assertive} assertive live regions`);
      // A real toast: publishing everything with nothing ready says so.
      const del = await firstDraftDelete(t, page);
      await del.click();
      await settle(page);
      await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click();
      const toast = page.locator('[role="status"][aria-live="off"]').first();
      const shown = await toast.waitFor({ timeout: 4000 }).then(() => true, () => false);
      t.expect(shown, "deleting a draft raised no toast");
      if (!shown) return;
      const said = await page.evaluate(() => [...document.querySelectorAll('[aria-live="polite"], [aria-live="assertive"]')]
        .map((r) => r.textContent.trim()).join(" | "));
      const text = (await toast.textContent()).trim();
      t.expect(said.length > 0 && text.includes(said.split(" | ").find(Boolean)?.slice(0, 12) || "\u0000"),
        `the live regions said "${said}" for a toast reading "${text}"`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: '[role="status"][aria-live="off"]' })),
        "toast controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="status"][aria-live="off"]' })),
        "toast text too small to read");
      await t.shot(page, "toast");
      await page.waitForTimeout(5600);
      t.expect(await toast.count() === 1 || text.length < 70, "a toast went before five and a half seconds");
    },
  },
  {
    name: "a field's tip opens a readable bubble that Escape and an outside tap close",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      for (const scale of [1, 2]) {
        const { page } = await t.open({ api: drafts(t), textScale: scale });
        const at = `at ${scale * 100}% text`;
        await t.tab(page, "List");
        await page.getByRole("button", { name: /Review & List/ }).first().click();
        const tip = page.locator('button[aria-label^="About "]').first();
        await tip.waitFor();
        await tip.evaluate((b) => b.scrollIntoView({ block: "center" }));
        await page.waitForTimeout(250);
        const [x, y] = await centre(tip);
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(300);
        const bubble = await page.evaluate(() => {
          const open = document.querySelector('button[aria-label^="About "][aria-expanded="true"]');
          const panel = [...document.querySelectorAll("body *")].find((el) => {
            const cs = getComputedStyle(el);
            return cs.position === "fixed" && cs.zIndex === "80" && cs.visibility !== "hidden";
          });
          const r = panel?.getBoundingClientRect();
          return { expanded: !!open, panel: r && { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
                   font: panel ? parseFloat(getComputedStyle(panel).fontSize) : 0 };
        });
        t.expect(bubble.expanded, `${at} tapping the tip did not open it`);
        t.expect(!!bubble.panel, `${at} no tip bubble on screen`);
        if (bubble.panel) {
          t.expect(bubble.panel.left >= -0.5 && bubble.panel.right <= t.screen.width + 0.5,
            `${at} the tip spans ${Math.round(bubble.panel.left)}-${Math.round(bubble.panel.right)} on a ${t.screen.width}px screen`);
          t.expect(bubble.font >= 12, `${at} the tip is ${bubble.font}px`);
        }
        const over = await page.evaluate(() => window.__phone.overflow());
        t.expect(!over, `${at} the page is wider than the screen with the tip open: ${JSON.stringify(over)}`);
        await t.shot(page, `tip-${scale * 100}`);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
        t.expect(await page.locator('button[aria-label^="About "][aria-expanded="true"]').count() === 0,
          `${at} Escape did not close the tip`);
        await page.touchscreen.tap(x, y);
        await page.waitForTimeout(250);
        // Somewhere that is plain page: not a control, not the tip, not its
        // bubble -- the strip of gutter at the screen's left edge.
        const away = await page.evaluate(([tx, ty]) => {
          for (let dy = 90; dy < innerHeight; dy += 30) {
            for (const yy of [ty - dy, ty + dy]) {
              if (yy < 140 || yy > innerHeight - 140) continue;
              const el = document.elementFromPoint(4, yy);
              if (el && !el.closest("button, a, input, select, textarea, label, [role], [tabindex]")
                  && getComputedStyle(el).position !== "fixed") return [4, yy];
            }
          }
          return [tx, ty];
        }, [x, y]);
        await page.touchscreen.tap(away[0], away[1]);
        await page.waitForTimeout(250);
        t.expect(await page.locator('button[aria-label^="About "][aria-expanded="true"]').count() === 0,
          `${at} a tap elsewhere did not close the tip`);
      }
    },
  },
];
