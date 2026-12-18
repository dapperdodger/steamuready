# Live Steam Prices (correcting IsThereAnyDeal's Steam lag)

Status: Draft — awaiting approval
Date: 2026-12-17

## Summary

Poll Steam's own store price lookup for every game we know a Steam App ID for,
in all 10 regions, every 30 minutes. Store the results in Postgres and use them
to correct IsThereAnyDeal's (ITAD's) Steam price wherever we build deals (the
games list and wishlist/price alerts). ITAD stays the source for every other
store, historical lows, and deal metadata. If Steam data stops arriving, the
site falls back to ITAD automatically, and a CloudWatch alarm emails the owner.

## Why

Measured on Winter Sale launch day (2026-12-17, sale start 10:00 PT), sampling
~250–300 Steam sale games each time:

| Time (PT) | Steam discounts ITAD had |
|---|---|
| 10:41 | 62% |
| 11:24 | 52% |
| 11:54 | 64% |
| 12:24 | 86% |
| 12:54 | 97% |

For roughly the first 2.5 hours of a major sale, about a third of Steam sale
games showed no discount on SteamUReady (e.g. Super Meat Boy: $1.19 / 92% off on
Steam, $14.99 / 0% on ITAD with a Dec 5 timestamp). The US noon-PT alert digest
went out inside that window, so wishlist alerts were missed. Our own caching is
already tight (fixed in `7727720`); the lag is upstream.

**Success:** during a Steam sale, Steam discounts appear on the site and in
alert digests within ~30 minutes of Steam showing them, in all 10 regions.

## Goals

- Steam prices/discounts on the site are at most ~30–60 min behind Steam, for
  every game with a known Steam App ID, in all 10 regions.
- The same corrected prices feed wishlist/price alerts.
- Automatic fallback to ITAD when Steam data is missing or stale.
- An email to the owner when the Steam job is broken.

## Non-goals

- Live prices for any store other than Steam.
- Replacing ITAD (historical lows, multi-store comparison, deal URLs for other
  stores, title resolution all stay on ITAD).
- A price-history store of our own beyond the current Steam price per region.
- Any user-visible "live price" badge or UI change.

## Anti-goals (would be a failure even if it "works")

- **Showing a sale price after the sale ended.** A stale *low* price is worse
  than ITAD's lag. Steam data must expire.
- **Duplicate alerts.** A user in "sale period" alert mode must not be alerted
  twice for one sale because the deal's start time flipped between our value
  and ITAD's.
- **Getting the production IP blocked by Steam** — it would also take down the
  feature it's meant to power; pace conservatively and back off on 429/403.

## Constraints and findings

- **Endpoint:** `GET https://store.steampowered.com/api/appdetails?appids=<csv>&cc=<cc>&filters=price_overview`.
  Unofficial/undocumented; multiple App IDs per call work only with
  `filters=price_overview`. Returns per app `{ currency, initial, final,
  discount_percent }` in minor units. Apps that are free or unpriced in a region
  have no `price_overview`.
- **Rate limits are per endpoint.** Steam's store *search* endpoint returned 429
  at ~1 req/s from a home IP after a day of light use, while `appdetails`
  continued returning 200. We never call search.
- **Local rate test** passed: 500/500 requests returned 200 at the planned pace
  and at 2× that pace — see "Rate test" below.
- **Currency mismatch in AR and TR.** Steam returns **USD** for `cc=ar` and
  `cc=tr`; ITAD returns **ARS** / **TRY** for those countries (converted). BR
  and PL match (BRL/PLN). Steam numbers can't be used as-is in AR/TR.
- **Volume/cost:** ~2,000 App IDs → 40 batches × 10 regions = ~400 requests per
  pass, 48 passes/day. Measured 8.8 KB/response → ~5 GB/month through the NAT
  gateway (~$0.23/mo). Postgres is RDS `db.t4g.micro` on gp2 (no per-I/O charge).
  CloudWatch: 12 alarms already exist (past the free 10) → 2 new alarms =
  $0.20/mo; custom metrics from log filters are within the free 10.
- **Two ECS tasks** run the app; background work is already single-flighted
  with Postgres advisory locks (`db.tryWithAdvisoryLock`).
- Deals are built from ITAD `overview` items in two places:
  `store.getDealsForTitles` (phase 5, games list) and `store.buildItadIdEntry`
  via `getDealsForItadIds` (wishlist, alerts). The games list result is then
  cached for 1h in `corr:*`.
- `dealSince` drives the "new deals" filter (`newAge`) and the `sale_period`
  alert mode (alert when `dealSince` changes).

## Approaches considered

1. **Postgres table + correct ITAD's item at deal-build time — chosen.** A
   background job writes `steam_prices`; deal assembly reads fresh rows and
   corrects ITAD's `current`/`lowest`. Durable "discount first seen" times
   survive restarts and Redis flushes (needed to avoid duplicate alerts);
   easy to inspect when debugging. Cost: one table.
2. Same, stored in Redis. No table, but a Redis flush/eviction resets every
   "first seen" time and re-triggers `sale_period` alerts. Rejected for that.
3. Rewrite ITAD's cached overview entries in Redis directly. Per-country /
   per-shop-combo keys each expire and rebuild from ITAD on their own clock,
   so corrections get overwritten hourly. Rejected as fragile.

Alerting: **CloudWatch log metric filters + alarms → SNS email** (chosen) over
the app emailing via SES, because an external alarm also fires when the server
is down or the job silently stops ($0.20/mo difference).

## Design

### Data

New table, created in `db.init()` like the others:

```sql
CREATE TABLE IF NOT EXISTS steam_prices (
  steam_app_id      TEXT        NOT NULL,
  cc                TEXT        NOT NULL,   -- one of store.REGIONS keys
  currency          TEXT        NOT NULL,   -- as returned by Steam
  final_cents       INTEGER     NOT NULL,
  initial_cents     INTEGER     NOT NULL,
  discount_percent  INTEGER     NOT NULL,
  discount_seen_at  TIMESTAMPTZ,            -- when we first saw THIS discount; NULL when not discounted
  checked_at        TIMESTAMPTZ NOT NULL,   -- last time Steam confirmed this row
  PRIMARY KEY (steam_app_id, cc)
);
```

- Every pass upserts every row it got a price for (updates `checked_at`).
  On gp2 RDS writes are free; one multi-row upsert per batch of 50 (≈400
  statements/pass) is trivial for the instance.
- `discount_seen_at` is set to now when `discount_percent` goes from 0 (or no
  row) to >0, or changes to a different non-zero value; cleared to NULL when it
  returns to 0; otherwise left unchanged.
- Apps with no `price_overview` in a region (free, unreleased, not sold there):
  no row is written; an existing row is left to go stale.

### Which games

`SELECT DISTINCT steam_app_id FROM game_titles WHERE steam_app_id IS NOT NULL`
— covers the EmuReady catalog plus wishlist/owned imports. (~2,000 today.)

### The job (`services/steamPrices.js`)

- Started from `start()` in `server.js`: first pass shortly after boot (after
  `warmCaches`), then every 30 minutes.
- Wrapped in a **new advisory lock** (own lock ID) so only one ECS task runs a
  pass; the other task skips.
- A pass loops regions × batches of 50 App IDs with a **fixed 4.2 s gap**
  between requests. (The rate test's 4.5 s gap plus ~0.25 s response time took
  31.7 min for 400 requests; 4.2 s brings a pass to ~29.5 min. 2.25 s was also
  tested clean, so 4.2 s keeps ~2× headroom.) If the catalog grows so a pass
  exceeds 30 min, the next pass simply starts when this one finishes (no
  overlap; the lock guarantees it).
- **Backoff:** on 429/403/5xx/timeouts, wait 1 → 2 → 4 min and retry that
  batch (3 retries). If a batch still fails, skip it and continue. If 3
  batches in a row exhaust retries (looks like a block), **abort the pass**.
  Skipped/aborted rows are simply not refreshed and age out (see Freshness).
- After the pass, if any row's price or discount changed, clear `corr:*` so
  the games list picks up changes immediately instead of waiting up to 1h.
- **Kill switch:** env `STEAM_PRICES_ENABLED` (default on; `false` disables the
  job *and* the correction at read time).
- Ends each pass with one structured log line (used for metrics):
  `{"event":"steam_price_pass","status":"ok|aborted","regions":10,"apps":N,"batches":B,"failedBatches":F,"rateLimited":R,"changedRows":C,"durationS":D}`.
- `/api/status` gains `steamPrices: { lastPassAt, lastStatus }` for quick
  manual checks.

### Freshness / fallback

A `steam_prices` row is used only if `checked_at` is within **90 minutes**
(three passes). Otherwise ITAD's data is used untouched. This covers: job
stopped, Steam blocking us, a region failing, an app delisted. Worst case on
failure = today's ITAD lag, never a stale sale price.

### Correction rule (pure function, `applySteamPrice(item, steamRow, ctx)`)

Applied to an ITAD overview item before it's turned into a deal, in both
`getDealsForTitles` and `getDealsForItadIds`. `ctx` = `{ cc, shops }`.

1. No fresh row, or the shop filter is non-empty and excludes Steam (61) →
   return `item` unchanged.
2. Work out Steam's price in ITAD's currency:
   - Same currency as ITAD's `current.price.currency` → use Steam's
     `final`/`initial` directly.
   - Different currency (AR, TR) → only usable when ITAD's `current` *is*
     Steam: price = ITAD's Steam `regular` × (1 − Steam `discount_percent`/100),
     regular = ITAD's `regular`. If ITAD's current is another store, return
     `item` unchanged (we can't compare prices across currencies).
3. **ITAD's current is Steam** → replace `current`'s price, regular and cut
   with Steam's.
   **ITAD's current is another store** → replace `current` with Steam only if
   Steam's price is strictly lower.
   Otherwise unchanged.
4. When `current` was replaced with a Steam *discount*:
   - `shop` = Steam; `url` = `https://store.steampowered.com/app/<id>/`;
     `expiry` = null (Steam doesn't tell us).
   - `timestamp` (→ `dealSince`): if ITAD's own Steam data already shows the
     same discount, use the **earlier** of ITAD's timestamp and
     `discount_seen_at`; otherwise `discount_seen_at`. Using the earliest
     value for the same deal keeps `dealSince` stable as ITAD catches up, so
     `sale_period` alerts don't fire twice.
     *Evidence:* ITAD's `current.timestamp` is when **ITAD detected** the
     change, not when the Steam sale began. Six games ITAD caught up on late
     during the 2026-12-17 sale (start 10:00 PT) carried ITAD timestamps of
     11:41–12:42 PT. Our `discount_seen_at` (≤ 30 min after Steam) is therefore
     always earlier, and earliest-wins never flips once we've seen a deal.
5. If the resulting price is below `lowest.price`, set `lowest` to Steam/now
   (new historical low).
6. **`dealSince` stability during fallback** *(builder's call, settled in
   review)*: the 90-minute freshness gate applies to **prices only**. When no
   fresh row exists but a row of any age has `discount_seen_at` set and the
   *same* `discount_percent` as ITAD's Steam `current.cut`, still apply the
   earliest-wins rule to `timestamp`. Otherwise a region whose Steam data goes
   stale would flip `dealSince` to ITAD's value and back when Steam data
   resumes, re-triggering `sale_period` alerts each time. No new schema and no
   change to `priceAlerts`.

When Steam shows *no* discount but ITAD still shows a Steam discount (sale
ended, ITAD late), rule 3 replaces it with Steam's full price — the site stops
showing an ended sale sooner too.

**Known limitation (accepted, settled in review):** ITAD's `overview` returns
only the single best offer. When that offer is a Steam sale that has ended on
Steam, we don't know what Epic/GOG charge at that moment, so the corrected deal
shows Steam's full price. With a 0% discount the game drops out of the games
list (`discountPercent > 0` filter) until ITAD catches up, even if another
store has a smaller deal. This errs toward "too high / hidden briefly" rather
than "stale sale price", which is the anti-goal. Fetching ITAD per-shop prices
to fill this gap is out of scope.

### Alerting (Terraform, `infra/main.tf`)

- Two log metric filters on `/ecs/steamuready`:
  - `SteamPricePassOk`: `{ $.event = "steam_price_pass" && $.status = "ok" }` → value 1.
  - `SteamPriceFailedBatches`: `{ $.event = "steam_price_pass" }` → value `$.failedBatches`
    (plus `SteamPriceBatches` → `$.batches` for the ratio).
- Two alarms → one SNS topic → email subscription (address via a Terraform
  variable, kept in local tfvars, not committed):
  - **No successful pass in 90 min** — sum of `SteamPricePassOk` < 1 over
    3 × 30 min, missing data = breaching (fires if the job or server is dead).
  - **Failure ratio > 20% in a pass** — metric math
    `FailedBatches / Batches`, 1 datapoint.
- Both alarms also send an OK notification when they recover.
- Owner must click the SNS confirmation email once after `terraform apply`.

## Testing

- Unit tests for `applySteamPrice`: same/other store, cheaper/not, shop filter
  excluding Steam, stale row, AR/TR currency path, `dealSince` earliest-wins,
  new historical low, sale ended on Steam but not ITAD.
- Unit tests for `discount_seen_at` transitions.
- Job tests against local Postgres with Steam HTTP mocked: upserts, backoff and
  abort, `corr:*` cleared only on change, lock single-flight, log line shape.
- Existing suite stays green.
- **Before deploy:** run one full pass locally against real Steam at the
  production pace (the rate test below), then verify in production via
  `/api/status`, the log line, and the CloudWatch metrics appearing.

## Rate test

Run 2026-12-17 21:26–22:02 UTC from a home IP (production goes out through
the NAT gateway's single Elastic IP, so one IP in both cases). 1,026 real
catalog App IDs from steamuready.com, repeated to 2,000; batches of 50;
`filters=price_overview`.

| Phase | Requests | Gap | Result | Avg size | Priced per request | p50 / p95 latency |
|---|---|---|---|---|---|---|
| Planned pace, all 10 regions | 400 | 4.5 s | 400 × 200 | 8.8 KB | 49.9 / 50 | 223 / 407 ms |
| 2× pace (us, fr) | 100 | 2.25 s | 100 × 200 | 8.7 KB | 50 / 50 | 206 / 349 ms |

No 429s, 403s or timeouts. The full planned pass took 31.7 min. The only
rate-limiting seen all day was on the store *search* endpoint, which this
feature doesn't use.

## Left to the builder

- Module/function naming beyond `services/steamPrices.js` / `applySteamPrice`.
- Exact SQL for the batch upsert and `discount_seen_at` transitions.
- Startup delay before the first pass.
- Structure of the Terraform resources (names, alarm periods within the
  thresholds above).
