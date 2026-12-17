/**
 * Catalog bulk import: column definitions from Postgres (no hard-coded product/mapping field lists).
 * Fixed key: brand_code (workspace brand resolution). sku_code comes from products table metadata.
 */

export const IMPORT_BRAND_KEY = "brand_code";

const OPTIONAL_EMPTY = new Set([
  "null",
  "undefined",
  "n/a",
  "na",
  "none",
  "-",
  "—",
  "#n/a",
]);

export function importOptionalText(value) {
  const t = String(value ?? "").trim();
  if (!t) return "";
  if (OPTIONAL_EMPTY.has(t.toLowerCase())) return "";
  return t;
}

const PRODUCTS_TABLE = "products";
const MAPPINGS_TABLE = "distributor_product_mappings";

const PRODUCT_COLUMN_EXCLUDE = new Set([
  "id",
  "brand_id",
  "created_at",
  "updated_at",
  "deleted_at",
  "created_by",
  "updated_by",
  "deleted_by",
]);

const MAPPING_COLUMN_EXCLUDE = new Set([
  "id",
  "product_id",
  "created_at",
  "updated_at",
  "deleted_at",
  "created_by",
  "updated_by",
  "deleted_by",
  "approved_by",
  "approved_at",
]);

let cachedSchema = null;

async function tableExists(pool, name) {
  const r = await pool.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
    [name],
  );
  return r.rows.length > 0;
}

async function loadTableColumns(pool, tableName, exclude) {
  if (!(await tableExists(pool, tableName))) return [];
  const { rows } = await pool.query(
    `
    SELECT column_name, is_nullable, column_default, data_type, udt_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = $1
    ORDER BY ordinal_position
    `,
    [tableName],
  );
  return rows
    .filter((c) => !exclude.has(c.column_name))
    .map((c) => ({
      name: c.column_name,
      nullable: c.is_nullable === "YES",
      hasDefault: c.column_default != null,
      dataType: c.data_type,
      udtName: c.udt_name,
    }));
}

/** FK on child table → preferred import header on referenced business table (*_code). */
async function loadFkImportResolvers(pool, childTable) {
  const { rows } = await pool.query(
    `
    SELECT
      kcu.column_name AS fk_column,
      ccu.table_name AS ref_table,
      ccu.column_name AS ref_column
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.table_schema = 'public'
      AND tc.table_name = $1
      AND tc.constraint_type = 'FOREIGN KEY'
    `,
    [childTable],
  );

  const resolvers = [];
  for (const fk of rows) {
    const { rows: refCols } = await pool.query(
      `
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      `,
      [fk.ref_table],
    );
    const names = refCols.map((c) => c.column_name);
    const importKey =
      names.find((n) => n.endsWith("_code")) ||
      names.find((n) => n === "code") ||
      names.find((n) => n === "state_code") ||
      null;
    if (!importKey) continue;
    resolvers.push({
      fkColumn: fk.fk_column,
      refTable: fk.ref_table,
      refColumn: fk.ref_column,
      importKey,
      childTable,
    });
  }
  return resolvers;
}

async function loadProductLineResolver(pool) {
  const cols = await loadTableColumns(pool, PRODUCTS_TABLE, PRODUCT_COLUMN_EXCLUDE);
  if (!cols.some((c) => c.name === "product_line_id")) return null;

  const { rows: fkRows } = await pool.query(
    `
    SELECT ccu.table_name AS ref_table
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.table_schema = 'public'
      AND tc.table_name = 'products'
      AND tc.constraint_type = 'FOREIGN KEY'
      AND kcu.column_name = 'product_line_id'
    LIMIT 1
    `,
  );
  const refTable = fkRows[0]?.ref_table;
  if (!refTable) {
    return { targetColumn: "product_line_id", refTable: null, labelColumn: null };
  }
  const { rows: refCols } = await pool.query(
    `
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = $1
    `,
    [refTable],
  );
  const names = refCols.map((c) => c.column_name);
  const labelColumn =
    names.find((n) => n === "brand_name") ||
    names.find((n) => n === "name") ||
    names.find((n) => n.endsWith("_name")) ||
    "id";
  return { targetColumn: "product_line_id", refTable, labelColumn };
}

export async function loadCatalogImportSchema(pool, { reload = false } = {}) {
  if (cachedSchema && !reload) return cachedSchema;

  const productColumns = await loadTableColumns(
    pool,
    PRODUCTS_TABLE,
    PRODUCT_COLUMN_EXCLUDE,
  );
  const productColumnNames = new Set(productColumns.map((c) => c.name));

  const mappingColumns = await loadTableColumns(
    pool,
    MAPPINGS_TABLE,
    MAPPING_COLUMN_EXCLUDE,
  );
  const mappingColumnNames = new Set(mappingColumns.map((c) => c.name));

  const mappingFkResolvers = await loadFkImportResolvers(pool, MAPPINGS_TABLE);
  const productLineResolver = await loadProductLineResolver(pool);

  const templateHeaders = [
    IMPORT_BRAND_KEY,
    ...productColumns.map((c) => c.name),
    ...mappingColumns.map((c) => c.name),
    ...mappingFkResolvers
      .map((r) => r.importKey)
      .filter((k) => !productColumnNames.has(k) && !mappingColumnNames.has(k)),
  ];
  const uniqueHeaders = [...new Set(templateHeaders)];

  cachedSchema = {
    brandKey: IMPORT_BRAND_KEY,
    productColumns,
    productColumnNames,
    mappingColumns,
    mappingColumnNames,
    mappingFkResolvers,
    productLineResolver,
    templateHeaders: uniqueHeaders,
  };
  return cachedSchema;
}

export function partitionImportRow(row, schema) {
  const product = {};
  const mapping = {};
  const extra = {};
  const brandKey = schema.brandKey;
  let brandCode = "";

  for (const [rawKey, rawVal] of Object.entries(row || {})) {
    const key = String(rawKey || "")
      .trim()
      .toLowerCase();
    if (!key) continue;
    if (key === brandKey) {
      brandCode = String(rawVal ?? "").trim();
      continue;
    }
    if (schema.productColumnNames.has(key)) {
      product[key] = rawVal;
    } else if (schema.mappingColumnNames.has(key)) {
      mapping[key] = rawVal;
    } else if (
      schema.mappingFkResolvers.some((r) => r.importKey === key)
    ) {
      extra[key] = rawVal;
    } else {
      extra[key] = rawVal;
    }
  }

  return { brandCode, product, mapping, extra };
}

export function normalizeImportCell(value, colMeta) {
  const empty = importOptionalText(value);
  if (empty === "") return "";
  if (!colMeta) return String(empty).trim();

  const dt = colMeta.dataType;
  if (dt === "numeric" || dt === "double precision" || dt === "real") {
    const n = Number(empty);
    return Number.isFinite(n) ? String(n) : String(empty).trim();
  }
  if (dt === "integer" || dt === "bigint" || dt === "smallint") {
    const n = Number(empty);
    return Number.isFinite(n) && Number.isInteger(n) ? String(n) : String(empty).trim();
  }
  if (colMeta.name === "status" || colMeta.name.endsWith("_unit")) {
    return String(empty).trim().toUpperCase();
  }
  return String(empty).trim();
}

export function buildProductCompareSnapshot(productFields, schema) {
  const snap = {};
  for (const col of schema.productColumns) {
    snap[col.name] = normalizeImportCell(productFields[col.name], col);
  }
  return snap;
}

export function compareSnapshots(schema, dbSnap, fileSnap, fileHeaderSet) {
  const changes = [];
  for (const col of schema.productColumns) {
    if (fileHeaderSet && !fileHeaderSet.has(col.name) && col.name !== "sku_code") {
      continue;
    }
    const from = dbSnap[col.name] ?? "";
    const to = fileSnap[col.name] ?? "";
    if (from !== to) {
      changes.push({
        field: col.name,
        label: col.name.replace(/_/g, " "),
        from: from || "—",
        to: to || "—",
      });
    }
  }
  return changes;
}

export function snapshotsEqual(schema, dbSnap, fileSnap, fileHeaderSet) {
  if (compareSnapshots(schema, dbSnap, fileSnap, fileHeaderSet).length > 0) {
    return false;
  }
  const fromExtra = dbSnap._extra || {};
  const toExtra = fileSnap._extra || {};
  for (const k of fileHeaderSet) {
    if (schema.productColumnNames.has(k) || k === schema.brandKey) continue;
    if (schema.mappingColumnNames.has(k)) continue;
    if ((fromExtra[k] ?? "") !== (toExtra[k] ?? "")) return false;
  }
  return true;
}

export function classifyImportFileDuplicate(key, row, schema, seenInFile, rowNumber) {
  const prior = seenInFile.get(key);
  if (!prior) return null;
  const fingerprint = fileContentFingerprint(row, schema);
  if (prior.fingerprint === fingerprint) {
    return {
      disposition: "DUPLICATE_FILE",
      message: `Duplicate of row ${prior.rowNumber} (identical brand_code + sku_code)`,
    };
  }
  return {
    disposition: "ERROR",
    message: `Conflicts with row ${prior.rowNumber} (same brand_code + sku_code with different name, size, pack, or other attributes)`,
  };
}

export function rememberImportFileBrandSku(seenInFile, key, row, schema, rowNumber) {
  seenInFile.set(key, {
    rowNumber,
    fingerprint: fileContentFingerprint(row, schema),
  });
}

export function fileContentFingerprint(row, schema) {
  const { product, mapping, extra, brandCode } = partitionImportRow(row, schema);
  const norm = {
    brandCode: brandCode.toLowerCase(),
    product: buildProductCompareSnapshot(product, schema),
    mapping: {},
    extra: {},
  };
  for (const [k, v] of Object.entries(mapping)) {
    norm.mapping[k] = importOptionalText(v);
  }
  for (const [k, v] of Object.entries(extra)) {
    norm.extra[k] = importOptionalText(v);
  }
  return JSON.stringify(norm);
}

/** Per-row rules aligned with bulk-import review scenarios (see BULK_IMPORT_RULES.md). */
const CATALOG_IMPORT_COLUMNS = ["name", "size_value", "units_per_case"];

export function assertCatalogImportFileHeaders(headerList, schema) {
  const headers = new Set(headerList);
  if (!headers.has(IMPORT_BRAND_KEY)) {
    throw Object.assign(new Error(`Missing required column: ${IMPORT_BRAND_KEY}`), {
      status: 422,
    });
  }
  if (schema?.productColumnNames?.has("sku_code") && !headers.has("sku_code")) {
    throw Object.assign(new Error("Missing required column: sku_code"), { status: 422 });
  }
  for (const col of CATALOG_IMPORT_COLUMNS) {
    if (schema?.productColumnNames?.has(col) && !headers.has(col)) {
      throw Object.assign(new Error(`Missing required column: ${col}`), { status: 422 });
    }
  }
}

export function validateImportRow(row, schema, fileHeaders) {
  const messages = [];
  const { brandCode, product } = partitionImportRow(row, schema);

  if (!brandCode) {
    messages.push(`${schema.brandKey} is required`);
  }

  const headerSet = fileHeaders || new Set(Object.keys(row));

  for (const col of schema.productColumns) {
    if (!headerSet.has(col.name)) continue;
    if (col.nullable || col.hasDefault) continue;
    if (col.name === "brand_id") continue;
    const val = importOptionalText(product[col.name]);
    if (!val) messages.push(`${col.name} is required`);
  }

  if (headerSet.has("sku_code") && !importOptionalText(product.sku_code)) {
    messages.push("sku_code is required");
  }

  if (headerSet.has("name") && !importOptionalText(product.name)) {
    messages.push("name is required");
  }

  if (headerSet.has("size_value")) {
    const sizeText = importOptionalText(product.size_value);
    if (!sizeText) {
      messages.push("size_value is required");
    } else {
      const size = Number(sizeText);
      if (!Number.isFinite(size) || size <= 0) {
        messages.push("size_value must be a positive number");
      }
    }
  }
  if (headerSet.has("units_per_case")) {
    const packText = importOptionalText(product.units_per_case);
    if (!packText) {
      messages.push("units_per_case is required");
    } else {
      const pack = Number(packText);
      if (!Number.isFinite(pack) || pack <= 0 || !Number.isInteger(pack)) {
        messages.push("units_per_case must be a positive integer");
      }
    }
  }
  if (headerSet.has("size_unit") && importOptionalText(product.size_unit)) {
    const unit = String(product.size_unit).trim().toUpperCase();
    if (!["ML", "L", "OZ", "CL"].includes(unit)) {
      messages.push("size_unit must be ML, L, OZ, or CL");
    }
  }
  if (headerSet.has("status") && importOptionalText(product.status)) {
    const st = String(product.status).trim().toUpperCase();
    if (!["ACTIVE", "INACTIVE"].includes(st)) {
      messages.push("status must be ACTIVE or INACTIVE");
    }
  }

  return messages;
}