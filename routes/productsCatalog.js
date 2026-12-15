import express from "express";
import multer from "multer";
import AWS from "aws-sdk";
import { parse as parseCSV } from "csv-parse/sync";
import { createHash, randomUUID } from "node:crypto";
import { getPool } from "../db.js";

const pool = getPool();
const router = express.Router();

const s3Region =
  process.env.AWS_REGION ||
  process.env.REQUEST_UPLOAD_S3_REGION ||
  "eu-north-1";

function s3Client() {
  return new AWS.S3({
    region: s3Region,
    signatureVersion: "v4",
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;
const arr = (v) => (Array.isArray(v) ? v : []);
const normalize = (s) => String(s ?? "").trim();

function resolveAuth(req) {
  const userId = uid(req.user?.userId ?? req.user?.id);
  if (!userId) {
    throw err(401, "Unauthorized");
  }
  const role =
    process.env.DEV_ROLE === "BRAND_ADMIN" ? "BRAND_ADMIN" : "PLATFORM_ADMIN";
  const brandId = uid(process.env.DEV_BRAND_ID);
  return { userId, role, brandId };
}

router.use((req, _res, next) => {
  try {
    req.auth = resolveAuth(req);
    next();
  } catch (e) {
    next(e);
  }
});

const isAdmin = (req) => req.auth.role === "PLATFORM_ADMIN";
const scope = (req, brandId) => {
  if (!isAdmin(req) && Number(brandId) !== req.auth.brandId) {
    throw err(403, "Brand access denied");
  }
};

async function tx(fn) {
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

async function one(c, sql, params = []) {
  const r = await c.query(sql, params);
  return r.rows[0];
}

async function lookupBrand(c, brandId) {
  const v = await one(
    c,
    "SELECT id FROM public.brands WHERE id=$1 AND deleted_at IS NULL AND is_active=true",
    [brandId],
  );
  if (!v) throw err(422, "Brand not found or inactive");
}

async function saveProduct(c, body, req, productId = null) {
  const b = body || {};
  const brandId = uid(b.brand_id);
  const code = normalize(b.sku_code);
  const name = normalize(b.name);
  if (!brandId || !code || !name) {
    throw err(422, "Brand, SKU code and product name are required");
  }
  scope(req, brandId);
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
    req.auth.userId,
  ];
  let id;
  if (productId) {
    const prev = await one(
      c,
      "SELECT id,brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
      [productId],
    );
    if (!prev) throw err(404, "Product not found");
    scope(req, prev.brand_id);
    if (Number(prev.brand_id) !== brandId) {
      throw err(
        422,
        "Changing a product brand is not supported: create a separate SKU",
      );
    }
    const r = await one(
      c,
      `UPDATE public.products SET brand_id=$1,product_line_id=$2,sku_code=$3,name=$4,description=$5,size_value=$6,size_unit=$7,units_per_case=$8,upc_code=$9,scc_code=$10,abv=$11,inventory_label=$12,status=$13,updated_by=$14 WHERE id=$15 RETURNING id`,
      [...values, productId],
    );
    id = Number(r.id);
  } else {
    const r = await one(
      c,
      `INSERT INTO public.products(brand_id,product_line_id,sku_code,name,description,size_value,size_unit,units_per_case,upc_code,scc_code,abv,inventory_label,status,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) RETURNING id`,
      values,
    );
    id = Number(r.id);
  }

  for (const rel of arr(b.relations)) {
    const did = uid(rel.distributor_id);
    if (!did) throw err(422, "Distributor required for relationship");
    let row = await one(
      c,
      `SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL ORDER BY id LIMIT 1`,
      [brandId, did],
    );
    if (!row) {
      row = await one(
        c,
        `INSERT INTO public.brand_distributors (brand_id,distributor_id,status,created_by,updated_by) VALUES($1,$2,'ACTIVE',$3,$3) RETURNING id`,
        [brandId, did, req.auth.userId],
      );
    }
    for (const stateId of arr(rel.state_ids || rel.states)) {
      const sid = uid(stateId);
      if (!sid) continue;
      const sd = await one(
        c,
        `SELECT id FROM public.state_distributors WHERE distributor_id=$1 AND state_id=$2 AND deleted_at IS NULL`,
        [did, sid],
      );
      if (!sd) {
        throw err(
          422,
          `Distributor ${did} is not registered in state ${sid}. Add that state in Distributor Master first.`,
        );
      }
      await c.query(
        `INSERT INTO public.brand_distributor_states (brand_distributor_id,state_distributor_id,created_by,updated_by) SELECT $1,$2,$3,$3 WHERE NOT EXISTS (SELECT 1 FROM public.brand_distributor_states WHERE brand_distributor_id=$1 AND state_distributor_id=$2 AND deleted_at IS NULL)`,
        [row.id, sd.id, req.auth.userId],
      );
    }
  }

  if (Array.isArray(b.aliases)) {
    const existing = (
      await c.query(
        "SELECT * FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL FOR UPDATE",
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
      if (stat === "APPROVED" && !isAdmin(req)) {
        throw err(403, "Only Platform Admin can approve mappings");
      }
      const relation = await one(
        c,
        "SELECT id FROM public.brand_distributors WHERE brand_id=$1 AND distributor_id=$2 AND deleted_at IS NULL",
        [brandId, dist],
      );
      if (!relation) {
        throw err(422, "Add brand-distributor relationship before alias");
      }
      const current = existing.find((m) => Number(m.id) === Number(a.id));
      if (current) {
        await c.query(
          `UPDATE public.distributor_product_mappings SET distributor_id=$1,state_id=$2,distributor_sku=$3,distributor_product_name=$4,mapping_status=$5,approved_by=CASE WHEN $5='APPROVED' THEN COALESCE(approved_by,$6) ELSE NULL END,approved_at=CASE WHEN $5='APPROVED' THEN COALESCE(approved_at,NOW()) ELSE NULL END,updated_by=$6 WHERE id=$7`,
          [
            dist,
            state,
            sku || null,
            sourceName || null,
            stat,
            req.auth.userId,
            current.id,
          ],
        );
        seen.push(Number(current.id));
      } else {
        const row = await one(
          c,
          `INSERT INTO public.distributor_product_mappings(distributor_id,state_id,product_id,distributor_sku,distributor_product_name,mapping_status,approved_by,approved_at,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $6='APPROVED' THEN $7 ELSE NULL END,CASE WHEN $6='APPROVED' THEN NOW() ELSE NULL END,$7,$7) RETURNING id`,
          [
            dist,
            state,
            id,
            sku || null,
            sourceName || null,
            stat,
            req.auth.userId,
          ],
        );
        seen.push(Number(row.id));
      }
    }
    if (existing.length) {
      await c.query(
        `UPDATE public.distributor_product_mappings SET deleted_at=NOW(),deleted_by=$2,updated_by=$2 WHERE product_id=$1 AND deleted_at IS NULL AND NOT(id=ANY($3::bigint[]))`,
        [id, req.auth.userId, seen],
      );
    }
  }
  return { id };
}

router.get("/setup", async (req, res, next) => {
  try {
    const bid = isAdmin(req) ? null : req.auth.brandId;
    const [brands, distributors, states, lines, products, relationships, mappings] =
      await Promise.all([
        pool.query(
          `SELECT id,brand_name,brand_code FROM public.brands WHERE deleted_at IS NULL AND is_active=TRUE AND ($1::bigint IS NULL OR id=$1) ORDER BY brand_name`,
          [bid],
        ),
        pool.query(
          `SELECT id,distributor_name,distributor_code FROM public.distributors WHERE deleted_at IS NULL AND is_active=TRUE ORDER BY distributor_name`,
        ),
        pool.query(
          `SELECT id,state_code,state_name FROM public.states WHERE deleted_at IS NULL AND is_active=TRUE ORDER BY state_code`,
        ),
        pool.query(
          `SELECT id,brand_id,name,status FROM public.product_lines WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1) ORDER BY name`,
          [bid],
        ),
        pool.query(
          `SELECT id,brand_id,product_line_id,sku_code,name,description,size_value,size_unit,units_per_case,upc_code,scc_code,abv,inventory_label,status FROM public.products WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1) ORDER BY created_at DESC`,
          [bid],
        ),
        pool.query(
          `SELECT bd.id,bd.brand_id,bd.distributor_id,bd.status,COALESCE(array_agg(DISTINCT sd.state_id) FILTER (WHERE sd.state_id IS NOT NULL),ARRAY[]::bigint[]) AS states FROM public.brand_distributors bd LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id WHERE bd.deleted_at IS NULL AND ($1::bigint IS NULL OR bd.brand_id=$1) GROUP BY bd.id`,
          [bid],
        ),
        pool.query(
          `SELECT m.id,m.distributor_id,m.state_id,m.product_id,m.distributor_sku,m.distributor_product_name,m.mapping_status FROM public.distributor_product_mappings m LEFT JOIN public.products p ON p.id=m.product_id WHERE m.deleted_at IS NULL AND ($1::bigint IS NULL OR p.brand_id=$1) ORDER BY m.id DESC`,
          [bid],
        ),
      ]);
    res.json({
      brands: brands.rows,
      distributors: distributors.rows,
      states: states.rows,
      productLines: lines.rows,
      products: products.rows,
      relationships: relationships.rows,
      mappings: mappings.rows,
    });
  } catch (e) {
    next(e);
  }
});

router.post("/import", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) throw err(422, "CSV file missing");
    if (!/\.csv$/i.test(req.file.originalname)) {
      throw err(422, "Only CSV is supported for product catalog import");
    }
    let rows;
    try {
      rows = parseCSV(req.file.buffer, {
        columns: true,
        skip_empty_lines: true,
        bom: true,
        relax_column_count: false,
      });
    } catch (e) {
      throw err(422, `Invalid CSV: ${e.message}`);
    }
    if (rows.length > 5000) throw err(422, "Maximum 5000 data rows per import");
    const bucket =
      process.env.S3_BUCKET || process.env.REQUEST_UPLOAD_S3_BUCKET;
    if (!bucket) throw err(503, "S3_BUCKET not configured");
    const key = `product-catalog/year=${new Date().getUTCFullYear()}/month=${String(new Date().getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.csv`;
    await s3Client()
      .putObject({
        Bucket: bucket,
        Key: key,
        Body: req.file.buffer,
        ContentType: "text/csv",
        ServerSideEncryption: "AES256",
        Metadata: { "upload-source": "product-catalog" },
      })
      .promise();
    const sha = createHash("sha256").update(req.file.buffer).digest("hex");
    const importRec = await one(
      pool,
      `INSERT INTO public.product_catalog_imports(original_filename,s3_bucket,s3_object_key,sha256,status,created_by,updated_by) VALUES($1,$2,$3,$4,'PROCESSING',$5,$5) RETURNING id`,
      [
        req.file.originalname,
        bucket,
        key,
        sha,
        req.auth.userId,
      ],
    );
    let imported = 0;
    let failed = 0;
    const failures = [];
    for (let i = 0; i < rows.length; i++) {
      try {
        await tx(async (c) => {
          const row = rows[i];
          const b = await one(
            c,
            `SELECT id FROM public.brands WHERE lower(brand_code)=lower($1) AND is_active=TRUE AND deleted_at IS NULL`,
            [normalize(row.brand_code)],
          );
          if (!b) throw err(422, "Unknown brand_code");
          scope(req, b.id);
          const distCode = normalize(row.distributor_code);
          const stateCode = normalize(row.state_code);
          const rel = [];
          const aliases = [];
          if (distCode) {
            const d = await one(
              c,
              `SELECT id FROM public.distributors WHERE lower(distributor_code)=lower($1) AND deleted_at IS NULL`,
              [distCode],
            );
            if (!d) throw err(422, "Unknown distributor_code");
            let sid = null;
            if (stateCode) {
              const s = await one(
                c,
                "SELECT id FROM public.states WHERE state_code=$1 AND deleted_at IS NULL",
                [stateCode.toUpperCase()],
              );
              if (!s) throw err(422, "Unknown state_code");
              sid = s.id;
            }
            rel.push({ distributor_id: d.id, state_ids: sid ? [sid] : [] });
            if (normalize(row.source_sku)) {
              aliases.push({
                distributor_id: d.id,
                state_id: sid,
                distributor_sku: row.source_sku,
                distributor_product_name: row.source_product_name,
                mapping_status: "PENDING",
              });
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
                [b.id, lineName, req.auth.userId],
              );
            }
            lineId = line.id;
          }
          await saveProduct(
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
            req,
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
    await pool.query(
      `UPDATE public.product_catalog_imports SET imported_rows=$2,failed_rows=$3,status=$4,error_details=$5::jsonb,updated_by=$6,updated_at=now() WHERE id=$1`,
      [
        importRec.id,
        imported,
        failed,
        failed
          ? imported
            ? "PARTIAL_SUCCESS"
            : "FAILED"
          : "COMPLETED",
        JSON.stringify(failures),
        req.auth.userId,
      ],
    );
    res.json({ importId: importRec.id, imported, failed, failures, s3Key: key });
  } catch (e) {
    next(e);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    const p = await one(
      pool,
      "SELECT * FROM public.products WHERE id=$1 AND deleted_at IS NULL",
      [id],
    );
    if (!p) throw err(404, "Not found");
    scope(req, p.brand_id);
    const [aliases, rel] = await Promise.all([
      pool.query(
        `SELECT id,distributor_id,state_id,distributor_sku,distributor_product_name,mapping_status FROM public.distributor_product_mappings WHERE product_id=$1 AND deleted_at IS NULL ORDER BY id`,
        [id],
      ),
      pool.query(
        `SELECT bd.id,bd.distributor_id,bd.status,COALESCE(array_agg(DISTINCT sd.state_id) FILTER(WHERE sd.state_id IS NOT NULL),ARRAY[]::bigint[]) AS state_ids FROM public.brand_distributors bd LEFT JOIN public.brand_distributor_states bds ON bds.brand_distributor_id=bd.id AND bds.deleted_at IS NULL LEFT JOIN public.state_distributors sd ON sd.id=bds.state_distributor_id WHERE bd.brand_id=$1 AND bd.deleted_at IS NULL GROUP BY bd.id ORDER BY bd.id`,
        [p.brand_id],
      ),
    ]);
    res.json({ ...p, aliases: aliases.rows, relations: rel.rows });
  } catch (e) {
    next(e);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const result = await tx((c) => saveProduct(c, req.body, req));
    res.status(201).json(result);
  } catch (e) {
    next(e);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const result = await tx((c) =>
      saveProduct(c, req.body, req, uid(req.params.id)),
    );
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    const result = await tx(async (c) => {
      const p = await one(
        c,
        "SELECT id,brand_id FROM public.products WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
        [id],
      );
      if (!p) throw err(404, "Product not found");
      scope(req, p.brand_id);
      await c.query(
        `UPDATE public.products SET status='INACTIVE',deleted_at=now(),deleted_by=$2,updated_by=$2 WHERE id=$1`,
        [id, req.auth.userId],
      );
      await c.query(
        `UPDATE public.distributor_product_mappings SET is_active=FALSE,deleted_at=now(),deleted_by=$2,updated_by=$2 WHERE product_id=$1 AND deleted_at IS NULL`,
        [id, req.auth.userId],
      );
      return { id, deleted: true };
    });
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.use((error, req, res, next) => {
  console.error(error);
  const status =
    error.status ||
    (/unique|duplicate key/i.test(error.message)
      ? 409
      : /foreign key|check constraint/i.test(error.message)
        ? 422
        : 500);
  res.status(status).json({
    error: status === 500 ? "Unexpected server error" : error.message,
  });
});

export default router;