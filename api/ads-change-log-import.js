/**
 * api/ads-change-log-import.js
 *
 * ADDED 2026-12-29 per Jaclyn — stores Amazon ad campaign change history
 * (bids, budgets, campaign on/off, placement adjustments, keywords and
 * negatives) in the Advertising sheet, tab "ads_change_log", so the PPC
 * pages can annotate performance with the changes behind it.
 *
 * Two writers share the tab:
 *   1. A one-time Helium 10 change-log backfill, run from chat with the
 *      Helium 10 tools and POSTed here (source "Helium 10").
 *   2. The daily Amazon Ads snapshot cron (no Helium 10 calls), which diffs
 *      today's campaigns / bids / keywords / negatives against yesterday's
 *      and POSTs what changed (source "Amazon Ads snapshot").
 * Rows upsert on source + change_id, so re-importing is safe.
 *
 * POST (Authorization: Bearer CRON_SECRET)
 *   { rows: [{ change_id, changed_at, account, profile_id, change_type, field,
 *              campaign_id, campaign_name, campaign_type, campaign_state,
 *              adgroup_id, adgroup_name, target, entity_type, match_type,
 *              entity_id, old_value, new_value, change, changed_by, source }] }
 */

const { ensureTab, readRows, replaceRows } = require('./config/_sheets_client');
const sheets = require('./config/sheets');

const TAB = 'ads_change_log';
const HEADERS = ['change_id', 'changed_at', 'change_date', 'account', 'profile_id', 'change_type', 'field',
  'campaign_id', 'campaign_name', 'campaign_type', 'campaign_state', 'adgroup_id', 'adgroup_name',
  'target', 'entity_type', 'match_type', 'entity_id', 'old_value', 'new_value', 'change',
  'changed_by', 'source', 'imported_at'];

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    if (!incoming.length) return res.status(400).json({ error: 'rows required' });
    const token = await ensureTab(sheets.advertising, TAB, HEADERS);
    const existing = (await readRows(sheets.advertising, TAB).catch(() => [])) || [];
    const key = r => `${r.source}|${r.change_id}`;
    const byKey = new Map(existing.filter(r => r.change_id).map(r => [key(r), r]));
    const now = new Date().toISOString();
    let added = 0;
    for (const r of incoming) {
      if (!r.change_id || !r.changed_at || !r.source) continue;
      const k = key(r);
      if (!byKey.has(k)) added++;
      byKey.set(k, { ...r, change_date: String(r.changed_at).slice(0, 10), imported_at: now });
    }
    // Newest first, so the sheet reads like a change log.
    const rows = [...byKey.values()].sort((a, b) => String(b.changed_at).localeCompare(String(a.changed_at)) || String(a.change_id).localeCompare(String(b.change_id)));
    await replaceRows(sheets.advertising, TAB, HEADERS, rows.map(r => HEADERS.map(h => r[h] ?? '')), token);
    return res.status(200).json({ ok: true, tab: TAB, added, total: rows.length });
  } catch (err) {
    console.error('[ads-change-log-import]', err);
    return res.status(500).json({ error: err.message });
  }
};
