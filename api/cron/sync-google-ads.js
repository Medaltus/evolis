/**
 * api/cron/sync-google-ads.js
 * Runs daily — pulls the last 30 days of Google Ads campaign performance
 * (re-pulled every day so late-credited sales land — CHANGED 2026-12-15) and
 * writes one row per campaign per day to the ads tab on the Shopify sheet.
 * Computes ACOS using Shopify revenue from the orders tab for that date.
 * Deduplicates on date + campaign_name — safe to re-run.
 *
 * Sheet: SHOPIFY_ORDERS_SHEET
 *   - Source: orders tab (reads revenue for ACOS)
 *   - Destination: ads tab (gid=767884356)
 *
 * Headers: date | campaign_name | impressions | clicks | spend |
 *          conversions | revenue | acos | last_updated
 *
 * Schedule: daily at 15 7 * * * (after orders + revenue sync)
 */

const { ensureTab, appendRows, replaceRows, readRows, updateRange } = require('../config/_sheets_client');
const { sendCronFailureAlert }            = require('../_alerts');

const CUSTOMER_ID   = process.env.GOOGLE_ADS_CUSTOMER_ID;   // 7766709758
const DEV_TOKEN     = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
const CLIENT_ID     = process.env.GOOGLE_ADS_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_ADS_CLIENT_SECRET;
const REFRESH_TOKEN = process.env.GOOGLE_ADS_REFRESH_TOKEN;
const SHEET_ID          = process.env.SHOPIFY_ORDERS_SHEET;
const LOGIN_CUSTOMER_ID = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '6274557152';
const API_VERSION   = 'v24';

const ORDERS_TAB   = 'orders';
const ADS_TAB      = 'ads';
const SHOPPING_TAB = 'shopping'; // new — per-product data, separate tab so the
                                  // existing campaign-level ads tab (and every
                                  // dashboard KPI already reading it) is untouched

const ADS_HEADERS = [
  'date', 'campaign_name', 'impressions', 'clicks',
  'spend', 'conversions', 'revenue', 'acos', 'last_updated',
  // ADDED 2026-12-18 per Jaclyn — Google's own totals before counting each
  // sale once (see "counted once" below); appended at the end only.
  'google_conversions_all', 'google_revenue_all',
];

// item_id matches shopify_item_id written by sync-shopify-orders.js
// (shopify_us_<product_id>_<variant_id>, confirmed 2026-07-28 against a real
// product side by side with Google Ads' own Products page). conversions_value
// comes directly from Google Ads itself here, so acos is spend/conversions_value
// — no Shopify revenue join needed for this tab, unlike the campaign-level one.
// sku added at the END, not inserted logically next to item_id — this tab
// already has real rows written under the original 10-column layout from
// today's earlier test runs, and ensureTab() never rewrites an existing
// header row. Same lesson as the orders-sheet and insights-sheet bugs.
const SHOPPING_HEADERS = [
  'date', 'item_id', 'product_title', 'impressions', 'clicks',
  'spend', 'conversions', 'conversions_value', 'acos', 'last_updated', 'sku',
];

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!CUSTOMER_ID || !DEV_TOKEN || !CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN) {
    await sendCronFailureAlert('sync-google-ads', 'Google Ads env vars not set');
    return res.status(500).json({ error: 'Google Ads env vars not set' });
  }
  if (!SHEET_ID) {
    await sendCronFailureAlert('sync-google-ads', 'SHOPIFY_ORDERS_SHEET not set');
    return res.status(500).json({ error: 'SHOPIFY_ORDERS_SHEET not set' });
  }

  const mode = req.query.mode || 'yesterday';
  const { startDate, endDate } = getDateRange(mode, req);
  const nowEst = toEstIso(new Date());

  console.log(`[sync-google-ads] mode=${mode} start=${startDate} end=${endDate}`);

  // ── 1. Get Google OAuth access token ─────────────────────────────────────
  let accessToken;
  try {
    accessToken = await getAccessToken();
    console.log('[sync-google-ads] access token obtained');
  } catch (err) {
    console.error('[sync-google-ads] token failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'Google OAuth token exchange' });
    return res.status(500).json({ error: 'Token request failed', detail: err.message });
  }

  // ── 2. Query Google Ads — daily campaign performance ──────────────────────
  const gaqlDate = startDate === endDate
    ? `segments.date = '${startDate}'`
    : `segments.date >= '${startDate}' AND segments.date <= '${endDate}'`;

  const query = `
    SELECT
      segments.date,
      campaign.name,
      campaign.status,
      metrics.impressions,
      metrics.clicks,
      metrics.cost_micros,
      metrics.conversions,
      metrics.conversions_value
    FROM campaign
    WHERE ${gaqlDate}
      AND metrics.impressions > 0
    ORDER BY segments.date DESC, metrics.cost_micros DESC
  `;

  let adsRows = [];
  try {
    const resp = await googleAdsSearch(accessToken, query);
    adsRows = resp.results || [];
    console.log(`[sync-google-ads] ${adsRows.length} campaign-day rows from API`);
  } catch (err) {
    console.error('[sync-google-ads] API query failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'Google Ads API query' });
    return res.status(500).json({ error: 'Google Ads query failed', detail: err.message });
  }

  if (adsRows.length === 0) {
    return res.status(200).json({ message: 'No ad data in range', mode, startDate, endDate });
  }

  // FIXED 2026-10-02 per Jaclyn — real evidence: évolis's own dashboard
  // was showing ~$1.9K Google Ads revenue for September, while her
  // partner's (Google Ads' own) dashboard showed ~$1K — a ~1.9x
  // inflation. Root cause: `revenue` here used to be built entirely
  // from the Shopify orders tab's TOTAL site revenue for a given date
  // (revenueByDate[date], summed across every order that day regardless
  // of channel) — and that same single day-total was then copied onto
  // EVERY campaign row for that day. A day with 2 campaigns running
  // counted that day's real revenue twice when the column was summed
  // for a month; 3 campaigns, three times — not a flat error, one that
  // scales with however many campaigns happen to run each day, which
  // matches a ~1.9x gap implying ~2 campaigns/day on average in
  // September. The GAQL query below never even requested
  // metrics.conversions_value (Google Ads' own real per-campaign
  // revenue figure) — only metrics.conversions (a count, not a dollar
  // amount) — so there was no genuinely per-campaign revenue source to
  // use in the first place. Switched to metrics.conversions_value
  // (added to the query above), matching the pattern the sibling
  // shopping_performance_view query below already uses correctly. This
  // also means the Shopify-orders revenue lookup this section used to
  // do is no longer needed for the campaign-level tab — Google Ads
  // reports its own per-campaign revenue directly now, which is also
  // what should make this match her partner's (Google Ads') own
  // dashboard going forward, since that's presumably reading the same
  // Google-side attribution rather than Shopify's own order data.
  //
  // Tradeoff worth knowing: this switches the source of truth for this
  // tab from Shopify's own ground-truth order data to Google Ads' own
  // attribution model, which can differ from real orders (view-through
  // conversions, attribution window effects, etc.) — the previous
  // design's instinct to prefer Shopify's real numbers wasn't wrong in
  // principle, it just had a duplication bug in how it was applied
  // per-campaign. If matching Google Ads' own reported number is the
  // goal (which comparing directly against her partner's dashboard
  // suggests), this is the correct fix; if real-order-based ACOS matters
  // more than matching Google's own UI, the alternative is allocating
  // each day's real Shopify total proportionally across that day's
  // campaigns instead of copying it wholesale — a materially different,
  // more involved fix, not implemented here without confirming which is
  // wanted.

  // ── 2b. Count each sale once — ADDED 2026-12-18 per Jaclyn ─────────────
  // évolis had TWO purchase tags (Google Shopping App Purchase + GA4 purchase)
  // both counting as conversions, so every website sale was counted twice
  // (one $59.50 order showed as 2 conversions worth $119). Per campaign per
  // day, conversions/revenue now come from the single purchase action with
  // the highest value; non-purchase actions (e.g. lead forms) are not sales.
  // Google's raw totals stay in google_conversions_all / google_revenue_all.
  // With one purchase tag (Skinuva) the numbers are unchanged. If this
  // breakdown can't be read, the raw totals are used as before.
  const onceByKey = new Map();
  let onceOk = false;
  try {
    let pageToken;
    do {
      const body = { query: `
        SELECT segments.date, campaign.name, segments.conversion_action_name,
               segments.conversion_action_category, metrics.conversions, metrics.conversions_value
        FROM campaign
        WHERE ${gaqlDate} AND metrics.conversions > 0` };
      if (pageToken) body.pageToken = pageToken;
      const resp = await fetch(`https://googleads.googleapis.com/${API_VERSION}/customers/${CUSTOMER_ID}/googleAds:search`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${accessToken}`, 'developer-token': DEV_TOKEN, 'login-customer-id': LOGIN_CUSTOMER_ID, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!resp.ok) throw new Error(`Google Ads API error ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
      const j = await resp.json();
      for (const r of (j.results || [])) {
        if (String(r.segments?.conversionActionCategory || '') !== 'PURCHASE') continue;
        const key = `${r.segments?.date}||${r.campaign?.name}`;
        const v = Number(r.metrics?.conversionsValue || 0), c = Number(r.metrics?.conversions || 0);
        const cur = onceByKey.get(key);
        if (!cur || v > cur.v || (v === cur.v && c > cur.c)) onceByKey.set(key, { v, c });
      }
      pageToken = j.nextPageToken;
    } while (pageToken);
    onceOk = true;
  } catch (err) {
    console.warn('[sync-google-ads] purchase-action breakdown failed — using raw totals:', err.message);
  }

  // ── 3. Build sheet rows ───────────────────────────────────────────────────
  // (renumbered — this no longer depends on the Shopify orders read,
  // which moved below since it's only needed for the shopping-sync step now)
  const newLineItems = adsRows.map(r => {
    const date         = r.segments?.date || '';
    const campaignName = r.campaign?.name || '';
    const impressions  = parseInt(r.metrics?.impressions || '0', 10);
    const clicks       = parseInt(r.metrics?.clicks || '0', 10);
    const spend        = round2(parseInt(r.metrics?.costMicros || '0', 10) / 1_000_000);
    const convAll      = round2(r.metrics?.conversions || 0);
    const revAll       = round2(r.metrics?.conversionsValue || 0);
    const once         = onceByKey.get(`${date}||${campaignName}`) || { v: 0, c: 0 };
    const conversions  = onceOk ? round2(once.c) : convAll;  // counted once (2026-12-18)
    const revenue      = onceOk ? round2(once.v) : revAll;
    const acos         = revenue > 0 ? round2(spend / revenue) : '';

    return {
      date,
      campaign_name: campaignName,
      impressions,
      clicks,
      spend,
      conversions,
      revenue,
      acos,
      last_updated: nowEst,
      google_conversions_all: convAll,
      google_revenue_all: revAll,
    };
  }).filter(r => r.date && r.campaign_name);

  // ── 4. Read Shopify orders — still needed below, for the shopping-
  // performance (per-product) sync's own sku resolution, even though the
  // campaign-level revenue/ACOS above no longer depends on it.
  let orderRows = [];
  try {
    orderRows = await readRows(SHEET_ID, ORDERS_TAB);
    console.log(`[sync-google-ads] loaded ${orderRows.length} order rows for shopping-sync sku resolution`);
  } catch (e) {
    console.warn('[sync-google-ads] could not read orders tab — shopping-performance sku resolution will be blank');
  }

  // ── 5. Upsert and write ───────────────────────────────────────────────────
  // CHANGED 2026-10-02 per Jaclyn — was skip-if-exists (append only new
  // date+campaign keys). That meant the revenue fix above could NEVER
  // correct rows already written with the old inflated value — re-running
  // September would just log "skipped N duplicates" and leave the bad
  // numbers in place. Now an upsert, same pattern the shopping tab below
  // already uses: rows in this run's date range overwrite their existing
  // date+campaign row; everything outside the range is kept untouched.
  // Also means Google Ads' own after-the-fact conversion corrections
  // (conversions keep attributing for days after a click) get picked up
  // on any re-run instead of being frozen at first-write.
  const token        = await ensureTab(SHEET_ID, ADS_TAB, ADS_HEADERS);
  await updateRange(SHEET_ID, `${ADS_TAB}!A1`, [ADS_HEADERS], token); // ensureTab never rewrites an existing header (2026-12-18 columns)
  const existingRows = await readRows(SHEET_ID, ADS_TAB);
  const byKey = new Map();
  // FIXED 2026-12-18 per Jaclyn — every day in this run's range is replaced
  // in full. Rows used to be matched on date + campaign NAME, so a renamed
  // campaign kept its old-name rows AND got new ones on re-pull (Skinuva's
  // "Smart Shopping ALL COUNTRIES" → "Smart Shopping" doubled Jun–Sep spend).
  const _d = v => { const s = String(v || '').trim(); const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : s.slice(0, 10); };
  let replacedRows = 0;
  existingRows.forEach(r => {
    if (_d(r.date) >= startDate && _d(r.date) <= endDate) { replacedRows++; return; }
    const key = `${r.date}||${r.campaign_name}`;
    if (key !== '||') byKey.set(key, r);
  });

  let newCount = 0, updatedCount = 0;
  newLineItems.forEach(item => {
    const key = `${item.date}||${item.campaign_name}`;
    if (byKey.has(key)) updatedCount++; else newCount++;
    byKey.set(key, item);
  });

  // campaign_name protected with a leading apostrophe (Sheets' force-text
  // convention under USER_ENTERED); numeric columns write as real numbers.
  const outputRows = Array.from(byKey.values()).map(r => ADS_HEADERS.map(h => {
    const v = r[h] ?? '';
    return (h === 'campaign_name' && v !== '') ? `'${v}` : v;
  }));
  await replaceRows(SHEET_ID, ADS_TAB, ADS_HEADERS, outputRows, token, 'USER_ENTERED');
  console.log(`[sync-google-ads] ads: ${newCount} new, ${updatedCount} refreshed, ${outputRows.length} total`);

  // ── 6. Shopping performance (per-product) — new, best-effort ─────────────
  // Deliberately isolated in its own try/catch: campaign-level ads sync above
  // already succeeded and every dashboard KPI depends on it — a bug in this
  // new per-product query should never take that down with it.
  let shoppingResult = { new: 0, updated: 0, totalRows: 0, error: null };
  try {
    // ADDED 2026-08-18 — orderRows was already fetched above for the
    // campaign-level ACOS lookup; pass it through instead of re-reading
    // the same tab a second time inside syncShoppingPerformance.
    shoppingResult = await syncShoppingPerformance(accessToken, startDate, endDate, nowEst, orderRows);
  } catch (err) {
    console.error('[sync-google-ads] shopping performance sync failed:', err.message);
    await sendCronFailureAlert('sync-google-ads', err.message, { Stage: 'Shopping performance view (non-fatal)' });
    shoppingResult = { new: 0, updated: 0, totalRows: 0, error: err.message };
  }

  return res.status(200).json({
    ads:       { new: newCount, updated: updatedCount, totalRows: outputRows.length },
    shopping:  shoppingResult,
    mode,
    startDate,
    endDate,
    timestamp: nowEst,
  });
};

// ── Shopping performance (per-product) sync ───────────────────────────────────
// item_id here matches shopify_item_id from sync-shopify-orders.js exactly —
// join on that string, no transformation needed on either side.
async function syncShoppingPerformance(accessToken, startDate, endDate, nowEst, orderRows) {
  const gaqlDate = startDate === endDate
    ? `segments.date = '${startDate}'`
    : `segments.date >= '${startDate}' AND segments.date <= '${endDate}'`;

  const query = `
    SELECT
      segments.date,
      segments.product_item_id,
      segments.product_title,
      metrics.impressions,
      metrics.clicks,
      metrics.cost_micros,
      metrics.conversions,
      metrics.conversions_value
    FROM shopping_performance_view
    WHERE ${gaqlDate}
      AND metrics.impressions > 0
    ORDER BY segments.date DESC, metrics.cost_micros DESC
  `;

  const resp = await googleAdsSearch(accessToken, query);
  const rows = resp.results || [];
  console.log(`[sync-google-ads] ${rows.length} shopping product-day rows from API`);
  if (rows.length === 0) return { new: 0, updated: 0, totalRows: 0, error: null };

  // Resolve item_id -> sku here, once, at sync time — not something the
  // dashboard should be doing itself on every page load by cross-referencing
  // two sheets client-side. shopify_item_id lives on the orders tab (added
  // 2026-07-28); any item_id with at least one order carrying that field
  // resolves to a real SKU. Anything with zero orders so far (advertised,
  // never purchased) stays blank — genuinely unresolvable yet, not a bug.
  // orderRows passed in from the caller — already fetched once for the
  // campaign-level ACOS lookup, no need to read the same tab again.
  const skuByItemId = new Map();
  (orderRows || []).forEach(r => {
    const itemId = r.shopify_item_id;
    if (itemId && r.sku && !skuByItemId.has(itemId)) skuByItemId.set(itemId, r.sku);
  });
  console.log(`[sync-google-ads] shopping: resolved ${skuByItemId.size} distinct item_id -> sku pairs from orders`);

  const newLineItems = rows.map(r => {
    const spend            = round2(parseInt(r.metrics?.costMicros || '0', 10) / 1_000_000);
    const conversionsValue = round2(r.metrics?.conversionsValue || 0);
    const itemId           = r.segments?.productItemId || '';
    return {
      date:              r.segments?.date || '',
      item_id:           itemId,
      product_title:     r.segments?.productTitle || '',
      impressions:       parseInt(r.metrics?.impressions || '0', 10),
      clicks:            parseInt(r.metrics?.clicks || '0', 10),
      spend,
      conversions:       round2(r.metrics?.conversions || 0),
      conversions_value: conversionsValue,
      acos:              conversionsValue > 0 ? round2(spend / conversionsValue) : '',
      last_updated:      nowEst,
      sku:               skuByItemId.get(itemId) || '',
    };
  }).filter(r => r.date && r.item_id);

  // Upsert, not skip-duplicate — same reasoning as the orders-sheet fix:
  // a row written before an order existed for that item_id would have a
  // permanently blank sku otherwise, even after a real order comes in and
  // resolves it. Overwriting on every run means sku (and any metric
  // corrections Google Ads makes after the fact) stay current.
  const token         = await ensureTab(SHEET_ID, SHOPPING_TAB, SHOPPING_HEADERS);
  const existingRows  = await readRows(SHEET_ID, SHOPPING_TAB);
  const existingByKey = new Map();
  existingRows.forEach(r => {
    const key = `${r.date}||${r.item_id}`;
    if (key !== '||') existingByKey.set(key, r);
  });

  let updatedCount = 0, newCount = 0;
  newLineItems.forEach(item => {
    const key = `${item.date}||${item.item_id}`;
    if (existingByKey.has(key)) updatedCount++; else newCount++;
    existingByKey.set(key, item);
  });

  // FIXED 2026-08-18 — same fix as the ads tab write above. sku
  // protected defensively; item_id is inherently safe as text (its
  // "shopify_us_" prefix guarantees it can never be misread as a
  // number), but protected too for consistency.
  const TEXT_PROTECTED_COLS = new Set(['item_id', 'sku']);
  const outputRows = Array.from(existingByKey.values()).map(r => SHOPPING_HEADERS.map(h => {
    const v = r[h] ?? '';
    return (TEXT_PROTECTED_COLS.has(h) && v !== '') ? `'${v}` : v;
  }));
  await replaceRows(SHEET_ID, SHOPPING_TAB, SHOPPING_HEADERS, outputRows, token, 'USER_ENTERED');
  console.log(`[sync-google-ads] shopping: ${newCount} new, ${updatedCount} refreshed, ${outputRows.length} total`);

  return { new: newCount, updated: updatedCount, totalRows: outputRows.length, error: null };
}

// ── Google OAuth token exchange ───────────────────────────────────────────────

async function getAccessToken() {
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    new URLSearchParams({
      client_id:     CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: REFRESH_TOKEN,
      grant_type:    'refresh_token',
    }),
  });
  if (!resp.ok) throw new Error(`Token request failed: ${resp.status}`);
  const { access_token, error } = await resp.json();
  if (error) throw new Error(`Token error: ${error}`);
  if (!access_token) throw new Error('No access_token in response');
  return access_token;
}

// ── Google Ads API search ─────────────────────────────────────────────────────

async function googleAdsSearch(accessToken, query) {
  const resp = await fetch(
    `https://googleads.googleapis.com/${API_VERSION}/customers/${CUSTOMER_ID}/googleAds:search`,
    {
      method:  'POST',
      headers: {
        'Authorization':      `Bearer ${accessToken}`,
        'developer-token':    DEV_TOKEN,
        'login-customer-id':  LOGIN_CUSTOMER_ID,
        'Content-Type':       'application/json',
      },
      body: JSON.stringify({ query }),
    }
  );
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Google Ads API error ${resp.status}: ${text.slice(0, 300)}`);
  }
  return resp.json();
}

// ── Date range ────────────────────────────────────────────────────────────────

// FIXED 2026-08-18 — was computing "yesterday"/"day" via the server's
// local time (UTC in Vercel), same class of issue found and fixed in
// _ss.js's shared date helpers. Confirmed the regular 7:15 UTC schedule
// was NOT actually affected (that time falls safely after Eastern's own
// midnight rollover at 4:00 UTC) — but a MANUAL run in the evening ET
// would compute the wrong "yesterday" relative to what someone in
// Eastern time actually means. Anchored to Eastern for consistency and
// to remove that edge case, same pattern as _ss.js.
function easternDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { year: parseInt(p.year, 10), month: parseInt(p.month, 10), day: parseInt(p.day, 10) };
}

function easternAnchor(date = new Date()) {
  const { year, month, day } = easternDateParts(date);
  return new Date(Date.UTC(year, month - 1, day));
}

function getDateRange(mode, req) {
  const pad = n => String(n).padStart(2, '0');

  // CHANGED 2026-12-15 per Jaclyn — the daily run now re-pulls the LAST 30 DAYS
  // (ending yesterday), not just yesterday. Google Ads credits a sale to the
  // day of the CLICK, often days later, so a day saved once stayed at $0
  // forever (December showed $0 while Google had $119 on Dec 13). Rows are
  // upserted on date + campaign, so re-pulling is safe. 30 days = Google's
  // default conversion window.
  if (mode === 'yesterday') {
    const d = easternAnchor();
    d.setUTCDate(d.getUTCDate() - 1);
    const fmt = x => `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
    const end = fmt(d);
    d.setUTCDate(d.getUTCDate() - 29);
    return { startDate: fmt(d), endDate: end };
  }

  if (mode === 'week') {
    const start = req?.query?.start;
    const end   = req?.query?.end;
    if (!start || !end) throw new Error('mode=week requires ?start=YYYY-MM-DD&end=YYYY-MM-DD');
    return { startDate: start, endDate: end };
  }

  if (mode === 'day') {
    const { year, month, day } = easternDateParts();
    return { startDate: `${year}-${pad(month)}-${pad(day)}`, endDate: `${year}-${pad(month)}-${pad(day)}` };
  }

  throw new Error(`Unknown mode: ${mode}`);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function normalizeDate(val) {
  if (!val) return '';
  if (/^\d{4}-\d{2}/.test(val)) return val.substring(0, 10);
  return val;
}

function toEstIso(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000Z`;
}

const round2 = n => Math.round(n * 100) / 100;
