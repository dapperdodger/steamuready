const { test } = require('node:test');
const assert = require('node:assert');
const { applySteamPrice, isFresh, FRESH_MS } = require('../services/steamPriceRules');

const NOW = new Date('2026-12-17T19:00:00Z');
const SEEN = new Date('2026-12-17T18:05:00Z');
const STEAM = { id: 61, name: 'Steam' };
const GOG = { id: 35, name: 'GOG' };
const EPIC = { id: 16, name: 'Epic Game Store' };
const ctx = (extra = {}) => ({ shops: [], steamAppId: '40800', now: NOW, ...extra });

function itadItem({ shop = STEAM, price = 14.99, regular = 14.99, cut = 0, currency = 'USD', ts = '2026-12-05T18:19:32Z', lowest } = {}) {
  return {
    id: 'itad-1',
    current: {
      shop, price: currency === null ? { amount: price } : { amount: price, currency },
      regular: { amount: regular }, cut, url: 'https://itad.link/x', timestamp: ts, expiry: '2026-12-20T00:00:00Z',
    },
    lowest: lowest === undefined ? { shop: STEAM, price: { amount: 0.74 }, cut: 95, timestamp: '2014-12-25T07:30:08+01:00' } : lowest,
  };
}
function steamRow({ finalCents = 119, initialCents = 1499, cut = 92, currency = 'USD', seen = SEEN, ageMin = 10 } = {}) {
  return {
    steamAppId: '40800', cc: 'us', currency, finalCents, initialCents, discountPercent: cut,
    discountSeenAt: cut > 0 ? seen : null, checkedAt: new Date(NOW.getTime() - ageMin * 60000),
  };
}

test('isFresh is true at 89 minutes and false at 91 minutes', () => {
  assert.strictEqual(FRESH_MS, 90 * 60 * 1000);
  assert.strictEqual(isFresh(steamRow({ ageMin: 89 }), NOW), true);
  assert.strictEqual(isFresh(steamRow({ ageMin: 91 }), NOW), false);
  assert.strictEqual(isFresh(undefined, NOW), false);
});

test('applySteamPrice returns item unchanged when shops excludes Steam', () => {
  const item = itadItem({ shop: GOG, price: 5 });
  assert.strictEqual(applySteamPrice(item, steamRow(), ctx({ shops: [16, 35] })), item);
});

test('applySteamPrice corrects a stale ITAD Steam price', () => {
  const out = applySteamPrice(itadItem(), steamRow(), ctx());
  assert.strictEqual(out.current.price.amount, 1.19);
  assert.strictEqual(out.current.regular.amount, 14.99);
  assert.strictEqual(out.current.cut, 92);
  assert.strictEqual(out.current.timestamp, '2026-12-17T18:05:00.000Z');
  assert.strictEqual(out.current.url, 'https://store.steampowered.com/app/40800/');
  assert.strictEqual(out.current.expiry, null);
  assert.strictEqual(out.current.shop.id, 61);
});

test('applySteamPrice replaces another store when Steam is strictly cheaper', () => {
  const out = applySteamPrice(itadItem({ shop: GOG, price: 5, regular: 14.99, cut: 66 }), steamRow(), ctx());
  assert.strictEqual(out.current.shop.id, 61);
  assert.strictEqual(out.current.price.amount, 1.19);
});

test('applySteamPrice keeps another store on a tie', () => {
  const item = itadItem({ shop: EPIC, price: 1.19, cut: 92 });
  assert.strictEqual(applySteamPrice(item, steamRow(), ctx()), item);
});

test('applySteamPrice keeps the earlier timestamp when ITAD caught up', () => {
  const later = applySteamPrice(itadItem({ price: 1.19, cut: 92, ts: '2026-12-17T20:06:33Z' }), steamRow(), ctx());
  assert.strictEqual(new Date(later.current.timestamp).getTime(), SEEN.getTime());
  const earlier = applySteamPrice(itadItem({ price: 1.19, cut: 92, ts: '2026-12-17T18:01:00Z' }), steamRow(), ctx());
  assert.strictEqual(new Date(earlier.current.timestamp).getTime(), new Date('2026-12-17T18:01:00Z').getTime());
});

test('applySteamPrice ignores a stale row for prices', () => {
  const out = applySteamPrice(itadItem(), steamRow({ ageMin: 91 }), ctx());
  assert.strictEqual(out.current.price.amount, 14.99);
  assert.strictEqual(out.current.cut, 0);
});

test('applySteamPrice keeps dealSince stable on a stale row with the same discount', () => {
  const out = applySteamPrice(itadItem({ price: 1.19, cut: 92, ts: '2026-12-17T20:06:00Z' }), steamRow({ ageMin: 200 }), ctx());
  assert.strictEqual(out.current.price.amount, 1.19);
  assert.strictEqual(new Date(out.current.timestamp).getTime(), SEEN.getTime());
});

test("applySteamPrice shows full price when Steam's sale ended before ITAD's", () => {
  const out = applySteamPrice(itadItem({ price: 1.19, cut: 92 }), steamRow({ finalCents: 1499, cut: 0 }), ctx());
  assert.strictEqual(out.current.price.amount, 14.99);
  assert.strictEqual(out.current.cut, 0);
});

test("applySteamPrice applies Steam's discount to ITAD's regular in a different currency", () => {
  const out = applySteamPrice(itadItem({ price: 20000, regular: 20000, currency: 'ARS', lowest: null }), steamRow(), ctx());
  assert.strictEqual(out.current.price.amount, 1600);
  assert.strictEqual(out.current.regular.amount, 20000);
  assert.strictEqual(out.current.cut, 92);
  assert.strictEqual(out.current.price.currency, 'ARS');
});

test("applySteamPrice skips a different-currency row when ITAD's best is another store", () => {
  const item = itadItem({ shop: GOG, price: 300, regular: 600, cut: 50, currency: 'TRY' });
  assert.strictEqual(applySteamPrice(item, steamRow(), ctx()), item);
});

test('applySteamPrice treats a missing ITAD currency as a mismatch', () => {
  const out = applySteamPrice(itadItem({ currency: null }), steamRow({ cut: 50, finalCents: 1 }), ctx());
  assert.strictEqual(out.current.price.amount, 7.5);
});

test('applySteamPrice sets a new historical low', () => {
  const lowest = { shop: GOG, price: { amount: 3.99 }, cut: 73, timestamp: '2025-01-01T00:00:00Z' };
  const out = applySteamPrice(itadItem({ lowest }), steamRow(), ctx());
  assert.strictEqual(out.lowest.price.amount, 1.19);
  assert.strictEqual(out.lowest.shop.id, 61);
  assert.strictEqual(out.lowest.timestamp, NOW.toISOString());
});

test('applySteamPrice does not mutate its input', () => {
  const item = itadItem();
  const before = structuredClone(item);
  applySteamPrice(item, steamRow(), ctx());
  assert.deepStrictEqual(item, before);
});

test('applySteamPrice does not reuse an old discount_seen_at for a later sale at the same percent', () => {
  const row = steamRow({ cut: 75, seen: new Date(NOW.getTime() - 4 * 86400000), ageMin: 3 * 24 * 60 });
  const itadTs = new Date(NOW.getTime() - 60 * 60000).toISOString();
  const out = applySteamPrice(itadItem({ price: 3.74, cut: 75, ts: itadTs }), row, ctx());
  assert.strictEqual(out.current.timestamp, itadTs);
});
