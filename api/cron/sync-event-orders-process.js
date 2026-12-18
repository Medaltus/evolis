/**
 * api/cron/sync-event-orders-process.js
 * Step 2 of 2 — reads the reportIds stored by sync-event-orders-request.js,
 * polls each until DONE, downloads, and writes ALL brands' order rows
 * (combined, not split) into that event's tab in the ORDERS sheet.
 *
 * Unlike sync-orders-process.js, this is a full REPLACE per tab, not an
 * upsert — each event tab represents one fixed historical date range, so
 * every run is a clean snapshot of "what does Amazon say happened during
 * this event," not a rolling accumulation. brand is derived per-row via
 * SKU prefix (same brands config every other cron uses) so rows from
 * different brands can be told apart even though they share one tab.
 *
 * Runs ~15 min after sync-event-orders-request.js. Safe to re-run — it
 * re-reads the same reportIds from `_meta_events` rather than requesting
 * new ones, and each processed tab is marked so a re-run skips work
 * that's already done (pass ?force=true to reprocess anyway).
 *
 * Manual:
 *   GET /api/cron/sync-event-orders-process
 *   GET /api/cron/sync-event-orders-process?force=true
 *   Authorization: Bearer <CRON_SECRET>
 */

const zlib                                 = require('zlib');
const { spRequest }                        = require('../_spauth');
const { ensureTab, readRows, replaceRows } = require('../config/_sheets_client');
const brands                               = require('../config/brands');
const sheets                               = require('../config/sheets');
const { getAccount, brandsForAccount, metaTabFor } = require('../_account');
const { ptDate } = require('../_dates'); // ADDED 2026-10-06
const { mergeSameSkuLines } = require('./_order-lines'); // ADDED 2026-12-18

const HEADERS = [
  'order_id', 'date', 'status', 'order_total',
  'promotion_ids', 'is_premium_order', 'promotion_discount',
  'item_price', 'quantity_ordered', 'quantity_shipped',
  'unit_count', 'sku', 'asin', 'brand', 'last_updated', 'year',
  'marketplace', // ADDED 2026-08-14 per Jaclyn — visibility into which
  'channel',     // storefront an order came from, given skinuva's CA
                 // orders were found mislabeled as plain skinuva here too
];

// META_TAB is per account — set inside the handler via metaTabFor().
const META_HEADERS = ['KEY', 'VALUE', 'UPDATED_AT'];

const REPORT_POLL_TIMEOUT_MS  = 60_000;
const REPORT_POLL_INTERVAL_MS = 4_000;

// ADDED 2026-08-14 — skinuva-ca (config/brands.js) shares skinuva's exact
// SKU prefix ('SVA') on purpose (same physical products, sold through a
// different storefront). Before this fix, matchedBrand below used plain
// `activeBrands.find(b => sku.startsWith(b.skuPrefix))` — the exact same
// bug already found and fixed in the main sync-orders-process.js: since
// skinuva is listed before skinuva-ca in brands.js, EVERY SVA-prefixed
// order during ANY event (Prime Day, Black Friday, etc.) was silently
// attributed to plain skinuva, including genuinely Canadian ones. Same
// two-stage fix as everywhere else: SKU suffix pattern first, then the
// report's own sales-channel field, with the same Amazon.com-default
// fallback if that field is ever missing — confirmed present on this
// report type (GET_FLAT_FILE_ALL_ORDERS_DATA_BY_ORDER_DATE_GENERAL, same
// as the main orders sync).
const CA_SKU_PATTERN = /-CA(-|\.|$)/i;

function matchBrandForRow(sku, salesChannelValue, activeBrands) {
  const candidates = activeBrands.filter(b => sku.startsWith(b.skuPrefix.toUpperCase()));
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Shared-prefix pair (e.g. skinuva/skinuva-ca) — disambiguate.
  const isCa = CA_SKU_PATTERN.test(sku);
  if (isCa) {
    const caBrand = candidates.find(b => (b.salesChannel || '').toLowerCase() === 'amazon.ca');
    if (caBrand) return caBrand;
  }
  const channel = (salesChannelValue || '').trim().toLowerCase();
  if (channel) {
    const channelMatch = candidates.find(b => (b.salesChannel || '').toLowerCase() === channel);
    if (channelMatch) return channelMatch;
  }
  // No channel data at all, or SKU suffix ambiguous — default to whichever
  // candidate is the Amazon.com sibling, same fallback used everywhere
  // else, so an order never silently vanishes rather than misattributing.
  return candidates.find(b => (b.salesChannel || '').toLowerCase() === 'amazon.com') || candidates[0];
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // ── Seller account (ADDED 2026-10-05) ─────────────────────────────────────
  // NewDerm by default; ?account=hol runs the same job for High On Love —
  // see api/_account.js.
  // Rows are written into the same shared event tabs as NewDerm's (upsert
  // by order_id+sku, so neither account overwrites the other).
  let account;
  try { account = getAccount(req); }
  catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const META_TAB = metaTabFor(account, '_meta_events');
  const accountBrands = brandsForAccount(account);
  if (accountBrands.length === 0) {
    return res.status(200).json({ skipped: true, account, reason: 'no active brands for this account' });
  }

  const force = req.query.force === 'true';
  const nowEst = toEstIso(new Date());

  // ── 1. Read _meta_events ────────────────────────────────────────────────
  let metaMap;
  try {
    const rawMeta = await readRows(sheets.orders, META_TAB);
    metaMap = {};
    for (const r of (rawMeta || [])) {
      if (r['KEY']) metaMap[r['KEY']] = r['VALUE'];
    }
  } catch (err) {
    console.error('[sync-event-orders-process] failed to read _meta_events:', err.message);
    return res.status(500).json({ error: 'Failed to read _meta_events', detail: err.message });
  }

  const targetTabs = (metaMap['target_tabs'] || '').split(',').filter(Boolean);
  if (!targetTabs.length) {
    return res.status(400).json({ error: 'No target_tabs in _meta_events — did sync-event-orders-request run?' });
  }

  const results = [];

  for (const tabName of targetTabs) {
    const reportId = metaMap[`report_id_${tabName}`];
    if (!reportId) { results.push({ tab: tabName, status: 'skipped', reason: 'no reportId' }); continue; }

    if (metaMap[`processed_${tabName}`] === 'true' && !force) {
      results.push({ tab: tabName, status: 'already_processed' });
      continue;
    }

    // ── Poll until DONE ────────────────────────────────────────────────
    let documentId = null;
    const deadline = Date.now() + REPORT_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(REPORT_POLL_INTERVAL_MS);
      try {
        const statusResp = await spRequest('GET', `/reports/2021-06-30/reports/${reportId}`, {}, null, account);
        console.log(`[sync-event-orders-process] ${tabName} report ${reportId} status: ${statusResp.processingStatus}`);
        if (statusResp.processingStatus === 'DONE') { documentId = statusResp.reportDocumentId; break; }
        if (statusResp.processingStatus === 'FATAL' || statusResp.processingStatus === 'CANCELLED') {
          results.push({ tab: tabName, status: 'error', error: `report ${statusResp.processingStatus}` });
          documentId = 'ABORT';
          break;
        }
      } catch (err) {
        console.warn(`[sync-event-orders-process] ${tabName} poll error (will retry): ${err.message}`);
      }
    }
    if (documentId === 'ABORT') continue;
    if (!documentId) { results.push({ tab: tabName, status: 'pending', reason: 'not ready within timeout' }); continue; }

    // ── Download & decompress ─────────────────────────────────────────
    let rows;
    try {
      const docResp  = await spRequest('GET', `/reports/2021-06-30/documents/${documentId}`, {}, null, account);
      // FIXED 2026-11-18 — when Amazon is busy it answers with an error instead of a
      // download link, and fetch(undefined) failed with "Failed to parse URL from
      // undefined". "Slow down" (QuotaExceeded) now leaves the report pending for the
      // next run, no failure; any other missing link gives a clear message.
      if (!docResp || !docResp.url) {
        const why = JSON.stringify((docResp && docResp.errors) || docResp || {}).slice(0, 200);
        if (/QuotaExceeded|TooManyRequests|429/i.test(why)) {
          console.log(`[sync-event-orders-process] ${tabName} — Amazon said slow down; will download on the next run`);
          results.push({ tab: tabName, status: 'pending', reason: 'Amazon said slow down — next run' });
          continue;
        }
        throw new Error(`Amazon gave no download link for report ${reportId}: ${why}`);
      }
      const fileResp = await fetch(docResp.url);
      if (!fileResp.ok) throw new Error(`Document download failed: ${fileResp.status}`);
      const buffer = Buffer.from(await fileResp.arrayBuffer());
      const rawTsv = await new Promise(resolve => {
        zlib.gunzip(buffer, (err, result) => resolve(err ? buffer.toString('utf8') : result.toString('utf8')));
      });
      const lines   = rawTsv.split('\n').filter(l => l.trim());
      const tsvHeaders = lines[0].split('\t').map(h => h.trim());
      rows = lines.slice(1).map(line => {
        const vals = line.split('\t');
        return Object.fromEntries(tsvHeaders.map((h, i) => [h, (vals[i] || '').trim()]));
      });
      console.log(`[sync-event-orders-process] ${tabName} — ${rows.length} raw rows`);
      // FIXED 2026-12-18 — same SKU on two lines of one order is added up, not
      // overwritten by the order_id+sku upsert below (see _order-lines.js).
      const m = mergeSameSkuLines(rows); rows = m.rows;
      if (m.merged) console.log(`[sync-event-orders-process] ${tabName} — merged ${m.merged} extra same-SKU order line(s)`);
    } catch (err) {
      console.error(`[sync-event-orders-process] ${tabName} failed to download:`, err.message);
      results.push({ tab: tabName, status: 'error', error: err.message });
      continue;
    }

    // ── Tag each row with its brand (SKU prefix + channel disambiguation), exclude Vine ─────────
    // Match against this account's brands only (ADDED 2026-10-05).
    const activeBrands = accountBrands;
    const outRows = [];
    // Per-brand event windows (ADDED 2026-11-18): a brand listed on its own Events row
    // uses that row's dates; every other brand uses the row with a blank Brands cell.
    let windows = [];
    try { windows = JSON.parse(metaMap[`windows_${tabName}`] || '[]'); } catch { windows = []; }
    const norm = v => String(v || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
    const brandWindow = brand => {
      if (!windows.length) return null; // older meta (single window) — keep everything as before
      const keys = brand ? [brand.id, brand.displayName, brand.tabName, brand.amazonBrandName].map(norm).filter(Boolean) : [];
      const own = windows.find(w => w.brands.length && w.brands.some(b => keys.includes(norm(b))));
      if (own) return own;
      const all = windows.filter(w => !w.brands.length);
      if (!all.length) return null;
      return { start: all.map(w => w.start).sort()[0], end: all.map(w => w.end).sort().pop() };
    };
    let outsideWindow = 0;
    for (const row of rows) {
      const sku   = (row['sku'] || row['seller-sku'] || '').toUpperCase();
      const promo = (row['promotion-ids'] || '').toLowerCase();
      if (promo.includes('vine')) continue;

      const matchedBrand = matchBrandForRow(sku, row['sales-channel'], activeBrands);
      const orderId = row['amazon-order-id'] || row['order-id'] || '';
      if (!orderId) continue;

      // Pacific date of the order (CHANGED 2026-10-06 — was the UTC date, so
      // an order at 9 PM Pacific was labeled the next day).
      const orderDate = row['purchase-date'] ? ptDate(row['purchase-date']) : '';
      const year = orderDate ? parseInt(orderDate.slice(0, 4), 10) : '';

      // Outside this brand's own event dates (e.g. an Évolis order on Nov 21 when only
      // dearcloud / skinside SEOUL / PB & Jay started Nov 19) → not part of the event for it.
      const win = brandWindow(matchedBrand);
      if (win && orderDate && (orderDate < win.start || orderDate > win.end)) { outsideWindow++; continue; }

      outRows.push([
        orderId,
        orderDate,
        row['order-status'] || '',
        round2(parseFloat(row['item-price'] || '0')),
        row['promotion-ids'] || '',
        'FALSE',
        round2(parseFloat(row['item-promotion-discount'] || row['promotion-discount'] || '0')),
        round2(parseFloat(row['item-price'] || '0')),
        parseInt(row['quantity'] || row['quantity-purchased'] || '0', 10),
        parseInt(row['quantity-shipped'] || '0', 10),
        parseInt(row['quantity'] || row['quantity-purchased'] || '0', 10),
        row['sku'] || row['seller-sku'] || '',
        row['asin'] || '',
        matchedBrand ? matchedBrand.id : 'unknown',
        nowEst,
        year,
        row['sales-channel'] || '',
        row['fulfillment-channel'] || '',
      ]);
    }

    // Upsert keyed by order_id+sku, NOT a full replace — this tab now
    // accumulates every year's occurrence of this event as rows, so a run
    // for one year must never wipe out rows from a different year that
    // are already sitting in the same tab. (Previously this was a full
    // replaceRows per run, which is exactly why 2025 and 2026 ended up in
    // separate tabs instead of one — full-replace had no way to coexist
    // with a prior year's data in the same tab.)
    try {
      const token = await ensureTab(sheets.orders, tabName, HEADERS);
      const existingRaw = await readRows(sheets.orders, tabName);
      const key = r => `${Array.isArray(r) ? r[0] : r.order_id}||${Array.isArray(r) ? r[11] : r.sku}`;

      // ADDED 2026-10-06 — a re-run REPLACES this event's year for this
      // account's brands instead of only adding/updating. Needed because the
      // request step used to use a UTC window: rows from the evening BEFORE
      // the event got pulled in, and since this step never removed rows, a
      // corrected (Pacific-time) re-run would have left them in place. Other
      // years and the other account's brands are never touched, and nothing
      // is cleared if this pull came back empty.
      const eventYear     = String(metaMap[`report_start_${tabName}`] || '').slice(0, 4);
      const ownBrandIds   = new Set(accountBrands.map(b => b.id));
      const yearIdx       = HEADERS.indexOf('year');
      const brandIdx      = HEADERS.indexOf('brand');
      const replaceThisYear = outRows.length > 0 && /^\d{4}$/.test(eventYear);
      let replacedCount = 0;

      const merged = new Map();
      (existingRaw || []).forEach(r => {
        const rowArr = Array.isArray(r) ? r : HEADERS.map(h => r[h] ?? '');
        if (replaceThisYear && String(rowArr[yearIdx]) === eventYear && ownBrandIds.has(rowArr[brandIdx])) {
          replacedCount++;
          return; // replaced by this run's fresh pull below
        }
        merged.set(key(rowArr), rowArr);
      });
      outRows.forEach(r => merged.set(key(r), r));

      const finalRows = Array.from(merged.values());
      await replaceRows(sheets.orders, tabName, HEADERS, finalRows, token);
      console.log(`[sync-event-orders-process] ${tabName} — replaced ${replacedCount} existing ${eventYear} rows with ${outRows.length} fresh (${outsideWindow} outside their brand's event dates left out), ${finalRows.length} total rows across all years`);
      results.push({ tab: tabName, status: 'ok', year: eventYear, rowsThisRun: outRows.length, outsideBrandWindow: outsideWindow, replacedExisting: replacedCount, totalRows: finalRows.length });

      metaMap[`processed_${tabName}`] = 'true';
    } catch (err) {
      console.error(`[sync-event-orders-process] ${tabName} failed to write:`, err.message);
      results.push({ tab: tabName, status: 'error', error: err.message });
    }
  }

  // ── Persist processed flags ────────────────────────────────────────────
  try {
    const token = await ensureTab(sheets.orders, META_TAB, META_HEADERS);
    const metaRows = Object.entries(metaMap).map(([k, v]) => [k, v, nowEst]);
    await replaceRows(sheets.orders, META_TAB, META_HEADERS, metaRows, token);
  } catch (err) {
    console.warn('[sync-event-orders-process] failed to update _meta_events:', err.message);
  }

  res.status(200).json({ account, synced: results, timestamp: nowEst });
};

// ── Helpers ───────────────────────────────────────────────────────────────
function toEstIso(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000Z`;
}
const sleep  = ms => new Promise(r => setTimeout(r, ms));
const round2 = n  => Math.round(n * 100) / 100;
