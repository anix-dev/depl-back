# Depletions UI ↔ PostgreSQL ↔ Helmsman (salesman app)

| Depletions UI (Products & SKUs page) | PostgreSQL table (same name as Helmsman) | Helmsman / salesman role | Key columns used by this module |
|-----------------------------------|------------------------------------------|---------------------------|----------------------------------|
| **Distributor** filter / scope (Depletion UI) | **`distributors.id`** | Retail scope — not `suppliers` | Catalog shows `product_lines` where any SKU links via **`distributor_product_mappings`**, **`stocks`** (distributor warehouse), or **`orders`**. Aliases filtered to scoped distributor. |
| **Brand** on product row / add form | `product_lines.supplier_id` → **`suppliers.id`** | Helmsman brand workspace | Still set when **creating** catalog products; not used for page filter. |
| **Product** (Catalog tab) e.g. Blanco, `CM-BLANCO` | **`product_lines`** | Product family / line (not a sellable SKU) | `name`, `alpha_id` (= product code), `description` (= category), `supplier_id`, `status`, `account_manager`, `country`, `ttb_categories`, `warehouse_type` |
| **SKU variant** e.g. `CM-BLN-750`, 750 mL, 6/case | **`products`** | Sellable SKU (`size` + `units_per_case`) | `product_line_id`, `scribebase_id` (= canonical SKU code), `size`, `size_units` (`ml`), `units_per_case`, `upc_code`, `archived_at` / `deleted_at` |
| **Distributor alias** (source file code → canonical SKU) | **`distributor_product_mappings`** | Same *pattern* as **`ankaa_product_mappings`** (external code → `products.id`); depletions adds **distributor + state** | `product_id`, `distributor_id`, `state_id`, `source_sku_code`, `source_label` |
| Distributor list / state validation | **`distributors`**, **`states`**, **`state_distributors`** | Distributor master (already in depl-back) | Alias only allowed when `state_distributors` has that pair |

## Quick glossary

| Term you used | Means in this project |
|---------------|----------------------|
| Depletion **product** | Row in **`product_lines`** (one catalog product / family). |
| Depletion **product SKU** | Row in **`products`** linked via **`product_line_id`**. |
| **Distributor alias** | Row in **`distributor_product_mappings`** pointing at **`products.id`**. |
| Helmsman **product** (salesman API) | Usually **`products`** row (`scribebase_id` = SKU code). |
| Helmsman **product line** | **`product_lines`** row. |

## Depletion retail scope (distributor, not supplier filter)

| Concern | Helmsman inventory query | Depletion app |
|---------|--------------------------|---------------|
| Who you filter by | `suppliers` / `product_line_id` | **`distributors.id`** |
| Warehouse | `storage_locations` | Same; **`owner_type = 'Distributor'`** and **`owner_id = distributors.id`** |
| On-hand | `stocks` → `products.id` | Same |
| Disposition labels | `stock_dispositions` | Same; prefer **`applies_to_distributor`** |
| Outbound / inbound | `orders` + `order_lines` | Same; filter **`orders.distributor_id`** |
| File SKU code | — | **`distributor_product_mappings`** (distributor + state → `products.id`) |

SQL: `sql/002_depletion_distributor_ops.sql` (tables), `sql/003_depletion_distributor_inventory_query.sql` (report query).

## Shared DB vs new DB

- **Shared Helmsman Postgres:** tables `product_lines` / `products` often already exist — run only the `distributor_product_mappings` section (+ optional `ALTER` blocks) from the SQL file.
- **Empty depletion DB:** run the full SQL file to create minimal Helmsman-compatible `product_lines` and `products` plus `distributor_product_mappings`.