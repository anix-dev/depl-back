-- Run on Helmsman Postgres. Produces rows for Depletions product import template.
--
-- IMPORTANT: brand_code must match public.brands.brand_code in Depletions (onboarding),
-- OR use supplier alpha_id below — not abbreviations from product_lines.name.
--
-- Depletion template columns: brand_code, sku_code, name, description, product_line, ...

WITH deduped_products AS (
  SELECT DISTINCT ON (p.monday_id)
         p.*,
         pl.id   AS pl_id,
         pl.name AS pl_name,
         s.alpha_id AS supplier_code,
         s.name AS supplier_name
  FROM products p
  INNER JOIN product_lines pl ON pl.id = p.product_line_id
  INNER JOIN suppliers s ON s.id = pl.supplier_id
  WHERE p.deleted_at IS NULL
    AND p.archived_at IS NULL
    AND p.packaging_material_id IS NULL
    AND s.deleted_at IS NULL
    AND NULLIF(BTRIM(p.scribebase_id::text), '') IS NOT NULL
  ORDER BY
    p.monday_id,
    p.updated_at DESC NULLS LAST,
    p.id DESC
),
normalized AS (
  SELECT
    d.*,
    CAST(NULLIF(BTRIM(d.size::text), '') AS numeric) AS size_num,
    d.units_per_case::numeric AS upc_num,
    UPPER(
      REGEXP_REPLACE(BTRIM(COALESCE(d.size_units, 'ml')), '[^A-Za-z]', '', 'g')
    ) AS unit_raw
  FROM deduped_products d
  WHERE NULLIF(BTRIM(d.size::text), '') IS NOT NULL
    AND BTRIM(d.size::text) ~ '^[0-9]+(\.[0-9]+)?$'
),
with_unit AS (
  SELECT
    n.*,
    CASE n.unit_raw
      WHEN 'ML' THEN 'ML'
      WHEN 'MILLILITER' THEN 'ML'
      WHEN 'MILLILITERS' THEN 'ML'
      WHEN 'L' THEN 'L'
      WHEN 'LITER' THEN 'L'
      WHEN 'LITERS' THEN 'L'
      WHEN 'LITRE' THEN 'L'
      WHEN 'LITRES' THEN 'L'
      WHEN 'OZ' THEN 'OZ'
      WHEN 'OUNCE' THEN 'OZ'
      WHEN 'OUNCES' THEN 'OZ'
      WHEN 'FL' THEN 'OZ'
      WHEN 'FLOZ' THEN 'OZ'
      WHEN 'CL' THEN 'CL'
      WHEN 'CENTILITER' THEN 'CL'
      WHEN 'CENTILITERS' THEN 'CL'
      ELSE NULL
    END AS size_unit_norm
  FROM normalized n
  WHERE n.size_num > 0
    AND n.upc_num IS NOT NULL
    AND n.upc_num > 0
    AND n.upc_num = FLOOR(n.upc_num)
)
SELECT
  UPPER(
    COALESCE(
      NULLIF(BTRIM(w.supplier_code::text), ''),
      NULLIF(REGEXP_REPLACE(BTRIM(w.supplier_name), '(\m\w)\w*\s*', '\1', 'g'), ''),
      'XX'
    )
  ) AS brand_code,
  BTRIM(w.scribebase_id::text) AS sku_code,
  BTRIM(w.name) AS name,
  NULLIF(BTRIM(w.description), '') AS description,
  NULLIF(BTRIM(w.pl_name), '') AS product_line,
  ROUND(w.size_num, 4) AS size_value,
  w.size_unit_norm AS size_unit,
  FLOOR(w.upc_num)::integer AS units_per_case,
  NULLIF(BTRIM(w.upc_code), '') AS upc_code,
  NULLIF(BTRIM(w.scc_code), '') AS scc_code,
  NULLIF(BTRIM(w.inventory_label), '') AS inventory_label,
  'ACTIVE' AS status,
  -- Leave blank for product-only import (no distributor mappings on commit):
  ''::text AS distributor_code,
  ''::text AS state_code,
  ''::text AS source_sku,
  ''::text AS source_product_name
FROM with_unit w
WHERE w.size_unit_norm IS NOT NULL
ORDER BY brand_code, sku_code, name;