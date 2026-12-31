/**
 * api/ads-change-history.js
 *
 * ADDED 2026-12-31 per Jaclyn — pulls keyword / negative / product-target
 * change history straight from the Amazon Ads API (POST /history) instead of
 * Helium 10, which logs keyword and negative changes only when they're made
 * inside Helium 10. Amazon keeps 90 days of history, Sponsored Products and
 * Sponsored Brands only, and doesn't say who made a change.
 *
 * GET/POST (Authorization: Bearer CRON_SECRET)
 *   ?account=hol            High On Love (default NewDerm)
 *   ?probe=1&type=KEYWORD   return the raw first page (for checking the shape)
 */

const { getAdToken } = require('./_spauth');
const { getAccount } = require('./_account');
const { discoverProfileId } = require('./cron/_ads-detail-common');

const AD_API = 'https://advertising-api.amazon.com';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function history(token, profileId, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Amazon-Advertising-API-ClientId': process.env.SP_AD_CLIENT_ID,
    'Amazon-Advertising-API-Scope': String(profileId),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${AD_API}/history`, { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.status === 429 || res.status >= 500) { await sleep((parseInt(res.headers.get('retry-after') || '', 10) || 2 ** attempt) * 1000); continue; }
    const text = await res.text();
    if (res.status !== 200) throw new Error(`/history ${res.status}: ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : null;
  }
  throw new Error('/history: throttled');
}

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  let account;
  try { account = getAccount(req); } catch (err) { return res.status(err.status || 400).json({ error: err.message }); }
  try {
    const token = await getAdToken();
    const profileId = await discoverProfileId(token, account);
    const now = Date.now();
    const days = Math.min(89, parseInt(req.query.days || '89', 10) || 89);
    const type = String(req.query.type || 'KEYWORD');
    const body = { fromDate: now - days * 86400000, toDate: now, eventTypes: { [type]: { parents: [{ useProfileIdAdvertiser: true }] } }, count: 200, sort: { key: 'DATE', direction: 'DESC' } };
    if (req.query.noparents) body.eventTypes[type] = {};
    const r = await history(token, profileId, body);
    return res.status(200).json({ ok: true, account, profileId, body, sample: r });
  } catch (err) {
    console.error('[ads-change-history]', err);
    return res.status(500).json({ error: err.message });
  }
};
