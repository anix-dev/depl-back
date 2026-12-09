import express from "express";
import { getPool } from "../db.js";
import { readBodyObject } from "../lib/brandOnboarding.js";
import { listBrands } from "./brandMeta.js";
import { listDistributors } from "./distributorMeta.js";
import { parsePositiveInt } from "./validators.js";
import {
  fetchCatalog,
  createProduct,
  updateProduct,
  createSku,
  updateSku,
  createAlias,
  deleteAlias,
  exportCatalogRows,
  importCatalogCsv,
} from "./catalogService.js";

export const router = express.Router();
const pool = getPool();

function sendError(res, err, fallback = "Request failed") {
  const status = err?.statusCode || 500;
  return res.status(status).json({
    success: false,
    error: err?.message || fallback,
  });
}

router.get("/brands", async (_req, res) => {
  try {
    const brands = await listBrands(pool);
    return res.json({ success: true, data: brands });
  } catch (err) {
    console.error("GET /api/products-skus/brands:", err);
    return sendError(res, err, "Failed to load brands");
  }
});

router.get("/distributors", async (_req, res) => {
  try {
    const distributors = await listDistributors(pool);
    return res.json({ success: true, data: distributors });
  } catch (err) {
    console.error("GET /api/products-skus/distributors:", err);
    return sendError(res, err, "Failed to load distributors");
  }
});

router.get("/catalog", async (req, res) => {
  try {
    const distributorId = parsePositiveInt(
      req.query.distributor_id ?? req.query.distributorId,
    );
    const search = req.query.search ?? "";
    const status = req.query.status ?? "All status";
    const data = await fetchCatalog(pool, { distributorId, search, status });
    return res.json({ success: true, data });
  } catch (err) {
    console.error("GET /api/products-skus/catalog:", err);
    return sendError(res, err, "Failed to load catalog");
  }
});

router.post("/products", async (req, res) => {
  try {
    const body = readBodyObject(req);
    const product = await createProduct(pool, body);
    return res.status(201).json({ success: true, data: product });
  } catch (err) {
    console.error("POST /api/products-skus/products:", err);
    return sendError(res, err, "Failed to create product");
  }
});

router.patch("/products/:id", async (req, res) => {
  try {
    const productId = parsePositiveInt(req.params.id);
    if (!productId) {
      return res.status(400).json({ success: false, error: "Invalid product id" });
    }
    const body = readBodyObject(req);
    const product = await updateProduct(pool, productId, body);
    return res.json({ success: true, data: product });
  } catch (err) {
    console.error("PATCH /api/products-skus/products/:id:", err);
    return sendError(res, err, "Failed to update product");
  }
});

router.post("/products/:productId/skus", async (req, res) => {
  try {
    const productId = parsePositiveInt(req.params.productId);
    if (!productId) {
      return res.status(400).json({ success: false, error: "Invalid product id" });
    }
    const body = readBodyObject(req);
    const data = await createSku(pool, productId, body);
    return res.status(201).json({ success: true, data });
  } catch (err) {
    console.error("POST /api/products-skus/products/:productId/skus:", err);
    return sendError(res, err, "Failed to create SKU");
  }
});

router.patch("/skus/:id", async (req, res) => {
  try {
    const skuId = parsePositiveInt(req.params.id);
    if (!skuId) {
      return res.status(400).json({ success: false, error: "Invalid SKU id" });
    }
    const body = readBodyObject(req);
    const data = await updateSku(pool, skuId, body);
    return res.json({ success: true, data });
  } catch (err) {
    console.error("PATCH /api/products-skus/skus/:id:", err);
    return sendError(res, err, "Failed to update SKU");
  }
});

router.post("/skus/:skuId/aliases", async (req, res) => {
  try {
    const skuId = parsePositiveInt(req.params.skuId);
    if (!skuId) {
      return res.status(400).json({ success: false, error: "Invalid SKU id" });
    }
    const body = readBodyObject(req);
    const alias = await createAlias(pool, skuId, body);
    return res.status(201).json({ success: true, data: alias });
  } catch (err) {
    console.error("POST /api/products-skus/skus/:skuId/aliases:", err);
    return sendError(res, err, "Failed to add mapping");
  }
});

router.delete("/aliases/:id", async (req, res) => {
  try {
    const aliasId = parsePositiveInt(req.params.id);
    if (!aliasId) {
      return res.status(400).json({ success: false, error: "Invalid alias id" });
    }
    const data = await deleteAlias(pool, aliasId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error("DELETE /api/products-skus/aliases/:id:", err);
    return sendError(res, err, "Failed to remove mapping");
  }
});

router.get("/export", async (req, res) => {
  try {
    const distributorId = parsePositiveInt(
      req.query.distributor_id ?? req.query.distributorId,
    );
    const rows = await exportCatalogRows(pool, distributorId);
    return res.json({ success: true, data: { rows } });
  } catch (err) {
    console.error("GET /api/products-skus/export:", err);
    return sendError(res, err, "Failed to export catalog");
  }
});

router.post("/import", async (req, res) => {
  try {
    const body = readBodyObject(req);
    const brandId = parsePositiveInt(body.brandId ?? body.brand_id);
    const csvText = body.csv ?? body.csvText ?? body.text;
    if (!brandId) {
      return res.status(400).json({ success: false, error: "brandId is required" });
    }
    if (!csvText || !String(csvText).trim()) {
      return res.status(400).json({ success: false, error: "CSV content is required" });
    }
    const userId = req.user?.userId ?? req.user?.id ?? null;
    const data = await importCatalogCsv(pool, brandId, csvText, userId);
    return res.json({ success: true, data });
  } catch (err) {
    console.error("POST /api/products-skus/import:", err);
    return sendError(res, err, "Failed to import catalog");
  }
});

export default router;