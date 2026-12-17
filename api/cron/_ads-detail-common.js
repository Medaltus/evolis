/**
 * api/cron/_ads-detail-common.js
 * ADDED 2026-12-16 per Jaclyn — shared pieces for sync-ads-detail-request.js
 * and sync-ads-detail-process.js (placement, daily ASIN, purchased product
 * reports — each with ORDERS next to clicks so PPC conversion rate works).
 *
 * Sheet: "Newderm - Amazon Ads Detail Cache" (SHEET_ADS_DETAIL env var if
 * set, otherwise the ID below — a sheet ID is not a secret). Lives in the
 * same shared-drive folder as the Ad Orders cache, so the cron service
 * accounts have access through the shared drive.
 *
 * Tabs, one set per brand (brand tab name from config/brands.js):
 *   "<brand> placement"  SP results by campaign × placement × day
 *                        (Top of search / Rest of search / Product pages / …)
 *   "<brand> asin"       SP + SD results by advertised ASIN × campaign × ad group × day
 *   "<brand> purchased"  SP purchased product: when an ad for one ASIN led to a
 *                        DIFFERENT ASIN being bought (halo), by day
 *   "<brand> sb"         Sponsored Brands (incl. video) results by campaign × day
 *                        — ADDED 2026-12-17 for the PPC page's Creative Tracker
 *   "<brand> sbvideo"    Sponsored Brands video views by campaign × day — kept
 *                        as its own report so if Amazon ever rejects a video
 *                        column, only this tab misses a day, never the sb tab
 * Plus _meta / _meta_hol (report IDs + status, one per seller account).
 *
 * Orders = purchases (SP 7-day attribution, same window as the monthly ad
 * summary; SD purchases). cvr = orders ÷ clicks × 100.
 */

const zlib = require('zlib');
const { getSellerId } = require('../_spauth');

const SHEET_ADS_DETAIL = process.env.SHEET_ADS_DETAIL || '1IqWkD-bmRktYLmOTBZyW3MWF0Ujo9754eRbHMLpb23c';
const AD_API = 'https://advertising-api.amazon.com';
const META_HEADERS = ['KEY', 'VALUE', 'UPDATED_AT'];
const RETAIN_DAYS = 400;

const HEADERS = {
  placement: ['date', 'campaign_name', 'campaign_id', 'ad_type', 'placement', 'impressions', 'clicks', 'spend',
    'orders', 'sales', 'units', 'cvr', 'acos', 'cpc', 'last_updated'],
  asin: ['date', 'ad_type', 'campaign_name', 'campaign_id', 'ad_group_name', 'asin', 'sku', 'impressions', 'clicks',
    'spend', 'orders', 'sales', 'units', 'same_sku_orders', 'same_sku_sales', 'cvr', 'acos', 'last_updated'],
  purchased: ['date', 'campaign_name', 'campaign_id', 'ad_group_name', 'keyword', 'match_type', 'advertised_asin',
    'advertised_sku', 'purchased_asin', 'orders', 'sales', 'units', 'last_updated'],
  sb: ['date', 'ad_type', 'campaign_name', 'campaign_id', 'impressions', 'clicks', 'spend', 'orders', 'sales',
    'cvr', 'acos', 'cpc', 'last_updated'],
  sbvideo: ['date', 'ad_type', 'campaign_name', 'campaign_id', 'impressions', 'viewable_impressions',
    'video_first_quartile_views', 'video_midpoint_views', 'video_third_quartile_views', 'video_complete_views',
    'video_5s_views', 'last_updated'],
};

// One Amazon report per label. `tab` = which brand tab type it fills.
const REPORTS = [
  { label: 'placement_sp', tab: 'placement', adType: 'sp', reportTypeId: 'spCampaigns', adProduct: 'SPONSORED_PRODUCTS',
    groupBy: ['campaign', 'campaignPlacement'],
    columns: ['date', 'campaignName', 'campaignId', 'placementClassification', 'impressions', 'clicks', 'cost',
      'purchases7d', 'sales7d', 'unitsSoldClicks7d'] },
  { label: 'asin_sp', tab: 'asin', adType: 'sp', reportTypeId: 'spAdvertisedProduct', adProduct: 'SPONSORED_PRODUCTS',
    groupBy: ['advertiser'],
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'advertisedAsin', 'advertisedSku', 'impressions',
      'clicks', 'cost', 'purchases7d', 'sales7d', 'unitsSoldClicks7d', 'purchasesSameSku7d', 'attributedSalesSameSku7d'] },
  { label: 'asin_sd', tab: 'asin', adType: 'sd', reportTypeId: 'sdAdvertisedProduct', adProduct: 'SPONSORED_DISPLAY',
    groupBy: ['advertiser'],
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'promotedAsin', 'promotedSku', 'impressions',
      'clicks', 'cost', 'purchases', 'sales', 'unitsSold'] },
  { label: 'purchased_sp', tab: 'purchased', adType: 'sp', reportTypeId: 'spPurchasedProduct', adProduct: 'SPONSORED_PRODUCTS',
    groupBy: ['asin'],
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'keyword', 'matchType', 'advertisedAsin',
      'advertisedSku', 'purchasedAsin', 'purchasesOtherSku7d', 'salesOtherSku7d', 'unitsSoldOtherSku7d'] },
  // Sponsored Brands — same columns the monthly ad summary has pulled in
  // production since August (sync-advertising-request.js), plus date and
  // campaignId. SB has no day-window variant (14-day attribution, Amazon's
  // default for SB).
  { label: 'sb_campaigns', tab: 'sb', adType: 'sb', reportTypeId: 'sbCampaigns', adProduct: 'SPONSORED_BRANDS',
    groupBy: ['campaign'],
    columns: ['date', 'campaignName', 'campaignId', 'impressions', 'clicks', 'cost', 'purchases', 'sales'] },
  { label: 'sb_video', tab: 'sbvideo', adType: 'sb', reportTypeId: 'sbCampaigns', adProduct: 'SPONSORED_BRANDS',
    groupBy: ['campaign'],
    columns: ['date', 'campaignName', 'campaignId', 'impressions', 'viewableImpressions', 'videoFirstQuartileViews',
      'videoMidpointViews', 'videoThirdQuartileViews', 'videoCompleteViews', 'video5SecondViews'] },
];

const n = v => +v || 0;
const r2 = v => Math.round(n(v) * 100) / 100;
const pct = (a, b) => (n(b) > 0 ? r2((n(a) / n(b)) * 100) : '');

// Raw Amazon row → sheet row (array in HEADERS[tab] order)
function toSheetRow(rep, r, now) {
  if (rep.tab === 'placement') {
    const spend = n(r.cost), sales = n(r.sales7d), orders = n(r.purchases7d), clicks = n(r.clicks);
    return [r.date, r.campaignName, String(r.campaignId || ''), rep.adType, prettyPlacement(r.placementClassification),
      n(r.impressions), clicks, r2(spend), orders, r2(sales), n(r.unitsSoldClicks7d),
      pct(orders, clicks), pct(spend, sales), clicks ? r2(spend / clicks) : '', now];
  }
  if (rep.tab === 'asin') {
    const sp = rep.adType === 'sp';
    const spend = n(r.cost), clicks = n(r.clicks);
    const orders = sp ? n(r.purchases7d) : n(r.purchases);
    const sales = sp ? n(r.sales7d) : n(r.sales);
    return [r.date, rep.adType, r.campaignName, String(r.campaignId || ''), r.adGroupName || '',
      sp ? r.advertisedAsin : r.promotedAsin, sp ? r.advertisedSku : r.promotedSku,
      n(r.impressions), clicks, r2(spend), orders, r2(sales), sp ? n(r.unitsSoldClicks7d) : n(r.unitsSold),
      sp ? n(r.purchasesSameSku7d) : '', sp ? r2(r.attributedSalesSameSku7d) : '',
      pct(orders, clicks), pct(spend, sales), now];
  }
  if (rep.tab === 'sb') {
    const spend = n(r.cost), sales = n(r.sales), orders = n(r.purchases), clicks = n(r.clicks);
    return [r.date, rep.adType, r.campaignName, String(r.campaignId || ''), n(r.impressions), clicks, r2(spend),
      orders, r2(sales), pct(orders, clicks), pct(spend, sales), clicks ? r2(spend / clicks) : '', now];
  }
  if (rep.tab === 'sbvideo') {
    return [r.date, rep.adType, r.campaignName, String(r.campaignId || ''), n(r.impressions), n(r.viewableImpressions),
      n(r.videoFirstQuartileViews), n(r.videoMidpointViews), n(r.videoThirdQuartileViews), n(r.videoCompleteViews),
      n(r.video5SecondViews), now];
  }
  if (rep.tab !== 'purchased') throw new Error(`toSheetRow: no row format for tab "${rep.tab}"`);
  return [r.date, r.campaignName, String(r.campaignId || ''), r.adGroupName || '', r.keyword || '', r.matchType || '',
    r.advertisedAsin || '', r.advertisedSku || '', r.purchasedAsin || '',
    n(r.purchasesOtherSku7d), r2(r.salesOtherSku7d), n(r.unitsSoldOtherSku7d), now];
}

function prettyPlacement(p) {
  const s = String(p || '');
  const map = { 'Top of Search on-Amazon': 'Top of search', 'Detail Page on-Amazon': 'Product pages',
    'Other on-Amazon': 'Rest of search', 'Off Amazon': 'Off Amazon' };
  return map[s] || s;
}

// ── Amazon Ads API ───────────────────────────────────────────────────────
async function adFetch(method, path, token, profileId, body) {
  const headers = { Authorization: `Bearer ${token}`, 'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID };
  if (profileId) headers['Amazon-Advertising-API-Scope'] = String(profileId);
  if (body) headers['Content-Type'] = 'application/vnd.createasyncreportrequest.v3+json';
  const res = await fetch(`${AD_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, body: json, text, retryAfter: parseInt(res.headers.get('retry-after') || '', 10) || null };
}

async function discoverProfileId(token, account) {
  const { status, body, text } = await adFetch('GET', '/v2/profiles', token, null, null);
  if (status !== 200 || !Array.isArray(body)) throw new Error(`profiles ${status}: ${String(text).slice(0, 200)}`);
  const sellerId = getSellerId(account);
  const match = body.find(p => p.countryCode === 'US' && p.accountInfo?.type === 'seller' &&
    (account === 'newderm'
      ? (p.accountInfo?.name?.toLowerCase().includes('newderm') || p.accountInfo?.id === sellerId)
      : p.accountInfo?.id === sellerId));
  if (!match) throw new Error(`${account} US seller ad profile not found`);
  return match.profileId;
}

async function downloadReport(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`report download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  let text;
  try { text = zlib.gunzipSync(buf).toString(); } catch (_) { text = buf.toString(); }
  return JSON.parse(text);
}

module.exports = { SHEET_ADS_DETAIL, META_HEADERS, RETAIN_DAYS, HEADERS, REPORTS, toSheetRow, adFetch, discoverProfileId, downloadReport };
