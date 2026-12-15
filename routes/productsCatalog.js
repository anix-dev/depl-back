import express from "express";
import multer from "multer";
import { getPool } from "../db.js";
import {
  resolveProductCatalogAuth,
  isPlatformAdmin,
  assertBrandScope,
  catalogAccessPayload,
} from "../lib/productCatalogAuth.js";
import {
  fetchSetupPayload,
  fetchSkuDetail,
  saveSkuFromUiBody,
  softDeleteSku,
  importCatalogFile,
  exportCatalogCsv,
  buildImportTemplateCsv,
  listImportHistory,
} from "../products-skus/depletionsCatalogBridge.js";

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
    const brandId = isPlatformAdmin(req.auth) ? null : req.auth.brandId;
    const payload = await fetchSetupPayload(pool, { brandId });
    res.json({
      access: catalogAccessPayload(req.auth),
      ...payload,
    });
  } catch (e) {
    next(e);
  }
});

router.get("/template", (_req, res) => {
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.attachment("depletions_product_import_template.csv");
  res.send(buildImportTemplateCsv());
});

router.get("/export", async (req, res, next) => {
  try {
    const csv = await exportCatalogCsv(pool, req.auth, req.query);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.attachment("depletions_products_export.csv");
    res.send(csv);
  } catch (e) {
    next(e);
  }
});

router.get("/import-history", async (req, res, next) => {
  try {
    const result = await listImportHistory(pool, req.auth);
    res.json(result);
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
    const result = await importCatalogFile(
      pool,
      req.file.buffer,
      req.file.originalname,
      req.auth,
    );
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    const detail = await fetchSkuDetail(pool, id);
    assertBrandScope(req.auth, detail.brand_id);
    res.json(detail);
  } catch (e) {
    next(e);
  }
});

router.post("/", async (req, res, next) => {
  try {
    assertBrandScope(req.auth, req.body?.brand_id);
    const result = await saveSkuFromUiBody(
      pool,
      req.body,
      null,
      req.auth.userId,
      req.auth,
    );
    res.status(201).json(result);
  } catch (e) {
    next(e);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    const detail = await fetchSkuDetail(pool, id);
    assertBrandScope(req.auth, detail.brand_id);
    assertBrandScope(req.auth, req.body?.brand_id);
    const result = await saveSkuFromUiBody(
      pool,
      req.body,
      id,
      req.auth.userId,
      req.auth,
    );
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    const result = await softDeleteSku(pool, id, req.auth.userId, req.auth);
    res.json(result);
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