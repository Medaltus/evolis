/**
 * api/cron/sync-ads-detail-process.js
 * ADDED 2026-12-16 per Jaclyn — step 2 of 2 for the Amazon Ads DETAIL
 * reports (placement, daily ASIN, purchased product; see
 * api/cron/_ads-detail-common.js). Checks the reports sync-ads-detail-request
 * asked for; each one that's ready is downloaded and written to its
 * "<brand> placement" / "<brand> asin" / "<brand> purchased" tabs.
 *
 * Each write REPLACES that report's date window (and ad type) in the tab, so
 * re-pulling the last 31 days every day updates late-credited orders without
 * duplicating rows. Rows older than 400 days are trimmed.
 *
 * Brand = campaign name (same matching as the search-terms cron); High On
 * Love's own ad profile maps every campaign to high-on-love. Rows whose
 * campaign doesn't match a brand are counted in `unmatched`, not written.
 *
 * Schedule a few runs after the request (reports take minutes to build).
 * A report not ready yet is simply checked again next run. Stops early when
 * near Vercel's time limit — the next run finishes the rest.
 * Params: ?account=hol, ?force=true (re-check even if marked PROCESSED)
 */

const { getAdToken } = require('../_spauth');
const { getAccount, brandsForAccount, metaTabFor, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows } = require('../config/_sheets_client');
const { sendCronFailureAlert } = require('../_alerts');
const { identifyBrand } = require('./sync-ad-search-terms-process');
const { SHEET_ADS_DETAIL, META_HEADERS, RETAIN_DAYS, HEADERS, REPORTS: DETAIL_REPORTS, toSheetRow, adFetch, downloadReport, creativeLookup } = require('./_ads-detail-common');

const TIME_BUDGET_MS = 230_000;

// CHANGED 2026-12-17: built by makeHandler() so sync-ads-results-process.js
// reuses it with its own report list and _meta_results tab. Behaviour for the
// detail reports is unchanged.
function makeHandler({ reports: REPORTS, metaBase = '_meta', cronName = 'sync-ads-detail-process' }) {
return async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const started = Date.now();
  let account;
  try { account = getAccount(req); }
  catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const META_TAB = metaTabFor(account, metaBase);
  const CRON = cronLabel(cronName, account);
  const accountBrands = brandsForAccount(account);
  if (!accountBrands.length) return res.status(200).json({ skipped: true, account });
  const allowed = new Set(accountBrands.map(b => b.tabName));
  const matchBrand = accountBrands.length === 1 ? (() => accountBrands[0].tabName) : identifyBrand;

  let meta = {};
  try { (await readRows(SHEET_ADS_DETAIL, META_TAB)).forEach(r => { if (r.KEY) meta[r.KEY] = r.VALUE; }); }
  catch (err) {
    await sendCronFailureAlert(CRON, err.message, { Stage: 'reading _meta' });
    return res.status(500).json({ error: err.message });
  }
  if (!REPORTS.some(r => meta[`ad_report_id_${r.label}`])) return res.status(200).json({ message: 'nothing requested yet' });
  if (meta.ad_status === 'PROCESSED' && req.query.force !== 'true') return res.status(200).json({ message: 'already processed' });

  const range = { start: meta.ad_start_date, end: meta.ad_end_date };
  const profileId = meta.ad_profile_id;
  const now = new Date().toISOString();
  const token = await getAdToken();
  const updates = {};
  const results = [];
  const failures = [];

  for (const rep of REPORTS) {
    const id = meta[`ad_report_id_${rep.label}`];
    if (!id || meta[`ad_processed_${rep.label}`] === 'true') continue;
    if (Date.now() - started > TIME_BUDGET_MS) { results.push({ label: rep.label, status: 'deferred (time)' }); continue; }

    const st = await adFetch('GET', `/reporting/reports/${id}`, token, profileId, null);
    const status = st.body && st.body.status;
    if (status === 'COMPLETED') {
      try {
        const raw = await downloadReport(st.body.url);
        const out = await writeReport(rep, raw, range, now, matchBrand, allowed, started);
        if (out.complete) updates[`ad_processed_${rep.label}`] = 'true';
        results.push({ label: rep.label, status: out.complete ? 'ok' : 'partial (time)', rows: raw.length, ...out });
        if (out.errors.length) failures.push(`${rep.label}: ${out.errors.join('; ')}`);
      } catch (err) {
        results.push({ label: rep.label, status: 'download/write failed', error: err.message });
        failures.push(`${rep.label}: ${err.message}`);
      }
    } else if (status === 'FAILED' || status === 'CANCELLED') {
      updates[`ad_processed_${rep.label}`] = 'true';
      updates[`ad_error_${rep.label}`] = `${status}: ${(st.body && st.body.failureReason) || ''}`.slice(0, 300);
      results.push({ label: rep.label, status: status.toLowerCase(), reason: st.body && st.body.failureReason });
      failures.push(`${rep.label}: Amazon report ${status} ${(st.body && st.body.failureReason) || ''}`);
    } else {
      results.push({ label: rep.label, status: status ? status.toLowerCase() : `check failed (${st.status})` });
    }
  }

  const all = REPORTS.filter(r => meta[`ad_report_id_${r.label}`])
    .every(r => (updates[`ad_processed_${r.label}`] ?? meta[`ad_processed_${r.label}`]) === 'true');
  updates.ad_status = all ? 'PROCESSED' : 'REQUESTED';
  try {
    const tok = await ensureTab(SHEET_ADS_DETAIL, META_TAB, META_HEADERS);
    const ex = await readRows(SHEET_ADS_DETAIL, META_TAB);
    const map = {};
    ex.forEach(r => { if (r.KEY) map[r.KEY] = [r.KEY, r.VALUE, r.UPDATED_AT]; });
    Object.entries(updates).forEach(([k, v]) => { map[k] = [k, v, now]; });
    await replaceRows(SHEET_ADS_DETAIL, META_TAB, META_HEADERS, Object.values(map), tok);
  } catch (err) { failures.push(`saving _meta: ${err.message}`); }

  if (failures.length) await sendCronFailureAlert(CRON, failures.join('\n').slice(0, 1500));
  return res.status(200).json({ account, range, overall: updates.ad_status, results });
};
}

module.exports = makeHandler({ reports: DETAIL_REPORTS });
module.exports.makeHandler = makeHandler;

// Group one report's rows by brand and replace its date window in each brand tab.
async function writeReport(rep, raw, range, now, matchBrand, allowed, started) {
  const rawByTab = new Map();
  let unmatched = 0;
  for (const r of raw) {
    const tab = matchBrand(r.campaignName);
    if (!tab || !allowed.has(tab)) { unmatched++; continue; }
    if (!rawByTab.has(tab)) rawByTab.set(tab, []);
    rawByTab.get(tab).push(r);
  }
  // Reports with joinCreatives get each row's creative details (name, type,
  // asset IDs) from that brand's "<brand> creatives" tab (sync-ad-creatives).
  const byTab = new Map();
  for (const [tab, rs] of rawByTab) {
    let lookup = null;
    if (rep.joinCreatives) {
      const cr = await readRows(SHEET_ADS_DETAIL, `${tab} creatives`).catch(() => []);
      lookup = creativeLookup(cr);
    }
    byTab.set(tab, rs.map(r => toSheetRow(rep, r, now, lookup)));
  }
  const headers = HEADERS[rep.tab];
  const iDate = headers.indexOf('date'), iType = headers.indexOf('ad_type');
  const cutoff = new Date(Date.now() - RETAIN_DAYS * 864e5).toISOString().slice(0, 10);
  const perBrand = {}, errors = [];
  let complete = true;
  // FIXED 2026-12-17: only replace the days this report actually returned.
  // Amazon keeps ~65 days of Sponsored Display data (95 for SP), so a backfill
  // window older than that comes back empty for those days — replacing the
  // whole window used to wipe rows saved earlier.
  const returnedDays = raw.map(r => String(r.date || '')).filter(Boolean).sort();
  const winStart = returnedDays.length && returnedDays[0] > range.start ? returnedDays[0] : range.start;
  for (const [tab, rows] of byTab) {
    if (Date.now() - started > TIME_BUDGET_MS) { complete = false; break; }
    const sheetTab = `${tab} ${rep.tab}`;
    try {
      const tok = await ensureTab(SHEET_ADS_DETAIL, sheetTab, headers);
      const existing = await readRows(SHEET_ADS_DETAIL, sheetTab).catch(() => []);
      const kept = existing.filter(e => {
        const d = String(e.date || '');
        if (!d || d < cutoff) return false;
        const inWindow = d >= winStart && d <= range.end;
        const sameType = iType < 0 || String(e.ad_type || '') === rep.adType;
        return !(inWindow && sameType);
      }).map(e => headers.map(h => e[h] ?? ''));
      const all = [...kept, ...rows].sort((a, b) => String(a[iDate]).localeCompare(String(b[iDate])));
      await replaceRows(SHEET_ADS_DETAIL, sheetTab, headers, all, tok);
      perBrand[tab] = rows.length;
      await new Promise(r => setTimeout(r, 1200)); // Sheets read quota
    } catch (err) { errors.push(`${sheetTab}: ${err.message}`); }
  }
  return { complete, unmatched, perBrand, errors };
}
