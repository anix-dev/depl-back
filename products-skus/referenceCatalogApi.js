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

export const TEMPLATE_HEADERS = [
  "brand_code",
  "sku_code",
  "name",
  "description",
  "product_line",
  "size_value",
  "size_unit",
  "units_per_case",
  "upc_code",
  "scc_code",
  "inventory_label",
  "status",
  "distributor_code",
  "state_code",
  "source_sku",
  "source_product_name",
];

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
const arr = (v) => (Array.isArray(v) ? v : []);
const normalize = (s) => String(s ?? "").trim();

let columnFlags = null;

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
  return {
    ...row,
    distributor_code: importOptionalText(row.distributor_code),
    state_code: importOptionalText(row.state_code),
    source_sku: importOptionalText(row.source_sku),
    source_product_name: importOptionalText(row.source_product_name),
    product_line: importOptionalText(row.product_line),
  };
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
    let row = await one(
      c,
      `SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL AND status='ACTIVE' ORDER BY id LIMIT 1`,
      [brandId, did],
    );
    if (!row) {
      row = await one(
        c,
        `INSERT INTO public.brand_distributors (brand_id,distributor_id,status,created_by,updated_by)
         VALUES($1,$2,'ACTIVE',$3,$3) RETURNING id`,
        [brandId, did, auth.userId],
      );
    }
    for (const stateId of arr(rel.state_ids || rel.states)) {
      const sid = uid(stateId);
      if (!sid) continue;
      const sd = await one(
        c,
        `SELECT id FROM public.state_distributors WHERE distributor_id=$1 AND state_id=$2 AND deleted_at IS NULL AND COALESCE(is_active,TRUE)=TRUE`,
        [did, sid],
      );
      if (!sd) {
        throw err(
          422,
          `Distributor ${did} is not registered in state ${sid}. Add that state in Distributor Master first.`,
        );
      }
      await c.query(
        `INSERT INTO public.brand_distributor_states (brand_distributor_id,state_distributor_id,created_by,updated_by)
         SELECT $1,$2,$3,$3 WHERE NOT EXISTS (
           SELECT 1 FROM public.brand_distributor_states
           WHERE brand_distributor_id=$1 AND state_distributor_id=$2 AND deleted_at IS NULL
         )`,
        [row.id, sd.id, auth.userId],
      );
    }
  }

  if (Array.isArray(b.aliases)) {
    const existing = (
      await c.query(
        `SELECT * FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
    ).rows;
    const seen = [];
    for (const a of b.aliases) {
      const dist = uid(a.distributor_id);
      const state = uid(a.state_id);
      const sku = normalize(a.distributor_sku);
      const sourceName = normalize(a.distributor_product_name);
      const stat = normalize(a.mapping_status || "PENDING");
      if (!dist || (!sku && !sourceName)) {
        throw err(422, "Alias requires distributor and source SKU/name");
      }
      if (!["PENDING", "APPROVED", "REJECTED"].includes(stat)) {
        throw err(422, "Invalid mapping status");
      }
      if (stat === "APPROVED" && !isPlatformAdmin(auth)) {
        throw err(403, "Only Platform Admin can approve mappings");
      }
      const relation = await one(
        c,
        `SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL AND status='ACTIVE'`,
        [brandId, dist],
      );
      if (!relation) {
        throw err(422, "Add brand-distributor relationship before alias");
      }
      if (state) {
        const activeCoverage = await one(
          c,
          `SELECT 1 FROM public.brand_distributor_states bds
           JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id
           WHERE bds.brand_distributor_id=$1 AND bds.deleted_at IS NULL AND bds.is_active=TRUE
             AND sd.state_id=$2 AND sd.distributor_id=$3 AND sd.deleted_at IS NULL AND COALESCE(sd.is_active,TRUE)=TRUE`,
          [relation.id, state, dist],
        );
        if (!activeCoverage) {
          throw err(
            422,
            "State is not linked to this brand/distributor. Add coverage before alias",
          );
        }
      }
      const current = existing.find((m) => Number(m.id) === Number(a.id));
      if (current) {
        await c.query(
          `UPDATE public.distributor_product_mappings SET distributor_id=$1,state_id=$2,distributor_sku=$3,
           distributor_product_name=$4,mapping_status=$5,
           approved_by=CASE WHEN $5='APPROVED' THEN COALESCE(approved_by,$6) ELSE NULL END,
           approved_at=CASE WHEN $5='APPROVED' THEN COALESCE(approved_at,NOW()) ELSE NULL END,
           updated_by=$6 WHERE id=$7`,
          [
            dist,
            state,
            sku || null,
            sourceName || null,
            stat,
            auth.userId,
            current.id,
          ],
        );
        seen.push(Number(current.id));
      } else {
        const row = await one(
          c,
          `INSERT INTO public.distributor_product_mappings(
             distributor_id,state_id,product_id,distributor_sku,distributor_product_name,mapping_status,
             approved_by,approved_at,created_by,updated_by
           ) VALUES($1,$2,$3,$4,$5,$6,
             CASE WHEN $6='APPROVED' THEN $7 ELSE NULL END,
             CASE WHEN $6='APPROVED' THEN NOW() ELSE NULL END,
             $7,$7) RETURNING id`,
          [
            dist,
            state,
            id,
            sku || null,
            sourceName || null,
            stat,
            auth.userId,
          ],
        );
        seen.push(Number(row.id));
      }
    }
    if (existing.length) {
      await c.query(
        `UPDATE public.distributor_product_mappings SET deleted_at=NOW(),deleted_by=$2,updated_by=$2
         WHERE product_id=$1 AND deleted_at IS NULL AND NOT(id=ANY($3::bigint[]))`,
        [id, auth.userId, seen],
      );
    }
  }

  return { id };
}

export async function getSetup(pool, auth) {
  const flags = await loadColumnFlags(pool);
  const bid = isPlatformAdmin(auth) ? null : auth.brandId;
  const brandActive = flags.brandsActive ? "AND is_active=TRUE" : "";
  const distActive = flags.distributorsActive ? "AND is_active=TRUE" : "";
  const stateActive = flags.statesActive ? "AND is_active=TRUE" : "";

  const [brands, distributors, states, lines, products, relationships, mappings] =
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

  return {
    access: {
      role: auth.role,
      brandId: auth.brandId,
    },
    brands: brands.rows,
    distributors: distributors.rows,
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

export async function createProduct(pool, body, auth) {
  return tx(pool, (c) => saveProduct(c, body, auth));
}

export async function updateProduct(pool, id, body, auth) {
  return tx(pool, (c) => saveProduct(c, body, auth, id));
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

export function getTemplateCsv() {
  return csvStringify([TEMPLATE_HEADERS]);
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
  return csvStringify([
    TEMPLATE_HEADERS,
    ...rows.map((row) => TEMPLATE_HEADERS.map((h) => safe(row[h]))),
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
  { existingProductId = null } = {},
) {
  row = sanitizeImportRaw(row);

  const resolved = await resolveBrandForImport(
    c,
    row.brand_code,
    auth,
    flags,
    { brandNameHint: row.product_line || row.name },
  );
  if (!resolved.id) throw err(422, "Unknown brand_code");
  const b = { id: resolved.id };
  scopeAuth(auth, b.id);

  const distCode = importOptionalText(row.distributor_code);
  const stateCode = importOptionalText(row.state_code);
  const rel = [];
  const aliases = [];
  if (distCode) {
    const distributorId = await lookupDistributorForImport(c, distCode);
    if (!distributorId) {
      const hasAlias =
        importOptionalText(row.source_sku) ||
        importOptionalText(row.source_product_name);
      if (hasAlias) {
        throw err(
          422,
          `Unknown distributor_code (${distCode}); fix the sheet or clear source_sku columns`,
        );
      }
      // Product-only import (Helmsman export): skip optional distributor mapping.
    } else {
      let sid = null;
      if (stateCode) {
        const s = await one(
          c,
          `SELECT id FROM public.states WHERE state_code=$1 AND deleted_at IS NULL`,
          [stateCode.toUpperCase()],
        );
        if (!s) throw err(422, "Unknown state_code");
        sid = s.id;
      }
      rel.push({ distributor_id: distributorId, state_ids: sid ? [sid] : [] });
      const sourceSku = importOptionalText(row.source_sku);
      if (sourceSku) {
        aliases.push({
          distributor_id: distributorId,
          state_id: sid,
          distributor_sku: sourceSku,
          distributor_product_name: importOptionalText(row.source_product_name),
          mapping_status: "PENDING",
        });
      }
    }
  }

  const lineName = normalize(row.product_line);
  let lineId = null;
  if (lineName) {
    let line = await one(
      c,
      `SELECT id FROM public.product_lines WHERE brand_id=$1 AND lower(name)=lower($2) AND deleted_at IS NULL`,
      [b.id, lineName],
    );
    if (!line) {
      line = await one(
        c,
        `INSERT INTO public.product_lines(brand_id,name,created_by,updated_by) VALUES($1,$2,$3,$3) RETURNING id`,
        [b.id, lineName, auth.userId],
      );
    }
    lineId = line.id;
  }

  let productId = existingProductId ? uid(existingProductId) : null;
  if (!productId) {
    const existing = await one(
      c,
      `SELECT id FROM public.products WHERE brand_id=$1 AND lower(sku_code)=lower($2) AND deleted_at IS NULL`,
      [b.id, normalize(row.sku_code)],
    );
    if (existing) productId = Number(existing.id);
  }

  return saveProduct(
    c,
    {
      brand_id: b.id,
      product_line_id: lineId,
      sku_code: row.sku_code,
      name: row.name,
      description: row.description,
      size_value: row.size_value || null,
      size_unit: row.size_unit || "ML",
      units_per_case: row.units_per_case || null,
      upc_code: row.upc_code,
      scc_code: row.scc_code,
      inventory_label: row.inventory_label || "Trackable Inventory",
      status: row.status || "ACTIVE",
      relations: rel,
      aliases,
    },
    auth,
    productId,
  );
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