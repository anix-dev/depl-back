import { router as productsSkusRouter } from "./router.js";

/**
 * Portable mount: copy `products-skus/` folder and call from host index.js:
 *   import { mountProductsSkus } from "./products-skus/mount.js";
 *   mountProductsSkus(app, authMiddleware);
 */
export function mountProductsSkus(app, authMiddleware) {
  app.use("/api/products-skus", authMiddleware, productsSkusRouter);
}

export default mountProductsSkus;