/**
 * api/creative-test-email.js
 * GET /api/creative-test-email?brand=evolis[&reminder=1]
 *
 * Added 2026-12-17 per Jaclyn — try the creative tracker's ads-manager
 * email end to end without bothering the ads team. Saves a sample
 * creative to a separate "<brand> test" tab of the creative tracker
 * sheet (never shown on the dashboard, never scanned by the reminder
 * cron) and emails ONLY the address(es) below, subject "[TEST]".
 * The link in it opens the real one-screen page with real campaigns;
 * answers are saved to the test tab only.
 *   ?reminder=1 sends the one-week follow-up version instead.
 * Recipients are fixed here, so this endpoint can't email anyone else.
 */
const crypto = require('crypto');
const { ensureTab, appendRows, getSheetsToken } = require('./config/_sheets_client');
const { SHEET_CREATIVE_TRACKER, CREATIVE_HEADERS, STATUS_DELIVERED, creativeTab, sendCreativeEmail } = require('./_creative-email');

const TEST_TO = ['jsonberg@medaltus.com'];

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const brand = String(req.query.brand || 'evolis').trim().toLowerCase();
  if (!/^[a-z0-9 _-]{1,60}$/.test(brand)) return res.status(400).json({ error: 'Unexpected brand' });
  const reminder = req.query.reminder === '1';
  try {
    const now = new Date();
    const delivered = new Date(now.getTime() - 3 * 864e5).toISOString().slice(0, 10);
    const row = {
      id: crypto.randomUUID(), brand, creative_name: 'Sample video (test)', format: 'Video', product: 'Reverse Activator',
      made_by: 'Creative team', delivered_date: delivered, file_link: '', ad_type: '', campaigns: '', live_date: '',
      status: STATUS_DELIVERED, what_it_tests: 'Test of the ads-manager email', notes: '', author: 'Test email', saved_at: now.toISOString(),
      ads_reply: '', ads_replied_at: '', reminder_sent_at: '',
    };
    const tab = creativeTab(brand, true);
    await ensureTab(SHEET_CREATIVE_TRACKER, tab, CREATIVE_HEADERS);
    const token = await getSheetsToken(SHEET_CREATIVE_TRACKER);
    await appendRows(SHEET_CREATIVE_TRACKER, tab, [CREATIVE_HEADERS.map(h => String(row[h] ?? ''))], token);
    await sendCreativeEmail(row, { reminder, test: true, to: TEST_TO, cc: [] });
    return res.status(200).json({ ok: true, sent_to: TEST_TO, reminder, id: row.id });
  } catch (err) {
    console.error('[creative-test-email]', err);
    return res.status(500).json({ error: err.message });
  }
};
