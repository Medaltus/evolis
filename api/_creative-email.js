/**
 * api/_creative-email.js
 * Shared pieces for the Creative Tracker's ads-manager loop — added
 * 2026-12-17 per Jaclyn.
 *
 * The creative manager logs a new creative on the dashboard but doesn't
 * know which campaign it runs in or when it went live (and Amazon's ad
 * reports don't say which image/video ran). So when a NEW creative is
 * saved, the ads manager gets an email with one button that opens a
 * one-screen page (public/reports/creative-link.html) asking: which
 * campaign, where it runs, when it went live — or "Not running yet".
 * If he answers "Not running yet", cron/creative-link-reminder.js sends
 * ONE follow-up 7 days later.
 *
 * Email forms aren't used because Gmail/Outlook strip form fields.
 *
 * Each link carries a token = HMAC-SHA256(brand|id) keyed with
 * CREATIVE_LINK_SECRET (falls back to CRON_SECRET), so a link can only
 * ever read/update its own creative.
 *
 * Env: ALERTS_API_KEY (Resend), optional FROM_EMAIL, CREATIVE_LINK_SECRET
 * or CRON_SECRET, optional PUBLIC_BASE_URL.
 */
const crypto = require('crypto');

// Who the ads loop emails (Jaclyn, 2026-12-17).
const CREATIVE_ADS_TO = ['sdeavies@medaltus.com'];
const CREATIVE_ADS_CC = ['mgallagher@medaltus.com'];

const FROM_EMAIL = process.env.FROM_EMAIL || 'reports@medaltus.com';
const REPLY_TO = 'reports@medaltus.com';
const BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://evolis.medaltus.com').replace(/\/+$/, '');

// Creative tracker storage (one tab per brand).
const SHEET_CREATIVE_TRACKER = process.env.SHEET_CREATIVE_TRACKER || '1-etP1gUDYWLZMEl6K3LeT2qkZX_v9GqGeC4cIveMVSs';
const CREATIVE_HEADERS = ['id', 'brand', 'creative_name', 'format', 'product', 'made_by', 'delivered_date', 'file_link', 'ad_type',
  'campaigns', 'live_date', 'status', 'what_it_tests', 'notes', 'author', 'saved_at',
  'ads_reply', 'ads_replied_at', 'reminder_sent_at'];
const STATUS_DELIVERED = 'Delivered · not in ads yet';
const STATUS_LIVE = 'Live in ads';

const BRAND_LABEL = { evolis: 'évolis', highonlove: 'High On Love' };
const brandLabel = b => BRAND_LABEL[b] || b;

function secret() {
  const s = process.env.CREATIVE_LINK_SECRET || process.env.CRON_SECRET;
  if (!s) throw new Error('CREATIVE_LINK_SECRET / CRON_SECRET is not set');
  return s;
}
// Test mode (api/creative-test-email.js): test creatives live on a separate
// "<brand> test" tab and their links carry &test=1, signed into the token.
const creativeTab = (brand, test) => (test ? `${brand} test` : brand);
function linkToken(brand, id, test) {
  return crypto.createHmac('sha256', secret()).update(`${brand}|${id}${test ? '|test' : ''}`).digest('hex').slice(0, 32);
}
function tokenOk(brand, id, t, test) {
  if (!brand || !id || !t) return false;
  const want = Buffer.from(linkToken(brand, id, test));
  const got = Buffer.from(String(t));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
function linkUrl(brand, id, test) {
  return `${BASE_URL}/reports/creative-link.html?brand=${encodeURIComponent(brand)}&id=${encodeURIComponent(id)}${test ? '&test=1' : ''}&t=${linkToken(brand, id, test)}`;
}

// Newest row per id (append-only storage).
function latestById(rows) {
  const byId = {};
  for (const r of rows || []) {
    if (!r || !r.id) continue;
    const prev = byId[r.id];
    if (!prev || String(r.saved_at || '') >= String(prev.saved_at || '')) byId[r.id] = r;
  }
  return byId;
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function niceDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return '';
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function emailHtml(c, { reminder, test }) {
  const brand = brandLabel(c.brand);
  const url = linkUrl(c.brand, c.id, test);
  const row = (k, v) => v ? `<tr><td style="padding:6px 0;font-size:12px;color:#6B7BA2;width:120px;vertical-align:top;">${k}</td><td style="padding:6px 0;font-size:14px;color:#001F60;">${v}</td></tr>` : '';
  const intro = reminder
    ? `Last week this creative wasn’t running in ads yet. When it goes live, could you let us know where it’s running? It takes about a minute.`
    : `The creative team just delivered a new creative for ${esc(brand)}. When it’s running, could you let us know which campaign it’s in and when it went live? It takes about a minute, and the dashboard fills in its results from there.`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;padding:0;background:#f0f2f7;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f7;padding:24px 0;"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:10px;overflow:hidden;max-width:560px;">
  <tr><td style="background:#001F60;padding:18px 24px;color:#ffffff;font-family:Georgia,'Times New Roman',serif;font-size:20px;">${esc(brand)} · new creative${reminder ? ' (follow-up)' : ''}</td></tr>
  ${test ? '<tr><td style="background:#fff1df;color:#7a4a00;padding:10px 24px;font-size:12px;">TEST: this email only went to you. Nothing you submit from it touches the real creative tracker or reaches the ads team.</td></tr>' : ''}
  <tr><td style="padding:22px 24px 6px;font-size:14px;line-height:1.55;color:#001F60;">Hi,<br><br>${intro}</td></tr>
  <tr><td style="padding:8px 24px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:2px solid #24E9A3;">
    ${row('Creative', `<b>${esc(c.creative_name)}</b>`)}
    ${row('Format', esc(c.format))}
    ${row('Product', esc(c.product || 'Brand-wide / several'))}
    ${row('Made by', esc(c.made_by))}
    ${row('Delivered', esc(niceDate(c.delivered_date)))}
    ${row('File', c.file_link && /^https?:\/\//i.test(c.file_link) ? `<a href="${esc(c.file_link)}" style="color:#001F60;">Open the file</a>` : '')}
    ${row('Notes', esc(c.what_it_tests || c.notes))}
  </table></td></tr>
  <tr><td style="padding:18px 24px 8px;" align="left"><a href="${esc(url)}" style="display:inline-block;background:#001F60;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 22px;border-radius:8px;">Tell us where it’s running</a></td></tr>
  <tr><td style="padding:4px 24px 22px;font-size:12px;color:#6B7BA2;line-height:1.5;">Not running yet? The page has a button for that too.</td></tr>
</table>
<div style="font-size:11px;color:#9ba8c0;padding:12px;">Medaltus · ${esc(brand)} ads</div>
</td></tr></table></body></html>`;
}

async function sendCreativeEmail(c, { reminder = false, test = false, to = CREATIVE_ADS_TO, cc = CREATIVE_ADS_CC } = {}) {
  if (!process.env.ALERTS_API_KEY) throw new Error('ALERTS_API_KEY is not set');
  const subject = `${test ? '[TEST] ' : ''}${reminder ? 'Follow-up: ' : ''}New ${brandLabel(c.brand)} creative: where is it running? (${c.creative_name})`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.ALERTS_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: `Medaltus Reports <${FROM_EMAIL}>`, reply_to: REPLY_TO, to, ...(cc && cc.length ? { cc } : {}), subject, html: emailHtml(c, { reminder, test }) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Resend ${res.status}: ${text.slice(0, 300)}`);
  console.log(`[creative-email] sent ${reminder ? 'reminder' : 'new-creative'} email for ${c.brand}/${c.id} to ${to.join(', ')}${cc && cc.length ? ' cc ' + cc.join(', ') : ''}${test ? ' [TEST]' : ''}`);
  return true;
}

module.exports = {
  CREATIVE_ADS_TO, CREATIVE_ADS_CC, SHEET_CREATIVE_TRACKER, CREATIVE_HEADERS, STATUS_DELIVERED, STATUS_LIVE,
  brandLabel, creativeTab, linkToken, tokenOk, linkUrl, latestById, sendCreativeEmail, emailHtml,
};
