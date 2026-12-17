require('dotenv').config();
const { test, after } = require('node:test');
const assert = require('node:assert');
const { mergeIntoOverviewCache } = require('../services/store');
const { redis } = require('../services/cache');

const KEY = 'test:store:overview:ttl';
after(async () => { await redis.del(KEY); redis.disconnect(); });

test('mergeIntoOverviewCache keeps the existing expiry instead of resetting it', async () => {
  await redis.set(KEY, JSON.stringify([['a', 1]]), 'PX', 5000);
  await mergeIntoOverviewCache(KEY, new Map([['a', 1], ['b', 2]]));

  const ttl = await redis.pttl(KEY);
  assert.ok(ttl > 0 && ttl <= 5000, `expected TTL to stay <= 5000ms, got ${ttl}`);
  assert.deepStrictEqual(JSON.parse(await redis.get(KEY)), [['a', 1], ['b', 2]]);
});

test('mergeIntoOverviewCache does not recreate a key that already expired', async () => {
  await redis.del(KEY);
  await mergeIntoOverviewCache(KEY, new Map([['a', 1]]));
  assert.strictEqual(await redis.exists(KEY), 0, 'must not write an un-expiring stale key');
});
