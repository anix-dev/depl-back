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
3. For distributor inventory / orders: `sql/002_depletion_distributor_ops.sql`, then use `sql/003_depletion_distributor_inventory_query.sql` as the report template.
3. `mountProductsSkus(app, authMiddleware)` in host `index.js`.

Requires: `distributors`, `states`, `state_distributors`, and **`suppliers`** (Helmsman brand workspace) when integrated. Catalog uses `product_lines.supplier_id` → `suppliers.id`. Optional `brands.supplier_id` links depletion onboarding to the same ids.