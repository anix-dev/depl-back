/**
 * Deterministic classification — single precedence implementation (spec Phase 4).
 */
import {
  partitionImportRow,
  validateImportRow,
  buildProductCompareSnapshot,
  compareSnapshots,
  classifyImportFileDuplicate,
  rememberImportFileBrandSku,
  importOptionalText,
} from "../catalogImportSchema.js";
import { sizesEquivalent, normalizeNameForCompare } from "./volumeNormalize.js";

export const DISPOSITION = {
  NEW: "NEW",
  UPDATE: "UPDATE",
  UNCHANGED: "UNCHANGED",
  DUPLICATE_FILE: "DUPLICATE_FILE",
  DUPLICATE_IN_FILE: "DUPLICATE_FILE",
  ERROR: "ERROR",
};

const SENSITIVE_FIELDS = new Set(["size_value", "size_unit", "units_per_case"]);

export function rowKey(brandCode, skuCode) {
  return `${String(brandCode ?? "").trim().toLowerCase()}|${String(skuCode ?? "").trim().toLowerCase()}`;
}

function snapshotFromImportRow(row, schema, fileHeaders) {
  const { product, extra } = partitionImportRow(row, schema);
  const snap = buildProductCompareSnapshot(product, schema);
  snap._extra = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!fileHeaders.has(k)) continue;
    snap._extra[k] = importOptionalText(v);
  }
  return snap;
}

function snapshotFromDbRow(dbRow, schema, fileHeaders) {
  const product = {};
  for (const col of schema.productColumns) {
    product[col.name] = dbRow[col.name];
  }
  const snap = buildProductCompareSnapshot(product, schema);
  snap._extra = {};
  return snap;
}

export function compareWithCanonicalRules(schema, dbSnap, fileSnap, fileHeaders) {
  let changes = compareSnapshots(schema, dbSnap, fileSnap, fileHeaders).filter(
    (c) => c.field !== "size_value" && c.field !== "size_unit",
  );

  if (fileHeaders.has("size_value") || fileHeaders.has("size_unit")) {
    const eq = sizesEquivalent(
      fileSnap.size_value,
      fileSnap.size_unit || "ML",
      dbSnap.size_value,
      dbSnap.size_unit || "ML",
    );
    if (!eq) {
      changes.push({
        field: "size_value",
        label: "size value",
        from: `${dbSnap.size_value || "—"} ${dbSnap.size_unit || ""}`.trim(),
        to: `${fileSnap.size_value || "—"} ${fileSnap.size_unit || ""}`.trim(),
        sensitive: true,
      });
    }
  }

  if (fileHeaders.has("name")) {
    const a = normalizeNameForCompare(dbSnap.name);
    const b = normalizeNameForCompare(fileSnap.name);
    if (a === b && dbSnap.name !== fileSnap.name) {
      changes = changes.filter((c) => c.field !== "name");
    }
  }

  for (const c of changes) {
    if (SENSITIVE_FIELDS.has(c.field)) c.sensitive = true;
  }

  return changes;
}

export async function loadProductsForBrandSku(pool, brandId, skuCode) {
  const { rows } = await pool.query(
    `SELECT * FROM public.products
     WHERE deleted_at IS NULL AND brand_id=$1 AND lower(sku_code)=lower($2)`,
    [brandId, String(skuCode ?? "").trim()],
  );
  return rows;
}

export async function hasApprovedDepletionMovements(pool, productId) {
  const reg = await pool.query(`SELECT to_regclass('public.depletion_movements') AS t`);
  if (!reg.rows[0]?.t) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM public.depletion_movements
     WHERE product_id=$1 AND status IN ('APPROVED','PUBLISHED') LIMIT 1`,
    [productId],
  );
  return rows.length > 0;
}

export function classificationToApi(disposition) {
  if (disposition === DISPOSITION.DUPLICATE_FILE) return "DUPLICATE_IN_FILE";
  return disposition;
}