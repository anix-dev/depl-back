-- Depletion distributor-scoped inventory summary (Helmsman logic, supplier → distributor)
--
-- Parameters (use from app):
--   :distributor_id     bigint  — required (logged-in / selected distributor)
--   :product_line_ids   bigint[] — optional catalog product filter
--   :storage_location_ids bigint[] — optional warehouse filter
--
-- Catalog spine (unchanged): suppliers ← product_lines ← products (SKU)
-- Depletion spine: distributors ← storage_locations ← stocks → products
--                  distributors ← orders ← order_lines → products

-- Example (replace $1 $2 $3 with your driver params):

/*
SELECT
  tb2.id AS product_id,
  tb2.distributor_id,
  tb2.distributor_name,
  tb2.product AS sku_name,
  tb2.product_line,
  tb2.brand AS supplier_name,
  tb2.storage_name,
  tb2.in_bond,
  tb2.tax_paid,
  tb2.allocated,
  tb2.total,
  tb2.available,
  CASE
    WHEN p.abv IS NOT NULL THEN CONCAT(p.abv, '%')
    ELSE '-'
  END AS abv,
  p.units_per_case,
  p.size,
  p.size_units,
  tbl_3months.quantity / 3 AS three_month_avg,
  tbl_6months.quantity / 6 AS six_month_avg,
  tb2.scribebase_id,
  COALESCE(inbound_data.inbound_qty, 0) AS inbound_qty,
  inbound_data.eta
FROM (
  SELECT
    tbl.id,
    tbl.distributor_id,
    tbl.distributor_name,
    tbl.product,
    tbl.product_line,
    tbl.brand,
    tbl.scribebase_id,
    SUM(CASE WHEN tbl.disposition = 'Held In Bond' THEN tbl.raw_value ELSE 0 END) AS in_bond,
    SUM(CASE WHEN tbl.disposition = 'Tax Paid' THEN tbl.raw_value ELSE 0 END) AS tax_paid,
    SUM(CASE WHEN tbl.disposition = 'Allocated' THEN tbl.raw_value ELSE 0 END) AS allocated,
    SUM(CASE
          WHEN tbl.disposition IN ('Held In Bond', 'Tax Paid', 'Allocated')
          THEN tbl.raw_value ELSE 0
        END) AS total,
    (
      SUM(CASE WHEN tbl.disposition = 'Tax Paid' THEN tbl.raw_value ELSE 0 END)
      + SUM(CASE WHEN tbl.disposition = 'Held In Bond' THEN tbl.raw_value ELSE 0 END)
      - SUM(CASE WHEN tbl.disposition = 'Allocated' THEN tbl.raw_value ELSE 0 END)
    ) AS available,
    STRING_AGG(DISTINCT tbl.storage_name, ', ' ORDER BY tbl.storage_name) AS storage_name
  FROM (
    SELECT
      pr.id,
      d.id AS distributor_id,
      d.distributor_name AS distributor_name,
      pr.name AS product,
      pl.name AS product_line,
      COALESCE(sup.name, '') AS brand,
      st.raw_value,
      sl.name AS storage_name,
      sd.name AS disposition,
      pr.scribebase_id,
      pr.product_line_id
    FROM stocks st
    INNER JOIN products pr ON pr.id = st.product_id AND pr.deleted_at IS NULL
    LEFT JOIN product_lines pl ON pl.id = pr.product_line_id
    LEFT JOIN suppliers sup ON sup.id = pl.supplier_id AND sup.deleted_at IS NULL
    INNER JOIN storage_locations sl ON sl.id = st.storage_location_id
    INNER JOIN distributors d
      ON d.id = $1::bigint
      AND sl.owner_type = 'Distributor'
      AND sl.owner_id = d.id
      AND d.deleted_at IS NULL
    LEFT JOIN stock_dispositions sd ON sd.id = st.stock_disposition_id
    WHERE
      st.deleted_at IS NULL
      AND ($2::bigint[] IS NULL OR pr.product_line_id = ANY ($2))
      AND ($3::bigint[] IS NULL OR st.storage_location_id = ANY ($3))
      AND (pr.inventory_label IS NULL OR pr.inventory_label = 'Trackable Inventory')
      AND (sd.applies_to_distributor IS NULL OR sd.applies_to_distributor = TRUE)
  ) AS tbl
  GROUP BY
    tbl.id,
    tbl.distributor_id,
    tbl.distributor_name,
    tbl.product,
    tbl.product_line,
    tbl.brand,
    tbl.scribebase_id
) tb2
LEFT JOIN products p ON p.id = tb2.id
LEFT JOIN (
  SELECT SUM(ol.quantity) AS quantity, ol.product_id
  FROM order_lines ol
  INNER JOIN orders o ON o.id = ol.order_id
  WHERE o.distributor_id = $1::bigint
    AND o.type = 'Orders::Outbound'
    AND o.deleted_at IS NULL
    AND ol.deleted_at IS NULL
    AND (
      EXTRACT(YEAR FROM CURRENT_DATE) * 12 + EXTRACT(MONTH FROM CURRENT_DATE)
      - EXTRACT(YEAR FROM o.actual_ship_date) * 12 - EXTRACT(MONTH FROM o.actual_ship_date)
    ) BETWEEN 1 AND 3
  GROUP BY ol.product_id
) tbl_3months ON tbl_3months.product_id = tb2.id
LEFT JOIN (
  SELECT SUM(ol.quantity) AS quantity, ol.product_id
  FROM order_lines ol
  INNER JOIN orders o ON o.id = ol.order_id
  WHERE o.distributor_id = $1::bigint
    AND o.type = 'Orders::Outbound'
    AND o.deleted_at IS NULL
    AND ol.deleted_at IS NULL
    AND (
      EXTRACT(YEAR FROM CURRENT_DATE) * 12 + EXTRACT(MONTH FROM CURRENT_DATE)
      - EXTRACT(YEAR FROM o.actual_ship_date) * 12 - EXTRACT(MONTH FROM o.actual_ship_date)
    ) BETWEEN 1 AND 6
  GROUP BY ol.product_id
) tbl_6months ON tbl_6months.product_id = tb2.id
LEFT JOIN (
  SELECT ol.product_id, SUM(ol.quantity) AS inbound_qty, MIN(o.eta) AS eta
  FROM order_lines ol
  INNER JOIN orders o ON o.id = ol.order_id
  WHERE o.distributor_id = $1::bigint
    AND o.type = 'Orders::Inbound'
    AND o.deleted_at IS NULL
    AND ol.deleted_at IS NULL
    AND o.eta IS NOT NULL
  GROUP BY ol.product_id
) inbound_data ON inbound_data.product_id = tb2.id
WHERE p.deleted_at IS NULL
ORDER BY tb2.available DESC;
*/

-- Products page (catalog only): SKUs mapped to this distributor in a state
-- (uses 001 distributor_product_mappings — no stocks required)

/*
SELECT
  d.id AS distributor_id,
  d.distributor_name,
  pl.id AS product_line_id,
  pl.name AS product_name,
  pl.alpha_id AS product_code,
  pr.id AS product_id,
  pr.scribebase_id AS sku_code,
  m.source_sku_code AS distributor_sku_code,
  st.state_code
FROM distributor_product_mappings m
INNER JOIN distributors d ON d.id = m.distributor_id AND d.deleted_at IS NULL
INNER JOIN products pr ON pr.id = m.product_id AND pr.deleted_at IS NULL
INNER JOIN product_lines pl ON pl.id = pr.product_line_id
INNER JOIN states st ON st.id = m.state_id
WHERE m.deleted_at IS NULL
  AND m.distributor_id = $1::bigint
ORDER BY pl.name, pr.scribebase_id;
*/