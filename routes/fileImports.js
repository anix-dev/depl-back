import express from "express";
import { randomUUID } from "crypto";
import multer from "multer";
import { getPool } from "../db.js";
import {
  buildDepletionObjectKey,
  buildPublicObjectUrl,
  contentTypeForFileName,
  createDepletionFileViewUrl,
  fileExtensionFromName,
  getDepletionFileFromS3,
  putDepletionFileToS3,
  S3_REGION,
  USE_PUBLIC_ACL,
  validateDepletionUploadFile,
  sanitizeFileName,
} from "../lib/depletionUploadS3.js";
import { parseUploadPreview } from "../lib/fileImportPreview.js";
import jwt from "jsonwebtoken";
import { authMiddleware } from "../middleware/authMiddleware.js";
import { normalizeReportTypeForDb } from "../lib/reportTypes.js";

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

/** Multer sometimes omits text fields — also accept query string from the client. */
function pickMultipartField(req, snake, camel) {
  const fromBody = req.body?.[snake] ?? req.body?.[camel];
  if (fromBody != null && String(fromBody).trim() !== "") {
    return String(fromBody).trim();
  }
  const fromQuery = req.query?.[snake] ?? req.query?.[camel];
  if (fromQuery != null && String(fromQuery).trim() !== "") {
    return String(fromQuery).trim();
  }
  return "";
}

async function resolveDistributorStateMapping(pool, distributorId, stateCode) {
  const stateWanted = String(stateCode || "")
    .trim()
    .toUpperCase();
  const res = await pool.query(
    `
    SELECT
      d.id,
      d.distributor_code,
      UPPER(TRIM(s.state_code)) AS state_code
    FROM distributors d
    INNER JOIN state_distributors sd
      ON sd.distributor_id = d.id
     AND sd.deleted_at IS NULL
    INNER JOIN states s
      ON s.id = sd.state_id
     AND s.deleted_at IS NULL
    WHERE d.id = $1::int
      AND d.deleted_at IS NULL
      AND UPPER(TRIM(s.state_code)) = $2
    LIMIT 1
    `,
    [distributorId, stateWanted],
  );
  return res.rows[0] || null;
}

const FILE_IMPORTS_SKIP_AUTH =
  String(process.env.FILE_IMPORTS_SKIP_AUTH || "").trim().toLowerCase() === "true";
const FILE_IMPORTS_TEST_MODE =
  String(process.env.FILE_IMPORTS_TEST_MODE || "").trim().toLowerCase() === "true";
const FILE_IMPORTS_TEST_USER_ID =
  parsePositiveInt(process.env.FILE_IMPORTS_TEST_USER_ID) || 1;
/** When false, imports are shown as Queued until a real parser/worker updates statuses. */
const FILE_IMPORT_PROCESSING_ENABLED =
  String(process.env.FILE_IMPORT_PROCESSING_ENABLED || "")
    .trim()
    .toLowerCase() === "true";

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

function displayStatusFromImport(importStatus, queueStatus) {
  const s = String(importStatus || "").trim().toUpperCase();
  const q = String(queueStatus || "").trim().toUpperCase();
  if (s === "FAILED" || q === "FAILED") {
    return { display_status: "Failed", status_variant: "danger", progress: 0 };
  }
  if (!FILE_IMPORT_PROCESSING_ENABLED) {
    return { display_status: "Queued", status_variant: "default", progress: 0 };
  }
  if (
    s === "COMPLETED" ||
    s === "COMPLETE" ||
    s === "PUBLISHED" ||
    q === "COMPLETED" ||
    q === "DONE"
  ) {
    return { display_status: "Completed", status_variant: "success", progress: 100 };
  }
  if (
    s === "PROCESSING" ||
    s === "IN_PROGRESS" ||
    q === "PROCESSING" ||
    q === "IN_PROGRESS" ||
    q === "RUNNING"
  ) {
    return { display_status: "Processing", status_variant: "info", progress: 50 };
  }
  return { display_status: "Queued", status_variant: "default", progress: 0 };
}

function parseImportIdParam(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/^IMP-(\d+)$/i);
  if (match) return parsePositiveInt(match[1]);
  return parsePositiveInt(text);
}

function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function loadFileImportById(pool, importId) {
  const result = await pool.query(
    `
    SELECT
      fi.id,
      fi.file_name,
      fi.state_code,
      fi.report_type,
      fi.status AS import_status,
      fi.created_at,
      fi.distributor_id,
      d.distributor_name,
      d.distributor_code,
      det.file_extension,
      det.mime_type,
      det.file_size_bytes,
      det.s3_bucket,
      det.s3_object_key,
      q.queue_status
    FROM file_imports fi
    LEFT JOIN distributors d
      ON d.id = fi.distributor_id
     AND d.deleted_at IS NULL
    LEFT JOIN file_import_details det
      ON det.file_import_id = fi.id
    LEFT JOIN LATERAL (
      SELECT fq.status AS queue_status
      FROM file_import_queue fq
      WHERE fq.file_import_id = fi.id
      ORDER BY fq.id DESC
      LIMIT 1
    ) q ON TRUE
    WHERE fi.id = $1::bigint
    LIMIT 1
    `,
    [importId],
  );
  return result.rows[0] || null;
}

async function resolveFileViewUrl(row) {
  const bucket = row?.s3_bucket;
  const key = row?.s3_object_key;
  const fileName = row?.file_name;
  if (!bucket || !key) return null;

  if (USE_PUBLIC_ACL) {
    return buildPublicObjectUrl(bucket, S3_REGION, key);
  }

  try {
    return await createDepletionFileViewUrl({
      bucket,
      key,
      fileName,
    });
  } catch (err) {
    console.error("file-imports presign:", err);
    return buildPublicObjectUrl(bucket, S3_REGION, key);
  }
}

function reportTypeCategory(reportType) {
  const label = String(reportType || "").trim();
  if (!label) return "Depletion";
  const upper = label.toUpperCase();
  if (upper === "DISTRIBUTOR_INVENTORY" || upper === "IMPORTER_INVENTORY") {
    return "Inventory";
  }
  if (/inventory/i.test(label) && !/depletion/i.test(label)) return "Inventory";
  return "Depletion";
}

router.get("/", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const limit = Math.min(
    500,
    Math.max(1, parsePositiveInt(req.query?.limit) || 200),
  );

  try {
    const result = await pool.query(
      `
      SELECT
        fi.id,
        fi.file_name,
        fi.state_code,
        fi.report_type,
        fi.status AS import_status,
        fi.created_at,
        d.distributor_name,
        d.distributor_code,
        q.queue_status
      FROM file_imports fi
      LEFT JOIN distributors d
        ON d.id = fi.distributor_id
       AND d.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT fq.status AS queue_status
        FROM file_import_queue fq
        WHERE fq.file_import_id = fi.id
        ORDER BY fq.id DESC
        LIMIT 1
      ) q ON TRUE
      ORDER BY fi.created_at DESC, fi.id DESC
      LIMIT $1::int
      `,
      [limit],
    );

    const counts = {
      total: 0,
      queued: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };

    const imports = result.rows.map((row) => {
      const meta = displayStatusFromImport(row.import_status, row.queue_status);
      counts.total += 1;
      const bucket = meta.display_status.toLowerCase();
      if (bucket in counts) counts[bucket] += 1;

      const distName = String(row.distributor_name || "").trim();
      const distCode = String(row.distributor_code || "").trim();

      return {
        id: Number(row.id),
        import_code: `IMP-${row.id}`,
        file_name: row.file_name,
        state_code: row.state_code,
        report_type: row.report_type,
        report_type_category: reportTypeCategory(row.report_type),
        import_status: row.import_status,
        queue_status: row.queue_status,
        display_status: meta.display_status,
        status_variant: meta.status_variant,
        progress: meta.progress,
        distributor_name: distName || distCode || null,
        distributor_code: distCode || null,
        created_at: row.created_at,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        imports,
        stats: counts,
        processing_pipeline_enabled: FILE_IMPORT_PROCESSING_ENABLED,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load file imports",
    });
  }
});

router.get("/:importId/preview-rows", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  const limit = Math.min(
    2000,
    Math.max(1, parsePositiveInt(req.query?.limit) || 500),
  );

  try {
    const row = await loadFileImportById(pool, importId);
    if (!row) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }
    if (!row.s3_bucket || !row.s3_object_key) {
      return res.status(404).json({
        success: false,
        error: "Uploaded file is not available for preview yet.",
      });
    }

    const s3Object = await getDepletionFileFromS3({
      bucket: row.s3_bucket,
      key: row.s3_object_key,
    });
    const buffer = Buffer.isBuffer(s3Object.body)
      ? s3Object.body
      : Buffer.from(s3Object.body);

    const preview = await parseUploadPreview(buffer, row.file_name, { limit });

    return res.status(200).json({
      success: true,
      data: {
        import_id: importId,
        file_name: row.file_name,
        ...preview,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id/preview-rows:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load import preview",
    });
  }
});

router.get("/:importId", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  try {
    const row = await loadFileImportById(pool, importId);
    if (!row) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    const meta = displayStatusFromImport(row.import_status, row.queue_status);
    const fileViewUrl = await resolveFileViewUrl(row);
    const distName = String(row.distributor_name || "").trim();
    const distCode = String(row.distributor_code || "").trim();

    return res.status(200).json({
      success: true,
      data: {
        id: Number(row.id),
        import_code: `IMP-${row.id}`,
        file_name: row.file_name,
        state_code: row.state_code,
        report_type: row.report_type,
        report_type_category: reportTypeCategory(row.report_type),
        import_status: row.import_status,
        queue_status: row.queue_status,
        display_status: meta.display_status,
        status_variant: meta.status_variant,
        progress: meta.progress,
        distributor_id: row.distributor_id,
        distributor_name: distName || distCode || null,
        distributor_code: distCode || null,
        created_at: row.created_at,
        file_extension: row.file_extension || fileExtensionFromName(row.file_name),
        mime_type: row.mime_type || contentTypeForFileName(row.file_name),
        file_size_bytes: row.file_size_bytes != null ? Number(row.file_size_bytes) : null,
        file_size_label: formatFileSize(row.file_size_bytes),
        file_view_url: fileViewUrl,
        s3_bucket: row.s3_bucket || null,
        s3_object_key: row.s3_object_key || null,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load file import",
    });
  }
});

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

  const distributorId = parsePositiveInt(
    pickMultipartField(req, "distributor_id", "distributorId"),
  );
  const stateCode = pickMultipartField(req, "state_code", "stateCode")
    .toUpperCase();
  const reportType = normalizeReportTypeForDb(
    pickMultipartField(req, "report_type", "reportType") || "DEPLETION",
  );
  if (!reportType) {
    return res.status(400).json({
      success: false,
      error:
        "report_type is not recognized. Choose a report type from the upload screen.",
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
  let storageStateCode = stateCode;
  if (!FILE_IMPORTS_TEST_MODE) {
    const mapping = await resolveDistributorStateMapping(pool, distributorId, stateCode);
    if (!mapping) {
      return res.status(400).json({
        success: false,
        error:
          "Selected state is not mapped to this distributor. Choose a valid pair or update Distributor Master.",
      });
    }
    distributorCode = mapping.distributor_code ?? null;
    storageStateCode = mapping.state_code ?? stateCode;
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
        state_code: storageStateCode,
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
      [distributorId, storageStateCode, originalName, reportType, userId],
    );
    const fileImportId = importRes.rows[0].id;
    const uploadUuid = randomUUID();
    const uploadedAt = new Date();

    s3Key = buildDepletionObjectKey({
      fileImportId,
      distributorCode,
      stateCode: storageStateCode,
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
        distributor_code: distributorCode,
        state_code: storageStateCode,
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