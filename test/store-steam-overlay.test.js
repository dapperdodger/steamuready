require('dotenv').config({ quiet: true });
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const { pool, init } = require('../services/db');
const { redis } = require('../services/cache');
const store = require('../services/store');
const steamPrices = require('../services/steamPrices');

const ITAD = 'test-ov-1';
const ITAD_NO_STEAM = 'test-ov-2';
const APP = 'test-ov-app';
const OVERVIEW_KEY = 'store:overview:us:all';

const itadItem = id => ({
  id,
  current: {
    shop: { id: 61, name: 'Steam' }, price: { amount: 14.99, currency: 'USD' }, regular: { amount: 14.99 },
    cut: 0, url: 'https://itad.link/x', timestamp: '2026-12-05T18:19:32Z', expiry: null,
  },
  lowest: { shop: { id: 61, name: 'Steam' }, price: { amount: 0.74 }, cut: 95, timestamp: '2014-12-25T07:30:08Z' },
});

async function seedRow(ageMs = 10 * 60000) {
  await pool.query('DELETE FROM steam_prices WHERE steam_app_id = $1', [APP]);
  await steamPrices.upsertSteamPrices(
    [{ steamAppId: APP, cc: 'us', currency: 'USD', finalCents: 119, initialCents: 1499, discountPercent: 92 }],
    new Date(Date.now() - ageMs)
  );
}

before(async () => {
  await init();
  await pool.query(
    `INSERT INTO game_titles (title_lower, itad_id, match_title, steam_app_id, image_url, resolved_via)
     VALUES ('test overlay game', $1, 'Test Overlay Game', $2, '', 'steam'),
            ('test overlay no steam', $3, 'Test Overlay No Steam', NULL, '', 'title')
     ON CONFLICT (title_lower) DO UPDATE SET itad_id = EXCLUDED.itad_id, steam_app_id = EXCLUDED.steam_app_id`,
    [ITAD, APP, ITAD_NO_STEAM]
  );
});
beforeEach(async () => {
  await redis.set(OVERVIEW_KEY, JSON.stringify([[ITAD, itadItem(ITAD)], [ITAD_NO_STEAM, itadItem(ITAD_NO_STEAM)]]), 'PX', 60000);
  await seedRow();
});
after(async () => {
  await pool.query('DELETE FROM game_titles WHERE itad_id = ANY($1)', [[ITAD, ITAD_NO_STEAM]]);
  await pool.query('DELETE FROM steam_prices WHERE steam_app_id = $1', [APP]);
  await redis.del(OVERVIEW_KEY);
  await pool.end();
  redis.disconnect();
});

test('getDealsForItadIds uses the fresh Steam price', async () => {
  const deal = (await store.getDealsForItadIds([ITAD], 'us', [])).get(ITAD);
  assert.strictEqual(deal.price, 1.19);
  assert.strictEqual(deal.discountPercent, 92);
  assert.strictEqual(deal.storeName, 'Steam');
});

test('getDealsForItadIds falls back to ITAD when the Steam row is stale', async () => {
  await seedRow(2 * 60 * 60000);
  const deal = (await store.getDealsForItadIds([ITAD], 'us', [])).get(ITAD);
  assert.strictEqual(deal.price, 14.99);
});

test('getDealsForItadIds ignores Steam rows when STEAM_PRICES_ENABLED=false', async () => {
  const prev = process.env.STEAM_PRICES_ENABLED;
  process.env.STEAM_PRICES_ENABLED = 'false';
  try {
    const deal = (await store.getDealsForItadIds([ITAD], 'us', [])).get(ITAD);
    assert.strictEqual(deal.price, 14.99);
  } finally {
    if (prev === undefined) delete process.env.STEAM_PRICES_ENABLED; else process.env.STEAM_PRICES_ENABLED = prev;
  }
});

test('getDealsForItadIds leaves games without steam_app_id untouched', async () => {
  const deals = await store.getDealsForItadIds([ITAD, ITAD_NO_STEAM], 'us', []);
  assert.strictEqual(deals.get(ITAD_NO_STEAM).price, 14.99);
  assert.strictEqual(deals.get(ITAD).price, 1.19);
});

test('getDealsForItadIds does not write corrections into the overview cache', async () => {
  await store.getDealsForItadIds([ITAD], 'us', []);
  const cached = new Map(JSON.parse(await redis.get(OVERVIEW_KEY)));
  assert.strictEqual(cached.get(ITAD).current.cut, 0);
});

test("correctWithSteamPrices corrects items for getDealsForTitles' path", async () => {
  const items = new Map([[ITAD, itadItem(ITAD)]]);
  const out = await store.correctWithSteamPrices(items, new Map([[ITAD, APP]]), 'us', [61, 16, 35]);
  assert.strictEqual(out.get(ITAD).current.price.amount, 1.19);
  assert.strictEqual(items.get(ITAD).current.price.amount, 14.99);
});
