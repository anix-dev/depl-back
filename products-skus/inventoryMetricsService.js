import { parsePositiveInt } from "./validators.js";
import { tableExists } from "./brandMeta.js";

function emptyMetrics() {
  return {
    available: 0,
    threeMonthAvg: null,
    sixMonthAvg: null,
    mos: null,
    stockLevel: "No Sales",
    stockLevelSimple: "No sales",
    suggestedOrderCs: null,
    inboundQty: 0,
    eta: null,
  };
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getVelocity(metrics) {
  const v3 = metrics.threeMonthAvg;
  const v6 = metrics.sixMonthAvg;
  if (v3 != null && v3 > 0) return v3;
  if (v6 != null && v6 > 0) return v6;
  return 0;
}

function deriveStockLevels(metrics) {
  const avl = num(metrics.available);
  const v3 = metrics.threeMonthAvg != null ? num(metrics.threeMonthAvg) : 0;
  const v6 = metrics.sixMonthAvg != null ? num(metrics.sixMonthAvg) : 0;

  let stockLevel = "No Sales";
  if (avl === 0 && (v3 > 0 || v6 > 0)) stockLevel = "Out of Stock";
  else if (v3 <= 0 && v6 <= 0) stockLevel = "No Sales";
  else if (v3 > 0 && avl < v3) stockLevel = "Low Stock";
  else {
    const v = v3 > 0 ? v3 : v6;
    if (!v) stockLevel = "No Sales";
    else {
      const m = avl / v;
      if (m >= 2) stockLevel = "Safe";
      else if (m >= 1.5) stockLevel = "Adequate";
      else if (m >= 1) stockLevel = "Replenish";
      else if (m >= 0.5) stockLevel = "Critical";
      else stockLevel = "Lost Sales";
    }
  }

  let stockLevelSimple = "No sales";
  if (stockLevel === "Low Stock") stockLevelSimple = "Low stock";
  else if (["Out of Stock", "Lost Sales", "Critical", "Replenish"].includes(stockLevel)) {
    stockLevelSimple = "Reorder now";
  } else if (stockLevel === "Adequate") stockLevelSimple = "Watch";
  else if (stockLevel === "Safe") stockLevelSimple = "Healthy";

  const vel = getVelocity(metrics);
  const mos = vel > 0 ? avl / vel : null;
  const inboundQty = num(metrics.inboundQty);
  let suggestedOrderCs = null;
  if (vel > 0) {
    suggestedOrderCs = Math.max(0, Math.ceil(3 * vel - avl - inboundQty));
  }

  return {
    ...metrics,
    mos,
    stockLevel,
    stockLevelSimple,
    suggestedOrderCs,
  };
}

/**
 * Helmsman-style inventory per SKU (products.id), scoped to one distributor.
 */
export async function loadInventoryMetricsMap(pool, distributorId, productIds) {
  const map = new Map();
  const ids = [...new Set(productIds.map((id) => Number(id)).filter((id) => id > 0))];
  for (const id of ids) map.set(id, deriveStockLevels(emptyMetrics()));

  const distId = parsePositiveInt(distributorId);
  if (!distId || !ids.length) return map;

  const hasStocks = await tableExists(pool, "stocks");
  const hasStorage = await tableExists(pool, "storage_locations");
  const hasDispositions = await tableExists(pool, "stock_dispositions");
  const hasOrders = await tableExists(pool, "orders");
  const hasOrderLines = await tableExists(pool, "order_lines");

  if (hasStocks && hasStorage && hasDispositions) {
    const stockResult = await pool.query(
      `
      SELECT
        pr.id AS product_id,
        SUM(CASE WHEN sd.name = 'Tax Paid' THEN st.raw_value ELSE 0 END)
        + SUM(CASE WHEN sd.name = 'Held In Bond' THEN st.raw_value ELSE 0 END)
        - SUM(CASE WHEN sd.name = 'Allocated' THEN st.raw_value ELSE 0 END) AS available
      FROM stocks st
      INNER JOIN products pr ON pr.id = st.product_id AND pr.deleted_at IS NULL
      INNER JOIN storage_locations sl ON sl.id = st.storage_location_id
      LEFT JOIN stock_dispositions sd ON sd.id = st.stock_disposition_id
      WHERE st.deleted_at IS NULL
        AND pr.id = ANY($1::bigint[])
        AND sl.owner_type = 'Distributor'
        AND sl.owner_id = $2::bigint
        AND (sd.applies_to_distributor IS NULL OR sd.applies_to_distributor = TRUE)
      GROUP BY pr.id
      `,
      [ids, distId],
    );
    for (const row of stockResult.rows) {
      const base = map.get(Number(row.product_id)) || emptyMetrics();
      map.set(Number(row.product_id), {
        ...base,
        available: num(row.available),
      });
    }
  }

  if (hasOrders && hasOrderLines) {
    const velocityResult = await pool.query(
      `
      SELECT
        ol.product_id,
        SUM(ol.quantity) FILTER (
          WHERE o.type = 'Orders::Outbound'
            AND (
              EXTRACT(YEAR FROM CURRENT_DATE) * 12 + EXTRACT(MONTH FROM CURRENT_DATE)
              - EXTRACT(YEAR FROM o.actual_ship_date) * 12
              - EXTRACT(MONTH FROM o.actual_ship_date)
            ) BETWEEN 1 AND 3
        ) / 3.0 AS three_month_avg,
        SUM(ol.quantity) FILTER (
          WHERE o.type = 'Orders::Outbound'
            AND (
              EXTRACT(YEAR FROM CURRENT_DATE) * 12 + EXTRACT(MONTH FROM CURRENT_DATE)
              - EXTRACT(YEAR FROM o.actual_ship_date) * 12
              - EXTRACT(MONTH FROM o.actual_ship_date)
            ) BETWEEN 1 AND 6
        ) / 6.0 AS six_month_avg,
        SUM(ol.quantity) FILTER (
          WHERE o.type = 'Orders::Inbound' AND o.eta IS NOT NULL
        ) AS inbound_qty,
        MIN(o.eta) FILTER (
          WHERE o.type = 'Orders::Inbound' AND o.eta IS NOT NULL
        ) AS eta
      FROM order_lines ol
      INNER JOIN orders o ON o.id = ol.order_id
      WHERE ol.deleted_at IS NULL
        AND o.deleted_at IS NULL
        AND o.distributor_id = $2::bigint
        AND ol.product_id = ANY($1::bigint[])
      GROUP BY ol.product_id
      `,
      [ids, distId],
    );
    for (const row of velocityResult.rows) {
      const pid = Number(row.product_id);
      const base = map.get(pid) || emptyMetrics();
      const three = row.three_month_avg != null ? Number(row.three_month_avg) : null;
      const six = row.six_month_avg != null ? Number(row.six_month_avg) : null;
      map.set(
        pid,
        deriveStockLevels({
          ...base,
          threeMonthAvg: three != null && Number.isFinite(three) && three > 0 ? three : null,
          sixMonthAvg: six != null && Number.isFinite(six) && six > 0 ? six : null,
          inboundQty: num(row.inbound_qty),
          eta: row.eta ? String(row.eta) : null,
        }),
      );
    }
  }

  for (const [pid, m] of map.entries()) {
    map.set(pid, deriveStockLevels(m));
  }
  return map;
}