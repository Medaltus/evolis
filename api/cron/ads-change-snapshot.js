/**
 * api/cron/ads-change-snapshot.js
 *
 * ADDED 2026-12-29 per Jaclyn — logs ad campaign changes every day straight
 * from the Amazon Ads API (no Helium 10 calls). Each run takes a snapshot of
 * every enabled / paused:
 *   Sponsored Products: campaigns (state, daily budget, placement bid
 *     adjustments), ad groups (default bid), keywords, product targets,
 *     negative keywords / negative product targets (ad group + campaign level)
 *   Sponsored Brands:   campaigns (state, budget), keywords, targets,
 *     negative keywords
 *   Sponsored Display:  campaigns (state, budget), targets, negative targets
 * compares it with the previous snapshot, and writes what changed to the
 * Advertising sheet's "ads_change_log" tab (source "Amazon Ads snapshot"):
 *   bid / budget / status / placement changes (old → new), and keywords,
 *   targets and negatives that were added or removed (removed = archived or
 *   deleted since the last snapshot).
 * The time on a change is the snapshot time: the change happened at some
 * point since the previous run (daily, so within a day).
 *
 * Keywords, targets, negatives and ad groups are tracked inside ENABLED
 * campaigns only (paused campaigns hold 100k+ keywords); campaign status,
 * budget and placement changes are tracked for every campaign.
 *
 * The PPC page's "Changes & Results" tab also reads the snapshot to list each
 * campaign's current keywords / targets / negatives (sp_adgroup rows carry the
 * ad group name in the target column).
 *
 * The snapshot itself lives in the same sheet, tab "ads_snapshot" (NewDerm)
 * / "ads_snapshot_hol" (High On Love), one row per entity. The first run for
 * an account only saves the snapshot (nothing to compare with yet). An entity
 * type whose list call fails is skipped in the diff for that run, so a failed
 * call never shows up as everything being "removed".
 *
 * GET (Authorization: Bearer CRON_SECRET)
 *   ?account=hol   High On Love (default NewDerm)
 *   ?dryRun=true   compute + return changes without writing anything
 */

const { getAdToken } = require('../_spauth');
const { getAccount, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows, updateRange } = require('../config/_sheets_client');
const sheets = require('../config/sheets');
const { sendCronFailureAlert } = require('../_alerts');
const { discoverProfileId } = require('./_ads-detail-common');
const { upsertChanges } = require('../_ads-change-log');

const AD_API = 'https://advertising-api.amazon.com';
// Names aren't stored (looked up from the live campaign / ad group lists at diff time) to keep the tab small.
const SNAP_HEADERS = ['key', 'kind', 'ad_type', 'campaign_id', 'adgroup_id', 'entity_id', 'target', 'match_type',
  'state', 'bid', 'budget', 'placement_top', 'placement_rest', 'placement_product'];
const ACCOUNT_LABEL = { newderm: 'NewDerm', hol: 'HighOnLove' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(method, path, token, profileId, { body, type, query } = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
    'Amazon-Advertising-API-Scope': String(profileId),
  };
  if (type) { headers['Content-Type'] = type; headers.Accept = type; }
  else if (body) headers['Content-Type'] = 'application/json';
  const qs = query ? '?' + new URLSearchParams(query).toString() : '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(`${AD_API}${path}${qs}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 429 || res.status >= 500) { await sleep((parseInt(res.headers.get('retry-after') || '', 10) || 2 ** attempt) * 1000); continue; }
    const text = await res.text();
    if (res.status !== 200 && res.status !== 207) throw new Error(`${path} ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
  throw new Error(`${path}: throttled`);
}

// v3 "list" endpoints (POST, nextToken paging)
async function listV3(token, profileId, path, type, listKey, extraBody = {}) {
  const out = []; let nextToken;
  do {
    const body = { maxResults: 1000, stateFilter: { include: ['ENABLED', 'PAUSED'] }, ...extraBody };
    if (nextToken) body.nextToken = nextToken;
    const r = await api('POST', path, token, profileId, { body, type });
    out.push(...((r && r[listKey]) || []));
    nextToken = r && r.nextToken;
  } while (nextToken);
  return out;
}
// legacy GET endpoints (startIndex / count paging)
async function listGet(token, profileId, path, query = {}) {
  const out = []; let start = 0; const count = 5000;
  for (;;) {
    const r = await api('GET', path, token, profileId, { query: { ...query, startIndex: start, count } });
    const arr = Array.isArray(r) ? r : [];
    out.push(...arr);
    if (arr.length < count) break;
    start += count;
  }
  return out;
}

const up = s => String(s || '').toUpperCase();
const exprText = e => {
  if (!e) return '';
  if (typeof e === 'string') return e;
  if (Array.isArray(e)) return e.map(exprText).filter(Boolean).join('; ');
  if (e.value !== undefined) {
    const v = Array.isArray(e.value) ? exprText(e.value) : (typeof e.value === 'object' ? exprText(e.value) : e.value);
    return e.type ? `${e.type}=${v}` : String(v);
  }
  return e.type || '';
};

async function snapshot(token, profileId) {
  const ents = [], ok = {}, errors = {};
  const run = async (kind, fn) => { try { await fn(); ok[kind] = true; } catch (e) { errors[kind] = e.message; } };
  const camp = {}, ag = {};

  // ── Sponsored Products ──
  await run('sp_campaign', async () => {
    const rows = await listV3(token, profileId, '/sp/campaigns/list', 'application/vnd.spCampaign.v3+json', 'campaigns');
    rows.forEach(c => {
      camp[c.campaignId] = c.name;
      const pb = {}; ((c.dynamicBidding && c.dynamicBidding.placementBidding) || []).forEach(p => { pb[p.placement] = p.percentage; });
      ents.push({ kind: 'sp_campaign', ad_type: 'SP', campaign_id: c.campaignId, entity_id: c.campaignId, state: up(c.state), match_type: up(c.targetingType), // match_type = AUTO / MANUAL targeting (2026-12-30, read by the PPC page)
        budget: c.budget && c.budget.budget, placement_top: pb.PLACEMENT_TOP ?? '', placement_rest: pb.PLACEMENT_REST_OF_SEARCH ?? '', placement_product: pb.PLACEMENT_PRODUCT_PAGE ?? '' });
    });
  });
  await run('sp_adgroup', async () => {
    const rows = await listV3(token, profileId, '/sp/adGroups/list', 'application/vnd.spAdGroup.v3+json', 'adGroups');
    rows.forEach(g => { ag[g.adGroupId] = g.name; ents.push({ kind: 'sp_adgroup', ad_type: 'SP', campaign_id: g.campaignId, adgroup_id: g.adGroupId, entity_id: g.adGroupId, target: g.name, state: up(g.state), bid: g.defaultBid }); }); // target = ad group name (2026-12-29: read by the PPC Changes & Results targets view)
  });
  await run('sp_keyword', async () => {
    const rows = await listV3(token, profileId, '/sp/keywords/list', 'application/vnd.spKeyword.v3+json', 'keywords');
    rows.forEach(k => ents.push({ kind: 'sp_keyword', ad_type: 'SP', campaign_id: k.campaignId, adgroup_id: k.adGroupId, entity_id: k.keywordId, target: k.keywordText, match_type: up(k.matchType), state: up(k.state), bid: k.bid }));
  });
  await run('sp_target', async () => {
    const rows = await listV3(token, profileId, '/sp/targets/list', 'application/vnd.spTargetingClause.v3+json', 'targetingClauses');
    rows.forEach(t => ents.push({ kind: 'sp_target', ad_type: 'SP', campaign_id: t.campaignId, adgroup_id: t.adGroupId, entity_id: t.targetId, target: exprText(t.resolvedExpression || t.expression), match_type: up(t.expressionType), state: up(t.state), bid: t.bid }));
  });
  await run('sp_negative_keyword', async () => {
    const rows = await listV3(token, profileId, '/sp/negativeKeywords/list', 'application/vnd.spNegativeKeyword.v3+json', 'negativeKeywords');
    rows.forEach(k => ents.push({ kind: 'sp_negative_keyword', ad_type: 'SP', campaign_id: k.campaignId, adgroup_id: k.adGroupId, entity_id: k.keywordId, target: k.keywordText, match_type: up(k.matchType), state: up(k.state) }));
  });
  await run('sp_campaign_negative_keyword', async () => {
    const rows = await listV3(token, profileId, '/sp/campaignNegativeKeywords/list', 'application/vnd.spCampaignNegativeKeyword.v3+json', 'campaignNegativeKeywords');
    rows.forEach(k => ents.push({ kind: 'sp_campaign_negative_keyword', ad_type: 'SP', campaign_id: k.campaignId, entity_id: k.keywordId, target: k.keywordText, match_type: up(k.matchType), state: up(k.state) }));
  });
  await run('sp_negative_target', async () => {
    const rows = await listV3(token, profileId, '/sp/negativeTargets/list', 'application/vnd.spNegativeTargetingClause.v3+json', 'negativeTargetingClauses');
    rows.forEach(t => ents.push({ kind: 'sp_negative_target', ad_type: 'SP', campaign_id: t.campaignId, adgroup_id: t.adGroupId, entity_id: t.targetId, target: exprText(t.resolvedExpression || t.expression), state: up(t.state) }));
  });

  // ── Sponsored Brands ──
  await run('sb_campaign', async () => {
    const out = []; let nextToken;
    do {
      const body = { maxResults: 100, stateFilter: { include: ['ENABLED', 'PAUSED'] } };
      if (nextToken) body.nextToken = nextToken;
      const r = await api('POST', '/sb/v4/campaigns/list', token, profileId, { body, type: 'application/vnd.sbcampaignresource.v4+json' });
      out.push(...((r && r.campaigns) || [])); nextToken = r && r.nextToken;
    } while (nextToken);
    out.forEach(c => { camp[c.campaignId] = c.name; ents.push({ kind: 'sb_campaign', ad_type: 'SB', campaign_id: c.campaignId, entity_id: c.campaignId, state: up(c.state), budget: c.budget }); });
  });
  await run('sb_keyword', async () => {
    const rows = await listGet(token, profileId, '/sb/keywords', { stateFilter: 'enabled,paused' });
    rows.forEach(k => ents.push({ kind: 'sb_keyword', ad_type: 'SB', campaign_id: k.campaignId, adgroup_id: k.adGroupId, entity_id: k.keywordId, target: k.keywordText, match_type: up(k.matchType), state: up(k.state), bid: k.bid }));
  });
  await run('sb_target', async () => {
    const out = []; let nextToken;
    do {
      const body = { maxResults: 5000, filters: [{ filterType: 'TARGETING_STATE', values: ['enabled', 'paused'] }] };
      if (nextToken) body.nextToken = nextToken;
      const r = await api('POST', '/sb/targets/list', token, profileId, { body });
      out.push(...((r && r.targets) || [])); nextToken = r && r.nextToken;
    } while (nextToken);
    out.forEach(t => ents.push({ kind: 'sb_target', ad_type: 'SB', campaign_id: t.campaignId, adgroup_id: t.adGroupId, entity_id: t.targetId, target: exprText(t.expressions), state: up(t.state), bid: t.bid }));
  });
  await run('sb_negative_keyword', async () => {
    const rows = await listGet(token, profileId, '/sb/negativeKeywords', { stateFilter: 'enabled' });
    rows.forEach(k => ents.push({ kind: 'sb_negative_keyword', ad_type: 'SB', campaign_id: k.campaignId, adgroup_id: k.adGroupId, entity_id: k.keywordId, target: k.keywordText, match_type: up(k.matchType), state: up(k.state) }));
  });

  // ── Sponsored Display ──
  await run('sd_campaign', async () => {
    const rows = await listGet(token, profileId, '/sd/campaigns', { stateFilter: 'enabled,paused' });
    rows.forEach(c => { camp[c.campaignId] = c.name; ents.push({ kind: 'sd_campaign', ad_type: 'SD', campaign_id: c.campaignId, entity_id: c.campaignId, state: up(c.state), budget: c.budget }); });
  });
  await run('sd_target', async () => {
    const rows = await listGet(token, profileId, '/sd/targets', { stateFilter: 'enabled,paused' });
    rows.forEach(t => ents.push({ kind: 'sd_target', ad_type: 'SD', campaign_id: t.campaignId, adgroup_id: t.adGroupId, entity_id: t.targetId, target: exprText(t.resolvedExpression || t.expression), state: up(t.state), bid: t.bid }));
  });
  await run('sd_negative_target', async () => {
    const rows = await listGet(token, profileId, '/sd/negativeTargets', { stateFilter: 'enabled' });
    rows.forEach(t => ents.push({ kind: 'sd_negative_target', ad_type: 'SD', campaign_id: t.campaignId, adgroup_id: t.adGroupId, entity_id: t.targetId, target: exprText(t.resolvedExpression || t.expression), state: up(t.state) }));
  });

  // Keywords / targets / negatives / ad groups are only tracked inside ENABLED
  // campaigns (NewDerm has 800+ paused campaigns and 100k+ keywords in them);
  // campaigns themselves are always tracked so pausing / enabling is logged.
  const enabled = new Set(ents.filter(e => /_campaign$/.test(e.kind) && e.state === 'ENABLED').map(e => String(e.campaign_id)));
  const kept = ents.filter(e => /_campaign$/.test(e.kind) || enabled.has(String(e.campaign_id)));
  kept.forEach(e => { e.key = `${e.kind}|${e.entity_id}`; });
  return { ents: kept, ok, errors, camp, ag, enabled };
}

const num = v => (v === '' || v == null || isNaN(Number(v))) ? null : Number(v);
const ADDED_TYPE = k => /negative/.test(k) ? 'negative_added' : /keyword/.test(k) ? 'keyword_added' : /target/.test(k) ? 'target_added' : /campaign/.test(k) ? 'campaign_created' : 'adgroup_created';
const REMOVED_TYPE = k => /negative/.test(k) ? 'negative_removed' : /keyword/.test(k) ? 'keyword_removed' : /target/.test(k) ? 'target_removed' : /campaign/.test(k) ? 'campaign_archived' : 'adgroup_archived';

function diff(prev, cur, okKinds, ctx) {
  const changes = [];
  const isCamp = k => /_campaign$/.test(k);
  // Child rows only compare when their campaign was enabled in BOTH snapshots
  // (otherwise pausing / re-enabling a campaign would look like every keyword was removed / added).
  const enabledPrev = new Set(prev.filter(r => isCamp(r.kind) && r.state === 'ENABLED').map(r => String(r.campaign_id)));
  const enabledNow = ctx.enabled;
  const both = id => enabledPrev.has(String(id)) && enabledNow.has(String(id));
  const nameOf = e => { e.campaign_name = ctx.camp[e.campaign_id] || ''; e.adgroup_name = e.adgroup_id ? (ctx.ag[e.adgroup_id] || '') : ''; return e; };
  const prevBy = new Map(prev.map(r => [r.key, r]));
  const curBy = new Map(cur.map(r => [r.key, r]));
  const base = (e, change_type, field, oldV, newV) => {
    const o = num(oldV), n = num(newV);
    return {
      change_id: `${ctx.date}|${e.key}|${field}`, changed_at: ctx.now, account: ctx.account, profile_id: String(ctx.profileId),
      change_type, field, campaign_id: String(e.campaign_id || ''), campaign_name: e.campaign_name || '', campaign_type: e.ad_type,
      campaign_state: '', adgroup_id: String(e.adgroup_id || ''), adgroup_name: e.adgroup_name || '', target: e.target || '',
      entity_type: e.kind, match_type: e.match_type || '', entity_id: String(e.entity_id || ''),
      old_value: oldV ?? '', new_value: newV ?? '', change: (o != null && n != null) ? Math.round((n - o) * 100) / 100 : '',
      changed_by: 'Amazon Ads (detected by daily snapshot)', source: 'Amazon Ads snapshot',
    };
  };
  for (const [k, e] of curBy) {
    if (!okKinds[e.kind]) continue;
    if (!isCamp(e.kind) && !both(e.campaign_id)) continue;
    nameOf(e);
    const p = prevBy.get(k);
    if (!p) { changes.push(base(e, ADDED_TYPE(e.kind), 'Added', '', e.bid ?? e.state)); continue; }
    if (String(p.state) !== String(e.state)) changes.push(base(e, /campaign/.test(e.kind) ? 'status' : 'target_status', 'Status', p.state, e.state));
    if (num(p.bid) !== num(e.bid) && (num(p.bid) != null || num(e.bid) != null)) changes.push(base(e, 'bid', 'Bid', p.bid, e.bid));
    if (num(p.budget) !== num(e.budget) && (num(p.budget) != null || num(e.budget) != null)) changes.push(base(e, 'budget', 'Budget', p.budget, e.budget));
    [['placement_top', 'Top of Search'], ['placement_rest', 'Rest of Search'], ['placement_product', 'Product Pages']].forEach(([f, label]) => {
      if (num(p[f]) !== num(e[f]) && (num(p[f]) != null || num(e[f]) != null)) changes.push(base(e, 'placement', label, p[f], e[f]));
    });
  }
  for (const [k, p] of prevBy) {
    if (!okKinds[p.kind] || curBy.has(k)) continue;
    if (!isCamp(p.kind) && !both(p.campaign_id)) continue;
    nameOf(p);
    changes.push(base(p, REMOVED_TYPE(p.kind), 'Removed', p.bid ?? p.state, 'Archived / removed'));
  }
  return changes;
}

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  let account;
  try { account = getAccount(req); } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const CRON = cronLabel('ads-change-snapshot', account);
  const dryRun = String(req.query.dryRun || '') === 'true';
  const SNAP_TAB = account === 'newderm' ? 'ads_snapshot' : `ads_snapshot_${account}`;
  const now = new Date().toISOString();
  try {
    const token = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    const { ents, ok, errors, camp, ag, enabled } = await snapshot(token, profileId);
    const tok = await ensureTab(sheets.advertising, SNAP_TAB, SNAP_HEADERS);
    let prev = (await readRows(sheets.advertising, SNAP_TAB).catch(() => [])) || [];
    // 2026-12-29: if the header row doesn't match the stored rows (e.g. after a
    // column change), don't diff against garbled data — start over from today.
    const valid = prev.filter(r => r.key && r.key === `${r.kind}|${r.entity_id}`);
    if (prev.length && valid.length < prev.length * 0.9) prev = [];
    const ctx = { account: ACCOUNT_LABEL[account] || account, profileId, now, date: now.slice(0, 10), camp, ag, enabled };
    const changes = prev.length ? diff(prev, ents, ok, ctx) : [];
    const summary = changes.reduce((m, c) => { m[c.change_type] = (m[c.change_type] || 0) + 1; return m; }, {});
    const byKind = ents.reduce((m, e) => { m[e.kind] = (m[e.kind] || 0) + 1; return m; }, {});
    if (dryRun) return res.status(200).json({ dryRun: true, account, entities: ents.length, byKind, ok: Object.keys(ok), errors, firstRun: !prev.length, changes: changes.length, summary, sample: changes.slice(0, 10) });

    let logged = { added: 0 };
    if (changes.length) logged = await upsertChanges(changes);
    // New snapshot: kinds that failed this run keep yesterday's rows so tomorrow still compares fairly.
    const keepPrev = prev.filter(r => !ok[r.kind]);
    const rows = [...ents, ...keepPrev];
    // Always (re)write the header row so it matches the columns below (old wider headers are blanked).
    await updateRange(sheets.advertising, `${SNAP_TAB}!A1:Z1`, [[...SNAP_HEADERS, ...Array(26 - SNAP_HEADERS.length).fill('')]], tok);
    await replaceRows(sheets.advertising, SNAP_TAB, SNAP_HEADERS, rows.map(r => SNAP_HEADERS.map(h => r[h] ?? '')), tok);
    if (Object.keys(errors).length) await sendCronFailureAlert(CRON, `Some ad lists failed (skipped in today's diff): ${Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join(' | ').slice(0, 900)}`).catch(() => {});
    return res.status(200).json({ ok: true, account, entities: ents.length, firstRun: !prev.length, changes: changes.length, summary, logged: logged.added, errors });
  } catch (err) {
    console.error(`[${CRON}]`, err);
    await sendCronFailureAlert(CRON, err.message).catch(() => {});
    return res.status(500).json({ error: err.message });
  }
};
