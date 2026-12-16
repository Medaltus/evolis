/**
 * api/config/product-offer-columns.js
 * ADDED 2026-10-20 — the Products Cache columns owned by
 * api/cron/sync-product-offers.js, placed after sync-products.js's own
 * columns (after qty_on_hand). Shared so sync-products.js knows they exist:
 * its header check expects an exact match, and its ?force=true clear step
 * must keep these columns instead of wiping them.
 */
module.exports = {
  OFFER_HEADERS: [
    'alt_seller_count',   // other sellers on this ASIN (excludes NewDerm / High On Love)
    'alt_sellers',        // their names (from the seller_names tab) or seller IDs, " | "-separated
    'alt_seller_links',   // storefront links for each, same order
    'buybox_owner',       // "us", another seller's name/ID, or "none" (no Buy Box shown)
    'lowest_alt_price',   // lowest other-seller price incl. shipping
    'offers_synced_at',   // when this row's offer data was written (Eastern)
  ],
  // ADDED 2026-11-13 — written by sync-products.js, AFTER the offer columns
  // (so nothing existing moves). One cell per SKU per day: each image slot's
  // current Amazon image ID, e.g. "MAIN:71aBc… | PT01:81xYz…". A replaced
  // image (new infographic, new main photo) shows up as a changed ID.
  //
  // ADDED 2026-12-16 per Jaclyn — the reserved_quantity breakdown, right after
  // images (same write, same row call). reserved_quantity (column E) stays the
  // TOTAL so nothing that reads it changes. Seller Central shows FC transfer
  // under "On-hand"; the API files it under reserved.
  //   fc_transfer_quantity             reservedQuantity.pendingTransshipmentQuantity (moving between Amazon warehouses — sellable soon)
  //   fc_processing_quantity           reservedQuantity.fcProcessingQuantity (being checked in / processed — sellable soon)
  //   customer_order_reserved_quantity reservedQuantity.pendingCustomerOrderQuantity (already sold — NOT stock)
  // Rows written before 2026-12-16 have these blank.
  IMAGE_HEADERS: ['images', 'fc_transfer_quantity', 'fc_processing_quantity', 'customer_order_reserved_quantity'],
};
