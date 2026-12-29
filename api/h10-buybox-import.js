/**
 * api/h10-buybox-import.js
 *
 * ADDED 2026-12-29 per Jaclyn — stores Helium 10 Buy Box history in the
 * Products Cache, tab "h10_buybox_history", so alternate-seller history
 * from before our own offers tracking started lives with the rest of the
 * product data. Helium 10 (Alerts) keeps about 3 months of Buy Box changes
 * per monitored ASIN: the number of sellers on the listing and who held the
 * Buy Box, several times a day. It names a seller only when they WON the
 * Buy Box; otherwise only the seller count is known.
 *
 * The scan itself is run from chat with the Helium 10 tools (no API key on
 * this project); this endpoint just saves what it returns. Rows upsert on
 * account + asin + event_time_utc, so re-importing is safe.
 *
 * POST (Authorization: Bearer CRON_SECRET)
 *   { rows: [{ account, brand, marketplace, asin, sku, event_date,
 *              event_time_utc, number_of_sellers, buy_box_winner,
 *              winner_is_us }] }
 *
 * The Alternate Sellers tracker (alt-sellers-email.js → _alt-seller-tracker.js)
 * reads this tab: every Buy Box winner that isn't us is added to the
 * seller's listing history (first / last seen).
 */

const { ensureTab, readRows, replaceRows } = require('./config/_sheets_client');
const sheets = require('./config/sheets');

const TAB = 'h10_buybox_history';
const HEADERS = ['account', 'brand', 'marketplace', 'asin', 'sku', 'event_date', 'event_time_utc', 'number_of_sellers',
  'buy_box_winner', 'winner_is_us', 'source', 'imported_at'];

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    if (!incoming.length) return res.status(400).json({ error: 'rows required' });
    const token = await ensureTab(sheets.products, TAB, HEADERS);
    const existing = (await readRows(sheets.products, TAB).catch(() => [])) || [];
    const key = r => `${r.account}|${String(r.asin || '').toUpperCase()}|${r.event_time_utc}`;
    const byKey = new Map(existing.filter(r => r.asin).map(r => [key(r), r]));
    const now = new Date().toISOString();
    let added = 0;
    for (const r of incoming) {
      if (!r.asin || !r.event_time_utc) continue;
      const k = key(r);
      if (!byKey.has(k)) added++;
      byKey.set(k, { ...r, source: 'Helium 10 Alerts', imported_at: now });
    }
    const rows = [...byKey.values()].sort((a, b) => String(a.account).localeCompare(String(b.account)) || String(a.asin).localeCompare(String(b.asin)) || String(a.event_time_utc).localeCompare(String(b.event_time_utc)));
    await replaceRows(sheets.products, TAB, HEADERS, rows.map(r => HEADERS.map(h => r[h] ?? '')), token);
    return res.status(200).json({ ok: true, tab: TAB, added, total: rows.length });
  } catch (err) {
    console.error('[h10-buybox-import]', err);
    return res.status(500).json({ error: err.message });
  }
};
