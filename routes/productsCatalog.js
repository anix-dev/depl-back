import express from "express";
import multer from "multer";
import { getPool } from "../db.js";
import {
  fetchSetupPayload,
  fetchSkuDetail,
  saveSkuFromUiBody,
  softDeleteSku,
  importCatalogFile,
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

function resolveAuth(req) {
  const userId = uid(req.user?.userId ?? req.user?.id);
  if (!userId) throw err(401, "Unauthorized");

  const devRole = String(process.env.DEV_ROLE ?? "").trim();
  const devBrandId = uid(process.env.DEV_BRAND_ID);

  // Brand-scoped API only when both DEV_ROLE and DEV_BRAND_ID are set.
  // BRAND_ADMIN without a brand id would block every create (403).
  if (devRole === "BRAND_ADMIN" && devBrandId) {
    return { userId, role: "BRAND_ADMIN", brandId: devBrandId };
  }

  return { userId, role: "PLATFORM_ADMIN", brandId: null };
}

function brandIdsMatch(a, b) {
  const left = uid(a);
  const right = uid(b);
  return left != null && right != null && left === right;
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

router.get("/setup", async (req, res, next) => {
  try {
    const brandId = isAdmin(req) ? null : req.auth.brandId;
    const payload = await fetchSetupPayload(pool, { brandId });
    res.json(payload);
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
      req.auth.userId,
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
    if (!isAdmin(req) && !brandIdsMatch(detail.brand_id, req.auth.brandId)) {
      throw err(403, "Brand access denied");
    }
    res.json(detail);
  } catch (e) {
    next(e);
  }
});

router.post("/", async (req, res, next) => {
  try {
    if (!isAdmin(req) && !brandIdsMatch(req.body?.brand_id, req.auth.brandId)) {
      throw err(403, "Brand access denied");
    }
    const result = await saveSkuFromUiBody(pool, req.body, null, req.auth.userId);
    res.status(201).json(result);
  } catch (e) {
    next(e);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
  if (!isAdmin(req)) {
      const detail = await fetchSkuDetail(pool, id);
      if (!brandIdsMatch(detail.brand_id, req.auth.brandId)) {
        throw err(403, "Brand access denied");
      }
    }
    const result = await saveSkuFromUiBody(pool, req.body, id, req.auth.userId);
    res.json(result);
  } catch (e) {
    next(e);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    if (!isAdmin(req)) {
      const detail = await fetchSkuDetail(pool, id);
      if (!brandIdsMatch(detail.brand_id, req.auth.brandId)) {
        throw err(403, "Brand access denied");
      }
    }
    const result = await softDeleteSku(pool, id, req.auth.userId);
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