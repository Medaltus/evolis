/**
 * api/cron/sync-ads-detail-request.js
 * ADDED 2026-12-16 per Jaclyn — step 1 of 2 for the Amazon Ads DETAIL
 * reports: placement, daily ASIN (advertised product), purchased product.
 * Each carries orders next to clicks so PPC conversion rate (CVR) can be
 * calculated. See api/cron/_ads-detail-common.js for the sheet + tabs.
 *
 * Requests 4 DAILY reports (spCampaigns by placement, spAdvertisedProduct,
 * sdAdvertisedProduct, spPurchasedProduct) for the LAST 31 DAYS ending
 * yesterday — re-pulled every day because Amazon keeps crediting orders for
 * days after the click. Report IDs go in the sheet's _meta / _meta_hol tab;
 * sync-ads-detail-process.js picks them up.
 *
 * Params:
 *   ?account=hol            High On Love (default NewDerm)
 *   ?start=YYYY-MM-DD&end=  backfill a window instead (max 31 days per run;
 *                           Amazon keeps ~95 days of SP/SD report data)
 */

const { getAdToken } = require('../_spauth');
const { getAccount, brandsForAccount, metaTabFor, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows } = require('../config/_sheets_client');
const { sendCronFailureAlert } = require('../_alerts');
const { SHEET_ADS_DETAIL, META_HEADERS, REPORTS: DETAIL_REPORTS, adFetch, discoverProfileId } = require('./_ads-detail-common');

// CHANGED 2026-12-17: the handler is built by makeHandler() so the creative
// results / targeting pair (sync-ads-results-request.js) reuses it with its
// own report list and its own _meta_results tab. This file's behaviour is
// unchanged.
function makeHandler({ reports: REPORTS, metaBase = '_meta', cronName = 'sync-ads-detail-request', namePrefix = 'detail' }) {
return async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let account;
  try { account = getAccount(req); }
  catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const META_TAB = metaTabFor(account, metaBase);
  const CRON = cronLabel(cronName, account);
  if (!brandsForAccount(account).length) return res.status(200).json({ skipped: true, account, reason: 'no active brands' });

  let range;
  try { range = dateRange(req.query.start, req.query.end); }
  catch (err) { return res.status(400).json({ error: err.message }); }

  const now = new Date().toISOString();
  try {
    const token = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    const ids = {}, errors = {};
    for (let i = 0; i < REPORTS.length; i++) {
      if (i) await sleep(5000);
      const rep = REPORTS[i];
      const out = await requestReport(token, profileId, rep, range, namePrefix);
      if (out.id) ids[rep.label] = out.id; else errors[rep.label] = out.error;
    }
    if (!Object.keys(ids).length) {
      await sendCronFailureAlert(CRON, `Every report request failed: ${JSON.stringify(errors).slice(0, 800)}`);
      return res.status(500).json({ error: 'all report requests failed', errors });
    }

    const meta = [
      ['ad_profile_id', String(profileId), now],
      ['ad_start_date', range.start, now],
      ['ad_end_date', range.end, now],
      ['ad_status', 'REQUESTED', now],
      ...REPORTS.map(r => [`ad_report_id_${r.label}`, ids[r.label] || '', now]),
      ...REPORTS.map(r => [`ad_processed_${r.label}`, ids[r.label] ? 'false' : 'true', now]),
      ...REPORTS.map(r => [`ad_error_${r.label}`, errors[r.label] || '', now]),
    ];
    const tok = await ensureTab(SHEET_ADS_DETAIL, META_TAB, META_HEADERS);
    const existing = await readRows(SHEET_ADS_DETAIL, META_TAB).catch(() => []);
    const map = {};
    existing.forEach(r => { if (r.KEY) map[r.KEY] = [r.KEY, r.VALUE, r.UPDATED_AT]; });
    meta.forEach(r => { map[r[0]] = r; });
    await replaceRows(SHEET_ADS_DETAIL, META_TAB, META_HEADERS, Object.values(map), tok);

    if (Object.keys(errors).length) {
      await sendCronFailureAlert(CRON, `Some report requests failed (the rest continue): ${JSON.stringify(errors).slice(0, 800)}`);
    }
    return res.status(200).json({ account, range, reportIds: ids, errors });
  } catch (err) {
    await sendCronFailureAlert(CRON, err.message);
    return res.status(500).json({ error: err.message });
  }
};
}

module.exports = makeHandler({ reports: DETAIL_REPORTS });
module.exports.makeHandler = makeHandler;

async function requestReport(token, profileId, rep, range, namePrefix) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { status, body, text, retryAfter } = await adFetch('POST', '/reporting/reports', token, profileId, {
      name: `${namePrefix}_${rep.label}_${range.start}_${range.end}`,
      startDate: range.start, endDate: range.end,
      configuration: { adProduct: rep.adProduct, groupBy: rep.groupBy, columns: rep.columns,
        reportTypeId: rep.reportTypeId, timeUnit: 'DAILY', format: 'GZIP_JSON' },
    });
    if (body && body.reportId) return { id: body.reportId };
    const dup = String((body && body.detail) || '').match(/duplicate of\s*:\s*([a-f0-9-]+)/i);
    if (dup) return { id: dup[1] };
    if (status === 429 && attempt < 5) { await sleep((retryAfter || 2 ** attempt) * 1000); continue; }
    return { error: `${status}: ${String((body && (body.detail || body.message)) || text).slice(0, 300)}` };
  }
  return { error: 'throttled 5 times' };
}

// Last 31 days ending yesterday (Eastern), or an explicit window ≤ 31 days.
function dateRange(start, end) {
  const fmt = d => d.toISOString().slice(0, 10);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  const today = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  if (start || end) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '')) throw new Error('start and end must both be YYYY-MM-DD');
    const days = (Date.parse(end) - Date.parse(start)) / 864e5 + 1;
    if (days < 1 || days > 31) throw new Error('window must be 1–31 days');
    return { start, end };
  }
  const e = new Date(today); e.setUTCDate(e.getUTCDate() - 1);
  const s = new Date(e); s.setUTCDate(s.getUTCDate() - 30);
  return { start: fmt(s), end: fmt(e) };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
