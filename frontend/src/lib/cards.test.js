/**
 * The browser's half of the trading-card rules.
 *
 * Three promises are kept here. The publish gate names exactly what the
 * server's preflight will refuse a card over (service.blocking_problems).
 * The words "PSA certification record matched" appear only for a card the
 * SERVER verified -- never for a record that disagrees with the photos, a
 * grade read off a label, or a lookup that could not run. And the scanner's
 * account of a pile is the shape service.parse_scan reads.
 */
import { describe, expect, it } from "vitest";

import {
  cardBlockers, certView, compsBasisLabel, compsView, gradeLine, isSingleCard,
  openConflicts, safeLink, scanUpload,
} from "./cards";
import { ebayBlockers } from "@/views/listing/blockers";

const MATCHED = "PSA certification record matched";

const PSA_SLAB = {
  kind: "graded", route: "psa_slab", category: "sports", grader: "PSA", grade: "9",
  grade_label: "MINT", cert_number: "12345678", verified: true, confidence: "high",
  cert: { status: "matched", message: "PSA certification record matched." },
  conflicts: [],
};

const RAW = {
  kind: "raw", route: "raw_tcg", category: "tcg", subject: "Charizard", card_number: "4/102",
  raw_condition: "Excellent", condition_confirmed: false, confidence: "medium",
  cert: { status: "not_checked" }, conflicts: [],
};

describe("which listings are single cards", () => {
  it("is a graded or a raw card, never a lot, a sealed box or nothing", () => {
    expect(isSingleCard(PSA_SLAB)).toBe(true);
    expect(isSingleCard(RAW)).toBe(true);
    expect(isSingleCard({ kind: "lot" })).toBe(false);
    expect(isSingleCard({ kind: "sealed" })).toBe(false);
    expect(isSingleCard(null)).toBe(false);
    expect(isSingleCard(undefined)).toBe(false);
  });
});

describe("what still stops a card from publishing", () => {
  it("is nothing for a verified slab, and nothing for a listing that is not a card", () => {
    expect(cardBlockers(PSA_SLAB)).toEqual([]);
    expect(cardBlockers(null)).toEqual([]);
    expect(cardBlockers({ kind: "lot", condition_confirmed: false })).toEqual([]);
  });

  it("holds a slab whose PSA record disagrees with the photos", () => {
    const card = {
      ...PSA_SLAB, verified: false,
      conflicts: [
        { field: "card_number", photo: "57", record: "58", severity: "high", resolved: false },
        { field: "year", photo: "1986", record: "1987", severity: "low", resolved: false },
        { field: "subject", photo: "Jordan", record: "Pippen", severity: "high", resolved: true },
      ],
    };
    expect(openConflicts(card).map((c) => c.field)).toEqual(["card_number"]);
    const got = cardBlockers(card);
    expect(got.map((b) => b.key)).toEqual(["card_conflict"]);
    expect(got[0].target).toBe("card");
    expect(got[0].why).toContain("card number");
  });

  it("holds an ungraded card until its condition is confirmed", () => {
    expect(cardBlockers(RAW).map((b) => b.key)).toEqual(["card_condition"]);
    expect(cardBlockers({ ...RAW, condition_confirmed: true })).toEqual([]);
  });

  it("holds a low-confidence match until it is confirmed, unless a disagreement already says what to do", () => {
    const low = { ...RAW, condition_confirmed: true, confidence: "low", confirmed: false };
    expect(cardBlockers(low).map((b) => b.key)).toEqual(["card_identity"]);
    expect(cardBlockers({ ...low, confirmed: true })).toEqual([]);
    const disputed = {
      ...PSA_SLAB, verified: false, confidence: "low",
      conflicts: [{ field: "subject", photo: "A", record: "B", severity: "high", resolved: false }],
    };
    expect(cardBlockers(disputed).map((b) => b.key)).toEqual(["card_conflict"]);
  });

  it("joins the eBay publish gate, for a live publish to eBay only", () => {
    const listing = {
      images: ["img_000.jpg"], title: "Charizard 4/102 Base Set Holo", condition: "USED_VERY_GOOD",
      price: 250, quantity: 1, category_id: "183454", package_weight_oz: 3, card: RAW,
    };
    expect(ebayBlockers(listing).map((b) => b.key)).toContain("card_condition");
    expect(ebayBlockers(listing, { mode: "revise" }).map((b) => b.key)).toContain("card_condition");
    // A draft save is not a publish, and an Etsy-only publish never reaches
    // the eBay provider whose preflight this mirrors.
    expect(ebayBlockers(listing, { mode: "draft" }).map((b) => b.key)).not.toContain("card_condition");
    expect(ebayBlockers(listing, { targets: ["etsy"] }).map((b) => b.key))
      .not.toContain("card_condition");
    // Nothing else about an ordinary listing changes.
    expect(ebayBlockers({ ...listing, card: undefined })).toEqual([]);
  });
});

describe("what the panel says about the certificate", () => {
  it("says the record matched for a verified card, and that a match is not proof of the slab", () => {
    const v = certView(PSA_SLAB);
    expect(v.tone).toBe("success");
    expect(v.headline).toBe(MATCHED);
    expect(v.detail).toMatch(/doesn't prove the slab itself is genuine/);
  });

  it("never says it for any card the server did not verify", () => {
    const statuses = ["matched", "not_found", "invalid", "unauthorized", "rate_limited",
      "unavailable", "not_configured", "transcribed", "not_checked", "anything"];
    for (const status of statuses) {
      for (const grader of ["PSA", "BGS", "CGC", "SGC", ""]) {
        const v = certView({ ...PSA_SLAB, grader, verified: false, cert: { status, message: "" } });
        expect(v.headline, `${grader} ${status}`).not.toContain(MATCHED);
        expect(v.tone, `${grader} ${status}`).not.toBe("success");
      }
    }
  });

  it("names a label-read grade as unverified, and a bad number as one PSA couldn't confirm", () => {
    const bgs = certView({ ...PSA_SLAB, grader: "BGS", grade: "9.5", verified: false,
      cert: { status: "transcribed", message: "Read from the label." } });
    expect(bgs.headline).toBe("BGS grade read from the label — not verified");
    expect(bgs.detail).toBe("Read from the label.");
    expect(certView({ ...PSA_SLAB, verified: false, cert: { status: "not_found" } }).tone)
      .toBe("error");
    expect(certView({ ...PSA_SLAB, verified: false, cert: { status: "unavailable" } }).headline)
      .toMatch(/Not checked with PSA/);
  });

  it("calls an ungraded card ungraded, and has nothing to say about a non-card", () => {
    expect(certView(RAW).headline).toBe("Ungraded card");
    expect(certView({ kind: "lot" })).toBeNull();
  });

  it("writes the grade the way the label does, and none for a raw card", () => {
    expect(gradeLine(PSA_SLAB)).toBe("PSA 9 MINT");
    expect(gradeLine({ kind: "graded", grader: "BGS", grade: "9.5", grade_label: "Gem Mint",
      qualifiers: ["OC"] })).toBe("BGS 9.5 Gem Mint (OC)");
    expect(gradeLine({ ...RAW, grade: "10", grader: "PSA" })).toBe("");
  });
});

describe("the card's market", () => {
  it("labels every kind of evidence for what it is", () => {
    expect(compsBasisLabel("sold")).toMatch(/Sold/);
    expect(compsBasisLabel("active")).toMatch(/not sales/);
    expect(compsBasisLabel("catalog")).toMatch(/Catalogue/);
    expect(compsBasisLabel("ai")).toMatch(/AI estimate/);
    expect(compsBasisLabel("")).toMatch(/No price evidence/);
  });

  it("keeps only https links to click", () => {
    expect(safeLink("https://www.ebay.com/itm/1")).toBe("https://www.ebay.com/itm/1");
    expect(safeLink("http://www.ebay.com/itm/1")).toBe("");
    expect(safeLink("javascript:alert(1)")).toBe("");
    const v = compsView({
      basis: "sold", estimate: 1150, low: 1000, high: 1300, count: 5, excluded: 3,
      search_url: "javascript:alert(1)",
      sample: [{ title: "A", price: 1100, url: "data:text/html,x", kind: "sold" }],
    });
    expect(v.searchUrl).toBe("");
    expect(v.sample[0].url).toBe("");
    expect([v.estimate, v.low, v.high, v.count, v.excluded]).toEqual([1150, 1000, 1300, 5, 3]);
    expect(compsView(null)).toBeNull();
  });
});

describe("the scanner's account of a pile", () => {
  const photo = (name) => new File([new Uint8Array([1])], name, { type: "image/jpeg" });

  it("numbers the photos in upload order and says which face of which card each is", () => {
    const a = photo("a.jpg");
    const b = photo("b.jpg");
    const c = photo("c.jpg");
    const d = photo("d.jpg");
    const { files, scan, json } = scanUpload([
      { shots: [{ role: "front", file: a }, { role: "back", file: b },
        { role: "label", file: c, codes: ["https://www.psacard.com/cert/12345678", "", "x".repeat(300)] }] },
      { shots: [] },
      { shots: [{ role: "front", file: d }, { role: "nonsense", file: d }, { role: "back" }] },
    ]);
    expect(files).toEqual([a, b, c, d, d]);
    expect(scan.cards).toEqual([
      { photos: [0, 1, 2], roles: ["front", "back", "label"] },
      { photos: [3, 4], roles: ["front", "detail"] },
    ]);
    // Codes are text, trimmed and capped -- the server parses them and never
    // fetches a link in one.
    expect(scan.codes).toEqual({ 2: ["https://www.psacard.com/cert/12345678", "x".repeat(200)] });
    expect(JSON.parse(json)).toEqual(scan);
  });

  it("looks at six photos of one card at most, as the server does", () => {
    const shots = Array.from({ length: 9 }, (_, i) => ({ role: "detail", file: photo(`${i}.jpg`) }));
    const { files, scan } = scanUpload([{ shots }]);
    expect(files).toHaveLength(6);
    expect(scan.cards[0].photos).toEqual([0, 1, 2, 3, 4, 5]);
  });
});
