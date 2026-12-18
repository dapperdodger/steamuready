// Pure rules for correcting one ITAD /games/overview/v2 item with a live
// steam_prices row. See "Correction rule" in
// docs/superpowers/specs/2026-12-17-steam-live-prices-design.md.
// Kept free of requires so store.js and steamPrices.js can both use it.

const STEAM_SHOP_ID = 61; // same as store.STEAM_SHOP_ID (not required, to avoid a cycle)
const FRESH_MS = 90 * 60 * 1000;
// ITAD noticing a change more than this long after our last Steam check means
// we can't know it's the deal we saw (the sale may have ended and restarted
// at the same percent), so our discount_seen_at no longer applies.
const SAME_DEAL_GAP_MS = 24 * 60 * 60 * 1000;

function isFresh(row, now) {
  return !!row && now.getTime() - new Date(row.checkedAt).getTime() <= FRESH_MS;
}

const cents = v => Math.round(Number(v) * 100);
const fromCents = c => c / 100;

// Earlier of an ITAD timestamp string and a Date, keeping ITAD's original
// string when it wins (so an unchanged deal keeps a byte-identical value).
function earliest(itadTs, seenAt) {
  if (!itadTs) return seenAt.toISOString();
  return new Date(itadTs).getTime() <= seenAt.getTime() ? itadTs : seenAt.toISOString();
}

// Steam's price/regular in ITAD's currency for this item, in cents, or null
// when they can't be compared (different currency and ITAD's best isn't Steam).
function steamCentsInItadCurrency(current, row) {
  const itadCurrency = current.price?.currency;
  if (itadCurrency && row.currency === itadCurrency) {
    return { price: row.finalCents, regular: row.initialCents };
  }
  if (current.shop?.id !== STEAM_SHOP_ID) return null;
  const regular = cents(current.regular?.amount ?? current.price?.amount);
  return { price: Math.round(regular * (100 - row.discountPercent) / 100), regular };
}

function applySteamPrice(item, row, { shops, steamAppId, now }) {
  if (!item?.current || !row) return item;
  if (shops.length && !shops.includes(STEAM_SHOP_ID)) return item;

  const current = item.current;
  const itadIsSteam = current.shop?.id === STEAM_SHOP_ID;
  const itadNoticedLongAfterUs = current.timestamp &&
    new Date(current.timestamp).getTime() - new Date(row.checkedAt).getTime() > SAME_DEAL_GAP_MS;
  const sameSteamDeal = itadIsSteam && row.discountSeenAt && current.cut === row.discountPercent &&
    !itadNoticedLongAfterUs;

  if (!isFresh(row, now)) {
    // Prices from a stale row are never used, but keep dealSince stable for a
    // deal we already saw, so sale_period alerts don't re-fire on fallback.
    if (!sameSteamDeal) return item;
    const timestamp = earliest(current.timestamp, new Date(row.discountSeenAt));
    return timestamp === current.timestamp ? item : { ...item, current: { ...current, timestamp } };
  }

  const steam = steamCentsInItadCurrency(current, row);
  if (!steam) return item;
  if (!itadIsSteam && !(steam.price < cents(current.price?.amount))) return item;

  let timestamp = current.timestamp;
  if (row.discountPercent > 0) {
    timestamp = sameSteamDeal
      ? earliest(current.timestamp, new Date(row.discountSeenAt))
      : new Date(row.discountSeenAt).toISOString();
  } else if (!itadIsSteam) {
    timestamp = new Date(row.checkedAt).toISOString();
  }

  const corrected = {
    ...current,
    shop: { id: STEAM_SHOP_ID, name: 'Steam' },
    price: { ...current.price, amount: fromCents(steam.price) },
    regular: { ...current.regular, amount: fromCents(steam.regular) },
    cut: row.discountPercent,
    url: `https://store.steampowered.com/app/${steamAppId}/`,
    expiry: null,
    timestamp,
  };

  let lowest = item.lowest ?? null;
  if (!lowest || steam.price < cents(lowest.price?.amount)) {
    lowest = {
      shop: { id: STEAM_SHOP_ID, name: 'Steam' },
      price: { ...(lowest?.price ?? {}), amount: fromCents(steam.price) },
      cut: row.discountPercent,
      timestamp: now.toISOString(),
    };
  }

  return { ...item, current: corrected, lowest };
}

module.exports = { applySteamPrice, isFresh, FRESH_MS, STEAM_SHOP_ID };
