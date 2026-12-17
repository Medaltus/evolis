/**
 * api/creative-notify.js
 * POST /api/creative-notify
 * Body: { brand, brand_label, creative: {...}, link_url, reminder, test }
 *
 * Added 2026-12-17 per Jaclyn. The ONE place every brand dashboard's
 * Creative Tracker emails go out from. Other dashboards (Just Bjorn, etc.)
 * have no Resend setup of their own; their _creative-email.js posts here
 * (CREATIVE_EMAIL_RELAY) and évolis sends with its own Resend key.
 *
 * Recipients are NOT taken from the request. They're set in
 * _creative-email.js (CREATIVE_ADS_TO / CREATIVE_ADS_CC, or TEST_TO for
 * tests), so they're controlled here for every brand, and this endpoint
 * can't be used to email anyone else.
 * The "where is it running" link must point at a medaltus.com page.
 */
const { deliverCreativeEmail } = require('./_creative-email');

const clean = (v, n = 500) => (v == null ? '' : String(v).slice(0, n));

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const b = req.body || {};
    const brand = clean(b.brand, 60).trim().toLowerCase();
    if (!/^[a-z0-9 _-]{1,60}$/.test(brand)) return res.status(400).json({ error: 'Unexpected brand' });
    let url;
    try { url = new URL(String(b.link_url || '')); } catch (_) { return res.status(400).json({ error: 'link_url is missing or invalid' }); }
    if (url.protocol !== 'https:' || !(url.hostname === 'medaltus.com' || url.hostname.endsWith('.medaltus.com'))) {
      return res.status(400).json({ error: 'link_url must be an https medaltus.com page' });
    }
    const c = b.creative || {};
    if (!clean(c.creative_name)) return res.status(400).json({ error: 'creative.creative_name is required' });
    const creative = {
      brand, id: clean(c.id, 80), creative_name: clean(c.creative_name, 200), format: clean(c.format, 80), product: clean(c.product, 200),
      made_by: clean(c.made_by, 120), delivered_date: clean(c.delivered_date, 10), file_link: clean(c.file_link, 1000),
      what_it_tests: clean(c.what_it_tests, 400), notes: clean(c.notes, 400),
    };
    await deliverCreativeEmail(creative, { reminder: !!b.reminder, test: !!b.test, url: url.toString(), brand_label: clean(b.brand_label, 60) });
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[creative-notify]', err);
    return res.status(500).json({ error: err.message });
  }
};
