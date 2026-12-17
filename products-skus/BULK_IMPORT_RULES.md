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

## Review scenarios (expected status & commit action)

| Scenario | Expected status | On commit |
|----------|-----------------|-----------|
| Same brand, SKU, name and all uploaded attributes match DB | **UNCHANGED** | Skip (not selectable) |
| Same brand + SKU, different product `name` | **UPDATE** | Update name if selected |
| Same brand + SKU + name, different `size_value` | **UPDATE** | Review & update size if selected |
| Same brand + SKU + name, different `units_per_case` | **UPDATE** | Review & update pack if selected |
| Same brand, new SKU | **NEW** | Insert if selected |
| Same brand + name, different SKU | **NEW** | Insert if selected |
| Different valid brand, same SKU code | **NEW** | Insert if selected (key is brand + SKU) |
| Identical row repeated in Excel | **DUPLICATE_FILE** | Skip second and later identical rows |
| Same brand + SKU repeated with different names in Excel | **ERROR** | Reject conflicting rows |
| Same brand + SKU repeated with different bottle sizes in Excel | **ERROR** | Reject conflicting rows |
| `brand_code` not in master brands | **ERROR** | Reject (brands are not auto-created on preview) |
| `brand_code` missing / empty | **ERROR** | Reject |
| `sku_code` missing / empty | **ERROR** | Reject |
| `name` missing / empty | **ERROR** | Reject |
| Negative or non-numeric `size_value` | **ERROR** | Reject |
| Missing, negative, or non-integer `units_per_case` | **ERROR** | Reject |

Upload must include columns: `brand_code`, `sku_code`, `name`, `size_value`, `units_per_case` (when those exist on `products`).