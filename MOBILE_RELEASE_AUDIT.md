# Thryft Shop — mobile release audit

Branch `claude/gallant-hamilton-5j5qwh`, draft PR
[LeifHansen/Listing#425](https://github.com/LeifHansen/Listing/pull/425).
It is based on `main` at `73be4cf`, with `main`'s trading-card work merged in.
332 commits. Nothing here has been merged, deployed or submitted to a store.

This is the record the release brief asks for: what was found, how serious it
is, what changed and in which files, what shows it works, and what is still
open. **An item counts as fixed only when the code and a test show it.**
Anything that needs a phone in a hand, a console, a credential or a lawyer is
marked open, even where the code side is done.

## How the audit was run

1. **Findings.** 255 findings, from reading the code and from driving the app
   in phone-sized browsers. They cover the shell and navigation, new listing,
   the listing editor, the photo studio, Manage, Home/Shop/Account, the design
   system, the client platform layer, and the backend: auth, AI, media,
   publish, consistency and infrastructure. Each has an ID (`PS-01`, `PB-02`…)
   used throughout. A separate pass covered the native shells, build scripts
   and store paperwork (`NB-01`…`NB-17`, below).
2. **Fixes.** The work went out in 22 packages, each with its own tests and
   phone legs. 14 of them also had an independent review before merging, and
   all 14 came back "ready, with notes". The notes were taken up or are
   listed below.
3. **Verification.** Two independent read-only passes then checked 128
   findings against the merged code. These were the findings that no package
   claimed, and the ones a package handed back. Each finding was judged
   fixed, partly fixed, not fixed or owner-only, with file and line evidence.
4. **Final integration pass.** This closed what the verification found
   cheapest and most important. That included a P0 left open (PB-01) and a
   contract bug between two packages that only showed once both were merged
   (ED-10).
5. **Follow-up, at the owner's request.** The publish reconcile route and
   the "Check again" button behind it (PB-02, PB-12), then the auction
   lookup (PB-03), added after this report was first published. That work
   turned up one new finding: eBay is retiring the Trading API the app
   publishes and edits with (PB-13). A plan for the move followed, then the
   replacement client, then its reads and the pre-publish check running in
   shadow beside Trading's, then ending, editing and publishing on the new
   API, all behind switches that are off. The counts, rows and evidence below
   include all of it, so they total 256.

Severity:

- **P0**: blocks store review, or can lose a seller's work or money, or
  expose their data.
- **P1**: a serious defect a seller will meet.
- **P2**: a real but contained defect.
- **P3**: polish.

## Summary

| Severity | Fixed | Partly fixed | Not fixed | Needs owner | Total |
|---|---:|---:|---:|---:|---:|
| P0 | 27 | 3 | 0 | 0 | 30 |
| P1 | 102 | 6 | 6 | 2 | 116 |
| P2 | 55 | 15 | 10 | 2 | 82 |
| P3 | 21 | 2 | 4 | 1 | 28 |
| **All** | **205** | **26** | **20** | **5** | **256** |

All 30 P0 findings have a code fix, and 27 of them are fully fixed. The other
three are partly fixed. Each is waiting on something that can't be done from
the code alone: legal wording (AI-03), an owner decision (AI-04), or a check
on a real phone (OA-01).

What changed, in short:

- **Every screen at phone size.**
  - Text sizes, colours and touch targets follow one scale: body 16–17px on
    phones, nothing a seller must read under 13px, 4.5:1 text contrast, 48px
    tap areas.
  - Tripwire tests (`inkColours.test.js`, `utils.typeScale.test.js`) fail the
    build if raw pixel sizes or low-contrast brand colours come back. The
    trading-card screens merged from `main` were brought onto the scale in
    this pass.
  - 200% text, 320px-wide screens and the keyboard are covered by the phone
    legs.
- **Shell.**
  - Home / Shop / List / Manage / Account tabs.
  - Safe areas, the keyboard, sticky bars, Android back, and scroll
    restoration.
  - Full-screen editors on phones; the desktop sidebar is kept.
- **Work is not lost.**
  - The editor autosaves field by field and keeps a device journal until the
    server has each edit.
  - Save states say Saving / Saved / Offline — changes kept / Couldn't save —
    retry / Changed elsewhere — review. "Saved" only shows after the server
    has written it.
  - Added photos are attached by the server under the row lock. Uploads and
    jobs survive a reload.
- **Publishing.**
  - A timed-out publish is an unknown outcome, never a refusal. The server
    keeps an attempt ledger, will not send a second create while one is in
    doubt, and recovers a create whose answer was lost.
  - Both the grid and the editor say "check eBay first" instead of "publish
    again", and say it again after a reload or on another device: the
    record carries the doubt.
  - **Check again** asks eBay about a publish nobody could confirm and sends
    nothing. It takes Publish's place while eBay is in doubt. A found listing
    is recorded as live; one eBay says it doesn't have is publishable again.
  - A live publish goes out under one key per listing, so the same request
    pressed again after a lost answer gets the first answer instead of a
    second publish. Anything else, such as an edit made since, gets a new key.
  - An auction is found the same way, by a SKU it now carries, among the
    seller's newest active listings (PB-03).
  - A create eBay answers with success but no item id is an unknown
    outcome too, on both eBay clients: the listing is looked for before
    anything is sent again (PB-14).
  - Not done: Etsy/Depop attempt ledgers and a server-side bulk publish
    (PB-04/06).
- **AI consent.**
  - Consent is per account and versioned against the policy and the
    recipient list. It is timestamped, can be withdrawn in Account → AI &
    privacy, and is enforced by the server on every AI route.
  - "Write it myself" is a full manual path that sends no photo to any AI.
- **Accounts.**
  - Password reset by emailed link: time-limited, single-use, rate-limited,
    and the same answer whether or not the address has an account.
  - Change password.
  - Tokens are kept in the Keychain or Keystore. Log-out clears the device.
  - Account deletion is complete, and there is a public deletion page.
- **Media.**
  - Photo metadata is stripped.
  - Draft media is served per owner by ticket, and API routes check the
    owner. One seller cannot reach another's work through the API.
  - The server only refuses a ticketless media fetch once
    `MEDIA_ACCESS_MODE=enforce` is set. The default, `report`, logs it and
    still serves it. Switching on is an owner rollout step (item 19).
  - Video file names can no longer be guessed.
- **Native.**
  - Android backs nothing up and moves nothing to a new phone.
  - The bundle carries no legal HTML.
  - The allowNavigation hosts are reviewed and pinned by a test.
  - The Xcode 26 floor is enforced in CI.
  - Store builds sell nothing unless built to (`THRYFT_NATIVE_PURCHASES=1`),
    and say nothing about buying.
  - One support address, `support@thryftshop.com`, everywhere.

## Native shells and store paperwork

| ID | Finding | Status | What was done, or what remains |
|---|---|---|---|
| NB-01 | Two support addresses; a personal address in the shipped legal pages | Fixed, owner to confirm the inbox | `support@thryftshop.com` everywhere, pinned by `scripts/legal-pages.test.mjs` (da8e14e). Confirm the inbox receives mail. |
| NB-02 | Privacy policy and deletion page lack retention periods, consent withdrawal and a route for people who can't sign in | Needs owner (legal) | Wording needs legal approval: retention of the error archive and the AI providers' retention. |
| NB-03 | Play Data Safety omits ML Kit's Google telemetry | Needs owner | `docs/APP_STORE.md` says what to declare; the answers must be copied from Google's ML Kit disclosure page. |
| NB-04 | Review notes and deletion steps name UI a phone doesn't show | Fixed | Review notes, legal pages and the deletion path match the screens (da8e14e, 8d91b8e). |
| NB-05 | The Xcode 26 floor is not enforced; the compile job may use a beta | Fixed | TestFlight and native jobs fail on Xcode < 26 and skip betas (9d00f19). Confirm on the first TestFlight run. |
| NB-06 | Android backs up everything | Fixed, device check pending | `allowBackup="false"` and extraction rules excluding every domain, pinned by tests (40be6fb). Check with `adb shell dumpsys package com.thryftshop.app`. |
| NB-07 | No themed (monochrome) icon; template icons still ship | Not fixed | Needs the monochrome artwork; the owner is adding creative assets. |
| NB-08 | Shelf-scan audio: frames-only upload is done, but Android may keep the clip | Partly fixed | Shop Mode says frames only are sent. Whether the Android camera app keeps the clip in the gallery needs a device check. |
| NB-09 | Wildcard allowNavigation gives the native bridge to every eBay and Etsy page | Partly fixed | `*.etsy.com` removed (`www.etsy.com` kept); list pinned by `scripts/capacitor-config.test.mjs` (40be6fb). `*.ebay.com` stays until a real sign-in, 2FA included, is watched on a phone; the full fix is OA-01. |
| NB-10 | Stale statements in MOBILE.md, APP_STORE.md and a code comment | Fixed | 8d91b8e, 50b147a. |
| NB-11 | Switching billing on changes an approved iOS build without review | Fixed | Purchases are compiled in only for a build made to sell (b5e814e). |
| NB-12 | Android CI does not check what ships | Not fixed | Add a check of the built bundle (manifest, permissions, assets) to the Android job. |
| NB-13 | Legal HTML ships in the app but is never loaded | Fixed | Left out of the bundle, with a test (40be6fb). |
| NB-14 | Token storage hardening | Not fixed | Tokens are in Keychain/Keystore; the extra hardening in the native audit (access class, no-backup flags) is open. |
| NB-15 | Play icon is a 24-bit PNG | Not fixed | Re-export the 512px Play icon as 32-bit RGBA. |
| NB-16 | Android 12+ launch screen and window aren't branded (inferred) | Not fixed | Add a SplashScreen theme; check a cold start on Android 12+. |
| NB-17 | NSPhotoLibraryUsageDescription is probably never used (inferred) | Not fixed | Check on an iPhone that a library pick shows no prompt, then remove the string. |

## Test evidence

Everything below was run in this environment on the final tree unless it says
otherwise. **No real iPhone or Android phone was available.** The phone legs
are Chromium with each device's screen, touch, safe areas, text size and
keyboard emulated. They catch layout, reach, contrast and flow regressions,
but they are not a device test. Every item under "Device checks" below still
needs a real phone.

| Gate | Result |
|---|---|
| Frontend unit and component tests (`npx vitest run`) | 344 files, 2,896 tests, all passed, with the reconnect prompt and `main` merged at `3b79960` |
| ESLint (`npm run lint`) | clean |
| Production build (`npm run build`) | built |
| Script tests (`node --test scripts/*.test.mjs`) | 44 passed, 0 failed |
| Backend tests, full dependencies (`pytest backend/tests`) | 6,796 passed, 0 skipped, in 4 workers, with end, edit and publish on the new client behind their switch, the reconnect prompt, photos sent from one host, a create answered without an item id treated as unknown (PB-14), and `main` merged in at `3b79960` (a video added to a live listing reaches eBay; its test's fake database now gives the publish-attempt ledger its no-database path) (the last one-process run, before the shadow reads, was 6,493 of 6,493) |
| Backend tests, CI lint-job dependencies | 3,584 passed, 359 skipped (those suites run in the smoke job, which fails on any skip) |
| Publish bar reach (`npm run reach`, the built app) | all checks clean, phone and desktop |
| Picture cutouts under sensor grain (`test_a_painting_is_never_cut_into.py`, each room scene once per draw of grain) | Before the fixes: the two-pictures scene failed on 34 of 50 draws and the lamp-lit wall cut 1–3% off the frame in 15 of 450 runs; on 50 further draws, not looked at while fixing, 29 of 50 and 19 of 450. After: no failures in 9,700 runs (97 tests, both sets of 50 draws). The refusals, three of them new, never failed before or after. Test outcomes, not benchmarks. |
| `ruff check backend` | clean |
| Phone legs (`npm run phone`, every file) | 479 of 481 passed. account 35/35, drafts 55/55, editor-cards 23/23, home 38/38, manage 31/31, manage-tools 46/46, messages 37/37, photos 16/16, review 33/33, shop 41/41, studio 18/18, ui 36/36, shell 70/72. Both shell failures are one leg, listed under limitations. A third shell check was stale (it read the phone-hidden Account jump bar as "inside the status bar"); it was corrected and re-run. The full run was on the build before the last client fix (`8442a73`, which changes only the publish key); drafts and editor-cards, the only files that publish, were run again on the final build: 55/55 and 23/23. |
| CI on the PR, at `54dd183`, with the last code commit `06a6209` (photos sent from one host, a create answered without an item id treated as unknown, and `main` merged in at `3b79960`; the eBay reconnect prompt passed at `7481205`; publish on the new client behind the write switch, with the publish-ledger contract tests on both clients, passed at `7c640a0`; end and edit at `ad72c0b`, the pre-publish check in shadow and `main` merged in at `75abe35` at `bd6a821`, the shadow reads and the `fresh_config` fix before them at `fcb98b1`) | All 7 checks passed: Lint + unit tests, Cutout safety, Frontend build, App smoke test (full backend suite failing on any skip, `npm run reach`, `npm run smoke`), iOS compile, Android bundle, Build + link check |

Tests added in this work pin the specific failures they fix. A few examples:

- `publishBar.test.jsx` uses the body the server sends for an unconfirmed
  publish. The old fixture used a shape the server never sends, which is how
  PB-01 got past it.
- `publishRefusesAStaleCopy.test.jsx` covers a lost publish answer in the
  editor.
- `test_check_again_settles_a_publish_without_sending_it.py` and
  `checkAgainAsksEbayAndSendsNothing.test.jsx` cover Check again end to end:
  found, absent, too soon, eBay unreachable, disconnected, auction, a
  stranger's listing, the rate limit, and that no create, revise or end is
  ever sent by it.
- `test_a_lost_auction_is_found_among_the_newest_listings.py` covers the
  auction walk: newest first, found on a later page, absent only past the
  moment the create went out with the page in order, the clock slack, a
  list out of order, more new listings than it reads, and eBay unreachable.
- `test_added_photos_are_attached_by_the_server.py` checks the `attached`
  flag.
- `tokensDialogNamesWhatEachPackBuys.test.jsx` checks that a store build says
  nothing about buying.
- `test_every_ai_route_passes_the_gate.py` walks every route.
- `test_two_sellers_cannot_reach_each_others_work.py` covers user isolation.
- `test_a_painting_is_never_cut_into.py` draws each room scene's sensor
  grain from the photo itself. It used Pillow's unseeded generator, so a
  scene's grain, and whether the two-pictures test passed, depended on how
  many photos earlier tests had made: that test failed in CI's 4-worker
  run. Measured over many draws, it showed two real weaknesses in the art
  border, both fixed. A second picture is now followed a few edge levels
  higher when grain leaves it ragged. A side of the outline is no longer
  left on a corner guess inside the frame (five pinned draws that cut 1–3%
  off a frame). New refusals check that a vase, a bust or a table lamp
  beside a picture still keeps the photo as shot.

The tests added in the final pass were run against the code before each fix
and fail there. The package reviews ran the same check on their packages'
tests. The Check again client tests were checked the same way: against the
four client files as they were before, 18 of the first 20 fail; the 2 that
pass guard what was already right (no key for a guest or a draft save, no
Check again on a live listing). The 21st, added when a reread found that a
kept key could swallow a later edit, fails on the code before that fix.
All 23 auction tests (PB-03) fail on the code before it. Of the art-border
tests added, the six that pin a fix (the two-pictures scene and the five
pinned draws) fail on the code before it; the three refusals pass on both,
which is what a refusal guard should do. No performance
figures are claimed. Nothing was benchmarked on a device (CP-12 below).

Marketplace safety: no real seller listing was created, changed or ended.
eBay, Etsy and Depop are mocked in every test and phone leg.

## Remaining limitations

### Engineering, open

- **What Check again cannot settle (PB-02, PB-12 are fixed; these are
  what is left around them).**
  - An auction is looked for among the seller's newest active listings
    (PB-03). If more than 200 listings went up since the publish, or eBay's
    list doesn't come back newest first, the answer stays "can't tell". What
    eBay does with an auction's SKU is from its documentation and still
    needs the sandbox (owner item 25).
  - The lookup asks the eBay account connected now. A seller who switches
    accounts while a publish is in doubt is checked against the new one.
    The publish path has the same limit.
  - A listing found on eBay is recorded as it stands. Edits made after the
    lost publish are not pushed to eBay by the check, the same as the
    publish path's own adoption (PB-08).
  - The settle window (`SETTLE_WINDOW_S`, 120 s) and eBay's not-found codes
    still need confirming against the eBay sandbox (owner question in
    PB-08).
- **Etsy/Depop ledgers (PB-06), relist clones (PB-09), relist double-submit
  (PB-10).** Etsy and Depop should stay switched off
  (`MARKETPLACES_ENABLED`, production: eBay only) until PB-06 is done.
- **Bulk publish runs on the phone (PB-04).** It publishes a click-time
  snapshot and stops if the app is closed. LAUNCH_CHECKLIST.md keeps this
  open.
- **System-browser marketplace sign-in (OA-01, CP-16, OA-05; P0/P1).** The
  server already supports `return=link` and the app's link
  `com.thryftshop.app://connect`. The client still connects inside its own
  webview. Moving it means a client change plus a device test, and the brief
  says not to break eBay sign-in, so it was not switched blind.
- **Single uploads after a restart or reload (NL-04, NL-05, NL-07).** A
  paused single upload is not resumed after a server restart. Its job id is
  stored late. The staged pile lives only in the screen.
- **Listing video in the native shells (ME-07).** Very likely does not play
  in the app. Needs the media-ticket URL and a device check.
- **Performance on large stores (CP-12, CP-13).** Manage and List mount every
  card. Not measured on a device.
- **Editor bar height on small phones (ED-06), z-index scale (SH-18), and
  the rest of the P2/P3 list** in the table below.
- **Phone legs are not in CI (SH-21, DA-22).** They run with `npm run phone`.
- **One leg fails, before and after this work.** In `shell`, on the iPhone
  and Android sizes, closing a listing brings the list back about 68px off.
  Scroll position is restored, but not to the pixel. The same leg fails on
  the code from before this work.

### Needs the owner

These need a credential, a console, legal approval, a marketplace account or
a decision. **None of them is marked done.**

**Contact and legal**

1. Confirm `support@thryftshop.com` receives mail (NB-01). Confirm the legal
   identity in the policies.
2. Legal review of the privacy policy and deletion page (AI-03, NB-02),
   including retention periods and the AI providers' retention.
3. Decide on address enumeration at sign-up (AU-08). Fonts are loaded from
   Google: self-host them or name Google in the policy (AI-13).

**Store accounts and builds**

4. Apple Developer Program membership, the App Store Connect record, an API
   key and the GitHub secrets (`MOBILE.md`). The first TestFlight run must
   show Xcode 26 or later.
5. Google Play account and the upload keystore secrets. A personal account
   needs 12 testers for 14 days.
6. Play Data Safety answers, including ML Kit's, from Google's disclosure
   page (NB-03).
7. Signed IPA and AAB. CI builds both unsigned on every push. Signed builds
   need items 4 and 5.
8. Store listings: screenshots from a real device, the review account, a
   reachable phone number for Apple, and US-only availability.

**Review account**

9. A dedicated account with sample drafts. Decide whether it is connected to
   an eBay seller. If not, give a screen recording of connect-and-publish.

**Billing**

10. Keep the first store builds without purchases (the default), or build to
    sell and accept store billing rules. Web pricing and entitlements were
    not changed.

**AI and abuse**

11. Decide whether an anonymous manual upload is allowed or needs login
    (AI-04).
12. Set per-account storage limits (ME-11).

**Infrastructure** (irreversible, or production)

13. Run a restore drill (IN-04).
14. Extend the Fly volume (IN-13).
15. Decide on swap (IN-05).
16. Provide the production schema diff for the Alembic cutover (IN-11).
17. Approve running the container as a non-root user (IN-17).
18. Choose the retention for originals (PS-17).
19. Server settings in `backend/config.py`:
    - Roll out private media: deploy with `MEDIA_ACCESS_MODE=report` (the
      default), ship app builds, read the "would refuse" log lines, then set
      `enforce`.
    - Leave `NATIVE_TOKEN_SALES` empty while the store builds sell nothing.
    - Decide on `EBAY_ONE_LOGIN_PER_STORE` (CO-02).
    - Approve, change or decline the commented-out `kill_timeout` proposal
      in `fly.toml` (`docs/RUNBOOK.md`).

**Device checks** (a real iPhone and Android phone)

20. eBay connect end to end, including 2FA, then narrow `*.ebay.com` (NB-09).
21. Etsy connect with `www.etsy.com` only, if Etsy will be on.
22. Android backup is off (NB-06). Cold-start splash (NB-16). Themed icon
    (NB-07). Shelf-scan clip not kept (NB-08).
23. iOS library pick shows no prompt (NB-17). Listing video plays (ME-07).
24. The checklist in `MOBILE.md` → "Smoke test on a device".

**eBay** (a sandbox seller account; never a real seller's)

25. Confirm against the sandbox what the publish recovery takes from eBay's
    documentation: an auction create (AddItem) is accepted with the SKU; the
    active list sorted `StartTimeDescending` returns each listing's SKU and
    start time; GetItem returns an auction's SKU to the store sync; and the
    settle window and not-found codes (PB-02, PB-03, PB-08). `MOBILE.md`
    lists the steps.
26. Move off eBay's Trading API (PB-13). eBay retires every Trading call
    by June 30, 2027, so publishing, editing, the store sync and offers stop
    working then unless the app has moved. The plan is written: "Plan:
    moving off eBay's Trading API" below. The owner's part comes first:
    add the new scopes (`sell.listing` and others) to the keysets, apply
    for `commerce.message`, and authorize production test listings if the
    sandbox doesn't serve the Listing API. How sellers are asked to
    reconnect is decided: the owner approved the prompt as built (below)
    on 2026-12-31.
    The new client is built and tested against eBay's published schema.
    Its reads and the pre-publish check can run in shadow beside
    Trading's, comparing the answers without using them, but that takes
    three steps, in order: set `EBAY_LISTING_API_SCOPES=on` once the
    keysets carry the scopes (before then, a connect asking for them would
    fail eBay's consent screen for every seller); sellers reconnect, which
    the app then asks each connected seller to do once; then
    set `EBAY_LISTING_API_SHADOW=all` for the reads, or a list of them,
    and add `check` (`all,check`) for the pre-publish check. The check is
    a `createListing` that asks eBay to create nothing, so it is turned on
    by name, not by `all`. Ending, editing and publishing can then move to
    the new API, one at a time: `EBAY_LISTING_API_WRITES=end`, then
    `end,edit`, once the `listing` read in shadow agrees (that shows the
    new API knows each listing by the item id the app stores), then
    `end,edit,publish` once the `find` read agrees too. Anything the new
    API refuses or can't be asked goes to Trading as before. Each is an
    environment change and goes back the same way. The rest of the move
    waits on the owner's part.

## Plan: moving off eBay's Trading API (PB-13)

Written December 21, 2026, at the owner's request. What has been built
since is under "Built so far". The eBay facts come from eBay's developer
pages and its
Listing API schema (`listing.graphqls`), read that day; the sources are at
the end. Where eBay doesn't say, the plan says so and names the check that
settles it.

### What eBay is retiring

- eBay's Q4 2026 developer newsletter says all Trading API calls "are in
  the process of being deprecated and being decommissioned by June 30,
  2027".
- Seven of the 13 Trading calls the app makes carry that date on their own
  reference page: AddFixedPriceItem, AddItem, VerifyAddFixedPriceItem,
  VerifyAddItem, ReviseFixedPriceItem, ReviseItem and EndItem. GetItem,
  GetMyeBaySelling, GetBestOffers, GetStore, GetMyMessages and
  ReviseMyMessages have no notice of their own yet. The plan treats all 13
  as gone on June 30, 2027. The app does not call GetSellerList.
- Not affected:
  - The app already sends OAuth user tokens to Trading
    (`X-EBAY-API-IAF-TOKEN`), not Auth'n'Auth tokens, which eBay is also
    retiring.
  - Its other eBay APIs are the modern ones: Account, Inventory locations,
    Marketing, Negotiation, Taxonomy, Media, Notification, Message and
    Browse.
- Every eBay call is made by the server. The iOS and Android apps never
  call eBay, so the move needs no new store build as long as the app's own
  API keeps its shape.

### Each feature and where it moves

| Feature | Trading call now | Code | Moves to | Open |
|---|---|---|---|---|
| Publish | AddFixedPriceItem, AddItem | `ebay_trading.create_listing`, `build_add_item`; `listing_sync.create_on_ebay` | Listing API `createListing`, `listingTerms.listingFormat` FIXED_PRICE or AUCTION | photo links, eBay International Shipping |
| Pre-publish check | VerifyAddFixedPriceItem, VerifyAddItem | `verify_listing`; `listing_sync.verifier` | `createListing` with `options.operationMode` VALIDATE | — |
| Edit | ReviseFixedPriceItem, ReviseItem | `revise_listing`, `build_revise_item` | `updateListing` | listings made outside the app |
| End | EndItem | `end_listing` | `endListing` with an `endListingReason` (NOT_AVAILABLE) | — |
| One listing, its status | GetItem | `get_listing`, `listing_status` | `sellerListings`, one listing id per call | eBay says it lacks some GetItem fields |
| Find a publish that may have landed (Check again, PB-02, PB-03) | GetItem by SKU; GetMyeBaySelling newest first | `find_by_sku`, `find_recent_by_sku`, `find_created` | `sellerListingSearch` with the `skus` filter, both formats | how soon a new listing shows up |
| Store sync | GetMyeBaySelling Active, Unsold, Sold | `active_listing_ids`, `unsold_listing_ids`, `sold_sales` | `sellerListingSearch` (active, ended); the price a buyer paid from the `orders` query | eBay's guide doesn't map SoldList |
| Grid numbers | GetMyeBaySelling Active | `active_listing_counts` | Bids and offers: not found yet. Watchers: the schema sorts by watch count but returns no count | the grid may lose watchers |
| Best Offers waiting | GetBestOffers | `pending_offers`, `all_pending_offers` | `sellerNegotiationHistory` | — |
| Store shelves | GetStore | `store_categories` | Stores API `getStoreCategories` | its scope |
| eBay messages | GetMyMessages, ReviseMyMessages | `my_messages`, `mark_messages_read` | Message API, already written in `services/ebay_messages.py` behind `EBAY_MESSAGING_ENABLED` | eBay's approval of `commerce.message` |

### What eBay's schema settles

- **New OAuth scopes, so every seller reconnects once.**
  - `createListing`, `updateListing`, `endListing` and `relistListing`
    require `https://api.ebay.com/oauth/api_scope/sell.listing`.
    `sellerListings` and `sellerListingSearch` take `sell.listing.read` or
    `sell.listing`. `sellerNegotiationHistory` takes `sell.offer.read` or
    `sell.offer`, and `orders` takes `sell.order.read` or `sell.order`. The
    app requests none of these today.
  - A token refresh keeps the scopes the seller first granted
    (`ebay_auth.refresh_access_token` leaves `scope` out on purpose). So
    each connected seller has to reconnect eBay before any new call works
    for them.
  - Asking for a scope the keyset hasn't been granted fails the whole
    consent screen. That is why `commerce.message` sits behind a flag. The
    new scopes go into the connect flow only after the owner has confirmed
    them on the keyset.
- **Duplicate protection fits what the app already does.**
  - `createListing` requires an `idempotencyKey`. It "must be 32
    characters long, contain only hexadecimal characters (0–9 and A–F), and
    be unique for the seller across all eBay marketplaces". That is exactly
    the UUID the app already derives from each listing's key (the md5 of
    `qf-<id>`), so a resend of the same publish carries the same key.
  - With `inventoryTrackingBySku` left at its default (true), "The SKU must
    be unique across active listings and cannot be reused until the
    existing listing has ended". That holds for auctions and fixed price
    alike. eBay's guide gives the refusal: `LSTNG_SKU_IN_USE`.
  - One lookup, `sellerListingSearch` by SKU, replaces both GetItem by SKU
    and the newest-first walk PB-03 added.
- **Every field the publish sends today has a place.**
  - Photos: `product.imageUrls`, HTTPS, up to 24. The app's own photo
    links are accepted: "Either all eBay Picture Services (EPS) or all
    self-hosted picture URLs may be used in this array, but not a
    combination of both". An imported listing's stored photo links can
    be such a mix: eBay doesn't always copy a picture onto its servers,
    and the store sync reads back what it holds. The new client refuses a
    mix before sending anything, so the publish now sends such a listing's
    working copies instead, all from the app (built, below). One video:
    `product.videoIds`.
  - Store shelf: `product.categories.storePrimaryCategoryId`.
  - Condition and condition descriptors. Item specifics: `product.aspects`,
    sent whole, as the app already does.
  - Auction start, reserve and Buy It Now prices. Best Offer with
    auto-accept and auto-decline.
  - GTC: fixed price must be GTC.
  - Business policy ids and item location.
  - Package weight and dimensions: `fulfillmentTerms.packageSpecifications`.
    The weight is whole pounds and whole ounces, so the client rounds up to
    the next ounce (Trading took tenths). Rounding down would under-declare
    the postage.
  - eBay International Shipping needs no flag: "eIS is an account-level
    setting ... If the seller's account is opted into this feature, no
    boolean flag needs to be set in the listing". The app's international
    shipping switch, which sends `GlobalShipping` on Trading, has nothing
    to send on the new API; the seller's eBay account decides.
- **Errors come back in an HTTP 200, as a typed result.** For example
  `CreateListingSuccess`, or `CreateListingValidationError` with
  `violations[].violationCode` and `inputPath`. The client branches on the
  type and the code, never on the message.
- **Inventory API listings can't be edited or ended this way**
  (`LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE`). Trading can't edit them today
  either, so nothing is lost.

### Still unknown (a one-week spike settles 1 to 8)

1. Whether eBay's sandbox serves the Listing API, and at what address. None
   of the pages read say. If it doesn't, the write tests need a test
   account and disposable listings on production, which only the owner can
   authorize.
2. Whether `listingId` is the same number as Trading's ItemID. The schema
   calls it permanent for the life of the listing. If it isn't the same,
   every stored item id needs mapping before the switch.
3. Whether `updateListing` and `endListing` accept listings created in
   Seller Hub or another tool. eBay's guide says the GraphQL APIs work
   "only for listings that were created through the Trading API", and the
   app edits listings it didn't create.
4. What `createListing` answers when the same `idempotencyKey` comes
   twice, and whether `LSTNG_SKU_IN_USE` names the listing already there.
   The recovery must work even if neither does: look the SKU up.
5. How soon a new listing appears in `sellerListingSearch`. That sets
   `SETTLE_WINDOW_S`.
6. Which `orders` fields carry the price the buyer actually paid.
7. Call limits per operation. eBay's limits page refused automated reads.
8. Watcher, bid and Best Offer counts for the grid. A listing in the
   schema has no watcher count (found building step 3).
9. What the Listing API answers where Trading answers error 240 (found
   building step 4). The refused-publish diagnosis reads Trading's 240 by
   number to tell a held account from a listing's wording, and none of
   the pages read give the Listing API's equivalent. The check's shadow
   tallies the pairs ("240 -> ...") as it runs; a test account can't
   easily be put on hold to settle it sooner.

### Owner decisions and actions

1. Confirm GraphQL access. Then add `sell.listing`, `sell.listing.read`,
   `sell.offer.read`, `sell.order.read` and `sell.stores` (each
   `https://api.ebay.com/oauth/api_scope/<name>`) to the production and
   sandbox keysets in eBay's developer portal. Then set
   `EBAY_LISTING_API_SCOPES=on`: the connect flow asks for them only from
   then on.
2. Apply now for `commerce.message` if the eBay messages inbox should keep
   working after June 30, 2027.
3. Decide how sellers are asked to reconnect. Recommended: a banner from
   the first release that has the new client, with the old path working
   until the cutover. Built that way (the reconnect prompt, below), and it
   shows nothing until `EBAY_LISTING_API_SCOPES` is on. Decided: the owner
   approved its words and the week "Not now" waits on 2026-12-31.
4. If the sandbox doesn't serve the Listing API: authorize a test account
   and disposable listings on production, or accept less write testing.
5. Decide when. Recommended: after the mobile launch, as a server-only
   release, with every switch flipped well before June 30, 2027.

### How it is built

- **A new client.** `services/ebay_listing_api.py` keeps the same function
  names, return shapes and errors as `ebay_trading` (`TradingError`,
  `UnknownOutcome`, the unreachable and rate-limit errors). So
  `listing_sync`, `ebay_provider`, `preflight` and `main` don't change
  shape.
- **One switch per operation.** Each is set in config and can be turned
  back without a deploy. A seller who hasn't reconnected stays on Trading
  until June 30, 2027. The app records which scope set each seller
  connected with, so it knows who can use the new calls and who to ask,
  and asks them (the reconnect prompt).
  Built for the reads (step 3) and the check (step 4):
  `EBAY_LISTING_API_SHADOW`, by name, and `ebay_accounts.granted_scopes`.
  For end, edit and publish (steps 5 and 6): `EBAY_LISTING_API_WRITES`.
- **Order of work:**
  1. Spike, against the sandbox or an owner-authorized test account:
     unknowns 1 to 8 above. Unknown 9 comes from the check's shadow.
  2. The client, its error mapping, GraphQL fakes for the tests, the
     connect flow with the new scopes, and the reconnect prompt. The client
     and the connect flow's scopes are done (below), the scopes behind a
     switch that waits on owner action 1. So is the prompt, which shows
     nothing until that switch is on.
  3. Reads, in shadow first. Both APIs are asked, Trading's answer is used,
     and differences are logged until there are none: ids and field names
     only, no buyer data. Covers find by SKU, one listing, the store sync,
     shelves and offers. Built, and off (below).
  4. The pre-publish check. VALIDATE creates nothing, so it is the first
     write. Built in shadow, and off (below). Moving it waits on unknown
     9. Publish on the new API falls back to Trading when refused (step
     6), so a refusal the seller sees still comes from Trading, and the
     240 diagnosis still reads Trading's check. The check moves when
     publish stops falling back.
  5. End, then edit. Built, and off (below). Turn on `end` first, then
     `edit`, each once the `listing` read in shadow agrees (unknown 2).
  6. Publish, last. The publish-ledger contract tests run against both
     clients first, so the switch can't pass by losing a check: no blind
     republish, Check again, adopting a duplicate, an edit under a new key.
     Built, and off (below). Turn on `publish` last, once the `find` read
     in shadow agrees.
  7. Messages, once eBay approves `commerce.message`.
  8. Remove the Trading client once every switch has run on the new API
     for two weeks without a fallback.
- **Size.** `ebay_trading.py` is 2,494 lines, and 212 backend test files
  reference it or its XML.
- **Built so far: the client (step 2), its reads in shadow (step 3), the
  pre-publish check in shadow (step 4), end and edit behind a switch
  (step 5), publish behind the same switch (step 6), the reconnect
  prompt, and photos sent from one host.**
  - `services/ebay_listing_api.py` has `create_listing`,
    `verify_listing`, `revise_listing`, `end_listing`, `find_by_sku`,
    `find_created`, `item_id_for_sku` and `item_id_for_created`. Each
    takes the same arguments as its `ebay_trading` namesake and returns
    the same thing or raises the same error. A write whose answer never
    came back is `UnknownOutcome`, a refusal is `TradingError` with eBay's
    violation as the message, and a create refused as `LSTNG_SKU_IN_USE`
    is `AlreadyListedError`, so the duplicate recovery in `create_on_ebay`
    works unchanged.
  - The listing content comes from the same code as the Trading create.
    Item specifics and the Best Offer limits moved into two shared helpers
    in `ebay_trading` (`aspect_groups`, `best_offer_amounts`), and a test
    compares each field the two creates send for the same listing.
  - Auctions carry the SKU too, so one lookup (`sellerListingSearch` by
    SKU, across active, scheduled and ended listings) finds either format.
    PB-03's newest-first walk isn't needed on the new API.
  - The writes are called through the switch of steps 5 and 6. The
    endpoint is
    `EBAY_GRAPHQL_URL`: eBay's production address by default, and unset in
    the sandbox until eBay's sandbox address is known (unknown 1). Unset,
    the client sends nothing and says so.
  - Tests: `test_listing_api_client.py` (87) runs the client against
    fakes. `test_listing_api_client_schema.py` (77) checks every request
    it can build against eBay's published schema, cut down in
    `tests/data/ebay_listing_api.graphqls`, using graphql-core (a test-only
    dependency, in the CI smoke job). It also feeds the client answers
    produced by running its own requests against that schema, and checks
    the scopes eBay puts on each operation. No request has been sent to
    eBay.
  - Step 3, the reads, are built and run in shadow:
    - The client reads one listing (`sellerListings`), the active and
      ended lists (`sellerListingSearch`), sales (`orders`), pending
      offers (`sellerNegotiationHistory`) and store shelves (the Stores
      API's `getStoreCategories`, which is REST). Each returns what its
      `ebay_trading` namesake returns.
    - `services/listing_shadow.py` asks the newer API after each Trading
      read and compares the two answers on a background thread. That
      covers the publish recovery's find by SKU, one listing, the status
      sweep, the store sync's active, unsold and sold lists, offers and
      shelves. The caller gets Trading's answer whatever happens; nothing
      the second read does reaches it.
    - Logged: listing ids and field names, never values ("listing 123:
      differs in price, quantity"). The order and offer requests ask for
      no buyer fields at all. Per read, `/api/admin/diagnostics` shows
      under `listing_api_shadow` how many were compared, agreed, differed,
      failed and were skipped, and the latest difference.
    - Off three ways. `EBAY_LISTING_API_SHADOW` names no reads by
      default. A read runs only for a connection that asked for its
      scope, and none has. `EBAY_LISTING_API_SCOPES`, which makes the
      connect flow ask, is off. Once on, `EBAY_LISTING_API_SHADOW_PER_MINUTE`
      (30 by default) caps the extra calls a minute for all reads
      together, and a token eBay refuses for a scope is not asked again.
    - The connect flow records the scopes it asked for in
      `ebay_accounts.granted_scopes`, a new column added on boot (and
      Alembic revision `a3d6f1c8e902`). eBay's
      token answer names no scopes and a refresh keeps what was first
      granted, so the request is the record. A connection made before
      this has none recorded and is treated as having none of the new
      scopes. Disconnecting clears it.
    - Two Trading fields have no place on the new APIs: the watcher count
      (unknown 8) and the shelf name on a listing, which the shelves read
      has instead. Neither is compared.
    - The comparison is meant to settle unknown 6 and smaller questions
      the schema leaves open: whether `quantityAvailable` is what is left
      to sell, which image addresses come back, whether the 60-day windows
      the new lists use hold what Trading's do, and how offer statuses
      line up.
    - Not shadowed: the per-listing offer lookup (the account-wide one
      replaces it on the new API) and messages.
    - Tests: `test_listing_api_reads_in_shadow.py` (37) covers the
      switches, the scopes, the cap, a refused token, failures that stay
      in the shadow, a real call site keeping Trading's answer, and logs
      that carry names but no values. `test_listing_api_client_schema.py`
      checks each read's request against eBay's schema and reads back
      answers produced from it, and checks each read's scopes against
      eBay's. No request has been sent to eBay.
  - Step 4, the pre-publish check, is built and runs in shadow:
    - Trading's Verify call runs in two places: the diagnosis of a publish
      eBay refused with error 240, which re-puts the listing several ways
      (plain wording, without photos, without or on other policies), and
      "Ask eBay why". After each of those calls, `listing_sync.verifier`
      hands the same listing and arguments to `listing_shadow.check`,
      which asks the Listing API's `createListing` with `operationMode`
      VALIDATE in the background.
    - The caller gets Trading's verdict, the same exception, whatever the
      Listing API says. A test runs the 240 diagnosis with the check on
      and the Listing API accepting everything: the seller is told the
      same thing, and each probe was asked of both APIs.
    - Compared: the verdict, accepted or refused. The codes are tallied in
      pairs under `check_codes` in the admin diagnostics ("240 ->
      LSTNG_..."), since a number and a name never match. A side with no
      verdict isn't compared: Trading unreachable, rate limited or refusing
      before it sent, or the new client refusing to send (photos from two
      hosts), its request rejected, or the token lacking the scope.
    - The check sends no SKU and a fresh idempotency key, so it can't
      collide with the listing it checks. eBay's schema defaults
      `operationMode` to EXECUTE, so a check that lost its VALIDATE would
      create a real listing. The schema test catches a misspelled field.
      At run time, if eBay ever answers a check with a created listing,
      the check shadow stops in that process until it restarts, and the
      listing id is logged as an error and shown under `check_stopped`, so
      it can be ended.
    - The switch is `check` in `EBAY_LISTING_API_SHADOW`. `all` still means
      the reads only, so an owner who turned the reads on doesn't get the
      check without choosing it. It runs only for connections that asked
      for `sell.listing` (eBay puts that scope alone on `createListing`),
      under the same per-minute cap as the reads.
    - Logged: the app's listing id, which probe, and codes. Never the
      title or description.
    - Tests: `test_listing_api_check_in_shadow.py` (34) covers the switch,
      the scope, the verdicts and the code pairs, answers that are no
      verdict, the same question probe by probe, a copy of the listing for
      the worker, the unchanged diagnosis, the stop, and logs without
      content. The client marks eBay's refusals (`Refused`) apart from
      requests it never sent (`NotSent`) and a check that created a
      listing (`CheckCreatedListing`); each is still a `TradingError`.
  - Step 5, end and edit, are built behind a switch:
    - A write can't run in shadow: ending a listing twice, or editing it
      twice, to compare is not harmless. So `services/listing_api_route.py`
      is a switch, and when it sends a write to the Listing API, that
      answer is the one the app uses. `listing_sync.end` and
      `listing_sync.push_edit` call it with the Trading call they made
      before.
    - Who moves: a write named in `EBAY_LISTING_API_WRITES` (`end`,
      `edit`; empty by default, and there is no `all`), for a seller whose
      connection asked for `sell.listing`. Everyone else stays on Trading.
      An edit moves only if every field it changes is one the Listing
      API's update sends. Today that is every field Trading's revise
      sends, and a test fails if the two lists part.
    - Falls back to Trading when nothing happened on eBay: the Listing API
      refused, the request was never sent (photos on two hosts that
      couldn't all be gathered here, no endpoint), eBay couldn't be reached before sending, it asked to
      wait, or it refused the token (which is then kept on Trading). The
      seller gets Trading's answer, whose messages are written for
      Trading's codes. That covers unknown 3 as well: a listing the new
      API won't touch (eBay names `LSTNG_INVENTORY_LISTINGS_NOT_EDITABLE`
      for listings made with the Inventory API) is ended or edited on
      Trading, and tallied.
    - Never falls back when the answer was lost after sending, or the
      failure is one the client doesn't raise on purpose: the caller gets
      `UnknownOutcome`, as from Trading today. A lost end is then checked
      by `listing_sync.end`'s status lookup, as before; a lost edit tells
      the seller to check. The client now also treats an end or edit
      answered with a type outside eBay's schema as unknown, not done.
    - Counted per write in `/api/admin/diagnostics` under
      `listing_api_writes`: made on the Listing API; a fallback (Trading
      made what the Listing API didn't); both failed (almost always a
      seller's mistake eBay refuses either way, so it isn't a fallback);
      unknown; kept on Trading. Beside them, what the Listing API said
      each time Trading was asked instead ("Refused LSTNG_... -> made on
      Trading"), and the latest fallback by item id. Step 8's "two weeks
      without a fallback" reads the fallback count.
    - Before Trading goes (step 8), the fallback tally shows which
      listings still need it. Listings made with the Inventory API will
      need that API, which eBay is keeping, not the Listing API.
    - Logged: item ids, which API, error classes and codes. Never the
      listing's content or the token.
    - Tests: `test_listing_api_writes.py` (33) covers the switch, the
      scope, the Listing API's answer used alone, each kind of "nothing
      happened" going to Trading, a write both refuse, a refused token,
      lost answers never sent again (and a lost end still checked), an
      edit the update can't carry, the tally and its bound, and logs
      without content. Removing any one of those rules fails a test.
  - Step 6, publish, is built behind the same switch:
    - `listing_sync.create_on_ebay` publishes through
      `services/listing_api_route.py` when `EBAY_LISTING_API_WRITES` names
      `publish`, for a connection that asked for `sell.listing` (which
      eBay also takes for the lookup below). The create goes out under the
      same idempotency key and SKU on either API, so the ledger, the
      duplicate check and Check again work the same.
    - A create the new API refused, never sent, or couldn't reach eBay
      with goes to Trading under the same key, as for end and edit.
      "Already listed" (`LSTNG_SKU_IN_USE`) is never sent to Trading: it
      is adopted, because on Trading an auction's SKU isn't checked for
      duplicates. A lost answer is never sent again on either API. The
      client now also reads a success with no listing id, or an answer
      type outside eBay's schema, as a lost answer, not a refusal: a
      refusal would let the seller publish again.
    - Finding a lost publish: the ledger's lookup and the two lookups
      inside `create_on_ebay` (after "already listed" with no item named,
      and after a lost answer) now ask the new API as well as Trading,
      whenever the seller's connection can and its endpoint is set. That
      holds whether or not the switch is on, so turning `publish` back
      off can't strand a create made while it was on. Found by either is
      found. Absent only when both say so; if the new API can't answer,
      the publish stays unsent and the seller is told to check again.
      Nothing yet shows Trading's lookups can find a listing the new API
      made, and the contract tests assume they can't.
    - The contract tests, `test_the_publish_contract_holds_on_both_apis.py`
      (23), run the ledger's cases through the real publish and Check again
      routes, once on Trading and once on the new API faked at its GraphQL
      transport with Trading's lookups blind: a lost create isn't sent
      again while eBay can't say; one eBay made is found at once or by
      Check again; an absence counts only past the settle window; "already
      listed" adopts the named or found listing, or refuses without
      resending; an edit after the create landed goes out as an edit. On
      the new API alone: a refused create goes to Trading under the same
      SKU, a lost one never does, an absence the new API can't confirm
      keeps the publish unsent, a create lost with the switch on is still
      found after it is turned off, and a seller who hasn't reconnected
      publishes on Trading. Removing any one of those rules fails a test.
    - The admin diagnostics count publishes like end and edit, and add
      `lookups`: how many asked the new API, found a listing only there,
      or held a publish back because it couldn't confirm an absence.
  - The reconnect prompt (owner decision 3, built as recommended; its
    words and its 7-day "Not now" approved by the owner on 2026-12-31):
    - Once `EBAY_LISTING_API_SCOPES` is on, `/api/ebay/status` marks each
      connected seller whose connection was made without every one of the
      new scopes (`reconnect_needed`), with eBay's date (`reconnect_by`,
      2027-06-30). Nobody is marked while the switch is off, when eBay
      can't be connected (OAuth not configured), or once they have
      reconnected: the connect records what it asked for, and that clears
      the mark.
    - The app shows those sellers a banner under the app bar, on every
      screen but an open listing: eBay is retiring the connection the app
      uses to publish, edit and end their listings; reconnect once before
      June 30, 2027 so they keep working; nothing on their listings
      changes; and, when the app knows it, the eBay account to sign in as,
      because eBay connects whichever account the browser is signed in to.
      Reconnect eBay starts the same connect flow as Connect eBay, on the
      web and in the app. "Not now" puts the banner off for 7 days on that
      device, for that seller only. Settings' eBay section says the same,
      with no "Not now", and its account line reads "Reconnect before June
      30, 2027 to keep listing."
    - The admin diagnostics add `ebay_reconnect`: connected sellers, how
      many connected with every new scope, whether the connect flow asks
      for them, and the date. Counts only.
    - Tests: `test_sellers_are_asked_to_reconnect_ebay_once.py` (20) and
      `ebayReconnectAsksOnceAndCanWait.test.jsx` (14), plus the sign-out
      test checking the two fields are cleared. Checked in Chromium at
      390px and 1280px, and at the 200% text size: nothing scrolls
      sideways, and the phone's buttons are 44px tall with a 48px tap area.
    - Not yet: a real phone.
  - Photos from one host:
    - An imported listing's edit or relist used to send its stored photo
      links whenever its working copies weren't on the server's disk. Those
      links can mix eBay's servers and the app's, which the new client
      refuses before sending, so the write stayed on Trading.
    - Now, when an edit that changes photos, or a relist, would send a
      mix, the seller's working copies go instead, all from the app, in
      the listing's order. Copies the reclaim pass moved to R2 are pulled
      back. A listing never opened in the editor has its photos copied in,
      as opening it would, and keeps them. Trading gets the same photos.
    - When any one photo can't be had, the links go as they were, never a
      photo short: Trading takes them, the new client refuses them before
      sending, and the write stays on Trading, logged ("couldn't all be
      gathered here"). Links all on one host, and edits that don't change
      photos, are untouched.
    - Tests: `test_an_imported_listing_sends_its_photos_from_one_host.py`
      (18), including the edit made by the new client end to end with its
      switch on.
  - Not built: moving any read or the check over. The check moves once
    unknown 9 is settled and publish stops falling back to Trading.
  - Not built: setting a video eBay refuses aside on an edit. Trading's
    revise does that since `main`'s 3b79960 (the rest of the edit goes
    without the video, which stays queued); the Listing API's update
    doesn't yet, so such an edit falls back to Trading, which does. Needed
    before the Trading code goes (step 8).
- **Suggested dates.**
  - Spike and owner actions by January 31, 2027.
  - Reads switched by the end of March.
  - Writes by the end of April.
  - Trading removed by June 1, leaving a month before June 30.

### Sources (read December 21, 2026)

- https://developer.ebay.com/updates/newsletter/q4_2026
- https://developer.ebay.com/develop/guides/sell/modern-apis-migration-guide
- https://developer.ebay.com/develop/guides/sell/listing-creation
- https://developer.ebay.com/develop/api/sell/listing and its schema,
  https://developer.ebay.com/develop/api/spec/listing.graphqls
- The Trading reference pages,
  `https://developer.ebay.com/devzone/xml/docs/reference/ebay/<Call>.html`
- eBay's API deprecation status page and call-limits page refused
  automated reads.

## Release checklist

- [x] Mobile layout, accessibility and the design system across every tab
      (phone legs, tripwire tests)
- [x] Save states that never claim a save the server didn't make
- [x] Unknown publish outcomes shown as unknown in the grid and the editor;
      no automatic or suggested republish
- [x] AI consent per account, versioned, withdrawable, enforced by the
      server; manual path without AI
- [x] Password reset and change; Keychain/Keystore tokens; log-out clears
      the device
- [x] Account deletion and the public deletion page
- [x] Per-owner media access built; metadata stripped
- [ ] `MEDIA_ACCESS_MODE=enforce` rolled out (owner item 19)
- [x] Android: no backup and reviewed hosts (tests). As measured from the
      CI-built bundle in the native audit:
      - targetSdk 36;
      - no native libraries, so 16 KB pages need nothing;
      - no camera or media permissions; picking goes through the system
        picker;
      - back goes through AndroidX's dispatcher, which predictive back
        supports;
      - Capacitor 8 system bars with safe-area insets for edge-to-edge.
- [x] iOS: Xcode 26 floor in CI
- [x] Store builds sell nothing and say nothing about buying
- [x] One support address in the app, the legal pages and the docs
- [x] MOBILE.md, docs/APP_STORE.md and LAUNCH_CHECKLIST.md brought up to date
- [ ] Owner items 1–19 above
- [ ] Device checks 20–24 above
- [ ] eBay sandbox checks, item 25 above
- [x] A plan for moving off eBay's Trading API (PB-13)
- [x] The new eBay client, tested but not wired in (PB-13)
- [x] The new client's reads, in shadow behind switches that are off (PB-13)
- [x] The pre-publish check on the new client, in shadow behind a switch that is off (PB-13)
- [x] Ending and editing on the new client, behind a switch that is off (PB-13)
- [x] Publishing on the new client behind the same switch, with the publish-ledger contract tests run against both clients (PB-13)
- [x] Asking each connected seller to reconnect eBay once, shown only once the new scopes are asked for (PB-13)
- [x] An imported listing's photos sent from one host when its stored links mix eBay's and the app's, so the new client can make the edit (PB-13)
- [x] The reconnect prompt's words and its 7-day "Not now" approved by the owner (PB-13, owner decision 3; 2026-12-31)
- [ ] The move itself, and the owner's part of it, item 26 above
- [x] Publish reconcile route and Check again (PB-02, PB-12)
- [x] A lost auction is found without sending anything (PB-03; sandbox
      confirmation is item 25)
- [ ] System-browser marketplace sign-in (OA-01)
- [ ] Signed IPA/AAB uploaded to TestFlight and Play internal testing
- [ ] Store review submitted (owner, after the above)

## Findings

Every finding, most severe first. "Remediation" is what was done, with the
package or commit, or, for anything not fixed, what remains. "Files
modified" names the main files; the commits have the full list.

| ID | Sev | Finding | Status | Remediation, or what remains | Files modified |
|---|---|---|---|---|---|
| AI-01 | P0 | Every upload sends the photos to Anthropic with no server-side consent, login, charge or limit | Fixed | orient.screen asks nothing unless a drafting scope admits it (orient.py:540-605); a plain upload opens that scope only via deps.ai_screen for a signed-in, agreed seller within the photo_pass limit, never with ai=off (main.py:6527-6535, ai_guard.py:263-297; be1a2f2). Test: test_a_plain_upload_sends_no_photo_anywhere.py (anonymou… | orient.py, main.py, ai_guard.py, test_a_plain_upload_sends_no_photo_anywhere.py |
| AI-02 | P0 | AI consent exists only in the browser: per device, unversioned, unrevocable, not tied to an account; the server stores and enforces nothing | Fixed | services/ai_consent.py (recipient registry, version = POLICY_REV + digest, fail-closed check), append-only ai_consent_events (alembic b8e4f2a6c913), GET/POST /api/ai-consent and /revoke (routers/ai_consent.py:60-82), 428 ai_consent_required from deps.ai_gate (be1a2f2); AST test test_every_ai_route_passes_the_gate.py (45af20f);… | services/ai_consent.py, routers/ai_consent.py, test_every_ai_route_passes_the_gate.py, AiConsentCard.jsx |
| AI-03 | P0 | The consent dialog and both privacy policies do not name the actual recipients | Partly fixed | Remaining: Rewrite both policies (legal approval), delete the health-based fallback, add the policy test. | ai_consent.py, frontend/public/privacy-policy.html, privacy.md, AiConsentDialog.jsx |
| AI-04 | P0 | Login and spend protection for AI depend on TOKENS_ENABLED; anonymous callers can drive unbounded AI, storage and image work | Partly fixed | Remaining: Owner decision on anonymous manual uploads (login required or explicitly approved). | ai_guard.py, config.py, test_ai_waits_for_the_sellers_consent.py, test_ai_limits_hold_when_billing_is_off.py |
| AU-01 | P0 | No password recovery: no route, no token store, no mailer, no screen | Fixed | [auth-limits] A seller who forgot their password can get a single-use 30-minute reset link by mail (SendGrid, Resend, Postmark or SMTP; console in development). The answer is the same for every address, the account lookup and the mail happen in the background, links are capped per client and per account, only a SHA-256 of the t… | mailer.py, auth.py, db.py, config.py |
| AU-02 | P0 | Any unauthenticated client can wipe the login throttles (limiter eviction) | Fixed | [auth-limits] A flood of new keys can no longer wipe a login, sign-up or paid-AI limit: each bucket has its own room, a key at its limit is never evicted, a full bucket refuses newcomers instead of forgetting anyone, and the strict buckets evict only idle keys. | ratelimit.py, deps.py |
| CO-01 | P0 | Reserved ebay-<item id> listing ids can be claimed by any caller, including a logged-out one | Fixed | [consistency] Only the store import can create an ebay-<item id> listing; any other caller (logged out included) gets 404 for a reserved id with no row or an unowned row, so a squatter can no longer capture a seller's imported listing. | storage.py, deps.py, listing_sync.py |
| CO-02 | P0 | Storage layer writes one seller's data into another seller's row; two app logins on one eBay store overwrite each other | Fixed | [consistency] Neither listing writer lands one seller's data in another seller's row (refused and logged by id); the import checks its write and, when the plain mirror id belongs to another account, imports under ebay-<item>-<first 8 of the user id>. | db.py, listing_sync.py |
| CO-03 | P0 | A photo planted in a predictable session folder is adopted as the victim's listing photo | Fixed | [consistency] Preparing an imported listing adopts only photos its import vouched for in its manifest with matching checksums; anything else in the folder is removed and the photos are fetched again. | image_import.py, main.py (_adopt_imported_images) |
| CO-04 | P0 | Publish, revise and end write the whole pre-call snapshot, undoing edits, sale state and photo changes made meanwhile | Fixed | b0833b6: every eBay provider record write goes through _write_changes -> listing_writes.save_changes against the record read under the lock (backend/marketplaces/ebay_provider.py:333-354, _record_published base= at :1302,:1471), and the multi-marketplace fold no longer moves the stage off sold (main.py _publish_targets). Test b… | backend/marketplaces/ebay_provider.py, main.py, backend/tests/test_a_publish_keeps_what_changed_while_ebay_was_answering.py |
| CO-05 | P0 | Autofill, Start over and bulk fill save from a read taken before the AI call; identify accepts a published listing | Fixed | [consistency] Autofill, Start over, the scan and bulk Fill no longer undo a publish that landed while the AI worked: fills write only their own fields under the lock; Start over/scan answer 409 not_a_draft for a non-draft before charging; a redraft overtaken mid-AI writes nothing and refunds. | main.py (identify, identify_async, _run_identify_job, autofill_specifics, _enrich_one, _accept_remaining_notes), listing_writes.py |
| CP-01 | P0 | Native bearer token falls back to clear-text localStorage | Fixed | [platform] In the native shell the session token lives only in the Keychain/Keystore. With no secure store it is kept in memory for the session (the seller signs in again next launch) and reported once to the crash feed; a clear-text copy left by an older build is never read back and is deleted, before the migration write is ev… | platform.js, platform.token.test.js |
| CP-04 | P0 | Unsaved listing edits are not durable; edits typed without a connection are silently dropped | Fixed | [save-engine] Items 1 and 2 (journal + editor wiring), in the form decided for this release (D9: synchronous localStorage, not IndexedDB). An edit typed while saves fail is kept on the device after the editor goes away and is sent when the server answers again (by replay); a discard leaves nothing behind. Items 3 and 4 (store r… | editJournal.js, editReplay.js, useListingForm.js |
| CP-15 | P0 | Android: the marketplace connect flow cannot return to the app (one native origin for two platforms) | Fixed | [platform] Client line: startConnect sends shell=ios\|android beside the ticket (built by the new connectUrl), so the server can choose the way back into the right app from a fixed map. Harmless until the server reads it (FastAPI ignores unknown parameters). Server half handed off. | api.js, api.connectSaysWhichShell.test.js |
| DA-01 | P0 | No password recovery or password change exists | Fixed | Backend routes /api/auth/password/forgot, /reset, /change (backend/routers/auth.py:277,311,353; 1fe45eb, dfa4306) with tests test_a_forgotten_password_can_be_reset_by_mail.py and test_a_signed_in_seller_can_change_their_password.py; client 48d796f (AuthDialog.jsx:225, PasswordResetDialog.jsx, settings/ChangePasswordCard.jsx) wi… | backend/routers/auth.py, test_a_forgotten_password_can_be_reset_by_mail.py, test_a_signed_in_seller_can_change_their_password.py, AuthDialo… |
| DA-02 | P0 | AI consent is per device, unversioned, cannot be withdrawn and omits recipients | Fixed | Server records per-account consent with a versioned recipient list (backend/routers/ai_consent.py, services/ai_consent.py:55-63 names Google and SerpApi; test test_ai_waits_for_the_sellers_consent.py); client d836436 asks with the server's list, records before closing, and has the 'AI & privacy' row with Withdraw (settings/AiCo… | backend/routers/ai_consent.py, services/ai_consent.py, test_ai_waits_for_the_sellers_consent.py, settings/AiConsentCard.jsx |
| DA-03 | P0 | Store-build purchase surface depends on a server flag; purchase prompts reach Android | Fixed, store check pending | Store builds sell nothing unless built with THRYFT_NATIVE_PURCHASES=1 (b5e814e), and the tokens dialog says nothing about buying in them (6b70c7e). Needs a store review of a real build. | lib/platform.js, nativeShell.test.js, TokensDialog.jsx, tokensDialogNamesWhatEachPackBuys.test.jsx, scripts/native-prepare.mjs |
| ED-01 | P0 | Autosave and Publish silently overwrite changes made on another device or tab | Fixed | [save-engine] Client half. Autosave no longer sends back stale values: each PATCH carries _base (the value it was made over), the server's answer is laid under the form field by field (untouched fields take the server's value, a field both sides changed is held as a conflict and neither side is sent until the seller picks one),… | useListingForm.js, fieldDiff.js |
| IN-01 | P0 | Upload parts are read whole into memory before the 60 MB cap; no request-body ceiling (anonymous OOM) | Fixed | services/body_limit.py answers 413 from Content-Length, counts chunked bodies, and meters each multipart part so a photo over REQUEST_MAX_PHOTO_BYTES (60 MB) is stopped while streaming and the spooled temp files are closed (body_limit.py:180-330; be1a2f2); shelf_scan checks UploadFile.size first (main.py:12461). Test: test_a_re… | services/body_limit.py, body_limit.py, main.py, test_a_refused_upload_is_not_received_first.py |
| ME-01 | P0 | Draft photos and videos are served by /media to anyone holding or guessing the URL | Fixed | [media-access] A listing's draft photos and video are served only to their owner. That covers the photo, a cutout, the grid's thumbnail URL and the video; the as-shot original was already owner-checked. The owner gets in by cookie, by bearer token, or by a per-account media ticket in the path (GET /api/media-ticket, then /media… | media_access.py (new), media.py (new), main.py (media, media_video, one include_router line and its two imports; _file_etag and _is_unmodif… |
| ME-02 | P0 | If R2_PUBLIC_BASE_URL is set in production, every stored draft photo and video is permanently world-readable (production value unknown; otherwise a l… | Fixed | [media-access] No listing photo or video gets a public bucket URL any more, whatever R2_PUBLIC_BASE_URL says. This takes effect on deploy, in every MEDIA_ACCESS_MODE. - objstore.public_url refuses every key outside public/ (a prefix that holds nothing today). That covers sessions/ and the error archive under ops/. - objstore.ur… | objstore.py (public_url, url_for, PUBLIC_PREFIX, _publishable, and the module docstring sentence about the public URL), media_access.py, eb… |
| MG-01 | P0 | Double tap on a card's End or Delete also confirms the dialog (ends a live eBay listing or hard-deletes a draft unseen) | Fixed | [ui] A double tap on a destructive control can no longer answer the confirm its first tap opened. Every Dialog ignores a tap in its first 500 ms, any tap whose press began then, and any while a finger that was down when it opened is still down; Enter, Space and a screen reader's activate carry no press count and are never delay… | pressGuard.js, Dialog.jsx, Toaster.jsx |
| NL-01 | P0 | Draft card publishes the copy it held before the seller's last edit (wrong live price, stored edit reverted) | Fixed | [drafts] Publishing from a draft card publishes what the seller sees: it waits for that card's own quick edits (price, category, format, shipping) to land, reads the draft fresh from the server and publishes that saved copy, never the grid's older copy. An edit that failed to save, a draft that cannot be read, or one that went… | DraftsStrip.jsx, draftPatches.js, CategoryQuickPick.jsx, PriceQuickEdit.jsx |
| NL-02 | P0 | Double tap on 'Publish all', 'Delete selected' or a card's bin confirms the dialog it just opened (same cause as MG-01) | Fixed | [drafts] Dialog body only: the single-card confirm says the price it publishes at ('bidding opening at $9.99' for an auction), and a run's confirm counts the drafts and names the first titles ('Each goes straight to your eBay store: “…”, “…” and 2 more.'). The double-tap root cause is the ui package's. | DraftsStrip.jsx |
| OA-01 | P0 | Marketplace sign-in runs inside the app's own webview with the native bridge exposed (allowNavigation *.ebay.com / *.etsy.com) | Partly fixed | Remaining: Open the connect in @capacitor/browser with return=link, handle appUrlOpen and redeem the note, then set allowNavigation to []; verify on devices. | test_connect_returns_to_the_app_by_link.py, api.js |
| OA-02 | P0 | Android: the connect flow cannot return to the app (interstitial targets capacitor://localhost) | Fixed | [oauth] Android comes back to the app. The deep link is the same on both platforms whatever NATIVE_APP_ORIGIN says. Installed Android builds that still connect inside their WebView are now sent to Android's own origin (https://localhost) instead of iOS's capacitor://localhost, by the end page and by the Cancel and Back links al… | main.py |
| OA-03 | P0 | iOS binary shows the full purchase flow whenever the server has TOKENS_ENABLED and a Stripe key | Fixed | tokenPurchasesAllowed() is false on every native platform unless the build sets VITE_NATIVE_PURCHASES (platform.js:394-398); native-prepare bundleEnv sets it only from THRYFT_NATIVE_PURCHASES, drops inherited VITE_ purchase flags and prints that (native-prepare.mjs:372-393, :499-502; 14f1663, deb1e74); server treats app-shell o… | platform.js, native-prepare.mjs, config.py, tokens.py |
| PB-01 | P0 | Editor publish bar shows an unknown outcome as a refusal and says to publish again | Fixed | Unknown is asked before error: the panel says it may already be live, the bar says Not confirmed yet and to check eBay, fan-out rows are marked not confirmed with nothing to fix, a lost answer the store never confirmed lands in the panel instead of a Publish error toast. Tests use the body the server sends (e685001). | PublishBar.jsx, useListingForm.js, publishBar.test.jsx, publishRefusesAStaleCopy.test.jsx, marketplaces/ebay_provider.py |
| PB-02 | P0 | No durable publish attempt: unknown or in-flight creates leave no trace and a retry is not reconciled first | Fixed | Every eBay create and relist is written down before it is sent and an open one is looked for on eBay by SKU before anything is sent again (services/publish_attempts.py). POST /api/listings/{id}/reconcile asks the same question without publishing, under the listing's publish lock: found means adopted and recorded live; absent past the settle window means settled, and a publish may go; anything else stays unknown with retry_after. Per-seller limit (RECONCILE_MAX_CALLS), 404 for another seller's listing, 503 when the ledger can't be read. eBay only: Etsy/Depop stay off until PB-06; auctions are looked for among the newest active listings (PB-03). Tests: test_check_again_settles_a_publish_without_sending_it.py (18), test_a_publish_that_may_have_landed_is_checked_before_it_is_sent_again.py. | services/publish_attempts.py, marketplaces/ebay_provider.py, main.py, ratelimit.py, test_check_again_settles_a_publish_without_sending_it.py |
| PS-01 | P0 | Studio dialog renders 768 px wide on every phone: Save, Cancel, Close and most tools are off-screen | Fixed | [studio] On every phone the studio is the whole screen, with Cancel and Save in a bar of their own that nothing can push off; on its side it fills the frame clear of the notch; on the desktop the toolbar wraps. The phone panel is sized by the screen (dvw/dvh), so a wider page behind it no longer drags Save off the edge. | ImageEditor.jsx, useStudioLayout.js |
| AI-05 | P1 | Provider work that is never charged or counted, even with billing on | Partly fixed | Remaining: Count/cap finish-all per listing; add the cancelled-upload, reference-add and crosspost-count tests. | main.py |
| AI-06 | P1 | No concurrency ceiling, budget, kill switch, metering or Retry-After for Claude, Gemini or SerpApi | Fixed | services/ai_guard.py adds provider slots at each call site (claude_ai.py:117, google_ai.py:390, google_lookup.py:126, imagesearch.py:66), metering into ai_usage, AI_ENABLED and AI_MONTHLY_BUDGET_USD pausing with 503 ai_paused (ai_guard.py:366-373), an app-wide waiting cap (AI_MAX_WAITING), Retry-After on 429/503 exposed via COR… | services/ai_guard.py, claude_ai.py, google_ai.py, google_lookup.py |
| AI-07 | P1 | A spray of keys forgives any rate limit, and non-auth IP keys are exact addresses | Fixed | [auth-limits] The AI spend limits share the fixed limiter, so spraying new addresses no longer resets a seller's paid-AI allowance. | ratelimit.py |
| AI-08 | P1 | Two requests that need consent at the same time leave one hanging for ever | Fixed | One module-level in-flight ask shared by every caller (aiConsent.js:64 'asking', ensureAiConsent at :238), a 428 asks once and replays the request once (api.js; d836436). Test: api.aiConsentIsTheAccounts.test.js 'asks once for two photo requests started together' and 'asks with the list the refusal carried and sends the request… | aiConsent.js, api.js, api.aiConsentIsTheAccounts.test.js |
| AI-09 | P1 | Declining AI leaves no way to list | Fixed | 'Write it myself' uploads with ai=off, saves a blank draft and opens the editor; a decline points to it with an info toast (UploadPhase.jsx:649, :674-, :1120; d67ee0c). Tests: views/listing/aListingWithoutTheAi.test.jsx and backend test_a_plain_upload_sends_no_photo_anywhere.py::test_the_manual_path_sends_nothing_even_with_an_a… | UploadPhase.jsx, views/listing/aListingWithoutTheAi.test.jsx, test_a_plain_upload_sends_no_photo_anywhere.py |
| AI-10 | P1 | The relist rewrite sends eBay account identifiers, SKU and prices to Anthropic | Fixed | fresh_copy builds the prompt from listing.model_dump(include=RELIST_FIELDS) (claude_ai.py:1742-1769; 6d7dad9). Test: test_the_relist_rewrite_sends_only_the_copy.py captures the prompt. | claude_ai.py, test_the_relist_rewrite_sends_only_the_copy.py |
| AI-11 | P1 | The shelf scan forwards raw client bytes, up to 8 x 60 MB per request, and checks size and login only after reading them | Fixed | shelf_scan checks frame size from UploadFile.size and calls deps.ai_gate(request,'scan') before the first read (main.py:12454-12470), body_limit caps frames as they stream, and each frame is decoded, turned upright, shrunk and re-encoded without EXIF before sending (claude_ai.py:1544-1577; c3978d5). Test: test_a_shelf_scan_is_r… | main.py, claude_ai.py, test_a_shelf_scan_is_re_encoded_and_bounded.py |
| AI-12 | P1 | A request the server will refuse is still received and written to disk in full first | Fixed | services/body_limit.py (registered main.py:210) answers 413 from Content-Length, runs login/pause/consent from headers for AI-bound uploads before the body, throttles uploads, and counts streamed bytes and per-part size (be1a2f2). Test: test_a_refused_upload_is_not_received_first.py. | services/body_limit.py, main.py, test_a_refused_upload_is_not_received_first.py |
| AU-03 | P1 | A password cannot be changed | Fixed | [auth-limits] A signed-in seller can change their password with the current one; other devices are signed out, this one continues, and a notice is mailed. | auth.py, db.py |
| AU-05 | P1 | Log out does not end the session on the server | Fixed | [auth-limits] Log out ends the session on the server: the token (and any renewed copy) is refused afterwards, other devices stay signed in. Also the server half of DA-23. | auth.py, auth.py, db.py |
| AU-06 | P1 | Sign-up accepts addresses that are not addresses and passwords that are not passwords | Fixed | [auth-limits] Sign-up takes only addresses mail can reach (one @, dot-atom local part, real domain labels, no header characters) and refuses passwords under 8 characters, one repeated character, keyboard or counting runs, common passwords dressed with digits, and the address itself. Login is unchanged, so existing accounts stil… | auth.py, auth.py |
| CO-06 | P1 | No concurrency token: a full save from a stale copy silently replaces newer edits | Fixed | [consistency] Server half: listings.rev moves on every write; save and publish take If-Match/base_updated_at and answer 409 listing_changed with the current copy instead of overwriting newer work; the save itself runs under the row lock and keeps the row's stage. See ED-10: the attached flag the client reads was missing until e… | db.py, listing_writes.py, main.py (save_listing, publish precondition), b5d11426db34_listing_revision.py |
| CO-07 | P1 | Background sync still overwrites an unpushed price or quantity on app-published listings before their first import | Fixed | [consistency] The store sync keeps a field the seller marked to send even without a remote shadow, and its writes land only on the revision they merged from (re-merging otherwise); PATCH takes _base and reports per-field conflicts instead of writing over a value changed elsewhere. | listing_sync.py, db.py, main.py (patch_listing, health) |
| CP-02 | P1 | Secure storage can degrade silently, and logout does not revoke the token | Fixed | [platform] Items inside platform.js: degradation is visible (sessionPersistence turns 'memory' and listeners hear it; one crash report per reason naming the platform, never the token). Item 1: a fresh install (no thryft-installed marker and no thryft-/quickflip- key at all) erases whatever the Keychain kept from the last instal… | platform.js, platform.token.test.js |
| CP-03 | P1 | AI consent is one device-wide flag: not per account, not versioned, never reset | Fixed | Consent is recorded per account and versioned on the server (services/ai_consent.py, ai_consent_events table, alembic b8e4f2a6c913; be1a2f2) and the client follows it (d836436): aiConsent.js treats the device note only as a hint, forgetAiConsent on sign-out and on a different seller (store.jsx sign-out and account-confirmed pat… | services/ai_consent.py, aiConsent.js, store.jsx, api.aiConsentIsTheAccounts.test.js |
| CP-05 | P1 | A session that expires mid-work discards the work; nothing renews a session | Fixed | [store] An expiry keeps the seller's work for the same seller: the running batch stays under thryft-u:<id>:bulk, a resume note (screen + open listing, 30-day cap) is written, the record is marked ended, the edit journal is not touched. Signing back in as the same account restores the screen, reopens the listing quietly and watc… | store.jsx, store.signingBackInPicksUpWhereYouLeftOff.test.jsx |
| CP-06 | P1 | With no reachable server at launch a signed-in seller is shown as signed out with zeros, and it never recovers | Fixed | [home] Home's part of this finding. A seller whose server cannot be reached sees 'Can’t reach Thryft Shop right now' with Try again. If the phone reports being offline, Home says 'You’re offline' instead. Try again re-reads the session and the store. Home shows no zeros, no 'No listings yet', no 'Log in' and no 'List your first… | Dashboard.jsx, dashboardNext.js, NextAction.jsx |
| CP-07 | P1 | No offline detection, no offline banner, no honest request states | Fixed | [platform] Items 1 and 2: every request failure carries kind offline \| unreachable \| timeout \| aborted \| http (+status), plus sent:false when it cannot have reached the server whole and interrupted when the OS suspended the app under it. The request layer feeds lib/connectivity: any HTTP answer reports reachable, no answer… | api.js, appLifecycle.js, api.everyFailureSaysWhatKind.test.js, api.onlyReadsAreAskedAgain.test.js |
| CP-08 | P1 | Suspension: a finished job is reported as a network error, job polls run while hidden, no native lifecycle event is used | Fixed | [platform] Item 2: pollJob no longer reports a job that finished during a lock as a network error. It does not ask while the app is off screen or offline, asks at once on the way back (a nap ends early on foreground), and restarts the stage deadline after time away, a freeze (a timer gap beyond interval+5 s) or a read the suspe… | api.js, appLifecycle.js, pollJob.test.js, appLifecycle.test.js |
| CP-12 | P1 | Manage and List mount every card at once; the tab switch freezes for seconds on a real store | Partly fixed | Remaining: Progressive mount and memoised card for DraftsStrip; content-visibility; measure the 200 ms target at 3,000 listings. | ListingsView.jsx, useRenderWindow.test.jsx, manageRendersALargeStoreInSteps.test.jsx, DraftsStrip.jsx |
| CP-16 | P1 | OAuth runs inside the app's own webview; there are no deep links | Partly fixed | Remaining: Client: open the system browser with return=link, appUrlOpen handler redeeming the note, then empty allowNavigation; verify on real iOS/Android devices. | test_connect_returns_to_the_app_by_link.py, api.js |
| DA-04 | P1 | Shop Mode result renders below the fold with no scroll, focus or announcement | Fixed | [shop] After a scan the answer comes to the seller. On a phone the item's name is scrolled to the top of the space between the app bar and the scan bar and takes focus (tabIndex -1; no ring after a tap), so the name, the price line with its count and Save to Finds are on the first screen at 320, 360, 390 and 430 wide; on a desk… | ShopMode.jsx |
| DA-05 | P1 | Sold and asking prices differ only by a 12 px suffix; the estimate is overstated | Fixed | [shop] Every price says what it is. A chip in words sits above the range, 'Sold prices' or 'Asking prices, not sold yet', in different ink colours and never colour alone. Sold: 'Typically sold for $13–$42' and '37 sales in the last 90 days'. Asking: 'Typically listed at …' with the sentence that asking prices are not proof of v… | shopEstimate.js, ShopMode.jsx |
| DA-06 | P1 | Shop Mode discards the photo on any failure and shows wrong or operator-facing errors | Fixed | [shop] Client half. A scan that does not finish keeps the photo on screen with one plain sentence, Try again and Scan something else, inline instead of a toast. A dropped upload says the photo wasn't sent; an identify whose answer was lost is looked for (GET /api/listings/{id}, the scanned row) before identify runs again, so it… | scanErrors.js, scanSession.js, ShopMode.jsx |
| DA-07 | P1 | Scan results are lost on tab switch, Scan another and Buy; no 'list it now'; scans are never purged | Fixed | [shop] Client half. lib/scanSession.js keeps this trip's scans in localStorage (D9) under an account-scoped key: at most 10 scans, a day old at most, about 160k characters, holding the title, brand, condition, confidence, the price measurements with three examples, what was paid, whether it was saved, and a 112px JPEG thumbnail… | scanSession.js, ShopMode.jsx |
| DA-08 | P1 | The fifth tab is a long settings page, not an Account screen | Fixed | [account] The Account tab opens on who is signed in (email, avatar initial), each marketplace's state in words ("Connected as …", "Connecting eBay isn't available right now"), and the AI-token balance with a way into the tokens dialog. Below it, grouped 48px rows (Selling settings, Marketplaces, Photos & AI, Profile & appearanc… | AccountHeader.jsx, rows.jsx, Disclosure.jsx, SettingsSection.jsx |
| DA-09 | P1 | Delete-account dialog does not always say that marketplace listings stay live | Fixed | [account] Before the final confirm the delete dialog always says that deleting doesn't end anything on eBay/Etsy/Depop (whichever are connected) and that listings keep selling until ended there, counts the live eBay listings with a way to them, lists what is deleted (account and sign-in, listings, drafts and photos, marketplace… | DeleteAccountCard.jsx, deleteAccount.js |
| DA-10 | P1 | Support contact in the app and bundled legal pages is a personal address | Fixed | [account] Support has one address in the app, support@thryftshop.com, written once in lib/support.js. Help & support shows it as text with an Email support link and a Copy address button, and the 'isn't available right now' boxes point to it. The personal Gmail address no longer appears anywhere in frontend/src (it is still in… | support.js, rows.jsx, ConnectUnavailable.jsx |
| DA-11 | P1 | Home is not organised around the next action: 3.7 to 5.8 screens with redundant controls | Fixed | [home] On a phone, Home reads top to bottom: a one-line greeting with the mascot small (hidden at large text), the store line, then ONE next action from lib/dashboardNext.js. The action is one of: 'List your first item'; 'Continue "<title>"'; 'N drafts need a detail' with what they lack; 'N drafts ready to list'; 'List an item'… | Dashboard.jsx, dashboardNext.js, NextAction.jsx, NeedsYou.jsx |
| DA-12 | P1 | Home: the Sold range control overlaps its label; several controls are under 24 to 44 px | Fixed | [home] The Sold range is now a named fields.jsx Select ('Time range for the sold total'). On phones it is 48px tall with 16px text. It sits in its own row under the number, so it no longer floats over the 'Sold' label. StatCard no longer reserves pr-24 or positions its action absolutely: the action flows in the label row, or un… | StatCard.jsx, SoldRange.jsx, Suggestions.jsx, Traffic.jsx |
| DA-13 | P1 | Auth dialog is not a form; errors are unannounced and shown under the wrong field | Fixed | [account] Log in / Sign up is a real form: Return in the email field moves to an empty password, otherwise sends the form exactly once (the form sends itself, so it is the same in every web view); autocomplete email/current-password/new-password, inputmode=email, enterkeyhint next/go; show/hide password that keeps the keyboard… | AuthDialog.jsx |
| DA-14 | P1 | Text inputs under 16 px will trigger iOS focus zoom | Already fixed | The foundation's Input/Select are 16px on phones (text-15 steps up). Verified with window.__phone.smallText on every account leg (Account screen with every section open, log-in, delete and tokens dialogs, se and iphone): no form control under 16px. Covered from now on by those legs. | — |
| DA-15 | P1 | Contrast failures on these screens trace to four text tokens | Already fixed | The finding names Home's faint tile sub-lines (StatCard.jsx:39) and the Connect eBay prompt in --warning (Dashboard.jsx:404). The foundation already darkened --text-faint to #69695e and moved the prompt to --warning-ink #855200. The prompt is now a blue-ink button anyway. Verified with axe (wcag2aa, including color-contrast) cl… | StatCard.jsx, Dashboard.jsx, src/inkColours.test.js |
| DA-16 | P1 | Consequences and instructions are hover-only tooltips, unusable on touch | Fixed | [editor-cards] The editor cards' part: the explanations that matter (fees, what a choice changes) are visible notes under the control rather than hover-only, as in ED-08. Settings, Shop Mode and the crosspost wizard are other packages'. | cards.jsx, ConditionPicker.jsx |
| DA-17 | P1 | Messages thread scrolls the page into blank space; Return sends on phones | Fixed | [messages] Opening a conversation on a phone no longer makes the page scroll into blank space, and Return no longer sends. A conversation is a full-screen flow (useImmersive) whose page ends where the conversation ends; it opens at the newest message and stays there as messages, the reply box or the keyboard change size. The re… | MessagesView.jsx, MessageThread.jsx, Composer.jsx, phoneShell.js |
| DS-01 | P1 | Light theme: semantic text colours (success, warning, error, link blue) fail 4.5:1 on every surface | Already fixed | Foundation ink tokens (--*-ink) for semantic text; src/inkColours.test.js bans bare text-blue/green/red etc. and passes. | src/inkColours.test.js |
| DS-02 | P1 | Muted text token and placeholders fail contrast in both themes | Already fixed | --text-faint darkened (#69695e light) in tokens.css; inkColours.test.js passes. | tokens.css, inkColours.test.js |
| DS-03 | P1 | Text on solid teal/coral fills and literal white in dark fail contrast | Fixed | [ui] The two literal whites left in the shared layer: the switch knob takes --text-on-accent (white in light, near-black in dark; it was 2.95:1 on the dark ON track) and the percentage inside the bulk progress bar sits on a small pill in the page's own colours instead of white with a shadow over a gold stop (2:1). The rest of D… | fields.jsx, Progress.jsx |
| DS-04 | P1 | Form-control boundaries and Toggle track are below 3:1; flagged fields lack aria-invalid | Already fixed | tokens.css has --border-control (#8a8573 light, #6b7a99 dark, 3.68:1 on a dark card per its comment) mapped to line-control for control outlines, plus a stronger set under prefers-contrast: more; inkColours.test.js passes. | tokens.css, inkColours.test.js |
| DS-05 | P1 | Selection and field state conveyed by colour alone | Fixed | [ui] The chosen option of Segmented is a filled pill (ink fill, at least 3:1 against the card, words 4.5:1) against transparent ones, with aria-pressed. A flagged field carries its flag in the label row by shape (circled cross = refused, triangle = needed), in the matching ink, with the words in the control's description; an er… | Segmented.jsx, fields.jsx |
| DS-06 | P1 | Type scale is below the owner's minimums and 60% of it is in px | Already fixed | rem type ramp with the phone step (text-xs 14 px, text-15 16 px); lib/utils.typeScale.test.js passes. | lib/utils.typeScale.test.js |
| DS-07 | P1 | OS text size: iOS shell ignores Dynamic Type and pinch zoom is off in both shells | Already fixed | lib/textScale.js bridge with --ts and data-bigtext; lib/textScale.test.js (16 tests) passes. | lib/textScale.js, lib/textScale.test.js |
| DS-08 | P1 | Under large text shared components clip and truncate instead of reflowing | Fixed | [ui] Shared components reflow at 200%: PageHeader's h1 wraps (balanced, breaking long words) instead of truncating, Segmented uses min-heights and wraps its row, Menu labels and hints wrap, the AI status line wraps. Button's bigtext behaviour from the foundation is pinned by a test. | PageHeader.jsx, Segmented.jsx, Menu.jsx, AIStatus.jsx |
| DS-09 | P1 | Touch targets: 83% of tappable elements are under 48px | Fixed | [ui] Shared controls reach 48 px under a finger: Segmented options (md 48, sm drawn 44 with a 48 hit area), menu rows, toast dismiss, dialog Close, and chips that explain themselves (hit-48). Button sizes, inputs and InfoTip were already done by the foundation. Screen-level offenders are handed off. | Segmented.jsx, Menu.jsx, Toaster.jsx, Dialog.jsx |
| DS-10 | P1 | Help and explanations live in title tooltips that touch users cannot open | Fixed | [ui] Explanations a finger can open: the info tip's bubble also opens from a chip (fields.Explained: TagPill/PriceBadge take detail; FormatBadge, OriginBadge/OriginChip and ConfidenceChip take explain) and from a disabled Button's new disabledReason (aria-disabled, focusable, a press opens the reason, a screen reader hears it,… | fields.jsx, badges.jsx, Button.jsx |
| DS-11 | P1 | Menu: long hint hides the label and widens the page; focus is lost; Back leaves the screen | Fixed | [ui] Menu: a hint sits under its label and wraps (no truncate), the list is never wider than the screen, rows are 44 px (48 under a finger), focus returns to the trigger after Escape, Back or a choice, arrow keys/Home/End/typeahead move between items and Tab leaves. | Menu.jsx, Popover.jsx |
| DS-15 | P1 | Fonts load from Google's CDN and are not bundled | Already fixed | Fonts bundled in public/fonts/v1 with the OFL texts; no googleapis reference left in the frontend. | — |
| ED-02 | P1 | Pending edits are not journaled and not flushed on app lifecycle events | Fixed | [save-engine] Every edit is written to a synchronous, account-scoped localStorage journal as it is made (lib/editJournal), written again synchronously when the app leaves the screen together with a keepalive PATCH of the pending fields, and removed only once the server acknowledged it. Reopening the listing lays an unsent edit… | editJournal.js, editReplay.js, useListingForm.js, setup.js |
| ED-03 | P1 | Save indicator lacks the required states, mislabels permanent failures, and is off-screen once scrolled | Fixed | [save-engine] Hook side. The hook exposes saveProblem, saveReason, retained, editConflicts and saveView ('conflict' > 'failed' > 'offline' > 'saving' > 'saved'), plus retrySave, resolveEditConflict and refreshFromServer, as section 5.2 specifies; the contract is a comment block at the top of useListingForm.js. 'Saved' only afte… | useListingForm.js |
| ED-04 | P1 | Done and Back do nothing for up to 90 seconds while a save is stalled | Fixed | [save-engine] Hook side. closeEditor({ maxWaitMs = 2500 }) writes the journal, starts the save, and resolves at once when the device holds the edit; it waits (at most maxWaitMs) only when the device could not keep a copy. Autosave PATCHes have a 15 s timeout, so flushSave is bounded too. Done and Back still call flushSave until… | useListingForm.js |
| ED-05 | P1 | Blocker chips: the field lands under the bar on small phones, focus never moves, the reason is hover-only | Fixed | [editor-cards] Section part only. A blocker jump puts the section's heading at the top of the band a seller can actually see (under the editor's sticky header, above the publish bar), then puts the caret in the ringed field (else the first control) without a second scroll; no animation when reduced motion is asked for. A collap… | Section.jsx, cards.jsx |
| ED-06 | P1 | Bar plus nav take 26-66% of a phone screen; the bar wraps under 390px; a keyboard leaves a 175px content band | Partly fixed | Remaining: Two compact rows below md (status row; 48px Done/Publish, short labels under 390px), chips moved out, status-only while typing. | Sidebar.jsx, bottomNav.test.jsx, PublishBar.jsx |
| ED-07 | P1 | Description is unlabelled; help text sits in accessible names; no aria-invalid or aria-describedby; sections are not headings | Fixed | [editor-cards] Every card is a <section> named by a real h2 (h3 under SectionHeadingLevel), and 'Blocks publish' is part of its description. Fields use Field, so a control's name is its label only; notes, counters, problems and AI marks are linked with aria-describedby; aria-required on required fields and aria-invalid when fla… | Section.jsx, cards.jsx, Details.jsx, ConditionPicker.jsx |
| ED-08 | P1 | Fee, shipping and selling consequences sit in hover tooltips that a touch screen cannot open | Fixed | [editor-cards] Consequences are visible lines under the control (decision D1), not tooltips: what each selling format means (and why it is locked on a live listing), the Best Offer thresholds at this price from the seller's prefs, the 10-day auction fee, the subtitle fee and how to avoid it, the Promote ad fee before the switch… | cards.jsx, ConditionPicker.jsx, StoreCategorySelect.jsx, Section.jsx |
| ED-09 | P1 | 45 of 49 editor controls are under 48px, 17 under 24px; input text is 15px or 13px | Fixed | [editor-cards] Every control in the cards is hit cleanly at 48px on a phone and every box takes 16px text: the shipping 'change'/'done', 'Edit your policies in Account settings', 'Use the suggested 10%', the Promote switch row, checkbox rows, specific chips and 'Show N more', remove buttons, the add-your-own input and Add, the… | cards.jsx, Details.jsx, Section.jsx, ConditionPicker.jsx |
| ED-10 | P1 | Added photos are attached by the client after a minutes-long job, with a whole-document save | Fixed | [consistency] Server half: photos added to a listing are attached by the server under the lock when the job ends; the job result carries the stored list and revision, so a sleeping phone no longer strands processed photos and an awake one no longer writes its minutes-old copy back. The server half did not say attached: true, so… | main.py (upload_more, _run_upload_more_job), listing_writes.py (append_images) |
| ED-14 | P1 | Text and field markers used by the editor are below AA contrast in the light theme | Fixed | [editor-cards] The cards use the text-grade ink tokens and border-line-control; a required field that is missing says so in words with an icon (amber, no live region) and a flagged or refused one in red words with an icon (role=alert), so the ring is never the only marker. Missing specifics chips carry an icon and 'required' in… | Section.jsx, cards.jsx, Details.jsx, ConditionPicker.jsx |
| IN-02 | P1 | R2 client has no timeouts or retry policy and is initialised under a lock held across network calls | Fixed | [infra] Every call to the photo bucket is now bounded: connect 3 s, read 10 s, and 3 attempts in botocore's standard retry mode. The limits can be set with R2_CONNECT_TIMEOUT, R2_READ_TIMEOUT and R2_MAX_ATTEMPTS, and out-of-range values are clamped. The boot's bucket check is held tighter still, to a 5 s read and 2 attempts. It… | objstore.py, ready), conftest.py (one reset line) |
| IN-03 | P1 | No statement, lock or idle-in-transaction timeout toward Postgres; boot-time ALTERs can freeze every database caller | Fixed | [infra] Every PostgreSQL connection now carries a 3 s connect_timeout, TCP keepalives (30/10/3) and a 20 s tcp_user_timeout. It also carries statement 30 s, lock 10 s and idle-in-transaction 60 s timeouts, set with DB_STATEMENT_TIMEOUT_MS, DB_LOCK_TIMEOUT_MS and DB_IDLE_TX_TIMEOUT_MS, where 0 turns one off. On a direct host the… | db.py (_get_engine and the infra section) |
| IN-04 | P1 | Backups and restore never verified; no runbook or rollback procedure; money-bearing state lives only on the volume | Needs owner | Remaining: Owner runs the drill in the consoles and fills the tables; post-launch move owed refunds and job mirrors into Postgres. | — |
| ME-03 | P1 | Upload size limits apply only after the whole body is buffered; anonymous upload routes are unthrottled | Fixed | Pure-ASGI BodyLimit middleware with per-path ceilings, per-part cap while streaming, and per-address/per-seller request and MB budgets (body_limit.py; be1a2f2); upload-more is in the 'upload' family so the 404 MB batch ceiling bounds it; decode concurrency capped process-wide (workload.py, IMAGE_DECODE_CONCURRENCY default 2; 43… | body_limit.py, workload.py, test_a_refused_upload_is_not_received_first.py, test_only_so_many_photos_decode_at_once.py |
| ME-04 | P1 | An unowned session id, including ebay-<itemId>, can be created and claimed by anyone | Fixed | deps.assert_session_owner answers 404 for a reserved ebay-<id> with no row or an unowned row (deps.py:72-89; d696961) and /media refuses an imported id with no listing (media_access.py decide, 'imported id with no listing'). Test: test_a_reserved_listing_id_cannot_be_claimed.py. | deps.py, media_access.py, test_a_reserved_listing_id_cannot_be_claimed.py |
| ME-05 | P1 | Erasure queues starve behind 500 failing rows, drain only 500 per pass, and nothing alerts | Fixed | Queue rows carry next_attempt_at with 15 min doubling backoff to a day, read least-tried first, and the pass keeps paging until a page finishes nothing or its time is spent (ed6efc5, alembic c6e2f8a41d73, deletion_queue.py:212); /api/ready reports backlog.erasures_overdue (main.py:1305, vitals.backlog_flags) and .github/scripts… | deletion_queue.py, main.py, .github/scripts/check_health.py, test_a_stuck_erasure_does_not_starve_a_new_one.py |
| ME-06 | P1 | Account deletion leaves identifiers in error logs, the R2 error archive and eBay deletion notices; one contradicts the privacy policy | Fixed | [media-pipeline] A deleted account's id no longer survives in the error log, the error archive or the eBay deletion notices. delete_user blanks error_events.user_id in the same transaction (the bug stays for triage, the link to the person goes). The daily R2 error archive drops user_id from every row, including rows an earlier… | db.py (delete_user, finish_deletion_notice), logarchive.py, errorlog.py (_route) |
| ME-07 | P1 | Listing video very likely does not play in the iOS/Android shells, and after a reload the seller's own video is labelled 'hosted by eBay' (inferred b… | Not fixed | Remaining: videoUrl helper through apiUrl/media ticket; eBay text only for entries with no file; native and reload test cases; confirm on a real iPhone and Android phone. | — |
| MG-02 | P1 | Scroll position is lost in both directions between the Manage grid and the editor | Fixed | [manage-grid] The grid's half (decision D10). The render window remembers how many rows each list had rendered (module-level Map, 24 lists), so the grid that mounts again after the editor or another tab renders at least that many and the shell's scroll restoration has something to land on; that remount also skips the entrance a… | useRenderWindow.js, ListingsView.jsx, manageRendersALargeStoreInSteps.test.jsx |
| MG-03 | P1 | No windowing: 300-500 listings block the main thread for seconds at mid-range-phone CPU speed; list fetched 2-3 times at boot | Fixed | [manage-grid] Steps 1-3 (CP-12 is the same finding). Manage renders forty cards, then forty more whenever the end of what is rendered comes within 1500px of the screen (IntersectionObserver), with a 'Show more listings' button that moves focus to the first new card and a caption ('40 of 300 shown - more arrive as you scroll').… | useRenderWindow.js, ListingsView.jsx, ListingCard.jsx, useRenderWindow.test.jsx |
| MG-04 | P1 | Card controls: no overflow menu; End, Delete and Duplicate are 32 px icon buttons 6 px apart; tick box 16-26 px | Fixed | [manage-grid] On a phone (below 64rem) a card has ONE ⋯ button ('More actions: <title>', 48px tap area) instead of the row of 32px round icons: the next step first (Edit live, Edit draft, Finish & list, Relist or View sale, as the card's own hint says), then Quick edit on list rows, Rotate photo, Split, Duplicate as a new draft… | ListingCard.jsx, ListingsView.jsx, listingCardOnAPhone.test.jsx |
| MG-05 | P1 | List layout is unusable at phone widths (title column 12-118 px, CTA clipped) | Fixed | [manage-grid] The list layout fits a 320px phone: the row's photo, two-line title, price line and chips fit with nothing cut, the desktop-only right-hand column is hidden, offers say where they are answered and how long is left in one short line, the offer chip stands in for 'Live on eBay' on a row that has one, the origin badg… | ListingCard.jsx, listingCardOnAPhone.test.jsx |
| MG-06 | P1 | Stuck bulk bar sits under the iPhone status bar / Dynamic Island | Already fixed | The foundation pins the bar under --top-chrome. The leg 'the selection bar is one row on a phone, under the status bar when stuck' scrolls the grid on iphone (59px top inset) and se and checks the stuck bar's top is at or below both the safe-area inset and the app bar's bottom, and its height under a fifth of the screen. | — |
| MG-07 | P1 | Opening Sort makes the page overflow sideways by 41 px and hides the 'Recommended' label | Fixed | [manage-tools] The Sort button names the order on screen at every width (the name beside the arrows on a phone, 'Sort: ...' from small screens up, cut with an ellipsis rather than widening the row). In the open menu every order keeps its name with what it does written under it ('Ending soonest' / 'Auctions closing first'), and… | SortMenu.jsx, listingSort.js, StackedLabel.jsx |
| MG-08 | P1 | Menus open under the bottom nav on short viewports; 'End listings' and the lower Sort rows cannot be tapped | Fixed | [ui] Menus open where they fit inside the strip the app keeps focus in (clear of the app bar, tab bar and action bar), flip upwards when there is more room there, slide back from the screen's edges, and scroll inside themselves when taller than the room. | Popover.jsx, Menu.jsx |
| MG-09 | P1 | Search field is 72-102 px wide on phones (file owned by the shell area) | Already fixed | New phone leg 'the search field is wide enough to read what was typed on the smallest phones' [se, android]: the field leaves 178px for text at 320px wide, at 16px type. | — |
| MG-10 | P1 | Undersized controls and sub-16 px inputs across the Manage toolbar, filters and bulk panels | Fixed | [drafts] The under-card rows of MG-10: the draft controls under a card (category link, format select, price box, Suggest a price) and the Manage quick edit panel (title, price, quantity, condition, Cancel and Save) are 48px with 16px text on a phone; Save's disabled reason is visible text next to it, not only a title. | QuickEdit.jsx, CategorySuggestList.jsx, PriceQuickEdit.jsx, CategoryQuickPick.jsx |
| MG-11 | P1 | Price, status, warning and faint text on cards fail WCAG contrast (tokens owned by the design-system area) | Already fixed | The card's price, status, warning and faint text moved onto the ink colours on the foundation (bbfabb2), with a tripwire test (9e08a7c). Verified on the phone: the dense-list leg runs axe colour-contrast over Manage's main (the cards included) at iphone and se, light and dark, and it passes; the only contrast failure axe found… | — |
| NL-03 | P1 | Batch review 'Approve and Continue' is pinned behind the bottom nav (= SH-01) | Already fixed | The foundation pins the footer at --bottom-chrome + 0.5rem with z-30 and makes it static while the keyboard is up. Checked in the built app: - se, android, iphone and max, each with its own insets, in light and dark, with a batch of eight: the footer ends above the tab bar; Approve and Continue is the element under its own cent… | reachingApproveAndContinue.test.jsx |
| NL-04 | P1 | Single upload is not resumed after a server restart at the review step; the app then says something false or nothing | Not fixed | Remaining: Resume paused pipelines at boot; pipeline interrupted message; client shows j.error; test_a_paused_single_upload_survives_a_restart.py. | — |
| NL-05 | P1 | Single upload's job id is stored only at the review step; a reload, kill or lost response orphans the upload and invites duplicates | Not fixed | Remaining: Persist the job id right after upload; server-side client_ref dedupe and lookup; tests. | — |
| NL-06 | P1 | Uploads are all-or-nothing: one request per pile, no per-photo retry, resume, byte progress or cancel | Fixed | [platform] Step 1, the lib/api.js half: uploadForm(path, formData, { onProgress, signal, idleTimeoutMs = 60 s, answerTimeoutMs = 180 s }) over XMLHttpRequest with byte progress ({loaded,total,fraction,sent}), a real cancel, and no wall clock: it ends only when nothing has moved for a minute, or when the answer is late after the… | api.js, upload.js, upload.test.js, api.uploadForm.test.js |
| NL-07 | P1 | Work in progress lives only in component state: staged pile and notes lost on a tab switch; review notes and prices lost on tab switch or reload | Not fixed | Remaining: Module-level pile holder and per-job review draft in localStorage, cleared on submit/cancel/sign-out; tests. | — |
| NL-08 | P1 | Drafts selection bar pins under the status bar (= SH-04, MG-06); device check needed | Fixed | [drafts] The selection bar stays pinned under the status bar and app bar (var(--top-chrome), the foundation's change, verified here with the harness's real insets: 20, 28 and 59px), and on a phone it is two rows instead of four or five: Select all and Clear over Publish, Merge and the bin. Below 352px Merge and Clear show their… | DraftsStrip.jsx |
| NL-09 | P1 | Marks that say 'this is a guess' or 'this blocks publish' fail contrast (2.13 to 3.49:1) | Fixed | Ink tokens at 5.2:1 or better added (085f914) and every coloured text/icon moved onto -ink (bbfabb2); badges.jsx confidence chips use text-*-ink; no raw text-gold/teal/coral/warning/success classes remain in AiNotesStep, DraftsStrip, PriceQuickEdit, Details or badges. Tripwire test inkColours.test.js (9e08a7c); phone ui leg che… | badges.jsx, inkColours.test.js, scripts/phone/ui.mjs |
| NL-10 | P1 | Review step deletes a photo or a whole item with one tap on a 24-26 px target, with no confirm and no undo | Fixed | [review] Removing a photo or an item at the review step is a 48px target on a phone. The bin is a 48px button drawn as a small disc on the thumb's corner. 'Same item' and 'Remove item' are 48px pills with space between them. The photo or card goes at the tap, with an Undo toast lasting 8 s. Nothing is sent to the server until o… | AiNotesStep.jsx, useRemovals.js, PhotoRow.jsx |
| NL-11 | P1 | Undersized touch targets and sub-16 px inputs on this flow's secondary controls | Fixed | [drafts] The drafts part of NL-11 (what the brief calls 'NL-17, the card half: undersized targets'): every control the grid adds to a card (Publish, Review & List, bin, blockers, category line, format, price, Suggest a price, shipping) and every selection-bar control has a 48px tap area, the Select all box is 24px in a 48px lab… | DraftsStrip.jsx, PriceQuickEdit.jsx, CategoryQuickPick.jsx, FormatQuickPick.jsx |
| NL-12 | P1 | With billing off, /api/upload, /api/bulk/upload and /api/shelf-scan run paid AI for anonymous callers with no rate limit (P0 if TOKENS_ENABLED is off… | Fixed | /api/upload?pipeline, /api/bulk/upload and /api/shelf-scan pass deps.ai_gate (login whatever billing says, limits) both before the body (body_limit.py wants_ai) and in the handler (main.py:6533, 11067, 12464); shelf frames are re-encoded (claude_ai.py:1544). Tests: test_an_anonymous_caller_is_sent_to_log_in_with_billing_off, te… | body_limit.py, main.py, claude_ai.py |
| OA-04 | P1 | Purchase wording reaches builds that must not sell (server strings bypass the client strip; dialog copy) | Fixed | Neutral purchases-off copy (balance, reset date, costs; added/removed rows) and a store-build test (6b70c7e). | TokensDialog.jsx, tokensDialogNamesWhatEachPackBuys.test.jsx |
| OA-05 | P1 | No deep-link plumbing: no URL scheme, no Android intent filter, no appUrlOpen listener; association files empty | Partly fixed | Remaining: appUrlOpen handler in the client; universal/app links later; device check. | native-prepare.mjs, native-prepare.test.mjs |
| PB-03 | P1 | Auction creates carry no SKU, so a lost response cannot be recovered or reclaimed | Fixed | Every auction create (AddItem) now carries the SKU as a plain label, without InventoryTrackingMethod (fixed-price only). GetItem can't look an auction up by SKU, so ebay_trading.find_recent_by_sku reads the seller's active list newest first (GetMyeBaySelling, StartTimeDescending, 25 a page, up to 8 pages) back to 15 minutes before the create was sent: found if a listing carries the SKU; absent only once the walk passes that moment with the whole page in order, or reads the whole list; otherwise can't tell. GetSellerList's SKU filter was not used: eBay deprecated it on November 30, 2026 (PB-13). find_created picks the lookup by format, for the publish gate, Check again, and the two recoveries in create_on_ebay (a lost answer, a duplicate refusal without an item id). Fixed price is unchanged (GetItem by SKU). A create after an "absent" reuses the same UUID, so eBay's duplicate refusal names any listing a wrong "absent" missed, and it is adopted. Tests: test_a_lost_auction_is_found_among_the_newest_listings.py (15), seven auction cases in test_check_again_settles_a_publish_without_sending_it.py, test_publish_idempotency_contract.py. Still to confirm in the sandbox (owner item 25). | services/ebay_trading.py, services/listing_sync.py, services/publish_attempts.py, marketplaces/ebay_provider.py, tests |
| PB-04 | P1 | Bulk publish saves and publishes a click-time snapshot while cards stay live; the run dies with the app | Partly fixed | Remaining: Server-side bulk publish job (one per account, per-item re-read, resume after restart); publish the stored record without a client /api/save. | cardsHoldStillDuringAPublishRun.test.jsx, aRefusalFixPublishesTheSavedDraft.test.jsx |
| PB-05 | P1 | POST /api/save is an unlocked read-then-replace that can erase a just-recorded item id | Fixed | POST /api/save with a database now goes through _save_listing_locked -> _write_copy_locked, restoring server-owned fields from the row under the lock and inserting only when no row exists (main.py:8208-8270; 8a0fda9, 51150cf); db.upsert_listing call sites in main.py fell from 28 to 16. Test: test_a_save_from_a_stale_copy_is_ref… | main.py, test_a_save_from_a_stale_copy_is_refused.py, test_a_write_from_a_stale_read_keeps_what_changed_since.py |
| PB-06 | P1 | Etsy and Depop creates have no lock, no idempotency and no durable unknown; a crosspost re-run re-creates | Not fixed | Remaining: Per-listing lock, attempt ledger and reconcile for Etsy and Depop; keep both disabled until then. | — |
| PB-07 | P1 | A deploy kills in-flight publishes; the lock and job reservations die with the process | Fixed | [infra] The stop now reaches the server because of the exec. The shutdown waits, within SHUTDOWN_GRACE_S, for an eBay publish under way. It sees the publish through the per-listing publish_guard lock, which EbayProvider.publish holds from reading the record to writing the outcome. A publish it gives up on is named in the log as… | lifecycle.py (watch, ebay_publishes_under_way), main.py (_lifespan), Dockerfile, fly.toml (comment only) |
| PB-09 | P1 | End-and-relist cut short can leave a publishable clone of a listing that is still live | Not fixed | Remaining: Stamp relist_of on clones, mirror step/clone id on the job, boot-time cleanup, regression test. | — |
| PB-12 | P1 | Unknown is a toast, not a state: nothing on the card or after a reload says check first | Fixed | The drafts card and the editor's bar read the record's attempt_state (publishShared.attemptInDoubt), so a reload, another device or a reinstalled app still says the last publish was never confirmed. Check again (checkPublish) takes Publish's place while eBay is in doubt, ahead of any missing-field blockers, and the answer is shown in words (role=status). A live publish goes out under one key per listing (publishKeyFor), kept under the seller's account while the outcome is in doubt and dropped once an answer settles it. The key is reused only for the same request: the server replays a known key before anything else, so an edit made after a create that landed offline goes out under a new key and is sent as a revise, not answered from the create. Tests: checkAgainAsksEbayAndSendsNothing.test.jsx; phone legs drafts and editor-cards "never confirmed" (320px to Max, light and dark). | publishShared.jsx, PublishBar.jsx, useListingForm.js, DraftsStrip.jsx, checkAgainAsksEbayAndSendsNothing.test.jsx, scripts/phone/drafts.mjs, scripts/phone/editor-cards.mjs |
| PB-13 | P1 | eBay is retiring the Trading API the app publishes, edits, syncs and reads offers with: every Trading call is to be decommissioned by June 30, 2027 | Needs owner | Found while building PB-03. Each Trading reference page for AddItem, AddFixedPriceItem, the two Revise calls, the two VerifyAdd calls and EndItem says "This call has been deprecated and will be decommissioned on June 30, 2027", naming the Listing API (createListing, updateListing, endListing) as the replacement. eBay's Q4 2026 developer newsletter extends that to all Trading calls, which covers the app's GetItem, GetMyeBaySelling, GetBestOffers, GetStore, GetMyMessages and ReviseMyMessages too. The Listing API's schema requires new OAuth scopes (`sell.listing`, `sell.listing.read`), so every connected seller must reconnect once, and the keyset must carry the scopes first. Its required idempotencyKey (32 hex characters, unique per seller) is the UUID the app already derives per listing, and its SKU-unique rule and search by SKU keep the publish recovery (PB-02, PB-03, PB-12). Until then everything works as it does. The plan, nine open questions, and the owner's part are in "Plan: moving off eBay's Trading API" (owner item 26). The replacement client is built and tested: services/ebay_listing_api.py creates, checks, edits, ends and finds a listing by SKU with ebay_trading's arguments, answers and errors, against fakes and eBay's published schema (test_listing_api_client.py, 87; test_listing_api_client_schema.py, 77). Its reads (one listing, the store sync's lists, sales, offers, shelves) run in shadow beside the Trading reads through services/listing_shadow.py: Trading's answer is used, differences are logged by listing id and field name, and the counts are in the admin diagnostics (test_listing_api_reads_in_shadow.py, 37). The pre-publish check runs the same way: after each Trading Verify call (a refused publish's 240 diagnosis, and "Ask eBay why"), the Listing API is put the same question as a createListing with operationMode VALIDATE, the verdicts are compared, and the code pairs are tallied; if eBay ever creates a listing for a check, the check stops and the listing id is logged (test_listing_api_check_in_shadow.py, 34). Ending, editing and publishing can move to the new API: through services/listing_api_route.py, EBAY_LISTING_API_WRITES ("end", then "end,edit", then "end,edit,publish") sends them to the Listing API, whose answer is then the one used; anything it refused or couldn't be asked goes to Trading as before, an answer lost after sending is never sent again, "already listed" is adopted and never sent to Trading, and the admin diagnostics count each write made on either API and every fallback with the code that caused it (test_listing_api_writes.py, 33). A publish whose answer was lost is looked for on both APIs whenever the seller's connection can ask the new one, and believed absent only when both say so; the publish ledger's contract tests run through the real routes on both clients (test_the_publish_contract_holds_on_both_apis.py, 23). Sellers connected without the new scopes are asked to reconnect once, before June 30, 2027, by a banner they can put off for a week and a notice in Settings, both shown only once EBAY_LISTING_API_SCOPES is on; the admin diagnostics count who has (test_sellers_are_asked_to_reconnect_ebay_once.py, 20; ebayReconnectAsksOnceAndCanWait.test.jsx, 14). An imported listing whose stored photo links mix eBay's servers and the app's sends its working copies instead, all from the app, so the new client can make the edit or relist; when one photo can't be had, the links go as they were and the write stays on Trading (test_an_imported_listing_sends_its_photos_from_one_host.py, 18). That is all off until the owner sets EBAY_LISTING_API_SCOPES, then EBAY_LISTING_API_SHADOW (the check by name: "all,check") and EBAY_LISTING_API_WRITES, and runs only for sellers whose connection asked for the scopes (ebay_accounts.granted_scopes). Switching any of it on waits on the owner's part. | services/ebay_listing_api.py, services/listing_api_route.py, services/listing_shadow.py, services/ebay_trading.py, services/listing_sync.py, services/metrics.py, marketplaces/ebay_provider.py, routers/admin.py, db.py, main.py, config.py, tests |
| PS-02 | P1 | No full-screen touch editor: no pinch-zoom or pan, small preview, 36 px tools | Fixed | [studio] A full-screen touch editor: the photo fills the screen, pinch zooms and two fingers pan (1x to 8x), Zoom in / Zoom out / Fit buttons and arrow, +, - and 0 keys do the same, and the tools sit in a labelled rail (Cut out, Brush, Crop, Adjust, More) of 48 px tabs that open trays; down the side on a phone on its side. | ImageEditor.jsx, useStudioViewport.js, viewMath.js, useStudioPointer.js |
| PS-03 | P1 | Touches paint by accident; a cancelled touch leaves a stroke that Save writes and Undo cannot remove | Fixed | [studio] A photo opens under Move and nothing paints until Brush is chosen; a second finger turns a stroke into a pinch and takes the stroke back, and a touch the system cancels leaves nothing behind for Save to write. | ImageEditor.jsx, useStudioPointer.js |
| PS-04 | P1 | Crop has no handles, no adjustment and no Apply: any drag over about 8 CSS px commits, with no 500 px guard | Fixed | [studio] Crop is a box with eight handles (48 px to a finger at any zoom), moved by finger, mouse or arrow keys, with Free / Square / 4:5 / Original shapes, applied only by Apply crop and undone in one step. A box under eBay's 500 px is refused with the reason; Undo and Redo wait while a box is set up; Save applies a box that i… | ImageEditor.jsx, CropOverlay.jsx, cropMath.js |
| PS-05 | P1 | Unsaved edits are discarded without warning on every exit (Escape, X, backdrop, Android Back, Settings redirect, Revert) | Fixed | [studio] Every way out with unsaved edits asks 'Discard your changes?' first: Cancel, the X, Escape, the backdrop, Android's Back, Revert / Reset edits and the trips to Account settings. Escape and Back first put away a crop being set up, then an open tray. | ImageEditor.jsx |
| PS-06 | P1 | Save and Restore do not lock the studio; a late Save closes another photo's studio and discards its edits | Fixed | [studio] While a Save, a cut or Restore original is out the studio is locked (Escape, the X, Cancel and the tools do nothing), and a Save that lands after the seller opened another photo no longer closes that photo's studio. | ImageEditor.jsx |
| PS-07 | P1 | Canvas memory: one full-size canvas per brush move, eleven per operation; only the live stack is ever released | Fixed | [studio] Canvas memory is bounded: one scratch canvas reused, operations drawn in place, snapshots shared when unchanged, a 24-step / 160 MiB history whose dropped entries are zeroed, and everything zeroed on close. Desktop probe, 1600x1200 photo: before 366.2 MiB after 4 rotates, 659.2 after 4 undos and 4 redos, 959.5 after on… | editorLayers.js, ImageEditor.jsx |
| PS-08 | P1 | Reordering is drag-only for a finger: no Move earlier, Move later or Make main photo (WCAG 2.2 SC 2.5.7) | Fixed | [photos] Every photo tile has one options button (⋯, 'Options for photo N') next to the bin. It opens a sheet with Make main photo, Move earlier, Move later, Edit photo and Delete photo. The sheet stays open across moves and says each one in its own status line ('Moved to position 3 of 8.', 'Moved to position 1 of 8: it's the m… | PhotoTile.jsx, PhotoOptionsDialog.jsx, PhotosCard.jsx, useDragReorder.js |
| PS-09 | P1 | Restore item is inert on photos cut before the studio opened, and cannot undo Erase BG | Fixed | [studio] A photo cut before the studio opened now opens over the photo as shot, so Restore item can bring back what the cut took, and says so plainly when there is nothing to bring back; the Restore brush also takes away Erase paint, so Erase can be undone with the brush as well as Undo. | ImageEditor.jsx, editorLayers.js, photoFile.js |
| PS-10 | P1 | Tile bin fails non-text contrast (2.77:1) and is a 32 px target; the Main badge is 10 px | Fixed | [photos] The bin and ⋯ are solid chips: card colour with a border-line-control edge (3.6:1 light, 3.7:1 dark on the card) and an ink-secondary icon (7.0:1 light, 7.0:1 dark, computed from tokens.css). Against any photo, either the light fill or the darker edge stands out by at least 3:1. They are drawn 36px under a finger and 2… | PhotoTile.jsx, PhotosCard.jsx |
| PS-11 | P1 | Compare is press-and-hold only and cannot be operated from the keyboard (WCAG 2.1.1) | Fixed | [studio] Compare is a toggle button with a pressed state that works by tap, click, keyboard and screen reader; a touch on the photo ends it without painting, and the photo's name says which picture is shown. | ImageEditor.jsx |
| SH-01 | P1 | AI review footer ("Approve and Continue", merge) sits behind the tab bar | Already fixed | Same defect as NL-03, verified as above. | — |
| SH-02 | P1 | Notifications and messages panels open partly off the left edge of every phone (live today) | Already fixed | Existing leg 'notifications open as a full-screen sheet over an inert page' [iphone] and new leg 'the notifications sheet fits every phone and Back closes it; Messages opens its screen' [se, android, iphone, max]. Also mobileHeader.test.jsx 'opens notifications as a dialog' and 'goes straight to the Messages screen'. | mobileHeader.test.jsx |
| SH-03 | P1 | Header does not fit: sideways overflow on small phones and on 768-939px windows; search collapses to 62px | Fixed | [shell] Phones and the 768-1023px windows were fixed by the foundation (verified). At 1024px the desktop bar still overflowed by 88px with tokens, messaging and a 30-character eBay name; now only the eBay name truncates and nothing overflows. Desktop at 1280 looks as before (screenshots viewed). | TopBar.jsx |
| SH-04 | P1 | Sticky top bars slide under the status bar / notch / Dynamic Island in the native shells | Already fixed | Existing leg 'the app bar sits under the status bar and its buttons are finger-sized' [se, android, iphone, light and dark]. New leg 'sticky bars stop under the app bar, clear of the status bar, and their buttons take a tap' [iphone] covers Settings' section nav after a 1500px scroll and Manage's selection bar after ticking a c… | — |
| SH-05 | P1 | No single system for insets, tab-bar height, keyboard and sticky offsets; keyboard not handled at all | Already fixed | lib/viewport.js (foundation) owns --top-chrome, --bottom-chrome and --keyboard-inset, and its keyboard cases in viewport.test.jsx pass. The tab-bar, app-bar and landscape-inset legs pass. | lib/viewport.js, viewport.test.jsx |
| SH-06 | P1 | The listing editor is not a full-screen flow on phones | Already fixed | Existing leg 'an open listing takes the whole screen and keeps its way back in reach' [se, iphone]. | — |
| SH-07 | P1 | Tab bar: unlabelled centre List action, 10px labels, no badges, "Settings" not "Account", no place for Messages | Already fixed | Existing legs 'the tab bar has five named, finger-sized tabs above the home indicator' [se, android, iphone, max, light and dark] and 'at the largest text size the bars still fit and still name their tabs' [se, iphone]. | — |
| SH-09 | P1 | Opening a listing from a scrolled list lands at the end of the editor; closing it loses the list position | Fixed | [shell] Opening a listing from a scrolled list starts the editor at its first field; closing it, or Back, puts the list back where the seller left it; a tab tapped to starts at the top. history.scrollRestoration is manual and positions live in a module-level Map per screen (view + sub-tab), not in history.state. A restore waits… | scrollMemory.js, App.jsx, main.jsx, back.js |
| SH-10 | P1 | Back during the "Publishing..." overlay closes the editor; the result is reported nowhere | Fixed | [ui] LoadingOverlay takes Back for as long as it is up (useBackButton(() => true, 100)), so Back during 'Publishing...' no longer closes the editor under it; the browser's Back is put back by the existing back chain. | AIStatus.jsx |
| SH-12 | P1 | Messages on a phone: reply box behind the tab bar, no tab, entry only through the clipped panel (flag-gated) | Fixed | [messages] Messages on a phone is two levels: the list (as long as its rows) and the conversation as a screen of its own with a flow-header carrying Back, the buyer and the listing (a link to it when the listing is one of the seller's records). The hand-measured h-[calc(100dvh-14rem)] is desktop-only now (desk:); the phone layo… | MessagesView.jsx, MessageThread.jsx, Composer.jsx, phoneShell.js |
| SH-13 | P1 | After a reload or WebView process death the open listing is not restored; on Android nothing is | Fixed | [shell] After a reload (iOS killing the web process, a pull to refresh) the listing that was open is open again on the screen it was on, for the same account only, once that account's listings are in, and never over a screen or listing the seller already moved to. The same listing is not reopened twice within 10 s, so a reopen… | back.js, useReopenListing.js, App.jsx |
| AI-13 | P2 | The app and its policy pages fetch fonts from Google; neither policy names Google | Partly fixed | Remaining: Self-host fonts on the marketing site or name Google Fonts in its policy. | index.html, test_csp_script_hashes.py, test_security_headers.py, privacy.md |
| AU-04 | P2 | A session cannot be issued in the second its account's sessions were revoked (blocks AU-03) | Fixed | [auth-limits] A session token carries its account's generation (rv), so a session can start in the very second the account's other sessions were revoked; older tokens keep the iat rule. | auth.py, db.py |
| AU-07 | P2 | Every per-address limit trusts a header the client can send | Fixed | [auth-limits] Fly-Client-IP is believed only when the app runs on Fly (FLY_APP_NAME set); elsewhere the socket address is used. Every per-address limit counts an IPv6 /64 as one client. | config.py, deps.py, main.py (six limiter key lines) |
| AU-08 | P2 | Sign-up confirms which addresses have accounts | Needs owner | Remaining: Owner confirms accepting address enumeration at sign-up for launch; closing it means sign-up by emailed link. | — |
| AU-09 | P2 | Addresses are never verified and cannot be corrected | Partly fixed | Remaining: Verification mail at sign-up and a password-checked address change (post-launch per audit). | AccountHeader.jsx |
| AU-10 | P2 | A session ends 30 days after sign-in however much it is used | Fixed | [auth-limits] A session in use renews itself through /api/auth/me after 7 days (new cookie, or token in the JSON for Bearer clients), capped at 180 days from the sign-in. | auth.py, auth.py |
| AU-11 | P2 | The catch-all 500 answer carries no CORS headers, so the native app cannot read it | Fixed | [auth-limits] The catch-all 500 carries CORS headers for the app shells, so the native app can read the support reference. | main.py |
| AU-13 | P2 | One key does four jobs, and the checklist's advice to split it would disconnect every seller | Fixed | [auth-limits] Setting TOKEN_ENCRYPTION_KEY no longer disconnects every seller: the derived key stays a fallback, new values go under the explicit key, crypto.reencrypted gives the storage layer a copy under the new key, and a key that is not a Fernet key is ignored and reported. Sessions, connect tickets and the OAuth state eac… | crypto.py, auth.py, admin.py, config.py |
| CO-08 | P2 | Nine short read-modify-write routes still use the blind upsert | Fixed | [consistency] Quick edit, refine, Buy, resolve-conflict, the price-drop/store-shelf bookkeeping, accept-notes, the merge's master write, photo adoption and both end routes now apply only their own change onto the row as it is under the lock; a sale always lands. | main.py, listing_writes.py |
| CO-09 | P2 | An upload has no recorded owner until its first draft row is written | Not fixed | Remaining: Call record_session_owner in upload and bulk_upload when the id is minted (also unblocks ME-08). | — |
| CO-11 | P2 | No two-user isolation suite, no injected-writer tests, and CI never executes a row lock | Fixed | [consistency] Two sellers on one server: a second seller and a logged-out caller make 65 attacks on 63 listing/photo/job/notes/import-status/notification/marketplace/reference routes (path and body ids), plus the two sale-event routes in their own test, and are refused or answered about their own things only, with the victim's… | test_two_sellers_cannot_reach_each_others_work.py, test_every_scoped_route_checks_the_owner.py |
| CP-09 | P2 | Job recovery after a reload or process death covers only bulk batches and a paused question | Fixed | [store] Client half for the store's own jobs: a store import and the AI jobs of a split are written under the seller (thryft-u:<id>:import, :splits) while they run, re-attached when the next launch confirms the same seller (spinner and progress come back, the screen catches up at the end), crossed off when they end, dropped aft… | store.jsx, store.jobsCarryOnWhenTheAppGoesAway.test.jsx |
| CP-10 | P2 | Sign-out leaves seller-specific keys on the device; device keys are not account-scoped | Fixed | [store] Sign-out and account switching leave nothing behind. lib/localPrefs gained account-scoped helpers (thryft-u:<id>:<name>, forgetAccount, forgetOtherAccounts, forgetUnscopedAccountData). Explicit sign-out (and account deletion) removes the seller's scoped keys in local and session storage, thryft-account, and the still-un… | localPrefs.js, localPrefs.test.js, store.jsx, store.theNextSellerFindsNothingOfTheLast.test.jsx |
| CP-11 | P2 | Cold start makes redundant requests, including the listings page twice | Fixed | [home] Home's own part of this finding. DuplicateListings is mounted only for a signed-in seller with a reachable server, and not while the session is still being checked, so a signed-out visitor's Home no longer asks for /api/ebay/duplicates. /api/insights is asked once on a cold start and reused for 60 s per account and store… | Dashboard.jsx, Suggestions.jsx |
| CP-13 | P2 | One 107-key context re-renders every consumer on any change | Partly fixed | Remaining: Split the context (session/listings/shell/notifications) behind useApp; render-count test. | store.jsx, store.unchangedListingsKeepTheirIdentity.test.jsx |
| CP-14 | P2 | Every nav screen is in the 574 kB entry chunk | Fixed | [shell] List, Manage, Settings and Shop are files of their own. They are fetched in the background once the app is idle (requestIdleCallback with a 4 s timeout, a 1.5 s timer where there is none, or the first touch or key), so a tab tap still draws its screen in the same commit as the tap. Messages is fetched only when opened.… | lazyRoute.jsx, App.jsx, staleBuild.js, ErrorBoundary.jsx |
| CP-17 | P2 | Native value gaps: share and export on Android, haptics, restored activity results | Not fixed | Remaining: Add @capacitor/share, @capacitor/filesystem, @capacitor/haptics and route export/haptics through them; device check. | — |
| DA-18 | P2 | Tokens dialog: 36 px buy buttons, 10 px label, faint unit price | Fixed | [account] Tokens dialog: each pack's buy button is 48px on a phone and named for what it buys ('Buy 500 tokens for $19.99'), the inline Log in link and the Recent activity toggle are finger-sized, the Best value badge and unit prices are readable, and faint grey text is secondary ink. Nothing about what is sold or when changed. | TokensDialog.jsx |
| DA-19 | P2 | Settings forms: missing input-purpose attributes and small controls | Fixed | [account] Settings fields say what they are for (postal-code with numeric keypad, offer and ad-rate percentages, quantity, nickname, reference URL with no autocapitalise/autocorrect, Return moves on then saves), typed fields save from a form whose Save button is the retry and sends once, controls are 48px on a phone, and every… | SaveStatus.jsx, useAutosave.js, PrefControls.jsx, ShippingSection.jsx |
| DA-20 | P2 | Crosspost wizard and policy dialog: 16 px checkboxes, hover-only reasons, low-contrast chips | Fixed | [messages] The crosspost wizard and the eBay policy terms are the whole screen below the sm width (fullOnMobile) with their buttons pinned to the bottom of the dialog. The wizard's tick boxes are 48px rows whose words are their labels; what Etsy still wants from a listing is written out ('Etsy category - Pick an Etsy category o… | CrosspostWizard.jsx, PolicyTermsDialog.jsx |
| DA-21 | P2 | Operator-facing text is shown to sellers | Fixed | [account] On the Account screen a seller is told what they can do, not which server setting is missing: 'Connecting eBay isn't available right now' with what it means (nothing published goes live, drafts are kept) and where to ask; the same for a cross-posting marketplace; background removal says photos upload as they are; Test… | ConnectUnavailable.jsx, EbayAccountSection.jsx, MarketplaceConnections.jsx, BackgroundRemovalCard.jsx |
| DA-22 | P2 | No automated phone-viewport coverage of these screens | Partly fixed | Remaining: Add a store-shell no-purchase-wording assertion; wire npm run phone into CI. | frontend/scripts/phone.mjs, scripts/phone/harness.mjs, harness.mjs, account.mjs |
| DA-23 | P2 | Log out leaves the 30-day bearer token valid on the server (cross-reference) | Fixed | Logout revokes the presented session server-side (backend/routers/auth.py:97-120, db.revoke_session; 8eeb241; test backend/tests/test_logout_ends_the_session.py); the Account rows say what each does (settings/rows.jsx:264). | backend/routers/auth.py, backend/tests/test_logout_ends_the_session.py, settings/rows.jsx |
| DS-12 | P2 | Dialog on phones: actions are not pinned, background is not inert | Fixed | [ui] Dialog: title bar, a body that alone scrolls, and an optional pinned footer (the confirm uses it); describedBy -> aria-describedby; initialFocus; Close is a full-size icon button; below sm every dialog is a sheet on the bottom edge clear of the home indicator. While the visible part of the page differs from the layout view… | Dialog.jsx, visibleFrame.js, Toaster.jsx |
| DS-13 | P2 | Toasts: no standing live region, short lifetime, small faint dismiss | Fixed | [ui] Toasts: two live regions (polite, and assertive for errors) stand on the page from the start and each toast is spoken once through them; a toast lives about 70 ms a character (5 s minimum, 8 s for errors and toasts with an action, 30 s cap), pauses while a pointer or the focus is on it, with a 2 s grace; dismiss is drawn a… | Toaster.jsx, visibleFrame.js |
| DS-14 | P2 | Reduced motion is honoured by CSS but not by Framer Motion | Fixed | [ui] The CSS half: under reduced motion .animate-spin turns at 2.4 s a turn instead of whirling. (MotionConfig reducedMotion='user' was already in main.jsx.) | tokens.css |
| DS-16 | P2 | Focus rule forces border-radius 6px on every focused control | Fixed | [ui] The unlayered :focus-visible rule no longer sets a 6px border-radius, so a focused pill or field keeps its corners. | tokens.css |
| DS-17 | P2 | No color-scheme per theme; hard-coded select chevron colour | Fixed | [ui] :root declares color-scheme: light and .dark color-scheme: dark; the Select chevron is a per-theme token (--select-chevron) in the --text-secondary ink. | tokens.css, fields.jsx |
| DS-18 | P2 | Progress bar has no accessible name; AI status rotates a live region every 2.2s | Fixed | [ui] BrandProgress takes label -> aria-label (falling back to its caption, then 'Progress'); AIStatusCard and LoadingOverlay say their first message once and the rotating line is for the eyes only; the status card's line wraps. | Progress.jsx, AIStatus.jsx |
| ED-11 | P2 | Section order and grouping differ from the owner's layout; marketplace selection is not a section | Not fixed | Remaining: Reorder per the owner's layout; add a Marketplaces section; collapse Search preview on phones. | — |
| ED-12 | P2 | Card quick controls: a failed price save leaves the unsaved number on screen; controls are 36px with 13px text | Fixed | [drafts] A card edit the server refuses goes back to the saved value at once, and a 'Not saved: price $60.00' note with the server's reason, Retry and Discard sits under that control (role=alert) until it is resolved; the same for the format and the category. The shipping box takes the same path (useDraftPatch with the same not… | PriceQuickEdit.jsx, CategoryQuickPick.jsx, FormatQuickPick.jsx, DraftsStrip.jsx |
| ED-13 | P2 | reach.mjs checks one phone width and none of the states where the bar is tallest | Partly fixed | Remaining: Keyboard-height viewport leg for the editor bar; extend or retire reach.mjs. | reach.mjs, scripts/phone/editor-cards.mjs, harness.mjs |
| IN-05 | P2 | No process-wide cap on concurrent image decodes or drafting workers (2 GB VM, no swap) | Partly fixed | Remaining: Process-wide drafting-worker semaphore; owner decision on swap_size_mb in fly.toml. | workload.py, images.py, cutouts.py, test_only_so_many_photos_decode_at_once.py |
| IN-06 | P2 | Deletion queue retries every row every pass, oldest first, with no backoff or circuit breaker (head-of-line blocking) | Partly fixed | Remaining: Pass force=True at boot and in the operator's run-now. | deletion_queue.py, test_a_stuck_erasure_does_not_starve_a_new_one.py, test_the_erasure_pass_stops_when_the_bucket_is_down.py, main.py |
| IN-07 | P2 | ebay_deletion_notices is never pruned | Fixed | [media-pipeline] Finished eBay deletion notices (done, no_match) are pruned DELETION_NOTICE_TTL_DAYS (30) after they were carried out, in batches, at the end of each drain pass; pending and failed notices are never pruned; 0 keeps them for ever. A redelivery after pruning is carried out again, harmlessly. | db.py (prune_deletion_notices), deletion_queue.py, config.py, .env.example |
| IN-08 | P2 | /media answers 404 for an offloaded photo or video while the R2 latch is tripped | Fixed | [media-access] While a configured bucket is latched off (a failed start; objstore._RETRY_AFTER), a photo or video that is not on the volume answers 503 media_unavailable with Retry-After: 30, not 404. eBay therefore comes back for it rather than dropping it. 404 stays for an install with no bucket configured. The audit's altern… | media_access.py (_nowhere_to_look) |
| IN-09 | P2 | Monitoring cannot see a bucket failing after boot, stuck erasure or refund backlogs, memory, or restart loops | Fixed | [infra] /api/ready keeps its checks and its 503 rule. It adds backlog.erasures_overdue and backlog.refunds_overdue (older than 24 h, computed every 10 min away from the request path), uptime_s, and restarts.unclean_24h. object_storage.degraded now also reflects bucket failures after boot. /api/admin/diagnostics gains a runtime… | vitals.py (new), db.py (oldest_owed_erasure), jobstore.py (clean_stop_recorded), ready, _lifespan) |
| IN-10 | P2 | Every merge is a hard restart with no grace period or rollback path, and it consumes a batch's resume budget | Fixed | [infra] A deploy no longer uses up a batch's resume budget. The stop signal and the shutdown both write jobs/clean-stop.marker, which names the jobs left unfinished. The next boot reads the marker once and does not count that restart against BULK_MAX_RESUMES. A batch is excused at most MAX_CLEAN_STOPS=5 times, and a crash leave… | lifecycle.py (new), jobstore.py (clean-stop section), main.py (_lifespan, _resume_interrupted_batches, _draft_bulk_items), Dockerfile (CMD) |
| IN-11 | P2 | Alembic cutover not done, the documented order cannot work, legacy drift is predicted, and CI has no PostgreSQL | Partly fixed | Remaining: CI PostgreSQL upgrade/check job; reconcile revision written against the production diff (owner provides it); fix the checklist entry. | RUNBOOK.md, LAUNCH_CHECKLIST.md, .github/workflows/gates.yml |
| IN-12 | P2 | Error archive files rows from three days under one day's key and keeps user_id with no retention, outside erasure | Fixed | [media-pipeline] A day's archive object holds the failures whose first..last sighting overlaps that day and nothing that names a person (see ME-06). And, from infra's review hand-off: a write that could not READ the day's object (bucket unreachable, timeout, refusal) no longer replaces it with the fresh rows alone; only an obje… | logarchive.py |
| IN-13 | P2 | Volume is 1 GB while one permitted batch is 400 MB; the disk thresholds sit within 200 MB of each other | Needs owner | Remaining: Owner runs `fly volumes list` and approves extending the volume to 3 GB (irreversible). | — |
| IN-18 | P2 | A HEIC that fails to decode becomes an all-black photo with no error (photo-pipeline area) | Fixed | [media-pipeline] A HEIC whose decode fails is refused with images.UNDECODABLE instead of becoming an all-black listing photo (pillow_heif swallows the failure into a zero raster). A good HEIC still decodes. | images.py (decode_whole) |
| ME-08 | P2 | Unsaved uploads, job mirrors and owed-refund files outlive the account; orphaned R2 objects can be stranded | Partly fixed | Remaining: Record the owner when the upload routes mint an id; have the orphan sweep enqueue media_purges; extend test_purge_leftovers.py. | main.py, ebay_deletion.py, db.py, test_a_deleted_account_leaves_no_trace_behind.py |
| ME-09 | P2 | JPEG comment segment survives into every derived and published copy (EXIF, GPS, XMP and ICC are stripped) | Fixed | [media-pipeline] Derived JPEG copies no longer carry the source's comment segment: the photo pass's working copy (images._save_atomic, so write_jpeg and the /api/edit-image result too), thumb_jpeg and quarter_turns_jpeg (sent to the AI provider), vision_copy, and the JPEG sent to Photoroom (cutout_api.jpeg_payload). A comment o… | images.py, cutout_api.py |
| ME-10 | P2 | File-validation gaps: all 44 Pillow decoders reachable, a 113-byte truncated file accepted as a 59 MP photo, hostile filenames give a 500 and a false… | Partly fixed | Remaining: Wire upload_suffix into the upload routes; route the remaining decode sites through open_image; add the NUL-filename test; check HEIC/MPO/AVIF samples. | images.py, test_a_photo_is_opened_only_by_the_decoders_it_needs.py, main.py, image_import.py |
| ME-11 | P2 | No per-account storage quota | Partly fixed | Remaining: Call the check in upload, bulk upload, upload-more and video routes; owner to set the limits. | test_an_account_cannot_store_without_limit.py, workload.py |
| ME-12 | P2 | R2 client has no timeouts and is initialised under a lock | Fixed | [infra] The same fix as IN-02: bounded timeouts and retries on the R2 client, and no network call under the init lock. | objstore.py |
| MG-12 | P2 | Phone grid shows about one card per screen under 300-350 px of chrome | Fixed | [manage-grid] A phone opens Manage on the dense list (below 640px, until the seller picks a layout; a pick is kept at any width), and there is less above it: the 'Manage' heading is for screen readers only on a phone (the app bar names the screen), Sync with eBay, Export and the layout choice move into one ⋯ ('Sync, export and… | ListingsView.jsx, ManageView.jsx, manageHarness.jsx, aPhoneOpensManageOnTheDenseList.test.jsx |
| MG-13 | P2 | Tabs row hides saved views, the sort order is invisible on phones, the filter panel is 1,590-1,704 px inline | Fixed | [manage-grid] The tabs row's half: the row fades at whichever end has more tabs or saved views beyond it, the pills are finger-tall, and each tab is described by what it holds (aria-describedby, and on a phone the Inactive tab's line is visible text). The Active tab's count chip failed axe colour contrast (3.51:1 on the selecte… | ListingsView.jsx, manageSaysWhatEachTabHolds.test.jsx |
| MG-14 | P2 | Information carried only by title tooltips is unavailable on touch | Fixed | [manage-grid] What a card or tab only said in a title tooltip is on screen on a phone: why another marketplace turned the listing down, where an offer is answered and how long is left (or eBay's 48-hour rule when the deadline is unknown), an old listing named as 'Live 60+ days' rather than 'stale', and words for a screen reader… | ListingCard.jsx, ListingsView.jsx, listingCardOnAPhone.test.jsx, manageSaysWhatEachTabHolds.test.jsx |
| MG-15 | P2 | Closing an untouched live listing still asks 'Close this listing?' (editor area) | Not fixed | Remaining: Ask only when the live listing has unsent edits; update editorHeader.test.jsx and publishBar.test.jsx. | — |
| MG-16 | P2 | Bulk amount panels open the keyboard at once; the stuck bar grows to 36-45% of the screen | Fixed | [manage-tools] On a phone the selection bar is one row (tick box with the count, the two most used actions, More) and stays under a fifth of the screen when stuck. Every amount panel (lower prices, discount, add to sale, offers, store category) opens as a bottom sheet in which nothing takes focus or raises the keyboard until th… | LiveBulkBar.jsx, BulkAmountPanel.jsx, sheet.jsx, DiscountFields.jsx |
| MG-17 | P2 | Nothing in CI exercises Manage at a phone viewport | Fixed | [manage-grid] Phone legs for Manage, run by npm run phone: 29 checks over se, android, iphone and max with 0, 3, 60 and 300 listings, light and dark, 200% text, the selection mode, the card menu (list and grid), the tabs row, the empty states and a desktop guard (grid, header buttons, view toggle and round card buttons unchange… | manage.mjs |
| NL-13 | P2 | Help and explanations in this flow exist only as hover titles (= DS-10, ED-08) | Fixed | [review] What the step's controls do is said on the screen, not in hover titles. The batch header and the single question each carry a short line: press Retry and say what it is; tap a line to see its photos, merge it or leave it out; 'It's more than one item'; nothing is drafted until you approve. The merge bar says what mergi… | AiNotesStep.jsx, PhotoRow.jsx, PriceBox.jsx |
| NL-14 | P2 | AI consent is asked after the screen already says 'Uploading' and a decline is shown as an error (per-device, unversioned flag = CP-03, DA-02) | Partly fixed | Remaining: await ensureAiConsent() before setBusy/beginBulk; quiet decline in bulk; update uploadNotes/aiNotesStep tests. | UploadPhase.jsx, store.jsx |
| NL-15 | P2 | A photo the server could not read disappears without a word | Not fixed | Remaining: photoFailureMessage helper, toasts in process/addImages, per-file errors in batch status; tests. | — |
| NL-16 | P2 | Publishing never mentions how unsure the AI was; ConfidenceBadge shows 'medium' for an unknown level | Fixed | [drafts] A run's confirm says how many of the drafts the AI was unsure of and names them. With some sure and some unsure it asks 'Publish 3 of these 4 drafts live?': 'Publish 3' sends only the sure ones and the unsure ones stay ticked as drafts (the summary says 'Kept 1 the AI wasn't sure about as a draft'); 'Review first' publ… | DraftsStrip.jsx |
| NL-17 | P2 | A single upload's question cannot be abandoned, and nothing shows that it is waiting | Not fixed | Remaining: Wire onDiscard in UploadPhase/BulkMode (confirm, cancel job, clear ASK_KEY); server purge of a cancelled paused single upload. | — |
| NL-18 | P2 | Camera capture is one shot per round trip, captures live only in the page, and a denied permission looks like a cancel | Not fixed | Remaining: Native camera loop with permission handling, or the input re-open fallback; device check. | — |
| NL-19 | P2 | Four full-resolution decodes at once on a phone (memory risk with 48MP photos; inferred) | Fixed | [platform] downscaleAllForUpload(files, { onProgress, signal, limit }) prepares a pile as many at once as decodeBudget() allows: an allowance from navigator.deviceMemory (64 MB per GB, 128-768 MB; 256 MB on a phone that does not say, 768 MB on such a desktop), at most cores-1 and never more than four. Each photo is costed from… | api.js, uploadDownscale.test.js |
| NL-20 | P2 | On a draft card the blocker names the field but does not navigate to it | Fixed | [drafts] Card half: each blocker on a draft card is a button. Price, Starting bid and Buy It Now price put the seller in that card's price box, on screen; eBay category opens the card's category matches; Etsy's format blocker focuses the format box; a blocker the card has no control for (Photos, Title, Condition, Quantity, Pack… | DraftsStrip.jsx |
| NL-21 | P2 | Only item specifics are marked read / inferred / typed; the AI's title, description, condition, category and price look like confirmed values | Fixed | [editor-cards] Cards side. For a draft that carries ai_confidence, the title, description, condition, category and price each say 'Suggested by AI. Check the <field> before you publish.' (amber 'The AI wasn't sure' for title and price when confidence is low, the fields ai_confidence speaks for) until the seller edits the field… | cards.jsx, Details.jsx |
| OA-06 | P2 | Account scope is not validated at three edges (ticket ignored when the browser has a session; callback never checks the user or the session) | Fixed | [oauth] The ticket outranks the browser's session. A valid ticket decides the account, and a session skips the confirm page only when it names that same account. When they differ, the confirm page names both accounts. An expired or garbled ticket is refused, never replaced by the session. A deleted or disabled account's ticket,… | main.py |
| OA-07 | P2 | Failed connects dead-end or mislead (raw JSON pages, 'All done' on failure, a decline reads as expired, toast trusts the URL) | Partly fixed | Remaining: Confirm against /api/ebay/status before the success toast; declined bucket in the client; update the disconnect hint. | main.py, store.jsx |
| OA-08 | P2 | Legal pages opened from the app link into the full web app (and its checkout) inside the in-app browser | Not fixed | Remaining: Add the native marker and hide onward links on the legal pages when it is present. | — |
| PB-08 | P2 | Recovery lookup has two states and an adopted item is taken on trust | Partly fixed | Remaining: Check an adoptee's status (ended -> settle; active with dirty fields -> push_edit); three-state lookup in create_on_ebay; confirm the not-found code in the sandbox; tests. | ebay_trading.py, listing_sync.py, ebay_provider.py |
| PB-10 | P2 | Relist has no server-side double-submit guard | Not fixed | Remaining: Return the existing unpublished clone of the source; test_a_second_relist_returns_the_same_draft. | — |
| PB-14 | P2 | A Trading create eBay answered with success but no item id was filed as a refusal: the attempt was settled failed, so a later publish under a new key (after an edit) could put up a second listing | Fixed | It is an unknown outcome now, as the Listing API's create already treated the same answer: the ledger looks the listing up by its SKU before anything is sent again, adopts it when found, and Check again settles it. The seller is told eBay took the listing without saying which one it made. Contract tests on both clients (test_the_publish_contract_holds_on_both_apis.py: not sent again, found at once, adopted by Check again); on the old Trading code all three Trading runs fail. | backend/services/ebay_trading.py, backend/services/ebay_listing_api.py, backend/tests/test_the_publish_contract_holds_on_both_apis.py, backend/tests/test_a_publish_that_may_have_landed_is_checked_before_it_is_sent_again.py |
| PS-12 | P2 | Desktop toolbar hides Redo and Compare behind an unmarked horizontal scroll | Fixed | [studio] No tool hides behind an unmarked horizontal scroll: the desktop toolbar wraps, and phones use the labelled rail. | ImageEditor.jsx |
| PS-13 | P2 | Nothing prompts the seller to check an automatic cutout: no mark on cut photos, no end-of-run summary, failures never shown | Fixed | [photos] Client parts. A photo the device queue cut in this app session gets a scissors mark and 'background removed' in the photo button's name. The line under the grid explains the mark. The options sheet offers 'Use the photo as shot', which calls restore-original; the server also retires the cutout, and the mark goes. When… | queue.js, CutoutQueueBanner.jsx, PhotosCard.jsx, PhotoTile.jsx |
| PS-14 | P2 | After Stop, the photo in hand is still cut and saved, and the screen is never told | Fixed | [photos] Stop stops. Each run has an AbortController, and Stop or sign-out aborts it. The read and the matte stop, and once the signal fires nothing new is sent (no save, no cloud fallback). A save that has already gone out is not aborted: the server may already have done it. When it lands, the screen is told (onPhotoDone, then… | queue.js, service.js |
| PS-15 | P2 | In the studio the Photoroom fallback after a device failure is automatic, not explicitly requested | Fixed | [studio] The studio never hands a photo to the cloud by itself: when this device cannot cut it, a notice under the photo says why, that Use Photoroom sends the photo to Photoroom and what it costs, and Photoroom is used only when the seller presses Use Photoroom (or keeps the photo as it is). | ImageEditor.jsx |
| PS-16 | P2 | Deleting a photo is permanent on the server; there is no undo | Fixed | [photos] Client half. A deleted photo leaves the grid at once, and the toast offers Undo; there is no confirm (D5). The server delete is held until the first of: 30s pass (UNDO_WINDOW_MS), the editor closes or opens another listing, the app goes to the background, a publish or AI pass starts, or photos are added. It is then sen… | useListingForm.js (deleteImage and effects beside it), photoSync.js, PhotosCard.jsx |
| PS-17 | P2 | Restore windows are unchosen retention defaults: upload, as-shot copy and matte are swept after 12 h | Not fixed | Remaining: Owner to choose retention windows; move as_shot/ and mask/ to the prune_history (14 d) sweep; say in the Restore original confirm what it will restore from. | — |
| PS-18 | P2 | Save with nothing changed still rewrites the photo | Fixed | [studio] Save with nothing changed writes nothing and just closes; an edit still counts after its undo step has been pushed out of the history. | ImageEditor.jsx |
| SH-08 | P2 | Phone header duplicates the primary action, hides eBay state, and search changes screen on focus | Already fixed | mobileHeader.test.jsx: the bar holds search and notifications and nothing from the tab bar, and searching never closes an open editor. Phone legs for the app bar and the search field pass. | mobileHeader.test.jsx |
| SH-11 | P2 | Back does not dismiss open menus or header panels first; Back from a conversation leaves Messages | Fixed | [messages] Back from a conversation returns to the list (browser Back, Android Back through lib/back's handlers, and the header's Back), on the list's scroll position with the focus on the conversation that was open; Back from the list leaves Messages as before. The inbox preview closes on Back before Back leaves the screen. On… | MessagesView.jsx, MessagesInbox.jsx |
| SH-14 | P2 | Back walks through every tab ever visited instead of tab, Home, exit | Fixed | [shell] In the iOS and Android apps a tab switch replaces the history entry, so Back goes from any tab to Home and then leaves the app; a screen opened from a tab still stacks on it. On the web every screen still stacks, as a browser's Back is expected to. The Android Back order was checked: whatever is open first, then the scr… | back.js |
| SH-15 | P2 | Landscape and side insets: an iPhone in landscape gets the desktop layout under the notch | Fixed | [shell] Landscape half: a phone on its side gets the phone shell with every control out of the notch. The app bar's icons used to reach 8px into the right inset, under the sensor housing; they now lean into the gutter only where it is wider than the inset. No tab scrolls sideways in landscape. Whether to lock phones to portrait… | MobileHeader.jsx |
| SH-16 | P2 | Status-bar style and theme-color do not follow the in-app theme | Fixed | [shell] The browser's bar colour (<meta name="theme-color">, written before first paint) and, in the native shells, the status bar's icon style (SystemBars, or an older shell's StatusBar plugin) follow the app's own light or dark theme, not the phone's. A shell whose plugin is missing or refuses still starts and keeps following. | index.html, nativeShell.js, main.jsx |
| SH-17 | P2 | Dialogs on phones: centred modals with no safe-area or keyboard awareness; complex ones should be full-screen | Fixed | [manage-tools] The merge dialog's lists are sized in dvh (46vh was the large viewport, under the browser bar or keyboard), and the merge, split, sale and bulk dialogs open on a phone as bottom sheets capped to the visible screen above the keyboard (PHONE_SHEET). | MergeListingsDialog.jsx, SplitListingDialog.jsx, SaleDialog.jsx, sheet.jsx |
| SH-19 | P2 | Shell controls under 44px, text under 12px, inputs under 16px | Fixed | [manage-tools] Copy and sizes in these files: the note above Sales sends the seller to 'Account settings' instead of 'Settings'; the bar, sheets and Sales labels follow the phone type step. | SalesView.jsx |
| SH-21 | P2 | CI cannot see phone-shell regressions | Partly fixed | Remaining: Add the phone-shell run as a CI step that fails, not skips, when the CDP override is rejected. | scripts/phone.mjs, .github/workflows/gates.yml |
| AU-12 | P3 | The web app is handed the session token in JSON as well as in the HttpOnly cookie | Fixed | [auth-limits] Web pages no longer receive the session token in JSON; only the app shells (and clients with no Origin) do. Nothing in the current web build reads it. | auth.py, auth.py |
| AU-14 | P3 | Cookie-authenticated POSTs are not checked for origin | Fixed | [auth-limits] A write carried by the session cookie from another origin (including same-site hosts like thryftshop.com and 'null') is refused with a 403 before any route runs; the app's own pages, APP_ORIGINS, the app shells, Bearer requests, webhooks, OAuth callbacks, preflights and requests without Origin are untouched, each… | main.py |
| AU-15 | P3 | Smaller items: sign-up race, ticket checks, cookie precedence, user projection, operator tokens, limiter state | Fixed | [auth-limits] a: a sign-up race answers 409; b: a connect ticket dies with the sessions (see OA-09); c: a broken cookie no longer hides a valid Bearer header; d: sign-up, login and /me return a fixed projection of the user. e and f stay accepted as the audit says. | db.py, auth.py, auth.py |
| CO-10 | P3 | Media URLs of imported listings are guessable | Fixed | [media-access] Under enforce, an imported listing's guessable URLs (ebay-<item number>/img_NNN.jpg) open to a stranger only the photos of a listing that is or was live, which eBay shows anyone anyway. They open nothing of a listing that is not live, never the video, and nothing for an ebay- id with no row. Residual, inside what… | media_access.py |
| CO-12 | P3 | Job status, cancel, notes and import-status endpoints are owner-scoped | Already fixed | Still holds: job status, brief, cancel, every notes route, and import-status answer 404 to a second seller and to a logged-out caller, and leave the job untouched (isolation suite rows 'job status' .. 'import status'). | — |
| CO-13 | P3 | Every route taking a listing, session or job id checks the owner | Already fixed | Still holds and widened: the AST scan passes for every path-scoped route and now for 24 body-id routes; the behavioural suite confirms it with two real accounts. | — |
| CO-14 | P3 | No cache crosses app users | Already fixed | Still holds: re-read the process caches (ebay_offers._ELIGIBLE_CACHE, ebay_messages._CACHE, metrics._CACHE/_TRAFFIC_CACHE, ebay_notify._KEY_CACHE); all keyed by eBay token/account or public key id; this branch adds no cache. | — |
| CP-18 | P3 | Smaller items: Google Fonts at launch, dead token kept in the Keychain, stale comments, hidden tickers | Fixed | [platform] Expired token: a dead token is removed from the Keychain when /api/auth/me answers 200 with user null, or when an in-app request (not a password check) gets a 401 for the token it carried, through platform.forgetToken(), which only removes it if it is still the token in use. A 503 session lookup, a caller's own Autho… | platform.js, api.js, api.aDeadTokenIsForgotten.test.js |
| DS-19 | P3 | After-launch polish: disabled styling, dialog outline, text-rendering | Fixed | [ui] The dialog-panel item: a dialog panel no longer draws a focus ring around the whole sheet when opened from the keyboard. The other two items are listed under not_fixed. | tokens.css |
| ED-15 | P3 | Small defects: duplicated 'starting bid', truncated headline at 320px, swallowed spaces, quantity 0 | Fixed | [editor-cards] The items in these files: (1) an auction with no opening bid reads 'Starting bid', not 'Starting bid starting bid'; (3) the shipping line no longer doubles a noun ('30 day returns returns'); (4) a free-text condition descriptor can be typed with spaces (the picker keeps what is typed and hands the trimmed value o… | SearchPreview.jsx, cards.jsx, ConditionPicker.jsx, StoreCategorySelect.jsx |
| ED-16 | P3 | Checklist lead: the editor drops unsaved edits on every exit, no dirty flag | Fixed | The checklist lead was stale; it now says what was done and names the tests (50b147a). | LAUNCH_CHECKLIST.md |
| ED-17 | P3 | Checklist lead: loadCategoryMeta without request sequencing | Fixed | As ED-16 (50b147a). | LAUNCH_CHECKLIST.md |
| ED-18 | P3 | Checklist lead: a conflict answer does not reach the form | Fixed | As ED-16 (50b147a). | LAUNCH_CHECKLIST.md |
| IN-14 | P3 | Owed-refund records that are already settled, or whose ledger entry is gone, are never cleared | Fixed | [media-pipeline] An owed AI-token refund that is already settled, or whose ledger entry or account is gone, is cleared instead of retried for ever; it is kept only when the ledger could not be read. db.owed_refund_state answers from a successful ledger read only (raises StorageUnavailable otherwise), so a transient failure can… | db.py (owed_refund_state), owed_refunds.py |
| IN-15 | P3 | Boot runs the deletion pass and the refund pass twice concurrently | Fixed | [media-pipeline] The deletion pass and the refund-settling pass each hold a non-blocking module lock: a second pass started while one runs (boot's two starters) stands down with zero counts, and a pass that stood down is not lost (the running one, or the next, picks the work up). Fixed inside the services, not in _lifespan. | deletion_queue.py, owed_refunds.py |
| IN-16 | P3 | Rate-limit state is process memory: it resets on every deploy and would be per-machine if scaled | Needs owner | Remaining: Accepted for one machine; move the auth-failure counters to Postgres before adding a second machine. | — |
| IN-17 | P3 | Container runs as root | Not fixed | Remaining: Owner approval, then an entrypoint that chowns /data and drops privileges, proven with one docker build/run. | — |
| ME-13 | P3 | Video file names are guessable (video_<epoch seconds>.mp4) | Fixed | Video names are video_<16 hex>.mp4 from secrets.token_hex (c01c2c4). | backend/main.py, test_a_video_name_cannot_be_guessed.py |
| MG-18 | P3 | Merge dialog titles are not clamped on phones; Sales cards use 10-11 px labels and adjacent 36 px actions | Fixed | [manage-tools] Merge dialog: titles clamp to two lines, the Master and Merging pills sit under the title on a phone, rows stay under about 120px, quoted titles are cut at a word with an ellipsis, and both steps fit the screen. Sales cards: every label at 12px or more before the phone step, the name wraps to two lines on touch (… | MergeListingsDialog.jsx, SaleCard.jsx, SalesView.jsx, SaleDialog.jsx |
| MG-19 | P3 | Cards show offers and bids but not unread buyer messages | Not fixed | Remaining: Post-launch: message-count chip on the card; extend buyerOnTheCard.test.jsx. | — |
| NL-22 | P3 | Small inconsistencies: HEIC preview tile, Shop Mode accept list and stale comment, 320 px shell overflow, tall selection bar | Partly fixed | Remaining: Neutral tile with the file name when a preview fails. | ShopMode.jsx, UploadPhase.jsx |
| OA-09 | P3 | Ticket and state hygiene (replay within TTL, no revocation, shared key without domain separation) | Fixed | [auth-limits] A connect ticket works once (spent_tickets table), is refused once its account is gone, disabled or has cancelled its sessions, and is signed with a key derived for tickets only. The OAuth state has its own derived key and a labelled MAC, carries its issue time and expires after 10 minutes; a JWT can no longer be… | auth.py, db.py, e5a1c9d3b7f2_account_recovery_and_session_ends.py |
| OA-10 | P3 | MOBILE.md, APP_STORE.md and a code comment describe behaviour the binary does not have | Fixed for this build | MOBILE.md and APP_STORE.md describe the build as it is: connect inside the webview, the hosts it loads, the purchases switch (8d91b8e, 50b147a). The system-browser wording waits for OA-01. | MOBILE.md, docs/APP_STORE.md |
| PB-11 | P3 | Bulk price and offer runs can repeat work after a restart; no duplicate listings | Not fixed | Remaining: Post-launch: skip listings repriced since the interrupted run; classify offer transport errors as unknown. | — |
| PS-19 | P3 | Polish batch: ten small items (a-j in the report) | Partly fixed | Remaining: g (rotate under _cutout_lock), h (live-listing refusal on the cloud route for origin=queue); items a-e and j not verifiable without the report table. | turnedUpright.js, turnedUpright.test.js, ImageEditor.jsx, main.py |
| PS-20 | P3 | Checklist lead: ImageEditor Escape/backdrop bypass the AI-busy lock | Already fixed | studioStaysOpenWhileItWorks.test.jsx (foundation) still passes: Escape, the X and the backdrop during a background removal leave the studio open; extended so that Escape after the removal lands asks before discarding (PS-05). | studioStaysOpenWhileItWorks.test.jsx |
| SH-18 | P3 | z-index has no scale; ties at 40 and at 50 | Not fixed | Remaining: Define the z-index scale tokens and switch consumers. | — |
| SH-20 | P3 | Main screens are imported eagerly (deliberate; fine to leave) | Fixed | [shell] The same change as CP-14: the four tab screens are no longer in the entry chunk. Admin stays eager because it is about 2 kB and its panels already load on their own. | App.jsx, lazyRoute.jsx |
