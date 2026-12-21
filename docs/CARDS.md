# Trading cards

A seller photographs a trading card — a PSA slab, another grader's slab, a raw
sports card, a Pokémon or Magic card — and gets a draft that knows **which
card it is**: the exact printing, the certificate and grade where there is
one, eBay's graded or ungraded condition with its descriptors, a title in the
shape collectors search, and a price taken from sales of that card. The
seller then checks it in the editor's **Card details** section, corrects or
confirms it, and publishes it like any other listing.

There is no card mode to choose. The card pass runs inside the identify
pipeline the app already has (single drafts, bulk batches and Shop Mode), and
does nothing at all for an item that is not a card. The **Card Scanner** is
an optional shortcut that photographs cards front-and-back in order. A card
dropped in with ordinary photos is recognised just the same.

- [How a card is routed](#how-a-card-is-routed)
- [Where it runs in the pipeline](#where-it-runs-in-the-pipeline)
- [PSA certificate lookups](#psa-certificate-lookups)
- [Other graders](#other-graders)
- [Raw cards: recognition, catalogues and Ximilar](#raw-cards-recognition-catalogues-and-ximilar)
- [Photos](#photos)
- [The card record: confidence, sources and the seller's corrections](#the-card-record-confidence-sources-and-the-sellers-corrections)
- [Titles, item specifics and eBay's graded/ungraded condition](#titles-item-specifics-and-ebays-gradedungraded-condition)
- [Prices](#prices)
- [The seller's side: Card details, the Card Scanner, bulk review](#the-sellers-side)
- [API](#api)
- [Configuration](#configuration)
- [Security](#security)
- [Tests and the PSA smoke check](#tests-and-the-psa-smoke-check)
- [Provider limits and what is not verified](#provider-limits-and-what-is-not-verified)
- [Licensing questions still open](#licensing-questions-still-open)

---

## How a card is routed

The card expert (`backend/services/experts/cards/`, pure standard library like
the denim and art experts) answers two questions about every identified item:
is this a trading card at all, and if so which road does it take.
`match.route()` picks the road from the first identify pass's observations,
its identifiers and, where the card read has run, the read itself:

| | Road | `route` | What happens |
|---|---|---|---|
| A | PSA-graded slab | `psa_slab` | The certificate number is found (QR/barcode on the label, the label read, or typed) and looked up with PSA; the record is checked against the photos |
| B | Another grader's slab | `graded_slab` | Grader, grade, qualifiers and cert number are read off the label and kept as **read from the label** — never as verified |
| C | Raw sports card | `raw_sports` | Read from the front and back; optional Ximilar recognition; eBay comps |
| D | Raw TCG card | `raw_tcg` | As C, plus catalogue matching (TCGdex for Pokémon, Scryfall for Magic) |
| E | Other collectible card | `raw_other` | Non-sport, entertainment, Marvel/DC, Star Wars, Garbage Pail Kids… as C |
| F | Sealed product or lot | `sealed_or_lot` | Recognised as a pack, box, set or lot: titled and priced the general way, never as one card |
| G | Not a card | `not_card` | Nothing card-specific runs. No card API is called |

**Deterministic evidence comes first.** In order of trust: a certificate
record that matches the photos, a printed card number with the set, a
catalogue match, then the AI's read of the photos (Gemini or Claude, whichever
the pipeline used), then Google's image search. Google's answer never
overrides a matched PSA record.

**No card API is called for anything that is not a card.** The gate is the
expert's `matches()` (words such as "trading card", "rookie", "PSA 10", a
printed card number, a known card maker or line). A pair of jeans, a vase or
a sealed box of something else never reaches PSA, Ximilar or a catalogue. The
kill switch is `EXPERT_CARDS=off`.

## Where it runs in the pipeline

`_card_pass` in `backend/main.py` runs right after the first identify pass
and the barcode fold, in all three drafting paths:

- `/api/upload` with `pipeline=true` (`_run_identify_job`),
- the bulk worker (`_draft_one_bulk_item`),
- Shop Mode (`/api/identify/{session_id}`).

It runs before the category is resolved, so the category resolver sees the
card's own eBay leaf. Pricing for the card runs at the end, in
`_price_draft`. For a single card the general web research and the art lookup
are skipped. They would only blur an identification that is already exact.

The pass is **best-effort by contract.** A card it cannot identify keeps the
general draft. A provider that is down, slow, unauthorised or out of quota
leaves a note on the draft, and in a batch it never fails the batch.

What the pass keeps, per session:

| File | What it holds |
|---|---|
| `card_read.json` | The card read, the route, catalogue and Ximilar answers, photo issues — what a re-merge needs without re-reading the photos |
| `card_facts.json` | What the **seller** said: corrected fields, flags, which side of a disagreement is right, a typed cert number, the confirmed condition, the confirmation |
| `card_roles.json` | Which photo is the front, the back, the slab label (from the Card Scanner) |
| `card_codes.json` | QR/barcode text the seller's device decoded, by photo |
| `card_scan.json` | The scanner's account of a bulk pile (which photos are one card) |

The **card record** itself (`listing.card`, `models.CardRecord`) is stored
with the listing.

## PSA certificate lookups

`backend/services/cards/psa.py` calls one endpoint, server side only:

```
GET https://api.psacard.com/publicapi/cert/GetByCertNumber/{certNumber}
Authorization: Bearer <PSA_API_TOKEN>
```

Where the certificate number comes from, in order:

1. a number the seller typed in the card panel,
2. the slab's QR code or barcode, decoded on the seller's device (the Card
   Scanner) or by the server's own barcode pass,
3. the label as read in a high-resolution crop of the label band,
4. the first identify pass's identifiers.

A QR code's URL is **parsed for the number and never requested**
(`recognition.cert_from_code`). A cert number is never mistaken for a UPC or
EAN (`services/barcodes.py`).

From the record the server keeps a small fixed subset: cert number, subject,
year, brand/set, card number, variety, grade and its description,
qualifiers and authentic-only, population, population higher, spec id and
label type. It never keeps the raw response. The record is then **compared
with the photos** (`recognition.conflicts`: subject, year, set, card number,
parallel, grade):

- It agrees → `verified: true`. The editor says **"PSA certification record
  matched"**, and adds that a matching record confirms the number, not that
  the slab itself is genuine.
- It disagrees on something that matters → the record is kept beside the
  photos' version, nothing is verified, and the publish is held until the
  seller checks the number or says which side is right. If the seller keeps
  their own version, the card is listed as **read from the label**.

Every failure has its own status and its own sentence for the seller (from
`psa.MESSAGES`), and none of them is ever shown as verified:

| Status | When |
|---|---|
| `matched` | A record came back (verified only if it also agrees with the photos) |
| `not_found` | PSA has no record under the number |
| `invalid` | Not a valid PSA number; a revoked or withdrawn cert is reported this way too |
| `unauthorized` | 401/403. The token is expired or refused. Lookups pause for 10 minutes |
| `rate_limited` | 429, or the day's budget is spent. After a 429, lookups pause for the `Retry-After` time (15 minutes without one) |
| `unavailable` | Timeout, network error, 5xx. One bounded retry |
| `not_configured` | No `PSA_API_TOKEN` on this server |
| `transcribed` | Another grader's label, read and not checked |

A matched record is cached for `PSA_CACHE_HOURS`, a "not found" or
"invalid" answer for an hour at most, and a failure not at all. Lookups run
at most `PSA_MAX_CONCURRENCY` at a time. They are capped per day
(`PSA_DAILY_LIMIT`) and deduplicated while in flight. PSA has **no image
endpoint**, and no card photo is ever sent to PSA.

## Other graders

BGS/BVG/BCCG, CGC, CSG, SGC, TAG, HGA, ISA, GMA and KSA are recognised by
name on the label (`recognition.GRADERS`). The grade (a number, or
"Authentic" for an authentic-only slab), the qualifiers (OC, ST, PD, OF, MK,
MC) and the cert number are read and listed as **read from the label**. None of these graders has an official verification API connected,
so none is ever shown as verified. The panel says so in plain words, and the
listing never claims otherwise. Adding one means a provider module like
`psa.py` and an entry with `"api": True`.

## Raw cards: recognition, catalogues and Ximilar

A raw card is read from the front and the back in a structured way
(`claude_ai.read_card`, prompt `CARD_READ_PROMPT`). The read records:

- player or character, sport or game, manufacturer, year or season, set and
  subset, card number, team and league, language;
- rookie, first edition, holo or reverse holo, parallel or refractor;
- serial numbering, autograph, jersey/patch/memorabilia, promo, insert.

Card numbers are kept **exactly as printed**: letters, prefixes, leading
zeros and fractions (`4/102`, `TG05`, `SV-P 001`, `057`). A card number, a
serial number (`012/099`), a cert number and a retail barcode are four
different things and are never confused.

Then, when they apply:

- **Catalogues** (`catalogs.py`, `CARD_CATALOGS=on` by default, keyless):
  TCGdex for Pokémon in every language, Scryfall for Magic. They match the
  exact set, number, language and rarity, and supply a reference picture and
  a catalogue price. Catalogue lookup is kept separate from photo
  recognition: a catalogue confirms a printing the read named, it never
  invents one.
- **Ximilar** (`ximilar.py`, optional, `XIMILAR_API_KEY`):
  `POST https://api.ximilar.com/collectibles/v2/sport_id` and `/tcg_id` with
  the card's photo, for raw cards and non-PSA slabs. Requests are
  deduplicated, concurrency-limited, capped per day, and retried once. A
  401/403 pauses it, and a 429 pauses it for the `Retry-After`. The whole
  workflow works without it.

Look-alike printings come back as **candidates**, each with what tells it
apart ("silver shimmer across the card", "1st Edition stamp left of the
art box"). When the photos cannot settle the printing, confidence stays low,
the candidates are shown, and the seller is asked for a better photo or a
choice. The card is never upgraded to a rarer variant or a better condition
on a guess.

## Photos

The listing always uses the seller's own photos, kept whole. A card is a
picture to the photo pass (`orient`'s screen), so nothing is levelled,
sharpened, re-drawn or cut into, and the Card Scanner's uploads skip
background removal entirely. A cutout can take a corner, and corners are
what a buyer judges.

For **reading** only, `imaging.py`:

- finds the card's or slab's outline and corrects its perspective;
- crops the label band and the card-number band from the full-size original
  and upscales them;
- measures blur and glare.

These crops are never saved into the listing. A photo that cannot be read
becomes a specific request in the draft ("add a sharp, straight-on photo of
the slab label…", "add a photo of the back…"). The read never guesses
through it.

Catalogue reference pictures are for comparison in the editor only, never in
a listing.

## The card record: confidence, sources and the seller's corrections

`listing.card` carries:

- the identity fields;
- `cert`, the grader's record and its status;
- `verified`;
- `provider` and `confidence`;
- `candidates`, `sources` (each with an https link) and `observations`;
- `missing`, `conflicts` and `photo_issues`;
- `raw_condition` and `condition_confirmed`;
- `corrections` and `confirmed`;
- `comps`.

It is the **server's**: `_restore_server_state` puts the stored copy back over
anything a client sends on save, refine, autofill, publish or inventory add,
and `PATCH /api/listings/{id}` does not accept it. A client cannot make a card
verified.

The seller changes it only through **facts** (`POST /api/cards/facts`). Each
fact is merged into `card_facts.json` and the record is merged again from
them, without re-reading the photos. Only PSA is asked again, and only when
the cert number changed. Facts survive "Start over", retries, refinements and
marketplace sync. A blank value takes a correction back.

What a seller confirms is respected downstream. The title is rewritten from
the record unless the seller edited it, the specifics fill never overrides a
seller-entered value, and Google's image search never overrides a matched
record.

## Titles, item specifics and eBay's graded/ungraded condition

**Titles** (`recognition.title`, within eBay's 80 characters):

- Sports: `YEAR SET PLAYER #NUMBER VARIANT GRADE`, for example
  `1986 Fleer Michael Jordan #57 Rookie PSA 9 MINT`.
- TCG: `CHARACTER NUMBER SET VARIANT GRADE`, for example
  `Charizard 4/102 Base Set Holo 1999 PSA 8 NM-MT`.

A serial-numbered card carries its print run (`/99`), and a raw card never
carries a grade.

**Item specifics** use the resolved category's own aspect names and allowed
values from the eBay Taxonomy metadata the app already caches. Not every card
category asks for the same things (Sports Trading Card Singles has Player and
Team; CCG Individual Cards has Character and Game). A fact the category does
not name rides as a custom specific. A value outside an aspect's allowed
list is dropped and reported rather than sent.

**Condition** extends the existing graded/ungraded support
(`test_a_trading_card_is_graded_or_ungraded.py` still passes):

| | Condition | Descriptors |
|---|---|---|
| Graded | `2750` (Graded) | `27501` grader, `27502` grade, `27503` cert number (free text) |
| Ungraded | `4000` (Ungraded) | `40001` card condition |

Grader and grade **value ids come from eBay's metadata for the category**,
matched by name (`experts/cards/conditions.py`), and are never invented. A
grader or grade eBay does not list is left out with a note, and the publish
is held until it is settled. It is never replaced with a neighbouring id.
Descriptors survive save, edit, publish, import, sync and revise.

An ungraded card's condition is proposed **conservatively**. It is never
"Near Mint or Better" without both faces photographed clearly, and the seller
must confirm it before publishing. An ungraded card is never given a
professional numeric grade.

## Prices

`cards/pricing.py` searches eBay for **this card**. The search covers the
player or character, set and number, the printing or parallel, the language,
the grader and grade, and the condition. Each result is then filtered by
`same_card`, which rejects:

- a different grade or grader;
- a raw copy offered as a graded comp, or the reverse;
- a different parallel, refractor or serial-numbered version;
- a lot, a reprint, a custom or a proxy;
- a different card number.

The comps are kept apart **by kind of evidence**, never blended:

- **sold**: eBay Marketplace Insights, where the account is approved;
- **active**: live asking prices, used only when there are too few sales;
- **catalogue**: TCGdex's or Scryfall's estimate;
- **AI**: the draft's own estimate.

The panel shows the median, a realistic range, the sample size and dates,
the number of listings excluded, and links to the listings and the search.
PSA's record has no sale data, and nothing claims it does.

Rules:

- **A price the seller typed is never changed.** That covers the review
  step's price box, the editor and quick edit.
- With **three or more exact comps**, a draft price below 0.8 × the low end
  or above 1.5 × the high end is replaced by the account strategy's pick
  (median; the low end for quick flip; the high end for long sale), with a
  note saying so. **This deliberately differs from the general pricing rule,
  which never lowers a price.** For cards, an AI or Google estimate that
  cannot tell a PSA 8 from a PSA 10 is the usual source of an inflated
  floor, and exact-match comps are better evidence than that estimate.
- With too few comps, the price stays as drafted and the note says the
  price is an estimate.
- Google's price only fills a blank.

## The seller's side

### Card details (the editor)

A section at the top of the editor, present only for a single card
(`frontend/src/views/listing/CardPanel.jsx`). It shows:

- The certificate status in one block. It is green with **"PSA certification
  record matched"** only when the server verified it, and every other state
  is named for what it is.
- A disagreement, side by side ("Your photos" and "PSA record"), with **The
  PSA record is right** and **My photos are right** buttons.
- A certification number box. For PSA it is checked with PSA on the server.
  A raw card also gets "Is this card in a PSA slab?".
- An ungraded card's condition, in eBay's words, to confirm.
- Candidate printings with catalogue pictures, labelled as for comparison
  only, and a **This one** button.
- **Correct the details**: the identity fields and flags. Only what changed
  is sent.
- Requests for better photos.
- The market: the kind of evidence, median and range, the count, the
  exclusions, the sample with links, and **Use $X as the price**. The price
  moves only on that press.
- Where each fact came from, with links.

The section's blockers join the publish bar's list (`lib/cards.cardBlockers`,
mirroring `service.blocking_problems`, which the server's preflight enforces
on a live publish or revise):

- a PSA record that disagrees with the photos;
- an ungraded card whose condition is not confirmed;
- a low-confidence match nobody has confirmed.

### The Card Scanner

A **Scan cards** button beside "Take Photos" in the uploader
(`CardScanner.jsx`). The flow:

1. One card or a stack.
2. A card-shaped framing guide.
3. Front, then back (skippable), then an optional slab label or close-up.
4. **Next card** to continue a stack, or **Identify** to finish.

Details:

- One card goes to `/api/upload`, and a stack goes to `/api/bulk/upload` as
  a batch.
- Both send the `card_scan` field, so each card's photos are paired by what
  the seller did rather than sorted by eye. Two identical slabs are never
  one draft.
- No background removal is applied.
- It uses the same camera input as "Take Photos". The iOS and Android shells
  already declare the camera permission (MOBILE.md), so nothing new is
  granted.
- Where the browser has `BarcodeDetector` (Chrome, Android's webview), the
  slab's QR code or barcode is read on the device and sent as text. On iOS
  the server reads the label.
- Advice (small, dark, maybe blurry) is shown per photo and refuses nothing.
- A photo can be removed, the faces can be swapped, and a card can be
  removed.
- Leaving with cards scanned asks first. A failed upload hands the photos
  back to the pile with their pairing.
- Large targets (48px), named controls, step changes announced to screen
  readers.

### Bulk review

On the batch screen, once the batch is done, `CardBatchReview.jsx` lists the
batch's cards with what each still needs. It offers:

- **Confirm ticked.** A card with a disputed PSA record cannot be ticked, and
  raw conditions are confirmed one by one.
- **List as one, quantity N**, for raw copies of one printing in one
  condition. This runs only after a confirm.
- A warning for **the same card drafted twice** (one cert or serial number),
  which leaves the deleting to the seller.

Distinct slabs and serial-numbered cards are never combined, however alike
their artwork. The server refuses it even if asked
(`recognition.can_share_a_listing`).

The existing batch machinery is unchanged: persistence, the "awaiting notes"
review step, resume after a restart, retry, and per-item progress and
errors. A failed card lookup never fails the batch.

## API

All are scoped to the caller's own listings, with the same ownership check
as a save, which answers 404 for someone else's. Every `POST` is
rate-limited per account (`ratelimit.CARD_MAX_CALLS`). The `GET` reads only
what is stored.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/cards/{session_id}` | The card record, and which card sources this server has (booleans) |
| `POST` | `/api/cards/facts` | The seller's facts (`fields`, `flags`, `resolutions`, `cert_number`, `raw_condition`, `condition_confirmed`, `confirmed`, `candidate`) → the listing rewritten from them, saved |
| `POST` | `/api/cards/comps` | Look the card's market up again. Never changes the price |
| `POST` | `/api/cards/review` | A batch's cards, their open problems, copies that could be one listing, and the same card drafted twice. Read-only |
| `POST` | `/api/cards/confirm` | Confirm several cards' identification. Skips a disputed one and says why |
| `POST` | `/api/cards/combine` | Raw copies of one printing in one condition → one draft with a quantity. Refuses slabs, serial-numbered cards, different conditions and anything already on eBay |

`/api/upload` and `/api/bulk/upload` take an optional `card_scan` form field:

```json
{"cards": [{"photos": [0, 1, 2], "roles": ["front", "back", "label"]}],
 "codes": {"2": ["https://www.psacard.com/cert/12345678"]}}
```

A photo index is the file's place in the upload. The roles are `front`,
`back`, `label` and `detail`. At most six photos per card are read. Codes are
short text, parsed and never fetched.

`/api/health` adds three booleans: `card_cert_lookup_configured`,
`card_recognition_configured` and `card_catalogs_enabled`.
`/api/admin/diagnostics` adds a `cards` block with each source's state and
its last success or failure time. Neither includes a token or a response
body.

## Configuration

| Variable | Default | |
|---|---|---|
| `PSA_API_TOKEN` | — | PSA Public API bearer token. **A Fly secret**, never in the repository: `fly secrets set PSA_API_TOKEN=…` |
| `PSA_DAILY_LIMIT` | `100` | Lookups per day this process will make (`0` = no cap). PSA's free tier is about 100 calls a day |
| `PSA_TIMEOUT_SECONDS` | `8` | Per request |
| `PSA_CACHE_HOURS` | `24` | How long a looked-up cert is reused |
| `PSA_MAX_CONCURRENCY` | `2` | Lookups in flight at once |
| `XIMILAR_API_KEY` | — | Optional. Without it, raw cards are identified by the AI read and catalogues |
| `XIMILAR_DAILY_LIMIT` | `200` | Recognition calls per day (each costs Ximilar credits) |
| `XIMILAR_TIMEOUT_SECONDS` | `25` | |
| `XIMILAR_MAX_CONCURRENCY` | `2` | |
| `CARD_CATALOGS` | `on` | TCGdex and Scryfall lookups (keyless) |
| `CARD_CATALOG_TIMEOUT_SECONDS` | `6` | |
| `EXPERT_CARDS` | `auto` | `off` turns the whole card pass off (kill switch) |

`.env.example` lists them all with blank secrets.

## Security

- **Every provider credential stays on the server.** `PSA_API_TOKEN` and
  `XIMILAR_API_KEY` are read from the environment (`config.py`). They are
  never sent to the browser or the apps, and never written to logs,
  analytics, health or diagnostics output, error messages, listings or
  source control. The test suite's `conftest._SCRUBBED` removes them from
  the environment, and the PSA tests assert the token appears in no log
  line, no health answer and no smoke-script output.
- **No server-side request from a code's URL.** A QR payload is parsed for a
  number with `recognition.cert_from_code`. The only hosts the card pass
  calls are fixed in code: api.psacard.com, api.ximilar.com, api.tcgdex.net
  and api.scryfall.com.
- **Every card route and stored result is account-scoped**, and a card
  record cannot be written by a client.
- Timeouts, bounded retries, daily caps, concurrency limits and pauses after
  401 or 429 are in every provider. Caching follows provider terms as far as
  they are known (see below). Every failure falls back to the general draft.
- Reference images and links are https only, checked on the server and again
  in the browser.

## Tests and the PSA smoke check

Backend (mocked providers; nothing in CI reaches PSA, Ximilar or a
catalogue):

- `test_a_psa_certificate_is_looked_up_server_side.py` covers:
  - a lookup and its cache;
  - invalid, missing and withdrawn certs;
  - expired tokens and rate limits;
  - the daily budget, concurrency and redaction;
  - the smoke script.
- `test_a_psa_record_is_checked_against_the_photos.py` covers a record that
  disagrees with the photo, PSA sports and Pokémon slabs, and other graders.
- `test_a_trading_card_is_routed_and_read.py` covers:
  - routing A–G and the non-card gate;
  - card, serial and cert numbers;
  - QR payloads, including hostile URLs that must not be fetched;
  - titles.
- `test_a_card_pile_pairs_fronts_with_backs.py` covers:
  - front/back pairing and scan parsing;
  - identical cards with different certs;
  - quantity candidates.
- `test_a_card_is_drafted_through_the_existing_pipeline.py` covers:
  - the whole pipeline for a slab and a seller price;
  - two slabs in a resumed batch;
  - a partial provider failure;
  - the jeans regression and scanner roles.
- `test_a_card_is_corrected_confirmed_and_combined_by_its_owner.py` covers:
  - ownership of every route;
  - a client trying to forge "verified";
  - resolutions, typed certs and confirming a raw condition;
  - price preservation and combining;
  - no token configured.
- `test_a_card_goes_to_ebay_as_the_card_pass_found_it.py` covers condition
  descriptor payloads (graded, BGS and raw), unknown grades and
  category-specific aspects.
- `test_a_card_is_priced_from_sales_of_that_card.py` covers comp filtering
  (variants, grades, lots), the kinds of evidence and the price rules.
- `test_a_raw_card_is_matched_to_its_printing_by_optional_sources.py` covers
  Ximilar (no key, dedupe, 401, 429, 5xx, limits) and the catalogues.
- `test_a_trading_card_is_graded_or_ungraded.py` (existing) still passes
  unchanged.

Frontend (vitest):

- `lib/cards.test.js`: blockers, the "matched" wording rule, comps labels and
  the scan format.
- `cardPanel.test.jsx`: the panel inside the real editor hook.
- `cardScanner.test.jsx`: the scanner through the real uploader, including
  single and stack uploads, the pairing sent, no cutout, failure hand-back
  and accessibility.
- `cardBatchReview.test.jsx`: confirm, combine, shot twice, and a batch with
  no cards.

**The PSA smoke check** is a read-only lookup against the real API, using the
configured token without printing it. Run it on the production machine,
where the secret lives:

```bash
fly ssh console -C "python3 /app/scripts/psa_cert_smoke.py 12345678"
```

The path is absolute because the SSH session may not start in `/app`, where
the image keeps the app.

It prints whether a token is configured (yes or no, never the token), then,
for each cert, the status, the seller-facing message and the record's fields.
It also prints the day's call count. It looks up at most five certs, writes
nothing, and exits 0 when PSA answered for every cert. Each lookup counts
against PSA's daily quota.

## Provider limits and what is not verified

Facts about the providers that the code relies on but that could not be
confirmed against a live account during development:

- **PSA**: the free tier is reported as about 100 calls a day, so the
  default `PSA_DAILY_LIMIT` matches. The status codes for an expired token
  (401) and a quota limit (429) are as documented, but not observed. Field
  names are matched without regard to case, and every response shape PSA is
  known to have used is read (`{"PSACert": {...}}`, a bare record, and the
  `IsValidRequest`/`ServerMessage` envelope of its errors). The wording PSA uses for a revoked or withdrawn cert is not
  documented, so it is treated as `invalid`. Run the smoke check after
  deploying to see real answers.
- **Ximilar**: the response shape of `sport_id` and `tcg_id` (best match,
  alternatives, links) is read defensively from Ximilar's documentation and
  has not been tested against a live key. Credit costs per call depend on
  the plan.
- **TCGdex**: card search by set and number, the language paths, and the
  pricing block (which mirrors TCGplayer and Cardmarket data) were read from
  public docs.
- **Scryfall**: it asks for an identifying `User-Agent` and `Accept` header,
  both sent, and for no more than about 10 requests a second, which is kept.
- **eBay sold comps** need Marketplace Insights, a limited-release API. On
  an account without it, comps fall back to live asking prices, and the
  panel says they are asking prices, not sales.

## Licensing questions still open

These need an answer from the provider or a lawyer before wider use. None
blocks the feature, but each bounds what the app may show:

1. **PSA Public API, commercial use.** Is calling it from a commercial
   listing tool on behalf of many sellers within the terms? What
   attribution does PSA require? May population counts be shown to the
   seller, and may they appear in a listing? (Today they are shown in the
   editor, not put in the listing.)
2. **Caching PSA records.** Records are cached for 24 hours by default and
   only the fields the app compares are stored with the listing. Is
   storing those fields with a listing permitted?
3. **Redistributing PSA data.** Is it allowed to put a PSA-verified grade
   and cert number in an eBay listing? (Sellers already do this; the app
   writes the grade and cert as eBay condition descriptors.)
4. **Catalogue images.** TCGdex's data is MIT-licensed, but card images are
   © The Pokémon Company and its partners, and Scryfall's images are ©
   Wizards of the Coast under Scryfall's image guidelines. The app shows
   them only as comparison thumbnails to the seller, hot-linked from the
   provider, never in a listing. Is that acceptable to each?
5. **Catalogue prices.** TCGdex and Scryfall pass on TCGplayer and
   Cardmarket prices. Is showing them to a seller as a "catalogue estimate"
   permitted?
6. **Ximilar.** Its terms for retaining recognition results, and whether
   results may be stored with a listing.
