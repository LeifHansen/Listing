/**
 * The card panel, inside the real editor.
 *
 * It is mounted with useListingForm, the way NewListing mounts it, so what
 * is asserted is what a seller would see and send: the words on the
 * certificate (green "PSA certification record matched" for a verified card
 * and for nothing else), each correction leaving as a FACT for
 * /api/cards/facts with the editor's current listing, the rewritten listing
 * the server answers with landing in the form, and the price moving only
 * when the seller presses the button that moves it.
 */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppProvider, useApp } from "@/store";
import { ToastProvider } from "@/components/ui/Toaster";
import { useListingForm } from "./useListingForm";
import { CardPanel } from "./CardPanel";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const MATCHED = "PSA certification record matched";

function ok(body) {
  return Promise.resolve({
    ok: true, status: 200,
    headers: { get: () => "application/json" },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const JORDAN = {
  kind: "graded", route: "psa_slab", category: "sports", subject: "Michael Jordan",
  year: "1986", manufacturer: "Fleer", set: "Fleer", card_number: "57", rookie: true,
  grader: "PSA", grade: "9", grade_label: "MINT", cert_number: "12345678",
  verified: true, confidence: "high", confirmed: false,
  cert: { status: "matched", message: "PSA certification record matched.",
    population: 1234, population_higher: 56, record: {} },
  conflicts: [], candidates: [], photo_issues: [], qualifiers: [],
  sources: [{ kind: "psa", label: "PSA certification record", url: "https://www.psacard.com/cert/12345678" }],
  comps: {
    basis: "sold", estimate: 1150, low: 1000, high: 1300, count: 5, sold_count: 5,
    active_count: 2, excluded: 3, checked_at: "2026-12-01T10:00:00Z", note: "",
    search_url: "https://www.ebay.com/sch/i.html?_nkw=1986+Fleer+Jordan+57+PSA+9",
    sample: [{ title: "1986 Fleer Michael Jordan #57 PSA 9", price: 1150, date: "2026-11-20",
      url: "https://www.ebay.com/itm/1", kind: "sold" }],
  },
  updated_at: "2026-12-01T10:00:00Z",
};

const LISTING = {
  images: ["img_000.jpg", "img_001.jpg"],
  title: "1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT",
  category_id: "261328", price: 999.5, quantity: 1, package_weight_oz: 4,
  condition: "LIKE_NEW", card: JORDAN,
};

let root;
let host;
let sent;
let answer;

function Editor({ onValue }) {
  const app = useApp();
  const form = useListingForm();
  useEffect(() => { onValue({ app, form }); });
  return <CardPanel w={form} />;
}

async function mount(listing) {
  sent = [];
  vi.stubGlobal("fetch", vi.fn((url, opts = {}) => {
    const u = String(url);
    if (u.includes("/api/cards/")) {
      sent.push({ url: u, body: JSON.parse(opts.body || "{}") });
      return ok(answer(u, JSON.parse(opts.body || "{}")));
    }
    if (u.includes("/api/item-conditions")) return ok({ conditions: [], checked: true });
    return ok({});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  let value = null;
  await act(async () => {
    root.render(
      <ToastProvider><AppProvider>
        <Editor onValue={(v) => { value = v; }} />
      </AppProvider></ToastProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { value.app.setSession({ sessionId: "s1", listing, status: "draft" }); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return () => value.form;
}

const panel = () => host.querySelector('[data-section="card"]');
const button = (label) => [...host.querySelectorAll("button")]
  .find((b) => b.textContent.includes(label) || b.getAttribute("aria-label") === label);

async function press(label) {
  const b = button(label);
  expect(b, `no button "${label}"`).toBeTruthy();
  await act(async () => { b.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

async function type(el, text) {
  const proto = el.tagName === "SELECT" ? window.HTMLSelectElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  await act(async () => {
    setter.call(el, text);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

beforeEach(() => {
  localStorage.clear();
  answer = () => ({});
});

afterEach(() => {
  if (root) act(() => root.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

describe("the card panel", () => {
  it("is not there for a listing that is not a single card", async () => {
    await mount({ ...LISTING, title: "Levi's 501 jeans", card: undefined });
    expect(panel()).toBeNull();
    await act(async () => { root.unmount(); });
    root = null;
    await mount({ ...LISTING, card: { ...JORDAN, kind: "lot" } });
    expect(panel()).toBeNull();
  });

  it("says the PSA record matched for a verified slab, with its population and source", async () => {
    await mount(LISTING);
    const text = panel().textContent;
    expect(text).toContain(MATCHED);
    expect(text).toContain("1986 Fleer · Michael Jordan · #57 · PSA 9 MINT");
    expect(text).toContain("Certification number 12345678");
    expect(text).toContain("PSA population at this grade: 1,234 · 56 graded higher");
    expect(text).toMatch(/doesn't prove the slab itself is genuine/);
    const source = [...panel().querySelectorAll("a")].find((a) => a.textContent.includes("PSA certification record"));
    expect(source.getAttribute("href")).toBe("https://www.psacard.com/cert/12345678");
    expect(source.getAttribute("rel")).toContain("noopener");
  });

  it("never says it for a grade read off another grader's label", async () => {
    await mount({ ...LISTING, card: { ...JORDAN, grader: "BGS", grade: "9.5", verified: false,
      cert: { status: "transcribed", message: "Read from the label; no BGS verification is connected." } } });
    const text = panel().textContent;
    expect(text).not.toContain(MATCHED);
    expect(text).toContain("BGS grade read from the label — not verified");
    expect(button("Save number")).toBeTruthy();
  });

  it("puts a disagreement to the seller, and adopts the listing the server rewrites from the answer", async () => {
    const disputed = {
      ...JORDAN, verified: false, subject: "Scottie Pippen",
      cert: { status: "matched", message: "PSA certification record found, but it does not match the card in the photos (subject)." },
      conflicts: [{ field: "subject", photo: "Scottie Pippen", record: "Michael Jordan",
        severity: "high", resolved: false }],
    };
    answer = (url, body) => ({
      listing: { ...body.listing, title: "1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT",
        card: { ...JORDAN, confirmed: false } },
      card: JORDAN,
    });
    const get = await mount({ ...LISTING, title: "1986 Fleer Scottie Pippen #57 PSA 9", card: disputed });
    expect(panel().textContent).not.toContain(MATCHED);
    expect(panel().textContent).toContain("Your photos");
    expect(panel().textContent).toContain("Scottie Pippen");
    // It holds the publish, on the section the publish bar jumps to.
    expect(get().blockers.map((b) => b.key)).toContain("card_conflict");
    expect(panel().textContent).toContain("Blocks publish");

    await press("The PSA record is right");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain("/api/cards/facts");
    expect(sent[0].body.session_id).toBe("s1");
    expect(sent[0].body.facts).toEqual({ resolutions: { subject: "record" } });
    // The editor's current copy goes with it -- the server rewrites THAT.
    expect(sent[0].body.listing.title).toBe("1986 Fleer Scottie Pippen #57 PSA 9");
    expect(get().form.title).toBe("1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT");
    expect(panel().textContent).toContain(MATCHED);
    expect(get().blockers.map((b) => b.key)).not.toContain("card_conflict");
  });

  it("asks for an ungraded card's condition, sends the seller's answer, and never offers a grade", async () => {
    const raw = {
      kind: "raw", route: "raw_tcg", category: "tcg", subject: "Charizard", set: "Base Set",
      card_number: "4/102", raw_condition: "Excellent", condition_confirmed: false,
      confidence: "medium", cert: { status: "not_checked" }, conflicts: [], candidates: [],
      photo_issues: ["back_missing"], updated_at: "1",
    };
    answer = (url, body) => ({ listing: { ...body.listing,
      card: { ...raw, raw_condition: "Near Mint or Better", condition_confirmed: true } } });
    const get = await mount({ ...LISTING, title: "Charizard 4/102 Base Set Holo", card: raw });
    const text = panel().textContent;
    expect(text).toContain("Ungraded card");
    expect(text).toContain("Add a photo of the back");
    expect(text).not.toMatch(/PSA \d/);
    expect(get().blockers.map((b) => b.key)).toContain("card_condition");

    await type(panel().querySelector("select"), "Near Mint or Better");
    await press("Confirm condition");
    expect(sent[0].body.facts).toEqual({ raw_condition: "Near Mint or Better", condition_confirmed: true });
    expect(get().blockers.map((b) => b.key)).not.toContain("card_condition");
    expect(button("Condition confirmed")).toBeTruthy();
  });

  it("looks a slab up by the certification number the seller types off the label", async () => {
    const raw = {
      kind: "raw", route: "raw_sports", category: "sports", subject: "Michael Jordan",
      raw_condition: "", condition_confirmed: false, confidence: "medium",
      cert: { status: "not_checked" }, conflicts: [], candidates: [], updated_at: "1",
    };
    answer = (url, body) => ({ listing: { ...body.listing, card: JORDAN } });
    await mount({ ...LISTING, card: raw });
    await press("Is this card in a PSA slab?");
    await type(panel().querySelector('input[inputmode="numeric"]'), " 12345678 ");
    await act(async () => {
      panel().querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(sent[0].body.facts).toEqual({
      cert_number: "12345678", fields: { kind: "graded", grader: "PSA" } });
    expect(panel().textContent).toContain(MATCHED);
  });

  it("shows what the price evidence is, and moves the price only when asked", async () => {
    const get = await mount(LISTING);
    const text = panel().textContent;
    expect(text).toContain("Sold prices for this card");
    expect(text).toContain("$1,150.00 median · $1,000.00–$1,300.00 · 5 sold");
    expect(text).not.toContain("solds");
    expect(text).toContain("3 listings left out");
    expect(text).toContain("PSA's record carries no sale prices");
    // The seller's own price is untouched by anything the panel shows.
    expect(Number(get().form.price)).toBe(999.5);
    await press("as the price");
    expect(get().form.price).toBe("1149.99");
  });

  it("picks a candidate printing as a fact, and shows its picture as a comparison only", async () => {
    const unsure = {
      ...JORDAN, kind: "raw", verified: false, confidence: "low", grader: "", grade: "",
      cert_number: "", cert: { status: "not_checked" }, condition_confirmed: true,
      candidates: [
        { title: "2018 Panini Prizm Luka Doncic #280", parallel: "Base",
          distinguishing: "No colour border", reference_image: "https://images.example/280.png",
          source: "catalogue" },
        { title: "2018 Panini Prizm Luka Doncic #280 Silver", parallel: "Silver",
          distinguishing: "Silver shimmer across the card", reference_image: "http://insecure/280.png" },
      ],
    };
    answer = (url, body) => ({ listing: { ...body.listing, card: { ...unsure, confirmed: true } } });
    const get = await mount({ ...LISTING, card: unsure });
    expect(get().blockers.map((b) => b.key)).toContain("card_identity");
    const imgs = [...panel().querySelectorAll("img")];
    // Only the https picture is shown, and it says what it is for.
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["https://images.example/280.png"]);
    expect(imgs[0].getAttribute("alt")).toMatch(/for comparison only/);
    expect(panel().textContent).toContain("your listing shows your own photos");
    await press("This is my card: 2018 Panini Prizm Luka Doncic #280 Silver");
    expect(sent[0].body.facts).toEqual({ candidate: 1 });
    expect(get().blockers.map((b) => b.key)).not.toContain("card_identity");
  });

  it("sends only the corrections the seller made", async () => {
    answer = (url, body) => ({ listing: body.listing });
    await mount(LISTING);
    await press("Correct the details");
    const inputs = [...panel().querySelectorAll('form[aria-label="Card details"] input:not([type])')];
    const number = inputs.find((i) => i.closest("label")?.textContent.startsWith("Card number"));
    await type(number, "057");
    const autograph = [...panel().querySelectorAll('input[type="checkbox"]')]
      .find((c) => c.closest("label")?.textContent.includes("Autographed"));
    await act(async () => { autograph.click(); });
    await press("Save corrections");
    expect(sent[0].body.facts).toEqual({ fields: { card_number: "057" }, flags: { autograph: true } });
  });
});
