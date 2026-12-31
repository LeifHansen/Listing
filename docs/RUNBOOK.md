# Thryft Shop operations runbook

What runs where, what a deploy does to the running server, how to roll back,
how to restore each store, and what to do when the health alarm fires.
Written in December 2026 from the code on this branch and the infrastructure
audit (findings IN-02 to IN-17 and PB-07).

Statements are marked where it matters:

- **Verified here**: run on a local copy on 2026-12-20, by a test in
  `backend/tests/` or a probe against a real uvicorn, a real PostgreSQL 16
  and a bucket endpoint that never answers.
- **Owner**: needs the Fly, Neon or Cloudflare console or CLI. Nothing in
  this document was run against production.
- **Not checked**: a platform fact from the documentation or the audit that
  still has to be confirmed on the platform.

## 1. What runs where

- **The app**: Fly app `listing-lfwjrg`, region `sjc`. One machine,
  `shared-cpu-2x` with 2 GB and no swap, always on
  (`min_machines_running = 1`). Fly's liveness check is `GET /api/health`
  every 15 seconds (`fly.toml`).
- **The volume**: Fly volume `data`, mounted at `/data`. One volume, one
  machine. Its size is in section 9.
- **The database**: Neon PostgreSQL at `DATABASE_URL`
  (`NEON_PRODUCTION_DATABASE_URL` is read as a second name).
- **Photos and videos**: Cloudflare R2, bucket `R2_BUCKET`. The error-log
  archives are kept there too, under `ops/errors/`.
- **Deploys and alarms**: GitHub Actions. `deploy.yml` deploys every push to
  `main`, and `health-watch.yml` reads `/api/ready` every two hours.

Some things exist in only one place. This is what each loss costs:

- **Only on the volume** (`/data`):
  - `sessions/` holds photos and videos not yet offloaded to R2. If lost,
    those photos are gone and their image URLs stop working.
  - `owed-refunds/` holds AI-token refunds the app owes sellers and has not
    settled yet. This is money. If lost, the refunds are forgotten.
  - `jobs/` holds job status for the last week, plus `clean-stop.marker`
    (section 4).
  - `boots.json` holds the last week of boots (section 7).
  - `exports/` holds generated exports. They can be made again.
  - `.secret_key` is the signing key, but only when `SECRET_KEY` is not set
    as a secret. If it is lost, every seller is logged out.
- **Only in Neon**: everything else. That covers accounts, listings,
  marketplace tokens (encrypted), sales, the deletion queue, error events
  and the audit log.
- **Only in R2**: offloaded photos and videos, unless the owner keeps a
  second copy (section 6).
- **Only in Fly's secrets**: the keys in section 2. Losing
  `TOKEN_ENCRYPTION_KEY` makes every stored marketplace token unreadable.
  So does losing `SECRET_KEY` when no explicit key is set. Every seller then
  has to reconnect (`backend/crypto.py`).

## 2. Secrets, by name

Set them with `fly secrets set --stage NAME=...`. `--stage` makes the value
land with the next deploy instead of restarting production at once (see the
README). Values never go in the repository.

- **The deploy refuses to ship without** `EBAY_VERIFICATION_TOKEN`. eBay
  turns off the account-deletion subscription when that endpoint keeps
  failing.
- **The deploy warns without** `ADMIN_TOKEN`, because
  `/api/admin/diagnostics` stays closed without it. It also warns when
  neither `SECRET_KEY` nor `TOKEN_ENCRYPTION_KEY` is set. The signing key,
  and the token key derived from it, then live in `/data/.secret_key`
  alone.
- **Core secrets**:
  - Database and keys: `DATABASE_URL`, `SECRET_KEY`, `TOKEN_ENCRYPTION_KEY`.
  - AI and eBay: `ANTHROPIC_API_KEY`, `EBAY_CLIENT_ID`,
    `EBAY_CLIENT_SECRET`, `EBAY_RUNAME`.
  - Photo bucket: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
    `R2_SECRET_ACCESS_KEY`.
  - Payments and photo cut-outs: `PHOTOROOM_API_KEY`, `STRIPE_SECRET_KEY`,
    `STRIPE_WEBHOOK_SECRET`.
  - Operator access: `ADMIN_TOKEN`, `ERROR_FEED_TOKEN`.
- **Only needed with their feature**: `GOOGLE_API_KEY`, `SERPAPI_KEY`, the
  `ETSY_*` and `DEPOP_*` keys, `EBAY_OAUTH_TOKEN` and the server-level
  `EBAY_*_POLICY_ID` values.
- **GitHub repository secrets**: `FLY_API_TOKEN`. It is never an app secret.

**Owner**: keep a copy of `SECRET_KEY` and `TOKEN_ENCRYPTION_KEY` outside Fly,
for example in a password manager. Neither can be issued again with the same
effect. A new `SECRET_KEY` logs every seller out. A new
`TOKEN_ENCRYPTION_KEY` disconnects every marketplace account.

## 3. Deploying

Every push to `main` deploys through `deploy.yml`, in this order:

1. The four gates run.
2. The secrets check runs.
3. `flyctl deploy --remote-only --no-cache --strategy immediate` runs.
4. A check waits until `/api/health` reports the new commit as `build`. It
   tries 20 times, 15 seconds apart.

Nothing rolls back by itself. If the last check fails, the workflow fails
and production stays as it is (section 5).

With one machine, a deploy replaces that machine: it stops (section 4), gets
the new image, and boots. The site is down from the stop signal until the new
process answers. The audit measured about 1.5 seconds from boot to the first
answer locally. `LAUNCH_CHECKLIST.md` still mentions "up to 60 s of model
warm-up", but that predates the removal of the on-server model. **Owner**:
`fly logs` around a deploy shows the real gap.

Before you merge:

- **Check what is running.** `runtime.in_flight` on `/api/admin/diagnostics`
  lists the drafting items and eBay publishes under way now.
- **A batch survives a deploy.** A photo batch interrupted by a deploy
  resumes at the next boot. Since this work, a deploy no longer counts
  against the batch's two resumes (`BULK_MAX_RESUMES`):
  - The stop writes a clean-stop marker, and the next boot reads it.
  - A crash or a kill for memory writes no marker. So a batch that keeps
    bringing the machine down is still given up after two tries.
  - The sixth deploy into the same batch does count
    (`jobstore.MAX_CLEAN_STOPS`). This stops a run of deploys from holding a
    batch forever.

  **Verified here** in `test_a_deploy_does_not_spend_a_batchs_second_chance.py`.
- **Prefer not to merge while a large batch is drafting.** The items in
  flight are drafted again after the boot, so the app pays for their AI calls
  twice, and the batch waits out the restart.
- **Avoid merging while a seller is publishing.** A publish cut off half-way
  can leave a live eBay listing that the app cannot confirm. Its create is
  written down as pending before it is sent; for its first five minutes the
  card says it is still being sent, and after that it reads as unknown (the
  boot sweep, `publish_attempts.sweep_at_boot`, or the next check). Either
  way the card offers **Check again** rather than **Publish**. Check again
  (`POST /api/listings/{id}/reconcile`) asks eBay by the listing's SKU and
  sends nothing; the next store sync also finds it (audit PB-02, PB-07 and
  PB-12). An auction is looked for among the seller's newest active listings
  by the same SKU, since eBay can't look one up by SKU directly (PB-03).

## 4. Stopping and deploying

This is what happens when Fly stops the machine, on every deploy and every
restart:

1. **Fly sends the stop signal.** It goes to the main process. The default
   signal is SIGINT (not checked). The main process is now uvicorn itself,
   because the Dockerfile `exec`s it.

   Before this work, `/bin/sh` (dash) sat between them. The shell held
   SIGINT and never passed it on, and SIGTERM ended the shell alone. Either
   way the server ran on until Fly's SIGKILL and never ran its shutdown.

   **Verified here** in `test_the_server_hears_the_stop_signal.py`, with both
   signals and the Dockerfile's own command. Before the change, the server
   was still running 30 seconds after SIGINT. After it, the server is gone
   within one to three seconds with its shutdown complete: 0.2 to 2.7
   seconds across runs here, depending on the signal and the machine's load.
   A server of the base commit, started without the shell, takes as long.
2. **The server drains open requests.** It stops accepting connections and
   gives open requests up to `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN` seconds to
   finish (default 3).

   **Verified here**: without that bound, a request stalled half-way (a phone
   losing signal mid-upload) held the shutdown for more than 30 seconds. With
   it, the request is cut at 3 seconds and the process exits in 3.2 to 3.8
   seconds.
3. **The app's own shutdown runs**, in this order:
   1. It writes `jobs/clean-stop.marker`, which records the batches that
      were running.
   2. It flushes the error log, for at most 3 seconds.
   3. It waits up to `SHUTDOWN_GRACE_S` (default 10) for drafting items
      and eBay publishes under way.

   From the signal on, no new drafting item starts; the rest of the batch
   waits for the next boot. A publish is seen through the lock it holds on
   its listing, so the shutdown waits for it although nothing in the publish
   code changed. Anything still running after the wait is logged by name as
   "shutdown: N unit(s) of work still running after ..., cut off by the
   stop".

   **Verified here**, in a scratch server with a 1-second drain and a publish
   holding its lock for 6 seconds. Before, after SIGTERM the process ended
   about a second after the signal and cut the publish off; after SIGINT it
   lingered for the publish, with no bound and only after its own shutdown
   had run. Now the shutdown waits for the publish under either signal
   (`test_a_stop_waits_for_an_ebay_publish_under_way.py`).
4. **Fly kills whatever is left** `kill_timeout` after the signal: 5 seconds
   by default (not checked).

With these defaults the marker is always written, because step 2 ends before
the kill. But a drafting item or a publish that needs more than those 5
seconds is still cut off by the kill.

`fly.toml` carries a proposal for the owner to approve, change or decline. It
is commented out and **not active**:

- `kill_timeout = '120s'`
- `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN = '75'`
- `SHUTDOWN_GRACE_S = '30'`

The size comes from one eBay Trading call, which may run 45 seconds. The cost
is downtime: no new request is served from the signal on. A deploy that
catches a slow publish keeps the site down for up to about two minutes. A
deploy with nothing in flight still stops within a few seconds, as it does
now.

If you change any of these:

- **Fit it inside `kill_timeout`.** The drain, plus the grace, plus 6 seconds
  for the two error-log flushes must stay inside it. A test fails if the
  drain alone does not fit
  (`test_the_drain_is_bounded_and_fits_the_platforms_grace`).
- **Write the drain in whole seconds.** `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN`
  takes no unit: uvicorn refuses `75s`, and the machine would not start
  (**verified here**).
- **Leave `kill_signal` alone.** The server handles SIGINT and SIGTERM the
  same way (**verified here**).

## 5. Rolling back

- **The normal way**: `git revert` the merge on `main`. The revert goes
  through the gates, and the deploy checks that production runs it.
- **The faster way** (**owner**; commands not checked):
  1. List the releases and their images:
     `fly releases -a listing-lfwjrg --image`.
  2. Run the previous image:
     `fly deploy -a listing-lfwjrg --image <previous image> --strategy immediate`.
  3. Check that `build` on `/api/health` names the commit you expect.
  4. Still revert on `main`. Otherwise the next merge ships the bad change
     again.
- **The schema**: the boot only ever adds (`_MIGRATIONS` in
  `backend/db.py`). An older image keeps working on the newer schema as long
  as every added column is nullable or has a default. A change that is not
  additive has to explain its own rollback in its pull request.
- **The volume** needs nothing. An older image reads the same job files and
  owed refunds.

## 6. Backups and the restore drill (owner)

None of this has been run, because it needs the consoles. During a drill,
never restore over the live volume or the production database branch.
Restore into something new, look at it, then delete it. Fill in the tables at
the end of this section each time.

### The volume (Fly)

1. Run `fly volumes list -a listing-lfwjrg` to get the volume id, size and
   region.
2. Run `fly volumes snapshots list <volume id>`. Check that snapshots exist,
   how often they are taken, and how long they are kept. The default is said
   to be daily, kept 5 days (not checked).
3. Restore a snapshot into a new volume:
   `fly volumes create data_restore_check --snapshot-id <snapshot id> --region sjc -a listing-lfwjrg`
   (not checked).
4. Look inside it from a temporary machine that serves no traffic. For
   example, use `fly machine run` with the app's image, the new volume at
   `/data`, no services, and a `sleep` command. Check that `jobs/`,
   `owed-refunds/` and a recent `sessions/` directory are there.

   Do not merge to `main` while that machine exists: a deploy updates every
   machine of the app.
5. Destroy the temporary machine, then the volume.

The steps to move production onto a restored volume were not worked out
here. Write them down during the first drill.

### The database (Neon)

1. Read the plan's history window (point-in-time restore).
2. Create a branch from a point in time, an hour back.
3. Against the branch's connection string, run the read-only schema diff
   (section 8) and a few row counts. Compare them with production.
4. Delete the branch.

### The bucket (Cloudflare R2)

1. Find out what protects objects from an accidental delete or overwrite: a
   second copy, or versioning or lock rules where the plan has them. The app
   keeps no copy of its own.
2. Fetch one offloaded photo by its key and compare it with the listing it
   belongs to.
3. Decide on a lifecycle rule for `ops/errors/` (audit IN-12).

### Results

| Date | Store | What was restored | Time taken | Result | By |
|---|---|---|---|---|---|
| | Volume | | | | |
| | Neon | | | | |
| | R2 | | | | |

State the recovery point and recovery time after the first drill:

| Store | Recovery point (what can be lost) | Recovery time |
|---|---|---|
| Volume | everything since the last snapshot | |
| Neon | within the history window | |
| R2 | everything, unless a copy exists | |

## 7. Health and alarms

`health-watch.yml` reads `/api/ready` every two hours, at minute 17, through
`.github/scripts/check_health.py`. It fails the run, which emails and
notifies, when any of these holds:

- The app is not ready (503). That means storage is not writable, free disk
  is under `READY_MIN_DISK_MB`, or the database is configured but
  unreachable.
- Less than 400 MB is free on the volume (`MIN_FREE_MB`).
- `object_storage.degraded` is true (section 10).
- **New**: `backlog.erasures_overdue` or `backlog.refunds_overdue` is true.
- **New**: `restarts.unclean_24h` is 3 or more.

A build that does not send the new keys raises nothing for them (**verified
here**, `test_the_health_alarm_reads_what_the_app_serves.py`).

### New on `/api/ready`

This endpoint is public, so it carries booleans and numbers only.

- `backlog.erasures_overdue`: an erasure someone asked for has waited more
  than a day. That covers a photo purge and an eBay account-deletion notice.
- `backlog.refunds_overdue`: an owed refund has waited more than a day.
- `uptime_s`: seconds since this process started.
- `restarts.unclean_24h`: boots in the last day that followed a stop nobody
  asked for, such as a crash or a kill for memory. A boot after a stop that
  wrote the clean-stop marker does not count.

The two backlog flags are worked out every 10 minutes away from the request
path, starting 30 seconds after the boot. So the probe makes no database
call, and both flags read false until the first pass.

### New on `/api/admin/diagnostics`

This endpoint needs `ADMIN_TOKEN`. The new fields are under `runtime`:

- `memory`: `rss_mb`, `rss_peak_mb`, `machine_total_mb`,
  `machine_available_mb`.
- `restarts`: `boots_24h`, `unclean_24h`, and the last ten boots. Each boot
  has `after_a_clean_stop`, which is true, false, or null when the history
  was missing.
- `backlog`:
  - `oldest_erasure_age_h` and `oldest_refund_age_h`, plus the two flags.
  - `checked_at`.
  - `errors`, when a read failed. The previous value is kept.
- `database_timeouts`: the limits in force (section 8).
- `object_storage`: the bucket's health since the boot (section 10).
- `in_flight`: the drafting items and eBay publishes under way now.
  Drafting items come first, oldest first, with their age in `running_s`.
  A publish has `running_s` null, because its start is not known.

Beside `runtime`, `listing_api_shadow` shows the eBay Listing API running
in shadow (audit PB-13), off unless `EBAY_LISTING_API_SHADOW` is set:
counts per read and for the pre-publish check, the latest difference,
`check_codes` (Trading's error codes against the Listing API's), and
`check_stopped`, which should always be empty.

`listing_api_writes` shows the writes moved to the Listing API, off unless
`EBAY_LISTING_API_WRITES` names them (`end`, then `end,edit`, then
`end,edit,publish`). Per write since the last restart:

- `listing_api`: made by the Listing API.
- `fallback`: the Listing API didn't make it (refused, never sent, eBay
  unreachable, asked to wait, token refused) and Trading did. The goal is
  none for two weeks; then the Trading code can go. An imported listing
  whose photos are on two hosts normally has them sent from the app
  instead; when one of them can't be found on the disk, in R2 or on eBay,
  the log says "couldn't all be gathered here" and the write is a
  fallback.
- `both_failed`: neither made it. Usually a seller's mistake eBay refuses
  either way.
- `unknown`: sent to the Listing API and the answer was lost. Not sent
  again; a lost end is checked against eBay's status, and a lost publish
  is looked for before anything is sent, as with Trading.
- `trading`: kept on Trading, because the seller hasn't reconnected or the
  edit changes a field the Listing API doesn't send.

`fallback_codes` says what the Listing API answered each time Trading was
asked instead, and `last_fallback` names the latest item id (for a
publish, the SKU it went out under).

`lookups` is about publishes whose answer was lost. Once a seller has
reconnected, their lost publish is looked for on both APIs, whether or not
`publish` is switched on: `asked` counts those lookups, `found_only_there`
the listings only the Listing API found, and `held` the times Trading said
"not there" and the Listing API couldn't confirm it, so the seller was
told to check again instead of publishing a second time. A rising `held`
means the Listing API's search is failing; nothing is sent twice because
of it.

`ebay_reconnect` counts connected sellers (`connected`) and how many of
them connected asking for every one of the newer APIs' scopes
(`with_scopes`), with `asking` (whether the connect flow asks for them now,
`EBAY_LISTING_API_SCOPES`) and `by`, the day eBay switches Trading off. It
is null when the database can't be read. Once `asking` is true, every
connected seller without the scopes sees a banner asking them to reconnect
once ("Not now" puts it off for a week on that device), and Settings asks
too. `with_scopes` rises as they do. The newer APIs are only used for those
sellers; the rest stay on Trading until June 30, 2027.

To turn a write on: the `listing` read must already be in shadow, with
`same` rising and `different` and `failed` near zero. It asks the Listing
API for each listing by the item id the app stores, so agreement shows the
two APIs number listings the same way. Add `end` and restart;
watch `listing_api` rise and `fallback` stay near zero for a few days;
then add `edit`. Add `publish` last, once the `find` read in shadow agrees
as well. To turn one back, take it out and restart. Nothing is
lost either way.

### When the alarm fires

- **Erasures overdue.** An erasure is a legal obligation, so treat this as
  urgent. `runtime.backlog.oldest_erasure_age_h` gives the age. The deletion
  runner retries on every pass, so look in the error log for why it keeps
  failing. The usual causes are the bucket (section 10) or the database.
- **Refunds overdue.** This is money owed to a seller.
  - Look in `/data/owed-refunds/` (`fly ssh console`). There is one file per
    debt.
  - Known gap (audit IN-14, not fixed here): a refund that was already
    settled, or whose ledger entry is gone, is never cleared. Its file keeps
    the alarm on.
  - Check the ledger before you act. Move the file out only once the refund
    is shown as settled.
- **Restart loop.**
  1. Look in `fly logs` and the machine's events for an out-of-memory kill.
  2. Compare `runtime.memory.rss_peak_mb` with the 2 GB the machine has.
  3. `runtime.restarts.last` shows when each restart happened.
- **`listing_api_shadow.check_stopped` is set**, or the error log says
  "eBay CREATED listing ... for a pre-publish check". There is no alarm for
  this; it should never happen. eBay made a real listing for a check that
  asked it to create nothing, and the check stopped in that process.
  1. End the listing it names on eBay. It is on the seller's account whose
     publish was being checked.
  2. Take `check` out of `EBAY_LISTING_API_SHADOW` and restart.
  3. Tell the developer: the check's request needs looking at before it
     runs again.

**Owner**: two hours is a long time to learn of an outage. An external
monitor checking `/api/health` and `/api/ready` every minute would close that
gap.

## 8. The database

### Timeouts

Every connection the app opens now has these limits (**verified here** on
PostgreSQL 16):

- **Connecting**:
  - connect timeout: 3 seconds;
  - TCP keepalives: 30 seconds idle, 10 seconds apart, 3 probes;
  - `tcp_user_timeout`: 20 seconds.
- **Per statement and transaction** (set one to 0 to turn it off):
  - `statement_timeout`: 30 seconds (`DB_STATEMENT_TIMEOUT_MS`);
  - `lock_timeout`: 10 seconds (`DB_LOCK_TIMEOUT_MS`);
  - `idle_in_transaction_session_timeout`: 60 seconds
    (`DB_IDLE_TX_TIMEOUT_MS`).

How the limits are applied depends on the host:

- On a direct host they are sent when the connection opens.
- Neon's pooler does not accept that (Neon's documentation, not checked),
  so on a `-pooler` host (or with `DB_POOLED=1`) they are set at the start
  of every transaction instead.

**The boot can no longer freeze behind someone else's transaction.** Its
schema statements wait at most 5 seconds for a table lock and skip what is
already in place. In the probe, one idle transaction holding a lock froze the
old boot for as long as the probe waited (12 seconds); the new boot finished
in 0.1 seconds.

`runtime.database_timeouts` on the diagnostics shows the limits in force. A
statement cut off by its limit shows in the error log as "canceling
statement due to statement timeout". Raise a limit only for a reason you can
name.

**Owner**, optional:

1. As the app's role, check what is set now:
   `SHOW statement_timeout; SHOW lock_timeout; SHOW idle_in_transaction_session_timeout;`
2. Set the same limits on the role, so that a script run by hand under
   `fly ssh console` is bounded too. This can be undone.

   ```sql
   ALTER ROLE <role> SET statement_timeout = '30s';
   ALTER ROLE <role> SET lock_timeout = '10s';
   ALTER ROLE <role> SET idle_in_transaction_session_timeout = '60s';
   ```

### The Alembic cutover

The boot still builds the schema itself, with `create_all` plus
`_MIGRATIONS`. Alembic ships in the image but runs nowhere.
`alembic/versions/` holds seventeen revisions: the initial schema and
sixteen after it. `LAUNCH_CHECKLIST.md` says three.

The checklist's order, `alembic check` and then `stamp`, cannot work.
**Verified here** on a PostgreSQL 16 copy that the boot built:

- `alembic check` fails ("Target database is not up to date").
- `alembic upgrade head` fails on the first table ("relation ... already
  exists").
- `alembic stamp head` followed by `alembic check` passes ("No new upgrade
  operations detected").

Do the cutover once, on the machine (`fly ssh console`, then in `/app`), in
this order:

1. **Run the read-only diff.** It changes nothing:

   ```python
   from sqlalchemy import create_engine
   from alembic.autogenerate import compare_metadata
   from alembic.migration import MigrationContext
   from backend import config, db
   eng = create_engine(db._normalize_url(config.DATABASE_URL))
   with eng.connect() as conn:
       diff = compare_metadata(MigrationContext.configure(conn, opts={"compare_type": True}), db.Base.metadata)
   print(len(diff), "difference(s)")
   for d in diff:
       print(d)
   ```

   On the copy the boot built today it prints `0 difference(s)`. The audit
   predicts up to seven on a database older than the boot-time ALTERs: six
   nullability differences and one index.
2. **Reconcile any differences.** If the diff lists any, write a reconcile
   revision against that list. Review it, merge it, and apply it with the
   owner's approval.
3. **Run `alembic stamp head`.** It records that the schema is at the newest
   revision and runs no DDL.
4. **Run `alembic check`.** It must say "No new upgrade operations
   detected."
5. **Only then add `alembic upgrade head` to the deploy.**

Nothing in CI runs this on PostgreSQL yet: every schema test runs on SQLite.
A PostgreSQL job in `gates.yml` is still to be added.

## 9. The volume and the disk

- **Size.** The README says the volume on `listing-lfwjrg` is 1 GB, although
  the setup instruction creates 3 GB. **Owner**: run
  `fly volumes list -a listing-lfwjrg` to see the real size.
- **Thresholds in the code**:

  | Threshold | Setting | What happens |
  |---|---|---|
  | 200 MB free | `READY_MIN_DISK_MB` | `/api/ready` answers 503 |
  | 250 MB free | `LOW_DISK_MB` | the reclaim pass gets aggressive |
  | 400 MB free | `TRIM_DISK_MB` | the reclaim pass trims |
  | 400 MB free | `MIN_FREE_MB` in `health-watch.yml` | the alarm fires |
  | 400 MB per batch | `MAX_BULK_BATCH_BYTES` | the most photos one batch may hold |

  So one full batch on a volume with less than 600 MB free takes the app to
  not-ready.
- **Extending.** Run `fly volumes extend <volume id> --size 3`. The README
  says it needs no redeploy. A volume cannot be shrunk again (not checked),
  so this is the owner's decision. The cost is the only risk.
- **When the disk fills up.** Photos leave the volume when the reclaim pass
  offloads them to R2. It runs every 3 hours, and every 15 minutes when space
  is low. If the bucket is degraded (section 10), nothing leaves, so fix the
  bucket first. Extending the volume gives immediate relief.
- **One machine only.** A volume belongs to one machine, so a second machine
  would not see these files (audit, not checked). This is one reason the app
  runs a single machine. The others are the in-memory rate limits
  (section 11) and the in-process publish lock.

## 10. The photo bucket (R2)

Every call to the bucket is now bounded. **Verified here** against an
endpoint that accepts connections and never answers.

- **Connect**: 3 seconds (`R2_CONNECT_TIMEOUT`).
- **Read**: 10 seconds (`R2_READ_TIMEOUT`).
- **Attempts**: 3, with backoff between them (`R2_MAX_ATTEMPTS`).

Before this work, the boot's bucket check hung for more than 20 seconds, and
a request that needed the bucket waited behind it for as long as the probe
allowed (10 seconds). Now the check gives up after about 10 seconds at the
defaults and runs off the request path. A request waits at most half a
second for it.

How the app reacts to a failing bucket:

- **After 2 failed calls in a row**, it stops calling for 30 seconds and
  fails at once. Then it lets one call through to see whether the bucket is
  back.
- **After 3 refused writes in a row**, it also reports the bucket as
  degraded. A refused write points at the credentials or the permissions.
- **While degraded**, photos stay on the volume, and the offload pass stops
  for that round.
- **The first call that succeeds** brings it back on its own.

Where to look:

- `object_storage.degraded` on `/api/ready`.
- `objstore_error` on the diagnostics: the boot check.
- `runtime.object_storage` on the diagnostics:
  - `state`: `ok`, `failing`, `unreachable` or `refusing`;
  - the call counts and `retry_in_s`;
  - the `bounds` in force.

What to do (**owner**): check Cloudflare's status page and the R2 token. Then
keep an eye on the disk (section 9).

## 11. Known limits, by design for now

- **Rate limits** (IN-16). `backend/ratelimit.py` keeps its counters in
  process memory, on purpose for one machine. A deploy or a restart resets
  them, and a second machine would count separately.
- **The container runs as root** (IN-17). To run it as another user, an
  entrypoint first has to hand `/data` to that user, because `/data` is
  root-owned on the volume. A wrong step leaves `/data` unwritable, which is
  an outage. Not changed here: it needs one `docker build` and `docker run`
  with a volume, and no container runtime was available to this work.
- **Background work runs as threads in the one process.** That covers
  batches, imports, the deletion runner and the refund settler. Nothing
  survives a stop except what the volume and the database hold.

## 12. Settings this work added

All of them are optional. Left unset, the defaults below apply.

| Name | Default | What it bounds |
|---|---|---|
| `R2_CONNECT_TIMEOUT` | 3 s (0.5 to 30) | connecting to the bucket |
| `R2_READ_TIMEOUT` | 10 s (0.5 to 120) | waiting for the bucket's answer |
| `R2_MAX_ATTEMPTS` | 3 (1 to 5) | tries per bucket call |
| `DB_STATEMENT_TIMEOUT_MS` | 30000 (0 to 2147483647) | one SQL statement |
| `DB_LOCK_TIMEOUT_MS` | 10000 (0 to 2147483647) | waiting for a lock |
| `DB_IDLE_TX_TIMEOUT_MS` | 60000 (0 to 2147483647) | a transaction left open and idle |
| `DB_POOLED` | from the host name | set 1 for a pooler whose host name lacks `-pooler` |
| `SHUTDOWN_GRACE_S` | 10 | waiting for drafting items at a stop |
| `UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN` | 3 (whole seconds) | open requests at a stop |
| `EBAY_LISTING_API_SCOPES` | off | the connect flow asking eBay for the Listing API's scopes; on only once the keysets carry them. Turning it on also asks every connected seller to reconnect once (a banner and Settings) |
| `EBAY_LISTING_API_SHADOW` | none | which reads ask the Listing API too, in shadow: `all`, or names; add `check` for the pre-publish check |
| `EBAY_LISTING_API_SHADOW_PER_MINUTE` | 30 | shadow calls a minute, reads and check together |
| `EBAY_LISTING_API_WRITES` | none | which writes the Listing API makes instead of Trading: `end`, `edit`, `publish` (no `all`); for reconnected sellers only, falling back to Trading |

## 13. Owner checklist

- [ ] Approve, change or decline the shutdown proposal in `fly.toml`
      (section 4).
- [ ] Run the volume drill and confirm snapshot retention (section 6).
- [ ] Run the Neon branch drill and read the history window (section 6).
- [ ] Find out whether `DATABASE_URL` is the pooled host or the direct one
      (section 8).
- [ ] Optionally, set the timeouts on the database role (section 8).
- [ ] Find out what protects the photos in R2, and run the one-photo restore
      check (section 6).
- [ ] Confirm the volume's size, and decide on extending it to 3 GB
      (section 9).
- [ ] Keep a copy of `SECRET_KEY` and `TOKEN_ENCRYPTION_KEY` outside Fly
      (section 2).
- [ ] Do the Alembic cutover, in the order in section 8.
- [ ] Set up an external uptime monitor (section 7).
- [ ] Write down the recovery point and recovery time (section 6).
