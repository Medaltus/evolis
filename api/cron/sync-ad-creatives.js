/**
 * api/cron/sync-ad-creatives.js
 * ADDED 2026-12-17 per Jaclyn — WHAT each ad is running, so the brand
 * dashboards can show it: every Sponsored Brands ad and Sponsored Display
 * creative with its video / images / logo (names, file links, IDs from
 * Amazon's Asset Library), headline, featured ASINs, landing page,
 * moderation (approval) status and dates.
 *
 * Writes "<brand> creatives" tabs in the Ads Detail Cache
 * (api/cron/_ads-detail-common.js → SHEET_ADS_DETAIL), rewritten each run
 * (it's a snapshot of what's set up now, incl. paused ads; archived left out).
 * Asset lookups are cached in the "_assets" tab so each run only asks Amazon
 * about assets it hasn't seen before.
 *
 * Params: ?account=hol (default NewDerm) · ?debug=1 returns raw samples of
 * each Amazon response instead of writing.
 * Schedule: daily 10 6 * * * (NewDerm) and 25 6 * * * (HOL) UTC — ~1:10 / 1:25 AM ET.
 */

const { getAdToken } = require('../_spauth');
const { getAccount, brandsForAccount, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows } = require('../config/_sheets_client');
const { sendCronFailureAlert } = require('../_alerts');
const { identifyBrand } = require('./sync-ad-search-terms-process');
const { SHEET_ADS_DETAIL, discoverProfileId } = require('./_ads-detail-common');

const AD_API = 'https://advertising-api.amazon.com';
const TIME_BUDGET_MS = 250_000;
const HEADERS = ['ad_type', 'campaign_name', 'campaign_id', 'campaign_state', 'ad_group_name', 'ad_group_id',
  'ad_id', 'ad_name', 'ad_state', 'serving_status', 'creative_type', 'headline', 'asins', 'landing_page',
  'video_names', 'video_urls', 'video_asset_ids', 'image_names', 'image_urls', 'image_asset_ids',
  'logo_name', 'logo_url', 'logo_asset_id', 'moderation_status', 'moderation_details',
  'ad_created', 'creative_version', 'creative_updated', 'asset_uploaded', 'last_updated'];
const ASSET_HEADERS = ['asset_id', 'name', 'type', 'url', 'uploaded', 'width', 'height', 'duration_sec', 'checked_at'];

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const started = Date.now();
  let account;
  try { account = getAccount(req); }
  catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const CRON = cronLabel('sync-ad-creatives', account);
  const brands = brandsForAccount(account);
  if (!brands.length) return res.status(200).json({ skipped: true, account });
  const allowed = new Set(brands.map(b => b.tabName));
  const matchBrand = brands.length === 1 ? (() => brands[0].tabName) : identifyBrand;
  const debug = req.query.debug === '1';

  try {
    const token = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    const api = (method, path, body, accept, contentType) => adCall(token, profileId, method, path, body, accept, contentType);

    // ── ?debug=probe — ask Amazon which reports/columns exist (requests are
    //    harmless: they only queue reports nobody downloads) ───────────────
    if (req.query.debug === 'probe') {
      const y = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);
      const P = (name, adProduct, reportTypeId, groupBy, columns) => ({ name, cfg: { adProduct, reportTypeId, groupBy, columns, timeUnit: 'DAILY', format: 'GZIP_JSON' } });
      const tries = [
        P('bogus type (lists valid types)', 'SPONSORED_DISPLAY', 'zzzNotAType', ['campaign'], ['date']),
        P('SD advertised product + adId', 'SPONSORED_DISPLAY', 'sdAdvertisedProduct', ['advertiser'], ['date', 'campaignName', 'adGroupName', 'adId', 'promotedAsin', 'impressions', 'clicks', 'cost', 'purchases', 'sales']),
        P('SD ad group', 'SPONSORED_DISPLAY', 'sdAdGroup', ['adGroup'], ['date', 'campaignName', 'adGroupName', 'adGroupId', 'impressions', 'clicks', 'cost', 'purchases', 'sales', 'videoCompleteViews']),
        P('SD creative (guess)', 'SPONSORED_DISPLAY', 'sdCreative', ['creative'], ['date', 'creativeId', 'impressions']),
        P('SD targeting', 'SPONSORED_DISPLAY', 'sdTargeting', ['targeting'], ['date', 'campaignName', 'adGroupName', 'targetingExpression', 'targetingText', 'impressions', 'clicks', 'cost', 'purchases', 'sales']),
        P('SD matched target', 'SPONSORED_DISPLAY', 'sdMatchedTarget', ['matchedTarget'], ['date', 'campaignName', 'adGroupName', 'matchedTargetAsin', 'impressions', 'clicks', 'cost', 'purchases', 'sales']),
        P('SB ads', 'SPONSORED_BRANDS', 'sbAds', ['ads'], ['date', 'campaignName', 'adGroupName', 'adId', 'impressions', 'clicks', 'cost', 'purchases', 'sales', 'video5SecondViews', 'videoCompleteViews']),
        P('SB targeting', 'SPONSORED_BRANDS', 'sbTargeting', ['targeting'], ['date', 'campaignName', 'adGroupName', 'keywordText', 'matchType', 'targetingExpression', 'targetingType', 'impressions', 'clicks', 'cost', 'purchases', 'sales']),
      ];
      const out = [];
      for (const t of tries) {
        const r = await api('POST', '/reporting/reports', { name: `probe ${t.name} ${Date.now()}`, startDate: y, endDate: y, configuration: t.cfg },
          'application/vnd.createasyncreportrequest.v3+json', 'application/vnd.createasyncreportrequest.v3+json');
        out.push({ probe: t.name, status: r.status, ok: !!(r.body && r.body.reportId), detail: r.body && (r.body.detail || r.body.message || r.body.code) });
        await sleep(1500);
      }
      return res.status(200).json({ account, probes: out });
    }

    // ── Sponsored Brands: campaigns, ad groups, ads ───────────────────────
    const sbCampaigns = await listV4(api, '/sb/v4/campaigns/list', 'campaigns', 'application/vnd.sbcampaignresource.v4+json');
    const sbAdGroups = await listV4(api, '/sb/v4/adGroups/list', 'adGroups', 'application/vnd.sbadgroupresource.v4+json');
    const sbAds = await listV4(api, '/sb/v4/ads/list', 'ads', 'application/vnd.sbadresource.v4+json');

    // ── Sponsored Display: campaigns, ad groups, creatives ────────────────
    const sdCampaigns = await getList(api, '/sd/campaigns?stateFilter=enabled,paused');
    const sdAdGroups = await getList(api, '/sd/adGroups?stateFilter=enabled,paused');
    // SD creatives must be asked for by ad group (Amazon rejects an unfiltered list)
    const sdCreatives = [];
    const agIds = sdAdGroups.map(g => String(g.adGroupId));
    for (let i = 0; i < agIds.length; i += 50) {
      sdCreatives.push(...await getList(api, `/sd/creatives?adGroupIdFilter=${agIds.slice(i, i + 50).join(',')}`));
    }

    if (debug) {
      const sampleSbAd = sbAds[0];
      let sbCreative = null, asset = null;
      if (sampleSbAd) {
        sbCreative = await api('POST', '/sb/ads/creatives/list', { adId: String(sampleSbAd.adId), count: 2 },
          'application/vnd.sbAdCreativeResource.v4+json', 'application/vnd.sbListCreativesRequest.v4+json');
      }
      const anyAssetId = findAssetIds(sampleSbAd)[0] || findAssetIds(sdCreatives[0])[0];
      if (anyAssetId) asset = await api('GET', assetPath(anyAssetId), null, 'application/vnd.assetsresource.v1+json');
      return res.status(200).json({
        account, counts: { sbCampaigns: sbCampaigns.length, sbAdGroups: sbAdGroups.length, sbAds: sbAds.length,
          sdCampaigns: sdCampaigns.length, sdAdGroups: sdAdGroups.length, sdCreatives: sdCreatives.length },
        sbCampaign: sbCampaigns[0], sbAdGroup: sbAdGroups[0], sbAds: sbAds.slice(0, 3), sbCreative,
        sdCampaign: sdCampaigns[0], sdCreatives: sdCreatives.slice(0, 2), anyAssetId, asset,
      });
    }

    const campById = new Map();
    sbCampaigns.forEach(c => campById.set(String(c.campaignId), { name: c.name, state: c.state }));
    sdCampaigns.forEach(c => campById.set(String(c.campaignId), { name: c.name, state: c.state }));
    const agById = new Map();
    sbAdGroups.forEach(g => agById.set(String(g.adGroupId), { name: g.name, campaignId: String(g.campaignId) }));
    sdAdGroups.forEach(g => agById.set(String(g.adGroupId), { name: g.name, campaignId: String(g.campaignId) }));

    // ── Asset cache ───────────────────────────────────────────────────────
    const assetTok = await ensureTab(SHEET_ADS_DETAIL, '_assets', ASSET_HEADERS);
    const assetRows = await readRows(SHEET_ADS_DETAIL, '_assets').catch(() => []);
    const assets = new Map(assetRows.filter(a => a.asset_id).map(a => [a.asset_id, a]));
    const wanted = new Set();
    sbAds.forEach(a => findAssetIds(a).forEach(id => wanted.add(id)));
    sdCreatives.forEach(c => findAssetIds(c).forEach(id => wanted.add(id)));
    let looked = 0, assetErrors = 0;
    for (const id of wanted) {
      if (assets.has(baseId(id))) continue;
      if (Date.now() - started > TIME_BUDGET_MS - 60_000) break; // leave time to write; next run continues
      const r = await api('GET', assetPath(id), null, 'application/vnd.assetsresource.v1+json');
      looked++;
      if (r.status !== 200 || !r.body) { assetErrors++; continue; }
      assets.set(baseId(id), parseAsset(baseId(id), r.body));
      await sleep(300);
    }
    if (looked) await replaceRows(SHEET_ADS_DETAIL, '_assets', ASSET_HEADERS,
      [...assets.values()].map(a => ASSET_HEADERS.map(h => a[h] ?? '')), assetTok);
    const A = id => assets.get(baseId(id)) || {};

    // ── SB creative versions (moderation + dates), one call per ad ───────
    const sbVersion = new Map();
    for (const ad of sbAds) {
      if (Date.now() - started > TIME_BUDGET_MS - 30_000) break;
      const r = await api('POST', '/sb/ads/creatives/list', { adId: String(ad.adId), count: 1 },
        'application/vnd.sbAdCreativeResource.v4+json', 'application/vnd.sbListCreativesRequest.v4+json');
      const v = r.body && (r.body.creatives || [])[0];
      if (v) sbVersion.set(String(ad.adId), v);
      await sleep(150);
    }

    // ── Build rows ────────────────────────────────────────────────────────
    const now = new Date().toISOString();
    const byTab = new Map();
    let unmatched = 0;
    const add = (campName, row) => {
      const tab = matchBrand(campName);
      if (!tab || !allowed.has(tab)) { unmatched++; return; }
      if (!byTab.has(tab)) byTab.set(tab, []);
      byTab.get(tab).push(HEADERS.map(h => row[h] ?? ''));
    };

    for (const ad of sbAds) {
      const camp = campById.get(String(ad.campaignId)) || {};
      const ag = agById.get(String(ad.adGroupId)) || {};
      const cr = ad.creative || {};
      const ver = sbVersion.get(String(ad.adId)) || {};
      const ids = classifyAssets(cr);
      add(camp.name, {
        ad_type: 'SB', campaign_name: camp.name, campaign_id: ad.campaignId, campaign_state: camp.state,
        ad_group_name: ag.name, ad_group_id: ad.adGroupId, ad_id: ad.adId, ad_name: ad.name, ad_state: ad.state,
        serving_status: (ad.extendedData && ad.extendedData.servingStatus) || ad.servingStatus || '',
        creative_type: cr.type || ver.creativeType || '',
        headline: cr.headline || '',
        asins: [...new Set([...(cr.asins || []), ...((cr.subpages || []).map(s => s.asin)), ...(((ad.landingPage || {}).asins) || [])].filter(Boolean))].join(', '),
        landing_page: (ad.landingPage && (ad.landingPage.url || ad.landingPage.pageType)) || '',
        ...assetCols(ids, A, urlsFromCreative(cr)),
        moderation_status: (typeof ver.creativeStatus === 'string' ? ver.creativeStatus : ver.creativeStatus?.status) || cr.creativeStatus || '',
        moderation_details: (Array.isArray(ver.creativeStatus?.statusDetails) ? ver.creativeStatus.statusDetails.map(d => d.description || d.code).join(' | ') : ((ad.extendedData && ad.extendedData.servingStatusDetails) || []).join(' | ')).slice(0, 500),
        ad_created: toIso(ad.extendedData?.creationDate || ver.creationTime),
        creative_version: cr.creativeVersion || ver.creativeVersion || '',
        creative_updated: toIso(ver.lastUpdateTime || ad.extendedData?.lastUpdateDate),
        asset_uploaded: firstUploaded(ids, A),
        last_updated: now,
      });
    }
    for (const c of sdCreatives) {
      const ag = agById.get(String(c.adGroupId)) || {};
      const camp = campById.get(ag.campaignId) || {};
      const p = c.properties || {};
      const ids = classifyAssets(p);
      add(camp.name, {
        ad_type: 'SD', campaign_name: camp.name, campaign_id: ag.campaignId, campaign_state: camp.state,
        ad_group_name: ag.name, ad_group_id: c.adGroupId, ad_id: c.creativeId, ad_name: '', ad_state: '',
        serving_status: '', creative_type: c.creativeType || '',
        headline: p.headline || '', asins: '', landing_page: '',
        ...assetCols(ids, A, urlsFromCreative(p)),
        moderation_status: c.moderationStatus || '', moderation_details: '',
        ad_created: '', creative_version: '', creative_updated: '', asset_uploaded: firstUploaded(ids, A), last_updated: now,
      });
    }

    // ── Write per-brand tabs ──────────────────────────────────────────────
    const written = {};
    for (const [tab, rows] of byTab) {
      const name = `${tab} creatives`;
      const tok = await ensureTab(SHEET_ADS_DETAIL, name, HEADERS);
      rows.sort((a, b) => String(a[3]).localeCompare(String(b[3])) || String(a[1]).localeCompare(String(b[1])));
      await replaceRows(SHEET_ADS_DETAIL, name, HEADERS, rows, tok);
      written[tab] = rows.length;
      await sleep(1000);
    }
    return res.status(200).json({ account, sbAds: sbAds.length, sdCreatives: sdCreatives.length,
      assetsKnown: assets.size, assetsLookedUp: looked, assetErrors, sbVersions: sbVersion.size, unmatched, written });
  } catch (err) {
    await sendCronFailureAlert(CRON, err.message);
    return res.status(500).json({ error: err.message });
  }
};

// ── Amazon calls ─────────────────────────────────────────────────────────
async function adCall(token, profileId, method, path, body, accept, contentType) {
  const headers = { Authorization: `Bearer ${token}`, 'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
    'Amazon-Advertising-API-Scope': String(profileId) };
  if (accept) headers.Accept = accept;
  if (body) headers['Content-Type'] = contentType || accept || 'application/json';
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(`${AD_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (res.status === 429 && attempt < 5) { await sleep((parseInt(res.headers.get('retry-after'), 10) || 2 ** attempt) * 1000); continue; }
    // Long numeric IDs (SD creativeId etc.) exceed JS number precision — read them as strings
    let json = null; try { json = JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"')); } catch (_) {}
    return { status: res.status, body: json, text: json ? undefined : text.slice(0, 300) };
  }
}

async function listV4(api, path, key, accept) {
  const out = []; let nextToken;
  do {
    const body = { stateFilter: { include: ['ENABLED', 'PAUSED'] }, maxResults: 100 };
    if (nextToken) body.nextToken = nextToken;
    const r = await api('POST', path, body, accept, accept);
    if (r.status !== 200) throw new Error(`${path} ${r.status}: ${JSON.stringify(r.body || r.text).slice(0, 300)}`);
    out.push(...(r.body[key] || []));
    nextToken = r.body.nextToken;
  } while (nextToken);
  return out;
}

async function getList(api, path) {
  const out = []; let startIndex = 0;
  for (;;) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await api('GET', `${path}${sep}startIndex=${startIndex}&count=100`, null, 'application/json');
    if (r.status !== 200) throw new Error(`${path} ${r.status}: ${JSON.stringify(r.body || r.text).slice(0, 300)}`);
    const arr = Array.isArray(r.body) ? r.body : [];
    out.push(...arr);
    if (arr.length < 100) break;
    startIndex += 100;
  }
  return out;
}

// "amzn1.assetlibrary.asset1.<hash>:version_v1" → ?assetId=<id>&versionId=version_v1
function assetPath(id) {
  const [assetId, versionId] = String(id).split(':');
  return `/assets?assetId=${encodeURIComponent(assetId)}${versionId ? `&versionId=${encodeURIComponent(versionId)}` : ''}`;
}
const baseId = id => String(id || '').split(':')[0];

// assetId → image URL straight from the creative (customImages[].url, squareImages[].url, customImageUrl, brandLogoUrl …)
function urlsFromCreative(o, out = new Map()) {
  if (!o || typeof o !== 'object') return out;
  if (o.assetId && o.url) out.set(baseId(o.assetId), o.url);
  if (o.customImageAssetId && o.customImageUrl) out.set(baseId(o.customImageAssetId), o.customImageUrl);
  if (o.brandLogoAssetID && o.brandLogoUrl) out.set(baseId(o.brandLogoAssetID), o.brandLogoUrl);
  Object.values(o).forEach(v => { if (v && typeof v === 'object') urlsFromCreative(v, out); });
  return out;
}

// ── Asset helpers ────────────────────────────────────────────────────────
// Every asset ID anywhere in a creative object (keys ending AssetId/AssetID/assetId, or *AssetIds arrays)
function findAssetIds(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    if (/asset_?ids?$/i.test(k)) {
      (Array.isArray(v) ? v : [v]).forEach(x => {
        if (typeof x === 'string' && x) out.push(x);
        else if (x && typeof x === 'object' && x.assetId) out.push(x.assetId);
      });
    } else if (v && typeof v === 'object') findAssetIds(v, out);
  }
  return [...new Set(out)];
}

// Split a creative's assets into video / image / logo by the key they sit under
function classifyAssets(cr) {
  const video = [], image = [], logo = [];
  (function walk(o, path) {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      const p = `${path}.${k}`.toLowerCase();
      if (/asset_?ids?$/i.test(k)) {
        const ids = (Array.isArray(v) ? v : [v]).map(x => (typeof x === 'string' ? x : x && x.assetId)).filter(Boolean).map(baseId);
        const bucket = /logo/.test(p) ? logo : /video/.test(p) ? video : image;
        bucket.push(...ids);
      } else if (v && typeof v === 'object') walk(v, p);
    }
  })(cr, '');
  return { video: [...new Set(video)], image: [...new Set(image)], logo: [...new Set(logo)] };
}

function assetCols(ids, A, direct = new Map()) {
  const names = arr => arr.map(id => A(id).name || id).join(' | ');
  const urls = arr => arr.map(id => direct.get(id) || A(id).url || '').filter(Boolean).join(' | ');
  return {
    video_names: names(ids.video), video_urls: urls(ids.video), video_asset_ids: ids.video.join(' | '),
    image_names: names(ids.image), image_urls: urls(ids.image), image_asset_ids: ids.image.join(' | '),
    logo_name: names(ids.logo), logo_url: urls(ids.logo), logo_asset_id: ids.logo.join(' | '),
  };
}

function firstUploaded(ids, A) {
  const d = [...ids.video, ...ids.image].map(id => A(id).uploaded).filter(Boolean).sort();
  return d[0] || '';
}

function parseAsset(id, body) {
  const g = body.assetGlobal || body.assetInfo || {};
  const versions = body.assetVersionList || [];
  const v = versions[versions.length - 1] || {};
  const meta = v.fileMetadata || {};
  const loc = v.storageLocationUrls || {};
  return {
    asset_id: id,
    name: v.name || (g.names && g.names[0]) || '',
    type: g.assetType || '',
    url: v.url || loc.defaultUrl || (v.assetFiles && v.assetFiles.defaultUrl) || '',
    uploaded: toIso(v.creationTime),
    width: meta.resolutionWidth || meta.width || '',
    height: meta.resolutionHeight || meta.height || '',
    duration_sec: meta.durationInSeconds || '',
    checked_at: new Date().toISOString(),
  };
}

function toIso(v) {
  if (v == null || v === '') return '';
  const n = typeof v === 'number' ? v : (/^\d+(\.\d+)?$/.test(String(v)) ? +v : NaN);
  const d = isNaN(n) ? new Date(v) : new Date(n < 1e12 ? n * 1000 : n);
  return isNaN(d) ? String(v) : d.toISOString().slice(0, 10);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
