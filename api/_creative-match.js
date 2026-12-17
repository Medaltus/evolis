/**
 * api/_creative-match.js
 * ADDED 2026-12-17 per Jaclyn — matches a creative logged in the Creative
 * Tracker to the Amazon ads actually using it, from the "<brand> creatives"
 * tab that cron/sync-ad-creatives.js writes (Ads Detail Cache). Same file in
 * Medaltus/evolis, just_bjorn and Skinuva.
 *
 * STRONG match (auto-fill allowed):
 *   - a stored asset ID (tracker column asset_ids) is used by an ad, or
 *   - the logged creative_name equals the Amazon file name, compared
 *     lowercase with the file extension, spaces and punctuation ignored
 *     ("just bjorn - Sponsored Brands Video Ad -Value Props" =
 *      "just bjorn - Sponsored Brands Video Ad - Value Props.mp4").
 *   Every ad using the matched asset(s) counts (one video in 3 campaigns
 *   → 3 campaigns). If the tracker's product is filled in and none of those
 *   ads feature its ASINs, the match is downgraded to WEAK.
 * WEAK match (suggestion only, never written): no name/ID match, but ads
 *   created on/after the delivered date, in the same format (video/image),
 *   feature the product's ASINs.
 *
 * Go-live date = the first day with impressions in a matched campaign on or
 * after that ad was created (from "<brand> sb" for Sponsored Brands and
 * "<brand> asin" for Sponsored Display), earliest across matched ads; the
 * ad creation date only if there's no impression data yet.
 *
 * ad_type = sbv (Sponsored Brands video) / sb / sd — the type most matched
 * ads have. any_enabled = at least one matched campaign is enabled.
 *
 * runningUnits() lists every creative actually running (enabled campaign,
 * impressions in the last 31 days): one unit per video, or per set of images
 * used together, with its campaigns, ad type, go-live date and asset IDs —
 * used to add tracker rows for creatives nobody logged.
 */
const { readRows } = require('./config/_sheets_client');

const SHEET_ADS_DETAIL = process.env.SHEET_ADS_DETAIL || '1IqWkD-bmRktYLmOTBZyW3MWF0Ujo9754eRbHMLpb23c';
const MASTER_SKU_SHEET = process.env.SHEET_MASTER_SKU_LIST || '1NNRTRQxQl2r4XivAvH700CC39p49GD2xfZlyRNqahGA';
const MASTER_GID = '164358627';

const norm = s => String(s || '').toLowerCase().replace(/\.(mp4|mov|m4v|webm|avi|png|jpe?g|gif|webp)$/i, '').replace(/[^a-z0-9]+/g, '');
const split = s => String(s || '').split('|').map(x => x.trim()).filter(Boolean);
const day = s => (/^\d{4}-\d{2}-\d{2}/.test(String(s || '')) ? String(s).slice(0, 10) : '');

// Everything the matcher needs for one brand (read once, reused for every creative).
async function loadBrandAds(brand) {
  const [creatives, sb, asin] = await Promise.all([
    readRows(SHEET_ADS_DETAIL, `${brand} creatives`).catch(() => []),
    readRows(SHEET_ADS_DETAIL, `${brand} sb`).catch(() => []),
    readRows(SHEET_ADS_DETAIL, `${brand} asin`).catch(() => []),
  ]);
  const impr = new Map(); // "SB|campaign" / "SD|campaign" → sorted dates with impressions
  const addDay = (type, r) => {
    const d = day(r.date); if (!d || !(+r.impressions > 0)) return;
    const k = `${type}|${String(r.campaign_name || '').trim()}`;
    if (!impr.has(k)) impr.set(k, new Set());
    impr.get(k).add(d);
  };
  sb.forEach(r => addDay('SB', r));
  asin.filter(r => String(r.ad_type || '').toLowerCase() === 'sd').forEach(r => addDay('SD', r));
  const firstImpr = new Map([...impr].map(([k, s]) => [k, [...s].sort()]));
  // First day each ads-data tab has at all: an ad already running before then
  // has no real go-live day in the data (its first row is just where data starts).
  const minDay = rows => rows.map(r => day(r.date)).filter(Boolean).sort()[0] || '';
  const dataStart = { SB: minDay(sb), SD: minDay(asin.filter(r => String(r.ad_type || '').toLowerCase() === 'sd')) };

  const ads = creatives.map(r => {
    const assets = [];
    const push = (kind, names, ids, urls) => {
      const n = split(names), i = split(ids), u = split(urls);
      i.forEach((id, k) => assets.push({ kind, id, name: n[k] || '', url: u[k] || '' }));
    };
    push('video', r.video_names, r.video_asset_ids, r.video_urls);
    push('image', r.image_names, r.image_asset_ids, r.image_urls);
    return {
      ad_type: String(r.ad_type || '').toUpperCase(), campaign: String(r.campaign_name || '').trim(),
      campaign_enabled: String(r.campaign_state || '').toUpperCase() === 'ENABLED',
      asins: split(String(r.asins || '').replace(/,/g, '|')), assets,
      created: day(r.ad_created) || day(r.asset_uploaded),
      has_video: split(r.video_asset_ids).length > 0,
    };
  }).filter(a => a.campaign);
  return { ads, firstImpr, dataStart };
}

// Go-live day for one ad: first impression on/after it was created — unless
// that's simply the first day of our data, then its creation/upload date.
function goLive(ad, firstImpr, dataStart) {
  const days = (firstImpr.get(`${ad.ad_type}|${ad.campaign}`) || []).filter(d => !ad.created || d >= ad.created);
  const first = days[0] || '';
  if (first && first === (dataStart || {})[ad.ad_type] && (!ad.created || ad.created < first)) return { date: ad.created || '', src: 'ad created (before ads data starts)' };
  if (first) return { date: first, src: 'first impressions' };
  return { date: ad.created || '', src: ad.created ? 'ad created' : '' };
}

let masterCache = null, asinToProduct = null;
// Product Short Name → ASINs, from the master SKU list (public CSV export).
async function productAsins(brandLabelOrAny, product) {
  if (!product) return new Set();
  if (!masterCache) {
    masterCache = (async () => {
      const r = await fetch(`https://docs.google.com/spreadsheets/d/${MASTER_SKU_SHEET}/export?format=csv&gid=${MASTER_GID}`);
      if (!r.ok) throw new Error(`master SKU list ${r.status}`);
      const rows = parseCsv(await r.text());
      const h = rows[0].map(x => x.trim().toLowerCase());
      const iA = h.indexOf('asin'), iN = h.indexOf('product short name');
      const map = new Map();
      asinToProduct = new Map();
      rows.slice(1).forEach(x => {
        const raw = String(x[iN] || '').trim(), name = raw.toLowerCase(), asin = String(x[iA] || '').trim().toUpperCase();
        if (!name || !/^B0[A-Z0-9]{8}$/.test(asin)) return;
        if (!map.has(name)) map.set(name, new Set());
        map.get(name).add(asin);
        if (!asinToProduct.has(asin)) asinToProduct.set(asin, raw);
      });
      return map;
    })().catch(e => { masterCache = null; throw e; });
  }
  const map = await masterCache;
  return map.get(String(product).trim().toLowerCase()) || new Set();
}

// Product Short Name for a set of ASINs — only when they all belong to one product.
async function productForAsins(asins) {
  await productAsins('', '__load__').catch(() => null);
  const names = [...new Set((asins || []).map(a => asinToProduct && asinToProduct.get(a)).filter(Boolean))];
  return names.length === 1 ? names[0] : '';
}

// Creatives running now, grouped by the asset(s) they show.
function runningUnits(brandAds, days = 31) {
  const { ads, firstImpr, dataStart } = brandAds;
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const units = new Map();
  for (const ad of ads) {
    if (!ad.campaign_enabled) continue;
    const dates = firstImpr.get(`${ad.ad_type}|${ad.campaign}`) || [];
    const afterCreate = dates.filter(d => !ad.created || d >= ad.created);
    if (!afterCreate.some(d => d >= since)) continue;          // no impressions lately
    const vids = ad.assets.filter(a => a.kind === 'video');
    const shown = vids.length ? vids : ad.assets.filter(a => a.kind === 'image');
    if (!shown.length) continue;
    const key = shown.map(a => a.id).sort().join('|');
    const u = units.get(key) || { assets: shown, ads: [], kind: vids.length ? 'video' : 'image' };
    u.ads.push({ ...ad, live: goLive(ad, firstImpr, dataStart).date });
    units.set(key, u);
  }
  return [...units.values()].map(u => {
    const isSD = u.ads.every(a => a.ad_type === 'SD');
    return {
      name: String((u.assets.find(a => a.name) || {}).name || '').replace(/\.(mp4|mov|m4v|webm|avi|png|jpe?g|gif|webp)$/i, ''),
      format: u.kind === 'video' ? 'Video' : (isSD ? 'Image' : 'Custom image (Sponsored Brands)'),
      asset_ids: u.assets.map(a => a.id),
      campaigns: [...new Set(u.ads.map(a => a.campaign))],
      ad_type: u.kind === 'video' ? (u.ads.some(a => a.ad_type === 'SB') ? 'sbv' : 'sd') : (isSD ? 'sd' : 'sb'),
      live_date: u.ads.map(a => a.live).filter(Boolean).sort()[0] || '',
      asins: [...new Set(u.ads.flatMap(a => a.asins))],
      watch_url: (u.assets.find(a => a.url) || {}).url || '',
    };
  });
}

function formatKind(format) {
  const f = String(format || '').toLowerCase();
  if (/video|ugc|reel/.test(f)) return 'video';
  if (/image|static|photo|graphic|banner/.test(f)) return 'image';
  return '';
}
const typeOf = (ad, asset) => (ad.ad_type === 'SD' ? 'sd' : (asset && asset.kind === 'video') || ad.assets.some(a => a.kind === 'video') ? 'sbv' : 'sb');

// Match one tracker creative (its newest row). Returns null when nothing matches.
async function matchCreative(creative, brandAds) {
  const { ads, firstImpr, dataStart } = brandAds;
  const known = new Set(split(creative.asset_ids));
  const want = norm(creative.creative_name);
  const matchedIds = new Set();
  let via = '';
  for (const ad of ads) for (const a of ad.assets) {
    if (known.has(a.id)) { matchedIds.add(a.id); via = 'asset_id'; }
  }
  if (!matchedIds.size && want) {
    for (const ad of ads) for (const a of ad.assets) if (a.name && norm(a.name) === want) matchedIds.add(a.id);
    if (matchedIds.size) via = 'name';
  }

  let strength = '', hits = [];
  const pAsins = creative.product ? await productAsins('', creative.product).catch(() => new Set()) : new Set();
  const overlaps = ad => !ad.asins.length || ad.asins.some(x => pAsins.has(x));
  if (matchedIds.size) {
    hits = ads.filter(ad => ad.assets.some(a => matchedIds.has(a.id)));
    strength = (creative.product && pAsins.size && !hits.some(overlaps)) ? 'weak' : 'strong';
  } else if (pAsins.size) {
    const kind = formatKind(creative.format);
    const since = day(creative.delivered_date);
    hits = ads.filter(ad => ad.asins.some(x => pAsins.has(x))
      && (!kind || ad.assets.some(a => a.kind === kind))
      && (!since || (ad.created && ad.created >= since)));
    if (hits.length) { strength = 'weak'; via = 'product'; }
  }
  if (!hits.length) return null;

  // go-live: first impression day on/after each ad's creation, earliest overall
  const lv = hits.map(ad => goLive(ad, firstImpr, dataStart)).filter(x => x.date).sort((a, b) => a.date.localeCompare(b.date));
  const types = {};
  hits.forEach(ad => { const a = ad.assets.find(x => matchedIds.has(x.id)); const t = typeOf(ad, a); types[t] = (types[t] || 0) + 1; });
  const adType = Object.entries(types).sort((a, b) => b[1] - a[1] || ['sbv', 'sb', 'sd'].indexOf(a[0]) - ['sbv', 'sb', 'sd'].indexOf(b[0]))[0][0];
  const watch = hits.flatMap(ad => ad.assets.filter(a => matchedIds.has(a.id) && a.url)).map(a => a.url)[0] || '';

  return {
    strength, via,
    campaigns: [...new Set(hits.map(h => h.campaign))],
    enabled_campaigns: [...new Set(hits.filter(h => h.campaign_enabled).map(h => h.campaign))],
    any_enabled: hits.some(h => h.campaign_enabled),
    asset_ids: [...matchedIds],
    ad_type: adType,
    live_date: lv[0] ? lv[0].date : '',
    live_date_source: lv[0] ? lv[0].src : '',
    watch_url: watch,
  };
}

function parseCsv(text) {
  const out = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; } else if (c === '\n') { row.push(cur); out.push(row); row = []; cur = ''; } else if (c !== '\r') cur += c; }
  if (cur || row.length) { row.push(cur); out.push(row); }
  return out;
}

module.exports = { loadBrandAds, matchCreative, runningUnits, productForAsins, norm, split };
