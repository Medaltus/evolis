/**
 * api/cron/_order-lines.js
 * ADDED 2026-12-18 per Jaclyn — Amazon's orders flat file has one row per
 * ORDER ITEM, and one order can hold the same SKU on two separate items
 * (e.g. Amala 113-7219113-4864242 on Nov 9: two lines of 2 × Firming Comple
 * Cream 15 ml = 4 units / $190.08). The orders sheets keep one row per
 * order_id + sku, so the second line used to replace (or be collapsed into)
 * the first and the order showed 2 units / $95.04. This merges same-SKU lines
 * of one order into one row BEFORE writing: quantities, prices and discounts
 * are added up, promotion IDs combined, everything else taken from the first
 * line. Orders with one line per SKU (almost all) come back unchanged.
 */

const SUM_FIELDS = ['quantity', 'quantity-purchased', 'quantity-shipped', 'item-price', 'item-tax',
  'shipping-price', 'shipping-tax', 'gift-wrap-price', 'gift-wrap-tax',
  'item-promotion-discount', 'ship-promotion-discount', 'promotion-discount'];

function mergeSameSkuLines(rows) {
  const out = [], byKey = new Map();
  let merged = 0;
  for (const row of rows || []) {
    const oid = row['amazon-order-id'] || row['order-id'] || '';
    const sku = row['sku'] || row['seller-sku'] || '';
    if (!oid || !sku) { out.push(row); continue; }
    const key = `${oid}||${sku}`;
    const first = byKey.get(key);
    if (!first) { const copy = { ...row }; byKey.set(key, copy); out.push(copy); continue; }
    merged++;
    for (const f of SUM_FIELDS) {
      if (!(f in row) && !(f in first)) continue;
      const total = (parseFloat(first[f] || '0') || 0) + (parseFloat(row[f] || '0') || 0);
      first[f] = String(Math.round(total * 100) / 100);
    }
    const promos = new Set([first['promotion-ids'], row['promotion-ids']].join(',').split(',').map(s => s.trim()).filter(Boolean));
    if ('promotion-ids' in first) first['promotion-ids'] = [...promos].join(',');
  }
  return { rows: out, merged };
}

module.exports = { mergeSameSkuLines };
