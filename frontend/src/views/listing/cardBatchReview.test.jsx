/**
 * The batch screen's card review.
 *
 * A batch of cards ends in one list: what each card is, whether its PSA
 * record matched, what still needs the seller. From it the seller confirms
 * the ticked cards in one go, lists true copies as one listing with a
 * quantity -- only when they say so, after a confirm -- and is told when the
 * same slab was drafted twice. A batch with no cards gets none of it, and
 * asks the server nothing.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ToastProvider } from "@/components/ui/Toaster";
import { CardBatchReview } from "./CardBatchReview";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function ok(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const raw = { kind: "raw" };
const slab = { kind: "graded" };
const DRAFTS = [
  { id: "a", listing: { title: "Jordan PSA 9", card: slab } },
  { id: "b", listing: { title: "Jordan PSA 9 (again)", card: slab } },
  { id: "c", listing: { title: "Charizard 4/102", card: raw } },
  { id: "d", listing: { title: "Charizard 4/102", card: raw } },
  { id: "e", listing: { title: "Levi's 501 jeans" } },
  { id: "f", listing: { title: "Pokemon booster box", card: { kind: "sealed" } } },
];

const REVIEW = {
  cards: [
    { session_id: "a", title: "1986 Fleer Michael Jordan #57 PSA 9 MINT", kind: "graded",
      grader: "PSA", grade: "9", verified: true, confirmed: false, problems: [] },
    { session_id: "b", title: "1986 Fleer Michael Jordan #57 PSA 9 MINT", kind: "graded",
      grader: "PSA", grade: "9", verified: false, confirmed: false,
      problems: ["The PSA record and your photos disagree"] },
    { session_id: "c", title: "Charizard 4/102 Base Set Holo", kind: "raw", verified: false,
      confirmed: false, problems: ["Confirm the card's condition"] },
    { session_id: "d", title: "Charizard 4/102 Base Set Holo", kind: "raw", verified: false,
      confirmed: false, problems: ["Confirm the card's condition"] },
  ],
  copies: [["c", "d"]],
  shot_twice: [["a", "b"]],
  skipped: [],
};

let root;
let host;
let sent;
let onOpen;
let onChanged;

async function mount(drafts = DRAFTS) {
  sent = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const u = String(url);
    const body = JSON.parse(opts.body || "{}");
    sent.push({ url: u, body });
    if (u.includes("/api/cards/review")) return ok(REVIEW);
    if (u.includes("/api/cards/confirm")) {
      return ok({ confirmed: body.session_ids, skipped: [] });
    }
    if (u.includes("/api/cards/combine")) {
      return ok({ kept: "c", quantity: 2, removed: ["d"], listing: {} });
    }
    return ok({});
  }));
  onOpen = vi.fn();
  onChanged = vi.fn();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(
      <ToastProvider>
        <CardBatchReview drafts={drafts} onOpen={onOpen} onChanged={onChanged} />
      </ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

const button = (label) => [...document.body.querySelectorAll("button")]
  .find((b) => b.textContent.trim().includes(label) || b.getAttribute("aria-label") === label);

async function press(label) {
  const b = button(label);
  expect(b, `no button "${label}"`).toBeTruthy();
  await act(async () => { b.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => { localStorage.clear(); });

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the batch's card review", () => {
  it("is not there for a batch without single cards, and asks the server nothing", async () => {
    await mount([DRAFTS[4], DRAFTS[5]]);
    expect(host.textContent).toBe("");
    expect(sent).toHaveLength(0);
  });

  it("asks about the single cards only, and lists what each still needs", async () => {
    await mount();
    expect(sent[0].url).toContain("/api/cards/review");
    expect(sent[0].body.session_ids).toEqual(["a", "b", "c", "d"]);
    const text = host.textContent;
    expect(text).toContain("4 cards in this batch");
    expect(text).toContain("1 matched to a PSA record · 3 need a look");
    expect(text).toContain("PSA certification record matched");
    expect(text).toContain("PSA 9 — read from the label, not verified");
    expect(text).toContain("Confirm the card's condition");
  });

  it("points out the same slab drafted twice, and leaves the deleting to the seller", async () => {
    await mount();
    expect(host.textContent).toContain("The same card, drafted 2 times");
    const opens = [...host.querySelectorAll("button")].filter((b) => b.textContent.startsWith("Open “"));
    expect(opens).toHaveLength(2);
    await act(async () => { opens[1].click(); });
    expect(onOpen).toHaveBeenCalledWith("b");
    expect(sent.filter((s) => !s.url.includes("/api/cards/review"))).toHaveLength(0);
  });

  it("confirms the ticked cards, and never one whose PSA record is in dispute", async () => {
    await mount();
    const box = (sid) => host.querySelector(`input[aria-label="Confirm ${REVIEW.cards.find((c) => c.session_id === sid).title}"]`);
    // The disputed slab cannot be ticked at all.
    expect(host.querySelectorAll('input[type="checkbox"]')[1].disabled).toBe(true);
    expect(button("Confirm").disabled).toBe(true);
    await act(async () => { box("a").click(); });
    await press("Confirm 1 ticked");
    const confirm = sent.find((s) => s.url.includes("/api/cards/confirm"));
    expect(confirm.body).toEqual({ session_ids: ["a"] });
    expect(onChanged).toHaveBeenCalled();
    // Tick all ticks only what can be confirmed.
    await press("Tick all");
    await press("Confirm 3 ticked");
    const second = sent.filter((s) => s.url.includes("/api/cards/confirm"))[1];
    expect(second.body.session_ids).toEqual(["a", "c", "d"]);
  });

  it("lists copies as one only after the seller says so", async () => {
    await mount();
    expect(host.textContent).toContain("2 copies of “Charizard 4/102 Base Set Holo” in the same condition");
    await press("List as one, quantity 2");
    // Asked first; "Cancel" sends nothing.
    expect(document.body.textContent).toContain("List 2 copies as one listing?");
    await press("Cancel");
    expect(sent.some((s) => s.url.includes("/api/cards/combine"))).toBe(false);
    await press("List as one, quantity 2");
    await press("Combine");
    const combine = sent.find((s) => s.url.includes("/api/cards/combine"));
    expect(combine.body).toEqual({ session_ids: ["c", "d"] });
    expect(onChanged).toHaveBeenCalled();
  });
});
