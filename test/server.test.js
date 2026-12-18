require('dotenv').config();
const { test, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const app = require('../server');
const { redis } = require('../services/cache');
const { pool } = require('../services/db');

// Top-level after() fires once every test in this file has finished.
after(() => { redis.disconnect(); pool.end(); });

test('GET /api/status returns ok without touching a live network call', async () => {
  const res = await request(app).get('/api/status');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.body.status, 'ok');
});

test('POST /api/refresh?scope=prices clears price caches but leaves EmuReady listings alone', async () => {
  const prev = process.env.REFRESH_SECRET;
  process.env.REFRESH_SECRET = 'test-secret';
  const keys = {
    overview: 'store:overview:zz:test',
    corr: 'corr:zz:test',
    listings: 'emu:all_listings:zztest',
  };
  try {
    await Promise.all(Object.values(keys).map(k => redis.set(k, '1', 'PX', 60000)));
    const res = await request(app)
      .post('/api/refresh?scope=prices')
      .set('Authorization', 'Bearer test-secret');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.scope, 'prices');
    assert.strictEqual(await redis.exists(keys.overview), 0);
    assert.strictEqual(await redis.exists(keys.corr), 0);
    assert.strictEqual(await redis.exists(keys.listings), 1);
  } finally {
    await redis.del(...Object.values(keys));
    process.env.REFRESH_SECRET = prev;
  }
});

test('POST /api/refresh rejects a wrong secret even with scope=prices', async () => {
  const prev = process.env.REFRESH_SECRET;
  process.env.REFRESH_SECRET = 'test-secret';
  try {
    const res = await request(app).post('/api/refresh?scope=prices').set('Authorization', 'Bearer nope');
    assert.strictEqual(res.status, 401);
  } finally {
    process.env.REFRESH_SECRET = prev;
  }
});

test('GET /api/status includes steamPrices.lastPassAt and lastStatus', async () => {
  const res = await request(app).get('/api/status');
  assert.strictEqual(res.status, 200);
  assert.ok(res.body.steamPrices, 'steamPrices missing from /api/status');
  assert.ok('lastPassAt' in res.body.steamPrices);
  assert.ok('lastStatus' in res.body.steamPrices);
});
