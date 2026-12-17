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
 * ADDED 2026-12-17 — creative results + targeting (RESULT_REPORTS, pulled by
 * sync-ads-results-request.js / -process.js with their own _meta_results /
 * _meta_results_hol tab so they never hold up the detail reports):
 *   "<brand> sd creatives" Sponsored Display results by ad group × day. Amazon
 *                        has no creative-level SD report; each SD ad group
 *                        runs its creative(s), so the row carries that ad
 *                        group's creative name / type / asset IDs, joined
 *                        from "<brand> creatives" (creative_count > 1 means
 *                        the numbers are shared by several creatives)
 *   "<brand> sb ads"     Sponsored Brands results by ad × day, with the ad's
 *                        creative details joined the same way (by ad_id)
 *   "<brand> targeting"  Sponsored Brands + Sponsored Display results by
 *                        keyword / product / audience target × day (ad_type
 *                        sb / sd). SP targeting + SB search terms already
 *                        live in the Ad Search Terms Cache; SD has no
 *                        search-term report.
 *   "<brand> sb purchased" ADDED 2026-12-17 — which products were BOUGHT
 *                        after a Sponsored Brands ad (SB ads show a brand /
 *                        several products, so they aren't tied to one ASIN).
 *                        attribution_type: Promoted = a product shown in the
 *                        ad; Brand Halo = another product from the brand.
 *                        14-day attribution, by campaign × ad group × day.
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
  'sd creatives': ['date', 'ad_type', 'campaign_name', 'campaign_id', 'ad_group_name', 'ad_group_id',
    'creative_count', 'creative_type', 'headline', 'creative_names', 'asset_ids',
    'impressions', 'viewable_impressions', 'clicks', 'spend', 'orders', 'sales', 'units', 'ntb_orders',
    'detail_page_views', 'video_complete_views', 'ctr', 'cvr', 'acos', 'cpc', 'last_updated'],
  'sb ads': ['date', 'ad_type', 'campaign_name', 'campaign_id', 'ad_group_name', 'ad_group_id', 'ad_id', 'ad_name',
    'creative_type', 'headline', 'creative_names', 'asset_ids',
    'impressions', 'viewable_impressions', 'clicks', 'spend', 'orders', 'sales', 'units', 'ntb_orders',
    'video_5s_views', 'video_complete_views', 'ctr', 'cvr', 'acos', 'cpc', 'last_updated'],
  'sb purchased': ['date', 'ad_type', 'campaign_name', 'campaign_id', 'ad_group_name', 'ad_group_id',
    'purchased_asin', 'product_name', 'attribution_type', 'orders', 'sales', 'units', 'ntb_orders', 'ntb_sales',
    'last_updated'],
  targeting: ['date', 'ad_type', 'campaign_name', 'campaign_id', 'ad_group_name', 'ad_group_id', 'target_id',
    'targeting', 'match_type', 'targeting_type', 'impressions', 'clicks', 'spend', 'orders', 'sales', 'units',
    'ctr', 'cvr', 'acos', 'cpc', 'last_updated'],
};

// Creative results + targeting — own request/process pair (see header).
// SB = 14-day attribution (Amazon's only window for SB); SD = Amazon's SD
// default (purchases / sales), same as the "<brand> asin" SD rows.
const RESULT_REPORTS = [
  { label: 'sd_adgroup', tab: 'sd creatives', adType: 'sd', reportTypeId: 'sdAdGroup', adProduct: 'SPONSORED_DISPLAY',
    groupBy: ['adGroup'], joinCreatives: true,
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'adGroupId', 'impressions', 'impressionsViews',
      'clicks', 'cost', 'purchases', 'sales', 'unitsSold', 'newToBrandPurchases', 'detailPageViews', 'videoCompleteViews'] },
  { label: 'sb_ads', tab: 'sb ads', adType: 'sb', reportTypeId: 'sbAds', adProduct: 'SPONSORED_BRANDS',
    groupBy: ['ads'], joinCreatives: true,
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'adGroupId', 'adId', 'impressions',
      'viewableImpressions', 'clicks', 'cost', 'purchases', 'sales', 'unitsSold', 'newToBrandPurchases',
      'video5SecondViews', 'videoCompleteViews'] },
  { label: 'sb_targeting', tab: 'targeting', adType: 'sb', reportTypeId: 'sbTargeting', adProduct: 'SPONSORED_BRANDS',
    groupBy: ['targeting'],
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'adGroupId', 'keywordId', 'keywordText',
      'matchType', 'targetingExpression', 'targetingText', 'targetingType', 'impressions', 'clicks', 'cost',
      'purchases', 'sales', 'unitsSold'] },
  { label: 'sd_targeting', tab: 'targeting', adType: 'sd', reportTypeId: 'sdTargeting', adProduct: 'SPONSORED_DISPLAY',
    groupBy: ['targeting'],
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'adGroupId', 'targetingId', 'targetingExpression',
      'targetingText', 'impressions', 'clicks', 'cost', 'purchases', 'sales', 'unitsSold'] },
  { label: 'sb_purchased', tab: 'sb purchased', adType: 'sb', reportTypeId: 'sbPurchasedProduct', adProduct: 'SPONSORED_BRANDS',
    groupBy: ['purchasedAsin'],
    columns: ['date', 'campaignName', 'campaignId', 'adGroupName', 'adGroupId', 'purchasedAsin', 'productName',
      'attributionType', 'orders14d', 'sales14d', 'unitsSold14d', 'newToBrandPurchases14d', 'newToBrandSales14d'] },
];

// "<brand> creatives" rows → lookups by SD ad group and by SB ad ID.
function creativeLookup(rows) {
  const byGroup = new Map(), byAd = new Map();
  const info = c => ({
    type: c.creative_type || '', headline: c.headline || '',
    names: [c.video_names, c.image_names, c.logo_name].filter(Boolean).join(' | '),
    assets: [c.video_asset_ids, c.image_asset_ids, c.logo_asset_id].filter(Boolean).join(', '),
    adName: c.ad_name || '',
  });
  for (const c of rows || []) {
    const t = String(c.ad_type || '').toUpperCase();
    if (t === 'SD' && c.ad_group_id) {
      const k = String(c.ad_group_id);
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k).push(info(c));
    } else if (t === 'SB' && c.ad_id) byAd.set(String(c.ad_id), info(c));
  }
  const uniq = a => [...new Set(a.filter(Boolean))].join(' || ');
  return {
    group(id) {
      const list = byGroup.get(String(id || '')) || [];
      return { count: list.length, type: uniq(list.map(x => x.type)), headline: uniq(list.map(x => x.headline)),
        names: uniq(list.map(x => x.names)), assets: uniq(list.map(x => x.assets)) };
    },
    ad(id) { return byAd.get(String(id || '')) || { type: '', headline: '', names: '', assets: '', adName: '' }; },
  };
}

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
function toSheetRow(rep, r, now, lookup) {
  if (rep.tab === 'sb purchased') {
    return [r.date, rep.adType, r.campaignName, String(r.campaignId || ''), r.adGroupName || '', String(r.adGroupId || ''),
      r.purchasedAsin || '', r.productName || '', r.attributionType || '', n(r.orders14d), r2(r.sales14d),
      n(r.unitsSold14d), n(r.newToBrandPurchases14d), r2(r.newToBrandSales14d), now];
  }
  if (rep.tab === 'sd creatives' || rep.tab === 'sb ads' || rep.tab === 'targeting') {
    const spend = n(r.cost), sales = n(r.sales), orders = n(r.purchases), clicks = n(r.clicks), impr = n(r.impressions);
    const tail = [pct(clicks, impr), pct(orders, clicks), pct(spend, sales), clicks ? r2(spend / clicks) : '', now];
    const head = [r.date, rep.adType, r.campaignName, String(r.campaignId || ''), r.adGroupName || '', String(r.adGroupId || '')];
    if (rep.tab === 'sd creatives') {
      const c = lookup ? lookup.group(r.adGroupId) : { count: '', type: '', headline: '', names: '', assets: '' };
      return [...head, c.count, c.type, c.headline, c.names, c.assets,
        impr, n(r.impressionsViews), clicks, r2(spend), orders, r2(sales), n(r.unitsSold), n(r.newToBrandPurchases),
        n(r.detailPageViews), n(r.videoCompleteViews), ...tail];
    }
    if (rep.tab === 'sb ads') {
      const c = lookup ? lookup.ad(r.adId) : { type: '', headline: '', names: '', assets: '', adName: '' };
      return [...head, String(r.adId || ''), c.adName, c.type, c.headline, c.names, c.assets,
        impr, n(r.viewableImpressions), clicks, r2(spend), orders, r2(sales), n(r.unitsSold), n(r.newToBrandPurchases),
        n(r.video5SecondViews), n(r.videoCompleteViews), ...tail];
    }
    const target = r.keywordText || r.targetingText || r.targetingExpression || '';
    return [...head, String(r.keywordId || r.targetingId || ''), target, r.matchType || '',
      r.targetingType || (rep.adType === 'sd' ? 'display' : ''), impr, clicks, r2(spend), orders, r2(sales),
      n(r.unitsSold), ...tail];
  }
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

module.exports = { SHEET_ADS_DETAIL, META_HEADERS, RETAIN_DAYS, HEADERS, REPORTS, RESULT_REPORTS, creativeLookup, toSheetRow, adFetch, discoverProfileId, downloadReport };
