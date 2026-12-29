/**
 * api/_ads-change-log.js
 *
 * ADDED 2026-12-29 per Jaclyn — shared writer for the Advertising sheet's
 * "ads_change_log" tab. Used by:
 *   - api/ads-change-log-import.js (one-time Helium 10 backfill from chat)
 *   - api/cron/ads-change-snapshot.js (daily Amazon Ads snapshot diff)
 * Rows upsert on source + change_id, newest first.
 */

const { ensureTab, readRows, replaceRows } = require('./config/_sheets_client');
const sheets = require('./config/sheets');

const TAB = 'ads_change_log';
const HEADERS = ['change_id', 'changed_at', 'change_date', 'account', 'profile_id', 'change_type', 'field',
  'campaign_id', 'campaign_name', 'campaign_type', 'campaign_state', 'adgroup_id', 'adgroup_name',
  'target', 'entity_type', 'match_type', 'entity_id', 'old_value', 'new_value', 'change',
  'changed_by', 'source', 'imported_at'];

async function upsertChanges(incoming) {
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
  const rows = [...byKey.values()].sort((a, b) => String(b.changed_at).localeCompare(String(a.changed_at)) || String(a.change_id).localeCompare(String(b.change_id)));
  await replaceRows(sheets.advertising, TAB, HEADERS, rows.map(r => HEADERS.map(h => r[h] ?? '')), token);
  return { added, total: rows.length };
}

// Remove every row from one source (used once on 2026-12-29 to clear rows a
// misaligned snapshot header produced).
async function deleteSource(source) {
  const token = await ensureTab(sheets.advertising, TAB, HEADERS);
  const existing = (await readRows(sheets.advertising, TAB).catch(() => [])) || [];
  const keep = existing.filter(r => r.change_id && r.source !== source);
  await replaceRows(sheets.advertising, TAB, HEADERS, keep.map(r => HEADERS.map(h => r[h] ?? '')), token);
  return { removed: existing.length - keep.length, total: keep.length };
}

module.exports = { TAB, HEADERS, upsertChanges, deleteSource };
