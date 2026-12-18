# Products & SKUs module

Catalog model: **`brands` → `products`** (SKU + size + pack in one table).  
`product_lines` is deprecated — see `sql/004_drop_product_lines_use_brands_products.sql`.

| Concept | Table |
|---------|--------|
| Brand | `brands` |
| Product / SKU | `products` (`brand_id`, `sku_code`, `size_value`, …) |
| Distributor alias | `distributor_product_mappings` |

## Install

1. Ensure `brands` + `products` exist (depletion schema).
2. Run `sql/004_drop_product_lines_use_brands_products.sql` to detach / soft-retire `product_lines`.
3. `mountProductsSkus(app, authMiddleware)` in host `index.js`.

Requires: `brands`, `products`, `distributors`, `states`, `state_distributors`.
