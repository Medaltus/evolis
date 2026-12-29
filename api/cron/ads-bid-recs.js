/**
 * api/cron/ads-bid-recs.js
 *
 * ADDED 2026-12-29 per Jaclyn — Amazon's suggested bids for every Sponsored
 * Products keyword / product target in enabled campaigns, so the PPC page's
 * "Changes & Results → What this campaign targets" list can show the
 * suggested bid and range next to our current bid.
 *
 * Source: Amazon Ads API theme-based bid recommendations
 *   POST /sp/targets/bid/recommendations  (BIDS_FOR_EXISTING_AD_GROUP)
 * one call per ad group, up to 100 targets each. Targets come from the daily
 * snapshot (api/cron/ads-change-snapshot.js → "ads_snapshot" /
 * "ads_snapshot_hol"), so this runs after it. No Helium 10 calls.
 *
 * Writes the Advertising sheet tab "ads_bid_recs" (NewDerm) /
 * "ads_bid_recs_hol" (High On Love):
 *   entity_id, kind, campaign_id, adgroup_id, expression, bid_low,
 *   bid_suggested, bid_high, updated_at
 * Ad groups are refreshed oldest-first within a time budget; any not reached
 * keep their last suggestion and are picked up on the next run.
 * Category targets and Sponsored Brands / Display aren't covered.
 *
 * GET (Authorization: Bearer CRON_SECRET)
 *   ?account=hol      High On Love (default NewDerm)
 *   ?dryRun=true      call the API for one ad group and return the raw result
 */

const { getAdToken } = require('../_spauth');
const { getAccount, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows, updateRange } = require('../config/_sheets_client');
const sheets = require('../config/sheets');
const { sendCronFailureAlert } = require('../_alerts');
const { discoverProfileId } = require('./_ads-detail-common');

const AD_API = 'https://advertising-api.amazon.com';
const TYPE = 'application/vnd.spthemebasedbidrecommendation.v5+json';
const HEADERS = ['entity_id', 'kind', 'campaign_id', 'adgroup_id', 'expression', 'bid_low', 'bid_suggested', 'bid_high', 'updated_at'];
const TIME_BUDGET_MS = 240000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// snapshot row → { type, value } for the recommendations API (null = not supported)
function toExpression(r) {
  const m = String(r.match_type || '').toUpperCase(), t = String(r.target || '');
  if (r.kind === 'sp_keyword') {
    const type = m === 'EXACT' ? 'KEYWORD_EXACT_MATCH' : m === 'PHRASE' ? 'KEYWORD_PHRASE_MATCH' : m === 'BROAD' ? 'KEYWORD_BROAD_MATCH' : null;
    return type && t ? { type, value: t } : null;
  }
  if (r.kind === 'sp_target') {
    const asin = t.match(/(?:ASIN_SAME_AS|asinSameAs)=([A-Z0-9]{10})/i);
    if (asin) return { type: 'PAT_ASIN', value: asin[1].toUpperCase() };
    if (/QUERY_HIGH_REL_MATCHES|queryHighRelMatches|close-match/i.test(t)) return { type: 'CLOSE_MATCH' };
    if (/QUERY_BROAD_REL_MATCHES|queryBroadRelMatches|loose-match/i.test(t)) return { type: 'LOOSE_MATCH' };
    if (/ASIN_SUBSTITUTE_RELATED|asinSubstituteRelated|substitutes/i.test(t)) return { type: 'SUBSTITUTES' };
    if (/ASIN_ACCESSORY_RELATED|asinAccessoryRelated|complements/i.test(t)) return { type: 'COMPLEMENTS' };
  }
  return null;
}
const exprKey = e => `${e.type}|${String(e.value || '').toLowerCase()}`;

async function recommend(token, profileId, campaignId, adGroupId, expressions) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
    'Amazon-Advertising-API-Scope': String(profileId),
    'Content-Type': TYPE, Accept: TYPE,
  };
  const body = JSON.stringify({ recommendationType: 'BIDS_FOR_EXISTING_AD_GROUP', campaignId: String(campaignId), adGroupId: String(adGroupId), targetingExpressions: expressions });
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`${AD_API}/sp/targets/bid/recommendations`, { method: 'POST', headers, body });
    if (res.status === 429 || res.status >= 500) { await sleep((parseInt(res.headers.get('retry-after') || '', 10) || 2 ** attempt) * 1000); continue; }
    const text = await res.text();
    if (res.status !== 200 && res.status !== 207) throw new Error(`bid recs ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
  throw new Error('bid recs: throttled');
}

// Pull { exprKey → [low, suggested, high] } out of a response (first theme wins).
function parseRecs(json) {
  const out = {};
  const themes = (json && (json.bidRecommendations || json.bidRecommendationsForTargetingExpressions && [json])) || [];
  for (const th of themes) {
    for (const x of (th.bidRecommendationsForTargetingExpressions || [])) {
      const e = x.targetingExpression || {}; const k = exprKey(e);
      if (out[k]) continue;
      const vals = (x.bidValues || []).map(v => Number(v.suggestedBid)).filter(v => !isNaN(v));
      if (vals.length) out[k] = vals.length >= 3 ? [vals[0], vals[1], vals[2]] : [vals[0], vals[0], vals[vals.length - 1]];
    }
  }
  return out;
}

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  let account;
  try { account = getAccount(req); } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const CRON = cronLabel('ads-bid-recs', account);
  const dryRun = String(req.query.dryRun || '') === 'true';
  const SNAP_TAB = account === 'newderm' ? 'ads_snapshot' : `ads_snapshot_${account}`;
  const RECS_TAB = account === 'newderm' ? 'ads_bid_recs' : `ads_bid_recs_${account}`;
  const started = Date.now(), now = new Date().toISOString();
  try {
    const token = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    const snap = (await readRows(sheets.advertising, SNAP_TAB).catch(() => [])) || [];
    // group supported targets by ad group
    const groups = {};
    snap.forEach(r => {
      if (r.kind !== 'sp_keyword' && r.kind !== 'sp_target') return;
      if (String(r.state).toUpperCase() === 'ARCHIVED') return;
      const e = toExpression(r); if (!e) return;
      const g = groups[r.adgroup_id] = groups[r.adgroup_id] || { campaign_id: r.campaign_id, adgroup_id: r.adgroup_id, items: [] };
      g.items.push({ r, e });
    });
    const tok = await ensureTab(sheets.advertising, RECS_TAB, HEADERS);
    const prev = (await readRows(sheets.advertising, RECS_TAB).catch(() => [])) || [];
    const prevBy = new Map(prev.filter(r => r.entity_id).map(r => [String(r.entity_id), r]));
    const lastUpdated = gid => { let t = ''; for (const r of prev) if (String(r.adgroup_id) === String(gid) && r.updated_at > t) t = r.updated_at; return t; };
    const order = Object.values(groups).sort((a, b) => lastUpdated(a.adgroup_id).localeCompare(lastUpdated(b.adgroup_id)));

    if (dryRun) {
      const g = order[0]; if (!g) return res.status(200).json({ dryRun: true, adGroups: 0 });
      const exprs = g.items.slice(0, 100).map(x => x.e);
      const json = await recommend(token, profileId, g.campaign_id, g.adgroup_id, exprs);
      return res.status(200).json({ dryRun: true, adGroups: order.length, targets: order.reduce((t, x) => t + x.items.length, 0), sample: { adgroup_id: g.adgroup_id, sent: exprs.slice(0, 5), parsed: Object.entries(parseRecs(json)).slice(0, 5), raw: JSON.stringify(json).slice(0, 1500) } });
    }

    const fresh = new Map(); let done = 0, failed = 0, errors = [];
    for (const g of order) {
      if (Date.now() - started > TIME_BUDGET_MS) break;
      for (let i = 0; i < g.items.length; i += 100) {
        const chunk = g.items.slice(i, i + 100);
        try {
          const recs = parseRecs(await recommend(token, profileId, g.campaign_id, g.adgroup_id, chunk.map(x => x.e)));
          chunk.forEach(({ r, e }) => {
            const v = recs[exprKey(e)];
            fresh.set(String(r.entity_id), { entity_id: r.entity_id, kind: r.kind, campaign_id: r.campaign_id, adgroup_id: r.adgroup_id, expression: `${e.type}${e.value ? ' ' + e.value : ''}`,
              bid_low: v ? v[0] : '', bid_suggested: v ? v[1] : '', bid_high: v ? v[2] : '', updated_at: now });
          });
        } catch (e) { failed++; if (errors.length < 5) errors.push(`${g.adgroup_id}: ${e.message}`); }
      }
      done++;
    }
    // keep last suggestion for targets not refreshed this run (only if still in the snapshot)
    const live = new Set(Object.values(groups).flatMap(g => g.items.map(x => String(x.r.entity_id))));
    const rows = [...fresh.values()];
    for (const [id, r] of prevBy) if (!fresh.has(id) && live.has(id)) rows.push(r);
    await updateRange(sheets.advertising, `${RECS_TAB}!A1:Z1`, [[...HEADERS, ...Array(26 - HEADERS.length).fill('')]], tok);
    await replaceRows(sheets.advertising, RECS_TAB, HEADERS, rows.map(r => HEADERS.map(h => r[h] ?? '')), tok);
    if (failed && failed >= done) await sendCronFailureAlert(CRON, `Bid recommendations failed for ${failed} ad group batches: ${errors.join(' | ')}`).catch(() => {});
    return res.status(200).json({ ok: true, account, adGroups: order.length, refreshed: done, targetsRefreshed: fresh.size, withSuggestion: [...fresh.values()].filter(r => r.bid_suggested !== '').length, failed, errors, totalRows: rows.length });
  } catch (err) {
    console.error(`[${CRON}]`, err);
    await sendCronFailureAlert(CRON, err.message).catch(() => {});
    return res.status(500).json({ error: err.message });
  }
};
