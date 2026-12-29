/**
 * api/alt-sellers.js
 *
 * NewDerm "Alternate Sellers" page API (per Jaclyn 2026-12-29), ported from
 * the VB Cosmetics dashboard's api/alt-sellers.js. One endpoint here on
 * evolis.medaltus.com serves every NewDerm brand dashboard's internal
 * Alternate Sellers page (they call it cross-origin).
 *
 * Medaltus staff only: every request must carry a Clerk session token for an
 * @medaltus.com account (needs CLERK_SECRET_KEY on this Vercel project).
 *
 * GET  ?brands=skinuva,skinuva-ca
 *      → { asOf, sellers: [{ market, seller_id, brand, name, ignored,
 *          first_seen, last_seen, active_listings, status, contacted_on,
 *          reported_on, notes, updated_by, updated_at, approved_on,
 *          approved_by, listings: [...] }] }
 *      from the alt_seller_tracker / alt_seller_listings tabs (kept daily by
 *      api/cron/_alt-seller-tracker.js) + seller names from seller_names.
 *
 * POST { action, market, seller_id, brand, ... }
 *   setName   { name }                — seller_names.seller_name (the email uses it too)
 *   setStatus { status }              — '', 'Contacted', 'Contacted & Reported', 'Resolved'
 *   setNotes  { notes }
 *   contacted                         — status Contacted, contacted_on = today
 *   reported                          — status Contacted & Reported, reported_on = today,
 *                                       and every ACTIVE listing of this brand not yet
 *                                       reported gets reported_on = today
 *   reportListings { asins? }         — just stamp these (default: all unreported active)
 *   approve / unapprove               — internal sign-off: approved_on + approved_by
 *   setIgnore { ignore: true|false }  — seller_names.ignore ("authorized": also hides
 *                                       them from the Alternate Sellers email)
 */

const { getSheetsToken } = require('./config/_sheets_client');
const { requireStaff } = require('./_staff-auth');
const T = require('./cron/_alt-seller-tracker');

const STATUSES = ['', 'Contacted', 'Contacted & Reported', 'Resolved'];
const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const ORIGIN_OK = o => /^https:\/\/([a-z0-9-]+\.)*medaltus\.com$/i.test(o) || /^https:\/\/[a-z0-9-]+-medaltus\.vercel\.app$/i.test(o) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(o);

async function namesApi(method, path, body) {
  const token = await getSheetsToken(T.PRODUCTS_SHEET_ID);
  for (let attempt = 1; attempt <= 4; attempt++) {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${T.PRODUCTS_SHEET_ID}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    if (r.ok) return r.json();
    if (attempt === 4 || (r.status < 500 && r.status !== 429)) throw new Error(`Sheets ${r.status}: ${(await r.text()).slice(0, 200)}`);
    await new Promise(s => setTimeout(s, 700 * attempt * attempt));
  }
}
const colLetter = n => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

// seller_names is also written by other crons (seller_id, seller_name, ...) —
// so edit single cells, never rewrite the tab.
async function setNameCell(sellerId, field, value, exampleAsin) {
  const data = await namesApi('GET', `/values/${encodeURIComponent(`${T.NAMES_TAB}!A1:Z`)}`);
  const rows = data.values || [];
  const header = (rows[0] || []).map(h => String(h).trim());
  let col = header.indexOf(field);
  if (col < 0) { // add the column (e.g. "ignore") at the end of the header
    col = header.length;
    await namesApi('PUT', `/values/${encodeURIComponent(`${T.NAMES_TAB}!${colLetter(col + 1)}1`)}?valueInputOption=RAW`, { values: [[field]] });
  }
  const idCol = Math.max(0, header.indexOf('seller_id'));
  const idx = rows.findIndex((r, i) => i > 0 && String(r[idCol] || '').trim() === sellerId);
  if (idx > 0) {
    await namesApi('PUT', `/values/${encodeURIComponent(`${T.NAMES_TAB}!${colLetter(col + 1)}${idx + 1}`)}?valueInputOption=RAW`, { values: [[value]] });
  } else {
    const line = []; line[idCol] = sellerId; line[col] = value;
    const fs = header.indexOf('first_seen'), ea = header.indexOf('example_asin');
    if (fs >= 0) line[fs] = todayET(); if (ea >= 0 && exampleAsin) line[ea] = exampleAsin;
    await namesApi('POST', `/values/${encodeURIComponent(`${T.NAMES_TAB}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { values: [Array.from(line, v => v ?? '')] });
  }
}

module.exports = async (req, res) => {
  const origin = req.headers.origin || '';
  if (ORIGIN_OK(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  // Always staff-only
  const who = await requireStaff(req, res, { always: true });
  if (who === null) return;

  try {
    if (req.method === 'GET') {
      const want = new Set(String(req.query.brands || '').split(',').map(s => s.trim()).filter(Boolean));
      const inBrand = b => !want.size || want.has(String(b || ''));
      const { tracker, listings, names } = await T.readAll();
      const nameOf = new Map(), ignored = new Set();
      names.forEach(r => {
        const id = String(r.seller_id || '').trim(); if (!id) return;
        if (r.seller_name) nameOf.set(id, String(r.seller_name).trim());
        if (/^(y|yes|true|x|1|ignore)$/i.test(String(r.ignore || '').trim())) ignored.add(id);
      });
      const byT = new Map();
      tracker.forEach(t => { if (t.seller_id && inBrand(t.brand)) byT.set(T.tKey(t.market, t.seller_id, t.brand), { ...t, name: nameOf.get(t.seller_id) || '', ignored: ignored.has(t.seller_id), listings: [] }); });
      listings.forEach(l => { const t = byT.get(T.tKey(l.market, l.seller_id, l.brand)); if (t) t.listings.push(l); });
      const asOf = tracker.reduce((m, t) => (t.last_seen > m ? t.last_seen : m), '');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ asOf, sellers: [...byT.values()] });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'GET or POST' });
    const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const market = String(b.market || ''), sellerId = String(b.seller_id || '').trim(), brand = String(b.brand || '').trim();
    if (!['US', 'Canada'].includes(market) || !/^[A-Z0-9]{8,20}$/.test(sellerId)) return res.status(400).json({ error: 'market and seller_id required' });
    const today = todayET(), stamp = new Date().toISOString(), email = who;

    if (b.action === 'setName') { await setNameCell(sellerId, 'seller_name', String(b.name || '').slice(0, 120).trim(), b.example_asin); return res.status(200).json({ ok: true }); }
    if (b.action === 'setIgnore') { await setNameCell(sellerId, 'ignore', b.ignore ? 'yes' : '', b.example_asin); return res.status(200).json({ ok: true }); }

    const { tracker, listings } = await T.readAll();
    const t = tracker.find(r => r.market === market && r.seller_id === sellerId && String(r.brand || '') === brand);
    if (!t) return res.status(404).json({ error: 'Seller not in tracker for this brand' });
    const touch = () => { t.updated_by = email; t.updated_at = stamp; };
    let listingsChanged = false;
    const stampListings = asins => {
      const want = asins && asins.length ? new Set(asins.map(a => String(a).toUpperCase())) : null;
      listings.forEach(l => {
        if (l.market !== market || l.seller_id !== sellerId || String(l.brand || '') !== brand || l.reported_on) return;
        if (want ? want.has(String(l.asin).toUpperCase()) : l.active === 'yes') { l.reported_on = today; listingsChanged = true; }
      });
    };

    switch (b.action) {
      case 'setStatus':
        if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'bad status' });
        t.status = b.status; touch(); break;
      case 'approve': t.approved_on = today; t.approved_by = email; touch(); break;
      case 'unapprove': t.approved_on = ''; t.approved_by = ''; touch(); break;
      case 'setNotes': t.notes = String(b.notes || '').slice(0, 2000); touch(); break;
      case 'contacted': t.status = t.status === 'Contacted & Reported' ? t.status : 'Contacted'; t.contacted_on = t.contacted_on || today; touch(); break;
      case 'reported': t.status = 'Contacted & Reported'; t.contacted_on = t.contacted_on || today; t.reported_on = today; stampListings(); touch(); break;
      case 'reportListings': stampListings(Array.isArray(b.asins) ? b.asins : null); t.reported_on = today; touch(); break;
      default: return res.status(400).json({ error: 'unknown action' });
    }
    await T.writeTracker(tracker);
    if (listingsChanged) await T.writeListings(listings);
    return res.status(200).json({ ok: true, seller: t });
  } catch (err) {
    console.error('[alt-sellers]', err);
    return res.status(500).json({ error: err.message });
  }
};
