/**
 * api/cron/_oos-bundles.js
 * ADDED 2026-12-11 per Jaclyn — shared helper for sync-oos-history.js and
 * sync-oos-history-backfill.js.
 *
 * Bundles and VMPs (virtual multi-packs) are VIRTUAL on Amazon: Amazon always
 * reports their own inventory as 0, because what they can actually sell comes
 * from their component SKUs. So a bundle's stock is NEVER read from its own
 * row. It is the lowest stock among its components, each divided by how many
 * of that component one bundle uses:
 *     bundle stock = min over components of floor(component stock / qty per bundle)
 *
 * WHAT COUNTS AS A BUNDLE
 *   - master SKU list (Product Short Name tab, gid 164358627) "SKU Type" = BUNDLE
 *   - any SKU starting VMP_
 *   - any SKU with a "+" in it (e.g. EVO0001+04), even if it isn't on the master list
 *
 * WHERE THE COMPONENTS COME FROM (first one that works)
 *   1. master list "Bundle SKUs" column, e.g. "EVO0001, EVO0004" or
 *      "CLC0200 (x2), CLC0201 (x2)". A SKU listed twice counts as 2.
 *      For a VMP_<SKU>_<N>_PK with a single component listed once, the pack
 *      size N in the name is used as the quantity (e.g. VMP_ERA0007.1_4_PK → 4).
 *   2. the SKU name itself, when that column is blank:
 *        HOL0001+16+54   → HOL0001, HOL0016, HOL0054
 *        HOL0001+39.1    → HOL0001, HOL0039.1
 *        VMP_JBJ0004_2_PK → JBJ0004 ×2
 *   3. otherwise the bundle can't be worked out (e.g. ALA-DS-RIT, D4-2338-19KQ)
 *      and is LEFT OUT of the OOS log entirely — never logged from its own 0.
 *
 * COMPONENT STOCK is matched by ASIN (from the master list): every Products
 * Cache row for that ASIN that day is added up — so SVA0001 finds
 * SVA0001-stickerless, and a product split across a stickered and a
 * stickerless SKU counts both, the way Amazon's virtual bundles draw on the
 * component ASIN. If the master list has no ASIN for a component, its SKU is
 * matched instead (also trying -stickerless / -label versions of it).
 *
 * A bundle is also left alone for a day if any of its components is missing
 * from that day's Products Cache snapshot (same rule as a missing SKU: no
 * guessing, any open period is carried forward unchanged).
 *
 * Canada: a bundle SKU ending -CA that isn't on the master list uses its base
 * SKU's components, each with -CA added when that -CA SKU is in the snapshot.
 */

const MASTER_GID = '164358627';

// ── Load the master list's bundles ─────────────────────────────────────────
// Returns { bundles: Map(SKU_UPPER -> { components: [{sku, qty}] | null, source }), warnings: [], deletedSkus: Set }
async function loadBundles() {
  const rows = await csv(process.env.SHEET_MASTER_SKU_LIST, MASTER_GID);
  const head = (rows[0] || []).map(h => String(h).trim().toLowerCase());
  const col = (n, f) => { const i = head.indexOf(n.toLowerCase()); return i >= 0 ? i : f; };
  const iSku = col('SKU', 1), iType = col('SKU Type', 9), iParts = col('Bundle SKUs', 11);
  const iStatus = col('Status', 7), iName = col('Product Short Name', 2), iAsin = col('ASIN', 0);

  const bundles = new Map();
  const warnings = [];
  const deletedSkus = new Set(); // Status DELETED, or Product Short Name starting "DISCONTINUED"
  const asinBySku = new Map();   // SKU_UPPER -> ASIN (first one listed)
  for (const r of rows.slice(1)) {
    const sku = String(r[iSku] || '').trim();
    if (!sku) continue;
    const asin = String(r[iAsin] || '').trim().toUpperCase();
    if (/^B0[A-Z0-9]{8}$/.test(asin) && !asinBySku.has(sku.toUpperCase())) asinBySku.set(sku.toUpperCase(), asin);
    if (String(r[iStatus] || '').trim().toUpperCase() === 'DELETED' || /^DISCONTINUED\b/i.test(String(r[iName] || '').trim())) deletedSkus.add(sku);
    const isBundle = /bundle/i.test(String(r[iType] || '')) || isBundleSku(sku);
    if (!isBundle) continue;
    const key = sku.toUpperCase();
    if (bundles.has(key) && bundles.get(key).components) continue; // first row with components wins

    let components = parseBundleColumn(String(r[iParts] || ''));
    let source = 'Bundle SKUs column';
    if (components) {
      const pack = vmpPack(sku);
      if (pack && components.length === 1 && components[0].qty < pack) components[0].qty = pack;
      const fromName = componentsFromName(sku);
      if (fromName && !sameSkus(fromName, components)) {
        warnings.push(`${sku}: Bundle SKUs column lists ${components.map(c => c.sku).join(', ')} but the SKU name suggests ${fromName.map(c => c.sku).join(', ')} — using the column`);
      }
    } else {
      components = componentsFromName(sku);
      source = components ? 'SKU name' : 'none';
    }
    bundles.set(key, { components, source });
  }
  bundles.asinBySku = asinBySku; // used by componentsFor
  return { bundles, warnings, deletedSkus };
}

// Is this SKU a bundle/VMP by its name alone?
function isBundleSku(sku) {
  return /^VMP_/i.test(sku) || String(sku).includes('+');
}

// Components for one bundle SKU, adjusted to the SKUs present in the snapshot.
// Returns [{sku, qty}] or null if it can't be worked out.
function componentsFor(sku, bundles, snapshotSkus) {
  const key = String(sku).trim().toUpperCase();
  const isCa = /-CA$/i.test(key);
  const base = key.replace(/-CA$/i, '');
  const entry = bundles.get(key) || (isCa ? bundles.get(base) : null);
  const comps = (entry && entry.components) || componentsFromName(isCa ? base : key);
  if (!comps) return null;
  const asinBySku = bundles.asinBySku || new Map();
  return comps.map(c => {
    const ca = `${c.sku}-CA`;
    const pick = isCa && snapshotSkus.has(ca.toUpperCase()) ? ca : c.sku;
    return { sku: pick, qty: c.qty, asin: asinBySku.get(c.sku.toUpperCase()) || asinBySku.get(pick.toUpperCase()) || '' };
  });
}

// Bundle stock for one day. snapshot = Map(SKU_UPPER -> products row).
// Returns { fba, fbm } units, or null if a component is missing from the day.
function bundleStock(components, snapshot) {
  let fba = Infinity, fbm = Infinity;
  for (const c of components) {
    const rows = componentRows(c, snapshot);
    if (!rows.length) return null;
    let f = 0, s = 0;
    for (const row of rows) {
      f += Math.max(0, parseInt(row.fulfillable_quantity, 10) || 0);
      s += Math.max(0, parseInt(row.seller_fulfilled_quantity, 10) || 0);
    }
    fba = Math.min(fba, Math.floor(f / c.qty));
    fbm = Math.min(fbm, Math.floor(s / c.qty));
  }
  return { fba, fbm };
}

// The day's Products Cache rows for one component: by ASIN, else by SKU
// (exact, then -stickerless / -label versions).
function componentRows(c, snapshot) {
  if (c.asin) {
    const byAsin = [];
    snapshot.forEach(row => { if (String(row.asin || '').trim().toUpperCase() === c.asin) byAsin.push(row); });
    if (byAsin.length) return byAsin;
  }
  const k = c.sku.toUpperCase();
  for (const v of [k, `${k}-STICKERLESS`, `${k}-LABEL`]) if (snapshot.has(v)) return [snapshot.get(v)];
  return [];
}

// ── Parsing ────────────────────────────────────────────────────────────────
// "EVO0001, EVO0004" / "CLC0200 (x2), CLC0201 (x2)" / "SVA0002, SVA0002"
function parseBundleColumn(text) {
  const parts = String(text).split(/[,;\n]/).map(s => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const qty = new Map();
  for (const p of parts) {
    const m = p.match(/^(.+?)\s*(?:\(\s*x\s*(\d+)\s*\)|\s+x\s*(\d+))?$/i);
    const sku = (m ? m[1] : p).trim();
    const n = parseInt((m && (m[2] || m[3])) || '1', 10) || 1;
    if (sku) qty.set(sku, (qty.get(sku) || 0) + n);
  }
  return Array.from(qty, ([sku, q]) => ({ sku, qty: q }));
}

// "HOL0001+16+54" → HOL0001, HOL0016, HOL0054 ; "VMP_JBJ0004_2_PK" → JBJ0004 ×2
function componentsFromName(sku) {
  const s = String(sku).trim();
  const vmp = s.match(/^VMP_(.+)_(\d+)_PK$/i);
  if (vmp) return [{ sku: vmp[1].replace(/-stickerless$/i, ''), qty: parseInt(vmp[2], 10) || 1 }];
  const m = s.match(/^([A-Za-z]+)(\d+(?:\.\d+)?)((?:\+[A-Za-z]*\d+(?:\.\d+)?)+)$/);
  if (!m) return null;
  const prefix = m[1].toUpperCase(), width = m[2].split('.')[0].length;
  const out = [{ sku: prefix + m[2], qty: 1 }];
  for (const part of m[3].split('+').filter(Boolean)) {
    const pm = part.match(/^([A-Za-z]*)(\d+)(\.\d+)?$/);
    if (!pm) return null;
    const pre = pm[1] ? pm[1].toUpperCase() : prefix;
    out.push({ sku: pre + (pm[1] ? pm[2] : pm[2].padStart(width, '0')) + (pm[3] || ''), qty: 1 });
  }
  const qty = new Map();
  out.forEach(c => qty.set(c.sku, (qty.get(c.sku) || 0) + c.qty));
  return Array.from(qty, ([k, q]) => ({ sku: k, qty: q }));
}

function vmpPack(sku) {
  const m = String(sku).match(/^VMP_.+_(\d+)_PK$/i);
  return m ? parseInt(m[1], 10) : null;
}

function sameSkus(a, b) {
  const x = a.map(c => c.sku.toUpperCase()).sort().join(','), y = b.map(c => c.sku.toUpperCase()).sort().join(',');
  return x === y;
}

async function csv(id, gid) {
  if (!id) throw new Error('SHEET_MASTER_SKU_LIST env var not set');
  const r = await fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`);
  if (!r.ok) throw new Error(`master SKU list CSV → ${r.status}`);
  const text = await r.text(); const out = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cur); cur = ''; } else if (c === '\n') { row.push(cur); out.push(row); row = []; cur = ''; } else if (c !== '\r') cur += c; }
  if (cur || row.length) { row.push(cur); out.push(row); }
  return out;
}

module.exports = { loadBundles, isBundleSku, componentsFor, bundleStock, parseBundleColumn, componentsFromName };
