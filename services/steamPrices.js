// Live Steam prices: polls Steam's store price lookup and stores the current
// price per (Steam App ID, region) in steam_prices, so deal building can
// correct ITAD's Steam data, which lags Steam by hours at the start of sales.
// See docs/superpowers/specs/2026-12-17-steam-live-prices-design.md.
const axios = require('axios');
const { pool } = require('./db');
const { delPattern } = require('./cache');

const STEAM_APPDETAILS = 'https://store.steampowered.com/api/appdetails';
const STEAM_PRICE_LOCK_ID = 727299002;
const BATCH_SIZE = 50;
const DEFAULT_GAP_MS = 4200;
const DEFAULT_BACKOFF_MS = [60000, 120000, 240000];
const ABORT_AFTER_CONSECUTIVE_FAILURES = 3;

function toRow(r) {
  return {
    steamAppId: r.steam_app_id,
    cc: r.cc,
    currency: r.currency,
    finalCents: r.final_cents,
    initialCents: r.initial_cents,
    discountPercent: r.discount_percent,
    discountSeenAt: r.discount_seen_at,
    checkedAt: r.checked_at,
  };
}

// Upsert one batch of Steam prices checked at `now`. Returns how many rows were
// inserted or had their price/discount change.
// discount_seen_at: NULL when not discounted; kept while the same discount
// continues; set to `now` when a discount starts or changes to another value.
async function upsertSteamPrices(rows, now) {
  if (!rows.length) return 0;
  const cols = ['steam_app_id', 'cc', 'currency', 'final_cents', 'initial_cents', 'discount_percent'];
  const values = [];
  const tuples = rows.map((r, i) => {
    values.push(r.steamAppId, r.cc, r.currency, r.finalCents, r.initialCents, r.discountPercent);
    const b = i * cols.length;
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::int, $${b + 5}::int, $${b + 6}::int)`;
  });
  const nowParam = `$${values.length + 1}`;
  values.push(now);

  const { rows: result } = await pool.query(`
    WITH incoming (${cols.join(', ')}) AS (VALUES ${tuples.join(', ')}),
    prior AS (
      SELECT p.steam_app_id, p.cc, p.final_cents, p.discount_percent
      FROM steam_prices p JOIN incoming i USING (steam_app_id, cc)
    ),
    upserted AS (
      INSERT INTO steam_prices AS sp (${cols.join(', ')}, discount_seen_at, checked_at)
      SELECT ${cols.join(', ')},
             CASE WHEN discount_percent > 0 THEN ${nowParam}::timestamptz END,
             ${nowParam}::timestamptz
      FROM incoming
      ON CONFLICT (steam_app_id, cc) DO UPDATE SET
        currency         = EXCLUDED.currency,
        final_cents      = EXCLUDED.final_cents,
        initial_cents    = EXCLUDED.initial_cents,
        discount_percent = EXCLUDED.discount_percent,
        discount_seen_at = CASE
          WHEN EXCLUDED.discount_percent = 0 THEN NULL
          WHEN sp.discount_percent = EXCLUDED.discount_percent AND sp.discount_seen_at IS NOT NULL
            THEN sp.discount_seen_at
          ELSE EXCLUDED.checked_at
        END,
        checked_at       = EXCLUDED.checked_at
      RETURNING steam_app_id, cc, final_cents, discount_percent
    )
    SELECT count(*)::int AS changed
    FROM upserted u LEFT JOIN prior p USING (steam_app_id, cc)
    WHERE p.steam_app_id IS NULL
       OR p.final_cents IS DISTINCT FROM u.final_cents
       OR p.discount_percent IS DISTINCT FROM u.discount_percent
  `, values);
  return result[0].changed;
}

// Rows of any age for these App IDs in one region, keyed by steam_app_id.
async function getSteamPrices(steamAppIds, cc) {
  if (!steamAppIds.length) return new Map();
  const { rows } = await pool.query(
    'SELECT * FROM steam_prices WHERE cc = $1 AND steam_app_id = ANY($2)',
    [cc, steamAppIds]
  );
  return new Map(rows.map(r => [r.steam_app_id, toRow(r)]));
}

async function listSteamAppIds() {
  const { rows } = await pool.query(
    'SELECT DISTINCT steam_app_id FROM game_titles WHERE steam_app_id IS NOT NULL ORDER BY steam_app_id'
  );
  return rows.map(r => r.steam_app_id);
}

// Kill switch: STEAM_PRICES_ENABLED=false turns off the job and read-time correction.
function steamOverlayEnabled() {
  return process.env.STEAM_PRICES_ENABLED !== 'false';
}

// ── Fetching ──────────────────────────────────────────────────────────────────
// appdetails body → priced apps. Apps with success:false (delisted, not sold in
// this region) or without price_overview (free, unreleased) are left out.
function parseSteamBatch(data) {
  const out = [];
  for (const [steamAppId, entry] of Object.entries(data ?? {})) {
    const po = entry?.success ? entry.data?.price_overview : null;
    if (!po) continue;
    out.push({
      steamAppId,
      currency: po.currency,
      finalCents: po.final,
      initialCents: po.initial,
      discountPercent: po.discount_percent ?? 0,
    });
  }
  return out;
}

async function fetchSteamBatch(appIds, cc) {
  try {
    const res = await axios.get(STEAM_APPDETAILS, {
      params: { appids: appIds.join(','), cc, filters: 'price_overview' },
      timeout: 20000,
      validateStatus: () => true,
    });
    if (res.status !== 200) return { ok: false, status: res.status };
    return { ok: true, prices: parseSteamBatch(res.data) };
  } catch (e) {
    return { ok: false, status: e.code || 'ERR' };
  }
}

// ── Pass runner ───────────────────────────────────────────────────────────────
let lastPass = { lastPassAt: null, lastStatus: null };
function getLastPass() { return { ...lastPass }; }

const realSleep = ms => new Promise(r => setTimeout(r, ms));

async function runPass({
  regions,
  appIds,
  fetchBatch = fetchSteamBatch,
  sleep = realSleep,
  now = () => new Date(),
  gapMs = DEFAULT_GAP_MS,
  backoffMs = DEFAULT_BACKOFF_MS,
  log = console.log,
} = {}) {
  // Lazy: store.js requires this module, so requiring it at the top would cycle.
  if (!regions) regions = Object.keys(require('./store').REGIONS);
  if (!appIds) appIds = await listSteamAppIds();

  const started = Date.now();
  const result = { status: 'ok', regions: regions.length, apps: appIds.length, batches: 0, failedBatches: 0, rateLimited: 0, changedRows: 0 };
  let consecutiveFailures = 0;
  let first = true;

  outer: for (const cc of regions) {
    for (let i = 0; i < appIds.length; i += BATCH_SIZE) {
      const batch = appIds.slice(i, i + BATCH_SIZE);
      if (!first) await sleep(gapMs);
      first = false;
      result.batches++;

      let res = await fetchBatch(batch, cc);
      for (let attempt = 0; !res.ok && attempt < backoffMs.length; attempt++) {
        if (res.status === 429) result.rateLimited++;
        await sleep(backoffMs[attempt]);
        res = await fetchBatch(batch, cc);
      }
      if (!res.ok) {
        if (res.status === 429) result.rateLimited++;
        result.failedBatches++;
        if (++consecutiveFailures >= ABORT_AFTER_CONSECUTIVE_FAILURES) {
          result.status = 'aborted';
          break outer;
        }
        continue;
      }
      consecutiveFailures = 0;
      // Upsert as we go, so a pass that aborts later still refreshed what it got.
      result.changedRows += await upsertSteamPrices(res.prices.map(p => ({ ...p, cc })), now());
    }
  }

  if (result.changedRows > 0) await delPattern('corr:*');
  result.durationS = Math.round((Date.now() - started) / 1000);
  log(JSON.stringify({ event: 'steam_price_pass', ...result }));
  lastPass = { lastPassAt: new Date().toISOString(), lastStatus: result.status };
  return result;
}

// ── Scheduler ─────────────────────────────────────────────────────────────────
// Runs a pass shortly after boot, then again intervalMs after each pass ends
// (self-rescheduling, so passes never overlap). The advisory lock makes only
// one ECS task run a given pass; the other skips it.
function startSteamPriceJob({ intervalMs = 30 * 60 * 1000, initialDelayMs = 2 * 60 * 1000, runPassFn = runPass } = {}) {
  if (!steamOverlayEnabled()) {
    console.log('[steamPrices] STEAM_PRICES_ENABLED=false — live Steam price job disabled');
    return { stop() {} };
  }
  const { tryWithAdvisoryLock } = require('./db');
  let timer = null;
  let stopped = false;

  async function tick() {
    try {
      await tryWithAdvisoryLock(STEAM_PRICE_LOCK_ID, async () => {
        await runPassFn({ appIds: await listSteamAppIds() });
      }, () => console.log('[steamPrices] another task holds the lock — skipping this pass'), { retries: 0 });
    } catch (e) {
      console.error('[steamPrices] pass failed:', e.message);
      console.log(JSON.stringify({
        event: 'steam_price_pass', status: 'aborted', regions: 0, apps: 0,
        batches: 0, failedBatches: 0, rateLimited: 0, changedRows: 0, durationS: 0,
      }));
      lastPass = { lastPassAt: new Date().toISOString(), lastStatus: 'aborted' };
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  }

  timer = setTimeout(tick, initialDelayMs);
  return { stop() { stopped = true; clearTimeout(timer); } };
}

module.exports = {
  upsertSteamPrices, getSteamPrices, listSteamAppIds,
  parseSteamBatch, fetchSteamBatch, runPass, getLastPass, steamOverlayEnabled,
  startSteamPriceJob, STEAM_PRICE_LOCK_ID,
};
