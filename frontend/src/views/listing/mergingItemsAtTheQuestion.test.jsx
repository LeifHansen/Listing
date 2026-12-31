/**
 * Merging items at the guidance step.
 *
 * The grouping's usual mistake is one thing shot from enough angles to look
 * like two or three. The seller sees that on the sorted pile, before anything
 * is drafted, so they tick the lines that are the same thing and merge them
 * into one. The tick is on the line itself, and Merge is always on screen:
 * greyed out until two are ticked, lit from then on. What makes that safe: the merge waits for the server's answer
 * (only it can say what the merged item is), what was typed under each card
 * goes with it into the one they became, and a merge queued behind a removal
 * names the items' new slots, not the ones they were ticked in.
 */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AiNotesStep, joinItemNotes } from "./AiNotesStep";
import { openRows, tellTheAi } from "@/test/openRows";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const P = (n) => `/media/s1/optimized/img_00${n}.jpg`;
const pileIndex = (url) => Number(url.match(/img_(\d+)/)[1]);

/** What the server hands back: rows with a slot (`gi`) and an identity. */
function rowsOf(list) {
  return list.map((it, gi) => ({ ...it, gi, photo_count: it.photos.length }));
}

const START = [
  { key: 0, name: "cloisonne bell #1", photos: [P(0), P(1)] },
  { key: 1, name: "cloisonne bell #2", photos: [P(2), P(3)] },
  { key: 2, name: "a doll head cup", photos: [P(4), P(5)] },
];

let root;
let host;

/** The step, in a parent that holds the notes the way BulkMode does, over a
 *  fake server that merges and renumbers exactly as the real one does. */
async function mount({ refuse = false, hold, withMerge = true, open = true } = {}) {
  let server = START.map((it) => ({ ...it }));
  const sent = [];
  const submitted = [];
  const onMergeItems = vi.fn(async (items) => {
    sent.push({ merge: items });
    if (hold) await hold;
    if (refuse) throw new Error("409");
    if (items.some(({ gi, photo }) => !server[gi]?.photos.includes(photo))) {
      throw new Error("stale slot");
    }
    const slots = [...new Set(items.map((it) => it.gi))].sort((a, b) => a - b);
    const into = slots[0];
    const photos = [...new Set(slots.flatMap((gi) => server[gi].photos))]
      .sort((a, b) => pileIndex(a) - pileIndex(b));
    server = server
      .map((it, gi) => (gi === into
        ? { ...it, name: it.name.replace(/\s*#\d+$/, ""), photos } : it))
      .filter((_, gi) => gi === into || !slots.includes(gi));
    return { ok: true, pending_items: rowsOf(server), merged: into };
  });
  const onDeleteItem = vi.fn(async (gi, photo) => {
    sent.push({ remove: gi, photo });
    if (!server[gi]?.photos.includes(photo)) throw new Error("stale slot");
    server = server.filter((_, i) => i !== gi);
    return { ok: true, pending_items: rowsOf(server) };
  });
  function Parent() {
    const [notes, setNotes] = useState({});
    return (
      <AiNotesStep
        items={rowsOf(START)}
        values={notes}
        onChange={(k, t) => setNotes((cur) => ({ ...cur, [k]: t }))}
        onSubmit={(out) => submitted.push(out)}
        onDeletePhoto={vi.fn()}
        onDeleteItem={onDeleteItem}
        onMergeItems={withMerge ? onMergeItems : undefined}
      />
    );
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<Parent />); });
  // Every row starts folded, with its tick on it; what is inside them (the
  // photos, Remove item, what the AI was told) needs them open.
  if (open) await openRows(host);
  return { sent, submitted, onMergeItems };
}

const ticks = () => [...host.querySelectorAll("input[type=checkbox]")];
const buttons = () => [...host.querySelectorAll("button")];
const button = (text) => buttons().find((b) => b.textContent.includes(text));
// Each line's name, as the seller reads it down the column (a single item
// left is one line too, just not one that folds).
const names = () => [...host.querySelectorAll(".sr-only + span")]
  .map((title) => title.textContent);
// The photos inside the opened rows (not the one thumb on each row itself).
const thumbs = () => [...host.querySelectorAll('[id*="-item-"] img')].length;
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function click(el) {
  await act(async () => { el.click(); });
  await settle();
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("merging items at the guidance step", () => {
  it("lights a greyed-out Merge once two lines are ticked", async () => {
    await mount({ open: false });
    // There from the start, with nothing opened and nothing ticked.
    expect(ticks()).toHaveLength(3);
    expect(button("Merge").disabled).toBe(true);

    await click(ticks()[0]);
    expect(button("Merge").disabled).toBe(true);

    await click(ticks()[1]);
    expect(button("Merge (2)").disabled).toBe(false);
    await click(ticks()[2]);
    expect(button("Merge (3)").disabled).toBe(false);

    // And out again, back below two.
    await click(ticks()[1]);
    await click(ticks()[2]);
    expect(button("Merge").disabled).toBe(true);
  });

  it("ticks a line without opening it", async () => {
    await mount({ open: false });
    await click(ticks()[0]);

    expect(ticks()[0].checked).toBe(true);
    expect(host.querySelectorAll('button[aria-expanded="true"]')).toHaveLength(0);
    // One way to say it: the tick on the line, and no second one inside.
    await openRows(host);
    expect(ticks()).toHaveLength(3);
    expect(host.textContent).not.toContain("Same item");
  });

  it("folds the ticked cards into one when the server says so", async () => {
    const { sent } = await mount();
    await click(ticks()[0]);
    await click(ticks()[1]);

    await click(button("Merge (2)"));

    // Each item sent with one of its own photos, so the server can tell the
    // slots still hold the items that were ticked.
    expect(sent).toEqual([{ merge: [{ gi: 0, photo: P(0) },
                                    { gi: 1, photo: P(2) }] }]);
    expect(names()).toEqual(["cloisonne bell",
                             "a doll head cup"]);
    expect(thumbs()).toBe(6);
    expect(host.textContent).toContain("Sorted into 2 items");
    expect(button("Approve and Continue")).toBeTruthy();
    // Done with: nothing is left ticked.
    expect(ticks().every((t) => !t.checked)).toBe(true);
  });

  it("leaves the cards alone, and holds the write, until the answer lands",
    async () => {
      let release;
      const hold = new Promise((r) => { release = r; });
      const { submitted } = await mount({ hold });
      await click(ticks()[0]);
      await click(ticks()[1]);

      await click(button("Merge (2)"));

      expect(names()).toHaveLength(3);
      const write = button("Approve and Continue");
      expect(write.disabled).toBe(true);
      await click(write);
      expect(submitted).toEqual([]);

      await act(async () => { release(); await hold; });
      await settle();
      expect(names()).toHaveLength(2);
    });

  it("carries what was typed under each card into the one they became",
    async () => {
      const { submitted } = await mount();
      await tellTheAi(0, "Cloisonne, Japanese");
      await tellTheAi(1, "small chip on the rim");
      await tellTheAi(2, "Avon, 1970s");
      await click(ticks()[0]);
      await click(ticks()[1]);

      await click(button("Merge (2)"));

      const told = [...host.querySelectorAll("p")].map((p) => p.textContent)
        .filter((t) => t.startsWith("You told the AI: "));
      expect(told).toEqual([
        "You told the AI: Cloisonne, Japanese. small chip on the rim",
        // The one that wasn't merged keeps its own.
        "You told the AI: Avon, 1970s",
      ]);

      await click(button("Approve and Continue"));
      expect(submitted).toEqual([{
        0: "Cloisonne, Japanese. small chip on the rim",
        1: "Avon, 1970s",
      }]);
    });

  it("leaves everything as it was, still ticked, when the server won't",
    async () => {
      await mount({ refuse: true });
      await click(ticks()[0]);
      await click(ticks()[2]);

      await click(button("Merge (2)"));

      expect(names()).toHaveLength(3);
      expect(ticks().map((t) => t.checked)).toEqual([true, false, true]);
      expect(button("Merge (2)").disabled).toBe(false);
    });

  it("aims a merge queued behind a removal at the items' new slots",
    async () => {
      const { sent } = await mount();
      // Tick the second bell and the cup, then remove the first bell — which
      // moves both of them up a slot before the merge goes out.
      await click(ticks()[1]);
      await click(ticks()[2]);
      const remove = buttons().find((b) =>
        (b.getAttribute("aria-label") || "") === "Remove item 1");
      await act(async () => { remove.click(); });

      await click(button("Merge (2)"));

      expect(sent).toEqual([
        { remove: 0, photo: P(0) },
        { merge: [{ gi: 0, photo: P(2) }, { gi: 1, photo: P(4) }] },
      ]);
      expect(names()).toEqual(["cloisonne bell"]);
    });

  it("is not offered once one item is left, or where merging isn't wired",
    async () => {
      await mount();
      ticks().forEach((t) => { act(() => { t.click(); }); });
      await settle();
      await click(button("Merge (3)"));
      expect(names()).toEqual(["cloisonne bell"]);
      expect(ticks()).toHaveLength(0);
      expect(button("Merge")).toBeUndefined();

      act(() => root.unmount());
      host.remove();
      await mount({ withMerge: false });
      expect(ticks()).toHaveLength(0);
      expect(button("Merge")).toBeUndefined();
    });
});

describe("joinItemNotes", () => {
  it("joins lines as sentences, once each", () => {
    expect(joinItemNotes(["Lacoste", "size L"])).toBe("Lacoste. size L");
    expect(joinItemNotes(["Lacoste.", "size L"])).toBe("Lacoste. size L");
    expect(joinItemNotes(["", "  ", "size L"])).toBe("size L");
    expect(joinItemNotes(["Size L", "size l"])).toBe("Size L");
    expect(joinItemNotes([])).toBe("");
  });

  it("stays inside the box's limit", () => {
    const long = "x".repeat(500);
    expect(joinItemNotes([long, "y".repeat(500)]).length).toBe(600);
  });
});
