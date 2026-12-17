/**
 * Products & SKUs API — schema from scripts/sql/product_sku_sql.sql (migration 12).
 * Tables: product_lines, products, brand_distributors, brand_distributor_states,
 * distributor_product_mappings.
 */
import { createHash, randomUUID } from "node:crypto";
import { parse as parseCSV } from "csv-parse/sync";
import { assertBrandScope, isPlatformAdmin } from "../lib/productCatalogAuth.js";
import {
  putDepletionFileToS3,
  S3_BUCKET,
} from "../lib/depletionUploadS3.js";
import {
  importOptionalText,
  loadColumnFlags,
  lookupDistributorForImport,
  resolveBrandForImport,
  sanitizeImportRaw,
} from "./referenceCatalogApi.js";

export const IMPORT_TEMPLATE_HEADERS = [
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

function csvEscape(value) {
  const t = String(value ?? "");
  const safe = /^[=+@\-\t\r]/.test(t) ? `'${t}` : t;
  if (/[",\n\r]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

export function buildImportTemplateCsv() {
  return `${IMPORT_TEMPLATE_HEADERS.join(",")}\n`;
}

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
const arr = (v) => (Array.isArray(v) ? v : []);
const normalize = (s) => String(s ?? "").trim();

async function tx(pool, fn) {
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

async function loadBrands(pool, brandScope = null) {
  const { rows: cols } = await pool.query(
    `
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'brands'
    `,
  );
  const names = new Set(cols.map((c) => c.column_name));
  const nameCol = names.has("brand_name")
    ? "brand_name"
    : names.has("name")
      ? "name"
      : null;
  const codeCol = names.has("brand_code")
    ? "brand_code"
    : names.has("code")
      ? "code"
      : null;
  if (!nameCol) throw err(500, "brands table has no name column");

  const active = names.has("deleted_at") ? "deleted_at IS NULL AND" : "";
  const { rows } = await pool.query(
    `
    SELECT id,
      ${nameCol} AS brand_name,
      ${codeCol ? `${codeCol} AS brand_code` : "''::text AS brand_code"}
    FROM public.brands
    WHERE ${active} ($1::bigint IS NULL OR id = $1)
    ORDER BY 2
    `,
    [brandScope],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    brand_name: String(r.brand_name || "").trim(),
    brand_code: String(r.brand_code || "").trim(),
  }));
}

async function loadDistributors(pool) {
  const { rows: cols } = await pool.query(
    `
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'distributors'
    `,
  );
  const names = new Set(cols.map((c) => c.column_name));
  const codeSql = names.has("distributor_code")
    ? `COALESCE(NULLIF(BTRIM(distributor_code), ''), '')`
    : `''::text`;

  const { rows } = await pool.query(
    `
    SELECT id, distributor_name, ${codeSql} AS distributor_code
    FROM public.distributors
    WHERE deleted_at IS NULL
    ORDER BY distributor_name
    `,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    distributor_name: String(r.distributor_name || "").trim(),
    distributor_code: String(r.distributor_code || "").trim(),
  }));
}

async function loadStates(pool) {
  const { rows } = await pool.query(
    `
    SELECT id, state_code, state_name
    FROM public.states
    WHERE deleted_at IS NULL
    ORDER BY state_code
    `,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    state_code: String(r.state_code || "").trim().toUpperCase(),
    state_name: String(r.state_name || "").trim(),
  }));
}

async function lookupBrand(c, brandId) {
  const v = await one(
    c,
    `SELECT id FROM public.brands WHERE id=$1 AND deleted_at IS NULL`,
    [brandId],
  );
  if (!v) throw err(422, "Brand not found");
}

async function saveProductRow(c, body, userId, productId = null, auth = null) {
  const brandId = uid(body.brand_id);
  const code = normalize(body.sku_code);
  const name = normalize(body.name);
  if (!brandId || !code || !name) {
    throw err(422, "Brand, SKU code and product name are required");
  }
  if (auth) assertBrandScope(auth, brandId);
  await lookupBrand(c, brandId);
  const platform = auth ? isPlatformAdmin(auth) : true;

  const size =
    body.size_value === "" || body.size_value == null
      ? null
      : Number(body.size_value);
  const unit = normalize(body.size_unit || "").toUpperCase() || null;
  const pack =
    body.units_per_case === "" || body.units_per_case == null
      ? null
      : Number(body.units_per_case);
  if (
    !size ||
    size <= 0 ||
    !pack ||
    pack <= 0 ||
    !["ML", "L", "OZ", "CL"].includes(unit)
  ) {
    throw err(422, "Valid size, size unit and units per case are required");
  }
  if (!["ACTIVE", "INACTIVE"].includes(body.status || "ACTIVE")) {
    throw err(422, "Invalid product status");
  }

  const lineId = uid(body.product_line_id);
  if (lineId) {
    const line = await one(
      c,
      `SELECT id FROM public.product_lines WHERE id=$1 AND brand_id=$2 AND deleted_at IS NULL`,
      [lineId, brandId],
    );
    if (!line) throw err(422, "Product line not found for this brand");
  }

  const abv = body.abv === "" || body.abv == null ? null : Number(body.abv);
  if (abv !== null && (abv < 0 || abv > 100)) {
    throw err(422, "ABV must be between 0 and 100");
  }

  const values = [
    brandId,
    lineId,
    code,
    name,
    normalize(body.description) || null,
    size,
    unit,
    pack,
    normalize(body.upc_code) || null,
    normalize(body.scc_code) || null,
    abv,
    normalize(body.inventory_label) || null,
    body.status || "ACTIVE",
    userId,
  ];

  let id;
  if (productId) {
    const prev = await one(
      c,
      `SELECT id, brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [productId],
    );
    if (!prev) throw err(404, "Product not found");
    if (auth) assertBrandScope(auth, prev.brand_id);
    if (Number(prev.brand_id) !== brandId) {
      throw err(
        422,
        "Changing a product brand is not supported: create a separate SKU",
      );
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
      `INSERT INTO public.products(
         brand_id,product_line_id,sku_code,name,description,size_value,size_unit,units_per_case,
         upc_code,scc_code,abv,inventory_label,status,created_by,updated_by
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
      values,
    );
    id = Number(r.id);
  }

  for (const rel of arr(body.relations)) {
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
        [brandId, did, userId],
      );
    }
    for (const stateId of arr(rel.state_ids || rel.states)) {
      const sid = uid(stateId);
      if (!sid) continue;
      const sd = await one(
        c,
        `SELECT id FROM public.state_distributors WHERE distributor_id=$1 AND state_id=$2 AND deleted_at IS NULL AND COALESCE(is_active, TRUE)=TRUE`,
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
        [row.id, sd.id, userId],
      );
    }
  }

  if (Array.isArray(body.aliases)) {
    const existing = (
      await c.query(
        `SELECT * FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL FOR UPDATE`,
        [id],
      )
    ).rows;
    const seen = [];
    for (const a of body.aliases) {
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
      if (stat === "APPROVED" && !platform) {
        throw err(403, "Only Platform Admin can approve mappings");
      }
      let relation = await one(
        c,
        `SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL AND status='ACTIVE'`,
        [brandId, dist],
      );
      if (!relation) {
        relation = await one(
          c,
          `INSERT INTO public.brand_distributors (brand_id,distributor_id,status,created_by,updated_by)
           VALUES($1,$2,'ACTIVE',$3,$3) RETURNING id`,
          [brandId, dist, userId],
        );
      }
      if (state) {
        const sd = await one(
          c,
          `SELECT id FROM public.state_distributors WHERE distributor_id=$1 AND state_id=$2 AND deleted_at IS NULL AND COALESCE(is_active, TRUE)=TRUE`,
          [dist, state],
        );
        if (!sd) {
          throw err(
            422,
            "This distributor is not set up for the selected state in Distributor Master.",
          );
        }
        await c.query(
          `INSERT INTO public.brand_distributor_states (brand_distributor_id,state_distributor_id,created_by,updated_by)
           SELECT $1,$2,$3,$3 WHERE NOT EXISTS (
             SELECT 1 FROM public.brand_distributor_states
             WHERE brand_distributor_id=$1 AND state_distributor_id=$2 AND deleted_at IS NULL
           )`,
          [relation.id, sd.id, userId],
        );
      }

      const current = existing.find((m) => Number(m.id) === Number(a.id));
      if (current) {
        await c.query(
          `UPDATE public.distributor_product_mappings SET
             distributor_id=$1, state_id=$2, distributor_sku=$3, distributor_product_name=$4,
             mapping_status=$5,
             approved_by=CASE WHEN $5='APPROVED' THEN COALESCE(approved_by,$6) ELSE NULL END,
             approved_at=CASE WHEN $5='APPROVED' THEN COALESCE(approved_at,NOW()) ELSE NULL END,
             updated_by=$6
           WHERE id=$7`,
          [
            dist,
            state,
            sku || null,
            sourceName || null,
            stat,
            userId,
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
            userId,
          ],
        );
        seen.push(Number(row.id));
      }
    }
    if (existing.length) {
      await c.query(
        `UPDATE public.distributor_product_mappings SET deleted_at=NOW(),deleted_by=$2,updated_by=$2,is_active=false
         WHERE product_id=$1 AND deleted_at IS NULL AND NOT(id=ANY($3::bigint[]))`,
        [id, userId, seen],
      );
    }
  }

  return { id };
}

export async function fetchSetupPayload(pool, { brandId = null } = {}) {
  const bid = brandId ? Number(brandId) : null;
  const [brands, distributors, states, lines, products, relationships, mappings] =
    await Promise.all([
      loadBrands(pool, bid),
      loadDistributors(pool),
      loadStates(pool),
      pool.query(
        `SELECT id, brand_id, name, status FROM public.product_lines
         WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1) ORDER BY name`,
        [bid],
      ),
      pool.query(
        `SELECT id, brand_id, product_line_id, sku_code, name, description, size_value, size_unit,
                units_per_case, upc_code, scc_code, abv, inventory_label, status
         FROM public.products WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1)
         ORDER BY created_at DESC`,
        [bid],
      ),
      pool.query(
        `SELECT bd.id, bd.brand_id, bd.distributor_id, bd.status,
                COALESCE(array_agg(DISTINCT sd.state_id) FILTER (WHERE sd.state_id IS NOT NULL), ARRAY[]::bigint[]) AS states
         FROM public.brand_distributors bd
         LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL
         LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id AND sd.deleted_at IS NULL
         WHERE bd.deleted_at IS NULL AND ($1::bigint IS NULL OR bd.brand_id=$1)
         GROUP BY bd.id`,
        [bid],
      ),
      pool.query(
        `SELECT m.id, m.distributor_id, m.state_id, m.product_id, m.distributor_sku, m.distributor_product_name, m.mapping_status
         FROM public.distributor_product_mappings m
         LEFT JOIN public.products p ON p.id=m.product_id
         WHERE m.deleted_at IS NULL AND ($1::bigint IS NULL OR p.brand_id=$1)
         ORDER BY m.id DESC
         LIMIT 15000`,
        [bid],
      ),
    ]);

  return {
    brands,
    distributors: distributors,
    states,
    productLines: lines.rows,
    products: products.rows.map((p) => ({
      ...p,
      id: Number(p.id),
      brand_id: Number(p.brand_id),
      product_line_id: p.product_line_id != null ? Number(p.product_line_id) : null,
      size_value: p.size_value != null ? Number(p.size_value) : null,
      units_per_case: p.units_per_case != null ? Number(p.units_per_case) : null,
    })),
    relationships: relationships.rows.map((r) => ({
      ...r,
      id: Number(r.id),
      brand_id: Number(r.brand_id),
      distributor_id: Number(r.distributor_id),
      states: (r.states || []).map(Number),
    })),
    mappings: mappings.rows.map((m) => ({
      ...m,
      id: Number(m.id),
      distributor_id: Number(m.distributor_id),
      state_id: m.state_id != null ? Number(m.state_id) : null,
      product_id: Number(m.product_id),
    })),
  };
}

export async function fetchSkuDetail(pool, productId) {
  const p = await one(
    pool,
    `SELECT * FROM public.products WHERE id=$1 AND deleted_at IS NULL`,
    [productId],
  );
  if (!p) throw err(404, "Not found");

  const [aliases, rel] = await Promise.all([
    pool.query(
      `SELECT id, distributor_id, state_id, distributor_sku, distributor_product_name, mapping_status
       FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL ORDER BY id`,
      [productId],
    ),
    pool.query(
      `SELECT bd.id, bd.distributor_id, bd.status,
              COALESCE(array_agg(DISTINCT sd.state_id) FILTER (WHERE sd.state_id IS NOT NULL), ARRAY[]::bigint[]) AS state_ids
       FROM public.brand_distributors bd
       LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL
       LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id AND sd.deleted_at IS NULL
       WHERE bd.brand_id=$1 AND bd.deleted_at IS NULL
       GROUP BY bd.id ORDER BY bd.id`,
      [p.brand_id],
    ),
  ]);

  return {
    ...p,
    id: Number(p.id),
    brand_id: Number(p.brand_id),
    product_line_id:
      p.product_line_id != null ? Number(p.product_line_id) : null,
    aliases: aliases.rows,
    relations: rel.rows.map((r) => ({
      ...r,
      distributor_id: Number(r.distributor_id),
      state_ids: (r.state_ids || []).map(Number),
    })),
  };
}

export async function saveSkuFromUiBody(
  pool,
  body,
  productId = null,
  userId,
  auth,
) {
  return tx(pool, (c) => saveProductRow(c, body, userId, productId, auth));
}

export async function softDeleteSku(pool, productId, userId, auth) {
  return tx(pool, async (c) => {
    const p = await one(
      c,
      `SELECT id, brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
      [productId],
    );
    if (!p) throw err(404, "Product not found");
    if (auth) assertBrandScope(auth, p.brand_id);
    await c.query(
      `UPDATE public.products SET status='INACTIVE', deleted_at=NOW(), deleted_by=$2, updated_by=$2 WHERE id=$1`,
      [productId, userId],
    );
    await c.query(
      `UPDATE public.distributor_product_mappings SET is_active=false, deleted_at=NOW(), deleted_by=$2, updated_by=$2
       WHERE product_id=$1 AND deleted_at IS NULL`,
      [productId, userId],
    );
    return { id: productId, deleted: true };
  });
}

async function tableExists(pool, name) {
  const { rows } = await pool.query(
    `
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = $1 LIMIT 1
    `,
    [name],
  );
  return rows.length > 0;
}

export async function importCatalogFile(
  pool,
  buffer,
  filename,
  auth,
) {
  const userId = auth.userId;
  let rows;
  try {
    rows = parseCSV(buffer, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      relax_column_count: false,
    });
  } catch (e) {
    throw err(422, `Invalid CSV: ${e.message}`);
  }
  if (rows.length > 5000) throw err(422, "Maximum 5000 data rows per import");

  const sha = createHash("sha256").update(buffer).digest("hex");
  const now = new Date();
  const key = `product-catalog/year=${now.getUTCFullYear()}/month=${String(now.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.csv`;
  let bucket = S3_BUCKET || "local";
  let s3Key = key;
  if (S3_BUCKET) {
    await putDepletionFileToS3({
      buffer,
      key,
      contentType: "text/csv",
    });
  } else {
    s3Key = `no-s3/${sha}.csv`;
  }

  let importId = null;
  if (await tableExists(pool, "product_catalog_imports")) {
    const rec = await one(
      pool,
      `INSERT INTO public.product_catalog_imports(
         original_filename, s3_bucket, s3_object_key, sha256, status, brand_id, created_by, updated_by
       ) VALUES ($1,$2,$3,$4,'PROCESSING',$5,$6,$6) RETURNING id`,
      [
        filename,
        bucket,
        s3Key,
        sha,
        isPlatformAdmin(auth) ? null : auth.brandId,
        userId,
      ],
    );
    importId = rec?.id != null ? Number(rec.id) : null;
  }

  const flags = await loadColumnFlags(pool);
  const states = await loadStates(pool);
  let imported = 0;
  let failed = 0;
  const failures = [];

  for (let i = 0; i < rows.length; i++) {
    const row = sanitizeImportRaw(rows[i]);
    try {
      await tx(pool, async (c) => {
        const resolved = await resolveBrandForImport(
          c,
          row.brand_code,
          auth,
          flags,
          {
            brandNameHint: normalize(row.product_line) || normalize(row.name),
          },
        );
        const b = resolved?.id ? { id: resolved.id } : null;
        if (!b) throw err(422, "Unknown brand_code");
        assertBrandScope(auth, b.id);

        const distCode = importOptionalText(row.distributor_code);
        const stateCode = importOptionalText(row.state_code);
        const rel = [];
        const aliases = [];
        if (distCode) {
          const did = await lookupDistributorForImport(c, distCode);
          if (!did) {
            const hasAlias =
              importOptionalText(row.source_sku) ||
              importOptionalText(row.source_product_name);
            if (hasAlias) {
              throw err(
                422,
                `Unknown distributor_code (${distCode}); fix the sheet or clear source_sku columns`,
              );
            }
          } else {
            let sid = null;
            if (stateCode) {
              const s =
                states.find((x) => x.state_code === stateCode.toUpperCase()) ||
                (await one(
                  c,
                  `SELECT id FROM public.states WHERE state_code=$1 AND deleted_at IS NULL`,
                  [stateCode.toUpperCase()],
                ));
              if (!s?.id) throw err(422, "Unknown state_code");
              sid = Number(s.id);
            }
            rel.push({ distributor_id: did, state_ids: sid ? [sid] : [] });
            const sourceSku = importOptionalText(row.source_sku);
            if (sourceSku) {
              aliases.push({
                distributor_id: did,
                state_id: sid,
                distributor_sku: sourceSku,
                distributor_product_name: importOptionalText(
                  row.source_product_name,
                ),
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
              [b.id, lineName, userId],
            );
          }
          lineId = line.id;
        }

        await saveProductRow(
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
          userId,
          null,
          auth,
        );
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
  if (importId != null) {
    await pool.query(
      `UPDATE public.product_catalog_imports SET imported_rows=$2,failed_rows=$3,status=$4,error_details=$5::jsonb,updated_by=$6,updated_at=NOW() WHERE id=$1`,
      [importId, imported, failed, status, JSON.stringify(failures), userId],
    );
  }

  return {
    importId,
    imported,
    failed,
    failures,
    name: filename,
    s3Key,
  };
}

export async function exportCatalogCsv(pool, auth, query = {}) {
  const bid = isPlatformAdmin(auth)
    ? uid(query.brand_id)
    : auth.brandId;
  const st = ["ACTIVE", "INACTIVE"].includes(query.status) ? query.status : null;
  const dist = uid(query.distributor_id);
  const term = String(query.search || "").slice(0, 150);
  const { rows } = await pool.query(
    `
    SELECT b.brand_code, p.sku_code, p.name, p.description, pl.name AS product_line,
           p.size_value, p.size_unit, p.units_per_case, p.upc_code, p.scc_code,
           p.inventory_label, p.status, d.distributor_code, s.state_code,
           m.distributor_sku, m.distributor_product_name
    FROM public.products p
    INNER JOIN public.brands b ON b.id = p.brand_id
    LEFT JOIN public.product_lines pl ON pl.id = p.product_line_id
    LEFT JOIN public.distributor_product_mappings m ON m.product_id = p.id AND m.deleted_at IS NULL
    LEFT JOIN public.distributors d ON d.id = m.distributor_id
    LEFT JOIN public.states s ON s.id = m.state_id
    WHERE p.deleted_at IS NULL AND ($1::bigint IS NULL OR p.brand_id = $1)
      AND ($2::text IS NULL OR p.status = $2)
      AND ($3::bigint IS NULL OR EXISTS(
        SELECT 1 FROM public.distributor_product_mappings mm
        WHERE mm.product_id = p.id AND mm.distributor_id = $3 AND mm.deleted_at IS NULL))
      AND ($4::text = '' OR p.sku_code ILIKE '%' || $4 || '%' OR p.name ILIKE '%' || $4 || '%'
        OR COALESCE(m.distributor_sku, '') ILIKE '%' || $4 || '%')
    ORDER BY b.brand_code, p.sku_code, m.id
    LIMIT 25000
    `,
    [bid, st, dist, term],
  );
  const lines = [IMPORT_TEMPLATE_HEADERS.join(",")];
  for (const row of rows) {
    lines.push(
      IMPORT_TEMPLATE_HEADERS.map((h) => csvEscape(row[h])).join(","),
    );
  }
  return lines.join("\n");
}

export async function listImportHistory(pool, auth) {
  if (!(await tableExists(pool, "product_catalog_imports"))) {
    return { imports: [] };
  }
  const bid = isPlatformAdmin(auth) ? null : auth.brandId;
  const { rows } = await pool.query(
    `
    SELECT id, brand_id, original_filename, imported_rows, failed_rows, status,
           error_details, created_at
    FROM public.product_catalog_imports
    WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id = $1)
    ORDER BY id DESC LIMIT 50
    `,
    [bid],
  );
  return { imports: rows };
}

export async function createProductLine(pool, body, auth) {
  const bid = uid(body.brand_id);
  const name = normalize(body.name);
  if (!bid || !name) throw err(422, "brand_id and name required");
  assertBrandScope(auth, bid);
  await lookupBrand(pool, bid);
  return one(
    pool,
    `INSERT INTO public.product_lines(brand_id,name,description,created_by,updated_by)
     VALUES($1,$2,$3,$4,$4) RETURNING *`,
    [bid, name, normalize(body.description) || null, auth.userId],
  );
}

export async function updateProductLine(pool, lineId, body, auth) {
  const line = await one(
    pool,
    `SELECT * FROM public.product_lines WHERE id=$1 AND deleted_at IS NULL`,
    [lineId],
  );
  if (!line) throw err(404, "Product line not found");
  assertBrandScope(auth, line.brand_id);
  const name = normalize(body.name);
  if (!name) throw err(422, "name required");
  return one(
    pool,
    `UPDATE public.product_lines SET name=$1, description=$2, status=$3, updated_by=$4
     WHERE id=$5 RETURNING *`,
    [
      name,
      normalize(body.description) || null,
      body.status === "INACTIVE" ? "INACTIVE" : "ACTIVE",
      auth.userId,
      lineId,
    ],
  );
}

export async function deleteProductLine(pool, lineId, auth) {
  const line = await one(
    pool,
    `SELECT * FROM public.product_lines WHERE id=$1 AND deleted_at IS NULL`,
    [lineId],
  );
  if (!line) throw err(404, "Product line not found");
  assertBrandScope(auth, line.brand_id);
  const used = await one(
    pool,
    `SELECT 1 FROM public.products WHERE product_line_id=$1 AND deleted_at IS NULL LIMIT 1`,
    [lineId],
  );
  if (used) {
    throw err(409, "This product line has active products; move them before deleting");
  }
  await pool.query(
    `UPDATE public.product_lines SET deleted_at=NOW(), deleted_by=$2, updated_by=$2 WHERE id=$1`,
    [lineId, auth.userId],
  );
  return { deleted: true, id: lineId };
}