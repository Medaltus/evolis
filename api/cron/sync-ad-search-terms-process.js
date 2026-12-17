/**
 * api/cron/sync-ad-search-terms-process.js
 * Step 2 of 2 — checks on the search term reports requested by
 * sync-ad-search-terms-request.js, downloads any that are ready, and
 * writes to SHEET_AD_SEARCH_TERMS — one tab per brand, one row per
 * (search term + matched keyword + match type + ad type + DAY).
 *
 * CHANGED (2026-07-14) — two changes:
 *
 * 1. Daily grain. Reports are now requested with timeUnit: DAILY (see
 *    sync-ad-search-terms-request.js), so each row carries its own `date`
 *    field. Rows are bucketed/upserted by that per-row date, not by the
 *    report's overall curr/prev period. year/month are still stored
 *    alongside `date` for convenience, but derived from the row's date.
 *
 * 2. Non-blocking polling. The OLD version looped inside a single
 *    invocation, sleeping for up to POLL_TIMEOUT_MS (240s) waiting for
 *    COMPLETED. That's the wrong shape for a Vercel serverless function:
 *    reports can take 5–90 minutes (per Amazon_Ads_Search_Term_API_Guide.md),
 *    which is far longer than any Vercel execution-time ceiling. Blocking
 *    and sleeping just gets the function killed by the platform, which
 *    looks identical to "stuck in PENDING" from the outside — this was
 *    very likely the real cause of the reports that "never" completed.
 *
 *    Now each invocation makes ONE status check per not-yet-processed
 *    report, persists status/processed flags to _meta, and returns
 *    immediately. Progress happens across MULTIPLE invocations — schedule
 *    this endpoint to run every ~5 minutes in vercel.json (instead of the
 *    old single one-off run ~10-15 min after the request step) until
 *    st_report_status flips to PROCESSED. Each report is downloaded and
 *    written to the sheet at most once (tracked via st_processed_<label>).
 *
 * SP and SB report different native columns for the same concepts (see
 * sync-ad-search-terms-request.js for the full confirmed column lists).
 * This step normalizes both into the same output shape:
 *   search_term, keyword, match_type, ad_type, campaign_name,
 *   ad_group_name, date, year, month, impressions, clicks, ctr, cost, cpc,
 *   cpm, purchases, sales, acos, conversion_rate, current_bid, last_updated
 *
 * Conversion rate: SP reports it directly (purchaseClickRate14d, requested
 * as a column in sync-ad-search-terms-request.js) so it's used as-is. SB
 * has no equivalent column, so it's calculated here as
 * (purchases / clicks) * 100. Both paths already existed in the prior
 * version of this file — unchanged by the daily-grain rewrite.
 *
 * Upsert, not full replace: rows are keyed by
 * (search_term, keyword, match_type, ad_type, date), so re-running this
 * for a report that's already been processed, or for a different report,
 * never touches unrelated dates.
 */

const { getAdToken, getSellerId }                     = require('../_spauth');
const { getAccount, brandsForAccount, metaTabFor, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows }             = require('../config/_sheets_client');
const https                                            = require('https');
const zlib                                             = require('zlib');
const { sendCronFailureAlert }                         = require('../_alerts');
const { updateRange }                                  = require('../config/_sheets_client');
const { adGroupAsins, targetedAsin }                   = require('./_ad-group-asins');

const AD_API_HOST           = 'advertising-api.amazon.com';
const SHEET_AD_SEARCH_TERMS = process.env.SHEET_AD_SEARCH_TERMS;
// META_TAB is per account — set inside the handler via metaTabFor().

const HEADERS = [
  'search_term', 'keyword', 'match_type', 'ad_type',
  'campaign_name', 'ad_group_name', 'date', 'year', 'month',
  'impressions', 'clicks', 'ctr', 'cost', 'cpc', 'cpm',
  'purchases', 'sales', 'acos', 'conversion_rate', 'current_bid',
  'last_updated',
  // ADDED 2026-12-17 per Jaclyn (at the end): Amazon's search-term report has
  // no ASIN, so advertised_asins = the ASIN(s) the row's ad group advertises
  // (SP product ads / SB ad creative ASINs; several = comma-separated, the
  // row's numbers can't be split between them). targeted_asin = the ASIN in
  // a product-targeting keyword (asin="B0…"), i.e. the product page the ad
  // was aimed at. Filled for days re-pulled from Dec 2026 on.
  'campaign_id', 'ad_group_id', 'advertised_asins', 'asin_count', 'targeted_asin',
];

// One check per invocation, no sleeping — see header comment.
const LABELS = [
  { label: 'sp_curr', adType: 'SP' },
  { label: 'sb_curr', adType: 'SB' },
  { label: 'sp_prev', adType: 'SP' },
  { label: 'sb_prev', adType: 'SB' },
];

// FIXED 2026-08-14 — this file's own comment already flagged the risk:
// "kept in sync intentionally — if that list changes, update both
// places." It hadn't been. Same fix already applied to
// sync-advertising-process.js's copy of this list: added cosmette
// (CONFIRMED 2026-08-21 against real campaign names, "Cosmette -
// SP - Auto - ...", screenshot from Jaclyn — 6 real campaigns, all
// matching). skinuva-ca's three guessed campaign-name variants
// ("skinuva ca", "skinuva-ca", "skinuva canada") were confirmed WRONG
// once real Canada ads launched (2026-08-19) — real names look like
// "Skinuva - SP - Scar - Auto - CANADA 7.26", never matching any of
// those three guesses. Removed from this list entirely and replaced
// with an explicit special-case check in identifyBrand() below,
// confirmed working against real data. The coverage check right after
// this list makes sure a future brand addition can't repeat this same
// silent gap a third time.
const CAMPAIGN_BRANDS = [
  { name: 'skinuva',        tabName: 'skinuva'        },
  { name: 'the creme shop', tabName: 'creme-shop'     },
  { name: 'cloud cafe',     tabName: 'cloud-cafe'     },
  { name: 'just bjorn',     tabName: 'just-bjorn'     },
  { name: 'pb & jay',       tabName: 'pbj'            },
  { name: 'pb&jay',         tabName: 'pbj'            },
  { name: 'miguard',        tabName: 'miguard'        },
  { name: 'dearcloud',      tabName: 'dearcloud'      },
  { name: 'eraclea',        tabName: 'eraclea'        },
  { name: 'evolis',         tabName: 'evolis'         },
  { name: 'amala',          tabName: 'amala'          },
  { name: 'cimeosil',       tabName: 'cimeosil'       },
  { name: 'collagelee',     tabName: 'collagelee'     },
  { name: 'hillside',       tabName: 'hillside'       },
  { name: 'prohibition',    tabName: 'prohibition'    },
  { name: 'skinside seoul', tabName: 'skinside-seoul' },
  { name: 'skinside-seoul', tabName: 'skinside-seoul' },
  { name: 'cosmette',       tabName: 'cosmette'       },
].sort((a, b) => b.name.length - a.name.length);

// Loudly flags any active brand this hand-maintained list has fallen out
// of sync with, so a future brand addition can't repeat today's silent
// gap. Runs once per invocation, cheap (brands.js is tiny). Requires
// config/brands.js — added here since this file didn't import it before.
// skinuva-ca is handled via the explicit special case in identifyBrand()
// below (see that function's comment), not a CAMPAIGN_BRANDS entry — so
// it's excluded here too, to avoid a false "missing" warning every run.
const brands = require('../config/brands');
(function checkCampaignBrandsCoverage() {
  const coveredTabNames = new Set([...CAMPAIGN_BRANDS.map(b => b.tabName), 'skinuva-ca']);
  const missing = brands.filter(b => b.active && !coveredTabNames.has(b.tabName));
  if (missing.length > 0) {
    console.error(`[sync-ad-search-terms-process] CAMPAIGN_BRANDS is missing ${missing.length} active brand(s): ${missing.map(b => b.id).join(', ')} — their search term data will fall into "unmatched campaign" and never sync until added to CAMPAIGN_BRANDS in this file.`);
  }
})();

// Strips accents/diacritics so "évolis", "ÉVOLIS", and "evolis" all match
// the same way. Lowercasing alone isn't enough — 'évolis'.includes('evolis')
// is false, since é and e are different characters even after lowercasing.
function stripAccents(str) {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

// FIXED 2026-08-19 — see sync-advertising-process.js's identical fix for
// the full explanation. The three guessed skinuva-ca variants were
// confirmed WRONG against real Canadian campaign data (test-ca-ad-
// campaigns.js): real names look like "Skinuva - SP - Scar - Auto -
// CANADA 7.26" — "CANADA" and "Skinuva" are never adjacent. This checks
// for both words appearing anywhere in the name instead, as an explicit
// override before the generic CAMPAIGN_BRANDS list, kept identical to
// sync-advertising-process.js's own version of this same fix.
function identifyBrand(campaignName) {
  const normalized = stripAccents((campaignName || '').toLowerCase());
  if (normalized.includes('skinuva') && normalized.includes('canada')) return 'skinuva-ca';
  const match = CAMPAIGN_BRANDS.find(b => normalized.includes(b.name));
  return match ? match.tabName : null;
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // ── Seller account (ADDED 2026-10-06) ─────────────────────────────────────
  // NewDerm by default; ?account=hol runs the same job for High On Love on
  // its own staggered schedule — see api/_account.js. Same Amazon Ads login
  // for both; the account decides which ad PROFILE is used and which _meta
  // tab this run's report IDs live in, so the two runs never collide.
  let account;
  try { account = getAccount(req); }
  catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  const META_TAB = metaTabFor(account);
  const CRON     = cronLabel('sync-ad-search-terms-process', account);
  const accountBrands = brandsForAccount(account);
  if (accountBrands.length === 0) {
    return res.status(200).json({ skipped: true, account, reason: 'no active brands for this account' });
  }

  // Same rule as sync-advertising-process.js: a single-brand account (High On
  // Love) owns every campaign in its own ad profile. (ADDED 2026-10-06)
  const singleBrandTab = accountBrands.length === 1 ? accountBrands[0].tabName : null;
  const matchBrand = singleBrandTab ? (() => singleBrandTab) : identifyBrand;

  const now = toEstIso(new Date()); // FIXED 2026-08-19 -- was UTC

  let meta = {};
  try {
    const rawMeta = await readRows(SHEET_AD_SEARCH_TERMS, META_TAB);
    rawMeta.forEach(r => { if (r.KEY) meta[r.KEY] = r.VALUE; });
  } catch (err) {
    await sendCronFailureAlert(CRON, err.message, { Stage: 'reading _meta tab' });
    return res.status(500).json({ error: 'Failed to read _meta tab', detail: err.message });
  }

  const profileId = meta['st_profile_id'];
  const hasAnyReportId = LABELS.some(({ label }) => meta[`st_report_id_${label}`]);
  if (!hasAnyReportId) {
    return res.status(400).json({ error: 'No search term report IDs found in _meta — did sync-ad-search-terms-request run?' });
  }

  if (meta['st_report_status'] === 'PROCESSED' && !req.query.force) {
    return res.status(200).json({ message: 'Already processed. Pass ?force=true to re-check anyway.' });
  }

  const token = await getAdToken();
  const metaUpdates = {}; // KEY -> VALUE, applied once at the end
  let asinMap = null; // loaded once, only when a report is ready to write
  const results = [];

  for (const { label, adType } of LABELS) {
    const reportId = meta[`st_report_id_${label}`];
    if (!reportId) continue;

    const alreadyProcessed = meta[`st_processed_${label}`] === 'true';
    if (alreadyProcessed) {
      results.push({ label, status: 'already_processed' });
      continue;
    }

    let statusResp;
    try {
      statusResp = await adRequest('GET', `/reporting/reports/${reportId}`, token, profileId, null);
    } catch (err) {
      console.error(`[sync-ad-search-terms-process] ${label} status check failed:`, err.message);
      results.push({ label, status: 'check_failed', error: err.message });
      continue;
    }

    const status = statusResp.status;
    console.log(`[sync-ad-search-terms-process] ${label} (${reportId}): ${status}`);
    metaUpdates[`st_status_${label}`] = status;

    if (status === 'COMPLETED') {
      let rows;
      try {
        rows = await downloadAdReport(statusResp.url);
      } catch (err) {
        console.error(`[sync-ad-search-terms-process] ${label} download failed:`, err.message);
        results.push({ label, status: 'download_failed', error: err.message });
        continue; // don't mark processed — retry download next invocation
      }

      if (!asinMap) {
        const got = await adGroupAsins(token, profileId);
        asinMap = got.map;
        if (got.errors.length) await sendCronFailureAlert(CRON, `ASIN lookup (search terms still written, ASIN columns blank where missing): ${got.errors.join('; ')}`);
      }
      const writeResult = await writeRowsForLabel(rows, adType, now, matchBrand, asinMap);
      metaUpdates[`st_processed_${label}`] = 'true';
      results.push({ label, status: 'ok', ...writeResult });

    } else if (status === 'FAILED' || status === 'CANCELLED') {
      // Terminal failure states — stop retrying this label, but don't let
      // it block the other 3 labels from being marked PROCESSED.
      console.warn(`[sync-ad-search-terms-process] ${label} terminal status: ${status}`);
      metaUpdates[`st_processed_${label}`] = 'true';
      results.push({ label, status: status.toLowerCase() });

    } else {
      // PENDING / IN_PROGRESS / etc — nothing to do, check again next invocation.
      results.push({ label, status: 'pending' });
    }
  }

  // Persist per-label status/processed flags.
  try {
    const tok = await ensureTab(SHEET_AD_SEARCH_TERMS, META_TAB, ['KEY', 'VALUE', 'UPDATED_AT']);
    const ex  = await readRows(SHEET_AD_SEARCH_TERMS, META_TAB);
    const mm  = {};
    ex.forEach(r => { if (r.KEY) mm[r.KEY] = [r.KEY, r.VALUE, r.UPDATED_AT]; });
    Object.entries(metaUpdates).forEach(([k, v]) => { mm[k] = [k, v, now]; });

    // Overall PROCESSED only once every requested label has been processed
    // (successfully or terminally-failed) — mirrors mm's just-updated values.
    const allProcessed = LABELS
      .filter(({ label }) => meta[`st_report_id_${label}`]) // only ones actually requested
      .every(({ label }) => (mm[`st_processed_${label}`]?.[1] ?? meta[`st_processed_${label}`]) === 'true');

    mm['st_report_status'] = ['st_report_status', allProcessed ? 'PROCESSED' : 'REQUESTED', now];
    await replaceRows(SHEET_AD_SEARCH_TERMS, META_TAB, ['KEY', 'VALUE', 'UPDATED_AT'], Object.values(mm), tok);

    const failedLabels = results.filter(r => r.status === 'check_failed' || r.status === 'download_failed');
    if (failedLabels.length > 0) {
      await sendCronFailureAlert(CRON,
        failedLabels.map(r => `${r.label} (${r.status}): ${r.error}`).join('\n')
      );
    }

    res.status(200).json({ checked: results, overallStatus: allProcessed ? 'PROCESSED' : 'REQUESTED', timestamp: now });
  } catch (err) {
    console.error('[sync-ad-search-terms-process] failed to persist _meta:', err.message);
    await sendCronFailureAlert(CRON, err.message, { Stage: 'persisting per-label status back to _meta' });
    res.status(200).json({ checked: results, warning: 'meta persist failed: ' + err.message, timestamp: now });
  }
};

// ── Sheet writing ────────────────────────────────────────────────────────

// matchBrand ADDED 2026-10-06 — passed in by the handler (see there).
async function writeRowsForLabel(rawRows, adType, now, matchBrand = identifyBrand, asinMap = new Map()) {
  const rows = (rawRows || []).map(r => ({ ...r, adType }));

  const byBrand = {};
  let unmatched = 0;
  rows.forEach(row => {
    const tabName = matchBrand(row.campaignName);
    if (!tabName) { unmatched++; return; }
    if (!byBrand[tabName]) byBrand[tabName] = [];
    byBrand[tabName].push(row);
  });
  if (unmatched > 0) {
    console.log(`[sync-ad-search-terms-process] ${unmatched} rows had unmatched campaign names`);
  }

  const perBrand = [];
  for (const [tabName, brandRows] of Object.entries(byBrand)) {
    try {
      const normalized = brandRows.map(row => normalizeRow(row, now, asinMap)).filter(Boolean);

      const token1     = await ensureTab(SHEET_AD_SEARCH_TERMS, tabName, HEADERS);
      // ensureTab never rewrites an existing header — extend row 1 so the
      // new columns (added at the end) get their names. (ADDED 2026-12-17)
      await updateRange(SHEET_AD_SEARCH_TERMS, `${tabName}!A1`, [HEADERS], token1);
      const existing    = await readRows(SHEET_AD_SEARCH_TERMS, tabName);
      const existingObj = existing.map(normalizeExisting);

      // Upsert keyed by (search_term, keyword, match_type, ad_type, date) —
      // preserves every row for other dates untouched.
      const merged = new Map();
      existingObj.forEach(r => merged.set(rowKey(r), r));
      normalized.forEach(r => merged.set(rowKey(r), r));

      const outRows = Array.from(merged.values()).map(r => HEADERS.map(h => r[h] ?? ''));
      await replaceRows(SHEET_AD_SEARCH_TERMS, tabName, HEADERS, outRows, token1);

      console.log(`[sync-ad-search-terms-process] ${tabName}: upserted ${normalized.length} rows`);
      perBrand.push({ brand: tabName, rows: normalized.length });
    } catch (err) {
      console.error(`[sync-ad-search-terms-process] ${tabName} failed:`, err.message);
      perBrand.push({ brand: tabName, error: err.message });
    }
  }

  return { rawRows: rows.length, unmatched, perBrand };
}

function rowKey(r) {
  return `${r.search_term}||${r.keyword}||${r.match_type}||${r.ad_type}||${r.date}`;
}

function normalizeExisting(r) {
  // readRows returns header-keyed objects already — pass through as-is,
  // values will be re-stringified by HEADERS.map(...) at write time.
  return r;
}

function normalizeRow(row, now, asinMap = new Map()) {
  const isSP = row.adType === 'SP';

  const date = row.date || '';
  if (!date) return null; // shouldn't happen with DAILY timeUnit, but skip rather than write a garbage key
  const [yearStr, monthStr] = date.split('-');
  const year  = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);

  const impressions = parseInt(row.impressions || '0', 10);
  const clicks       = parseInt(row.clicks || '0', 10);
  const cost         = parseFloat(row.cost || '0');

  const purchases = isSP ? parseInt(row.purchases14d || '0', 10) : parseInt(row.purchases || '0', 10);
  const sales      = isSP ? parseFloat(row.sales14d || '0')       : parseFloat(row.sales || '0');

  // Conversion rate: SP reports this directly (purchaseClickRate14d); SB
  // has no equivalent column so it's calculated from purchases/clicks.
  const cpc  = isSP && row.costPerClick != null ? parseFloat(row.costPerClick) : (clicks > 0 ? round2(cost / clicks) : 0);
  const ctr  = isSP && row.clickThroughRate != null ? parseFloat(row.clickThroughRate) : (impressions > 0 ? round2((clicks / impressions) * 100) : 0);
  const acos = isSP && row.acosClicks14d != null ? parseFloat(row.acosClicks14d) : (sales > 0 ? round2((cost / sales) * 100) : null);
  const conversionRate = isSP && row.purchaseClickRate14d != null
    ? parseFloat(row.purchaseClickRate14d)
    : (clicks > 0 ? round2((purchases / clicks) * 100) : 0);
  const cpm = impressions > 0 ? round2((cost / impressions) * 1000) : 0;

  return {
    search_term:      row.searchTerm || '',
    keyword:           isSP ? (row.keyword || '') : (row.keywordText || ''),
    match_type:        row.matchType || '',
    ad_type:            row.adType,
    campaign_name:      row.campaignName || '',
    ad_group_name:      row.adGroupName || '',
    date, year, month,
    impressions, clicks, ctr,
    cost: round2(cost), cpc, cpm,
    purchases, sales: round2(sales), acos, conversion_rate: conversionRate,
    current_bid: row.keywordBid != null ? parseFloat(row.keywordBid) : '',
    last_updated: now,
    campaign_id:      String(row.campaignId || ''),
    ad_group_id:      String(row.adGroupId || ''),
    advertised_asins: (asinMap.get(String(row.adGroupId || '')) || []).join(', '),
    asin_count:       (asinMap.get(String(row.adGroupId || '')) || []).length || '',
    targeted_asin:    targetedAsin(isSP ? row.keyword : row.keywordText),
  };
}

function round2(n) { return Math.round((n || 0) * 100) / 100; }

// ── Amazon API calls ────────────────────────────────────────────────────

function downloadAdReport(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        zlib.gunzip(buf, (err, decoded) => {
          if (err) {
            try { resolve(JSON.parse(buf.toString())); } catch (e) { reject(e); }
            return;
          }
          try { resolve(JSON.parse(decoded.toString())); } catch (e) { reject(e); }
        });
      });
    }).on('error', reject);
  });
}

function adRequest(method, path, token, profileId, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : '';
    const headers = {
      'Authorization':                   `Bearer ${token}`,
      'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
      'Content-Type':                    'application/json',
    };
    if (profileId) headers['Amazon-Advertising-API-Scope'] = String(profileId);
    if (bodyStr)   headers['Content-Length'] = Buffer.byteLength(bodyStr);
    const req = https.request({ hostname: AD_API_HOST, path, method, headers }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(new Error(`Ad API parse error (${res.statusCode}): ${d.slice(0, 300)}`)); }
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// Same helper already proven in sync-fbm-returns-process.js /
// sync-returns-process.js — formats Eastern wall-clock time as an
// ISO-shaped string ending in "Z", so it displays consistently with
// every other Eastern-anchored timestamp in this project rather than
// UTC. Not a literal UTC timestamp despite the "Z" suffix — a
// deliberate, consistent convention used throughout this codebase.
function toEstIso(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.000Z`;
}

// ADDED 2026-12-16 — shared with sync-ads-detail-process.js so both match
// campaign names to brands the same way.
module.exports.identifyBrand = identifyBrand;
