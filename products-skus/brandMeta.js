import { parsePositiveInt } from "./validators.js";

const BRAND_COLUMN_VARIANTS = [
  { name: "name", code: "code" },
  { name: "brand_name", code: "brand_code" },
];

export async function tableExists(client, tableName) {
  const { rows } = await client.query(
    `
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = $1
    LIMIT 1
    `,
    [tableName],
  );
  return rows.length > 0;
}

/** Prefer depletion ``brands``; fall back to Helmsman ``suppliers`` if present. */
export async function detectCatalogBrandMode(pool) {
  const client = pool;
  const hasSuppliers = await tableExists(client, "suppliers");
  const hasBrands = await tableExists(client, "brands");

  if (hasBrands) {
    return "brands";
  }
  if (hasSuppliers) {
    return "suppliers";
  }
  return null;
}

async function readDepletionBrandMeta(client) {
  const { rows } = await client.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'brands'
    `,
  );
  const names = new Set(rows.map((row) => row.column_name));
  if (!names.size) return null;

  for (const variant of BRAND_COLUMN_VARIANTS) {
    if (names.has(variant.name) && names.has(variant.code)) {
      return {
        ...variant,
        columns: names,
        softDelete: names.has("deleted_at"),
        supplierIdCol: names.has("supplier_id") ? "supplier_id" : null,
      };
    }
  }
  return null;
}

function supplierActiveClause() {
  return "WHERE s.deleted_at IS NULL";
}

/**
 * Brand dropdown options: ``brands.id`` (depletions) or ``suppliers.id`` (Helmsman).
 */
export async function listBrands(pool) {
  const mode = await detectCatalogBrandMode(pool);
  if (!mode) {
    const err = new Error("suppliers or brands table is required for catalog scope");
    err.statusCode = 500;
    throw err;
  }

  if (mode === "suppliers") {
    const brandMeta = await readDepletionBrandMeta(pool);
    if (brandMeta?.supplierIdCol) {
      const activeBrand = brandMeta.softDelete ? "AND b.deleted_at IS NULL" : "";
      const { rows } = await pool.query(
        `
        SELECT DISTINCT
          s.id,
          s.name AS brand_name,
          COALESCE(NULLIF(BTRIM(s.alpha_id), ''), '') AS brand_code
        FROM brands b
        INNER JOIN suppliers s ON s.id = b.${brandMeta.supplierIdCol}
        WHERE s.deleted_at IS NULL
          ${activeBrand}
        ORDER BY s.name ASC NULLS LAST, s.id ASC
        `,
      );
      if (rows.length) {
        return rows.map((row) => ({
          id: Number(row.id),
          name: String(row.brand_name || "").trim(),
          code: String(row.brand_code || "").trim(),
        }));
      }
    }

    const { rows } = await pool.query(
      `
      SELECT
        s.id,
        s.name AS brand_name,
        COALESCE(NULLIF(BTRIM(s.alpha_id), ''), '') AS brand_code
      FROM suppliers s
      ${supplierActiveClause()}
      ORDER BY s.name ASC NULLS LAST, s.id ASC
      `,
    );
    return rows.map((row) => ({
      id: Number(row.id),
      name: String(row.brand_name || "").trim(),
      code: String(row.brand_code || "").trim(),
    }));
  }

  const meta = await readDepletionBrandMeta(pool);
  if (!meta) {
    const err = new Error("brands table is not available");
    err.statusCode = 500;
    throw err;
  }
  const active = meta.softDelete ? "WHERE deleted_at IS NULL" : "";
  const { rows } = await pool.query(
    `
    SELECT id, ${meta.name} AS brand_name, ${meta.code} AS brand_code
    FROM brands
    ${active}
    ORDER BY ${meta.name} ASC NULLS LAST, id ASC
    `,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    name: String(row.brand_name || "").trim(),
    code: String(row.brand_code || "").trim(),
  }));
}

async function assertSupplierExists(pool, supplierId) {
  const { rows } = await pool.query(
    `
    SELECT id, name
    FROM suppliers
    WHERE id = $1::bigint AND deleted_at IS NULL
    LIMIT 1
    `,
    [supplierId],
  );
  if (!rows.length) {
    const err = new Error("Supplier (brand) not found");
    err.statusCode = 404;
    throw err;
  }
  return {
    id: Number(rows[0].id),
    name: String(rows[0].name || "").trim(),
  };
}

/**
 * UI brand id → ``brands.id`` (or Helmsman ``suppliers.id`` when brands missing).
 */
export async function resolveSupplierId(pool, brandOrSupplierId) {
  const id = parsePositiveInt(brandOrSupplierId);
  if (!id) {
    const err = new Error("Invalid brand id");
    err.statusCode = 400;
    throw err;
  }

  const mode = await detectCatalogBrandMode(pool);
  if (mode === "suppliers") {
    const meta = await readDepletionBrandMeta(pool);
    if (meta?.supplierIdCol) {
      const activeBrand = meta.softDelete ? "AND b.deleted_at IS NULL" : "";
      const byBrandPk = await pool.query(
        `
        SELECT b.${meta.supplierIdCol} AS supplier_id
        FROM brands b
        WHERE b.id = $1::bigint ${activeBrand}
        LIMIT 1
        `,
        [id],
      );
      if (byBrandPk.rows.length) {
        const supplierId = Number(byBrandPk.rows[0].supplier_id);
        await assertSupplierExists(pool, supplierId);
        return supplierId;
      }
    }
    await assertSupplierExists(pool, id);
    return id;
  }

  await assertBrandExists(pool, id);
  return id;
}

export async function assertBrandExists(pool, brandId) {
  const meta = await readDepletionBrandMeta(pool);
  if (!meta) {
    const err = new Error("brands table is not available");
    err.statusCode = 500;
    throw err;
  }
  const active = meta.softDelete ? "AND deleted_at IS NULL" : "";
  const { rows } = await pool.query(
    `
    SELECT id, ${meta.name} AS brand_name, ${meta.code} AS brand_code
    FROM brands
    WHERE id = $1::bigint ${active}
    LIMIT 1
    `,
    [brandId],
  );
  if (!rows.length) {
    const err = new Error("Brand not found");
    err.statusCode = 404;
    throw err;
  }
  return {
    id: Number(rows[0].id),
    name: String(rows[0].brand_name || "").trim(),
    code: String(rows[0].brand_code || "").trim(),
  };
}

/** supplier_id → display name (Helmsman suppliers.name first). */
export async function loadSupplierNameMap(pool, supplierIds) {
  const ids = [...new Set(supplierIds.filter((n) => Number.isFinite(n) && n > 0))];
  const map = new Map();
  if (!ids.length) return map;

  const hasSuppliers = await tableExists(pool, "suppliers");
  if (hasSuppliers) {
    const { rows } = await pool.query(
      `
      SELECT id, name
      FROM suppliers
      WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL
      `,
      [ids],
    );
    for (const row of rows) {
      map.set(Number(row.id), String(row.name || "").trim());
    }
  }

  const brands = await listBrands(pool);
  for (const b of brands) {
    if (!map.has(b.id)) map.set(b.id, b.name);
  }
  for (const id of ids) {
    if (!map.has(id)) map.set(id, `Brand #${id}`);
  }
  return map;
}