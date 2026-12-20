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
      for (const which of ["cancel", "save"]) {
        const at = await page.evaluate((w) => window.__phone.reachable(`[data-studio="${w}"]`), which);
        t.expect(at.ok, `${which} is not reachable: ${at.why}`);
      }
      const over = await page.evaluate(() => {
        const scrim = document.querySelector('[role="dialog"]').parentElement;
        return { page: window.__phone.overflow(), scrim: scrim.scrollWidth - scrim.clientWidth };
      });
      t.expect(!over.page, `the page scrolls sideways: ${JSON.stringify(over.page)}`);
      t.expect(over.scrim <= 0, `the studio scrolls sideways by ${over.scrim} px`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "[data-studio-bar]" })),
        "controls in the studio's bar too small to tap");
      await t.shot(page, "open");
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
      await t.shot(page, "open");
    },
  },
];
