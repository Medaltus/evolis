/**
 * api/cron/creative-link-reminder.js
 * GET /api/cron/creative-link-reminder   (Vercel cron, weekdays)
 *   optional ?days=7  — how long after "Not running yet" to follow up
 *   optional ?dryRun=1 — list who would get a reminder, send nothing
 *
 * Added 2026-12-17 per Jaclyn. When the ads manager answers "Not running
 * yet" on the creative-link page, he gets ONE follow-up email after 7
 * days, then never again for that creative. A creative that's live, or
 * already reminded, is skipped. See api/_creative-email.js.
 */
const { ensureTab, appendRows, readRows, getSheetsToken } = require('../config/_sheets_client');
const {
  CREATIVE_EMAILS_ENABLED, CREATIVE_BRANDS, SHEET_CREATIVE_TRACKER, CREATIVE_HEADERS, STATUS_LIVE, latestById, sendCreativeEmail,
} = require('../_creative-email');
// Dashboards without the shared alert helper just log failures.
let sendCronFailureAlert;
try { ({ sendCronFailureAlert } = require('../_alerts')); } catch (_) { sendCronFailureAlert = async (src, msg) => console.error(`[${src}] ${msg}`); }

const CRON = 'creative-link-reminder';
const clean = v => (v == null ? '' : String(v).slice(0, 2000));

module.exports = async function handler(req, res) {
  // CRON_SECRET where the project has one; otherwise Vercel's own cron caller.
  const okAuth = process.env.CRON_SECRET
    ? req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`
    : /^vercel-cron\//.test(String(req.headers['user-agent'] || ''));
  if (!okAuth) return res.status(401).json({ error: 'Unauthorized' });
  if (!CREATIVE_EMAILS_ENABLED) return res.status(200).json({ ok: true, skipped: 'creative emails are turned off' });
  const days = Number.isFinite(+req.query.days) && req.query.days !== '' ? +req.query.days : 7;
  const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
  const cutoff = new Date(Date.now() - days * 864e5).toISOString();
  const sent = [], skipped = [], errors = [];

  try {
    const tabs = CREATIVE_BRANDS; // only this dashboard's brand(s): the creative sheet is shared
    for (const tab of tabs) {
      const rows = await readRows(SHEET_CREATIVE_TRACKER, tab).catch(() => null);
      if (!rows || !rows.length) continue; // no creative tab for this brand yet
      const latest = Object.values(latestById(rows));
      const due = latest.filter(c => c.ads_reply === 'not_running' && !c.reminder_sent_at && c.status !== STATUS_LIVE
        && c.ads_replied_at && String(c.ads_replied_at) <= cutoff);
      if (!due.length) continue;
      if (dryRun) { due.forEach(c => sent.push({ brand: tab, id: c.id, creative: c.creative_name, dryRun: true })); continue; }

      await ensureTab(SHEET_CREATIVE_TRACKER, tab, CREATIVE_HEADERS);
      const token = await getSheetsToken(SHEET_CREATIVE_TRACKER);
      for (const c of due) {
        try {
          await sendCreativeEmail({ ...c, brand: c.brand || tab }, { reminder: true });
          const row = { ...c, reminder_sent_at: new Date().toISOString(), saved_at: new Date().toISOString(), author: 'Reminder email' };
          await appendRows(SHEET_CREATIVE_TRACKER, tab, [CREATIVE_HEADERS.map(h => clean(row[h]))], token);
          sent.push({ brand: tab, id: c.id, creative: c.creative_name });
        } catch (e) {
          errors.push(`${tab}/${c.id}: ${e.message}`);
        }
      }
    }
    if (errors.length) await sendCronFailureAlert(CRON, `Some creative reminders failed: ${errors.join(' | ').slice(0, 800)}`);
    return res.status(200).json({ ok: !errors.length, days, dryRun, sent, skipped, errors });
  } catch (err) {
    await sendCronFailureAlert(CRON, err.message);
    return res.status(500).json({ error: err.message });
  }
};
