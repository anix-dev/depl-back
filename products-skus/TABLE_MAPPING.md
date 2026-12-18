# Depletions UI ↔ PostgreSQL catalog

| Depletions UI (Products & SKUs) | PostgreSQL table | Role | Key columns |
|---------------------------------|------------------|------|-------------|
| **Brand** filter / form | **`brands`** | Brand master | `id`, `brand_name`, `brand_code` |
| **Product / SKU** (Catalog row) | **`products`** | Sellable SKU under a brand | `brand_id`, `name`, `sku_code`, `size_value`, `size_unit`, `units_per_case`, `upc_code`, `status` |
| **Distributor alias** | **`distributor_product_mappings`** | File code/label → our SKU | `product_id`, `distributor_id`, `state_id`, `distributor_sku`, `distributor_product_name` |
| Distributor / state | **`distributors`**, **`states`**, **`state_distributors`** | Alias scope | — |

## Model

```
brands
  └── products   (SKU + size + pack + item code — one table)
```

**`product_lines` is deprecated** and unused by the app. Run `sql/004_drop_product_lines_use_brands_products.sql` to detach FKs / soft-retire rows.

## Glossary

| Term | Means |
|------|--------|
| Brand | Row in **`brands`** |
| Product / SKU | Row in **`products`** (`staging.sku_id` → `products.id`) |
| Distributor alias | **`distributor_product_mappings`** → `products.id` |

## SQL

- `sql/001_depletion_product_catalog.sql` — legacy Helmsman-shaped greenfield (do not prefer for new DBs)
- `sql/004_drop_product_lines_use_brands_products.sql` — flatten to brands → products
