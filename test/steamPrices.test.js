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
