import "./loadEnv.js";
import express from "express";
import cors from "cors";
import { router as usersRoute } from "./routes/users.js";
import { router as authRoute } from "./routes/auth.js";
import { router as fileImportsRoute } from "./routes/fileImports.js";
import { router as distributorsRoute } from "./routes/distributors.js";
import { router as brandOnboardingRoute } from "./routes/brandOnboarding.js";
import { router as activityRoute } from "./routes/activityLogs.js";
import { router as activityUserRoute } from "./routes/activity_user.js";
import { mountProductsSkus } from "./products-skus/mount.js";
import productsCatalogRouter from "./routes/productsCatalog.js";
import productLinesCatalogRouter from "./routes/productLinesCatalog.js";
import productImportsRouter from "./routes/productImports.js";
import compression from 'compression';
import fs from "node:fs";
import path from "node:path";
import { getPool } from "./db.js";
import { authMiddleware } from "./middleware/authMiddleware.js";
const pool = getPool();
const app = express();
app.use(compression());
app.set("trust proxy", 1);
app.use(express.json({ limit: "6mb" }));
app.use(
  express.text({
    type: ["application/xml", "text/xml", "application/xhtml+xml"],
    limit: "6mb",
  }),
);
app.use(express.urlencoded({ extended: true, limit: "6mb" }));
app.use(
  cors({
    origin: true,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Accept"],
  }),
);
app.use((req, res, next) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
});
app.use("/api/auth", authRoute);
app.use("/api/users", authMiddleware, usersRoute);
app.use("/api/file-imports", fileImportsRoute);
app.use("/api/distributors", distributorsRoute);
app.use("/api/brand-onboarding", authMiddleware, brandOnboardingRoute);
app.use("/api/activity", authMiddleware, activityRoute);
app.use("/api/activity-user", authMiddleware, activityUserRoute);
mountProductsSkus(app, authMiddleware);
app.use("/api/products", authMiddleware, productsCatalogRouter);
app.use("/api/product-imports", authMiddleware, productImportsRouter);
app.use("/api/product-lines", authMiddleware, productLinesCatalogRouter);
const publicDir = path.join(process.cwd(), "public");
app.use(express.static(publicDir));
app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api")) return next();
  const indexHtml = path.join(publicDir, "index.html");
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  return next();
});
app.use((err, req, res, next) => {
  const message = err?.message ?? "Server error";
  if (!res.headersSent) {
    res.status(500).json({ success: false, error: message, data: null });
  } else {
    next(err);
  }
});
app.listen(process.env.PORT, () => {
  console.log(`App running on port ${process.env.PORT}.`);
});




