# Launch checklist

The one list of what stands between this repository and a public launch. It
replaces `REMEDIATION_STATUS.md` (a 164 KB tracker that had stopped being true
by 2026-09-02; its history is in git) and folds in the full-code audit of
2026-09-09 — seven read-only reviews across the backend, the frontend, the eBay
integration and the infrastructure, checked against the production error feed,
the deploy logs and the health probes of the same day.

How to read it: **Fixed** is in this branch with a test. **Do before launch**
is code work that is scoped and small enough to do next. **Needs the owner**
is a deploy, a credential, a decision or a purchase that no commit can make.
**After launch** is real, known, and deliberately not on the critical path.
Every item names the file it lives in, so nobody has to re-derive it.

## Where production stood on 2026-09-09

- App healthy: `/api/ready` green, 2 GB free on the volume, R2 fine, database
  connected, the cutout model loaded; production is running `main` HEAD;
  `app.thryftshop.com` certificate issued and verified.
- The gates are green: 2757 backend tests (0 skipped), 697 frontend tests,
  ruff clean, lint clean, smoke walk clean.
- The error feed (Admin → Errors, `/api/ops/error-feed`) carried four
  recurring failures over the week. All four are addressed below.

## Fixed in this branch

Production errors, from the feed:

- [x] **`traffic_report 429` ×28 in 36 h.** The eBay traffic report (a daily
      figure) was re-fetched every two minutes; the app's whole daily
      Analytics allowance was spent by lunchtime and every dashboard load
      after that was a refused call and a WARNING row. It now has an hour-long
      cache of its own, a 429 is remembered until midnight Pacific (eBay's
      reset), a stale report stands in meanwhile, and the skip is logged as
      information. `backend/services/metrics.py`;
      `tests/test_a_spent_traffic_allowance_is_not_asked_for_again.py`.
- [x] **`revise (imported) failed … Inseam is missing` ×26.** A revise that
      touches item specifics replaces the whole set, so eBay re-validates a
      jeans listing against today's rules and refuses one made before Inseam
      was required — and because a refused revise keeps its dirty marks, every
      later edit of that listing (a price drop, a title fix) failed the same
      way. The specifics are now held back exactly as during a Best Offer
      freeze, the price goes over, and the seller is told which aspect to
      fill rather than to wait. `backend/services/ebay_trading.py`,
      `backend/marketplaces/ebay_provider.py`;
      `tests/test_a_price_edit_lands_even_when_ebay_now_wants_an_inseam.py`.
- [x] **`trading publish failed: "W" is not a valid value for Size` ×19.**
      eBay's "not a valid value for X" sentence fell into the generic bucket:
      the seller saw "eBay rejected the listing" with no field to open. It is
      now a specifics issue naming the aspect. `backend/ebay_errors.py`;
      `tests/test_ebay_error_taxonomy.py`.
- [x] **One fingerprint for every refusal.** Both publish log lines put the
      classification in their arguments, so the feed had ONE row for all
      revise refusals (×26) and one for all publish refusals (×19), each
      showing whichever message came last. The refusal's target and aspect
      are in the template now (`ebay_provider.refusal_key`), and the daily
      triage skips refusals over a field the seller was pointed at while
      still proposing fixes for the ones the app could not explain.
      `.github/scripts/triage_errors.py`;
      `tests/test_the_triage_skips_a_refusal_the_seller_was_pointed_at.py`.
- [x] **`image import: host not allowed: app.thryftshop.com` ×12.** eBay
      hands back the `/media` URL the app gave it, the store sync stores that
      as the mirror's photo URL, and adopting the mirror for editing asked the
      CDN allowlist to fetch the app's own hostname. The app's own URLs are
      now recognised (on its own origins only) and read from the volume or
      from R2. `backend/services/image_import.py`;
      `tests/test_a_photo_ebay_echoed_back_from_our_own_host_is_adopted.py`.

Money and data:

- [x] **A token purchase whose commit failed was acknowledged to Stripe** as
      "already applied" — no ledger row, no retry, seller charged. Only an
      idempotency collision is "already" now; anything else is None, which
      the webhook answers 503 so Stripe redelivers. Same for chargebacks.
      `backend/db.py`; `tests/test_a_purchase_that_did_not_commit_is_not_acknowledged.py`.
- [x] **Partial refunds computed their over-refund cap outside the row
      lock.** The account lock is now taken before the prior-refund sum.
      `backend/db.py`.
- [x] **One legacy listing id could switch off every housekeeping pass**
      (originals prune, exports prune, R2 offload, pending deletions, owed
      refunds) because the orphan sweep raised on it first. It is skipped
      and logged. `backend/main.py`; `tests/test_one_bad_listing_id_does_not_stop_housekeeping.py`.
- [x] **"Fill in details" could bill twice on a double tap** — the running
      check and the reservation were in separate lock sections. One critical
      section now, as the import route already did. `backend/main.py`.
- [x] **The store-shelf cache outlived an eBay account switch**, filing new
      drafts onto the previous store's categories for six hours. Cleared on
      disconnect and on a switch. `backend/main.py`.

Security and operator detail:

- [x] `/docs`, `/redoc`, `/openapi.json` no longer published (they listed
      every admin and ops route, under the pre-rebrand product name).
- [x] A non-ASCII byte in `x-admin-token` / `x-error-feed-token` was a 500
      and an error row; it is a 401. `tests/test_a_token_with_a_stray_byte_is_refused_not_a_crash.py`.
- [x] `/api/ebay/status` named unset environment variables anonymously;
      `/api/listings` carried the database driver's error text (the Neon host
      and role) anonymously. Both gated. `tests/test_operator_detail_is_not_served_anonymously.py`.
- [x] Seven synchronous database round trips inside `async` handlers (the
      uploads, the preflight, two image edits, and eBay's account-deletion
      notice, which arrives 1–2× a minute) moved onto the threadpool.
- [x] Least-privilege `permissions:` on every workflow; the deploy gate warns
      when the token-encryption key is not a Fly secret and when
      `FLY_API_TOKEN` / `FLY_ACCESS_TOKEN` are (they should never be app
      secrets); `claude-code-action` repinned to the commit its tag points
      at; Dependabot now covers pip and both npm lockfiles.

Frontend:

- [x] Dialogs: focus moves in on open, Tab cycles inside, focus returns on
      close, JSX titles get an accessible name, only the topmost dialog owns
      Escape, and the scroll lock is shared (a confirm over the shipping
      dialog used to close both and unlock the page). A second `confirm()`
      no longer strands the first caller. `frontend/src/components/ui/Dialog.jsx`, `Toaster.jsx`.
- [x] Logout no longer waits up to 90 s on a dead server; the store sync
      watcher has an overall deadline; delete-account tears the session down
      the same way logout does (native token included). `frontend/src/store.jsx`, `SettingsView.jsx`.
- [x] Profit lines said `$` beside currency-aware prices; the photo Edit
      control was hover-only and invisible on phones; the "Check" button had
      no accessible name on phones; an undefined `text-ink-soft` token; the
      uploader accepted 40 photos into a listing eBay caps at 24 (both caps
      now agree); seven stale `eslint-disable` directives and five dead
      exports removed.

Docs and repo hygiene:

- [x] README: the removed Pixian/Photoroom/Adobe engines, the roadmap, the
      project layout, and "pushed to eBay as a draft" corrected; `.env.example`
      renamed, the production alias names and `DATA_DIR` added, the Inventory
      API text replaced; Node stated as 22 everywhere; `.dockerignore` keeps
      `node_modules`, `dist`, the native projects and the tests out of the
      image; stale Adobe docstrings and the dead `presigned_put` gone.

From the "do before launch" list, on 2026-09-10 (every gate re-run green:
ruff, the whole backend suite with no skips, the frontend lint, unit tests and
build, the smoke walk and the reach check):

- [x] **"Restore original" never worked on an imported photo.** The import
      named its working copies `img_NN.jpg` and `source_for` reads back only
      the `img_NNN.jpg` the photo pass writes, so every restore answered
      "nothing to restore" for an original that was on the volume. Three
      digits now. `backend/services/image_import.py`;
      `tests/test_a_photo_ebay_echoed_back_from_our_own_host_is_adopted.py`.
- [x] **"Restore original" on a photo added later restored somebody else's.**
      "Add photos" keeps its originals as `add_NNN` beside the upload's
      `src_NNN`, `add_` sorts before `src_`, and the lookup counted along the
      directory by position. It reads the index off the filename first now.
      `backend/services/images.py`; `tests/test_a_photo_can_go_back_to_what_was_shot.py`.
- [x] **Login during a database outage read as "wrong password"** until the
      status cache noticed, and a wrong password after the outage read as
      "the database is down" until it noticed again. `get_user_by_email`
      raises `StorageUnavailable` like `get_user_by_id` already did, and the
      route no longer consults the cache. `backend/db.py`, `auth.py`, `main.py`;
      `tests/test_login_during_an_outage_is_not_a_wrong_password.py`.
- [x] **A failed boot-time ALTER was `pass`**, identical to the sixteen
      expected "already exists" answers. Those are told apart and anything
      else is logged with its statement. `backend/db.py`;
      `tests/test_a_failed_boot_migration_is_logged.py`.
- [x] **Raw exception text reached the client** at the edit, rotate, restore
      and delete photo routes, the field PATCH, the shelf scan, the ship-from
      catch-all and the three background jobs' status. Each says what could
      not be done and quotes the support reference; validation keeps the
      field and the rule and drops pydantic's report; the shelf scan uses the
      AI error wording; eBay's own postal-code refusal stays in eBay's words.
      `backend/main.py`; `tests/test_a_failure_the_seller_cannot_act_on_is_a_sentence.py`.
- [x] **Model output was trusted for shape.** A bare value that parsed
      crashed identify on `.get`; a title that came back as a list crashed
      it on `.strip`; a `refusal` stop was "try again". Not-an-object is now
      an unreadable answer, a field that is not text is an empty field, a
      refusal is said as one (422, with what would change it) in identify,
      refine and on the bulk card. The refine instruction is capped and the
      reverse-image leads are fenced as evidence, one bounded line each.
      `backend/services/claude_ai.py`; `tests/test_the_models_answer_is_checked_for_shape.py`,
      `tests/test_what_the_seller_types_and_what_the_web_says_are_bounded.py`.

From the full-code review of 2026-11-15 (six areas reviewed in parallel,
behaviour-preserving, then merged; every gate green, including the smoke
walk):

- [x] **An erasure R2 partly refused counted as finished.** `delete_objects`
      reports per-key refusals in `Errors`, which nothing read; the queue
      dropped the debt with photos still in the bucket. `backend/objstore.py`;
      `tests/test_an_erasure_that_failed_is_not_finished.py`.
- [x] **Identify failed with a 502, after the photos were paid for,** when the
      model sent `identifiers` as an object. `backend/services/barcodes.py`.
- [x] **Two writers of one photo's vision copy shared a temp file** and could
      cache a corrupt copy. `backend/services/images.py`.
- [x] `BG_API_TRIES=0` failed every cutout. `backend/services/cutout_api.py`.
- [x] **Five tests failed in about two runs of five**: four fixtures reloaded
      config before monkeypatch restored the environment, leaking a scratch
      `DATABASE_URL` into later tests on the worker; one asserted a job slot
      free before the worker's `finally` ran.
- [x] Editor: the studio's layer canvases are released; the uploader's object
      URLs are revoked on unmount; the selling-format buttons are no longer
      inside a `<label>`; Save and Remove BG wait for the photo to load.
- [x] Frontend: `ListingCard`'s memo holds (outside the drafts grid);
      Settings shares the store's policies cache; admin, crosspost and inbox
      load on first use (main chunk 612 → 503 kB) with a reload-once guard for
      a tab left open across a deploy.
- [x] Native apps: one build script for both platforms, CI builds of both,
      the privacy manifest in the app target, Android links and back button,
      and the purchase rules per store. `MOBILE.md`, `docs/APP_STORE.md`.

## Do before launch (code, scoped)

Ordered by what it costs a seller.

- [x] **The editor drops unsaved edits on every exit.** Done: edits are
      autosaved field by field and journalled on the device until the server
      has them, so an exit, a reload or a killed app keeps what was typed
      (`autosaveJournal.test.jsx`, `leavingTheEditorKeepsWhatWasTyped.test.jsx`).
- [ ] **Bulk queue safety.** Per-card Publish stays live during "Publish
      all", and the loop publishes the snapshot captured at click, so a card
      the seller publishes by hand mid-run goes out twice and an edit typed
      mid-run is overwritten. Freeze the cards while the loop runs, re-read
      each item and skip non-drafts, and persist inline edits (they are
      memory-only today and vanish on "Review & List" or reload).
      `frontend/src/views/listing/BulkMode.jsx`.
- [x] **`addImages` writes a minutes-old snapshot back over the form and the
      server.** Done: the server puts added photos on the listing under the
      row lock and says `attached: true`; the client keeps what changed
      meanwhile (`addingPhotosKeepsWhatWasDoneMeanwhile.test.jsx`,
      `test_added_photos_are_attached_by_the_server.py`). `loadCategoryMeta`
      lets only the newest lookup land (`categoryMetaFollowsTheLatestPick.test.jsx`),
      and a conflict answer reaches the form (`conflictAnswerReachesTheForm.test.jsx`).
- [ ] **A background sync clobbers unpushed local price/quantity edits.**
      `_merge` overwrites `_LIVE_FIELDS` from eBay before `_reconcile` builds
      the local side, so a draft-saved price edit on an imported listing is
      replaced by eBay's number and then "pushed". Pass the prior record as
      the local side. `backend/services/listing_sync.py` (~278–314, ~1006–1012).
- [ ] **Listings are written through an unlocked whole-document upsert from
      43 sites** while `mutate_listing_data` (lock-safe) exists. The editor
      save and the status sweep are guaranteed concurrent writers; whichever
      lands second erases the other's `sold_at`/`dirty_fields`/`conflicts`.
      Route `POST /api/save/{id}` and the sweep through the locked path, or
      add a version precondition. `backend/db.py`, `main.py`, `listing_sync.py`.
- [ ] **Predictable `ebay-<itemId>` ids can be squatted.** `_assert_session_owner`
      passes when no row exists and `POST /api/save/{id}` accepts a
      caller-chosen id, so a signed-in attacker who knows a public item id
      can claim the row a victim's import will later land in. Refuse a new
      `ebay-*` id from every route that creates rows. `backend/main.py` (~2064, ~5415, ~6661).
- [ ] **Abuse controls when billing is off.** `/api/upload` is anonymous with
      no rate limit and only a per-file cap (40 × 60 MB) on a 1 GB volume;
      with `TOKENS_ENABLED` off every AI route is anonymous spend. Require
      login on the bulk upload unconditionally, add a per-IP limit and a
      per-request byte cap on `/api/upload`. `backend/main.py`,
      `backend/ratelimit.py`. (Done: `/api/etsy/suggest-taxonomy` needs a
      login and has a per-user ceiling, `ratelimit.ETSY_SUGGEST_MAX_CALLS`;
      it is still not charged.)
- [ ] **R2 client init holds a lock across un-timed network calls**; give
      boto3 a `Config` with timeouts. (`objstore.probe()` does run now, from
      the startup thread in `main._warm_models`.) No `statement_timeout` /
      `lock_timeout` toward Neon either. `backend/objstore.py`, `db.py`.
- [ ] Smaller, each a few lines: `ImageEditor` Escape/backdrop bypass the
      AI-busy lock; `InfoTip` explainers are `title` tooltips and do not
      exist on touch; `DraftsStrip` still hands `ListingCard` inline
      callbacks, so its memo holds everywhere but the drafts grid; the deletion
      queue has no backoff so 500 permanently failing rows starve newer ones;
      `logarchive` writes two days under a one-day key and keeps `user_id`
      outside erasure scope; `tag_crops` index shifts when a file is missing;
      `_ACCOUNT_LEVEL_FIELDS` fixed here, but `scan_shelf` still sends raw
      client bytes as JPEG (up to 8 × 60 MB) without re-encoding.

## Needs the owner (a deploy, a credential, a decision)

- [ ] **Key custody.** `TOKEN_ENCRYPTION_KEY` is not set; every seller's
      marketplace refresh token is encrypted under `SECRET_KEY`, which IS a
      Fly secret. Put that value in a password manager today; rotating it
      disconnects every seller. Consider setting `TOKEN_ENCRYPTION_KEY`
      explicitly so the two duties are separable.
- [ ] **Remove the Fly tokens from the app.** `FLY_API_TOKEN` and
      `FLY_ACCESS_TOKEN` are app secrets in production (the deploy log lists
      them). Nothing reads them; they hand full account control to anything
      that can read the process environment.
      `flyctl secrets unset FLY_API_TOKEN FLY_ACCESS_TOKEN -a listing-lfwjrg --stage`.
- [ ] **Background removal (Photoroom).** The on-server model and the Canva
      engine are gone; every cutout is now Photoroom's Remove Background API on
      ONE account the app owns, and each seller switches the feature on in
      Settings (that is their consent to photos going to Photoroom). Until a
      key is set the feature is simply unavailable.
      1. **Check what `PHOTOROOM_API_KEY` holds today.** It used to be on this
         list as a dead credential, so an old key may still be set — and it
         is live again the moment this deploys. Replace it with the key from
         step 3, or unset it.
      2. Create the Photoroom account with a shared company address (not a
         person's), enable the API and buy the **Basic (Remove Background)**
         plan (~$0.02/image) in the API dashboard. A live key answers 402
         until a plan is active.
      3. Create a live key (never a `sandbox_` one: it watermarks every
         cutout) and `flyctl secrets set PHOTOROOM_API_KEY=… -a listing-lfwjrg`.
      4. `/api/ready` → `image_engine` should read `ready: true, sandbox: false`.
      5. Optional: `BG_REMOVAL_MONTHLY_LIMIT` (default 1000 photos per seller
         per month) in fly.toml `[env]`.
      6. At 100K+ images a month, ask Photoroom about the Partner plan
         (~$0.01/image; requires a Photoroom attribution in the app, which the
         Settings card already carries).
      7. After the first deploy at the new 2 GB VM size (fly.toml), watch the
         memory graph through a bulk batch.
      8. Cap the bill: `PHOTOROOM_MONTHLY_BUDGET_USD` (with
         `PHOTOROOM_COST_PER_IMAGE` matching the plan). Admin → System shows
         the month's spend against it.
- [ ] **Background removal on the device.** An engine runs only while it is
      listed in `BG_LOCAL_PROVIDERS` (read by the apps on every start; no
      release needed to switch one on or off).
      1. **iOS and Android are ON** (`BG_LOCAL_PROVIDERS = 'ios,android'` in
         fly.toml). Older app builds ignore it and keep using Photoroom; the
         first build that carries the `thryft-cutout` plugin cuts on the
         device from day one. **Before promoting that build** out of
         TestFlight / Play internal testing, run the device checklist in
         MOBILE.md on a real iPhone (iOS 17+) and an Android phone with Play
         services. If an engine misbehaves in the field, take its platform
         out of the list and deploy -- no app release.
      2. **The web engine (`web`) waits for legal.** BiRefNet Lite's code and
         weights are MIT, but one of its training sets, DIS5K, is licensed
         for non-commercial research only, and the author has not said
         whether that reaches the weights. Get sign-off before listing `web`.
      3. Then, for `web`: put an fp16 BiRefNet Lite ONNX export that runs on
         WebGPU (stock exports are reported to run out of memory in Chrome;
         use an opset-22 or patched re-export) on the R2 bucket, with a CORS
         rule allowing GET from `https://app.thryftshop.com` (and
         `capacitor://localhost`, `https://localhost`), and set
         `BG_WEB_MODEL_URL`, `BG_WEB_MODEL_SHA256` (`sha256sum` of the file)
         and `BG_WEB_MODEL_BYTES`. The CSP gains `'wasm-unsafe-eval'` only
         while `web` is on.
      4. Update the store privacy answers if they change (docs/APP_STORE.md
         already describes the on-device path).
      5. **The marketing site's privacy page** (marketing/src/content/legal/
         privacy.md) needs the same two background-removal paragraphs the
         app's own copy (frontend/public/privacy-policy.html) now has: on the
         device first, Photoroom only for cloud removal. It ships in a
         marketing-only pull request -- the marketing gate refuses one that
         touches the app too.
- [ ] **Unset the dead credentials** while there:
      `LIGHTROOM_API_KEY`, `OPENAI_API_KEY`, `SENDGRID_API_KEY`,
      `Ebay_Sandbox_App_Id` / `Ebay_Sandbox_Cert_Id` / `Ebay_Sandbox_Dev_Id`,
      `STRIPE_API_KEY` (the near-miss; `STRIPE_API_SECRET_KEY` is the one read).
      Nothing in the tree reads any of them.
- [ ] **Backups, rehearsed once.** There is no backup/restore story anywhere
      for the volume, Neon or R2. Confirm Fly volume snapshot retention,
      Neon's point-in-time window on the current plan, and R2 versioning; do
      one restore end to end; write it down in a runbook (the README's
      operator sections should move there — see below).
- [ ] **Extend the volume to 3 GB** as the README already instructs (it is
      1 GB; the trim, page and readiness thresholds sit ~100 MB apart).
- [ ] **Alembic cutover, once, on the machine:** `alembic check`, then
      `alembic stamp head`, then `alembic upgrade head` — and only THEN wire
      `upgrade head` into the deploy. Three post-initial revisions exist now,
      so this is no longer a no-op. The order matters (an unstamped upgrade
      fails on the first CREATE TABLE mid-deploy).
- [ ] **Support address and legal identity.** The marketing site publishes
      `support@thryftshop.com`; the app's About, Privacy, Terms and Settings
      publish a personal Gmail. Pick one (on the company domain), confirm it
      receives mail, and update `frontend/public/{about,privacy-policy,terms}.html`,
      `SettingsView.jsx`, and the store listings' support contact
      (`docs/APP_STORE.md`). Counsel review of the
      two legal texts, a retention schedule and a legal address are the
      non-code half of the same item.
- [ ] **Decide the deploy outage.** Every merge takes production down for
      the machine's restart plus up to 60 s of model warm-up (`--strategy
      immediate`, one machine). ~60 merges in the last nine days were ~60
      blips. Either document it as acceptable for now, or move to a rolling
      strategy with the volume treated as a cache (R2 is already the store
      of record).
- [ ] **Branch protection.** Confirm the required checks on `main` are named
      `Gates / Lint + unit tests`, `Gates / Cutout safety`, `Gates / Frontend
      build`, `Gates / App smoke test` (the rename that the old tracker
      flagged as unverifiable).
- [ ] **Run `prune-branches.yml` once, then delete it and its list.** It has
      never run; 118 `claude/*` branches remain and the checked-in list of 33
      is itself stale.
- [ ] **`ebay_user_id` backfill** on `ebay_accounts` rows from before the
      identity scope; until a seller reconnects, that account's records fall
      back to username matching.
- [ ] **eBay Sandbox account** for the contract tests the old tracker asked
      for (P2-08); every eBay contract is pinned by XML fixtures, none has
      been exercised against a real sandbox call.
- [ ] **Non-root container** needs one local `docker build && docker run`
      to settle volume ownership at `/data` and the model cache path.
- [ ] Tidy the marketing gate: an app pull request that also touches
      `marketing/` fails "App is untouched" by design; it is not a required
      check, so it only confuses.

## After launch (known, not on the critical path)

- Finish splitting `backend/main.py` (13k lines; the owner check,
  path-traversal guard, truthy parse and "Log in first." are one helper each
  since the 2026-11-15 review). Started:
  `backend/routers/` holds the operator console, sign-in and the inbox, and
  `routers/deps.py` holds the caller's id, the ownership check, the eBay
  credentials, the token charge, the support reference and the background
  runner. 75 more routes can move as they are. The other 51 read something
  tests patch on `main`: `LIST_CAP` pins 11 of them, the drafting chain's
  helpers 10, `_purge_session_images` and `_bulk_set` 7 each, then
  `_finish_connect` and the expert-knowledge routes' direct
  `run_in_background` call. Move a shared helper into `routers/deps.py`, and
  an area's own into its router, repointing the patches in the same change,
  the way `_uid` moved (`test_a_patch_on_main_never_silently_misses.py`
  explains why a patch left on `main` would stop reaching the moved code
  without failing). Then
  `cards.jsx` / `BulkMode.jsx` / `useListingForm.js` (1–2k lines each), with
  characterisation tests first. URL routing (deep links, back/forward).
- Normalised tables for external listings, marketplace operations and
  durable jobs (still one JSON document per listing; the publish lock is
  process-local; the enrich/import runners are threads).
- `JSON` → `JSONB` on `listings.data` with a GIN index; `admin_platform_kpis`
  and `count_foreign_listings` scan every row today.
- Etsy and Depop revises send the whole payload (no shadow, no dirty
  tracking per marketplace) — the eBay three-way merge does not exist
  there. Etsy is withheld for the launch (fly.toml leaves
  `MARKETPLACES_ENABLED` unset, so the roster is eBay alone); the day it is
  switched back on this is live: an edit made on etsy.com is replaced by
  this app's copy on the next revise, and the editor, the card chip and the
  crosspost wizard say so. The fix is an Etsy store sync
  (a shadow to reconcile against) plus per-marketplace dirty tracking —
  the roadmap's Phase 4.
- Trading-side call budgeting: the watchers/offers walks (GetMyeBaySelling
  up to 25 pages, GetBestOffers up to 10) run on every 2-minute cache miss;
  caches keyed on `token[-12:]` churn on each refresh; `RateLimited.retry_after`
  is captured and never honoured; `probe_block_scope` fires six Verify calls
  per 240.
- Auction publishes now carry the SKU too, and a lost one is looked for
  among the seller's newest active listings (GetMyeBaySelling, newest
  first; audit PB-03). Still to confirm in the eBay sandbox: AddItem takes
  the SKU on an auction, that list returns it, and GetItem returns it to
  the store sync.
- eBay retires every Trading API call by June 30, 2027, including the ones
  that publish, edit, end, sync and read offers. The replacement (the
  Listing API) needs new OAuth scopes, so every seller reconnects once. The
  plan and the owner's part are in the audit, "Plan: moving off eBay's
  Trading API" (PB-13). The replacement client is built and tested but
  not wired in; switching over waits on the owner's part.
- `EbayAccount` vs `MarketplaceAccount` (merging them is a schema change;
  the other duplicate helpers and the dormant `IDENTIFY_CHAIN=v1` went in the
  2026-11-15 review, and `RESEARCH_PASS` turned out to be live: it defaults
  on whenever Google identifies); `scripts/migrate_session_ids.py` and
  `storage.legacy_session_name` (a one-shot whose precondition never
  existed in production — run it dry once to prove 0, then delete).
- Docs: move the README's operator sections into `docs/OPERATIONS.md` (a
  runbook: topology, secrets by name, deploy/rollback, backups, playbooks
  for disk full / R2 degraded / eBay quota) and write a short
  `CONTRIBUTING.md` (branch → PR → four gates → merge is the deploy; the
  no-skip rule; where a new env var goes). Move `SMART_LIST.md` under
  `docs/design/`.
- Route-split the admin screens out of the 515 KB main chunk; the Google
  Fonts stylesheet blocks first paint; the native shell is hard-wired to
  the `.fly.dev` host, so that hostname cannot be retired without a release.
