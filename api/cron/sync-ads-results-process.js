/**
 * api/cron/sync-ads-results-process.js
 * ADDED 2026-12-17 per Jaclyn — step 2 of 2 for creative RESULTS + TARGETING
 * (see sync-ads-results-request.js). Downloads each ready report and replaces
 * its days in "<brand> sd creatives" / "<brand> sb ads" / "<brand> targeting"
 * in the Ads Detail Cache. Same engine as sync-ads-detail-process.js
 * (?account=hol, ?force=true), state in _meta_results / _meta_results_hol.
 */

const { makeHandler } = require('./sync-ads-detail-process');
const { RESULT_REPORTS } = require('./_ads-detail-common');

module.exports = makeHandler({
  reports: RESULT_REPORTS, metaBase: '_meta_results', cronName: 'sync-ads-results-process',
});
