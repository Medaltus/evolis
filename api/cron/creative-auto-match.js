/**
 * api/cron/creative-auto-match.js
 * ADDED 2026-12-17 per Jaclyn — fills in where a logged creative is running,
 * from Amazon's own ad setup (see api/_creative-match.js for how matching
 * works). Runs on évolis only (the Creative Tracker sheet is shared by every
 * brand dashboard), after cron/sync-ad-creatives.js.
 *
 * For each creative (newest row per id) in each brand's tracker tab:
 *   - STRONG match → append a new row with the same id, author "Auto-match",
 *     filling ONLY blank fields: campaigns, ad_type, live_date, asset_ids.
 *     status moves "Delivered · not in ads yet" → "Live in ads" only when at
 *     least one matched campaign is enabled; no other status is ever changed.
 *     notes gets "Auto-matched by name" / "Auto-matched by asset ID" so a bad
 *     name match is easy to spot.
 *   - WEAK match → campaigns are NOT filled; the campaigns found go in
 *     suggested_campaigns (new row, author "Auto-match") for the dashboard
 *     to show as "Found automatically, confirm?".
 *   - Anything the ads manager entered is never touched: a creative whose
 *     newest row is by "Ads manager", or has ads_reply set, is left alone.
 *   - Nothing to fill → no row.
 *   - Creatives RUNNING in ads (enabled campaign, impressions in the last 31
 *     days) that no tracker row covers get a new row: author "Auto-match",
 *     status "Live in ads", creative_name = the Amazon file name, format,
 *     product (when all its ASINs are one product), campaigns, ad_type,
 *     live_date, asset_ids, notes "Found in Amazon ads". The creative manager
 *     adds made_by / delivered_date / file_link later.
 *   - Also extends old tracker header rows with the new columns.
 * No emails.
 *
 * Params: ?dryRun=1 (log only) · ?brand=just-bjorn · ?id=<creative id> ·
 *         ?test=1 (use the "<brand> test" tabs instead)
 * Schedule: daily 45 6 * * * UTC (~1:45 AM ET), after sync-ad-creatives (6:10 / 6:25).
 */
const { ensureTab, appendRows, readRows, getSheetsToken } = require('../config/_sheets_client');
const { sendCronFailureAlert } = require('../_alerts');
const brands = require('../config/brands');
const { SHEET_CREATIVE_TRACKER, CREATIVE_HEADERS, STATUS_DELIVERED, STATUS_LIVE, creativeTab, latestById, ensureCreativeHeader } = require('../_creative-email');
const crypto = require('crypto');
const { loadBrandAds, matchCreative, runningUnits, productForAsins, norm, split } = require('../_creative-match');

const CRON = 'creative-auto-match';
const clean = v => (v == null ? '' : String(v).slice(0, 4000));
const blank = v => !String(v == null ? '' : v).trim();

module.exports = async (req, res) => {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Unauthorized' });
  const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
  const test = req.query.test === '1';
  const onlyBrand = req.query.brand ? String(req.query.brand).toLowerCase() : '';
  const onlyId = req.query.id ? String(req.query.id) : '';
  const brandTabs = [...new Set(brands.map(b => b.tabName))].filter(b => !onlyBrand || b === onlyBrand);
  const written = [], suggested = [], added = [], skipped = [], errors = [];

  try {
    const token = dryRun ? null : await getSheetsToken(SHEET_CREATIVE_TRACKER);
    for (const brand of brandTabs) {
      await new Promise(r => setTimeout(r, 1500)); // spread Sheets reads (read quota)
      const tab = creativeTab(brand, test);
      const rows = await readRows(SHEET_CREATIVE_TRACKER, tab).catch(() => null);
      const ads = await loadBrandAds(brand);
      if (!rows && !ads.ads.length) continue;                     // brand not in ads or tracker
      if (rows && !dryRun) await ensureCreativeHeader(tab, token); // extend old header rows (asset_ids, suggested_campaigns)
      if (!ads.ads.length) { skipped.push({ brand, reason: 'no creatives data for this brand yet' }); continue; }
      const all = rows || [];
      const latestAll = Object.values(latestById(all));
      const latest = latestAll.filter(c => !onlyId || c.id === onlyId);
      const out = [];
      const claimed = new Set();                                   // asset IDs already tied to a logged creative
      latestAll.forEach(c => split(c.asset_ids).forEach(id => claimed.add(id)));

      for (const c of latest) {
        const m = await matchCreative(c, ads).catch(e => { errors.push(`${brand}/${c.id}: ${e.message}`); return null; });
        if (!m) continue;
        if (m.strength === 'strong') m.asset_ids.forEach(id => claimed.add(id));
        const info = { brand, id: c.id, creative: c.creative_name, strength: m.strength, via: m.via, campaigns: m.campaigns,
          ad_type: m.ad_type, live_date: m.live_date, live_date_source: m.live_date_source, asset_ids: m.asset_ids, any_enabled: m.any_enabled };
        // Never write over the ads manager: his row stays the newest one
        if (String(c.author || '').trim() === 'Ads manager' || !blank(c.ads_reply)) {
          skipped.push({ ...info, reason: 'ads manager has answered — left as is' });
          continue;
        }
        const fill = {};
        if (m.strength === 'strong') {
          if (blank(c.campaigns)) fill.campaigns = m.campaigns.join(' | ');
          if (blank(c.ad_type)) fill.ad_type = m.ad_type;
          if (blank(c.live_date) && m.live_date) fill.live_date = m.live_date;
          if (blank(c.asset_ids)) fill.asset_ids = m.asset_ids.join(' | ');
          if (String(c.status || '').trim() === STATUS_DELIVERED && m.any_enabled) fill.status = STATUS_LIVE;
          if (Object.keys(fill).length) {
            const tag = m.via === 'asset_id' ? 'Auto-matched by asset ID' : 'Auto-matched by name';
            if (!String(c.notes || '').includes(tag)) fill.notes = blank(c.notes) ? tag : `${c.notes} · ${tag}`;
          }
        } else {
          // WEAK: suggestion only — saved for the dashboard to ask "Found automatically, confirm?"
          const linked = split(c.campaigns);
          const sugg = m.campaigns.filter(n => !linked.includes(n)).join(' | ');
          if (sugg && sugg !== String(c.suggested_campaigns || '').trim()) fill.suggested_campaigns = sugg;
        }
        if (!Object.keys(fill).length) { skipped.push({ ...info, reason: 'nothing blank to fill' }); continue; }
        const row = { ...c, ...fill, author: 'Auto-match', saved_at: new Date().toISOString() };
        out.push(CREATIVE_HEADERS.map(h => clean(row[h])));
        (m.strength === 'strong' ? written : suggested).push({ ...info, filled: fill });
      }

      // Creatives running in ads that nobody logged → add them
      if (!onlyId) {
        for (const u of runningUnits(ads)) {
          if (u.asset_ids.some(id => claimed.has(id))) continue;
          if (latestAll.some(c => u.name && norm(c.creative_name) === norm(u.name))) continue;
          const row = {
            id: crypto.randomUUID(), brand, creative_name: u.name || `${u.format} running in ${u.campaigns[0]}`, format: u.format,
            product: await productForAsins(u.asins), made_by: '', delivered_date: '', file_link: '',
            ad_type: u.ad_type, campaigns: u.campaigns.join(' | '), live_date: u.live_date, status: STATUS_LIVE,
            what_it_tests: '', notes: 'Found in Amazon ads', author: 'Auto-match', saved_at: new Date().toISOString(),
            asset_ids: u.asset_ids.join(' | '),
          };
          u.asset_ids.forEach(id => claimed.add(id));
          out.push(CREATIVE_HEADERS.map(h => clean(row[h])));
          added.push({ brand, creative: row.creative_name, format: row.format, product: row.product, ad_type: row.ad_type,
            campaigns: u.campaigns, live_date: row.live_date, asset_ids: u.asset_ids });
        }
      }
      if (out.length && !dryRun) {
        await ensureTab(SHEET_CREATIVE_TRACKER, tab, CREATIVE_HEADERS);
        await ensureCreativeHeader(tab, token);
        await appendRows(SHEET_CREATIVE_TRACKER, tab, out, token);
      }
    }
    if (errors.length) await sendCronFailureAlert(CRON, errors.join(' | ').slice(0, 1200));
    return res.status(200).json({ ok: !errors.length, dryRun, test, counts: { written: written.length, suggested: suggested.length, added: added.length }, written, suggested, added, skipped, errors });
  } catch (err) {
    await sendCronFailureAlert(CRON, err.message);
    return res.status(500).json({ error: err.message });
  }
};
