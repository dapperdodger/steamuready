// Live Steam prices: polls Steam's store price lookup and stores the current
// price per (Steam App ID, region) in steam_prices, so deal building can
// correct ITAD's Steam data, which lags Steam by hours at the start of sales.
// See docs/superpowers/specs/2026-12-17-steam-live-prices-design.md.
const { pool } = require('./db');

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

module.exports = { upsertSteamPrices, getSteamPrices, listSteamAppIds };
