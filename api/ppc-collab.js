/**
 * api/ppc-collab.js
 * GET  /api/ppc-collab?brand=evolis
 * POST /api/ppc-collab   Body: { brand, kind, data }
 *
 * Added 2026-12-17 per Jaclyn — storage for the PPC page's "Ads ↔ Brand
 * Team" tab (weekly ads update, test log, questions & ideas), the PPC
 * analysis run log (who ran it and when, for accountability), and
 * campaign-type overrides for the "like for like" comparisons.
 *
 * Lives on the SHEET_INSIGHTS workbook (same one as the ppc_strategy tab),
 * one tab per kind, shared by every brand (brand column). APPEND-ONLY on
 * purpose: editing something appends a new row with the same id, and
 * reads keep only the newest row per id. Nothing is ever overwritten, so
 * the history of who changed what stays in the sheet.
 *
 * The dashboard reads through this endpoint (GET), not by CSV gid, so the
 * tabs can be created on first write without anyone looking up gids.
 */
const crypto = require('crypto');
const { ensureTab, appendRows, readRows, getSheetsToken } = require('./config/_sheets_client');
const sheets = require('./config/sheets');

const KINDS = {
  update: {
    tab: 'ppc_weekly_updates',
    headers: ['id', 'brand', 'week_of', 'changed', 'testing', 'working', 'help_needed', 'author', 'saved_at'],
  },
  test: {
    tab: 'ppc_test_log',
    headers: ['id', 'brand', 'test_kind', 'test_name', 'campaign', 'question', 'success_looks_like', 'decision_date', 'status', 'owner', 'result_note', 'author', 'saved_at'],
  },
  question: {
    tab: 'ppc_questions',
    headers: ['id', 'brand', 'question', 'asked_by', 'for_team', 'answer', 'answered_by', 'status', 'author', 'saved_at'],
  },
  run: {
    tab: 'ppc_analysis_runs',
    headers: ['id', 'brand', 'run_by', 'data_through', 'sku_count', 'status', 'note', 'author', 'saved_at'],
  },
  tag: {
    tab: 'ppc_campaign_tags',
    headers: ['id', 'brand', 'campaign_id', 'campaign_name', 'campaign_type', 'goal', 'author', 'saved_at'],
  },
};

const MAX_FIELD = 4000; // keep any one cell readable and well under Sheets' limits

function clean(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/\r\n/g, '\n').slice(0, MAX_FIELD);
}

// Newest row per id (rows are append-only; saved_at is ISO, so text sort works).
function latestById(rows) {
  const byId = {};
  for (const r of rows) {
    if (!r || !r.id) continue;
    const prev = byId[r.id];
    if (!prev || String(r.saved_at || '') >= String(prev.saved_at || '')) byId[r.id] = r;
  }
  return Object.values(byId).sort((a, b) => String(b.saved_at || '').localeCompare(String(a.saved_at || '')));
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const sheetId = sheets.insights;
  if (!sheetId) return res.status(500).json({ error: 'SHEET_INSIGHTS is not configured' });

  try {
    if (req.method === 'GET') {
      const brand = String(req.query.brand || '').trim().toLowerCase();
      if (!brand) return res.status(400).json({ error: 'Missing brand' });
      const out = {};
      for (const [kind, cfg] of Object.entries(KINDS)) {
        // A tab that doesn't exist yet (nothing saved) reads as empty, not an error.
        const rows = await readRows(sheetId, cfg.tab).catch(() => []);
        out[kind] = latestById(rows.filter(r => String(r.brand || '').toLowerCase() === brand));
      }
      return res.status(200).json({ ok: true, brand, ...out });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { brand, kind, data } = req.body || {};
    const cfg = KINDS[kind];
    if (!brand || !cfg || !data || typeof data !== 'object') {
      return res.status(400).json({ error: 'Need brand, a known kind (' + Object.keys(KINDS).join(', ') + ') and data' });
    }
    const row = { ...data };
    row.id = clean(data.id) || crypto.randomUUID();
    row.brand = String(brand).trim().toLowerCase();
    row.saved_at = new Date().toISOString();
    if (!clean(row.author)) return res.status(400).json({ error: 'Add your name so the team knows who saved this' });

    await ensureTab(sheetId, cfg.tab, cfg.headers);
    const token = await getSheetsToken(sheetId);
    await appendRows(sheetId, cfg.tab, [cfg.headers.map(h => clean(row[h]))], token);
    return res.status(200).json({ ok: true, id: row.id, saved_at: row.saved_at });
  } catch (err) {
    console.error('[ppc-collab]', err);
    return res.status(500).json({ error: err.message });
  }
};
