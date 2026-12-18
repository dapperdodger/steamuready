# Live Steam Prices Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Poll Steam's price lookup for every known Steam App ID in all 10 regions every ~30 minutes, store it in Postgres, and use it to correct ITAD's Steam price in the games list and price alerts, with automatic fallback to ITAD and CloudWatch alarms when the job breaks.

**Architecture:** A pure rules module (`services/steamPriceRules.js`) decides how a Steam row corrects one ITAD overview item. A job module (`services/steamPrices.js`) owns the `steam_prices` table, fetches Steam in paced batches under a Postgres advisory lock, and logs one JSON line per pass. `services/store.js` applies the rules in both deal builders. Terraform turns the JSON log line into metrics, two alarms, and an SNS email.

**Tech Stack:** Node.js (CommonJS), Express, `pg`, `ioredis`, `axios`, `node:test`, Terraform (AWS provider).

**Spec:** `docs/superpowers/specs/2026-12-17-steam-live-prices-design.md`

## Global Constraints

- Steam endpoint: `GET https://store.steampowered.com/api/appdetails?appids=<csv>&cc=<cc>&filters=price_overview`. Never call Steam's search endpoint.
- Batch size **50** App IDs per request; fixed **4.2 s** gap between requests; pass interval **30 min**; next pass never overlaps (advisory lock).
- Backoff on 429/403/5xx/timeout: wait **1 → 2 → 4 min**, **3 retries** per batch; skip a batch that exhausts retries; **abort the pass after 3 consecutive** exhausted batches.
- A row's prices are used only if `checked_at` is within **90 minutes**.
- Regions: the 10 keys of `store.REGIONS` (`us fr gb de ca au br tr ar pl`).
- Steam is ITAD shop id **61** (`store.STEAM_SHOP_ID`).
- Kill switch: env `STEAM_PRICES_ENABLED`; anything other than the string `false` means enabled. `false` disables both the job and read-time correction.
- Pass log line, exactly one per pass, JSON on one line: `{"event":"steam_price_pass","status":"ok|aborted","regions":10,"apps":N,"batches":B,"failedBatches":F,"rateLimited":R,"changedRows":C,"durationS":D}`.
- Alarms: no `status=ok` pass in **90 min** (3 × 30 min, missing data = breaching); failure ratio `failedBatches / batches` **> 20%** in a period. Both notify on ALARM and OK. Alert email address comes from a Terraform variable and is never committed.
- Tests run with `npm test` against local Postgres + Redis from `docker compose up -d postgres redis`.
- PowerShell is the user's shell; any command shown to the user uses PowerShell syntax.

## Review Focus

1. **App sold in some regions but not others** (no `price_overview` for that `cc`): no row is written for that region; that region keeps ITAD's data. → Task 3 test `runPass writes no row when Steam has no price_overview for a region`.
2. **Steam returns `success:false` or omits an app ID** (delisted/region-locked): treated like no price, not as a failed batch. → Task 3 test `runPass treats success:false apps as unpriced, not as a batch failure`.
3. **Steam price ties another store's ITAD price**: ITAD's offer is kept (Steam must be strictly lower). → Task 2 test `applySteamPrice keeps another store on a tie`.
4. **Game with no Steam App ID**: deal built from ITAD untouched, no DB lookup error. → Task 4 test `getDealsForItadIds leaves games without steam_app_id untouched`.
5. **ITAD item missing `current.price.currency`**: treat as different currency (no direct price use), never throw. → Task 2 test `applySteamPrice treats a missing ITAD currency as a mismatch`.

---

## File Structure

- Create `services/steamPriceRules.js` — pure functions: freshness, correcting one ITAD overview item.
- Create `services/steamPrices.js` — `steam_prices` reads/writes, Steam HTTP fetch, pass runner, scheduler, last-pass status.
- Modify `services/db.js` — create `steam_prices` in `init()`.
- Modify `services/store.js` — apply corrections in `getDealsForTitles` (phase 5) and `getDealsForItadIds`.
- Modify `server.js` — start the job in `start()`, add `steamPrices` to `/api/status`.
- Modify `.env.example` — document `STEAM_PRICES_ENABLED`.
- Modify `infra/main.tf`, `infra/variables.tf` — metric filters, SNS topic + subscription, two alarms, `alert_email` variable.
- Tests: `test/steamPriceRules.test.js`, `test/steamPrices.test.js`, `test/store-steam-overlay.test.js`.

---

### Task 1: `steam_prices` table and data access

**Files:**
- Modify: `services/db.js` (`init()`)
- Create: `services/steamPrices.js` (data functions only in this task)
- Test: `test/steamPrices.test.js`

**Interfaces:**
- Produces:
  - `upsertSteamPrices(rows: Array<{steamAppId: string, cc: string, currency: string, finalCents: number, initialCents: number, discountPercent: number}>, now: Date) => Promise<number>` — returns how many rows were inserted or had `final_cents`/`discount_percent` change.
  - `getSteamPrices(steamAppIds: string[], cc: string) => Promise<Map<string, SteamRow>>` — rows of **any** age, keyed by `steam_app_id`.
  - `SteamRow = { steamAppId, cc, currency, finalCents, initialCents, discountPercent, discountSeenAt: Date|null, checkedAt: Date }`.
  - `listSteamAppIds() => Promise<string[]>` — `SELECT DISTINCT steam_app_id FROM game_titles WHERE steam_app_id IS NOT NULL`, sorted.

- [ ] **Step 1: Write failing tests** in `test/steamPrices.test.js` (use test App IDs prefixed `test-sp-`, delete them in a top-level `after()`, then `pool.end()` and `redis.disconnect()`):
  - `init() creates steam_prices with primary key (steam_app_id, cc)` — query `information_schema` for the table and its PK columns.
  - `upsertSteamPrices sets discount_seen_at when a discount first appears` — insert cut 0 at T0 → `discountSeenAt === null`; upsert cut 50 at T1 → `discountSeenAt` equals T1.
  - `upsertSteamPrices keeps discount_seen_at while the same discount continues` — cut 50 at T1, again at T2 → still T1; `checkedAt` equals T2.
  - `upsertSteamPrices resets discount_seen_at when the discount changes` — cut 50 at T1, cut 75 at T2 → T2.
  - `upsertSteamPrices clears discount_seen_at when the discount ends` — cut 50 at T1, cut 0 at T2 → `null`.
  - `upsertSteamPrices returns only inserted or changed rows` — two new rows → 2; same values again → 0; one price change → 1.
  - `getSteamPrices returns rows of any age for one region` — insert in `us` and `fr`, an old `checked_at`; `getSteamPrices([...], 'us')` returns only `us` rows, including the old one.

- [ ] **Step 2: Run** `node --test --test-force-exit test/steamPrices.test.js` — expected: FAIL (module/table missing).

- [ ] **Step 3: Implement.** Add to `init()`:

```sql
CREATE TABLE IF NOT EXISTS steam_prices (
  steam_app_id      TEXT        NOT NULL,
  cc                TEXT        NOT NULL,
  currency          TEXT        NOT NULL,
  final_cents       INTEGER     NOT NULL,
  initial_cents     INTEGER     NOT NULL,
  discount_percent  INTEGER     NOT NULL,
  discount_seen_at  TIMESTAMPTZ,
  checked_at        TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (steam_app_id, cc)
);
```

  Implement the three functions in `services/steamPrices.js`. `upsertSteamPrices` is one multi-row `INSERT … ON CONFLICT (steam_app_id, cc) DO UPDATE` per call. `discount_seen_at` rule: new value is `NULL` if the new cut is 0; the existing value if the existing cut equals the new cut and the existing value is not null; otherwise `now`. Count changes by comparing against the prior rows (e.g. a CTE selecting existing rows before the upsert).

- [ ] **Step 4: Run** the same command — expected: PASS. Then `npm test` — expected: all pass.

- [ ] **Step 5: Commit** — `git add services/db.js services/steamPrices.js test/steamPrices.test.js` then commit `Add steam_prices table and data access`.

---

### Task 2: Correction rules (pure)

**Files:**
- Create: `services/steamPriceRules.js`
- Test: `test/steamPriceRules.test.js`

**Interfaces:**
- Consumes: `SteamRow` (Task 1).
- Produces:
  - `FRESH_MS = 90 * 60 * 1000`
  - `isFresh(row: SteamRow|undefined, now: Date) => boolean`
  - `applySteamPrice(item: ItadOverviewItem, row: SteamRow|undefined, ctx: { shops: number[], steamAppId: string, now: Date }) => ItadOverviewItem` — returns a **new** object when anything changes, the same `item` otherwise. Never mutates `item`.
  - `ItadOverviewItem` is ITAD's `/games/overview/v2` `prices[]` entry: `{ id, current: { shop: {id, name}, price: {amount, currency}, regular: {amount}, cut, url, timestamp, expiry }, lowest: { shop, price: {amount}, cut, timestamp } | null }`. Amounts are decimal numbers in major units.

The rule, in order (spec "Correction rule" 1–6):
1. `shops` non-empty and not containing 61 → unchanged.
2. Fresh row required for any **price** change. Steam's price in ITAD's currency: same currency (`row.currency === current.price.currency`) → `finalCents/100`, `initialCents/100`. Different or missing currency → only if `current.shop.id === 61`: price = `round2(regular × (1 − row.discountPercent/100))`, regular = ITAD `regular.amount`; otherwise no price change.
3. `current.shop.id === 61` → replace price, regular, cut with Steam's. Other shop → replace `current` only if Steam's price is **strictly lower**.
4. When `current` becomes/stays Steam **with a discount** from the row: `shop = {id: 61, name: 'Steam'}`, `url = https://store.steampowered.com/app/<steamAppId>/`, `expiry = null`. `timestamp`: if ITAD's original current was Steam with `cut === row.discountPercent`, the earlier of ITAD's `timestamp` and `row.discountSeenAt`; else `row.discountSeenAt` as ISO string.
5. Resulting price below `lowest.price.amount` (or `lowest` null) → `lowest = { shop: {id:61,name:'Steam'}, price: {amount}, cut, timestamp: now ISO }`.
6. Row **not fresh** but `row.discountSeenAt` set, ITAD current is Steam, and `current.cut === row.discountPercent` → only set `timestamp` to the earlier of the two; no price change.

- [ ] **Step 1: Write failing tests** in `test/steamPriceRules.test.js` (build items with a small `itadItem({...})` helper; `now = 2026-12-17T19:00:00Z`; fresh row `checkedAt = now − 10 min`):
  - `isFresh is true at 89 minutes and false at 91 minutes`.
  - `applySteamPrice returns item unchanged when shops excludes Steam` — `shops: [16, 35]`, cheaper fresh row → `=== item`.
  - `applySteamPrice corrects a stale ITAD Steam price` — ITAD Steam $14.99 cut 0; row USD 119/1499 cut 92 seen 18:05Z → price 1.19, regular 14.99, cut 92, timestamp `2026-12-17T18:05:00.000Z`, url `https://store.steampowered.com/app/40800/`, expiry null.
  - `applySteamPrice replaces another store when Steam is strictly cheaper` — ITAD GOG $5.00; row $1.19 → shop id 61, price 1.19.
  - `applySteamPrice keeps another store on a tie` — ITAD Epic $1.19; row $1.19 → `=== item`.
  - `applySteamPrice keeps the earlier timestamp when ITAD caught up` — ITAD Steam cut 92 ts `2026-12-17T20:06:33Z`; row cut 92 seen 18:05Z → timestamp 18:05Z. Reverse (ITAD earlier) → ITAD's.
  - `applySteamPrice ignores a stale row for prices` — `checkedAt = now − 91 min`, cheaper → price unchanged.
  - `applySteamPrice keeps dealSince stable on a stale row with the same discount` — stale row cut 92 seen 18:05Z; ITAD Steam cut 92 ts 20:06Z → price unchanged, timestamp 18:05Z.
  - `applySteamPrice shows full price when Steam's sale ended before ITAD's` — ITAD Steam $1.19 cut 92; row 1499/1499 cut 0 → price 14.99, cut 0.
  - `applySteamPrice applies Steam's discount to ITAD's regular in a different currency` — ITAD Steam ARS regular 20000 cut 0; row USD cut 92 → price 1600, regular 20000, cut 92, currency stays ARS.
  - `applySteamPrice skips a different-currency row when ITAD's best is another store` — ITAD GOG TRY; row USD → `=== item`.
  - `applySteamPrice treats a missing ITAD currency as a mismatch` — ITAD Steam with no `price.currency`, regular 14.99; row USD cut 50 → price 7.50 via the percentage path; does not throw.
  - `applySteamPrice sets a new historical low` — `lowest` $3.99; Steam $1.19 → `lowest.price.amount === 1.19`, `lowest.shop.id === 61`, `lowest.timestamp === now ISO`.
  - `applySteamPrice does not mutate its input` — deep-equal `item` before/after.

- [ ] **Step 2: Run** `node --test test/steamPriceRules.test.js` — expected: FAIL.
- [ ] **Step 3: Implement** the three exports per the rule above.
- [ ] **Step 4: Run** — expected: PASS.
- [ ] **Step 5: Commit** — `Add Steam price correction rules`.

---

### Task 3: Steam fetch and pass runner

**Files:**
- Modify: `services/steamPrices.js`
- Test: `test/steamPrices.test.js` (append)

**Interfaces:**
- Consumes: Task 1 data functions; `store.REGIONS` keys; `delPattern` from `services/cache`; `db.tryWithAdvisoryLock`.
- Produces:
  - `parseSteamBatch(data: object) => Array<{steamAppId, currency, finalCents, initialCents, discountPercent}>` — pure parser of an `appdetails` response body; skips `success:false` apps and apps without `price_overview`.
  - `fetchSteamBatch(appIds: string[], cc: string) => Promise<{ ok: true, prices: Array<{steamAppId, currency, finalCents, initialCents, discountPercent}> } | { ok: false, status: number|string }>` — `ok:false` for 429/403/5xx/timeouts/network errors; `success:false` apps and apps without `price_overview` are simply absent from `prices`.
  - `runPass(opts?: { regions?: string[], appIds?: string[], fetchBatch?: typeof fetchSteamBatch, sleep?: (ms) => Promise<void>, now?: () => Date, gapMs?: number, backoffMs?: number[], log?: (line: string) => void }) => Promise<PassResult>`
  - `PassResult = { status: 'ok'|'aborted', regions, apps, batches, failedBatches, rateLimited, changedRows, durationS }` — exactly the fields of the log line.
  - `getLastPass() => { lastPassAt: string|null, lastStatus: 'ok'|'aborted'|null }`
  - `STEAM_PRICE_LOCK_ID = 727299002`
  - Defaults: `gapMs = 4200`, `backoffMs = [60000, 120000, 240000]`.

Behavior: for each region, for each batch of 50: call `fetchBatch`; on `ok:false` retry after each `backoffMs` entry (count 429 in `rateLimited`); after the last retry fails, `failedBatches++` and continue; 3 consecutive exhausted batches → stop with `status: 'aborted'`. Successful batches are upserted immediately (so a partial pass still refreshes what it got). `sleep(gapMs)` between requests. At the end: if `changedRows > 0`, `delPattern('corr:*')`; call `log(JSON.stringify({event:'steam_price_pass', ...PassResult}))` (default `log` = `console.log`); record `getLastPass()` state.

- [ ] **Step 1: Write failing tests** (inject `fetchBatch`, `sleep: async () => {}`, `backoffMs: [0,0,0]`, a captured `log`; `regions: ['us','fr']`; `appIds` of 120 `test-sp-*` IDs → 3 batches/region):
  - `runPass upserts every priced app and reports ok` — all batches succeed → `status 'ok'`, `batches 6`, `failedBatches 0`, rows present in both regions.
  - `runPass writes no row when Steam has no price_overview for a region` — fake omits one ID for `fr` only → row exists for `us`, not `fr`; `failedBatches 0`.
  - `runPass treats success:false apps as unpriced, not as a batch failure` — `parseSteamBatch({ "1": {success:false}, "2": {success:true, data:{price_overview:{currency:'USD',initial:999,final:499,discount_percent:50}}}, "3": {success:true, data:[]} })` → exactly one entry, `{ steamAppId:'2', currency:'USD', finalCents:499, initialCents:999, discountPercent:50 }`.
  - `runPass retries a rate-limited batch and succeeds` — first call per batch `{ok:false,status:429}`, then ok → `failedBatches 0`, `rateLimited ≥ 1`.
  - `runPass skips a batch that exhausts retries` — one batch always fails → `failedBatches 1`, `status 'ok'`.
  - `runPass aborts after 3 consecutive failed batches` — all fail → `status 'aborted'`, `failedBatches 3`, `fetchBatch` not called after the third.
  - `runPass clears corr:* only when prices changed` — set `corr:test:x` in Redis; first pass (new rows) → key gone; set again, identical second pass → key still there.
  - `runPass logs exactly one steam_price_pass line with all fields` — parse captured line, assert keys equal the Global Constraints list.

- [ ] **Step 2: Run** `node --test --test-force-exit test/steamPrices.test.js` — expected: new tests FAIL.
- [ ] **Step 3: Implement** `fetchSteamBatch` (axios, `timeout: 20000`, `validateStatus: () => true`, map status ≠ 200 to `ok:false`), `runPass`, `getLastPass`.
- [ ] **Step 4: Run** — expected: PASS; `npm test` all pass.
- [ ] **Step 5: Commit** — `Add Steam price pass runner with backoff and pass logging`.

---

### Task 4: Apply corrections in deal building

**Files:**
- Modify: `services/store.js` (`getDealsForTitles` phase 5 ~line 308; `getDealsForItadIds` ~line 440)
- Test: `test/store-steam-overlay.test.js`

**Interfaces:**
- Consumes: `applySteamPrice` (Task 2), `getSteamPrices` (Task 1).
- Produces:
  - `steamOverlayEnabled() => boolean` in `services/steamPrices.js` (`process.env.STEAM_PRICES_ENABLED !== 'false'`).
  - `correctWithSteamPrices(items: Map<itadId, ItadOverviewItem>, steamAppIdByItadId: Map<itadId, string|null>, cc: string, shops: number[]) => Promise<Map<itadId, ItadOverviewItem>>` in `services/store.js` (exported) — returns a new Map of corrected items; the input Map is not modified.
  - No signature changes to `getDealsForTitles` / `getDealsForItadIds`.

Both builders call `correctWithSteamPrices` on the items they are about to build, right after the overview map is ready. Inside it: collect the non-null Steam App IDs, call `getSteamPrices(ids, cc)` once, and pass each item through `applySteamPrice(item, rows.get(steamAppId), { shops, steamAppId, now: new Date() })`. Skip the lookup entirely when `steamOverlayEnabled()` is false or no game has a Steam App ID. Never write the corrected item back to the Redis overview cache (corrections are applied on read).

- [ ] **Step 1: Write failing tests** in `test/store-steam-overlay.test.js`. Seed one `game_titles` row (`itad_id` `test-ov-1`, `steam_app_id` `test-ov-app`), seed the Redis key `store:overview:us:all` with an ITAD item for `test-ov-1` (Steam $14.99 cut 0) so no ITAD call is made, seed `steam_prices` fresh row cut 92 `final_cents 119`; clean all up in `after()`:
  - `getDealsForItadIds uses the fresh Steam price` — `getDealsForItadIds(['test-ov-1'], 'us', [])` → `price 1.19`, `discountPercent 92`, `storeName 'Steam'`.
  - `getDealsForItadIds falls back to ITAD when the Steam row is stale` — set `checked_at` to 2 hours ago → `price 14.99`.
  - `getDealsForItadIds ignores Steam rows when STEAM_PRICES_ENABLED=false` — set env, restore in `finally` → `price 14.99`.
  - `getDealsForItadIds leaves games without steam_app_id untouched` — second seeded game with null `steam_app_id` → ITAD price, no throw.
  - `getDealsForItadIds does not write corrections into the overview cache` — after the call, the Redis value for `test-ov-1` still has cut 0.

  - `correctWithSteamPrices corrects items for getDealsForTitles' path` — call the helper directly with a one-item Map and the seeded fresh row → corrected price 1.19. (`getDealsForTitles` itself is not called in tests: its phase 6 enrichment can reach IGDB/Steam over the network for unseeded IDs. Its wiring is covered by Task 7's local pass and production check.)

- [ ] **Step 2: Run** `node --test --test-force-exit test/store-steam-overlay.test.js` — expected: FAIL.
- [ ] **Step 3: Implement** in both builders as described.
- [ ] **Step 4: Run** — expected: PASS; `npm test` all pass.
- [ ] **Step 5: Commit** — `Correct ITAD Steam prices with live Steam data in deal building`.

---

### Task 5: Schedule the job and expose status

**Files:**
- Modify: `services/steamPrices.js` (scheduler), `server.js` (`start()`, `/api/status`), `.env.example`
- Test: `test/steamPrices.test.js`, `test/server.test.js` (append)

**Interfaces:**
- Consumes: `runPass`, `getLastPass`, `STEAM_PRICE_LOCK_ID`, `steamOverlayEnabled`, `db.tryWithAdvisoryLock`, `listSteamAppIds`.
- Produces: `startSteamPriceJob(opts?: { intervalMs?: number, initialDelayMs?: number, runPassFn?: typeof runPass }) => { stop(): void }` — defaults `intervalMs = 30 * 60 * 1000`, `initialDelayMs = 2 * 60 * 1000`. Each tick runs `runPass({ appIds: await listSteamAppIds() })` inside `tryWithAdvisoryLock(STEAM_PRICE_LOCK_ID, fn, onSkip, { retries: 0 })`; uses a self-rescheduling `setTimeout` after each pass so passes never overlap. Does nothing (returns a no-op `stop`) when `steamOverlayEnabled()` is false. Errors in a pass are caught and logged as an `aborted` pass line.

- [ ] **Step 1: Write failing tests:**
  - `startSteamPriceJob does nothing when STEAM_PRICES_ENABLED=false` — pass a counting `runPassFn` and `initialDelayMs: 0`, wait 50 ms → count is 0; call `stop()`.
  - `startSteamPriceJob runs a pass via runPassFn when enabled` — same with the env unset → count is 1 after 50 ms; call `stop()`.
  - `GET /api/status includes steamPrices.lastPassAt and lastStatus` — in `test/server.test.js`, assert `res.body.steamPrices` has both keys (values may be null).
- [ ] **Step 2: Run** those files — expected: FAIL.
- [ ] **Step 3: Implement.** In `server.js` `start()`, inside the `app.listen` callback after `warmCaches()`, call `steamPrices.startSteamPriceJob()`. Add `steamPrices: steamPrices.getLastPass()` to `/api/status`. Add to `.env.example`: `# Set to false to disable live Steam price polling and correction` / `STEAM_PRICES_ENABLED=true`.
- [ ] **Step 4: Run** — expected: PASS; `npm test` all pass.
- [ ] **Step 5: Commit** — `Schedule Steam price passes and report status`.

---

### Task 6: CloudWatch metrics, alarms and email

**Files:**
- Modify: `infra/main.tf`, `infra/variables.tf`

**Interfaces:**
- Consumes: log group `aws_cloudwatch_log_group.app` (`/ecs/steamuready`); the pass log line.
- Produces: variable `alert_email` (string, no default); SNS topic `steamuready-alerts` with an email subscription; metric namespace `SteamUReady`.

Resources:
- `aws_cloudwatch_log_metric_filter` × 3 on `/ecs/steamuready`:
  - `SteamPricePassOk`: pattern `{ $.event = "steam_price_pass" && $.status = "ok" }`, value `1`, default value omitted.
  - `SteamPriceBatches`: pattern `{ $.event = "steam_price_pass" }`, value `$.batches`.
  - `SteamPriceFailedBatches`: pattern `{ $.event = "steam_price_pass" }`, value `$.failedBatches`.
- `aws_sns_topic` + `aws_sns_topic_subscription` (protocol `email`, endpoint `var.alert_email`).
- `aws_cloudwatch_metric_alarm` `steam-prices-no-successful-pass`: `SteamPricePassOk` Sum, period 1800, evaluation_periods 3, datapoints_to_alarm 3, `LessThanThreshold` 1, `treat_missing_data = "breaching"`, alarm + ok actions → topic.
- `aws_cloudwatch_metric_alarm` `steam-prices-failure-ratio`: metric math `failed / batches` (Sum, period 1800), `GreaterThanThreshold` 0.2, evaluation_periods 1, `treat_missing_data = "notBreaching"`, alarm + ok actions → topic.

- [ ] **Step 1: Add the resources and variable.**
- [ ] **Step 2: Validate** — run `terraform -chdir=infra fmt -check` and `terraform -chdir=infra validate`. Expected: no diffs, `Success! The configuration is valid.`
- [ ] **Step 3: Plan** — run `terraform -chdir=infra plan -var "alert_email=<owner's address>"` with the owner's usual tfvars. Expected: only the 3 filters, 1 topic, 1 subscription, 2 alarms are added; **0 to change, 0 to destroy**. Stop and report if anything else changes.
- [ ] **Step 4: Commit** — `git add infra/main.tf infra/variables.tf` then commit `Add CloudWatch alarms for Steam price passes`. Do **not** apply; applying is part of the deploy step the owner approves.

---

### Task 7: Pre-deploy verification

**Files:** none (verification only).

- [ ] **Step 1: Full local pass at production pace.** With local Postgres/Redis up and a `game_titles` table holding real Steam App IDs (seed from `steamuready.com` as in the spec's rate test, or a production snapshot if available), run `node -e "require('./services/steamPrices').runPass({ appIds: <ids> }).then(r => console.log(r))"`. Expected: `status 'ok'`, `failedBatches 0`, `rateLimited 0`, `durationS` ≈ 1,770 (± 120) for ~2,000 IDs; one `steam_price_pass` log line.
- [ ] **Step 2: Spot-check corrections.** Query `steam_prices` for app `40800` in `us`, `ar`, `pl`; confirm `currency` is USD/USD/PLN and prices match `appdetails` responses fetched by hand.
- [ ] **Step 3: Full suite.** `npm test` — expected: all pass.
- [ ] **Step 4: Report to the owner** the pass result and ask for approval to deploy (image build/push, ECS rollout, `terraform apply`, SNS confirmation click). Deployment itself is out of this plan's scope until approved.
