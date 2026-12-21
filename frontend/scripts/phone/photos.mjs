/* The photo grid in the listing editor, as a thumb meets it: the bin and the
 * options button on every tile, the options sheet that moves a photo
 * without a drag, and a delete that can be undone. The rules being held are
 * in views/listing/PhotoTile.jsx, PhotoOptionsDialog.jsx and photoSync.js.
 *
 * Tiles are checked one at a time, each scrolled to the middle of the band
 * the editor's pinned header and publish bar leave free: a tile half under
 * one of them is a scroll away from tappable, not a defect.
 *
 * Widths are measured against the screen (the root's clientWidth), not
 * innerWidth: when anything on the page is wider than the screen, a phone
 * zooms the whole page out to fit it, and innerWidth grows with it -- so a
 * check against innerWidth passes exactly when the page is broken. The
 * sheet at 200% text is laid out at the screen's width for the same reason:
 * the editor's own content can widen the page at that size, and the sheet
 * has to fit the phone, not whatever the page has grown to.
 *
 * The photos are numbered squares, light and dark in turn, so a screenshot
 * shows which photo is where and the chips are seen on both. */

const photoNames = (n) => Array.from({ length: n }, (_, i) => `img_${String(i).padStart(3, "0")}.jpg`);

// A numbered square for each photo: even ones pale, odd ones dark.
async function numberedPhoto(route) {
  const m = /img_(\d+)/.exec(route.request().url());
  const i = m ? Number(m[1]) : 0;
  const pale = i % 2 === 0;
  const hue = (i * 47) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">`
    + `<rect width="600" height="600" fill="hsl(${hue} 40% ${pale ? 88 : 22}%)"/>`
    + `<text x="300" y="380" font-size="260" text-anchor="middle" font-family="sans-serif" `
    + `fill="${pale ? "#1f1f1f" : "#f5f5f5"}">${i + 1}</text></svg>`;
  await route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg });
}

/** The editor open on a draft with `photos` photos. `calls` collects the
 *  order saves and deletes the page sends. `device`, when given, is a screen
 *  the harness has no name for. */
async function openEditor(t, { photos = 8, textScale = 1, device = null } = {}) {
  const images = photoNames(photos);
  const calls = { orders: [], deletes: [] };
  const api = t.makeApi({
    drafts: 1,
    extra: {
      "/api/listings/d1/images/order": ({ body }) => {
        calls.orders.push(body?.images || []);
        return { body: { images: body?.images || [] } };
      },
      "/api/delete-image": ({ body }) => {
        calls.deletes.push(body?.name);
        const left = (calls.orders.at(-1) || images).filter((n) => !calls.deletes.includes(n));
        return { body: { ok: true, images: left, remaining: left } };
      },
    },
  });
  api["/api/listings/d1"] = { ...api["/api/listings/d1"], listing: t.listing(1, { images }) };
  api["/api/listings"].listings[0].listing.images = images;
  const app = await t.open({ api, textScale, ...(device ? { device } : {}) });
  await app.page.route("**/media/**", numberedPhoto);
  await t.tab(app.page, "List");
  await app.page.getByRole("button", { name: /Review & List/i }).first().evaluate((el) => el.click());
  await app.page.waitForSelector("[data-photo-tile]");
  await app.page.waitForTimeout(700);
  return { ...app, images, calls };
}

/** Scroll photo `i` (0-based) to the middle of the band the pinned bars
 *  leave free, and ask the harness about the controls on it alone. */
async function checkTile(page, i) {
  return page.evaluate((at) => {
    const tile = document.querySelectorAll("[data-photo-tile]")[at];
    if (!tile) return { missing: true };
    // What the header above and the publish bar below leave of the screen.
    // Sticky bars move with the scroll, so it is measured again after each.
    // A layer taps go through is not a bar: the toaster's frame is fixed
    // over the whole screen (Toaster.jsx), and counted as one it left no
    // band at all, so every tile was "centred" under the header.
    const band = () => {
      let top = 0;
      let bottom = innerHeight;
      for (const el of document.querySelectorAll("body *")) {
        const cs = getComputedStyle(el);
        const pos = cs.position;
        if (pos !== "fixed" && pos !== "sticky") continue;
        if (cs.pointerEvents === "none") continue;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.top >= innerHeight || el.contains(tile)) continue;
        if (r.top + r.height / 2 < innerHeight / 2) top = Math.max(top, r.bottom);
        else bottom = Math.min(bottom, r.top);
      }
      return { top, bottom };
    };
    tile.scrollIntoView({ block: "center", inline: "nearest" });
    let free = band();
    for (let k = 0; k < 3; k += 1) {
      const r = tile.getBoundingClientRect();
      const off = (r.top + r.height / 2) - (free.top + free.bottom) / 2;
      if (Math.abs(off) < 1) break;
      window.scrollBy(0, off);
      free = band();
    }
    document.querySelectorAll("[data-leg-tile]").forEach((el) => el.removeAttribute("data-leg-tile"));
    tile.setAttribute("data-leg-tile", "");
    const scope = "[data-leg-tile]";
    const out = {
      taps: window.__phone.tapTargets({ scope }),
      unnamed: window.__phone.unnamed({ scope }),
      buttons: [...tile.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")),
      free: Math.round(free.bottom - free.top),
    };
    tile.removeAttribute("data-leg-tile");
    return out;
  }, i);
}

/** Anything in the photo card that ends past the screen's right edge. */
const cardPastScreen = (page) => page.evaluate(() => {
  const screen = document.documentElement.clientWidth;
  const card = document.querySelector("#card-photos");
  if (!card) return ["no photo card"];
  return [card, ...card.querySelectorAll("*")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && r.right > screen + 0.5;
  }).slice(0, 5).map((el) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent).trim().slice(0, 30)}" ends at ${Math.round(el.getBoundingClientRect().right)} on a ${screen}px screen`);
});

const photoLabels = (page) => page.evaluate(() => [...document.querySelectorAll("[data-photo-tile] > button:first-child")]
  .map((b) => ({ label: b.getAttribute("aria-label"), src: b.querySelector("img")?.getAttribute("src") || "" })));

const nameAt = (labels, n) => /img_\d+\.jpg/.exec(labels[n - 1]?.src || "")?.[0] || null;

export const legs = [
  {
    name: "every photo's bin, options button and photo can be tapped on its own, with 1, 8 or 24 photos",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      for (const count of [1, 8, 24]) {
        const { page, context } = await openEditor(t, { photos: count });
        const shown = await page.evaluate(() => document.querySelectorAll("[data-photo-tile]").length);
        t.expect(shown === count, `${count} photos: the grid shows ${shown} tiles`);
        for (let i = 0; i < shown; i += 1) {
          const tile = await checkTile(page, i);
          t.expect(!tile.missing, `${count} photos: no tile ${i + 1}`);
          t.none(tile.taps, `${count} photos: controls on photo ${i + 1} that cannot be tapped cleanly`);
          t.none(tile.unnamed, `${count} photos: controls on photo ${i + 1} with no name`);
          const want = [`Delete photo ${i + 1}`, `Options for photo ${i + 1}`];
          t.expect(want.every((w) => tile.buttons.includes(w)),
            `${count} photos: photo ${i + 1} carries ${JSON.stringify(tile.buttons)}`);
        }
        await page.evaluate(() => document.querySelector("#card-photos")?.scrollIntoView({ block: "start" }));
        await page.waitForTimeout(250);
        t.none(await page.evaluate(() => window.__phone.smallText({ scope: "#card-photos" })),
          `${count} photos: text in the photo card drawn too small`);
        t.none(await cardPastScreen(page), `${count} photos: the photo card is wider than the screen`);
        const main = await page.evaluate(() => {
          const badge = [...document.querySelectorAll("[data-photo-tile] span")]
            .find((s) => s.textContent.trim() === "Main");
          return badge ? parseFloat(getComputedStyle(badge).fontSize) : 0;
        });
        t.expect(main >= 13, `${count} photos: the Main badge is drawn at ${main}px`);
        await t.shot(page, `${count}-photos`);
        await context.close();
      }
    },
  },
  {
    name: "a photo's options sheet fits the screen, and a move is said, shown and saved",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page, calls } = await openEditor(t, { photos: 8 });
      const before = await photoLabels(page);
      await page.locator('[aria-label="Options for photo 2"]').scrollIntoViewIfNeeded();
      await page.locator('[aria-label="Options for photo 2"]').click();
      await page.waitForTimeout(450);
      const sheet = await page.evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        if (!d) return null;
        const r = d.getBoundingClientRect();
        return {
          title: d.querySelector("h2, [id]")?.textContent?.trim() || "",
          text: d.textContent,
          box: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
          inert: !!document.getElementById("root")?.inert,
          actions: [...d.querySelectorAll("button")].map((b) => b.textContent.trim()).filter(Boolean),
        };
      });
      t.expect(sheet, "no options sheet opened");
      if (!sheet) return;
      t.expect(/Photo 2 of 8/.test(sheet.text), `the sheet does not say which photo it is: "${sheet.title}"`);
      for (const action of ["Make main photo", "Move earlier", "Move later", "Edit photo", "Delete photo"]) {
        t.expect(sheet.actions.includes(action), `the sheet has no "${action}" (it has ${JSON.stringify(sheet.actions)})`);
      }
      t.expect(sheet.box.top >= -0.5 && sheet.box.bottom <= t.screen.height + 0.5
        && sheet.box.left >= -0.5 && sheet.box.right <= t.screen.width + 0.5,
        `the sheet runs off the screen: ${JSON.stringify(sheet.box)}`);
      t.expect(sheet.inert, "the page behind the sheet can still be reached");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: '[role="dialog"]' })),
        "sheet controls that cannot be tapped cleanly");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: '[role="dialog"]' })),
        "sheet controls with no name");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: '[role="dialog"]' })),
        "text in the sheet drawn too small");
      t.none(await t.axe(page, { include: ['[role="dialog"]'] }), "axe, options sheet");
      await t.shot(page, "sheet");

      await page.getByRole("button", { name: "Move later" }).click();
      await page.waitForTimeout(500);
      const said = await page.evaluate(() => document.querySelector('[role="dialog"] [role="status"]')?.textContent?.trim() || "");
      t.expect(/^Moved to position 3 of 8\./.test(said), `the move was not said: "${said}"`);
      const titled = await page.evaluate(() => document.querySelector('[role="dialog"]')?.textContent || "");
      t.expect(/Photo 3 of 8/.test(titled), "the sheet does not follow the photo to its new place");
      await t.shot(page, "sheet-moved");

      await page.getByRole("button", { name: "Make main photo" }).click();
      await page.waitForTimeout(500);
      const main = await page.evaluate(() => document.querySelector('[role="dialog"] [role="status"]')?.textContent?.trim() || "");
      t.expect(/^Moved to position 1 of 8: it's the main photo now\./.test(main), `making it main was not said: "${main}"`);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(450);
      t.expect(await page.evaluate(() => !document.querySelector('[role="dialog"]')), "Escape did not close the sheet");

      const after = await photoLabels(page);
      const moved = nameAt(before, 2);
      t.expect(nameAt(after, 1) === moved, `photo 2 (${moved}) is not first after Make main photo: ${nameAt(after, 1)}`);
      t.expect(nameAt(after, 2) === nameAt(before, 1), "the old main photo did not move up one place");
      t.expect(/the main photo/.test(after[0]?.label || ""), `the first tile is not named the main photo: "${after[0]?.label}"`);
      const last = calls.orders.at(-1) || [];
      t.expect(last[0] === moved && last.length === 8, `the saved order is ${JSON.stringify(last)}`);
      t.expect(calls.orders.length >= 1 && calls.orders.length <= 2, `${calls.orders.length} order saves for two moves`);
    },
  },
  {
    name: "a deleted photo goes at once, Undo brings it back where it was, and closing sends the delete",
    devices: ["se", "iphone"],
    async run(t) {
      const { page, calls } = await openEditor(t, { photos: 8 });
      const before = await photoLabels(page);
      const gone = nameAt(before, 3);
      await page.locator('[aria-label="Delete photo 3"]').scrollIntoViewIfNeeded();
      await page.locator('[aria-label="Delete photo 3"]').click();
      await page.waitForTimeout(450);
      let now = await photoLabels(page);
      t.expect(now.length === 7, `${now.length} tiles after deleting one of 8`);
      t.expect(!now.some((p) => p.src.includes(gone)), `${gone} is still in the grid`);
      t.expect(calls.deletes.length === 0, "the delete went to the server before Undo had a chance");
      const undo = page.getByRole("button", { name: "Undo" });
      t.expect(await undo.count() === 1, "no Undo on the screen");
      await undo.evaluate((b) => b.setAttribute("data-leg-undo", ""));
      const reach = await page.evaluate(() => window.__phone.reachable("[data-leg-undo]"));
      t.expect(reach.ok, `Undo cannot be tapped: ${reach.why}`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-leg-undo]" })),
        "Undo that cannot be tapped cleanly");
      await t.shot(page, "deleted");
      await undo.click();
      await page.waitForTimeout(450);
      now = await photoLabels(page);
      t.expect(now.length === 8, `${now.length} tiles after Undo`);
      t.expect(nameAt(now, 3) === gone, `Undo put ${gone} at ${now.findIndex((p) => p.src.includes(gone)) + 1}, not 3`);
      t.expect(calls.deletes.length === 0, "Undo did not stop the delete");

      await page.locator('[aria-label="Delete photo 3"]').scrollIntoViewIfNeeded();
      await page.locator('[aria-label="Delete photo 3"]').click();
      await page.waitForTimeout(300);
      await page.evaluate(() => document.querySelector('button[aria-label="Close this listing"]')?.click());
      await page.waitForTimeout(900);
      t.expect(calls.deletes.length === 1 && calls.deletes[0] === gone,
        `closing the listing sent ${JSON.stringify(calls.deletes)}, not the held delete of ${gone}`);
    },
  },
  {
    name: "at 200% text the grid and the options sheet still fit and can be tapped",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openEditor(t, { photos: 8, textScale: 2 });
      for (let i = 0; i < 8; i += 1) {
        const tile = await checkTile(page, i);
        t.none(tile.taps, `controls on photo ${i + 1} that cannot be tapped cleanly at 200% text (${tile.free}px between the bars)`);
      }
      t.none(await cardPastScreen(page), "the photo card is wider than the screen at 200% text");
      await page.evaluate(() => document.querySelector("#card-photos")?.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(250);
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "#card-photos" })),
        "text in the photo card drawn too small at 200% text");
      await t.shot(page, "grid-200");

      await page.locator('[aria-label="Options for photo 2"]').scrollIntoViewIfNeeded();
      await page.locator('[aria-label="Options for photo 2"]').click();
      await page.waitForTimeout(450);
      // Laid out at the screen's own width (see the top of this file).
      const fit = await page.evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        if (!d) return null;
        const screen = document.documentElement.clientWidth;
        d.style.maxWidth = `${screen - 32}px`;
        const box = d.getBoundingClientRect();
        const pad = parseFloat(getComputedStyle(d).paddingRight) || 0;
        const out = [...d.querySelectorAll("button, p, img, span")]
          .filter((el) => el.getAttribute("aria-label") !== "Close" && !el.closest('[aria-label="Close"]'))
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 1 && (r.right > box.right - pad + 0.5 || el.scrollWidth > el.clientWidth + 1);
          })
          .map((el) => `${el.tagName.toLowerCase()} "${el.textContent.trim().slice(0, 30)}" ends at ${Math.round(el.getBoundingClientRect().right)}, inside edge ${Math.round(box.right - pad)}`);
        return { screen, width: Math.round(box.width), out };
      });
      t.expect(fit, "no options sheet at 200% text");
      if (!fit) return;
      t.none(fit.out, `parts of the sheet that do not fit a ${fit.screen}px screen at 200% text`);
      const actions = await page.evaluate(() => document.querySelectorAll('[role="dialog"] button').length);
      for (let i = 0; i < actions; i += 1) {
        const problems = await page.evaluate((at) => {
          const b = document.querySelectorAll('[role="dialog"] button')[at];
          b.scrollIntoView({ block: "center", inline: "nearest" });
          b.setAttribute("data-leg-action", "");
          const out = window.__phone.tapTargets({ scope: "[data-leg-action]" });
          b.removeAttribute("data-leg-action");
          return out;
        }, i);
        t.none(problems, "sheet controls that cannot be tapped cleanly at 200% text");
      }
      await page.evaluate(() => document.querySelector('[role="dialog"] button:not([aria-label="Close"])')?.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(150);
      await t.shot(page, "sheet-200");
    },
  },
  {
    // A finger on a wide screen: the editor's photo column is narrow there,
    // and four (or three) tiles across it left the two finger-sized corner
    // buttons running into each other -- drawn over each other on a 13-inch
    // tablet upright. None of these widths has a name in the harness.
    name: "under a finger on a wide screen every tile's bin, options button and photo can be tapped on its own",
    devices: ["tablet"],
    async run(t) {
      const screens = {
        "13-inch-upright": { width: 1024, height: 1366, insets: { top: 24, bottom: 20 } },
        "11-inch-on-its-side": { width: 1180, height: 820, insets: { top: 24, bottom: 20 } },
        "13-inch-on-its-side": { width: 1366, height: 1024, insets: { top: 24, bottom: 20 } },
      };
      for (const [label, device] of Object.entries(screens)) {
        const { page, context } = await openEditor(t, { photos: 8, device });
        for (let i = 0; i < 8; i += 1) {
          const tile = await checkTile(page, i);
          t.expect(!tile.missing, `${label}: no tile ${i + 1}`);
          t.none(tile.taps, `${label}: controls on photo ${i + 1} that cannot be tapped cleanly`);
        }
        await page.evaluate(() => document.querySelector("#card-photos")?.scrollIntoView({ block: "start" }));
        await page.waitForTimeout(150);
        await t.shot(page, label);
        await context.close();
      }
    },
  },
  {
    name: "on a desktop the tile's two buttons stay apart and the grid keeps its columns",
    devices: ["desktop"],
    async run(t) {
      const { page } = await openEditor(t, { photos: 8 });
      const grid = await page.evaluate(() => {
        const tiles = [...document.querySelectorAll("[data-photo-tile]")];
        const tops = new Set(tiles.map((el) => Math.round(el.getBoundingClientRect().top)));
        const touching = tiles.filter((el) => {
          const bin = el.querySelector('[aria-label^="Delete photo"]')?.getBoundingClientRect();
          const opt = el.querySelector('[aria-label^="Options for photo"]')?.getBoundingClientRect();
          return !bin || !opt || bin.right + 4 > opt.left;
        }).length;
        return { tiles: tiles.length, rows: tops.size, width: Math.round(tiles[0]?.getBoundingClientRect().width || 0), touching };
      });
      t.expect(grid.tiles === 8, `${grid.tiles} tiles`);
      t.expect(grid.touching === 0, `${grid.touching} tiles whose bin and options button touch (tile ${grid.width}px)`);
      t.expect(grid.rows <= 3, `8 photos take ${grid.rows} rows on a desktop`);
      await t.shot(page, "desktop");
    },
  },
];
