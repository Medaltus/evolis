/**
 * api/cron/sync-advertising-request.js
 * Step 1 of 2 — requests Amazon Advertising reports and stores report IDs in _meta tab.
 * Runs at 3:00 AM UTC daily.
 *
 * Fires 10 report requests per run:
 *   Current month MTD (1st of this month → yesterday):
 *     1. spAdvertisedProduct  — ASIN-level SP ad units (7-day attribution)
 *     2. spCampaigns          — SP campaign-level brand summary (7-day attribution)
 *     3. sbCampaigns          — SB campaign-level brand summary
 *     4. sdAdvertisedProduct  — ASIN-level SD ad units (ADDED 2026-08-19)
 *     5. sdCampaigns          — SD campaign-level brand summary (ADDED 2026-08-19)
 *   Last full calendar month (1st → last day of prev month):
 *     6. spAdvertisedProduct  — ASIN-level SP ad units (7-day attribution)
 *     7. spCampaigns          — SP campaign-level brand summary (7-day attribution)
 *     8. sbCampaigns          — SB campaign-level brand summary
 *     9. sdAdvertisedProduct  — ASIN-level SD ad units (ADDED 2026-08-19)
 *     10. sdCampaigns         — SD campaign-level brand summary (ADDED 2026-08-19)
 *
 * SP ATTRIBUTION WINDOW — CHANGED 2026-08-25 per Jaclyn, 14-day → 7-day.
 *   Both spAdvertisedProduct and spCampaigns previously requested the
 *   14-day attribution columns (sales14d, unitsSoldClicks14d,
 *   purchases14d). Confirmed via a direct side-by-side pull (Skinuva,
 *   July 2026) that the 14-day window was the actual cause of this
 *   dashboard's sales figure running ~$1,825 above both Helium 10's
 *   Analytics total and Amazon's own console for the same period —
 *   spend/impressions/clicks all matched H10 almost exactly (those
 *   aren't attribution-dependent), only sales/units were off, and
 *   swapping just the SP fields to 7-day columns took the gap from
 *   ~$1,825 to ~$90 (isolated to SP+SD, SB held constant on both sides
 *   since it has no day-window field either way). See
 *   test-7d-vs-14d-skinuva.js (one-off terminal diagnostic, not part of
 *   the deployed crons) for the script that ran that comparison, and
 *   sync-advertising-process.js for where the corresponding field names
 *   are read.
 *
 * SPONSORED DISPLAY — added 2026-08-19, in two parts:
 *   sdAdvertisedProduct: confirmed real via test-sd-connection.js against
 *     actual returned data. Feeds SHEET_AD_ORDERS' ASIN-level breakdown.
 *   sdCampaigns: confirmed real via test-sd-campaigns.js (2026-08-19,
 *     accepted the request outright with zero column corrections needed)
 *     — a genuine, DEDICATED campaign-level summary report, the same way
 *     spCampaigns/sbCampaigns work independently of their ASIN-level
 *     counterparts. Per Jaclyn: the priority is capturing 100% of SD
 *     spend/sales, even where the ASIN breakdown is incomplete — a
 *     derived-from-ASIN-level campaign total risked silently missing
 *     spend/sales that Amazon's attribution never tied to a specific
 *     promoted product. Using this dedicated report for
 *     SHEET_ADVERTISING removes that risk entirely, rather than relying
 *     on an assumption that the ASIN-level report already captures
 *     every dollar. SD's own columns (cost/sales/unitsSold) have no
 *     day-window variant at all, so they're unaffected by the SP change
 *     above.
 *
 * Neither SD request is required for the run to succeed — see the
 * curr/prev success checks below, unchanged from before this addition.
 * SD is additive; a failure there shouldn't block SP/SB, which remain
 * the core, required data.
 *
 * Stores report IDs in SHEET_ADVERTISING → _meta tab:
 *   ad_report_id_asin_curr     — SP ASIN report, current month
 *   ad_report_id_sp_curr       — SP campaign report, current month
 *   ad_report_id_sb_curr       — SB campaign report, current month
 *   ad_report_id_sd_curr       — SD ASIN report, current month
 *   ad_report_id_sdcamp_curr   — SD campaign report, current month
 *   ad_report_id_asin_prev     — SP ASIN report, last full month
 *   ad_report_id_sp_prev       — SP campaign report, last full month
 *   ad_report_id_sb_prev       — SB campaign report, last full month
 *   ad_report_id_sd_prev       — SD ASIN report, last full month
 *   ad_report_id_sdcamp_prev   — SD campaign report, last full month
 *   ad_report_status           — REQUESTED | PROCESSED
 *   ad_start_date_curr / ad_end_date_curr
 *   ad_start_date_prev / ad_end_date_prev
 *   ad_profile_id
 */

const { getAdToken, getSellerId }        = require('../_spauth');
const { getAccount, brandsForAccount, metaTabFor, cronLabel } = require('../_account');
const { ensureTab, readRows, replaceRows } = require('../config/_sheets_client');
const https                               = require('https');

const AD_API_HOST      = 'advertising-api.amazon.com';
const SHEET_AD_SUMMARY = process.env.SHEET_ADVERTISING;
// META_TAB is per account — set inside the handler via metaTabFor().
const META_HEADERS     = ['KEY', 'VALUE', 'UPDATED_AT'];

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
  const accountBrands = brandsForAccount(account);
  if (accountBrands.length === 0) {
    return res.status(200).json({ skipped: true, account, reason: 'no active brands for this account' });
  }

  const now = toEstIso(new Date()); // FIXED 2026-08-19 -- was UTC

  const curr = getCurrentMonthRange();
  const prev = getLastMonthRange();

  console.log(`[sync-advertising-request] curr: ${curr.startDate} → ${curr.endDate}`);
  console.log(`[sync-advertising-request] prev: ${prev.startDate} → ${prev.endDate}`);

  try {
    const token     = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    console.log(`[sync-advertising-request] using profileId=${profileId}`);

    // ── Request all 8 reports, staggered ──────────────────────────────────────
    // Previously fired all 6 (now 8) in the exact same instant via
    // Promise.allSettled — that's a self-inflicted burst against Amazon's
    // reporting queue. Amazon's own docs say these limits are
    // dynamic/queue-based, but there's no reason to make our own requests
    // compete with each other for the same instant. A ~1.5s stagger costs
    // ~12s total (this function has a 300s budget) and removes that
    // self-inflicted collision risk entirely.
    const reportJobs = [
      () => requestReportWithRetry(token, profileId, 'spAdvertisedProduct', 'SPONSORED_PRODUCTS', curr, ['advertiser'], ['advertisedAsin','impressions','clicks','spend','purchases7d','unitsSoldClicks7d','sales7d'], 'asin_curr'),
      () => requestReportWithRetry(token, profileId, 'spCampaigns',         'SPONSORED_PRODUCTS', curr, ['campaign'],   ['campaignName','impressions','clicks','spend','purchases7d','sales7d','unitsSoldClicks7d'], 'sp_curr'),
      () => requestReportWithRetry(token, profileId, 'sbCampaigns',        'SPONSORED_BRANDS',    curr, ['campaign'],   ['campaignName','impressions','clicks','cost','purchases','sales','unitsSold'], 'sb_curr'),
      () => requestReportWithRetry(token, profileId, 'sdAdvertisedProduct', 'SPONSORED_DISPLAY',  curr, ['advertiser'], ['campaignName','campaignId','adGroupName','promotedAsin','promotedSku','impressions','clicks','cost','purchases','sales','unitsSold'], 'sd_curr'),
      () => requestReportWithRetry(token, profileId, 'sdCampaigns',         'SPONSORED_DISPLAY',  curr, ['campaign'],   ['campaignName','campaignId','impressions','clicks','cost','purchases','sales','unitsSold'], 'sdcamp_curr'),
      () => requestReportWithRetry(token, profileId, 'spAdvertisedProduct', 'SPONSORED_PRODUCTS', prev, ['advertiser'], ['advertisedAsin','impressions','clicks','spend','purchases7d','unitsSoldClicks7d','sales7d'], 'asin_prev'),
      () => requestReportWithRetry(token, profileId, 'spCampaigns',         'SPONSORED_PRODUCTS', prev, ['campaign'],   ['campaignName','impressions','clicks','spend','purchases7d','sales7d','unitsSoldClicks7d'], 'sp_prev'),
      () => requestReportWithRetry(token, profileId, 'sbCampaigns',        'SPONSORED_BRANDS',    prev, ['campaign'],   ['campaignName','impressions','clicks','cost','purchases','sales','unitsSold'], 'sb_prev'),
      () => requestReportWithRetry(token, profileId, 'sdAdvertisedProduct', 'SPONSORED_DISPLAY',  prev, ['advertiser'], ['campaignName','campaignId','adGroupName','promotedAsin','promotedSku','impressions','clicks','cost','purchases','sales','unitsSold'], 'sd_prev'),
      () => requestReportWithRetry(token, profileId, 'sdCampaigns',         'SPONSORED_DISPLAY',  prev, ['campaign'],   ['campaignName','campaignId','impressions','clicks','cost','purchases','sales','unitsSold'], 'sdcamp_prev'),
    ];

    const STAGGER_MS = 1500;
    const results = [];
    for (let i = 0; i < reportJobs.length; i++) {
      if (i > 0) await sleep(STAGGER_MS);
      results.push(await reportJobs[i]());
    }
    const [asinCurrId, spCurrId, sbCurrId, sdCurrId, sdCampCurrId, asinPrevId, spPrevId, sbPrevId, sdPrevId, sdCampPrevId] = results;

    // Require at least one curr and one prev report to succeed — SD is
    // intentionally NOT part of this check (see file header). A missing
    // SD report just means SD data doesn't refresh this run; it doesn't
    // block SP/SB, which remain the required core data.
    if (!spCurrId && !sbCurrId) return res.status(500).json({ error: 'All current month report requests failed' });
    if (!spPrevId && !sbPrevId) return res.status(500).json({ error: 'All previous month report requests failed' });

    // ── Write report IDs to _meta ─────────────────────────────────────────────
    const metaRows = [
      ['ad_report_id_asin_curr', asinCurrId || '', now],
      ['ad_report_id_sp_curr',   spCurrId   || '', now],
      ['ad_report_id_sb_curr',   sbCurrId   || '', now],
      ['ad_report_id_sd_curr',   sdCurrId   || '', now],
      ['ad_report_id_sdcamp_curr', sdCampCurrId || '', now],
      ['ad_report_id_asin_prev', asinPrevId || '', now],
      ['ad_report_id_sp_prev',   spPrevId   || '', now],
      ['ad_report_id_sb_prev',   sbPrevId   || '', now],
      ['ad_report_id_sd_prev',   sdPrevId   || '', now],
      ['ad_report_id_sdcamp_prev', sdCampPrevId || '', now],
      ['ad_report_status',       'REQUESTED',      now],
      ['ad_start_date_curr',     curr.startDate,   now],
      ['ad_end_date_curr',       curr.endDate,     now],
      ['ad_start_date_prev',     prev.startDate,   now],
      ['ad_end_date_prev',       prev.endDate,     now],
      ['ad_profile_id',          String(profileId),now],
      ['ad_backfill',            'false',          now],
    ];

    const token2   = await ensureTab(SHEET_AD_SUMMARY, META_TAB, META_HEADERS);
    const existing = await readRows(SHEET_AD_SUMMARY, META_TAB);
    const metaMap  = {};
    existing.forEach(r => { if (r.KEY) metaMap[r.KEY] = [r.KEY, r.VALUE, r.UPDATED_AT]; });
    metaRows.forEach(r => { metaMap[r[0]] = r; });
    await replaceRows(SHEET_AD_SUMMARY, META_TAB, META_HEADERS, Object.values(metaMap), token2);

    return res.status(200).json({
      curr: { asinReportId: asinCurrId, spReportId: spCurrId, sbReportId: sbCurrId, sdReportId: sdCurrId, sdCampaignReportId: sdCampCurrId, ...curr },
      prev: { asinReportId: asinPrevId, spReportId: spPrevId, sbReportId: sbPrevId, sdReportId: sdPrevId, sdCampaignReportId: sdCampPrevId, ...prev },
      note: 'Run sync-advertising-process in 10-15 minutes',
    });

  } catch (err) {
    console.error('[sync-advertising-request] fatal:', err.message);
    return res.status(500).json({ error: err.message });
  }
};

// ── Helpers ───────────────────────────────────────────────────────────────────

// Wraps a single report request with retry-on-429 logic. Amazon's own docs
// recommend exponential backoff and honoring the Retry-After header on 429 —
// previously a single throttle permanently lost that report for the day;
// now it gets up to 3 attempts before giving up.
const MAX_RETRIES = 3;

// Amazon's idempotency response for a request identical to one already
// made — the report identity is derived from name+dateRange+config, so
// re-running this cron twice for the same day/range hits this rather than
// creating a wasteful duplicate. The reportId Amazon references IS the
// report we want — this isn't an error to retry, it's a "you already have this."
const DUPLICATE_ID_REGEX = /duplicate of\s*:\s*([a-f0-9-]+)/i;

async function requestReportWithRetry(token, profileId, reportTypeId, adProduct, dateRange, groupBy, columns, label) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const { statusCode, body, retryAfterSec } = await adRequestRaw('POST', '/reporting/reports', token, profileId, {
      name:      `ad_${reportTypeId}_${dateRange.endDate}`,
      startDate: dateRange.startDate,
      endDate:   dateRange.endDate,
      configuration: {
        adProduct,
        groupBy,
        columns,
        reportTypeId,
        timeUnit: 'SUMMARY',
        format:   'GZIP_JSON',
      },
    });

    if (body?.reportId) {
      console.log(`[sync-advertising-request] ${label}: ${body.reportId}${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
      return body.reportId;
    }

    const duplicateMatch = (statusCode === 425 || body?.code === '425') && body?.detail?.match(DUPLICATE_ID_REGEX);
    if (duplicateMatch) {
      const existingId = duplicateMatch[1];
      console.log(`[sync-advertising-request] ${label}: reusing existing report ${existingId} (identical request already made today)`);
      return existingId;
    }

    const isThrottled = statusCode === 429 || body?.code === '429';
    if (isThrottled && attempt < MAX_RETRIES) {
      // Honor Retry-After if Amazon sent one; otherwise back off 2s/4s/8s.
      const waitSec = retryAfterSec ?? (2 * attempt);
      console.warn(`[sync-advertising-request] ${label} throttled (attempt ${attempt}/${MAX_RETRIES}), retrying in ${waitSec}s`);
      await sleep(waitSec * 1000);
      continue;
    }

    console.error(`[sync-advertising-request] ${label} failed (attempt ${attempt}/${MAX_RETRIES}):`, JSON.stringify(body));
    return null;
  }
  return null;
}

async function discoverProfileId(token, account = 'newderm') {
  const profiles = await adRequest('GET', '/v2/profiles', token, null, null);
  // CHANGED 2026-10-06 — finds the ad profile for whichever seller account
  // this run is for. NewDerm keeps its original match (name contains
  // "newderm" OR its seller ID); other accounts (High On Love) match on
  // their own seller ID (SP_SELLER_ID_HOL), since all accounts share one
  // Amazon Ads login and the profile list contains every account's profile.
  const sellerId = getSellerId(account);
  const match = profiles.find(p =>
    p.countryCode === 'US' &&
    p.accountInfo?.type === 'seller' &&
    (account === 'newderm'
      ? (p.accountInfo?.name?.toLowerCase().includes('newderm') || p.accountInfo?.id === sellerId)
      : p.accountInfo?.id === sellerId)
  );
  if (!match) throw new Error(`${account} US seller ad profile not found (looked for seller ID ${sellerId}) — check the account's SP_SELLER_ID env var and that its ads account is under this Amazon Ads login`);
  return match.profileId;
}

function getCurrentMonthRange() {
  const pad   = x => String(x).padStart(2, '0');
  const now   = new Date();
  const year  = now.getFullYear();
  const month = now.getMonth() + 1;
  const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1);
  const startDate = `${year}-${pad(month)}-01`;
  // FIXED 2026-10-06 (same fix as sync-ad-search-terms-request.js's from
  // 2026-09-02, which never got deployed): on the 1st of a month,
  // "yesterday" is in the PREVIOUS month, so endDate came out BEFORE
  // startDate (e.g. 2026-09-01 → 2026-08-31) and Amazon rejected every
  // current-month request that day. Use today as the end date on the 1st.
  const yesterdayInSameMonth = yesterday.getFullYear() === year && yesterday.getMonth() + 1 === month;
  const endDate = yesterdayInSameMonth
    ? `${yesterday.getFullYear()}-${pad(yesterday.getMonth()+1)}-${pad(yesterday.getDate())}`
    : `${year}-${pad(month)}-${pad(now.getDate())}`;
  return { startDate, endDate };
}

function getLastMonthRange() {
  const pad       = x => String(x).padStart(2, '0');
  const now       = new Date();
  const firstOfThisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastOfPrevMonth  = new Date(firstOfThisMonth - 1);
  const firstOfPrevMonth = new Date(lastOfPrevMonth.getFullYear(), lastOfPrevMonth.getMonth(), 1);
  const fmt = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  return { startDate: fmt(firstOfPrevMonth), endDate: fmt(lastOfPrevMonth) };
}

// Original simple version — still used by discoverProfileId, which doesn't
// need retry logic (it's a one-off lookup, not something Amazon's reporting
// queue would throttle the same way).
function adRequest(method, path, token, profileId, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : '';
    const headers = {
      'Authorization':                   `Bearer ${token}`,
      'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
      'Content-Type':                    method === 'POST' && path === '/reporting/reports'
                                           ? 'application/vnd.createasyncreportrequest.v3+json'
                                           : 'application/json',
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

// Retry-aware version — surfaces statusCode + Retry-After so
// requestReportWithRetry can act on a 429 instead of just failing.
function adRequestRaw(method, path, token, profileId, body) {
  return new Promise((resolve, reject) => {
    const bodyStr = body ? JSON.stringify(body) : '';
    const headers = {
      'Authorization':                   `Bearer ${token}`,
      'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
      'Content-Type':                    method === 'POST' && path === '/reporting/reports'
                                           ? 'application/vnd.createasyncreportrequest.v3+json'
                                           : 'application/json',
    };
    if (profileId) headers['Amazon-Advertising-API-Scope'] = String(profileId);
    if (bodyStr)   headers['Content-Length'] = Buffer.byteLength(bodyStr);
    const req = https.request({ hostname: AD_API_HOST, path, method, headers }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        const retryAfterHeader = res.headers['retry-after'];
        const retryAfterSec    = retryAfterHeader ? parseInt(retryAfterHeader, 10) : null;
        try {
          resolve({ statusCode: res.statusCode, body: JSON.parse(d), retryAfterSec });
        } catch (e) {
          resolve({ statusCode: res.statusCode, body: { parseError: d.slice(0, 300) }, retryAfterSec });
        }
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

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
