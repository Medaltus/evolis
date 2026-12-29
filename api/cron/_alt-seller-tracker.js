/**
 * api/cron/_alt-seller-tracker.js
 *
 * NewDerm alternate-seller tracker (per Jaclyn 2026-12-29), ported from the
 * VB Cosmetics dashboard's tracker (2026-12-21). Keeps a running record of
 * every alternate seller the daily Alternate Sellers email has seen, so each
 * brand dashboard's internal "Alternate Sellers" page can track outreach:
 * contacted → reported on Brand Registry → and, when a reported seller turns
 * up on OTHER ASINs later, which of their listings still need a report.
 *
 * Two tabs in "[A] NewDerm - Alternate Seller Tracker (internal)"
 * (1-yDGEdm4Ti11CoyGzZAHiOr5LiqA_8ZiKCiTdW3BDVo) — a PRIVATE workbook (no
 * link sharing; the two newderm-sheet-writer accounts can edit) so outreach
 * notes stay internal. The offers sheet is link-readable, so these tabs must
 * not live there:
 *   alt_seller_tracker  — one row per seller × market × BRAND (Brand Registry
 *                         reports are filed per brand, so each brand page keeps
 *                         its own outreach): first/last seen, active listing
 *                         count, and the team's fields: status, contacted_on,
 *                         reported_on, notes, approved_on / approved_by
 *   alt_seller_listings — one row per seller × market × ASIN: brand, first/
 *                         last seen, active today, buy box, price, reported_on
 * Seller names stay where the email already reads them: the Products Cache
 * seller_names tab (seller_id, seller_name, ignore).
 *
 * updateTracker(sightings, history, today) — called by alt-sellers-email.js
 *   on every real run. `sightings` = today's alternate-seller offers (ignored
 *   sellers included, so the page can list them as Authorized); `history` =
 *   first/last dates per seller × ASIN from the offers tabs, merged in so the
 *   first run already knows when each seller first showed up. Never touches
 *   the team's fields.
 * The dashboards' edits go through api/alt-sellers.js.
 */

const { readRows, replaceRows, ensureTab } = require('../config/_sheets_client');
const sheets = require('../config/sheets');

const TRACKER_SHEET_ID = '1-yDGEdm4Ti11CoyGzZAHiOr5LiqA_8ZiKCiTdW3BDVo'; // private tracker workbook
const PRODUCTS_SHEET_ID = sheets.products;                                // Products Cache (seller_names)
const TRACKER_TAB = 'alt_seller_tracker';
const LISTINGS_TAB = 'alt_seller_listings';
const NAMES_TAB = 'seller_names';
const TRACKER_HEADERS = ['market', 'seller_id', 'brand', 'first_seen', 'last_seen', 'active_listings', 'status', 'contacted_on', 'reported_on', 'notes', 'updated_by', 'updated_at', 'approved_on', 'approved_by'];
const LISTING_HEADERS = ['market', 'seller_id', 'asin', 'brand', 'sku', 'product_name', 'first_seen', 'last_seen', 'active', 'buybox', 'price', 'reported_on'];

const tKey = (m, id, brand) => `${m}|${id}|${brand || ''}`;
const lKey = (m, id, asin) => `${m}|${id}|${String(asin || '').toUpperCase()}`;
const row = (headers, o) => headers.map(h => o[h] ?? '');

async function readAll() {
  const [t, l, n] = await Promise.all([
    readRows(TRACKER_SHEET_ID, TRACKER_TAB).catch(() => []),
    readRows(TRACKER_SHEET_ID, LISTINGS_TAB).catch(() => []),
    readRows(PRODUCTS_SHEET_ID, NAMES_TAB).catch(() => []),
  ]);
  return { tracker: t || [], listings: l || [], names: n || [] };
}

async function writeTracker(rows) {
  const token = await ensureTab(TRACKER_SHEET_ID, TRACKER_TAB, TRACKER_HEADERS);
  await replaceRows(TRACKER_SHEET_ID, TRACKER_TAB, TRACKER_HEADERS, rows.map(r => row(TRACKER_HEADERS, r)), token);
}
async function writeListings(rows) {
  const token = await ensureTab(TRACKER_SHEET_ID, LISTINGS_TAB, LISTING_HEADERS);
  await replaceRows(TRACKER_SHEET_ID, LISTINGS_TAB, LISTING_HEADERS, rows.map(r => row(LISTING_HEADERS, r)), token);
}

// sightings: [{ market, sellerId, asin, brand, sku, name, price, buybox }]
// history:   { lKey: { first, last, brand, sku, name } }
async function updateTracker(sightings, history, today) {
  const { tracker, listings } = await readAll();
  const L = new Map(listings.filter(r => r.seller_id).map(r => [lKey(r.market, r.seller_id, r.asin), { ...r }]));
  const T = new Map(tracker.filter(r => r.seller_id).map(r => [tKey(r.market, r.seller_id, r.brand), { ...r }]));

  // merge offer-tab history (first/last seen) — fills the first run, keeps later runs honest
  for (const [k, h] of Object.entries(history || {})) {
    const [market, seller_id, asin] = k.split('|');
    const cur = L.get(k);
    if (cur) {
      if (h.first && (!cur.first_seen || h.first < cur.first_seen)) cur.first_seen = h.first;
      if (h.last && (!cur.last_seen || h.last > cur.last_seen)) cur.last_seen = h.last;
      cur.brand ||= h.brand; cur.sku ||= h.sku; cur.product_name ||= h.name;
    } else {
      L.set(k, { market, seller_id, asin, brand: h.brand, sku: h.sku, product_name: h.name, first_seen: h.first, last_seen: h.last, active: 'no' });
    }
  }

  // everything not seen today goes inactive; today's sightings go active
  for (const r of L.values()) r.active = 'no';
  for (const s of sightings) {
    const k = lKey(s.market, s.sellerId, s.asin);
    const r = L.get(k) || { market: s.market, seller_id: s.sellerId, asin: s.asin, first_seen: today };
    Object.assign(r, {
      brand: s.brand || r.brand || '', sku: s.sku || r.sku || '', product_name: s.name || r.product_name || '',
      last_seen: today, active: 'yes', buybox: s.buybox ? 'yes' : '',
      price: s.price ? `${s.market === 'Canada' ? 'CAD ' : ''}$${Number(s.price).toFixed(2)}` : '',
    });
    if (!r.first_seen || r.first_seen > today) r.first_seen = today;
    L.set(k, r);
  }

  // roll listings up to sellers (team fields preserved)
  const agg = new Map();
  for (const r of L.values()) {
    const k = tKey(r.market, r.seller_id, r.brand);
    const a = agg.get(k) || { market: r.market, seller_id: r.seller_id, brand: r.brand || '', first: r.first_seen, last: r.last_seen, active: 0 };
    if (r.first_seen && (!a.first || r.first_seen < a.first)) a.first = r.first_seen;
    if (r.last_seen && (!a.last || r.last_seen > a.last)) a.last = r.last_seen;
    if (r.active === 'yes') a.active++;
    agg.set(k, a);
  }
  for (const [k, a] of agg) {
    const t = T.get(k) || { market: a.market, seller_id: a.seller_id, brand: a.brand };
    t.first_seen = !t.first_seen || (a.first && a.first < t.first_seen) ? a.first : t.first_seen;
    t.last_seen = a.last; t.active_listings = a.active;
    T.set(k, t);
  }
  const byLast = (a, b) => String(b.last_seen).localeCompare(String(a.last_seen)) || String(a.seller_id).localeCompare(String(b.seller_id));
  await writeListings([...L.values()].sort((a, b) => byLast(a, b) || String(a.asin).localeCompare(String(b.asin))));
  await writeTracker([...T.values()].sort(byLast));
  return { sellers: T.size, listings: L.size, active: [...L.values()].filter(r => r.active === 'yes').length };
}

module.exports = { updateTracker, readAll, writeTracker, writeListings, tKey, lKey,
  TRACKER_SHEET_ID, PRODUCTS_SHEET_ID, TRACKER_TAB, LISTINGS_TAB, NAMES_TAB, TRACKER_HEADERS, LISTING_HEADERS };
