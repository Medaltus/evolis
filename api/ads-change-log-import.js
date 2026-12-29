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
 * POST { deleteSource: "<source>" } removes every row from that source.
 *
 * POST (Authorization: Bearer CRON_SECRET)
 *   { rows: [{ change_id, changed_at, account, profile_id, change_type, field,
 *              campaign_id, campaign_name, campaign_type, campaign_state,
 *              adgroup_id, adgroup_name, target, entity_type, match_type,
 *              entity_id, old_value, new_value, change, changed_by, source }] }
 */

const { TAB, upsertChanges, deleteSource } = require('./_ads-change-log');

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    if (b.deleteSource) return res.status(200).json({ ok: true, tab: TAB, ...(await deleteSource(String(b.deleteSource))) });
    const incoming = Array.isArray(b.rows) ? b.rows : [];
    if (!incoming.length) return res.status(400).json({ error: 'rows required' });
    const out = await upsertChanges(incoming);
    return res.status(200).json({ ok: true, tab: TAB, ...out });
  } catch (err) {
    console.error('[ads-change-log-import]', err);
    return res.status(500).json({ error: err.message });
  }
};
