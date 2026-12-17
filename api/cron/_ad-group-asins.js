/**
 * api/cron/_ad-group-asins.js
 * ADDED 2026-12-17 per Jaclyn — ad group ID → the ASINs it advertises, for
 * reports Amazon doesn't tie to an ASIN (search terms). One call per run:
 *   Sponsored Products: /sp/productAds/list (every product ad, incl. paused
 *                       and archived, so older search-term days still match)
 *   Sponsored Brands:   /sb/v4/ads/list (the ad's creative ASINs, store page
 *                       ASINs and landing-page ASINs)
 * Returns Map(adGroupId string → [asin, ...]). A lookup failure returns what
 * it has and an `errors` list — callers write blanks rather than fail.
 */

const AD_API = 'https://advertising-api.amazon.com';

async function call(path, token, profileId, body, mediaType) {
  const res = await fetch(`${AD_API}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`, 'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
      'Amazon-Advertising-API-Scope': String(profileId), 'Content-Type': mediaType, Accept: mediaType,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // Long numeric IDs lose precision in JSON.parse — quote them first.
  const safe = text.replace(/"(adGroupId|adId|campaignId)"\s*:\s*(\d{15,})/g, '"$1":"$2"');
  let json = null; try { json = JSON.parse(safe); } catch (_) {}
  return { status: res.status, body: json, text };
}

async function listAll(path, key, mediaType, token, profileId, states) {
  const out = []; let nextToken;
  for (let page = 0; page < 200; page++) {
    const body = { stateFilter: { include: states }, maxResults: path.startsWith('/sp/') ? 5000 : 100 };
    if (nextToken) body.nextToken = nextToken;
    let r;
    for (let attempt = 1; attempt <= 4; attempt++) {
      r = await call(path, token, profileId, body, mediaType);
      if (r.status !== 429) break;
      await new Promise(ok => setTimeout(ok, 2000 * attempt));
    }
    if (r.status !== 200 || !r.body) throw new Error(`${path} ${r.status}: ${String(r.text).slice(0, 200)}`);
    out.push(...(r.body[key] || []));
    nextToken = r.body.nextToken;
    if (!nextToken) break;
  }
  return out;
}

async function adGroupAsins(token, profileId) {
  const map = new Map(), errors = [];
  const add = (g, list) => {
    const k = String(g || ''); if (!k) return;
    const set = map.get(k) || [];
    list.filter(Boolean).forEach(a => { a = String(a).toUpperCase(); if (!set.includes(a)) set.push(a); });
    map.set(k, set);
  };
  try {
    const sp = await listAll('/sp/productAds/list', 'productAds', 'application/vnd.spProductAd.v3+json', token, profileId, ['ENABLED', 'PAUSED', 'ARCHIVED']);
    sp.forEach(a => add(a.adGroupId, [a.asin]));
  } catch (e) { errors.push(`SP product ads: ${e.message}`); }
  try {
    const sb = await listAll('/sb/v4/ads/list', 'ads', 'application/vnd.sbadresource.v4+json', token, profileId, ['ENABLED', 'PAUSED', 'ARCHIVED']);
    sb.forEach(ad => {
      const cr = ad.creative || {};
      add(ad.adGroupId, [...(cr.asins || []), ...((cr.subpages || []).map(s => s.asin)), ...(((ad.landingPage || {}).asins) || [])]);
    });
  } catch (e) { errors.push(`SB ads: ${e.message}`); }
  return { map, errors };
}

// ASIN inside a product-targeting expression: asin="B0..." / asin-expanded="B0..."
const targetedAsin = s => ((String(s || '').match(/\bB0[A-Z0-9]{8}\b/i) || [])[0] || '').toUpperCase();

module.exports = { adGroupAsins, targetedAsin };
