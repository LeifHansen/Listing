/* Trading cards, as the browser sees them.

   Which listings are single cards, what the server's card record says about
   the certificate, what still stops a card from publishing, and the shape
   the Card Scanner hands the upload. The server is the authority on every
   one of these: services/cards/service.blocking_problems is the rule
   `cardBlockers` mirrors (preflight has the final word at publish), and
   `verified` is only ever READ here. Nothing in the browser can decide a
   grade is verified -- the server restores its own card record over
   anything a client sends (main._restore_server_state). */

// The ungraded card conditions eBay offers, in its words. Mirrors
// experts/cards/conditions.RAW_BUCKETS -- keep the two in step.
export const RAW_CONDITIONS = ["Near Mint or Better", "Excellent", "Very Good", "Poor"];

// The yes/no facts a seller can correct. Mirrors services/cards/build.FLAGS.
export const CARD_FLAGS = [
  ["rookie", "Rookie card"],
  ["autograph", "Autographed"],
  ["memorabilia", "Jersey / patch / relic"],
  ["first_edition", "1st Edition"],
  ["promo", "Promo"],
  ["insert", "Insert"],
];

const LABELS = {
  subject: "Player or character",
  year: "Year",
  manufacturer: "Manufacturer",
  set: "Set",
  subset: "Subset / insert",
  card_number: "Card number",
  serial_number: "Serial number",
  sport: "Sport",
  team: "Team",
  league: "League",
  game: "Game",
  language: "Language",
  rarity: "Rarity",
  parallel: "Parallel / variant",
  grader: "Grading company",
  grade: "Grade",
  grade_label: "Grade wording",
  cert_number: "Certification number",
  identity: "Which card it is",
};

/** The words for one card field, for a label or a conflict row. */
export function fieldLabel(field) {
  const key = String(field || "");
  return LABELS[key] || key.replace(/_/g, " ");
}

/** A single card -- graded or raw -- as opposed to a lot, a sealed box, or
 *  a listing with no card record at all. Mirrors build.single. */
export function isSingleCard(card) {
  return !!card && (card.kind === "graded" || card.kind === "raw");
}

/** The disagreements still waiting on the seller: high severity and
 *  unresolved, the ones that hold the publish. Mirrors
 *  CardRecord.open_conflicts. */
export function openConflicts(card) {
  return (card?.conflicts || []).filter((c) => !c.resolved && c.severity === "high");
}

/* What must be settled before this card is published, in ebayBlockers'
   shape ({key, target, label, why}). Mirrors service.blocking_problems --
   keep the two in step:

     - a certificate record that disagrees with the photos,
     - a raw card's condition nobody has confirmed,
     - a low-confidence identification nobody has confirmed (only while no
       disagreement is open: that one already says what to do). */
export function cardBlockers(card) {
  if (!isSingleCard(card)) return [];
  const out = [];
  const open = openConflicts(card);
  if (open.length) {
    const fields = [...new Set(open.map((c) => fieldLabel(c.field).toLowerCase()))]
      .sort().join(", ");
    out.push({
      key: "card_conflict", target: "card", label: "PSA record",
      why: `The PSA record and your photos disagree (${fields}) — say which is right in Card details.`,
    });
  }
  if (card.kind === "raw" && !card.condition_confirmed) {
    out.push({
      key: "card_condition", target: "card", label: "Card condition",
      why: "Confirm the card's condition — an ungraded card is never given a grade.",
    });
  }
  if (card.confidence === "low" && !card.confirmed && !open.length) {
    out.push({
      key: "card_identity", target: "card", label: "Which card",
      why: "The photos didn't settle which card this is — pick the right match or correct it, then confirm.",
    });
  }
  return out;
}

/** "PSA 9 MINT", "BGS 9.5 Gem Mint (OC)", or "" for a card with no grade. */
export function gradeLine(card) {
  if (!card || card.kind !== "graded") return "";
  const words = [card.grader, card.grade, card.grade_label]
    .map((s) => String(s || "").trim()).filter(Boolean);
  // A label word that only repeats the number ("9" / "9") says nothing.
  const deduped = words.filter((w, i) => words.indexOf(w) === i);
  const quals = (card.qualifiers || []).filter(Boolean);
  return deduped.join(" ") + (quals.length ? ` (${quals.join(", ")})` : "");
}

/* What the panel says about the certificate, as {tone, headline, detail}.

   The one rule that matters: "PSA certification record matched" is the
   headline ONLY when the server says `verified`. A record that was found but
   disagrees with the photos, a grade read off a label, a lookup that could
   not run -- each says what it is, in words that cannot be mistaken for a
   verification. `detail` is the server's own sentence (cert.message), which
   already explains the state; it is shown, never rewritten. */
export function certView(card) {
  if (!isSingleCard(card)) return null;
  const cert = card.cert || {};
  const detail = String(cert.message || "").trim();
  if (card.verified) {
    return {
      tone: "success",
      headline: "PSA certification record matched",
      detail: "The certificate number and the card's details match PSA's record. "
        + "A matching record confirms the number — it doesn't prove the slab itself is genuine.",
    };
  }
  if (card.kind === "raw") {
    return {
      tone: "neutral",
      headline: "Ungraded card",
      detail: "Its condition is yours to confirm — an ungraded card is never listed with a grade.",
    };
  }
  const grader = card.grader || "the grading company";
  switch (cert.status) {
    case "matched":
      return { tone: "warning", headline: "Check the PSA record against your card", detail };
    case "transcribed":
      return { tone: "neutral", headline: `${grader} grade read from the label — not verified`, detail };
    case "not_found":
    case "invalid":
      return { tone: "error", headline: "PSA couldn't confirm this certification number", detail };
    case "unauthorized":
    case "rate_limited":
    case "unavailable":
    case "not_configured":
      return { tone: "warning", headline: "Not checked with PSA — grade read from the label", detail };
    default:
      return {
        tone: "neutral",
        headline: card.grader === "PSA" || !card.grader
          ? "No certification number checked yet" : `${grader} grade read from the label — not verified`,
        detail,
      };
  }
}

// What each kind of price evidence is called. Four different claims, never
// blended (models.CardComps): a sale is not an asking price, and neither is
// a catalogue's or the AI's guess.
const BASIS = {
  sold: "Sold prices for this card",
  active: "Asking prices — not sales",
  catalog: "Catalogue estimate",
  ai: "AI estimate — no matching sales found",
};

export function compsBasisLabel(basis) {
  return BASIS[basis] || "No price evidence yet";
}

/** The comps as the panel shows them: the evidence kind, the figure and
 *  its range, and how many comparable listings stand behind it. */
export function compsView(comps) {
  if (!comps) return null;
  const n = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    basis: comps.basis || "",
    label: compsBasisLabel(comps.basis),
    estimate: n(comps.estimate),
    low: n(comps.low),
    high: n(comps.high),
    count: Number(comps.count) || 0,
    soldCount: Number(comps.sold_count) || 0,
    activeCount: Number(comps.active_count) || 0,
    excluded: Number(comps.excluded) || 0,
    catalogEstimate: n(comps.catalog_estimate),
    catalogSource: comps.catalog_source || "",
    aiEstimate: n(comps.ai_estimate),
    note: comps.note || "",
    searchUrl: safeLink(comps.search_url),
    checkedAt: comps.checked_at || "",
    sample: (comps.sample || []).map((s) => ({ ...s, url: safeLink(s.url) })),
  };
}

/** An https link, or "". Anything the server stored is https already; this
 *  is the second lock on a link a seller is about to click. */
export function safeLink(url) {
  const u = String(url || "").trim();
  return /^https:\/\//i.test(u) ? u : "";
}

// The roles a scanner photo can have. Mirrors service.SCAN_ROLES.
export const SCAN_ROLES = ["front", "back", "label", "detail"];

/* The Card Scanner's cards as an upload: the files in order, and the
   `card_scan` form field that tells the server which photo is which face of
   which card -- so a pile of fronts and backs is paired by the scanner, not
   guessed at. Mirrors the shape service.parse_scan reads:

     {"cards": [{"photos": [photo index, ...], "roles": ["front", ...]}],
      "codes": {"photo index": ["decoded text", ...]}}

   `cards` is [{ shots: [{ role, file, codes? }] }]. A card with no shots is
   dropped; a decoded code is short text the server parses for a
   certificate number and never fetches. */
export function scanUpload(cards) {
  const files = [];
  const scan = { cards: [], codes: {} };
  for (const card of cards || []) {
    const shots = (card?.shots || []).filter((s) => s && s.file).slice(0, 6);
    if (!shots.length) continue;
    const entry = { photos: [], roles: [] };
    for (const shot of shots) {
      const index = files.length;
      files.push(shot.file);
      entry.photos.push(index);
      entry.roles.push(SCAN_ROLES.includes(shot.role) ? shot.role : "detail");
      const codes = (shot.codes || [])
        .map((c) => String(c || "").trim().slice(0, 200)).filter(Boolean);
      if (codes.length) scan.codes[String(index)] = [...new Set(codes)].slice(0, 4);
    }
    scan.cards.push(entry);
  }
  return { files, scan, json: JSON.stringify(scan) };
}
