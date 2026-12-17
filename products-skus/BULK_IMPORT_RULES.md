# Products & SKUs — Bulk Import Business Rules

Implementation reference for `/api/products/import/preview` and `/api/products/import/:id/commit`.

## Classifications

| Status | Rule |
|--------|------|
| **NEW** | Authorized brand + SKU not in database → insert on commit. |
| **UPDATE** | Brand + SKU exists; at least one importable attribute differs → show field-level `changes`; apply only if selected. |
| **UNCHANGED** | Brand + SKU exists; all importable attributes match after normalization → never write. |
| **DUPLICATE_FILE** | Later row is **identical** to an earlier row with the same brand_code + sku_code → skip. |
| **ERROR** | Invalid/missing required data, brand not in scope, unknown brand (non-admin), or **conflicting** data for the same brand + SKU within the file → reject row. |

Unique product key: **brand (resolved from `brand_code`) + `sku_code`** within the user’s authorized workspace.

## Columns (dynamic)

- **Fixed in code:** `brand_code` (brand workspace resolution only).
- **Product fields:** loaded from `information_schema` for `public.products` (writable columns).
- **Mapping fields:** loaded from `public.distributor_product_mappings` plus FK `*_code` columns on referenced tables (e.g. distributors).
- **File headers:** any subset of the above; comparison runs only on columns present in the upload (plus `sku_code` when in schema).

## Commit behavior

- User may select/deselect **NEW** and **UPDATE** rows only.
- **UNCHANGED**, **DUPLICATE_FILE**, and **ERROR** rows are not selectable.
- Each selected row is **revalidated** against live data before write; rows that became UNCHANGED are skipped (no redundant updates).
- **Updates** do not overwrite optional DB fields when the sheet cell is empty.
- **Updates** do not remove distributor mappings when mapping columns are empty.
- Products missing from the upload are **not** deleted.
- `created_by` / `updated_by` and `metadata.last_catalog_import_id` record audit on insert/update.

Re-importing the same file with no DB changes should yield all UNCHANGED and **zero** writes on commit.