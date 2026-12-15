import express from "express";
import { getPool } from "../db.js";
import { resolveProductCatalogAuth } from "../lib/productCatalogAuth.js";
import {
  createProductLine,
  updateProductLine,
  deleteProductLine,
} from "../products-skus/depletionsCatalogBridge.js";

const pool = getPool();
const router = express.Router();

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

router.post("/", async (req, res, next) => {
  try {
    const row = await createProductLine(pool, req.body, req.auth);
    res.status(201).json(row);
  } catch (e) {
    next(e);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    const row = await updateProductLine(pool, id, req.body, req.auth);
    res.json(row);
  } catch (e) {
    next(e);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const id = uid(req.params.id);
    if (!id) throw err(400, "Invalid id");
    const row = await deleteProductLine(pool, id, req.auth);
    res.json(row);
  } catch (e) {
    next(e);
  }
});

router.use((error, _req, res, _next) => {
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