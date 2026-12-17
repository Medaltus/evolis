/**
 * api/cron/sync-ads-results-request.js
 * ADDED 2026-12-17 per Jaclyn — step 1 of 2 for creative RESULTS + TARGETING:
 *   sdAdGroup   → "<brand> sd creatives" (SD results by ad group, with that
 *                 ad group's creative joined in — Amazon has no SD
 *                 creative-level report)
 *   sbAds       → "<brand> sb ads"       (SB results by ad, creative joined)
 *   sbTargeting + sdTargeting → "<brand> targeting"
 *   sbPurchasedProduct → "<brand> sb purchased" (products bought after an SB ad)
 * Same engine as sync-ads-detail-request.js (last 31 days daily, ?account=hol,
 * ?start&end backfill ≤ 31 days) but its own report list and its own
 * _meta_results / _meta_results_hol tab, so it never blocks the detail pull.
 * Columns: see api/cron/_ads-detail-common.js.
 */

const { makeHandler } = require('./sync-ads-detail-request');
const { RESULT_REPORTS } = require('./_ads-detail-common');

module.exports = makeHandler({
  reports: RESULT_REPORTS, metaBase: '_meta_results', cronName: 'sync-ads-results-request', namePrefix: 'results',
});
