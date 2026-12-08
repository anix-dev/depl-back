import express from "express";
import { randomUUID } from "crypto";
import multer from "multer";
import { getPool } from "../db.js";
import {
  buildDepletionObjectKey,
  contentTypeForFileName,
  fileExtensionFromName,
  putDepletionFileToS3,
  validateDepletionUploadFile,
  sanitizeFileName,
} from "../lib/depletionUploadS3.js";
import jwt from "jsonwebtoken";
import { authMiddleware } from "../middleware/authMiddleware.js";

export const router = express.Router();
const pool = getPool();

const MAX_UPLOAD_BYTES = Math.min(
  50 * 1024 * 1024,
  Math.max(
    1024 * 1024,
    parseInt(process.env.DEPLETION_UPLOAD_MAX_BYTES || String(25 * 1024 * 1024), 10) ||
      25 * 1024 * 1024,
  ),
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

function parsePositiveInt(value) {
  if (value == null || value === "") return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseBrandIds(raw) {
  if (raw == null || raw === "") return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => parsePositiveInt(v)).filter(Boolean);
  }
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => parsePositiveInt(v)).filter(Boolean);
    }
  } catch {
  }
  return text
    .split(/[,;\s]+/)
    .map((part) => parsePositiveInt(part))
    .filter(Boolean);
}

function authUserId(req) {
  const decoded = req.user || {};
  return parsePositiveInt(decoded.userId) || parsePositiveInt(decoded.id);
}

const ALLOWED_REPORT_TYPES = new Set([
  "DEPLETION",
  "DISTRIBUTOR_INVENTORY",
  "IMPORTER_INVENTORY",
  "UNKNOWN",
]);

function normalizeReportType(raw) {
  const text = String(raw ?? "DEPLETION")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_");
  if (text === "INVENTORY") return "DISTRIBUTOR_INVENTORY";
  if (ALLOWED_REPORT_TYPES.has(text)) return text;
  return null;
}

const FILE_IMPORTS_SKIP_AUTH =
  String(process.env.FILE_IMPORTS_SKIP_AUTH || "").trim().toLowerCase() === "true";
const FILE_IMPORTS_TEST_MODE =
  String(process.env.FILE_IMPORTS_TEST_MODE || "").trim().toLowerCase() === "true";
const FILE_IMPORTS_TEST_USER_ID =
  parsePositiveInt(process.env.FILE_IMPORTS_TEST_USER_ID) || 1;

async function loadUserRow(userId) {
  const res = await pool.query(
    `
    SELECT id, email, display_name
    FROM users
    WHERE id = $1::int AND deleted_at IS NULL
    LIMIT 1
    `,
    [userId],
  );
  return res.rows[0] || null;
}

async function loadUserByEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return null;
  const res = await pool.query(
    `
    SELECT id, email, display_name
    FROM users
    WHERE LOWER(email) = $1 AND deleted_at IS NULL
    LIMIT 1
    `,
    [normalized],
  );
  return res.rows[0] || null;
}

function attachUserFromBearer(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token || !process.env.JWT_SECRET) {
    return next();
  }
  return jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
    if (!err && decoded && decoded.typ !== "refresh") {
      const userId = parsePositiveInt(decoded.userId) || parsePositiveInt(decoded.id);
      req.user = { ...decoded, userId, id: userId };
    }
    next();
  });
}

async function resolveFallbackUploadUser() {
  const configuredId = FILE_IMPORTS_TEST_USER_ID;
  const byId = await loadUserRow(configuredId);
  if (byId) return byId;

  const fallbackEmail = String(process.env.FILE_IMPORTS_FALLBACK_USER_EMAIL || "").trim();
  if (fallbackEmail) {
    const byEmail = await loadUserByEmail(fallbackEmail);
    if (byEmail) return byEmail;
  }

  const res = await pool.query(
    `
    SELECT id, email, display_name
    FROM users
    WHERE deleted_at IS NULL
    ORDER BY id ASC
    LIMIT 1
    `,
  );
  return res.rows[0] || null;
}

async function resolveFileImportUser(req, { allowFallback }) {
  const tokenUserId = authUserId(req);
  if (tokenUserId) {
    const user = await loadUserRow(tokenUserId);
    if (user) {
      return { userId: user.id, user };
    }
    return {
      error:
        "Signed-in user was not found in the database. Sign in again or contact an administrator.",
      status: 401,
    };
  }

  if (!allowFallback) {
    return {
      error: "Authentication required. Sign in and try again.",
      status: 401,
    };
  }

  const user = await resolveFallbackUploadUser();
  if (user) {
    return { userId: user.id, user };
  }

  return {
    error:
      "No valid user for file import. Log in with a real account, or set FILE_IMPORTS_TEST_USER_ID / FILE_IMPORTS_FALLBACK_USER_EMAIL to an existing users.id or email.",
    status: 503,
  };
}

function fileImportAuth(req, res, next) {
  if (FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE) {
    return attachUserFromBearer(req, res, next);
  }
  return authMiddleware(req, res, next);
}

router.post("/", fileImportAuth, upload.single("file"), async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }
  const { userId, user } = actor;

  const distributorId = parsePositiveInt(req.body?.distributor_id ?? req.body?.distributorId);
  const stateCode = String(req.body?.state_code ?? req.body?.stateCode ?? "")
    .trim()
    .toUpperCase();
  const reportType = normalizeReportType(
    req.body?.report_type ?? req.body?.reportType ?? "DEPLETION",
  );
  if (!reportType) {
    return res.status(400).json({
      success: false,
      error:
        "report_type must be one of: DEPLETION, DISTRIBUTOR_INVENTORY, IMPORTER_INVENTORY, UNKNOWN",
    });
  }
  const priority = parsePositiveInt(req.body?.priority) || 3;
  const brandIds = parseBrandIds(req.body?.brand_ids ?? req.body?.brandIds);

  if (!distributorId) {
    return res.status(400).json({ success: false, error: "distributor_id is required" });
  }
  if (!stateCode || stateCode.length < 2) {
    return res.status(400).json({ success: false, error: "state_code is required" });
  }
  if (!req.file?.buffer?.length) {
    return res.status(400).json({ success: false, error: "file is required" });
  }

  const originalName = sanitizeFileName(req.file.originalname || "upload.bin");
  const mimeType =
    (req.file.mimetype && String(req.file.mimetype).trim()) ||
    contentTypeForFileName(originalName);

  const typeCheck = validateDepletionUploadFile(originalName, mimeType);
  if (!typeCheck.ok) {
    return res.status(400).json({ success: false, error: typeCheck.error });
  }

  let distributorCode = null;
  if (!FILE_IMPORTS_TEST_MODE) {
    const distCheck = await pool.query(
      `SELECT id, distributor_code FROM distributors WHERE id = $1::int AND deleted_at IS NULL LIMIT 1`,
      [distributorId],
    );
    if (!distCheck.rows.length) {
      return res.status(404).json({ success: false, error: "Distributor not found" });
    }
    distributorCode = distCheck.rows[0].distributor_code ?? null;
  }

  if (FILE_IMPORTS_TEST_MODE) {
    return res.status(201).json({
      success: true,
      test_mode: true,
      data: {
        file_import_id: null,
        queue_id: null,
        status: "QUEUED",
        queue_status: "PENDING",
        distributor_id: distributorId,
        state_code: stateCode,
        file_name: originalName,
        report_type: reportType,
        s3_bucket: null,
        s3_object_key: null,
        s3_region: null,
        file_url: null,
        uploaded_by: {
          user_id: userId,
          email: user.email ?? null,
          name: String(user.display_name || "").trim() || null,
        },
        message:
          "FILE_IMPORTS_TEST_MODE: validated upload only (no S3 or database writes).",
      },
    });
  }

  const fileExt = fileExtensionFromName(originalName);
  const client = await pool.connect();
  let s3Key = "";
  let s3Result;
  try {
    await client.query("BEGIN");

    const importRes = await client.query(
      `
      INSERT INTO file_imports
        (distributor_id, state_code, file_name, report_type,
         upload_source, uploaded_by, status, created_by)
      VALUES
        ($1::int, $2, $3, $4, 'APP', $5::int, 'QUEUED', $5::int)
      RETURNING id, status, created_at
      `,
      [distributorId, stateCode, originalName, reportType, userId],
    );
    const fileImportId = importRes.rows[0].id;
    const uploadUuid = randomUUID();
    const uploadedAt = importRes.rows[0].created_at
      ? new Date(importRes.rows[0].created_at)
      : new Date();

    s3Key = buildDepletionObjectKey({
      fileImportId,
      distributorCode,
      stateCode,
      fileName: originalName,
      uploadedAt,
      uploadUuid,
    });

    try {
      s3Result = await putDepletionFileToS3({
        buffer: req.file.buffer,
        key: s3Key,
        contentType: mimeType,
      });
    } catch (err) {
      console.error("file-imports S3 upload:", err);
      await client.query("ROLLBACK");
      return res.status(500).json({
        success: false,
        error: err?.message || "Failed to upload file to S3",
      });
    }

    await client.query(
      `
      INSERT INTO file_import_details
        (file_import_id, file_extension, mime_type, file_size_bytes,
         s3_bucket, s3_object_key, created_by)
      VALUES
        ($1::bigint, $2, $3, $4::bigint, $5, $6, $7::int)
      `,
      [
        fileImportId,
        fileExt,
        mimeType,
        req.file.size,
        s3Result.bucket,
        s3Key,
        userId,
      ],
    );

    if (brandIds.length) {
      const values = [];
      const params = [fileImportId, userId];
      let i = 3;
      for (const brandId of brandIds) {
        values.push(`($1::bigint, $${i}::bigint, 'USER', $2::int)`);
        params.push(brandId);
        i += 1;
      }
      await client.query(
        `
        INSERT INTO file_import_brands
          (file_import_id, brand_id, mapping_source, created_by)
        VALUES ${values.join(", ")}
        `,
        params,
      );
    }

    const queueRes = await client.query(
      `
      INSERT INTO file_import_queue
        (file_import_id, priority, status, created_by)
      VALUES
        ($1::bigint, $2::int, 'PENDING', $3::int)
      RETURNING id, status, priority
      `,
      [fileImportId, priority, userId],
    );

    await client.query("COMMIT");

    const uploadedByName = String(user.display_name || "").trim();

    return res.status(201).json({
      success: true,
      data: {
        file_import_id: fileImportId,
        queue_id: queueRes.rows[0]?.id ?? null,
        status: importRes.rows[0]?.status ?? "QUEUED",
        queue_status: queueRes.rows[0]?.status ?? "PENDING",
        distributor_id: distributorId,
        state_code: stateCode,
        file_name: originalName,
        report_type: reportType,
        s3_bucket: s3Result.bucket,
        s3_object_key: s3Key,
        s3_region: s3Result.region,
        file_url: s3Result.fileUrl || null,
        uploaded_by: {
          user_id: userId,
          email: user.email ?? null,
          name: uploadedByName || null,
        },
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("file-imports db:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to save file import records",
    });
  } finally {
    client.release();
  }
});

router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      success: false,
      error: `File too large (max ${MAX_UPLOAD_BYTES} bytes)`,
    });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ success: false, error: err.message });
  }
  return next(err);
});

export default router;