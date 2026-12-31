/**
 * api/cron/ads-change-history.js (in cron/ for the 300s limit; no schedule — run once by hand)
 *
 * ADDED 2026-12-31 per Jaclyn — pulls keyword / product-target / negative
 * keyword change history straight from the Amazon Ads API (POST /history)
 * instead of Helium 10, which only logs keyword and negative changes made
 * inside Helium 10. Writes to the same "ads_change_log" tab the PPC
 * Changes & Results page reads (source "Amazon Ads history").
 *
 * Amazon's limits: 90 days back, Sponsored Products + Sponsored Brands only,
 * and it doesn't say who made a change.
 *
 * Imported: keywords / targets / negatives added (CREATED) and turned on, off
 * or removed (STATUS). Bid changes are skipped: Helium 10 (through Dec 29) and
 * the daily ads-change-snapshot cron (from Dec 30) already log those.
 * Events on/after ?until (default 2026-12-30, when the daily snapshot started
 * diffing keywords and negatives) are skipped so nothing is logged twice.
 *
 * GET/POST (Authorization: Bearer CRON_SECRET)
 *   ?account=hol       High On Love (default NewDerm)
 *   ?dryRun=true       count and preview, don't write
 *   ?until=YYYY-MM-DD  skip events on/after this date (default 2026-12-30)
 *   ?probe=1&type=X    raw first page for one entity type
 */

const { getAdToken } = require('../_spauth');
const { getAccount } = require('../_account');
const { discoverProfileId } = require('./_ads-detail-common');
const { upsertChanges } = require('../_ads-change-log');

const AD_API = 'https://advertising-api.amazon.com';
const ACCOUNT_LABEL = { newderm: 'NewDerm', hol: 'HighOnLove' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function call(method, path, token, profileId, body, type) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
    'Amazon-Advertising-API-Scope': String(profileId),
    'Content-Type': type || 'application/json',
    Accept: type || 'application/json',
  };
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${AD_API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 429 || res.status >= 500) { await sleep((parseInt(res.headers.get('retry-after') || '', 10) || 3 * 2 ** attempt) * 1000); continue; }
    const text = await res.text();
    if (res.status !== 200 && res.status !== 207) throw new Error(`${path} ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }
  throw new Error(`${path}: throttled`);
}

// Every event of one entity type in the window (nextToken paging; Amazon allows ~7 calls / 12s)
// filters limits Amazon to the change kinds we import (no bid events), which keeps it to a few pages.
async function allEvents(token, profileId, type, fromDate, toDate, filters) {
  const out = []; let nextToken;
  for (let page = 0; page < 200; page++) {
    const spec = { parents: [{ useProfileIdAdvertiser: true }] };
    if (filters) spec.filters = filters;
    const body = { fromDate, toDate, eventTypes: { [type]: spec }, count: 200, sort: { key: 'DATE', direction: 'DESC' } };
    if (nextToken) body.nextToken = nextToken;
    const r = await call('POST', '/history', token, profileId, body);
    const ev = (r && r.events) || [];
    out.push(...ev);
    nextToken = r && r.nextToken;
    if (!nextToken || !ev.length) break;
    await sleep(2500);
  }
  return out;
}

// Campaign id → { name, type } for SP and SB, archived included
async function campaignNames(token, profileId) {
  const map = {};
  const pull = async (path, mediaType, key, adType) => {
    let nextToken;
    do {
      const body = { maxResults: adType === 'sponsoredBrands' ? 100 : 1000, stateFilter: { include: ['ENABLED', 'PAUSED', 'ARCHIVED'] } };
      if (nextToken) body.nextToken = nextToken;
      const r = await call('POST', path, token, profileId, body, mediaType);
      ((r && r[key]) || []).forEach(c => { map[String(c.campaignId)] = { name: c.name, type: adType, state: String(c.state || '').toLowerCase() }; });
      nextToken = r && r.nextToken;
    } while (nextToken);
  };
  await pull('/sp/campaigns/list', 'application/vnd.spCampaign.v3+json', 'campaigns', 'sponsoredProducts').catch(e => console.warn('[ads-change-history] sp campaigns', e.message));
  await pull('/sb/v4/campaigns/list', 'application/vnd.sbcampaignresource.v4+json', 'campaigns', 'sponsoredBrands').catch(e => console.warn('[ads-change-history] sb campaigns', e.message));
  return map;
}

const MATCH = t => {
  const s = String(t || '').toUpperCase();
  return /EXACT/.test(s) ? 'exact' : /PHRASE/.test(s) ? 'phrase' : /BROAD/.test(s) ? 'broad' : s === 'PREDEFINED' ? 'auto' : s ? s.toLowerCase() : '';
};
const KIND = e => e.entityType === 'NEGATIVE_KEYWORD' ? 'negative' : e.entityType === 'PRODUCT_TARGETING' ? 'target' : 'keyword';

function toRow(e, account, profileId, camps) {
  const ct = String(e.changeType || '').toUpperCase();
  if (ct !== 'CREATED' && ct !== 'STATUS') return null;
  const kind = KIND(e), m = e.metadata || {}, c = camps[String(m.campaignId)] || {};
  const nv = String(e.newValue == null ? '' : e.newValue).toUpperCase();
  const change_type = ct === 'CREATED' ? `${kind}_added` : nv === 'ARCHIVED' ? `${kind}_removed` : `${kind}_status`;
  const changed_at = new Date(Number(e.timestamp)).toISOString().slice(0, 19);
  return {
    change_id: `${e.entityId}|${ct}|${e.timestamp}`,
    changed_at, account: ACCOUNT_LABEL[account] || account, profile_id: String(profileId),
    change_type, field: ct === 'CREATED' ? 'Added' : 'Status',
    campaign_id: String(m.campaignId || ''), campaign_name: c.name || '', campaign_type: c.type || '', campaign_state: c.state || '',
    adgroup_id: String(m.adGroupId || ''), adgroup_name: '',
    target: m.keyword || m.keywordText || (m.productTargetingType === 'PREDEFINED' ? 'Auto targeting group' : (m.expression ? JSON.stringify(m.expression) : '')),
    entity_type: kind === 'target' ? 'pat' : 'keyword',
    match_type: MATCH(m.keywordType || m.negativeTargetingType || m.productTargetingType),
    entity_id: String(e.entityId || ''),
    old_value: e.previousValue == null || e.previousValue === 'null' ? '' : String(e.previousValue),
    new_value: ct === 'CREATED' ? 'Added' : String(e.newValue == null ? '' : e.newValue),
    change: '', changed_by: 'Amazon history (who not recorded)', source: 'Amazon Ads history',
  };
}

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  let account;
  try { account = getAccount(req); } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  try {
    const token = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    const toDate = Date.now() - 60000, fromDate = toDate - 89 * 86400000;
    if (req.query.probe) {
      const type = String(req.query.type || 'KEYWORD');
      const spec = { parents: [{ useProfileIdAdvertiser: true }] };
      if (req.query.filters) spec.filters = String(req.query.filters).split(',');
      const r = await call('POST', '/history', token, profileId, { fromDate, toDate, eventTypes: { [type]: spec }, count: 200 });
      return res.status(200).json({ ok: true, account, sample: r });
    }
    const until = String(req.query.until || '2026-12-30');
    const dryRun = String(req.query.dryRun || '') === 'true';
    // KEYWORD also returns product-target events; NEGATIVE_KEYWORD covers negatives
    const F = ['STATUS']; // Amazon's STATUS filter returns both CREATED and STATUS events
    const ev = [...await allEvents(token, profileId, 'KEYWORD', fromDate, toDate, F), ...await allEvents(token, profileId, 'PRODUCT_TARGETING', fromDate, toDate, F), ...await allEvents(token, profileId, 'NEGATIVE_KEYWORD', fromDate, toDate, F)];
    const camps = await campaignNames(token, profileId);
    const seen = new Set(), rows = [];
    const raw = {};
    for (const e of ev) {
      const k = e.entityType + '|' + e.changeType; raw[k] = (raw[k] || 0) + 1;
      const r = toRow(e, account, profileId, camps);
      if (!r || r.changed_at.slice(0, 10) >= until || seen.has(r.change_id)) continue;
      seen.add(r.change_id); rows.push(r);
    }
    const byType = rows.reduce((m, r) => { m[r.change_type] = (m[r.change_type] || 0) + 1; return m; }, {});
    const oldest = rows.reduce((m, r) => (!m || r.changed_at < m ? r.changed_at : m), '');
    if (dryRun) return res.status(200).json({ ok: true, dryRun, account, events: ev.length, raw, rows: rows.length, byType, oldest, sample: rows.slice(0, 3), noName: rows.filter(r => !r.campaign_name).length });
    const out = rows.length ? await upsertChanges(rows) : { added: 0 };
    return res.status(200).json({ ok: true, account, events: ev.length, rows: rows.length, byType, oldest, ...out });
  } catch (err) {
    console.error('[ads-change-history]', err);
    return res.status(500).json({ error: err.message });
  }
};
