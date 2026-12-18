import express from "express";
import multer from "multer";
import { getPool } from "../db.js";
import { resolveProductCatalogAuth } from "../lib/productCatalogAuth.js";
import { processCatalogImport, approveImportMapping } from "../products-skus/import/orchestrator.js";
import {
  commitProductsImport,
  cancelProductsImport,
} from "../products-skus/productCatalogBulkImport.js";
import { publishImportSelection } from "../products-skus/import/publishImport.js";
import { loadImportRowsPage, hasStagingTables } from "../products-skus/import/stagingStore.js";
import { isPlatformAdmin } from "../lib/productCatalogAuth.js";

const pool = getPool();
const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

const err = (code, message) => Object.assign(new Error(message), { status: code });
const uid = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

router.use(async (req, _res, next) => {
  try {
    req.auth = await resolveProductCatalogAuth(pool, req);
    next();
  } catch (e) {
    next(e);
  }
});

async function assertImportScope(auth, rec) {
  if (!rec) throw err(404, "Import not found");
  if (!isPlatformAdmin(auth) && rec.brand_id != null && Number(rec.brand_id) !== Number(auth.brandId)) {
    throw err(403, "Import not in your brand scope");
  }
}

router.post("/", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) throw err(422, "File missing");
    const selectedBrandId = uid(req.body?.brand_id ?? req.body?.brandId);
    const sheetName = req.body?.sheetName || req.body?.sheet_name || null;
    const result = await processCatalogImport(pool, req.file, req.auth, {
      selectedBrandId,
      sheetName,
    });
    res.status(202).json(result);
  } catch (e) {
    next(e);
  }
});

router.get("/", async (req, res, next) => {
  try {
    const bid = isPlatformAdmin(req.auth) ? null : req.auth.brandId;
    const { rows } = await pool.query(
      `SELECT id, original_filename, status, stage, preview_summary, imported_rows, failed_rows,
              created_at, preview_revision, mapping_review_required
       FROM public.product_catalog_imports
       WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1)
       ORDER BY created_at DESC LIMIT 50`,
      [bid],
    );
    res.json({ items: rows });
  } catch (e) {
    if (e?.code === "42703") {
      const bid = isPlatformAdmin(req.auth) ? null : req.auth.brandId;
      const { rows } = await pool.query(
        `SELECT id, original_filename, status, preview_summary, imported_rows, failed_rows, created_at
         FROM public.product_catalog_imports
         WHERE deleted_at IS NULL AND ($1::bigint IS NULL OR brand_id=$1)
         ORDER BY created_at DESC LIMIT 50`,
        [bid],
      );
      return res.json({ items: rows });
    }
    next(e);
  }
});

router.get("/:jobId", async (req, res, next) => {
  try {
    const jobId = uid(req.params.jobId);
    if (!jobId) throw err(400, "Invalid job id");
    const rec = (await pool.query(`SELECT * FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`, [jobId])).rows[0];
    await assertImportScope(req.auth, rec);
    res.json({
      importId: jobId,
      status: rec.status,
      stage: rec.stage || "PENDING_REVIEW",
      previewRevision: rec.preview_revision || 1,
      summary: rec.preview_summary,
      mappingReviewRequired: rec.mapping_review_required,
      aiCoverage: rec.ai_coverage,
      filename: rec.original_filename,
    });
  } catch (e) {
    next(e);
  }
});

router.get("/:jobId/mapping", async (req, res, next) => {
  try {
    const jobId = uid(req.params.jobId);
    const rec = (await pool.query(`SELECT header_mapping, preview_payload, preview_revision FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`, [jobId])).rows[0];
    await assertImportScope(req.auth, rec);
    res.json({
      headerMapping: rec.header_mapping || rec.preview_payload?.headerMapping || [],
      headers: rec.preview_payload?.headers || [],
      previewRevision: rec.preview_revision || 1,
    });
  } catch (e) {
    next(e);
  }
});

router.put("/:jobId/mapping", async (req, res, next) => {
  try {
    const jobId = uid(req.params.jobId);
    const rec = (await pool.query(`SELECT brand_id FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`, [jobId])).rows[0];
    await assertImportScope(req.auth, rec);
    res.json(await approveImportMapping(pool, jobId, req.body, req.auth));
  } catch (e) {
    next(e);
  }
});

router.get("/:jobId/rows", async (req, res, next) => {
  try {
    const jobId = uid(req.params.jobId);
    const rec = (await pool.query(`SELECT preview_payload, brand_id FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`, [jobId])).rows[0];
    await assertImportScope(req.auth, rec);
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const classification = req.query.classification || null;

    if (await hasStagingTables(pool)) {
      const rows = await loadImportRowsPage(pool, jobId, { limit, offset, classification });
      return res.json({
        rows: rows.map((r) => ({
          rowId: r.source_row_id,
          rowNumber: r.physical_row_number,
          disposition: r.row_classification === "DUPLICATE_FILE" ? "DUPLICATE_IN_FILE" : r.row_classification,
          changes: r.field_changes,
          messages: r.classification_messages,
          reviewState: r.review_state,
          verificationState: r.verification_state,
          raw: r.mapped_row,
        })),
        limit,
        offset,
      });
    }

    const all = rec.preview_payload?.rows || [];
    const filtered = classification
      ? all.filter((r) => (r.dispositionApi || r.disposition) === classification || r.disposition === classification)
      : all;
    res.json({ rows: filtered.slice(offset, offset + limit), limit, offset, total: filtered.length });
  } catch (e) {
    next(e);
  }
});

router.post("/:jobId/publish", async (req, res, next) => {
  try {
    const jobId = uid(req.params.jobId);
    const rec = (await pool.query(`SELECT brand_id FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`, [jobId])).rows[0];
    await assertImportScope(req.auth, rec);
    if (req.body?.idempotencyKey || req.body?.idempotency_key) {
      res.json(await publishImportSelection(pool, jobId, req.body, req.auth));
    } else {
      res.json(await commitProductsImport(pool, jobId, req.body, req.auth));
    }
  } catch (e) {
    next(e);
  }
});

router.post("/:jobId/cancel", async (req, res, next) => {
  try {
    const jobId = uid(req.params.jobId);
    res.json(await cancelProductsImport(pool, jobId, req.auth));
  } catch (e) {
    next(e);
  }
});

export default router;