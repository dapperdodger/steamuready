require('dotenv').config({ quiet: true });
const { test, after, before } = require('node:test');
const assert = require('node:assert');
const { pool, init } = require('../services/db');
const { redis } = require('../services/cache');
const steamPrices = require('../services/steamPrices');

const PREFIX = 'test-sp-';
const cleanup = () => pool.query('DELETE FROM steam_prices WHERE steam_app_id LIKE $1', [`${PREFIX}%`]);

before(async () => { await init(); await cleanup(); });
after(async () => { await cleanup(); await pool.end(); redis.disconnect(); });

const T0 = new Date('2026-12-17T17:00:00Z');
const T1 = new Date('2026-12-17T18:00:00Z');
const T2 = new Date('2026-12-17T18:30:00Z');

function row(id, cut, { cc = 'us', finalCents, initialCents = 1499, currency = 'USD' } = {}) {
  return {
    steamAppId: PREFIX + id, cc, currency,
    finalCents: finalCents ?? Math.round(initialCents * (1 - cut / 100)),
    initialCents, discountPercent: cut,
  };
}
async function get(id, cc = 'us') {
  return (await steamPrices.getSteamPrices([PREFIX + id], cc)).get(PREFIX + id);
}

test('init() creates steam_prices with primary key (steam_app_id, cc)', async () => {
  const { rows } = await pool.query(`
    SELECT a.attname FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = 'steam_prices'::regclass AND i.indisprimary
    ORDER BY a.attname`);
  assert.deepStrictEqual(rows.map(r => r.attname), ['cc', 'steam_app_id']);
});

test('upsertSteamPrices sets discount_seen_at when a discount first appears', async () => {
  await steamPrices.upsertSteamPrices([row('a', 0)], T0);
  assert.strictEqual((await get('a')).discountSeenAt, null);
  await steamPrices.upsertSteamPrices([row('a', 50)], T1);
  assert.strictEqual((await get('a')).discountSeenAt.getTime(), T1.getTime());
});

test('upsertSteamPrices keeps discount_seen_at while the same discount continues', async () => {
  await steamPrices.upsertSteamPrices([row('b', 50)], T1);
  await steamPrices.upsertSteamPrices([row('b', 50)], T2);
  const r = await get('b');
  assert.strictEqual(r.discountSeenAt.getTime(), T1.getTime());
  assert.strictEqual(r.checkedAt.getTime(), T2.getTime());
});

test('upsertSteamPrices resets discount_seen_at when the discount changes', async () => {
  await steamPrices.upsertSteamPrices([row('c', 50)], T1);
  await steamPrices.upsertSteamPrices([row('c', 75)], T2);
  assert.strictEqual((await get('c')).discountSeenAt.getTime(), T2.getTime());
});

test('upsertSteamPrices clears discount_seen_at when the discount ends', async () => {
  await steamPrices.upsertSteamPrices([row('d', 50)], T1);
  await steamPrices.upsertSteamPrices([row('d', 0)], T2);
  assert.strictEqual((await get('d')).discountSeenAt, null);
});

test('upsertSteamPrices returns only inserted or changed rows', async () => {
  assert.strictEqual(await steamPrices.upsertSteamPrices([row('e1', 10), row('e2', 20)], T1), 2);
  assert.strictEqual(await steamPrices.upsertSteamPrices([row('e1', 10), row('e2', 20)], T2), 0);
  assert.strictEqual(await steamPrices.upsertSteamPrices([row('e1', 10), row('e2', 30)], T2), 1);
});

test('getSteamPrices returns rows of any age for one region', async () => {
  const old = new Date('2026-01-01T00:00:00Z');
  await steamPrices.upsertSteamPrices([row('f', 10, { cc: 'us' })], old);
  await steamPrices.upsertSteamPrices([row('f', 20, { cc: 'fr', currency: 'EUR' })], T1);
  const us = await steamPrices.getSteamPrices([PREFIX + 'f'], 'us');
  assert.strictEqual(us.size, 1);
  const r = us.get(PREFIX + 'f');
  assert.strictEqual(r.cc, 'us');
  assert.strictEqual(r.discountPercent, 10);
  assert.strictEqual(r.checkedAt.getTime(), old.getTime());
});

// ── Task 3: fetch + pass runner ──────────────────────────────────────────────
const IDS = Array.from({ length: 120 }, (_, i) => `${PREFIX}p${i}`); // 3 batches of 50/50/20
const priceFor = (id, cc) => ({ steamAppId: id, currency: cc === 'fr' ? 'EUR' : 'USD', finalCents: 499, initialCents: 999, discountPercent: 50 });
const okFetch = async (ids, cc) => ({ ok: true, prices: ids.map(id => priceFor(id, cc)) });
function passOpts(extra = {}) {
  const lines = [];
  return {
    lines,
    opts: { regions: ['us', 'fr'], appIds: IDS, fetchBatch: okFetch, sleep: async () => {}, backoffMs: [0, 0, 0], log: l => lines.push(l), ...extra },
  };
}

test('runPass upserts every priced app and reports ok', async () => {
  const { opts } = passOpts();
  const r = await steamPrices.runPass(opts);
  assert.strictEqual(r.status, 'ok');
  assert.strictEqual(r.batches, 6);
  assert.strictEqual(r.failedBatches, 0);
  assert.strictEqual((await steamPrices.getSteamPrices(IDS, 'us')).size, 120);
  assert.strictEqual((await steamPrices.getSteamPrices(IDS, 'fr')).size, 120);
});

test('runPass writes no row when Steam has no price_overview for a region', async () => {
  const missing = `${PREFIX}regional-only`;
  const { opts } = passOpts({
    appIds: [missing],
    fetchBatch: async (ids, cc) => ({ ok: true, prices: cc === 'fr' ? [] : ids.map(id => priceFor(id, cc)) }),
  });
  const r = await steamPrices.runPass(opts);
  assert.strictEqual(r.failedBatches, 0);
  assert.strictEqual((await steamPrices.getSteamPrices([missing], 'us')).size, 1);
  assert.strictEqual((await steamPrices.getSteamPrices([missing], 'fr')).size, 0);
});

test('runPass treats success:false apps as unpriced, not as a batch failure', () => {
  const out = steamPrices.parseSteamBatch({
    1: { success: false },
    2: { success: true, data: { price_overview: { currency: 'USD', initial: 999, final: 499, discount_percent: 50 } } },
    3: { success: true, data: [] },
  });
  assert.deepStrictEqual(out, [{ steamAppId: '2', currency: 'USD', finalCents: 499, initialCents: 999, discountPercent: 50 }]);
});

test('runPass retries a rate-limited batch and succeeds', async () => {
  const seen = new Set();
  const { opts } = passOpts({
    fetchBatch: async (ids, cc) => {
      const key = cc + ids[0];
      if (!seen.has(key)) { seen.add(key); return { ok: false, status: 429 }; }
      return okFetch(ids, cc);
    },
  });
  const r = await steamPrices.runPass(opts);
  assert.strictEqual(r.failedBatches, 0);
  assert.ok(r.rateLimited >= 1);
  assert.strictEqual(r.status, 'ok');
});

test('runPass skips a batch that exhausts retries', async () => {
  const { opts } = passOpts({
    fetchBatch: async (ids, cc) => (cc === 'us' && ids[0] === IDS[50] ? { ok: false, status: 503 } : okFetch(ids, cc)),
  });
  const r = await steamPrices.runPass(opts);
  assert.strictEqual(r.failedBatches, 1);
  assert.strictEqual(r.status, 'ok');
});

test('runPass aborts after 3 consecutive failed batches', async () => {
  let calls = 0;
  const { opts } = passOpts({ fetchBatch: async () => { calls++; return { ok: false, status: 403 }; } });
  const r = await steamPrices.runPass(opts);
  assert.strictEqual(r.status, 'aborted');
  assert.strictEqual(r.failedBatches, 3);
  assert.strictEqual(calls, 3 * 4); // 3 batches × (1 try + 3 retries), nothing after
});

test('runPass clears corr:* only when prices changed', async () => {
  const ids = [`${PREFIX}corr-a`, `${PREFIX}corr-b`];
  await redis.set('corr:test:steamprices', '1', 'PX', 60000);
  await steamPrices.runPass(passOpts({ appIds: ids }).opts);
  assert.strictEqual(await redis.exists('corr:test:steamprices'), 0);
  await redis.set('corr:test:steamprices', '1', 'PX', 60000);
  await steamPrices.runPass(passOpts({ appIds: ids }).opts);
  assert.strictEqual(await redis.exists('corr:test:steamprices'), 1);
  await redis.del('corr:test:steamprices');
});

test('runPass logs exactly one steam_price_pass line with all fields', async () => {
  const { opts, lines } = passOpts({ appIds: [`${PREFIX}log-a`] });
  await steamPrices.runPass(opts);
  assert.strictEqual(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.deepStrictEqual(Object.keys(parsed).sort(),
    ['apps', 'batches', 'changedRows', 'durationS', 'event', 'failedBatches', 'rateLimited', 'regions', 'status'].sort());
  assert.strictEqual(parsed.event, 'steam_price_pass');
  assert.strictEqual(parsed.regions, 2);
  assert.strictEqual(parsed.apps, 1);
  const last = steamPrices.getLastPass();
  assert.strictEqual(last.lastStatus, 'ok');
  assert.ok(last.lastPassAt);
});

// ── Task 5: scheduler ────────────────────────────────────────────────────────
const wait = ms => new Promise(r => setTimeout(r, ms));

test('startSteamPriceJob does nothing when STEAM_PRICES_ENABLED=false', async () => {
  const prev = process.env.STEAM_PRICES_ENABLED;
  process.env.STEAM_PRICES_ENABLED = 'false';
  let count = 0;
  const job = steamPrices.startSteamPriceJob({ initialDelayMs: 0, runPassFn: async () => { count++; } });
  try {
    await wait(50);
    assert.strictEqual(count, 0);
  } finally {
    job.stop();
    if (prev === undefined) delete process.env.STEAM_PRICES_ENABLED; else process.env.STEAM_PRICES_ENABLED = prev;
  }
});

test('startSteamPriceJob runs a pass via runPassFn when enabled', async () => {
  let count = 0;
  const job = steamPrices.startSteamPriceJob({ initialDelayMs: 0, runPassFn: async () => { count++; } });
  try {
    await wait(300);
    assert.strictEqual(count, 1);
  } finally {
    job.stop();
  }
});

// ── Final review fixes ───────────────────────────────────────────────────────
test('upsertSteamPrices treats the same discount after a 24h gap as a new sale', async () => {
  const later = new Date(T1.getTime() + 25 * 60 * 60000);
  await steamPrices.upsertSteamPrices([row('gap', 75)], T1);
  await steamPrices.upsertSteamPrices([row('gap', 75)], later);
  assert.strictEqual((await get('gap')).discountSeenAt.getTime(), later.getTime());
});

test('upsertSteamPrices keeps discount_seen_at across a gap shorter than 24h', async () => {
  const later = new Date(T1.getTime() + 3 * 60 * 60000);
  await steamPrices.upsertSteamPrices([row('shortgap', 75)], T1);
  await steamPrices.upsertSteamPrices([row('shortgap', 75)], later);
  assert.strictEqual((await get('shortgap')).discountSeenAt.getTime(), T1.getTime());
});

test('runPass clears corr:* after each region that changed', async () => {
  const id = `${PREFIX}per-region`;
  const key = 'corr:test:per-region';
  await redis.set(key, '1', 'PX', 60000);
  let existedDuringFr = null;
  const { opts } = passOpts({
    appIds: [id],
    fetchBatch: async (ids, cc) => {
      if (cc === 'fr') existedDuringFr = await redis.exists(key);
      return okFetch(ids, cc);
    },
  });
  await steamPrices.runPass(opts);
  assert.strictEqual(existedDuringFr, 0);
  await redis.del(key);
});

test('startSteamPriceJob schedules the next pass intervalMs after the previous one started', async () => {
  let count = 0;
  const job = steamPrices.startSteamPriceJob({
    initialDelayMs: 0, intervalMs: 300,
    runPassFn: async () => { count++; await wait(150); },
  });
  try {
    await wait(400); // start-to-start: 2nd pass at ~300 ms; end-to-start would be ~450 ms
    assert.strictEqual(count, 2);
  } finally {
    job.stop();
  }
});
