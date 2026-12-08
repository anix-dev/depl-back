# Products & SKUs module (portable)

Uses **Helmsman table names**. See **`TABLE_MAPPING.md`** for Depletions UI ↔ DB ↔ salesman.

| Depletions concept | Table |
|--------------------|--------|
| Product (CM-BLANCO) | `product_lines` |
| SKU (CM-BLN-750) | `products` |
| Distributor alias | `distributor_product_mappings` (pattern: `ankaa_product_mappings`) |

## Install

1. Copy this folder.
2. Run `sql/001_depletion_product_catalog.sql` (skip `CREATE TABLE product_lines/products` if shared Helmsman DB already has them).
3. `mountProductsSkus(app, authMiddleware)` in host `index.js`.

Requires: `brands`, `distributors`, `states`, `state_distributors`. Brand scope uses `product_lines.supplier_id` (align `brands.id` with `suppliers.id` when integrated).