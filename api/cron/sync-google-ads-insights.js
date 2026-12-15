/**
 * api/cron/sync-google-ads-insights.js
 * ADDED 2026-12-15 per Jaclyn — answers the Google Ads strategy questions
 * (branded vs non-branded demand in PMax, which channels / search categories
 * drive returns, bid strategy + conversion tracking accuracy, returning
 * customers & subscriptions in attributed results, product test candidates).
 *
 * Writes ONE tab, google_insights, on the évolis Shopify sheet
 * (SHOPIFY_ORDERS_SHEET — the same sheet sync-google-ads.js writes to).
 * The whole tab is rewritten each run (it's a snapshot). Every row has a
 * `report` column saying which question it belongs to:
 *
 *   search_categories   PMax search term categories by month, flagged
 *                       branded / non-branded (label contains évolis/evolis)
 *   channels            results by channel (Search, Shopping, YouTube,
 *                       Display…) by month, where Google reports it
 *   asset_groups        results by PMax asset group by month
 *   new_vs_returning    Google's own new vs returning customer split, if the
 *                       account has customer data set up
 *   campaign_settings   each campaign's type, status, bid strategy, target ROAS
 *   conversion_actions  every conversion action's settings: category, primary
 *                       or not, counted in "Conversions" or not, counting type
 *   conversions_by_action  conversions and value by conversion action by
 *                       month — counted (conversions) vs everything (detail)
 *   google_vs_shopify   by month: what Google credits itself vs Shopify orders
 *                       that actually came from a Google ad, split new /
 *                       returning / subscription (needs the 2026-12-15
 *                       columns on the orders tab)
 *   product_scorecard   last 90 days by product: Google spend, clicks, sales,
 *                       ROAS + Shopify units, returning-customer and
 *                       subscription share — candidates for a focused test
 *
 * Columns: report | period | campaign | dimension | label | impressions |
 *          clicks | cost | conversions | conversion_value | roas |
 *          share_of_value | detail | last_updated
 *   period = YYYY-MM for monthly rows, "current" for settings, "last 90 days"
 *   share_of_value = that row's share of the report's conversion value for the
 *   same period (and campaign, where split by campaign)
 *
 * A report Google won't return for this account (e.g. new vs returning
 * without customer data) gets one row with label "not available" and the
 * reason in detail — the rest of the tab still writes.
 *
 * Params: ?months=13 (default 13, including the current month)
 * Schedule: daily 45 7 * * * (after sync-shopify-orders 7:00 and sync-google-ads 7:15 UTC)
 */

const { ensureTab, replaceRows, readRows } = require('../config/_sheets_client');
const { sendCronFailureAlert } = require('../_alerts');

const CUSTOMER_ID       = process.env.GOOGLE_ADS_CUSTOMER_ID;
const DEV_TOKEN         = process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
const CLIENT_ID         = process.env.GOOGLE_ADS_CLIENT_ID;
const CLIENT_SECRET     = process.env.GOOGLE_ADS_CLIENT_SECRET;
const REFRESH_TOKEN     = process.env.GOOGLE_ADS_REFRESH_TOKEN;
const SHEET_ID          = process.env.SHOPIFY_ORDERS_SHEET;
const LOGIN_CUSTOMER_ID = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID || '6274557152';
const API_VERSION       = 'v24';

const TAB = 'google_insights';
const HEADERS = ['report', 'period', 'campaign', 'dimension', 'label', 'impressions', 'clicks', 'cost',
  'conversions', 'conversion_value', 'roas', 'share_of_value', 'detail', 'last_updated'];
const BRAND_RE = /(é|e)volis|evolys|evolis/i;

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!CUSTOMER_ID || !DEV_TOKEN || !CLIENT_ID || !CLIENT_SECRET || !REFRESH_TOKEN || !SHEET_ID) {
    await sendCronFailureAlert('sync-google-ads-insights', 'Google Ads / SHOPIFY_ORDERS_SHEET env vars not set');
    return res.status(500).json({ error: 'env vars not set' });
  }

  const monthsBack = Math.min(Math.max(parseInt(req.query.months, 10) || 13, 1), 36);
  const months = lastMonths(monthsBack);               // [{ ym, start, end }] oldest → newest
  const range = { start: months[0].start, end: months[months.length - 1].end };
  const now = new Date().toISOString();
  const rows = [];
  const notes = {};

  let token;
  try { token = await getAccessToken(); }
  catch (err) {
    await sendCronFailureAlert('sync-google-ads-insights', err.message, { Stage: 'Google OAuth token' });
    return res.status(500).json({ error: err.message });
  }
  const gaql = q => googleAdsSearch(token, q);
  const dateWhere = `segments.date BETWEEN '${range.start}' AND '${range.end}'`;
  const push = r => rows.push({ ...r, last_updated: now });
  const unavailable = (report, err) => {
    notes[report] = err.message.slice(0, 200);
    push({ report, period: '', campaign: '', dimension: '', label: 'not available', detail: notes[report] });
  };

  // ── campaigns (also needed for PMax ids) ────────────────────────────────
  let campaigns = [];
  try {
    campaigns = await gaql(`
      SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
             campaign.bidding_strategy_type, campaign.maximize_conversion_value.target_roas,
             campaign.maximize_conversions.target_cpa_micros
      FROM campaign WHERE campaign.status != 'REMOVED'`);
  } catch (err) {
    await sendCronFailureAlert('sync-google-ads-insights', err.message, { Stage: 'campaign list' });
    return res.status(500).json({ error: err.message });
  }
  for (const r of campaigns) {
    const c = r.campaign || {};
    const roas = (c.maximizeConversionValue && c.maximizeConversionValue.targetRoas) || (c.targetRoas && c.targetRoas.targetRoas);
    const cpa = c.maximizeConversions && c.maximizeConversions.targetCpaMicros;
    push({
      report: 'campaign_settings', period: 'current', campaign: c.name, dimension: c.advertisingChannelType || '',
      label: c.biddingStrategyType || '',
      detail: [`status ${c.status}`, roas ? `target ROAS ${Math.round(roas * 100)}%` : '', cpa ? `target CPA $${(cpa / 1e6).toFixed(2)}` : '',
        c.startDate ? `started ${c.startDate}` : '',
        /CONVERSION_VALUE|TARGET_ROAS/.test(c.biddingStrategyType || '') ? 'optimizes toward purchase VALUE' :
        /CONVERSIONS|TARGET_CPA/.test(c.biddingStrategyType || '') ? 'optimizes toward conversion COUNT, not value' : ''].filter(Boolean).join('; '),
    });
  }
  const pmax = campaigns.map(r => r.campaign || {}).filter(c => c.advertisingChannelType === 'PERFORMANCE_MAX');

  // ── search term categories (PMax), branded vs non-branded ───────────────
  try {
    for (const c of pmax) {
      for (const m of months) {
        const res2 = await gaql(`
          SELECT campaign_search_term_insight.category_label, metrics.impressions, metrics.clicks,
                 metrics.conversions, metrics.conversions_value
          FROM campaign_search_term_insight
          WHERE segments.date BETWEEN '${m.start}' AND '${m.end}'
            AND campaign_search_term_insight.campaign_id = '${c.id}'`);
        for (const r of res2) {
          const label = (r.campaignSearchTermInsight && r.campaignSearchTermInsight.categoryLabel) || '(uncategorized)';
          push(metricRow('search_categories', m.ym, c.name, BRAND_RE.test(label) ? 'branded' : 'non-branded', label, r.metrics));
        }
      }
    }
    if (!pmax.length) unavailable('search_categories', new Error('no Performance Max campaigns in this account'));
  } catch (err) { unavailable('search_categories', err); }

  // ── channels ────────────────────────────────────────────────────────────
  await monthly('channels', `
    SELECT campaign.name, segments.month, segments.ad_network_type, metrics.impressions, metrics.clicks,
           metrics.cost_micros, metrics.conversions, metrics.conversions_value
    FROM campaign WHERE ${dateWhere} AND metrics.impressions > 0`,
    r => ({ campaign: r.campaign.name, dimension: 'channel', label: prettyEnum(r.segments.adNetworkType) }));

  // ── asset groups ────────────────────────────────────────────────────────
  await monthly('asset_groups', `
    SELECT campaign.name, asset_group.name, asset_group.status, segments.month, metrics.impressions, metrics.clicks,
           metrics.cost_micros, metrics.conversions, metrics.conversions_value
    FROM asset_group WHERE ${dateWhere} AND metrics.impressions > 0`,
    r => ({ campaign: r.campaign.name, dimension: (r.assetGroup.status || '').toLowerCase(), label: r.assetGroup.name }));

  // ── Google's new vs returning ───────────────────────────────────────────
  await monthly('new_vs_returning', `
    SELECT campaign.name, segments.month, segments.new_versus_returning_customers, metrics.impressions, metrics.clicks,
           metrics.cost_micros, metrics.conversions, metrics.conversions_value
    FROM campaign WHERE ${dateWhere} AND metrics.conversions > 0`,
    r => ({ campaign: r.campaign.name, dimension: 'customer', label: prettyEnum(r.segments.newVersusReturningCustomers) }));

  // ── conversion action settings ──────────────────────────────────────────
  try {
    const acts = await gaql(`
      SELECT conversion_action.name, conversion_action.category, conversion_action.status, conversion_action.type,
             conversion_action.primary_for_goal, conversion_action.include_in_conversions_metric,
             conversion_action.counting_type, conversion_action.origin
      FROM conversion_action WHERE conversion_action.status != 'REMOVED'`);
    for (const r of acts) {
      const a = r.conversionAction || {};
      push({
        report: 'conversion_actions', period: 'current', campaign: '', dimension: prettyEnum(a.category), label: a.name,
        detail: [`status ${a.status}`, a.primaryForGoal ? 'PRIMARY (used for bidding)' : 'secondary',
          a.includeInConversionsMetric ? 'counted in "Conversions"' : 'not counted in "Conversions"',
          `counting ${prettyEnum(a.countingType)}`, `type ${prettyEnum(a.type)}`, a.origin ? `origin ${prettyEnum(a.origin)}` : ''].filter(Boolean).join('; '),
      });
    }
  } catch (err) { unavailable('conversion_actions', err); }

  // ── conversions by action, monthly ──────────────────────────────────────
  try {
    const res2 = await gaql(`
      SELECT segments.month, segments.conversion_action_name, segments.conversion_action_category,
             metrics.conversions, metrics.conversions_value, metrics.all_conversions, metrics.all_conversions_value
      FROM customer WHERE ${dateWhere}`);
    const agg = new Map();
    for (const r of res2) {
      const k = `${ymOf(r.segments.month)}|${r.segments.conversionActionName}`;
      const a = agg.get(k) || { period: ymOf(r.segments.month), label: r.segments.conversionActionName, cat: prettyEnum(r.segments.conversionActionCategory), c: 0, v: 0, ac: 0, av: 0 };
      a.c += +(r.metrics.conversions || 0); a.v += +(r.metrics.conversionsValue || 0);
      a.ac += +(r.metrics.allConversions || 0); a.av += +(r.metrics.allConversionsValue || 0);
      agg.set(k, a);
    }
    for (const a of agg.values()) {
      push({ report: 'conversions_by_action', period: a.period, campaign: '', dimension: a.cat, label: a.label,
        conversions: r2(a.c), conversion_value: r2(a.v),
        detail: `all conversions ${r2(a.ac)} worth $${r2(a.av)}${a.ac > a.c + 0.01 ? ' (some not counted in "Conversions")' : ''}` });
    }
  } catch (err) { unavailable('conversions_by_action', err); }

  // ── Google vs Shopify + product scorecard (sheet data) ──────────────────
  try {
    const [orders, shopping, gMonthly] = await Promise.all([
      readRows(SHEET_ID, 'orders'),
      readRows(SHEET_ID, 'shopping'),
      gaql(`SELECT segments.month, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM customer WHERE ${dateWhere}`),
    ]);
    googleVsShopify(orders, gMonthly, months, push);
    productScorecard(orders, shopping, push);
  } catch (err) { unavailable('google_vs_shopify', err); }

  // ── shares + write ──────────────────────────────────────────────────────
  addShares(rows);
  const sheetToken = await ensureTab(SHEET_ID, TAB, HEADERS);
  const order = ['campaign_settings', 'conversion_actions', 'conversions_by_action', 'google_vs_shopify', 'search_categories',
    'channels', 'asset_groups', 'new_vs_returning', 'product_scorecard'];
  rows.sort((a, b) => order.indexOf(a.report) - order.indexOf(b.report) || String(b.period).localeCompare(String(a.period))
    || String(a.campaign).localeCompare(String(b.campaign)) || (+b.conversion_value || 0) - (+a.conversion_value || 0));
  await replaceRows(SHEET_ID, TAB, HEADERS, rows.map(r => HEADERS.map(h => r[h] ?? '')), sheetToken, 'USER_ENTERED');

  const counts = {};
  rows.forEach(r => { counts[r.report] = (counts[r.report] || 0) + 1; });
  return res.status(200).json({ ok: true, range, rows: rows.length, counts, notAvailable: notes });

  // monthly report helper (closure: gaql, push, unavailable)
  async function monthly(report, query, describe) {
    try {
      const res2 = await gaql(query);
      for (const r of res2) push(metricRow(report, ymOf(r.segments.month), '', '', '', r.metrics, describe(r)));
      if (!res2.length) unavailable(report, new Error('Google returned no rows for this report'));
    } catch (err) { unavailable(report, err); }
  }
};

// ── Report builders from sheet data ──────────────────────────────────────
function googleVsShopify(orders, gMonthly, months, push) {
  const yms = new Set(months.map(m => m.ym));
  const g = new Map();
  for (const r of gMonthly) {
    const ym = ymOf(r.segments.month);
    const a = g.get(ym) || { cost: 0, c: 0, v: 0 };
    a.cost += +(r.metrics.costMicros || 0) / 1e6; a.c += +(r.metrics.conversions || 0); a.v += +(r.metrics.conversionsValue || 0);
    g.set(ym, a);
  }
  // one entry per order (orders tab is one row per line item; order_total repeats)
  const byOrder = new Map();
  let hasJourney = false;
  for (const r of orders) {
    const id = String(r.order_id || '').replace(/^'/, '');
    if (!id || byOrder.has(id)) continue;
    if (/VOIDED|REFUNDED/i.test(r.financial_status || '')) continue;
    if (r.google_ads === 'TRUE' || r.google_ads === 'FALSE') hasJourney = true;
    byOrder.set(id, r);
  }
  const s = new Map();
  for (const r of byOrder.values()) {
    const ym = String(r.date || '').slice(0, 7);
    if (!yms.has(ym)) continue;
    const a = s.get(ym) || { all: [0, 0], g: [0, 0], gNew: [0, 0], gRet: [0, 0], gSub: [0, 0], allSub: [0, 0], allRet: [0, 0], feed: [0, 0], gOrg: [0, 0] };
    const v = num(r.order_total);
    const add = (k) => { a[k][0]++; a[k][1] += v; };
    add('all');
    if (r.is_subscription === 'TRUE') add('allSub');
    if (r.customer_type === 'returning') add('allRet');
    const ts = String(r.traffic_source || '');
    if (/product_sync/i.test(ts)) add('feed');
    else if (/^google \/ (seo|organic)/i.test(ts)) add('gOrg');
    if (r.google_ads === 'TRUE') {
      add('g');
      if (r.customer_type === 'new') add('gNew');
      if (r.customer_type === 'returning') add('gRet');
      if (r.is_subscription === 'TRUE') add('gSub');
    }
    s.set(ym, a);
  }
  for (const m of months) {
    const gg = g.get(m.ym) || { cost: 0, c: 0, v: 0 };
    const ss = s.get(m.ym);
    push({ report: 'google_vs_shopify', period: m.ym, campaign: '', dimension: 'google', label: 'Google Ads — sales Google credits itself',
      cost: r2(gg.cost), conversions: r2(gg.c), conversion_value: r2(gg.v), roas: gg.cost ? r2(gg.v / gg.cost) : '',
      detail: 'Google conversions + conversion value (its own attribution; can include view-through and non-purchase actions — see conversions_by_action)' });
    if (!ss) continue;
    const line = (dim, label, k, detail) => push({ report: 'google_vs_shopify', period: m.ym, campaign: '', dimension: dim, label,
      conversions: ss[k][0], conversion_value: r2(ss[k][1]),
      roas: dim === 'shopify_google' && gg.cost ? r2(ss[k][1] / gg.cost) : '', detail });
    line('shopify', 'Shopify — all orders', 'all', 'orders (conversions) and revenue, excl. voided/refunded');
    line('shopify', 'Shopify — subscription orders', 'allSub', '');
    if (hasJourney) {
      line('shopify', 'Shopify — returning-customer orders', 'allRet', '');
      line('shopify_google', 'Shopify — orders from Google product-feed links (Shopping/PMax ads OR free listings)', 'feed', 'first visit "google / product_sync" — Shopify can\'t tell a paid Shopping/PMax click from a free listing click here');
      line('shopify', 'Shopify — orders from Google search, labeled organic', 'gOrg', 'first visit "google / seo" or "google / organic" — may include ad clicks, since the ads carry no utm tags');
      line('shopify_google', 'Shopify — orders tagged as a Google ad click', 'g', 'utm google + paid medium (cpc/paid). Stays 0 until the Google Ads account adds utm tags (final URL suffix); roas = this revenue ÷ Google spend');
      line('shopify_google', '   of which new customers', 'gNew', '');
      line('shopify_google', '   of which returning customers', 'gRet', '');
      line('shopify_google', '   of which subscription orders', 'gSub', '');
    }
  }
  if (!hasJourney) push({ report: 'google_vs_shopify', period: '', campaign: '', dimension: 'shopify_google', label: 'not available yet',
    detail: 'orders tab has no traffic-source data yet — fills in once sync-shopify-orders has run with its 2026-12-15 columns' });
}

function productScorecard(orders, shopping, push) {
  const since = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  const p = new Map();
  const get = (id) => { if (!p.has(id)) p.set(id, { title: '', sku: '', imp: 0, clk: 0, cost: 0, c: 0, v: 0, units: 0, rev: 0, orders: new Set(), ret: new Set(), sub: new Set(), gOrders: new Set() }); return p.get(id); };
  for (const r of shopping) {
    if (String(r.date || '') < since) continue;
    const id = String(r.item_id || '').replace(/^'/, ''); if (!id) continue;
    const a = get(id);
    a.title = a.title || r.product_title || ''; a.sku = a.sku || r.sku || r.SKU || '';
    a.imp += num(r.impressions); a.clk += num(r.clicks); a.cost += num(r.spend); a.c += num(r.conversions); a.v += num(r.conversions_value);
  }
  for (const r of orders) {
    if (String(r.date || '') < since || /VOIDED|REFUNDED/i.test(r.financial_status || '')) continue;
    const id = String(r.shopify_item_id || '').replace(/^'/, ''); if (!id) continue;
    const a = get(id); const oid = String(r.order_id || '');
    a.sku = a.sku || String(r.sku || '').replace(/^'/, '');
    a.units += num(r.quantity_ordered); a.rev += num(r.item_price); a.orders.add(oid);
    if (r.customer_type === 'returning') a.ret.add(oid);
    if (r.is_subscription === 'TRUE') a.sub.add(oid);
    if (r.google_ads === 'TRUE') a.gOrders.add(oid);
  }
  for (const [id, a] of p) {
    if (!a.cost && !a.orders.size) continue;
    const n = a.orders.size;
    push({ report: 'product_scorecard', period: 'last 90 days', campaign: '', dimension: a.sku || id, label: a.title || id,
      impressions: r2(a.imp), clicks: r2(a.clk), cost: r2(a.cost), conversions: r2(a.c), conversion_value: r2(a.v),
      roas: a.cost ? r2(a.v / a.cost) : '',
      detail: `Shopify: ${n} orders, ${a.units} units, $${r2(a.rev)}` + (n ? `; ${Math.round(a.ret.size / n * 100)}% returning customers; ${Math.round(a.sub.size / n * 100)}% subscription; ${a.gOrders.size} orders from Google ads` : '') });
  }
}

// ── helpers ──────────────────────────────────────────────────────────────
function metricRow(report, period, campaign, dimension, label, m = {}, extra = {}) {
  const cost = m.costMicros != null ? +m.costMicros / 1e6 : '';
  const v = +(m.conversionsValue || 0);
  return { report, period, campaign, dimension, label, ...extra,
    impressions: +(m.impressions || 0), clicks: +(m.clicks || 0), cost: cost === '' ? '' : r2(cost),
    conversions: r2(m.conversions || 0), conversion_value: r2(v), roas: cost ? r2(v / cost) : '' };
}

function addShares(rows) {
  const tot = new Map();
  const key = r => `${r.report}|${r.period}|${['search_categories', 'asset_groups', 'channels', 'new_vs_returning'].includes(r.report) ? r.campaign : ''}`;
  for (const r of rows) if (r.conversion_value !== '' && r.conversion_value != null && !['google_vs_shopify', 'product_scorecard'].includes(r.report)) tot.set(key(r), (tot.get(key(r)) || 0) + (+r.conversion_value || 0));
  for (const r of rows) { const t = tot.get(key(r)); if (t && r.conversion_value !== '') r.share_of_value = `${Math.round((+r.conversion_value || 0) / t * 1000) / 10}%`; }
}

function lastMonths(n) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`;
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(+p.year, +p.month - 1 - i, 1));
    const ym = d.toISOString().slice(0, 7);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    out.push({ ym, start: `${ym}-01`, end: i === 0 ? today : last });
  }
  return out;
}
const ymOf = s => String(s || '').slice(0, 7);
const prettyEnum = s => String(s || 'UNSPECIFIED').toLowerCase().replace(/_/g, ' ');
const num = v => parseFloat(String(v ?? '').replace(/[$,%]/g, '')) || 0;
const r2 = v => Math.round((+v || 0) * 100) / 100;

async function getAccessToken() {
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: REFRESH_TOKEN, grant_type: 'refresh_token' }),
  });
  if (!resp.ok) throw new Error(`Token request failed: ${resp.status}`);
  const j = await resp.json();
  if (!j.access_token) throw new Error(`Token error: ${j.error || 'no access_token'}`);
  return j.access_token;
}

// All result rows across pages
async function googleAdsSearch(accessToken, query) {
  const out = []; let pageToken;
  do {
    const resp = await fetch(`https://googleads.googleapis.com/${API_VERSION}/customers/${CUSTOMER_ID}/googleAds:search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'developer-token': DEV_TOKEN, 'login-customer-id': LOGIN_CUSTOMER_ID, 'Content-Type': 'application/json' },
      body: JSON.stringify(pageToken ? { query, pageToken } : { query }),
    });
    if (!resp.ok) {
      const text = await resp.text();
      let msg = text.replace(/\s+/g, ' ').slice(0, 300);
      try { const errs = JSON.parse(text).error.details[0].errors; msg = errs.map(e => e.message).join(' | '); } catch (_) {}
      throw new Error(`Google Ads API ${resp.status}: ${msg}`);
    }
    const j = await resp.json();
    out.push(...(j.results || []));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return out;
}
