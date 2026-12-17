/**
 * Port of depletions-products-skus-real/backend/src/server.js
 * (catalog handlers only — mounted under /api/products & /api/product-lines).
 */
import { createHash, randomUUID } from "node:crypto";
import { parse as parseCSV } from "csv-parse/sync";
import { stringify as csvStringify } from "csv-stringify/sync";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  assertBrandScope,
  isPlatformAdmin,
  catalogAccessPayload,
} from "../lib/productCatalogAuth.js";

import {
  IMPORT_BRAND_KEY,
  loadCatalogImportSchema,
  partitionImportRow,
  normalizeImportCell,
} from "./catalogImportSchema.js";

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
const arr = (v) => (Array.isArray(v) ? v : []);
const normalize = (s) => String(s ?? "").trim();

async function requireDistributorStateMapping(c, distributorId, stateId) {
  const sd = await one(
    c,
    `SELECT id FROM public.state_distributors WHERE distributor_id=$1 AND state_id=$2 AND deleted_at IS NULL AND COALESCE(is_active,TRUE)=TRUE`,
    [distributorId, stateId],
  );
  if (sd) return sd;

  const labels = await one(
    c,
    `SELECT d.distributor_name, s.state_code, s.state_name
     FROM public.distributors d
     CROSS JOIN public.states s
     WHERE d.id=$1 AND s.id=$2`,
    [distributorId, stateId],
  );
  const distName = labels?.distributor_name || "This distributor";
  const stateLabel =
    labels?.state_code || labels?.state_name || "the selected state";
  throw err(
    422,
    `${distName} is not set up for ${stateLabel}. Open Distributor Master, edit ${distName}, and add ${stateLabel} to its mapped states. Then save again.`,
  );
}

async function ensureActiveBrandDistributor(c, brandId, distributorId, userId) {
  let row = await one(
    c,
    `SELECT id, status FROM public.brand_distributors
     WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL
     ORDER BY id LIMIT 1`,
    [brandId, distributorId],
  );
  if (row) {
    if (String(row.status || "").toUpperCase() !== "ACTIVE") {
      await c.query(
        `UPDATE public.brand_distributors SET status='ACTIVE', updated_by=$2, updated_at=NOW() WHERE id=$1`,
        [row.id, userId],
      );
    }
    return row;
  }
  row = await one(
    c,
    `INSERT INTO public.brand_distributors (brand_id,distributor_id,status,created_by,updated_by)
     VALUES($1,$2,'ACTIVE',$3,$3) RETURNING id`,
    [brandId, distributorId, userId],
  );
  return row;
}

async function ensureBrandDistributorStateLink(
  c,
  brandDistributorId,
  distributorId,
  stateId,
  userId,
) {
  const sd = await requireDistributorStateMapping(c, distributorId, stateId);
  await c.query(
    `INSERT INTO public.brand_distributor_states (brand_distributor_id,state_distributor_id,created_by,updated_by)
     SELECT $1,$2,$3,$3 WHERE NOT EXISTS (
       SELECT 1 FROM public.brand_distributor_states
       WHERE brand_distributor_id=$1 AND state_distributor_id=$2 AND deleted_at IS NULL
     )`,
    [brandDistributorId, sd.id, userId],
  );
}

let columnFlags = null;
let distributorMappingColumns = null;

async function loadDistributorMappingColumns(client) {
  if (distributorMappingColumns) return distributorMappingColumns;
  const { rows } = await client.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributor_product_mappings'
    `,
  );
  distributorMappingColumns = new Set(rows.map((r) => r.column_name));
  return distributorMappingColumns;
}

function pgErrorToCatalogError(error) {
  const msg = String(error?.message || "");
  if (error?.status || error?.statusCode) {
    const status = error.status || error.statusCode;
    return { status, message: error.message };
  }
  if (/duplicate key|unique constraint/i.test(msg)) {
    return {
      status: 409,
      message:
        "This distributor already has a SKU alias for that state with the same source code. Use a different source SKU or edit the existing alias.",
    };
  }
  if (/null value.*state_id/i.test(msg)) {
    return {
      status: 422,
      message:
        "Choose a state for this SKU alias. Each mapping is saved per distributor and state.",
    };
  }
  if (/null value.*source_sku/i.test(msg)) {
    return {
      status: 422,
      message: "Enter the source SKU code from the distributor file.",
    };
  }
  if (/relation .*brand_distributor/i.test(msg)) {
    return {
      status: 503,
      message:
        "Brand–distributor tables are missing. Ask your administrator to run sql/007_brand_distribution_and_mapping_columns.sql on the database.",
    };
  }
  if (/foreign key/i.test(msg)) {
    return {
      status: 422,
      message:
        "Invalid distributor, state, or product. Refresh the page and try again.",
    };
  }
  if (/column .* does not exist/i.test(msg)) {
    return {
      status: 503,
      message:
        "The product catalog database schema is out of date. Run the latest catalog SQL migrations, then try again.",
    };
  }
  return {
    status: 500,
    message:
      "Something went wrong while saving this product. Try again or contact support if it continues.",
  };
}

async function persistProductAlias(c, auth, productId, alias, existingRows) {
  const cols = await loadDistributorMappingColumns(c);
  const dist = uid(alias.distributor_id);
  const state = uid(alias.state_id);
  const sku = normalize(alias.distributor_sku);
  const sourceName = normalize(alias.distributor_product_name);
  const stat = normalize(alias.mapping_status || "PENDING");
  const skuValue = sku || sourceName;

  if (!dist || !skuValue) {
    throw err(
      422,
      "Each SKU alias needs a distributor and a source SKU or product name from the distributor file.",
    );
  }
  if (!state) {
    throw err(
      422,
      "Choose a state for this SKU alias. Mappings are saved per distributor and state.",
    );
  }
  if (!["PENDING", "APPROVED", "REJECTED"].includes(stat)) {
    throw err(422, "Invalid approval status for this alias.");
  }
  if (stat === "APPROVED" && !isPlatformAdmin(auth)) {
    throw err(403, "Only a platform administrator can approve SKU aliases.");
  }

  const current = existingRows.find((m) => Number(m.id) === Number(alias.id));
  const approvedByValue =
    stat === "APPROVED" ? (current?.approved_by ?? auth.userId) : null;
  const approvedAtValue =
    stat === "APPROVED" ? current?.approved_at ?? new Date() : null;

  const sets = ["distributor_id = $1", "state_id = $2"];
  const params = [dist, state];
  let p = 3;

  if (cols.has("distributor_sku")) {
    sets.push(`distributor_sku = $${p}`);
    params.push(skuValue);
    p += 1;
  }
  if (cols.has("source_sku_code")) {
    sets.push(`source_sku_code = $${p}`);
    params.push(skuValue);
    p += 1;
  }
  if (cols.has("distributor_product_name")) {
    sets.push(`distributor_product_name = $${p}`);
    params.push(sourceName || null);
    p += 1;
  }
  if (cols.has("source_label")) {
    sets.push(`source_label = $${p}`);
    params.push(sourceName || null);
    p += 1;
  }
  if (cols.has("mapping_status")) {
    sets.push(`mapping_status = $${p}`);
    params.push(stat);
    p += 1;
  }
  if (cols.has("approved_by")) {
    sets.push(`approved_by = $${p}`);
    params.push(approvedByValue);
    p += 1;
  }
  if (cols.has("approved_at")) {
    sets.push(`approved_at = $${p}`);
    params.push(approvedAtValue);
    p += 1;
  }
  if (cols.has("updated_by")) {
    sets.push(`updated_by = $${p}`);
    params.push(auth.userId);
    p += 1;
  }

  if (current) {
    params.push(current.id);
    await c.query(
      `UPDATE public.distributor_product_mappings SET ${sets.join(", ")} WHERE id = $${p}`,
      params,
    );
    return Number(current.id);
  }

  const insertCols = ["distributor_id", "state_id", "product_id"];
  const insertVals = ["$1", "$2", "$3"];
  const insertParams = [dist, state, productId];
  let i = 4;

  const addCol = (name, val) => {
    insertCols.push(name);
    insertVals.push(`$${i}`);
    insertParams.push(val);
    i += 1;
  };

  if (cols.has("distributor_sku")) addCol("distributor_sku", skuValue);
  if (cols.has("source_sku_code")) addCol("source_sku_code", skuValue);
  if (cols.has("distributor_product_name")) {
    addCol("distributor_product_name", sourceName || null);
  }
  if (cols.has("source_label")) addCol("source_label", sourceName || null);
  if (cols.has("mapping_status")) addCol("mapping_status", stat);
  if (cols.has("approved_by")) addCol("approved_by", approvedByValue);
  if (cols.has("approved_at")) addCol("approved_at", approvedAtValue);
  if (cols.has("created_by")) {
    addCol("created_by", auth.userId);
    addCol("updated_by", auth.userId);
  }

  const row = await one(
    c,
    `INSERT INTO public.distributor_product_mappings (${insertCols.join(", ")})
     VALUES (${insertVals.join(", ")}) RETURNING id`,
    insertParams,
  );
  return Number(row.id);
}

export async function loadColumnFlags(pool) {
  if (columnFlags) return columnFlags;
  const { rows } = await pool.query(
    `
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name IN ('brands','distributors','states','users')
    `,
  );
  const byTable = {};
  for (const row of rows) {
    if (!byTable[row.table_name]) byTable[row.table_name] = new Set();
    byTable[row.table_name].add(row.column_name);
  }
  columnFlags = {
    brandsActive: byTable.brands?.has("is_active") ?? false,
    distributorsActive: byTable.distributors?.has("is_active") ?? false,
    statesActive: byTable.states?.has("is_active") ?? false,
    usersActive: byTable.users?.has("is_active") ?? false,
  };
  return columnFlags;
}

export function catalogBucket() {
  return (
    process.env.S3_BUCKET ||
    process.env.REQUEST_UPLOAD_S3_BUCKET ||
    process.env.PRODUCT_CATALOG_S3_BUCKET ||
    ""
  );
}

function s3Region() {
  // Same precedence as lib/depletionUploadS3.js (catalog uses REQUEST_UPLOAD_S3_BUCKET).
  return (
    process.env.REQUEST_UPLOAD_S3_REGION ||
    process.env.AWS_REGION ||
    "us-east-2"
  );
}

export function s3Client() {
  const credentials =
    process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
      ? {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        }
      : undefined;
  return new S3Client({ region: s3Region(), credentials });
}

export async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

async function one(client, sql, params = []) {
  const r = await client.query(sql, params);
  return r.rows[0];
}

function scopeAuth(auth, brandId) {
  assertBrandScope(auth, brandId);
}

async function lookupBrand(c, brandId) {
  const flags = await loadColumnFlags(c);
  const active = flags.brandsActive ? "AND is_active=TRUE" : "";
  const v = await one(
    c,
    `SELECT id FROM public.brands WHERE id=$1 AND deleted_at IS NULL ${active}`,
    [brandId],
  );
  if (!v) throw err(422, "Brand not found or inactive");
}

/**
 * Resolve import row brand_code → public.brands.id.
 * Tries brand_code, then brand_name. Platform admins may auto-create missing brands.
 */
export async function resolveBrandForImport(
  client,
  brandCode,
  auth,
  flags,
  { autoCreate = true, brandNameHint = "" } = {},
) {
  const token = normalize(brandCode);
  if (!token) return { id: null, created: false };

  const brandActive = flags?.brandsActive ? "AND is_active=TRUE" : "";
  const findId = async (sql, params) => {
    const row = await one(client, sql, params);
    return row?.id != null ? Number(row.id) : null;
  };

  let id = await findId(
    `SELECT id FROM public.brands WHERE lower(brand_code)=lower($1) AND deleted_at IS NULL ${brandActive}`,
    [token],
  );
  if (id) return { id, created: false };

  id = await findId(
    `SELECT id FROM public.brands WHERE lower(brand_name)=lower($1) AND deleted_at IS NULL ${brandActive}`,
    [token],
  );
  if (id) return { id, created: false };

  const hint = normalize(brandNameHint);
  if (hint && hint.toLowerCase() !== token.toLowerCase()) {
    id = await findId(
      `SELECT id FROM public.brands WHERE lower(brand_name)=lower($1) AND deleted_at IS NULL ${brandActive}`,
      [hint],
    );
    if (id) return { id, created: false };
  }

  if (!autoCreate || !isPlatformAdmin(auth)) {
    return { id: null, created: false };
  }

  const code = token.slice(0, 64);
  const name = (hint || token).slice(0, 255);
  try {
    const row = await one(
      client,
      `INSERT INTO public.brands(brand_name, brand_code, created_by, updated_by)
       VALUES($1, $2, $3, $3) RETURNING id`,
      [name, code, auth.userId],
    );
    if (row) return { id: Number(row.id), created: true };
  } catch (e) {
    if (!/unique|duplicate/i.test(String(e.message))) throw e;
  }

  id = await findId(
    `SELECT id FROM public.brands WHERE lower(brand_code)=lower($1) AND deleted_at IS NULL`,
    [code],
  );
  return { id, created: false };
}

const OPTIONAL_IMPORT_EMPTY = new Set([
  "null",
  "undefined",
  "n/a",
  "na",
  "none",
  "-",
  "—",
  "#n/a",
]);

/** Excel/CSV placeholder → treat as empty (optional mapping columns). */
export function importOptionalText(value) {
  const t = normalize(value);
  if (!t) return "";
  if (OPTIONAL_IMPORT_EMPTY.has(t.toLowerCase())) return "";
  return t;
}

export function sanitizeImportRaw(row) {
  if (!row || typeof row !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === "string" || v == null ? importOptionalText(v) : v;
  }
  return out;
}

async function resolveFkImportToken(c, resolver, token) {
  if (!token || !resolver?.refTable) return null;
  const row = await one(
    c,
    `
    SELECT ${resolver.refColumn} AS id
    FROM public.${resolver.refTable}
    WHERE deleted_at IS NULL AND lower(${resolver.importKey}) = lower($1)
    LIMIT 1
    `,
    [token],
  );
  return row?.id != null ? Number(row.id) : null;
}

async function resolveProductLineIdFromImport(
  c,
  schema,
  brandId,
  row,
  product,
  prevProduct,
  isUpdate,
) {
  const pl = schema.productLineResolver;
  if (schema.productColumnNames.has("product_line_id")) {
    const direct = importOptionalText(product.product_line_id);
    if (direct && uid(direct)) return uid(direct);
  }
  if (!pl?.refTable || !pl.labelColumn) {
    return isUpdate && prevProduct?.product_line_id != null
      ? Number(prevProduct.product_line_id)
      : null;
  }
  let lineLabel = "";
  for (const [k, v] of Object.entries(row)) {
    const key = String(k).toLowerCase();
    if (key === "product_line" || key === pl.labelColumn) {
      lineLabel = importOptionalText(v);
      if (lineLabel) break;
    }
  }
  if (!lineLabel) {
    return isUpdate && prevProduct?.product_line_id != null
      ? Number(prevProduct.product_line_id)
      : null;
  }
  const found = await one(
    c,
    `
    SELECT id FROM public.${pl.refTable}
    WHERE deleted_at IS NULL AND lower(${pl.labelColumn}) = lower($1)
    LIMIT 1
    `,
    [lineLabel],
  );
  if (found?.id) return Number(found.id);
  return isUpdate && prevProduct?.product_line_id != null
    ? Number(prevProduct.product_line_id)
    : null;
}

function castImportValue(normalized, colMeta) {
  if (normalized === "") return null;
  if (!colMeta) return normalized;
  if (["integer", "bigint", "smallint"].includes(colMeta.dataType)) {
    return Number(normalized);
  }
  if (["numeric", "double precision", "real"].includes(colMeta.dataType)) {
    return Number(normalized);
  }
  return normalized;
}

export async function lookupDistributorForImport(client, distCode) {
  const token = importOptionalText(distCode);
  if (!token) return null;
  const row = await one(
    client,
    `
    SELECT id FROM public.distributors
    WHERE deleted_at IS NULL
      AND (
        lower(distributor_code) = lower($1)
        OR lower(distributor_name) = lower($1)
      )
    ORDER BY id
    LIMIT 1
    `,
    [token],
  );
  return row?.id != null ? Number(row.id) : null;
}

async function saveProduct(c, body, auth, productId = null) {
  const b = body || {};
  let brandId = uid(b.brand_id);
  const code = normalize(b.sku_code);
  const name = normalize(b.name);
  if (!brandId || !code || !name) {
    throw err(422, "Brand, SKU code and product name are required");
  }
  scopeAuth(auth, brandId);
  await lookupBrand(c, brandId);

  const size =
    b.size_value === "" || b.size_value == null ? null : Number(b.size_value);
  const unit = normalize(b.size_unit || "").toUpperCase() || null;
  const pack =
    b.units_per_case === "" || b.units_per_case == null
      ? null
      : Number(b.units_per_case);
  if (
    !size ||
    size <= 0 ||
    !pack ||
    pack <= 0 ||
    !["ML", "L", "OZ", "CL"].includes(unit)
  ) {
    throw err(422, "Valid size, size unit and units per case are required");
  }
  if (!["ACTIVE", "INACTIVE"].includes(b.status || "ACTIVE")) {
    throw err(422, "Invalid product status");
  }

  const lineId = uid(b.product_line_id);
  const abv = b.abv === "" || b.abv == null ? null : Number(b.abv);
  if (abv !== null && (abv < 0 || abv > 100)) {
    throw err(422, "ABV must be between 0 and 100");
  }

  const values = [
    brandId,
    lineId,
    code,
    name,
    normalize(b.description) || null,
    size,
    unit,
    pack,
    normalize(b.upc_code) || null,
    normalize(b.scc_code) || null,
    abv,
    normalize(b.inventory_label) || null,
    b.status || "ACTIVE",
    auth.userId,
  ];

  let id;
  if (productId) {
    const prev = await one(
      c,
      `SELECT id, brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [productId],
    );
    if (!prev) throw err(404, "Product not found");
    scopeAuth(auth, prev.brand_id);
    // Brand is immutable after create — keeps mappings, relationships, and depletion history consistent.
    const lockedBrandId = Number(prev.brand_id);
    if (lockedBrandId !== brandId) {
      brandId = lockedBrandId;
      values[0] = lockedBrandId;
    }
    const r = await one(
      c,
      `UPDATE public.products SET brand_id=$1,product_line_id=$2,sku_code=$3,name=$4,description=$5,
       size_value=$6,size_unit=$7,units_per_case=$8,upc_code=$9,scc_code=$10,abv=$11,inventory_label=$12,
       status=$13,updated_by=$14 WHERE id=$15 RETURNING id`,
      [...values, productId],
    );
    id = Number(r.id);
  } else {
    const r = await one(
      c,
      `INSERT INTO public.products(brand_id,product_line_id,sku_code,name,description,size_value,size_unit,
       units_per_case,upc_code,scc_code,abv,inventory_label,status,created_by,updated_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
      values,
    );
    id = Number(r.id);
  }

  for (const rel of arr(b.relations)) {
    const did = uid(rel.distributor_id);
    if (!did) throw err(422, "Distributor required for relationship");
    const row = await ensureActiveBrandDistributor(c, brandId, did, auth.userId);
    for (const stateId of arr(rel.state_ids || rel.states)) {
      const sid = uid(stateId);
      if (!sid) continue;
      await ensureBrandDistributorStateLink(c, row.id, did, sid, auth.userId);
    }
  }

  if (Array.isArray(b.aliases) && b.aliases.length > 0) {
    const existing = (
      await c.query(
        `SELECT * FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
    ).rows;
    const seen = [];
    for (const a of b.aliases) {
      const dist = uid(a.distributor_id);
      if (!dist) continue;
      const relation = await ensureActiveBrandDistributor(
        c,
        brandId,
        dist,
        auth.userId,
      );
      const state = uid(a.state_id);
      if (state) {
        await ensureBrandDistributorStateLink(
          c,
          relation.id,
          dist,
          state,
          auth.userId,
        );
      }
      seen.push(await persistProductAlias(c, auth, id, a, existing));
    }
    if (existing.length) {
      await c.query(
        `UPDATE public.distributor_product_mappings SET deleted_at=NOW(),deleted_by=$2,updated_by=$2
         WHERE product_id=$1 AND deleted_at IS NULL AND NOT(id=ANY($3::bigint[]))`,
        [id, auth.userId, seen],
      );
    }
  }

  if (b.catalog_import_id != null && id) {
    await c.query(
      `UPDATE public.products SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
         'last_catalog_import_id', to_jsonb($2::bigint),
         'last_catalog_import_at', to_jsonb(NOW()::text)
       ) WHERE id=$1`,
      [id, Number(b.catalog_import_id)],
    );
  }

  return { id };
}

export async function getSetup(pool, auth) {
  const flags = await loadColumnFlags(pool);
  const bid = isPlatformAdmin(auth) ? null : auth.brandId;
  const brandActive = flags.brandsActive ? "AND is_active=TRUE" : "";
  const distActive = flags.distributorsActive ? "AND is_active=TRUE" : "";
  const stateActive = flags.statesActive ? "AND is_active=TRUE" : "";

  const [brands, distributors, states, distStateRows, lines, products, relationships, mappings] =
    await Promise.all([
      pool.query(
        `SELECT id,brand_name,brand_code FROM public.brands WHERE deleted_at IS NULL ${brandActive} AND ($1::bigint IS NULL OR id=$1) ORDER BY brand_name`,
        [bid],
      ),
      pool.query(
        `SELECT id,distributor_name,distributor_code FROM public.distributors WHERE deleted_at IS NULL ${distActive} ORDER BY distributor_name`,
      ),
      pool.query(
        `SELECT id,state_code,state_name FROM public.states WHERE deleted_at IS NULL ${stateActive} ORDER BY state_code`,
      ),
      pool.query(
        `SELECT distributor_id, array_agg(DISTINCT state_id) AS state_ids
         FROM public.state_distributors
         WHERE deleted_at IS NULL AND COALESCE(is_active, TRUE)=TRUE
         GROUP BY distributor_id`,
      ),
      pool.query(
        `SELECT id,brand_id,name,status FROM public.product_lines WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1) ORDER BY name`,
        [bid],
      ),
      pool.query(
        `SELECT id,brand_id,product_line_id,sku_code,name,description,size_value,size_unit,units_per_case,upc_code,scc_code,abv,inventory_label,status
         FROM public.products WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1) ORDER BY created_at DESC`,
        [bid],
      ),
      pool.query(
        `SELECT bd.id,bd.brand_id,bd.distributor_id,bd.status,
                COALESCE(array_agg(DISTINCT sd.state_id) FILTER (WHERE sd.state_id IS NOT NULL),ARRAY[]::bigint[]) AS states
         FROM public.brand_distributors bd
         LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL
         LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id
         WHERE bd.deleted_at IS NULL AND ($1::bigint IS NULL OR bd.brand_id=$1)
         GROUP BY bd.id`,
        [bid],
      ),
      pool.query(
        `SELECT m.id,m.distributor_id,m.state_id,m.product_id,m.distributor_sku,m.distributor_product_name,m.mapping_status
         FROM public.distributor_product_mappings m
         LEFT JOIN public.products p ON p.id=m.product_id
         WHERE m.deleted_at IS NULL AND ($1::bigint IS NULL OR p.brand_id=$1)
         ORDER BY m.id DESC`,
        [bid],
      ),
    ]);

  const stateIdsByDistributor = new Map(
    distStateRows.rows.map((row) => [
      String(row.distributor_id),
      (row.state_ids || []).map((id) => String(id)),
    ]),
  );

  return {
    access: {
      role: auth.role,
      brandId: auth.brandId,
    },
    brands: brands.rows,
    distributors: distributors.rows.map((d) => ({
      ...d,
      state_ids: stateIdsByDistributor.get(String(d.id)) || [],
    })),
    states: states.rows,
    productLines: lines.rows,
    products: products.rows,
    relationships: relationships.rows,
    mappings: mappings.rows,
  };
}

export async function getProductDetail(pool, id, auth) {
  const p = await one(
    pool,
    `SELECT * FROM public.products WHERE id=$1 AND deleted_at IS NULL`,
    [id],
  );
  if (!p) throw err(404, "Not found");
  scopeAuth(auth, p.brand_id);
  const [aliases, rel] = await Promise.all([
    pool.query(
      `SELECT id,distributor_id,state_id,distributor_sku,distributor_product_name,mapping_status
       FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL ORDER BY id`,
      [id],
    ),
    pool.query(
      `SELECT bd.id,bd.distributor_id,bd.status,
              COALESCE(array_agg(DISTINCT sd.state_id) FILTER(WHERE sd.state_id IS NOT NULL),ARRAY[]::bigint[]) AS state_ids
       FROM public.brand_distributors bd
       LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL
       LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id
       WHERE bd.brand_id=$1 AND bd.deleted_at IS NULL
       GROUP BY bd.id ORDER BY bd.id`,
      [p.brand_id],
    ),
  ]);
  return { ...p, aliases: aliases.rows, relations: rel.rows };
}

export function mapProductCatalogHttpError(error) {
  return pgErrorToCatalogError(error);
}

export async function createProduct(pool, body, auth) {
  try {
    return await tx(pool, (c) => saveProduct(c, body, auth));
  } catch (e) {
    if (e?.status || e?.statusCode) throw e;
    console.error("[products/catalog save]", e?.message || e);
    const mapped = pgErrorToCatalogError(e);
    throw err(mapped.status, mapped.message);
  }
}

export async function updateProduct(pool, id, body, auth) {
  try {
    return await tx(pool, (c) => saveProduct(c, body, auth, id));
  } catch (e) {
    if (e?.status || e?.statusCode) throw e;
    console.error("[products/catalog save]", e?.message || e);
    const mapped = pgErrorToCatalogError(e);
    throw err(mapped.status, mapped.message);
  }
}

export async function deleteProduct(pool, id, auth) {
  return tx(pool, async (c) => {
    const p = await one(
      c,
      `SELECT id, brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [id],
    );
    if (!p) throw err(404, "Product not found");
    scopeAuth(auth, p.brand_id);
    await c.query(
      `UPDATE public.products SET status='INACTIVE',deleted_at=NOW(),deleted_by=$2,updated_by=$2 WHERE id=$1`,
      [id, auth.userId],
    );
    await c.query(
      `UPDATE public.distributor_product_mappings SET is_active=FALSE,deleted_at=NOW(),deleted_by=$2,updated_by=$2
       WHERE product_id=$1 AND deleted_at IS NULL`,
      [id, auth.userId],
    );
    return { id, deleted: true };
  });
}

export async function getTemplateCsv(pool) {
  const schema = await loadCatalogImportSchema(pool);
  return csvStringify([schema.templateHeaders]);
}

export async function fetchProductsForExport(pool, query, auth) {
  const bid = isPlatformAdmin(auth)
    ? uid(query.brand_id) || null
    : auth.brandId;
  const st = ["ACTIVE", "INACTIVE"].includes(query.status) ? query.status : null;
  const dist = uid(query.distributor_id);
  const term = String(query.search || "").slice(0, 150);
  const { rows } = await pool.query(
    `
    SELECT b.brand_code,p.sku_code,p.name,p.description,pl.name AS product_line,p.size_value,p.size_unit,
           p.units_per_case,p.upc_code,p.scc_code,p.inventory_label,p.status,d.distributor_code,s.state_code,
           m.distributor_sku,m.distributor_product_name
    FROM public.products p
    JOIN public.brands b ON b.id=p.brand_id
    LEFT JOIN public.product_lines pl ON pl.id=p.product_line_id
    LEFT JOIN public.distributor_product_mappings m ON m.product_id=p.id AND m.deleted_at IS NULL
    LEFT JOIN public.distributors d ON d.id=m.distributor_id
    LEFT JOIN public.states s ON s.id=m.state_id
    WHERE p.deleted_at IS NULL AND ($1::bigint IS NULL OR p.brand_id=$1)
      AND ($2::text IS NULL OR p.status=$2)
      AND ($3::bigint IS NULL OR EXISTS(
        SELECT 1 FROM public.distributor_product_mappings mm
        WHERE mm.product_id=p.id AND mm.distributor_id=$3 AND mm.deleted_at IS NULL))
      AND ($4::text='' OR p.sku_code ILIKE '%'||$4||'%' OR p.name ILIKE '%'||$4||'%'
        OR COALESCE(m.distributor_sku,'') ILIKE '%'||$4||'%')
    ORDER BY b.brand_code,p.sku_code,m.id LIMIT 25000
    `,
    [bid, st, dist, term],
  );
  return rows;
}

export async function exportProductsCsv(pool, query, auth) {
  const rows = await fetchProductsForExport(pool, query, auth);
  const safe = (v) => {
    const t = String(v ?? "");
    return /^[=+@\-\t\r]/.test(t) ? `'${t}` : t;
  };
  const schema = await loadCatalogImportSchema(pool);
  const headers =
    rows.length > 0
      ? [...new Set([...schema.templateHeaders, ...Object.keys(rows[0])])]
      : schema.templateHeaders;
  return csvStringify([
    headers,
    ...rows.map((row) => headers.map((h) => safe(row[h]))),
  ]);
}

export async function getImportHistory(pool, auth) {
  const bid = isPlatformAdmin(auth) ? null : auth.brandId;
  try {
    const { rows } = await pool.query(
      `SELECT id,brand_id,original_filename,imported_rows,failed_rows,status,error_details,created_at
       FROM public.product_catalog_imports
       WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1)
       ORDER BY id DESC LIMIT 50`,
      [bid],
    );
    return { imports: rows };
  } catch (e) {
    if (e?.code === "42P01") return { imports: [] };
    throw e;
  }
}

export async function importProductsCsv(pool, file, auth) {
  const bucket = catalogBucket();
  if (!bucket) throw err(503, "S3_BUCKET not configured");

  let rows;
  try {
    rows = parseCSV(file.buffer, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      relax_column_count: false,
    });
  } catch (e) {
    throw err(422, `Invalid CSV: ${e.message}`);
  }
  if (rows.length > 5000) throw err(422, "Maximum 5000 data rows per import");

  const key = `product-catalog/year=${new Date().getUTCFullYear()}/month=${String(new Date().getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.csv`;
  await s3Client().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: file.buffer,
      ContentType: "text/csv",
      ServerSideEncryption: "AES256",
      Metadata: { "upload-source": "product-catalog" },
    }),
  );

  const sha = createHash("sha256").update(file.buffer).digest("hex");
  const importRec = await one(
    pool,
    `INSERT INTO public.product_catalog_imports(
       original_filename,s3_bucket,s3_object_key,sha256,status,brand_id,created_by,updated_by
     ) VALUES ($1,$2,$3,$4,'PROCESSING',$6,$5,$5) RETURNING id`,
    [
      file.originalname,
      bucket,
      key,
      sha,
      auth.userId,
      isPlatformAdmin(auth) ? null : auth.brandId,
    ],
  );

  let imported = 0;
  let failed = 0;
  const failures = [];
  const flags = await loadColumnFlags(pool);

  for (let i = 0; i < rows.length; i++) {
    try {
      await tx(pool, async (c) => {
        await persistImportSheetRow(c, rows[i], auth, flags);
      });
      imported++;
    } catch (e) {
      failed++;
      if (failures.length < 100) {
        failures.push({ row: i + 2, reason: e.message });
      }
    }
  }

  const status = failed ? (imported ? "PARTIAL_SUCCESS" : "FAILED") : "COMPLETED";
  await pool.query(
    `UPDATE public.product_catalog_imports SET imported_rows=$2,failed_rows=$3,status=$4,error_details=$5::jsonb,updated_by=$6,updated_at=NOW() WHERE id=$1`,
    [importRec.id, imported, failed, status, JSON.stringify(failures), auth.userId],
  );

  return {
    importId: importRec.id,
    imported,
    failed,
    failures,
    s3Key: key,
  };
}

export async function persistImportSheetRow(
  c,
  row,
  auth,
  flags,
  { existingProductId = null, importId = null, schema = null, fileHeaders = null } = {},
) {
  row = sanitizeImportRaw(row);
  if (!schema) schema = await loadCatalogImportSchema(c);

  const { brandCode, product, mapping } = partitionImportRow(row, schema);
  const resolved = await resolveBrandForImport(c, brandCode, auth, flags, {
    autoCreate: false,
    brandNameHint:
      importOptionalText(product.name) || importOptionalText(row.product_line),
  });
  if (!resolved.id) throw err(422, `Unknown ${schema.brandKey}`);
  const brandId = resolved.id;
  scopeAuth(auth, brandId);

  const headerSet =
    fileHeaders ||
    new Set([...Object.keys(row), ...schema.productColumnNames, schema.brandKey]);

  const fkIds = {};
  for (const resolver of schema.mappingFkResolvers) {
    if (!headerSet.has(resolver.importKey)) continue;
    const token = importOptionalText(row[resolver.importKey]);
    if (!token) continue;
    let id = await resolveFkImportToken(c, resolver, token);
    if (!id && resolver.refTable === "distributors") {
      id = await lookupDistributorForImport(c, token);
    }
    if (!id) {
      const hasMappingData = schema.mappingColumns.some(
        (col) => importOptionalText(mapping[col.name]),
      );
      if (hasMappingData) {
        throw err(
          422,
          `Unknown ${resolver.importKey}; fix the sheet or clear mapping columns`,
        );
      }
      continue;
    }
    fkIds[resolver.fkColumn] = id;
  }

  const rel = [];
  const aliases = [];
  const distributorId = fkIds.distributor_id;
  if (distributorId) {
    const stateId = fkIds.state_id ?? null;
    rel.push({ distributor_id: distributorId, state_ids: stateId ? [stateId] : [] });
    const aliasPayload = { distributor_id: distributorId, state_id: stateId };
    let hasAliasField = false;
    for (const col of schema.mappingColumns) {
      if (col.name === "product_id" || col.name === "distributor_id" || col.name === "state_id") {
        continue;
      }
      const val = importOptionalText(mapping[col.name]);
      if (!val) continue;
      hasAliasField = true;
      aliasPayload[col.name] = val;
    }
    if (hasAliasField) {
      if (!aliasPayload.mapping_status) aliasPayload.mapping_status = "PENDING";
      aliases.push(aliasPayload);
    }
  }

  let productId = existingProductId ? uid(existingProductId) : null;
  let prevProduct = null;
  if (productId) {
    prevProduct = await one(
      c,
      `SELECT * FROM public.products WHERE id=$1 AND deleted_at IS NULL`,
      [productId],
    );
  }
  if (!productId && schema.productColumnNames.has("sku_code")) {
    const existing = await one(
      c,
      `SELECT id FROM public.products WHERE brand_id=$1 AND lower(sku_code)=lower($2) AND deleted_at IS NULL`,
      [brandId, normalize(product.sku_code)],
    );
    if (existing) {
      productId = Number(existing.id);
      prevProduct = await one(
        c,
        `SELECT * FROM public.products WHERE id=$1 AND deleted_at IS NULL`,
        [productId],
      );
    }
  }

  const isUpdate = Boolean(productId && prevProduct);
  const body = {
    brand_id: brandId,
    catalog_import_id: importId,
  };

  for (const col of schema.productColumns) {
    if (!headerSet.has(col.name) && isUpdate) continue;
    const rawVal = product[col.name];
    const normalized = normalizeImportCell(rawVal, col);
    if (isUpdate) {
      if (normalized === "" && col.nullable) {
        body[col.name] = prevProduct[col.name];
      } else if (normalized !== "") {
        body[col.name] = castImportValue(normalized, col);
      } else if (!col.nullable && !col.hasDefault) {
        body[col.name] = prevProduct[col.name];
      }
    } else if (normalized !== "") {
      body[col.name] = castImportValue(normalized, col);
    } else if (col.hasDefault) {
      continue;
    } else if (!col.nullable) {
      body[col.name] = castImportValue(normalized, col);
    }
  }

  if (schema.productColumnNames.has("product_line_id")) {
    body.product_line_id = await resolveProductLineIdFromImport(
      c,
      schema,
      brandId,
      row,
      product,
      prevProduct,
      isUpdate,
    );
  }

  if (rel.length) body.relations = rel;
  if (aliases.length) body.aliases = aliases;

  return saveProduct(c, body, auth, productId);
}

export async function createProductLine(pool, body, auth) {
  const bid = uid(body.brand_id);
  const name = normalize(body.name);
  if (!bid || !name) throw err(422, "brand_id and name required");
  scopeAuth(auth, bid);
  await lookupBrand(pool, bid);
  return one(
    pool,
    `INSERT INTO public.product_lines(brand_id,name,description,created_by,updated_by) VALUES($1,$2,$3,$4,$4) RETURNING *`,
    [bid, name, normalize(body.description) || null, auth.userId],
  );
}

export async function updateProductLine(pool, id, body, auth) {
  const line = await one(
    pool,
    `SELECT * FROM public.product_lines WHERE id=$1 AND deleted_at IS NULL`,
    [id],
  );
  if (!line) throw err(404, "Product line not found");
  scopeAuth(auth, line.brand_id);
  const name = normalize(body.name);
  if (!name) throw err(422, "name required");
  return one(
    pool,
    `UPDATE public.product_lines SET name=$1,description=$2,status=$3,updated_by=$4 WHERE id=$5 RETURNING *`,
    [
      name,
      normalize(body.description) || null,
      body.status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
      auth.userId,
      id,
    ],
  );
}

export async function deleteProductLine(pool, id, auth) {
  const line = await one(
    pool,
    `SELECT * FROM public.product_lines WHERE id=$1 AND deleted_at IS NULL`,
    [id],
  );
  if (!line) throw err(404, "Product line not found");
  scopeAuth(auth, line.brand_id);
  const used = await one(
    pool,
    `SELECT 1 FROM public.products WHERE product_line_id=$1 AND deleted_at IS NULL LIMIT 1`,
    [id],
  );
  if (used) {
    throw err(
      409,
      "This product line has active products; move them before deleting",
    );
  }
  await pool.query(
    `UPDATE public.product_lines SET deleted_at=NOW(),deleted_by=$2,updated_by=$2 WHERE id=$1`,
    [id, auth.userId],
  );
  return { deleted: true, id };
}

export { catalogAccessPayload };