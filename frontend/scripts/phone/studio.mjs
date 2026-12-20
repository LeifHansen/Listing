/* The photo studio (views/listing/ImageEditor.jsx and views/listing/studio/),
 * opened from a draft's first photo the way a seller opens it, on a real
 * 1600x1200 photo -- the size the upload pass stores.
 *
 * Before these legs the studio was a 768 px dialog on every phone: Save,
 * Cancel and the X were off the right edge, and no check opened it. */

const IMAGES = ["img_000.jpg", "img_001.jpg", "img_002.jpg"];

function api(t, { cloud = true } = {}) {
  const record = {
    id: "d1", status: "draft", updated_at: "2026-08-30T10:00:00Z", title: "Draft 1",
    listing: t.listing(1, { images: IMAGES }), conflicts: [],
  };
  return t.makeApi({ drafts: 0, extra: {
    "/api/listings": { authed: true, db: { configured: true, connected: true }, listings: [record] },
    "/api/listings/d1": record,
    "/api/bg-removal/status": { available: cloud, active: cloud, needs_activation: true, used: 3,
      limit: 1000, budget_exhausted: false, local: null },
  } });
}

// A 1600x1200 JPEG drawn in the page: a jacket on a cream background.
async function photo(page) {
  const b64 = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 1600; c.height = 1200;
    const x = c.getContext("2d");
    x.fillStyle = "#e9e1cf"; x.fillRect(0, 0, 1600, 1200);
    x.fillStyle = "#2b3f6b";
    x.beginPath();
    x.moveTo(560, 220); x.lineTo(1040, 220); x.lineTo(1300, 420); x.lineTo(1180, 540);
    x.lineTo(1060, 470); x.lineTo(1060, 1040); x.lineTo(540, 1040); x.lineTo(540, 470);
    x.lineTo(420, 540); x.lineTo(300, 420); x.closePath(); x.fill();
    x.fillStyle = "#e85c46"; x.fillRect(720, 520, 160, 120);
    const out = c.toDataURL("image/jpeg", 0.85).split(",")[1];
    c.width = 0; c.height = 0;
    return out;
  });
  return Buffer.from(b64, "base64");
}

/** Open the app, the draft, and its first photo in the studio. */
async function openStudio(t, opts = {}) {
  const app = await t.open({ api: api(t, opts), textScale: opts.textScale || 1 });
  const { page } = app;
  const jpg = await photo(page);
  await page.route("**/api/image/file/**", (r) => r.fulfill({
    status: 200, contentType: "image/jpeg", body: jpg,
    headers: { "X-Source-Sha256": "a".repeat(64), "X-Photo-Kind": "" } }));
  await page.route("**/media/**", (r) => r.fulfill({ status: 200, contentType: "image/jpeg", body: jpg }));
  if (t.DEVICES[t.device].touch === false) {
    await page.getByRole("button", { name: /^List/ }).filter({ visible: true }).first().click();
    await page.waitForTimeout(500);
  } else {
    await t.tab(page, "List");
  }
  await page.getByRole("button", { name: /Review & List/i }).first().evaluate((el) => el.click());
  await page.waitForTimeout(1200);
  await page.locator('button[aria-label^="Photo 1 of"]').first().evaluate((el) => el.click());
  await page.waitForFunction(() => {
    const c = document.querySelector('[role="dialog"] canvas');
    return c && c.width > 300;
  }, null, { timeout: 10000 });
  await page.waitForTimeout(400);
  return app;
}

/** Press a studio button by its visible text, as a click. */
async function press(page, label) {
  await page.evaluate((l) => {
    const b = [...document.querySelectorAll('[role="dialog"] button')]
      .find((x) => x.textContent.trim() === l || x.getAttribute("aria-label") === l);
    if (!b) throw new Error(`No studio button "${l}"`);
    b.click();
  }, label);
  await page.waitForTimeout(150);
}

const PHONES = ["se", "android", "iphone", "max"];
const TRAYS = ["Cut out", "Brush", "Crop", "Adjust", "More"];

/** Open one of the rail's trays (or close it, pressed again). */
async function rail(page, label) {
  await page.evaluate((l) => {
    const b = [...document.querySelectorAll('[role="dialog"] [aria-label="Tools"] button')]
      .find((x) => x.textContent.trim() === l);
    if (!b) throw new Error(`No rail tab "${l}"`);
    b.click();
  }, label);
  await page.waitForTimeout(250);
}

/** The studio's layout checks, wherever it is now. */
async function layoutProblems(t, page, what) {
  const scope = '[role="dialog"]';
  const out = await page.evaluate((sc) => ({
    over: window.__phone.overflow(),
    scrim: (() => { const s = document.querySelector(sc).parentElement; return s.scrollWidth - s.clientWidth; })(),
    cancel: window.__phone.reachable('[data-studio="cancel"]'),
    save: window.__phone.reachable('[data-studio="save"]'),
    taps: window.__phone.tapTargets({ scope: sc }),
    small: window.__phone.smallText({ scope: sc }),
    unnamed: window.__phone.unnamed({ scope: sc }),
    // The screen is the document's width: innerWidth is not, once a page
    // behind is wider than the phone (the browser widens the area a fixed
    // backdrop fills to match it).
    edge: (() => {
      const w = document.documentElement.clientWidth;
      const right = (q) => Math.round(document.querySelector(q).getBoundingClientRect().right);
      return { w, studio: right(sc), save: right('[data-studio="save"]') };
    })(),
  }), scope);
  t.expect(!out.over, `${what}: the page scrolls sideways: ${JSON.stringify(out.over)}`);
  t.expect(out.scrim <= 0, `${what}: the studio scrolls sideways by ${out.scrim} px`);
  t.expect(out.edge.studio <= out.edge.w && out.edge.save <= out.edge.w,
    `${what}: the studio ends at ${out.edge.studio} px and Save at ${out.edge.save} on a ${out.edge.w} px screen`);
  t.expect(out.cancel.ok, `${what}: Cancel is not reachable: ${out.cancel.why}`);
  t.expect(out.save.ok, `${what}: Save is not reachable: ${out.save.why}`);
  t.none(out.taps, `${what}: controls too small to tap`);
  t.none(out.small, `${what}: text too small`);
  t.none(out.unnamed, `${what}: controls with no name`);
}

/** A fingerprint of the canvas's pixels. */
const pixels = (page) => page.evaluate(() => {
  const c = document.querySelector('[role="dialog"] canvas');
  const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  let h = 0;
  for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) | 0;
  return `${c.width}x${c.height}:${h}`;
});

/** Two fingers on the photo, spreading apart, through the DevTools
    protocol (Playwright's touchscreen has one finger). */
async function pinchOut(page) {
  const r = await page.evaluate(() => {
    const b = document.querySelector("[data-studio-stage]").getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  });
  const cdp = await page.context().newCDPSession(page);
  const at = (d) => [{ x: r.x - d, y: r.y - d, id: 1 }, { x: r.x + d, y: r.y + d, id: 2 }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(20) });
  for (let d = 30; d <= 120; d += 15) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(d) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(300);
}

const stageTransform = (page) => page.evaluate(
  () => document.querySelector("[data-photo]").style.transform || "");

export const legs = [
  {
    name: "the studio fills a phone's screen with Cancel and Save on it",
    devices: [...PHONES, "landscape"],
    async run(t) {
      const { page } = await openStudio(t);
      const panel = await page.evaluate(() => {
        const r = document.querySelector('[role="dialog"]').getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight };
      });
      if (t.device === "landscape") {
        // On its side the studio fills the frame clear of the notch and the
        // home indicator: within 80 px of each side, nothing past the edge.
        t.expect(panel.x >= 0 && panel.x + panel.w <= panel.vw && panel.w >= panel.vw - 2 * 80,
          `the studio is ${Math.round(panel.w)} px of a ${panel.vw} px wide screen`);
        t.expect(panel.y >= 0 && panel.y + panel.h <= panel.vh + 0.5 && panel.h >= panel.vh - 60,
          `the studio is ${Math.round(panel.h)} px of a ${panel.vh} px tall screen`);
      } else {
        t.expect(Math.round(panel.x) === 0 && Math.round(panel.w) === panel.vw,
          `the studio is ${Math.round(panel.w)} px wide at x ${Math.round(panel.x)} on a ${panel.vw} px screen`);
        t.expect(Math.round(panel.y) === 0 && Math.round(panel.h) === panel.vh,
          `the studio is ${Math.round(panel.h)} px tall at y ${Math.round(panel.y)} on a ${panel.vh} px screen`);
      }
      await layoutProblems(t, page, "opened");
      await t.shot(page, "open");
    },
  },
  {
    name: "every tray keeps Cancel, Save and every tool on screen and finger-sized",
    devices: [...PHONES, "landscape"],
    async run(t) {
      const { page } = await openStudio(t);
      // A device cut is not available in the test browser, so the Cut out
      // tray shows its first state: Remove background. Crop takes the
      // rail's place until it is applied or cancelled.
      for (const tray of TRAYS) {
        await rail(page, tray);
        await layoutProblems(t, page, `with ${tray} open`);
        if (t.device === "iphone" || t.device === "se" || t.device === "landscape") await t.shot(page, tray);
        if (tray === "Crop") await press(page, "Cancel crop");
      }
    },
  },
  {
    name: "the studio has no accessibility violations, light and dark",
    devices: ["iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openStudio(t);
      for (const tray of ["Brush", "Crop"]) {
        await rail(page, tray);
        t.none(await t.axe(page, { include: '[role="dialog"]' }), `axe with ${tray} open`);
      }
      await t.shot(page, "crop");
    },
  },
  {
    name: "at 200% text Save, Cancel and every tool still fit",
    devices: ["se", "iphone"],
    async run(t) {
      const { page } = await openStudio(t, { textScale: 2 });
      await layoutProblems(t, page, "opened at 200%");
      for (const tray of ["Brush", "Crop"]) {
        await rail(page, tray);
        await layoutProblems(t, page, `with ${tray} open at 200%`);
        await t.shot(page, `${tray.toLowerCase()}-200`);
      }
      await press(page, "Cancel crop");
      // An edit, so Reset edits is live (a disabled button is not checked).
      await rail(page, "Adjust");
      await press(page, "Rotate 90°");
      await rail(page, "More");
      await layoutProblems(t, page, "with More open at 200%, after an edit");
      await t.shot(page, "more-200");
    },
  },
  {
    name: "a pinch zooms the photo and paints nothing, even with a brush armed",
    devices: ["iphone"],
    async run(t) {
      const { page } = await openStudio(t);
      await rail(page, "Brush");
      const before = await pixels(page);
      await pinchOut(page);
      const transform = await stageTransform(page);
      const scale = Number((/scale\(([\d.]+)\)/.exec(transform) || [])[1] || 1);
      t.expect(scale > 1.5, `the photo did not zoom: ${transform}`);
      t.expect((await pixels(page)) === before, "the pinch changed the photo's pixels");
      const undo = await page.evaluate(() => document.querySelector('[aria-label="Undo"]').disabled);
      t.expect(undo, "the pinch left something to undo");
      await t.shot(page, "zoomed");
      // Putting the tray away gives the photo more room, and keeps the zoom.
      await rail(page, "Brush");
      const kept = Number((/scale\(([\d.]+)\)/.exec(await stageTransform(page)) || [])[1] || 1);
      t.expect(Math.abs(kept - scale) < 0.01, `closing the tray changed the zoom from ${scale} to ${kept}`);
      await press(page, "Fit photo to screen");
      t.expect((await stageTransform(page)).includes("scale(1)"), "Fit did not put the photo back");
    },
  },
  {
    name: "a one-finger swipe on a newly opened photo moves nothing and paints nothing",
    devices: ["android"],
    async run(t) {
      const { page } = await openStudio(t);
      const before = await pixels(page);
      const r = await page.evaluate(() => {
        const b = document.querySelector("[data-studio-stage]").getBoundingClientRect();
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x - 60, y: r.y, id: 1 }] });
      for (let dx = -40; dx <= 60; dx += 20) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: r.x + dx, y: r.y, id: 1 }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(200);
      t.expect((await pixels(page)) === before, "a swipe painted on the photo");
    },
  },
  {
    name: "a crop is adjusted with 48 px handles and applied only by Apply crop",
    devices: ["iphone"],
    async run(t) {
      const { page } = await openStudio(t);
      await rail(page, "Crop");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-studio-stage]" })),
        "crop handles too small to tap");
      const frame = () => page.evaluate(() => {
        const c = document.querySelector('[role="dialog"] canvas');
        return `${c.width}x${c.height}`;
      });
      // Drag the bottom-right corner in with a finger: nothing is applied.
      const knob = await page.evaluate(() => {
        const b = document.querySelector('[aria-label="Bottom right corner"]').getBoundingClientRect();
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      });
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...knob, id: 1 }] });
      for (let d = 10; d <= 60; d += 10) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: knob.x - d, y: knob.y - d, id: 1 }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.waitForTimeout(200);
      t.expect((await frame()) === "1600x1200", `a drag applied the crop: ${await frame()}`);
      await t.shot(page, "adjusted");
      await press(page, "Apply crop");
      const after = await frame();
      t.expect(after !== "1600x1200", "Apply crop did not crop");
      t.expect(Math.max(...after.split("x").map(Number)) >= 500, `the crop is under 500 px: ${after}`);
    },
  },
  {
    name: "on the desktop no tool is hidden past the toolbar's edge",
    devices: ["desktop"],
    async run(t) {
      const { page } = await openStudio(t);
      const hidden = await page.evaluate(() => {
        const d = document.querySelector('[role="dialog"]');
        const box = d.getBoundingClientRect();
        return [...d.querySelectorAll("button")].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width && (r.left < box.left || r.right > box.right || r.bottom > innerHeight);
        }).map((b) => b.textContent.trim() || b.getAttribute("aria-label"));
      });
      t.none(hidden, "studio buttons outside the dialog");
      // Something to redo, so Redo is live (a disabled button takes no clicks).
      for (const label of ["Rotate", "Undo"]) await press(page, label);
      for (const label of ["Redo", "Compare", "Save", "Cancel"]) {
        const shown = await page.evaluate((l) => {
          const b = [...document.querySelectorAll('[role="dialog"] button')]
            .find((x) => x.textContent.trim() === l);
          if (!b) return false;
          const r = b.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return !!hit && b.contains(hit);
        }, label);
        t.expect(shown, `${label} is not where a click lands`);
      }
      // A mouse still paints, as it always has.
      const before = await pixels(page);
      const r = await page.evaluate(() => {
        const b = document.querySelector("[data-studio-stage]").getBoundingClientRect();
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      });
      await page.mouse.move(r.x - 40, r.y);
      await page.mouse.down();
      await page.mouse.move(r.x + 40, r.y, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(100);
      t.expect((await pixels(page)) !== before, "a mouse drag with the Erase brush painted nothing");
      await t.shot(page, "open");
      // While a Save is out nothing closes the studio, and its X looks it.
      await page.route("**/api/edit-image", () => {});   // held: never answered
      await press(page, "Save");
      const x = await page.evaluate(() => {
        const cs = getComputedStyle(document.querySelector('[role="dialog"] button[aria-label="Close"]'));
        return { opacity: Number(cs.opacity), events: cs.pointerEvents };
      });
      t.expect(x.opacity <= 0.5 && x.events === "none", `the X looks live while a Save is out: ${JSON.stringify(x)}`);
    },
  },
];
