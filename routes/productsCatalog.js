import express from "express";
import multer from "multer";
import { getPool } from "../db.js";
import { resolveProductCatalogAuth } from "../lib/productCatalogAuth.js";
import {
  getSetup,
  getProductDetail,
  createProduct,
  updateProduct,
  deleteProduct,
  importProductsCsv,
  getTemplateCsv,
  exportProductsCsv,
  fetchProductsForExport,
  getImportHistory,
} from "../products-skus/referenceCatalogApi.js";
import {
  previewProductsImport,
  commitProductsImport,
  cancelProductsImport,
  buildTemplateXlsx,
  rowsToXlsxBuffer,
} from "../products-skus/productCatalogBulkImport.js";

const pool = getPool();
const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;

router.use(async (req, _res, next) => {
  try {
    req.auth = await resolveProductCatalogAuth(pool, req);
    next();
  } catch (e) {
    next(e);
  }
});

router.get("/setup", async (req, res, next) => {
  try {
    res.json(await getSetup(pool, req.auth));
  } catch (e) {
    next(e);
  }
});

router.get("/template", async (req, res, next) => {
  try {
    if (String(req.query.format || "").toLowerCase() === "xlsx") {
      res.set(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.attachment("depletions_product_import_template.xlsx");
      res.send(await buildTemplateXlsx(pool));
      return;
    }
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.attachment("depletions_product_import_template.csv");
    res.send(await getTemplateCsv(pool));
  } catch (e) {
    next(e);
  }
});

router.get("/export", async (req, res, next) => {
  try {
    if (String(req.query.format || "").toLowerCase() === "xlsx") {
      const rows = await fetchProductsForExport(pool, req.query, req.auth);
      res.set(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.attachment("depletions_products_export.xlsx");
      res.send(await rowsToXlsxBuffer(pool, rows));
      return;
    }
    const csv = await exportProductsCsv(pool, req.query, req.auth);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.attachment("depletions_products_export.csv");
    res.send(csv);
  } catch (e) {
    next(e);
  }
});

router.get("/import-history", async (req, res, next) => {
  try {
    res.json(await getImportHistory(pool, req.auth));
  } catch (e) {
    next(e);
  }
});

router.post("/import/preview", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) throw err(422, "File missing");
    if (!/\.(csv|xlsx|xls)$/i.test(req.file.originalname)) {
      throw err(422, "Upload Excel (.xlsx) or CSV using the product template columns");
    }
    res.json(await previewProductsImport(pool, req.file, req.auth));
  } catch (e) {
    next(e);
  }
});

router.post("/import/:importId/commit", async (req, res, next) => {
  try {
    const importId = uid(req.params.importId);
    if (!importId) throw err(400, "Invalid import id");
    res.json(await commitProductsImport(pool, importId, req.body, req.auth));
  } catch (e) {
    next(e);
  }
});

router.post("/import/:importId/cancel", async (req, res, next) => {
  try {
    const importId = uid(req.params.importId);
    if (!importId) throw err(400, "Invalid import id");
    res.json(await cancelProductsImport(pool, importId, req.auth));
  } catch (e) {
    next(e);
  }
});

/** @deprecated Use POST /import/preview then /import/:id/commit */
router.post("/import", upload.single("file"), async (req, res, next) => {
  try {
    if (!req.file) throw err(422, "File missing");
    if (/\.(xlsx|xls)$/i.test(req.file.originalname)) {
      const preview = await previewProductsImport(pool, req.file, req.auth);
      const result = await commitProductsImport(
        pool,
        preview.importId,
        { includeNew: true, includeUpdates: true },
        req.auth,
      );
      res.json({ ...result, preview: preview.summary });
      return;
    }
    if (!/\.csv$/i.test(req.file.originalname)) {
      throw err(422, "Upload Excel (.xlsx) or CSV");
    }
    const result = await importProductsCsv(pool, req.file, req.auth);
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    res.json(await getProductDetail(pool, id, req.auth));
  } catch (e) {
    next(e);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const result = await createProduct(pool, req.body, req.auth);
    res.status(201).json(result);
  } catch (e) {
    next(e);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    const result = await updateProduct(pool, id, req.body, req.auth);
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    res.json(await deleteProduct(pool, id, req.auth));
  } catch (e) {
    next(e);
  }
});

router.use((error, req, res, next) => {
  console.error(error);
  const status =
    error.status ||
    error.statusCode ||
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