/**
 * api/creative-link.js
 * GET  /api/creative-link?brand=evolis&id=<creative id>&t=<token>
 * POST /api/creative-link  Body: { brand, id, t, action: 'live'|'not_running', campaigns: [..], ad_type, live_date }
 *
 * Added 2026-12-17 per Jaclyn — backs the one-screen page the ads manager
 * opens from the new-creative email (public/reports/creative-link.html).
 * GET returns the creative and the brand's ad campaigns, likeliest first:
 *   1. started after the creative was delivered (new campaign for it),
 *   2. name shares a word with the product name (e.g. "Reverse"),
 *   3. active in the last 7 days.
 * POST appends an updated row for that creative (append-only, same id) —
 * "Live in ads" with campaigns/where/when, or "Not running yet" (which
 * cron/creative-link-reminder.js follows up once after 7 days).
 * The token only unlocks this one creative. See _creative-email.js.
 */
const { ensureTab, appendRows, readRows, getSheetsToken } = require('./config/_sheets_client');
const SHEET_ADS_DETAIL = process.env.SHEET_ADS_DETAIL || '1IqWkD-bmRktYLmOTBZyW3MWF0Ujo9754eRbHMLpb23c'; // Newderm - Amazon Ads Detail Cache
const {
  SHEET_CREATIVE_TRACKER, CREATIVE_HEADERS, STATUS_DELIVERED, STATUS_LIVE, brandLabel, creativeTab, tokenOk, latestById,
} = require('./_creative-email');

const AD_TYPES = { sbv: 'Sponsored Brands video', sb: 'Sponsored Brands', sd: 'Sponsored Display', sp: 'Sponsored Products' };
const STOP = new Set(['the', 'and', 'for', 'with', 'oz', 'ml', 'pack', 'set', 'kit', 'new', 'mini', 'size', 'travel']);
const clean = v => (v == null ? '' : String(v).replace(/\r\n/g, '\n').slice(0, 2000));

async function loadCreative(brand, id, test) {
  const rows = await readRows(SHEET_CREATIVE_TRACKER, creativeTab(brand, test)).catch(() => []);
  return latestById(rows)[id] || null;
}

async function campaignsFor(brand, creative) {
  const [asinRows, sbRows] = await Promise.all([
    readRows(SHEET_ADS_DETAIL, `${brand} asin`).catch(() => []),
    readRows(SHEET_ADS_DETAIL, `${brand} sb`).catch(() => []),
  ]);
  const map = {};
  const add = (r, type) => {
    const name = String(r.campaign_name || '').trim(); if (!name) return;
    const d = String(r.date || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    const active = (+r.impressions || 0) > 0 || (+r.clicks || 0) > 0;
    const c = map[name] = map[name] || { name, types: new Set(), first: '', last: '' };
    c.types.add(type);
    if (active) { if (!c.first || d < c.first) c.first = d; if (!c.last || d > c.last) c.last = d; }
  };
  asinRows.forEach(r => add(r, String(r.ad_type || 'sp').toLowerCase() === 'sd' ? 'sd' : 'sp'));
  sbRows.forEach(r => add(r, 'sb'));

  const delivered = String(creative.delivered_date || '').slice(0, 10);
  const words = String(creative.product || '').toLowerCase().replace(/\(.*?\)/g, ' ').split(/[^a-z0-9]+/)
    .filter(w => w.length >= 4 && !STOP.has(w));
  const recent = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  return Object.values(map).map(c => {
    const newSince = !!(delivered && c.first && c.first >= delivered);
    const productMatch = words.some(w => c.name.toLowerCase().includes(w));
    const activeNow = !!(c.last && c.last >= recent);
    const why = [newSince ? 'started after delivery' : '', productMatch ? 'matches the product' : '', activeNow ? 'running this week' : ''].filter(Boolean);
    return { name: c.name, types: [...c.types], first: c.first, last: c.last, score: newSince * 4 + productMatch * 2 + activeNow, why };
  }).sort((a, b) => b.score - a.score || String(b.last).localeCompare(String(a.last)) || a.name.localeCompare(b.name));
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  const src = req.method === 'POST' ? (req.body || {}) : req.query;
  const brand = String(src.brand || '').trim().toLowerCase();
  const id = String(src.id || '').trim();
  const test = src.test === '1' || src.test === 1 || src.test === true;
  try {
    if (!/^[a-z0-9 _-]{1,60}$/.test(brand) || !id || !tokenOk(brand, id, src.t, test)) {
      return res.status(403).json({ error: 'This link isn’t valid.' });
    }
    const creative = await loadCreative(brand, id, test);
    if (!creative) return res.status(404).json({ error: 'We couldn’t find this creative. It may have been removed.' });

    if (req.method === 'GET') {
      const campaigns = await campaignsFor(brand, creative);
      return res.status(200).json({
        ok: true, brand, test, brand_label: brandLabel(brand), ad_types: AD_TYPES,
        creative: {
          creative_name: creative.creative_name, format: creative.format, product: creative.product, made_by: creative.made_by,
          delivered_date: creative.delivered_date, file_link: creative.file_link, what_it_tests: creative.what_it_tests,
          status: creative.status, ad_type: creative.ad_type, campaigns: creative.campaigns, live_date: creative.live_date,
          ads_reply: creative.ads_reply, ads_replied_at: creative.ads_replied_at,
        },
        campaigns,
      });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const action = src.action === 'not_running' ? 'not_running' : 'live';
    const row = { ...creative, author: 'Ads manager', saved_at: new Date().toISOString(), ads_reply: action, ads_replied_at: new Date().toISOString() };
    if (action === 'live') {
      const camps = (Array.isArray(src.campaigns) ? src.campaigns : []).map(c => String(c).replace(/\|/g, '/').trim()).filter(Boolean);
      const adType = AD_TYPES[src.ad_type] ? src.ad_type : '';
      const live = /^\d{4}-\d{2}-\d{2}$/.test(String(src.live_date || '')) ? src.live_date : '';
      if (!camps.length || !adType || !live) return res.status(400).json({ error: 'Pick at least one campaign, where it runs, and the date it went live.' });
      Object.assign(row, { campaigns: camps.join(' | '), ad_type: adType, live_date: live, status: STATUS_LIVE });
    } else {
      row.status = STATUS_DELIVERED; // reminder_sent_at carries over: only ever ONE follow-up per creative
    }
    const tab = creativeTab(brand, test);
    await ensureTab(SHEET_CREATIVE_TRACKER, tab, CREATIVE_HEADERS);
    const token = await getSheetsToken(SHEET_CREATIVE_TRACKER);
    await appendRows(SHEET_CREATIVE_TRACKER, tab, [CREATIVE_HEADERS.map(h => clean(row[h]))], token);
    return res.status(200).json({ ok: true, status: row.status });
  } catch (err) {
    console.error('[creative-link]', err);
    return res.status(500).json({ error: err.message });
  }
};
