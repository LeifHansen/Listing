/* The review step: the pile the AI sorted, checked line by line before
 * anything is drafted (views/listing/AiNotesStep.jsx and review/). What a
 * browser has to say about it that a unit test cannot: where Approve and
 * Continue really is on each phone, against the tab bar, the home indicator
 * and the keyboard; whether every control is a fingertip; whether the marks
 * that say where an answer came from read in both themes; and what a pile of
 * thirty costs to draw. */

const UNDO_MS = 8000;   // review/useRemovals.js

const P = (n) => `/media/s1/optimized/img_${String(n).padStart(3, "0")}.jpg`;
const NAMES = [
  "Pyrex Butterprint 403 mixing bowl", "Levi's 501 jeans, 34x32",
  "Le Creuset 22cm round casserole, flame", "Fire-King jadeite mug",
  "Coach leather crossbody bag", "Nintendo Game Boy Color, teal",
];

// A pile of `n` items of `per` photos, as the paused job's status lists it.
function pile(n, { per = 3 } = {}) {
  return Array.from({ length: n }, (_, gi) => ({
    gi, key: gi, name: `item ${gi + 1}`, photo_count: per,
    photos: Array.from({ length: Math.min(per, 8) }, (_, k) => P(gi * per + k)),
  }));
}

// The lookup's answers: sure unless told otherwise.
function answers(list, { low = [], medium = [], failed = [] } = {}) {
  return Object.fromEntries(list.map((it) => {
    const k = String(it.key);
    if (failed.includes(it.gi)) {
      return [k, { status: "failed", reason: "Nothing online matched these photos.", hint: "" }];
    }
    return [k, {
      status: "done", ticket: `t${k}`, hint: "",
      identified: NAMES[it.gi % NAMES.length], brand: "",
      summary: "A well-known piece, made for years; this one shows light wear.",
      used_low: 20 + it.gi, used_high: 34 + it.gi, new_low: null, new_high: null,
      confidence: low.includes(it.gi) ? "low" : medium.includes(it.gi) ? "medium" : "high",
      sources: [{ link: "https://example.com/listing", source: "example.com", title: "A listing" }],
    }];
  }));
}

// A server paused at the review step, which writes down every removal it is
// sent (the legs check what reaches it, and when).
function server(t, list, marks = {}) {
  const sent = [];
  const status = { id: "j1", done: false, phase: "awaiting_notes", pending_items: list,
                   google: answers(list, marks), google_enabled: true };
  const api = t.makeApi({ drafts: 0, extra: {
    "/api/bulk/status/": status,
    "/api/bulk/notes/j1/delete-photo": ({ body }) => {
      sent.push({ photo: body?.photo });
      return { body: { ok: true } };
    },
    "/api/bulk/notes/j1/delete-item": ({ body }) => {
      sent.push({ item: body?.gi });
      return { body: { ok: true } };
    },
    "/api/bulk/notes/": { ok: true },
  } });
  return { api, sent };
}

// Straight to the question: the batch screen and the uploader both put back
// a job they left paused there, from what they wrote down locally.
async function openReview(t, { list, marks, single = false, textScale } = {}) {
  const { api, sent } = server(t, list, marks);
  const storage = single
    ? { "thryft-ask": JSON.stringify({ sessionId: "s1", jobId: "j1" }) }
    : { "thryft-bulk": JSON.stringify({ jobId: "j1" }) };
  const app = await t.open({ api, storage, textScale });
  const { page } = app;
  await t.tab(page, "List");
  await page.waitForFunction(() => [...document.querySelectorAll("main button")]
    .some((b) => b.textContent.includes("Approve and Continue")), null, { timeout: 10000 });
  await page.waitForTimeout(300);    // the step's entrance
  // Measured again with this screen up. Chrome zooms a phone screen out to
  // fit a page that is too wide for it, and lib/viewport.js reads the zoomed
  // viewport as a keyboard -- so a page shown before this one (at 200% text,
  // the home screen) can leave the keyboard "open" over a screen that has
  // none. A phone's webview does not zoom out like that.
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await page.waitForTimeout(100);
  t.expect(await page.evaluate(() => !document.documentElement.hasAttribute("data-keyboard")),
    "the screen thinks a keyboard is up with nothing focused");
  await page.evaluate(install);
  return { page, sent };
}

// Asked inside the page. Plain functions only: this is serialised into it.
function install() {
  const all = (s) => [...document.querySelectorAll(s)];
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
  window.__review = {
    approve: () => all("main button").find((b) => b.textContent.includes("Approve and Continue")),
    footer() { return this.approve().parentElement.parentElement; },
    tag() { this.approve().setAttribute("data-probe", "approve"); },
    lines: () => all('main button[aria-controls*="-item-"]').length,
    marks: () => all("main [data-mark]").map((m) => [m.dataset.mark, m.textContent.trim(),
                                                    !!m.querySelector("svg")]),
    async openAll() {
      all('main button[aria-expanded="false"][aria-controls*="-item-"]').forEach((b) => b.click());
      await frame(); await frame();
    },
    async toEnd() {
      window.scrollTo(0, document.documentElement.scrollHeight);
      await frame(); await frame();
    },
    // Every control on the page, a screen at a time, with the pinned footer
    // out of the way while the lines under it are measured (it is meant to
    // cover them as they scroll past; it is measured on its own at the end).
    async targets() {
      const foot = this.footer();
      const out = new Map();
      foot.style.visibility = "hidden";
      for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight / 2) {
        window.scrollTo(0, y);
        await frame();
        for (const p of window.__phone.tapTargets({ scope: "main" })) out.set(p.control + p.problem, p);
      }
      foot.style.visibility = "";
      await this.toEnd();
      for (const p of window.__phone.tapTargets({ scope: "main" })) out.set(p.control + p.problem, p);
      // A probe that lands on nothing at all has met the very edge of the
      // screen as a page stops on a fraction of a pixel, not a neighbour a
      // thumb could hit instead.
      return [...out.values()].filter((p) => !/^tap area under \d+px — (?:\w+: nothing(?:; |$))+$/.test(p.problem));
    },
  };
}

// Wider than the screen. Chrome lays a page that is too wide out at its full
// width and zooms the screen out to fit it, which the scroll width alone does
// not show: the window is then wider than the phone.
const overflow = (page, t) => page.evaluate((width) => {
  const o = window.__phone.overflow();
  if (o) return [o];
  return innerWidth > width + 0.5 ? [`the page is ${innerWidth}px wide on a ${width}px screen`] : [];
}, t.screen.width);

export const legs = [
  {
    name: "one item: the question, its mark and Approve and Continue at every phone width",
    devices: ["se", "android", "iphone", "max"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openReview(t, { list: pile(1, { per: 4 }), single: true });
      const facts = await page.evaluate(() => ({
        heading: document.querySelector("main h2")?.textContent,
        marks: window.__review.marks(),
        told: document.querySelector("main h2")?.nextElementSibling?.textContent || "",
      }));
      t.expect(facts.heading === "Is this right?", `the question reads "${facts.heading}"`);
      t.expect(JSON.stringify(facts.marks) === JSON.stringify([["matched", "Matched", true]]),
        `the line's mark is ${JSON.stringify(facts.marks)}`);
      t.expect(facts.told.includes("Press Retry"), `no word on the screen about Retry: "${facts.told}"`);
      t.none(await overflow(page, t), "the page scrolls sideways");
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })),
        "controls too small, crowded or covered (top)");
      await t.shot(page, "top");
      await page.evaluate(() => window.__review.toEnd());
      await page.evaluate(() => window.__review.tag());
      const reach = await page.evaluate(() => window.__phone.reachable('[data-probe="approve"]'));
      t.expect(reach.ok, `Approve and Continue: ${reach.why}`);
      t.none(await page.evaluate(() => window.__phone.tapTargets({ scope: "main" })),
        "controls too small, crowded or covered (end)");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text too small");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })), "controls without a name");
      t.none(await t.axe(page, { include: ["main"] }), "axe, one item");
      await t.shot(page, "end");
    },
  },
  {
    name: "a batch of eight: every line marked and finger-sized, the footer above the tab bar and off the last line",
    devices: ["se", "android", "iphone", "max"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openReview(t, {
        list: pile(8), marks: { low: [2], medium: [4], failed: [6] },
      });
      const top = await page.evaluate(() => {
        const r = window.__review;
        r.tag();
        const nav = document.querySelector('nav[data-shell="tabbar"]')?.getBoundingClientRect();
        return {
          navTop: nav && nav.height ? nav.top : innerHeight,
          footBottom: r.footer().getBoundingClientRect().bottom,
          reach: window.__phone.reachable('[data-probe="approve"]'),
          marks: r.marks(),
          bar: getComputedStyle(document.documentElement).getPropertyValue("--actionbar-space").trim(),
          // Each line's name, after its mark: cut short, it is not enough
          // to check the identification by.
          clamped: [...document.querySelectorAll("main .sr-only + span")]
            .filter((el) => el.scrollHeight > el.clientHeight + 1)
            .map((el) => el.textContent.trim()),
        };
      });
      t.expect(top.reach.ok, `Approve and Continue, at the top of the pile: ${top.reach.why}`);
      t.expect(top.footBottom <= top.navTop + 0.5,
        `the footer ends at ${top.footBottom}, under the tab bar that starts at ${top.navTop}`);
      t.expect(parseFloat(top.bar) > 0, `the pinned footer published --actionbar-space "${top.bar}"`);
      const kinds = top.marks.map((m) => m[0]).join(",");
      t.expect(kinds === "matched,matched,unsure,matched,suggested,matched,missing,matched",
        `the lines' marks are ${kinds}`);
      t.expect(top.marks.every((m) => m[2]), "a mark drawn without its shape");
      t.expect(top.clamped.length === 0, `names cut short: ${top.clamped.join(" | ")}`);
      await t.shot(page, "top");

      await page.evaluate(() => window.__review.openAll());
      t.none(await page.evaluate(() => window.__review.targets()),
        "controls too small, crowded or covered (every line opened)");
      const end = await page.evaluate(() => {
        const bodies = [...document.querySelectorAll('main [id*="-item-"]')];
        return {
          lastBottom: bodies[bodies.length - 1].getBoundingClientRect().bottom,
          footTop: window.__review.footer().getBoundingClientRect().top,
          reach: window.__phone.reachable('[data-probe="approve"]'),
        };
      });
      t.expect(end.lastBottom <= end.footTop + 0.5,
        `scrolled to the end, the last line ends at ${end.lastBottom}, under the footer at ${end.footTop}`);
      t.expect(end.reach.ok, `Approve and Continue, at the end: ${end.reach.why}`);
      t.none(await overflow(page, t), "the page scrolls sideways");
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text too small");
      t.none(await page.evaluate(() => window.__phone.unnamed({ scope: "main" })), "controls without a name");
      t.none(await t.axe(page, { include: ["main"] }), "axe, a batch of eight");
      await t.shot(page, "end");
    },
  },
  {
    name: "an unsure item says so in a word and a shape, on its name and its price",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openReview(t, { list: pile(3), marks: { low: [0] } });
      const first = await page.evaluate(() => {
        const line = document.querySelector('main button[aria-controls*="-item-"]');
        const row = line.parentElement;
        const mark = line.querySelector("[data-mark]");
        const box = row.querySelector('input[inputmode="decimal"]');
        const note = document.getElementById(box.getAttribute("aria-describedby"));
        return { mark: mark && [mark.textContent.trim(), !!mark.querySelector("svg")],
                 note: note && [note.textContent.trim(), !!note.querySelector("svg")] };
      });
      t.expect(first.mark?.[0] === "Not sure" && first.mark[1], `the name's mark: ${JSON.stringify(first.mark)}`);
      t.expect(first.note?.[0] === "Not sure" && first.note[1], `the price's note: ${JSON.stringify(first.note)}`);
      t.none(await t.axe(page, { include: ["main"] }), "axe, an unsure line");
      await t.shot(page, "unsure");
    },
  },
  {
    name: "removing a photo or an item offers Undo, which puts it back, and nothing is sent until it runs out",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page, sent } = await openReview(t, { list: pile(3) });
      await page.evaluate(() => window.__review.openAll());
      const thumbs = () => page.evaluate(() =>
        document.querySelectorAll('main [id*="-item-"] img').length);
      const before = await thumbs();
      const undo = page.locator("button", { hasText: /^Undo$/ }).first();

      await page.locator('main button[aria-label="Remove photo 2"]').first().click();
      await page.waitForTimeout(300);
      t.expect(await thumbs() === before - 1, "the photo is still on screen after its bin was tapped");
      t.expect(await undo.isVisible(), "no Undo on screen after removing a photo");
      await t.shot(page, "undo-showing");
      await undo.click();
      await page.waitForTimeout(300);
      t.expect(await thumbs() === before, "Undo did not put the photo back");

      await page.locator('main button[aria-label="Remove item 2"]').click();
      await page.waitForTimeout(300);
      t.expect(await page.evaluate(() => window.__review.lines()) === 2, "the item is still on screen");
      await page.locator("button", { hasText: /^Undo$/ }).first().click();
      await page.waitForTimeout(300);
      t.expect(await page.evaluate(() => window.__review.lines()) === 3, "Undo did not put the item back");
      t.expect(sent.length === 0, `sent while Undo was still on offer: ${JSON.stringify(sent)}`);

      // One left alone goes once its Undo has run out (once is enough: it is
      // the same timer on every screen).
      if (t.device === "iphone" && t.theme === "light") {
        await page.locator('main button[aria-label="Remove photo 2"]').first().click();
        await page.waitForTimeout(UNDO_MS + 1500);
        t.expect(sent.length === 1 && sent[0].photo === P(1),
          `after the Undo ran out the server was sent ${JSON.stringify(sent)}`);
      }
    },
  },
  {
    name: "with the keyboard up, the price being typed and Approve and Continue stay above it",
    devices: ["se", "android", "iphone", "max"],
    async run(t) {
      const { page } = await openReview(t, { list: pile(8) });
      // A phone keyboard with its suggestion strip: about 40% of the screen.
      const inset = Math.round(t.screen.height * 0.4);
      await page.locator('main input[inputmode="decimal"]').nth(3).focus();
      const r = await page.evaluate(async (kb) => {
        const frame = () => new Promise((res) => requestAnimationFrame(() => res()));
        const root = document.documentElement;
        root.setAttribute("data-keyboard", "open");
        root.style.setProperty("--keyboard-inset", `${kb}px`);
        await frame(); await frame();
        const input = document.querySelectorAll('main input[inputmode="decimal"]')[3];
        input.scrollIntoView({ block: "nearest" });
        await frame(); await frame();
        const typing = input.getBoundingClientRect().bottom;
        const footer = getComputedStyle(window.__review.footer()).position;
        await window.__review.toEnd();
        window.__review.tag();
        return {
          typing, footer, limit: innerHeight - kb,
          approve: window.__review.approve().getBoundingClientRect().bottom,
          reach: window.__phone.reachable('[data-probe="approve"]'),
          still: root.getAttribute("data-keyboard"),
        };
      }, inset);
      t.expect(r.still === "open", "the forced keyboard did not stay up for the check");
      t.expect(r.typing <= r.limit + 0.5,
        `the price being typed ends at ${r.typing}, behind a keyboard that starts at ${r.limit}`);
      t.expect(r.footer === "static", `the footer is ${r.footer} while typing, not in the flow`);
      t.expect(r.approve <= r.limit + 0.5,
        `scrolled to the end, Approve and Continue ends at ${r.approve}, behind a keyboard at ${r.limit}`);
      t.expect(r.reach.ok, `Approve and Continue with the keyboard up: ${r.reach.why}`);
      await t.shot(page, "keyboard");
    },
  },
  {
    name: "at 200% text nothing runs off the side, the footer waits at the end, and Approve and Continue is in reach",
    devices: ["se", "iphone"],
    themes: ["light", "dark"],
    async run(t) {
      const { page } = await openReview(t, { list: pile(4), marks: { low: [1] }, textScale: 2 });
      // Not pinned: at this size it would take a third of the screen from the
      // lines it is there to approve.
      const position = await page.evaluate(() => getComputedStyle(window.__review.footer()).position);
      t.expect(position === "static", `the footer is ${position} at 200% text`);
      await t.shot(page, "top");
      await page.evaluate(() => window.__review.openAll());
      t.none(await overflow(page, t), "the page scrolls sideways");
      t.none(await page.evaluate(() => window.__review.targets()),
        "controls too small, crowded or covered");
      await page.evaluate(() => window.__review.tag());
      const reach = await page.evaluate(() => window.__phone.reachable('[data-probe="approve"]'));
      t.expect(reach.ok, `Approve and Continue at the end: ${reach.why}`);
      t.none(await page.evaluate(() => window.__phone.smallText({ scope: "main" })), "text too small");
      await t.shot(page, "end");
    },
  },
  {
    name: "a pile of thirty draws quickly and stays easy to work through",
    devices: ["iphone"],
    async run(t) {
      const { page } = await openReview(t, { list: pile(30, { per: 4 }), marks: { low: [5, 17] } });
      const cost = await page.evaluate(async () => {
        const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
        let at = performance.now();
        await window.__review.openAll();
        const opening = performance.now() - at;
        // One keystroke in a price box re-renders the step; time it to the
        // next frame, which is what a seller typing feels.
        const box = document.querySelectorAll('main input[inputmode="decimal"]')[12];
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        at = performance.now();
        set.call(box, "41");
        box.dispatchEvent(new Event("input", { bubbles: true }));
        await frame();
        const typing = performance.now() - at;
        return { lines: window.__review.lines(), opening, typing };
      });
      console.log(`      thirty lines: opening every line ${Math.round(cost.opening)}ms, `
        + `one keystroke in a price ${Math.round(cost.typing)}ms`);
      t.expect(cost.lines === 30, `${cost.lines} lines drawn, not 30`);
      t.expect(cost.opening < 1500, `opening every line took ${Math.round(cost.opening)}ms`);
      t.expect(cost.typing < 120, `one keystroke in a price took ${Math.round(cost.typing)}ms to show`);
      await page.evaluate(() => window.__review.toEnd());
      await page.evaluate(() => window.__review.tag());
      const reach = await page.evaluate(() => window.__phone.reachable('[data-probe="approve"]'));
      t.expect(reach.ok, `Approve and Continue at the end of thirty: ${reach.why}`);
    },
  },
];
