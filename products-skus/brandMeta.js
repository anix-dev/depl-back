const BRAND_COLUMN_VARIANTS = [
  { name: "name", code: "code" },
  { name: "brand_name", code: "brand_code" },
];

export async function readBrandTableMeta(client) {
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
      };
    }
  }
  return null;
}

export async function listBrands(pool) {
  const meta = await readBrandTableMeta(pool);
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

export async function assertBrandExists(pool, brandId) {
  const meta = await readBrandTableMeta(pool);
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