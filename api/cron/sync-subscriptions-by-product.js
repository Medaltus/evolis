/**
 * api/cron/sync-subscriptions-by-product.js
 * ADDED 2026-12-10 (per Jaclyn) — Subscribe & Save metrics PER PRODUCT, per month.
 *
 * sync-subscriptions.js uses getSellingPartnerMetrics, which only returns
 * totals. This uses the same Replenishment API's listOfferMetrics operation
 * (POST /replenishment/2022-11-07/offers/metrics/search), which returns one
 * row per ASIN for one aggregation period. Amazon only accepts an interval of
 * ONE month per call, so it's one (paginated) call per month, per seller
 * account + marketplace.
 *
 * Per product, per month:
 *   active_subscriptions   — active S&S subscriptions for the product
 *   sns_units_shipped      — units delivered through S&S (SHIPPED_SUBSCRIPTION_UNITS)
 *   sns_revenue            — S&S revenue (TOTAL_SUBSCRIPTIONS_REVENUE)
 *   not_delivered_oos_pct  — % of S&S deliveries missed because it was out of stock
 *   lost_revenue_oos       — S&S revenue lost to out of stock
 *   revenue_penetration_pct — share of the product's revenue that came from S&S
 *   coupons_revenue_penetration_pct
 * NOTE: Amazon gives no subscription ORDER count — sns_units_shipped (units
 * delivered through Subscribe & Save) is the closest measure.
 *
 * Sheet: the subscriptions sheet (sheets.subscriptions), one tab per brand:
 *   "<brand tab> by product" — year, month, asin, sku, product, then the
 *   metrics above, currency, last_updated.
 * History accumulates: each run refreshes only the months it fetched
 * (default: last full month + this month so far); older rows are kept.
 * ASIN → brand / SKU / product name from the master SKU list (Amazon rows).
 * Accounts: NewDerm (Amazon.com, and Amazon.ca for skinuva-ca) and High On Love.
 *
 * Manual:
 *   GET /api/cron/sync-subscriptions-by-product              nightly run (last full month + month to date)
 *   GET /api/cron/sync-subscriptions-by-product?months=13    backfill the last 13 months
 *   GET /api/cron/sync-subscriptions-by-product?test=true    last full month, NewDerm US: raw answer, writes nothing
 *   &brand=skinuva                                            only that brand
 */

const { spRequest } = require('../_spauth');
const { ensureTab, readRows, replaceRows } = require('../config/_sheets_client');
const brands = require('../config/brands');
const sheets = require('../config/sheets');
const { sendCronFailureAlert } = require('../_alerts');
const { accountForBrand } = require('../_account');

const HEADERS = ['year', 'month', 'asin', 'sku', 'product', 'active_subscriptions', 'sns_units_shipped', 'sns_revenue',
  'not_delivered_oos_pct', 'lost_revenue_oos', 'revenue_penetration_pct', 'coupons_revenue_penetration_pct', 'currency', 'last_updated'];
const PATH = '/replenishment/2022-11-07/offers/metrics/search';
const PAGE_LIMIT = 500;
const RATE_LIMIT_DELAY_MS = 1100; // 1 request / second, burst 1
const MASTER_ID = '1NNRTRQxQl2r4XivAvH700CC39p49GD2xfZlyRNqahGA', MASTER_GID = '164358627';
const US = () => process.env.SP_MARKETPLACE_ID;
const CA = () => process.env.SP_MARKETPLACE_ID_CA || 'A2EUQ1WTGCTBG2';

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  const now = toEstIso(new Date());

  try {
    // ── Test mode: last full month, NewDerm US, raw first offers ───────────
    if (req.query.test === 'true') {
      const [m] = monthWindows(2);
      const r = await spRequest('POST', PATH, {}, requestBody(US(), m, 0), 'newderm');
      return res.status(200).json({ test: true, month: m.label, totalResults: r?.pagination?.totalResults ?? null,
        firstOffers: (r?.offers || []).slice(0, 5), errors: r?.errors || null });
    }

    const months = monthWindows(Math.min(Math.max(parseInt(req.query.months, 10) || 2, 1), 13));
    const onlyBrand = String(req.query.brand || '').trim() || null;
    const master = await loadMaster();
    const active = brands.filter(b => b.active && (!onlyBrand || b.id === onlyBrand));
    if (!active.length) return res.status(400).json({ error: `No active brand "${onlyBrand}"` });

    // Group brands by seller account + marketplace (one set of calls per group).
    const scopes = [];
    for (const b of active) {
      const account = accountForBrand(b);
      const mkt = b.marketplaceId || (/-ca$/.test(b.id) ? CA() : US());
      let s = scopes.find(x => x.account === account && x.mkt === mkt);
      if (!s) scopes.push(s = { account, mkt, brands: [] });
      s.brands.push(b);
    }

    const rowsByBrand = new Map();
    const calls = [];
    for (const s of scopes) {
      // ASIN → brand within this account + marketplace.
      const asinToBrand = new Map();
      for (const [asin, info] of master) {
        const b = s.brands.find(x => info.brandId === x.id || brandNameFits(info.brandName, x));
        if (b) asinToBrand.set(asin, { brand: b, info });
      }
      for (const m of months) {
        let offset = 0, total = Infinity, fetched = 0;
        while (offset < total) {
          await sleep(RATE_LIMIT_DELAY_MS);
          const r = await callWithRetry(() => spRequest('POST', PATH, {}, requestBody(s.mkt, m, offset), s.account));
          if (r?.errors) throw new Error(`${s.account} ${m.label}: ${JSON.stringify(r.errors).slice(0, 200)}`);
          const offers = r?.offers || [];
          total = r?.pagination?.totalResults ?? offers.length;
          fetched += offers.length; offset += PAGE_LIMIT;
          for (const o of offers) {
            const hit = asinToBrand.get(String(o.asin || '').toUpperCase());
            if (!hit) continue;
            if (!rowsByBrand.has(hit.brand.id)) rowsByBrand.set(hit.brand.id, []);
            const sku = s.mkt === CA() && hit.info.caSku ? hit.info.caSku : hit.info.sku; // Amazon.ca rows show the -CA SKU
            rowsByBrand.get(hit.brand.id).push([m.year, m.month, o.asin, sku, hit.info.name,
              num(o.activeSubscriptions), num(o.shippedSubscriptionUnits), num(o.totalSubscriptionsRevenue),
              num(o.notDeliveredDueToOOS), num(o.lostRevenueDueToOOS), num(o.revenuePenetration), num(o.couponsRevenuePenetration),
              o.currencyCode || '', now]);
          }
          if (!offers.length) break;
        }
        calls.push({ account: s.account, marketplace: s.mkt === CA() ? 'CA' : 'US', month: m.label, productsFromAmazon: fetched });
      }
    }

    // Write: keep every existing row except the months this run fetched.
    const fetchedMonths = new Set(months.map(m => `${m.year}-${m.month}`));
    const written = [];
    for (const b of active) {
      const fresh = rowsByBrand.get(b.id) || [];
      const tab = `${b.tabName} by product`;
      const existing = (await readRows(sheets.subscriptions, tab).catch(() => [])) || [];
      if (!fresh.length && !existing.length) { written.push({ brand: b.id, status: 'no Subscribe & Save data' }); continue; }
      const token = await ensureTab(sheets.subscriptions, tab, HEADERS);
      const keep = existing.map(r => HEADERS.map(h => r[h] ?? ''))
        .filter(r => !fetchedMonths.has(`${parseInt(r[0], 10)}-${parseInt(r[1], 10)}`));
      const all = [...keep, ...fresh].sort((a, c) => (+a[0] - +c[0]) || (+a[1] - +c[1]) || ((+c[5] || 0) - (+a[5] || 0)));
      await replaceRows(sheets.subscriptions, tab, HEADERS, all, token);
      written.push({ brand: b.id, tab, productsThisRun: fresh.length, totalRows: all.length });
      await sleep(400);
    }
    return res.status(200).json({ months: months.map(m => m.label), calls, written, timestamp: now });
  } catch (err) {
    console.error('[sync-subscriptions-by-product]', err.message);
    await sendCronFailureAlert('sync-subscriptions-by-product', err.message);
    return res.status(500).json({ error: err.message });
  }
};

// listOfferMetrics only accepts an interval of ONE aggregation unit (one month).
function requestBody(marketplaceId, m, offset) {
  return {
    pagination: { limit: PAGE_LIMIT, offset },
    sort: { order: 'DESC', key: 'SHIPPED_SUBSCRIPTION_UNITS' },
    filters: {
      aggregationFrequency: 'MONTH',
      timeInterval: { startDate: m.start, endDate: m.end },
      timePeriodType: 'PERFORMANCE',
      marketplaceId,
      programTypes: ['SUBSCRIBE_AND_SAVE'],
    },
  };
}
// The last `count` months, oldest first, ending with the current month to date.
function monthWindows(count) {
  const now = new Date(), out = [];
  for (let i = count - 1; i >= 0; i--) {
    const s = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const e = i === 0 ? new Date(Date.now() - 10 * 60 * 1000) : new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 1, 1) - 1000);
    out.push({ year: s.getUTCFullYear(), month: s.getUTCMonth() + 1, label: s.toISOString().slice(0, 7),
      start: s.toISOString().slice(0, 19) + 'Z', end: e.toISOString().slice(0, 19) + 'Z' });
  }
  return out;
}
// Amazon's "QuotaExceeded" comes back as a normal answer, not an error — retry it.
async function callWithRetry(fn) {
  for (let attempt = 1; ; attempt++) {
    let r, thrown = null;
    try { r = await fn(); } catch (e) { thrown = e; }
    const code = thrown?.message || r?.errors?.[0]?.code || '';
    if (!/quota|429|throttl/i.test(code) || attempt >= 4) { if (thrown) throw thrown; return r; }
    await sleep(2000 * attempt);
  }
}

// Master SKU list (Amazon rows): ASIN → { sku, name, brandName, brandId }. Quote-aware CSV.
async function loadMaster() {
  const r = await fetch(`https://docs.google.com/spreadsheets/d/${MASTER_ID}/export?format=csv&gid=${MASTER_GID}`);
  if (!r.ok) throw new Error(`master SKU list → ${r.status}`);
  const text = await r.text(); const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; } else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; } else if (c !== '\r') cur += c; }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  const head = (rows[0] || []).map(h => h.trim().toLowerCase());
  const col = (n, f) => { const i = head.indexOf(n); return i >= 0 ? i : f; };
  const iA = col('asin', 0), iS = col('sku', 1), iN = col('product short name', 2), iB = col('brand', 3), iC = col('channel', 6), iSt = col('status', 7);
  const map = new Map();
  for (const x of rows.slice(1)) {
    const asin = String(x[iA] || '').trim().toUpperCase();
    if (!/^B0[A-Z0-9]{8}$/.test(asin) || !/amazon/i.test(String(x[iC] || ''))) continue;
    const sku = String(x[iS] || '').trim(), status = String(x[iSt] || '').trim();
    const prev = map.get(asin);
    // When an ASIN has several rows, prefer a LIVE one, and the FBA SKU over its -SF twin.
    const better = !prev || (/live/i.test(status) && !/live/i.test(prev.status)) || (/-SF$/i.test(prev.sku) && !/-SF$/i.test(sku));
    const caSku = /-CA(-|\.|$)/i.test(sku) ? sku : (prev && prev.caSku) || '';
    if (better) map.set(asin, { sku, name: String(x[iN] || '').trim(), brandName: String(x[iB] || '').trim(), status, brandId: brandIdFor(String(x[iB] || ''), sku), caSku });
    else if (caSku && !prev.caSku) prev.caSku = caSku; // keep the Canadian SKU for Amazon.ca rows
  }
  return map;
}
const norm = v => String(v || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
const keysOf = b => [b.id, b.displayName, b.tabName, b.amazonBrandName].map(norm).filter(Boolean);
// "Skinuva" fits both skinuva and skinuva-ca — each scope only holds one of them.
function brandNameFits(name, b) { const n = norm(name); return !!n && keysOf(b).some(k => k === n || k.startsWith(n)); }
function brandIdFor(brandName, sku) {
  const n = norm(brandName);
  const hits = brands.filter(b => b.active && keysOf(b).includes(n));
  if (hits.length <= 1) return hits[0] ? hits[0].id : null;
  const isCa = /-CA(-|\.|$)/i.test(sku);
  return (hits.find(b => /-ca$/.test(b.id) === isCa) || hits[0]).id;
}

const num = v => (v == null || v === '' ? '' : Number(v));
const sleep = ms => new Promise(r => setTimeout(r, ms));
function toEstIso(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(date).map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}.000Z`;
}
